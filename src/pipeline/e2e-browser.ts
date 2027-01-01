#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveV3DbPath } from "../core/db.js";
import { createV3App } from "../server/api.js";

export interface BrowserCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface BrowserE2EReport {
  ok: boolean;
  targetUrl: string;
  chromePath: string;
  seed: number;
  sampledDetails: number;
  checks: BrowserCheckResult[];
  pageErrors: string[];
  consoleErrors: string[];
  httpErrors: string[];
  durationMs: number;
}

const PLATFORMS = ["github", "skillhub", "clawhub", "agentskill", "modelscope", "skillssh", "skillsmp"];
const LANGUAGES = ["en", "zh", "ja", "ko", "es", "fr"];

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function validateTargetUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid target URL: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Target URL must not contain embedded credentials.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error("Target URL must use https:// (or http://localhost / http://127.0.0.1).");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

function redactUrlForReport(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl.slice(0, 120);
  }
}

function sameOrigin(rawUrl: string, expectedOrigin: string): boolean {
  try {
    return new URL(rawUrl).origin === expectedOrigin;
  } catch {
    return false;
  }
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickRandomDistinct<T>(items: readonly T[], count: number, rand: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, Math.max(0, count));
}

export function findChromeBinary(): string | null {
  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const fixedCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const p of fixedCandidates) {
    if (fs.existsSync(p)) return p;
  }

  for (const cmd of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const res = spawnSync("which", [cmd], { encoding: "utf8" });
    const found = res.stdout.trim();
    if (res.status === 0 && found && fs.existsSync(found)) return found;
  }
  return null;
}

interface CdpPending {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class CdpSession {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, CdpPending>();
  private listeners = new Map<string, ((params: Record<string, unknown>) => void)[]>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    const rejectAll = (reason: string): void => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener("message", (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || "CDP error"));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const h of handlers) h(msg.params ?? {});
          }
        }
      } catch {
      }
    });
    ws.addEventListener("error", () => {
      rejectAll("CDP WebSocket error");
    });
    ws.addEventListener("close", () => {
      rejectAll("CDP WebSocket closed");
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
        }
        reject(new Error(`Timed out connecting to ${wsUrl}`));
      }, 10000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
        }
        reject(new Error(`WebSocket error connecting to ${wsUrl}`));
      });
    });
    return new CdpSession(ws);
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const list = this.listeners.get(method) ?? [];
    list.push(handler);
    this.listeners.set(method, list);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS evaluation failed";
      throw new Error(detail);
    }
    return res.result?.value as T;
  }

  async waitFor(expression: string, timeoutMs = 12000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean(${expression})`);
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async setViewport(width: number, height: number, mobile: boolean): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
    });
  }

  async navigate(url: string): Promise<void> {
    const res = (await this.send("Page.navigate", { url })) as { errorText?: string } | undefined;
    if (res?.errorText) {
      throw new Error(`Navigation failed (${res.errorText}) for ${redactUrlForReport(url)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
    }
  }
}

async function waitProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function stopChromeProcess(proc: ChildProcess, userDataDir: string): Promise<void> {
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill("SIGTERM");
    } catch {
    }
    const exitedAfterTerm = await waitProcessExit(proc, 1000);
    if (!exitedAfterTerm) {
      try {
        proc.kill("SIGKILL");
      } catch {
      }
      await waitProcessExit(proc, 500);
    }
  }
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {
  }
}

async function launchChrome(
  chromePath: string,
  allowLinuxNoSandbox: boolean,
): Promise<{ proc: ChildProcess; pageWsUrl: string; userDataDir: string }> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-chrome-e2e-"));
  const useNoSandbox =
    process.platform === "linux" &&
    (allowLinuxNoSandbox || process.env.CI === "true" || process.env.CHROME_NO_SANDBOX === "1");
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--disable-extensions",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    ...(useNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
    "about:blank",
  ];

  const proc = spawn(chromePath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderrBuf = "";

  try {
    const debugPort = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chrome DevTools port. stderr=${stderrBuf.slice(0, 400)}`));
      }, 15000);

      const onData = (chunk: Buffer): void => {
        stderrBuf += chunk.toString("utf8");
        const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(Number.parseInt(m[1], 10));
        }
      };
      proc.stderr.on("data", onData);
      proc.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code ?? "null"}. stderr=${stderrBuf.slice(0, 400)}`));
      });
    });

    const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
      signal: AbortSignal.timeout(5000),
    });
    const targets = (await listRes.json()) as { type?: string; webSocketDebuggerUrl?: string }[];
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not find page target in Chrome DevTools /json/list");
    }
    return { proc, pageWsUrl: pageTarget.webSocketDebuggerUrl, userDataDir };
  } catch (err) {
    await stopChromeProcess(proc, userDataDir);
    throw err;
  }
}

export function selectStratifiedDetailIdsFromDb(
  dbPath: string,
  opts: { perPlatform?: number; perLang?: number; maxDetails?: number; seed: number },
): string[] {
  const perPlatform = opts.perPlatform ?? 2;
  const perLang = opts.perLang ?? 2;
  const maxDetails = opts.maxDetails ?? 20;
  const rand = createPrng(opts.seed);
  const db = new DatabaseSync(dbPath, { readOnly: true });

  try {
    const picked: string[] = [];
    const add = (id: string | undefined): void => {
      if (id && !picked.includes(id) && picked.length < maxDetails) picked.push(id);
    };

    const multiSrc = db
      .prepare(
        `SELECT o.object_id FROM objects o
         WHERE (SELECT count(*) FROM object_sources s WHERE s.object_id = o.object_id AND s.version_id = o.primary_version_id) >= 2
         ORDER BY o.downloads DESC, o.object_id ASC LIMIT 1`,
      )
      .get() as { object_id?: string } | undefined;
    add(multiSrc?.object_id);

    const multiVer = db
      .prepare("SELECT object_id FROM objects WHERE version_count >= 2 ORDER BY downloads DESC, object_id ASC LIMIT 1")
      .get() as { object_id?: string } | undefined;
    add(multiVer?.object_id);

    for (const lang of LANGUAGES) {
      const top20Lang = (
        db
          .prepare(
            "SELECT object_id FROM objects WHERE language = ? ORDER BY downloads DESC, object_id ASC LIMIT 20",
          )
          .all(lang) as { object_id: string }[]
      ).map((r) => r.object_id);
      for (const id of pickRandomDistinct(top20Lang, perLang, rand)) {
        add(id);
      }
    }

    for (const plat of PLATFORMS) {
      const top20Plat = (
        db
          .prepare(
            `SELECT DISTINCT o.object_id
             FROM objects o
             JOIN object_sources s ON s.object_id = o.object_id AND s.version_id = o.primary_version_id
             WHERE lower(s.platform) = ?
             ORDER BY o.downloads DESC, o.object_id ASC
             LIMIT 20`,
          )
          .all(plat) as { object_id: string }[]
      ).map((r) => r.object_id);
      for (const id of pickRandomDistinct(top20Plat, perPlatform, rand)) {
        add(id);
      }
    }

    return picked;
  } finally {
    db.close();
  }
}

async function selectStratifiedDetailIdsFromApi(
  baseUrl: string,
  opts: { perLang: number; maxDetails: number; seed: number },
): Promise<string[]> {
  const rand = createPrng(opts.seed);
  const picked: string[] = [];
  const add = (id: string | undefined): void => {
    if (id && !picked.includes(id) && picked.length < opts.maxDetails) picked.push(id);
  };

  for (const lang of LANGUAGES) {
    try {
      const res = await fetch(
        `${baseUrl}/api/objects/search?language=${encodeURIComponent(lang)}&sort=downloads&limit=20`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (!res.ok) continue;
      const json = (await res.json()) as { data?: { objectId?: string }[] };
      const ids = (json.data ?? []).map((d) => d.objectId).filter((id): id is string => Boolean(id));
      for (const id of pickRandomDistinct(ids, opts.perLang, rand)) {
        add(id);
      }
    } catch {
    }
  }
  return picked;
}

async function startLocalServer(dbPath: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { app, db } = createV3App({
    dbPath,
    geminiClient: null,
    enableLogger: false,
    ingressRateLimit: { maxRequests: 10000, windowMs: 60_000 },
    catalogReadRateLimit: { maxRequests: 10000, windowMs: 60_000 },
    telemetryRateLimit: { maxRequests: 10000, windowMs: 60_000 },
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const origin = `http://${req.headers.host || "127.0.0.1"}`;
        const bodyChunks: Buffer[] = [];
        if (req.method && req.method !== "GET" && req.method !== "HEAD") {
          for await (const chunk of req) {
            bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
        }
        const webReq = new Request(`${origin}${req.url || "/"}`, {
          method: req.method || "GET",
          headers: req.headers as Record<string, string>,
          body: bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined,
        });
        const webRes = await app.fetch(webReq);
        res.statusCode = webRes.status;
        webRes.headers.forEach((v, k) => res.setHeader(k, v));
        const buf = Buffer.from(await webRes.arrayBuffer());
        res.end(buf);
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err));
      }
    })();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr !== "object") {
    db.close();
    throw new Error("Failed to bind local E2E server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolve();
        }, 2000);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      db.close();
    },
  };
}

export interface BrowserE2EOptions {
  dbPath?: string;
  targetUrl?: string;
  chromePath?: string;
  perPlatform?: number;
  perLang?: number;
  maxDetails?: number;
  seed?: number;
}

export async function runBrowserE2E(opts: BrowserE2EOptions = {}): Promise<BrowserE2EReport> {
  const t0 = Date.now();
  const seed = opts.seed ?? Math.floor(Date.now() % 1000000);
  const perPlatform = opts.perPlatform ?? 2;
  const perLang = opts.perLang ?? 2;
  const maxDetails = opts.maxDetails ?? 16;

  const chromePath = opts.chromePath ?? findChromeBinary();
  if (!chromePath) {
    throw new Error("No Chrome or Chromium binary found. Set CHROME_PATH to run Layer 4 browser E2E.");
  }

  let localServer: { baseUrl: string; close: () => Promise<void> } | null = null;
  let targetUrl = opts.targetUrl ? validateTargetUrl(opts.targetUrl) : "";
  let detailIds: string[] = [];
  let isLoopbackTarget = false;

  if (!targetUrl) {
    const dbPath = opts.dbPath ?? resolveV3DbPath();
    detailIds = selectStratifiedDetailIdsFromDb(dbPath, { perPlatform, perLang, maxDetails, seed });
    localServer = await startLocalServer(dbPath);
    targetUrl = localServer.baseUrl;
    isLoopbackTarget = true;
  } else {
    isLoopbackTarget = isLoopbackHost(new URL(targetUrl).hostname);
    detailIds = await selectStratifiedDetailIdsFromApi(targetUrl, { perLang, maxDetails, seed });
  }

  const targetOrigin = new URL(targetUrl).origin;
  const checks: BrowserCheckResult[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const httpErrors: string[] = [];
  const observedApiUrls: string[] = [];

  const record = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };

  let chrome: { proc: ChildProcess; pageWsUrl: string; userDataDir: string } | null = null;
  let cdp: CdpSession | null = null;

  try {
    chrome = await launchChrome(chromePath, isLoopbackTarget);
    cdp = await CdpSession.connect(chrome.pageWsUrl);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Network.enable");

    const reqUrlById = new Map<string, string>();
    cdp.on("Network.requestWillBeSent", (p) => {
      const reqId = typeof p.requestId === "string" ? p.requestId : "";
      const url =
        typeof (p.request as { url?: unknown } | undefined)?.url === "string"
          ? (p.request as { url: string }).url
          : "";
      if (reqId && url) {
        reqUrlById.set(reqId, url);
        if (sameOrigin(url, targetOrigin)) {
          observedApiUrls.push(url);
        }
      }
    });
    cdp.on("Network.responseReceived", (p) => {
      const response = p.response as { url?: string; status?: number } | undefined;
      const url = response?.url || "";
      const status = response?.status ?? 0;
      if (status >= 400 && sameOrigin(url, targetOrigin) && !new URL(url).pathname.endsWith("/favicon.ico")) {
        httpErrors.push(`HTTP ${status} ${redactUrlForReport(url)}`);
      }
    });
    cdp.on("Network.loadingFailed", (p) => {
      if (p.canceled) return;
      const reqId = typeof p.requestId === "string" ? p.requestId : "";
      const url = reqUrlById.get(reqId) || "";
      const errText = typeof p.errorText === "string" ? p.errorText : "loadingFailed";
      if (url && sameOrigin(url, targetOrigin) && !new URL(url).pathname.endsWith("/favicon.ico")) {
        httpErrors.push(`${errText} ${redactUrlForReport(url)}`);
      }
    });
    cdp.on("Runtime.exceptionThrown", (p) => {
      const details = p.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      pageErrors.push(details?.exception?.description || details?.text || "Runtime exception");
    });
    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") {
        const args = Array.isArray(p.args)
          ? (p.args as { value?: unknown; description?: string }[])
              .map((a) => {
                if (typeof a.value === "string" || typeof a.value === "number" || typeof a.value === "boolean") {
                  return String(a.value);
                }
                if (typeof a.description === "string") return a.description;
                try {
                  return JSON.stringify(a.value ?? "");
                } catch {
                  return "console.error";
                }
              })
              .join(" ")
          : "console.error";
        consoleErrors.push(args);
      }
    });
    cdp.on("Log.entryAdded", (p) => {
      const entry = p.entry as { level?: string; text?: string; url?: string } | undefined;
      if (entry?.level === "error" && !(entry.url || "").endsWith("/favicon.ico")) {
        consoleErrors.push(entry.text || "Log error");
      }
    });

    const waitForRequestMatch = async (
      startIdx: number,
      predicate: (u: URL) => boolean,
      timeoutMs = 8000,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let i = startIdx; i < observedApiUrls.length; i += 1) {
          try {
            if (predicate(new URL(observedApiUrls[i]))) return true;
          } catch {
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };

    const checkViewportAndOverflow = async (
      expectedWidth: number,
    ): Promise<{ scrollWidth: number; innerWidth: number; ok: boolean }> => {
      if (!cdp) throw new Error("CDP session not initialized");
      const dims = await cdp.eval<{ scrollWidth: number; innerWidth: number }>(
        "({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })",
      );
      return {
        ...dims,
        ok: Math.abs(dims.innerWidth - expectedWidth) <= 2 && dims.scrollWidth <= dims.innerWidth + 2,
      };
    };

    await cdp.setViewport(1280, 900, false);
    await cdp.navigate(`${targetUrl}/#/`);
    const homeLoaded = await cdp.waitFor('document.querySelectorAll("#lib-results .card").length > 0');
    const homeInfo = await cdp.eval<{
      cards: number;
      badge: string;
      firstIds: string[];
      tryChips: number;
      quickCmd: string;
    }>(`(() => ({
      cards: document.querySelectorAll("#lib-results .card").length,
      badge: (document.querySelector("#hero-skill-count")?.textContent || "").trim(),
      firstIds: [...document.querySelectorAll("#lib-results .card")].slice(0, 4).map(el => el.dataset.objectId || ""),
      tryChips: document.querySelectorAll(".sample-chip[data-sample-q]").length,
      quickCmd: (document.querySelector("#quick-cmd")?.textContent || "").trim()
    }))()`);
    const homeOverflow = await checkViewportAndOverflow(1280);
    record(
      "desktop_home_render",
      homeLoaded && homeInfo.cards > 0 && homeInfo.tryChips >= 2 && homeInfo.quickCmd.includes("npx skills add") && homeOverflow.ok,
      `cards=${homeInfo.cards} badge=${homeInfo.badge} tryChips=${homeInfo.tryChips} overflow=${homeOverflow.scrollWidth}/${homeOverflow.innerWidth}`,
    );

    if (detailIds.length === 0) {
      detailIds = homeInfo.firstIds.filter(Boolean);
    }
    record("stratified_detail_sampling", detailIds.length > 0, `seed=${seed} sampled=${detailIds.length}`);

    await cdp.eval(`document.querySelector('.quick-tab[data-quick="mcp"]')?.click()`);
    const mcpQuickCmd = await cdp.eval<string>(`(document.querySelector("#quick-cmd")?.textContent || "").trim()`);
    record(
      "desktop_home_quick_tab_switch",
      mcpQuickCmd.includes("https://skillplexity.com/mcp"),
      `quickCmd=${mcpQuickCmd.slice(0, 80)}`,
    );

    const beforeFilterReqIdx = observedApiUrls.length;
    await cdp.eval(`(() => {
      const sel = document.querySelector("#lib-access-tier");
      if (sel) { sel.value = "free"; sel.dispatchEvent(new Event("change")); }
    })()`);
    const filterReqFired = await waitForRequestMatch(
      beforeFilterReqIdx,
      (u) => u.pathname.endsWith("/objects/search") && u.searchParams.get("accessTier") === "free",
    );
    const filterSettled = await cdp.waitFor(
      'document.querySelector("#lib-results .loading") === null && (document.querySelector("#lib-results .card") !== null || document.querySelector("#lib-results .empty") !== null)',
    );
    record("desktop_home_access_tier_filter", filterReqFired && filterSettled, `apiFired=${filterReqFired}`);

    const beforeSortReqIdx = observedApiUrls.length;
    const sortVisibleBefore = await cdp.eval<boolean>(
      `(() => { const el = document.querySelector("#lib-sort"); return Boolean(el && !el.hidden && getComputedStyle(el).display !== "none"); })()`,
    );
    await cdp.eval(`(() => {
      const sel = document.querySelector("#lib-sort");
      if (sel) { sel.value = "recent"; sel.dispatchEvent(new Event("change")); }
    })()`);
    const sortReqFired = await waitForRequestMatch(
      beforeSortReqIdx,
      (u) => u.pathname.endsWith("/objects/search") && u.searchParams.get("sort") === "recent",
    );
    const sortSettled = await cdp.waitFor(
      'document.querySelector("#lib-results .loading") === null && document.querySelectorAll("#lib-results .card").length > 0',
    );
    const sortPersisted = await cdp.eval<string>(`localStorage.getItem("ss-lib-sort") || ""`);
    record(
      "desktop_home_sort_control",
      sortVisibleBefore && sortReqFired && sortSettled && sortPersisted === "recent",
      `visible=${sortVisibleBefore} apiFired=${sortReqFired} persisted=${sortPersisted}`,
    );

    const beforeSampleReqIdx = observedApiUrls.length;
    await cdp.eval(`document.querySelector(".sample-chip[data-sample-q]")?.click()`);
    const sampleQueryVal = await cdp.eval<string>(`document.querySelector("#lib-q")?.value || ""`);
    const sampleReqFired = await waitForRequestMatch(
      beforeSampleReqIdx,
      (u) => u.pathname.endsWith("/objects/search") && Boolean(u.searchParams.get("q")),
    );
    const sampleSettled = await cdp.waitFor(
      'document.querySelector("#lib-results .loading") === null && (document.querySelector("#lib-results .card") !== null || document.querySelector("#lib-results .empty") !== null)',
    );
    const sortHiddenInSearch = await cdp.eval<boolean>(
      `Boolean(document.querySelector("#lib-sort")?.hidden)`,
    );
    record(
      "desktop_home_try_chip_search",
      sampleReqFired && sampleSettled && sampleQueryVal.length > 0 && sortHiddenInSearch,
      `apiFired=${sampleReqFired} query="${sampleQueryVal}" sortHidden=${sortHiddenInSearch}`,
    );

    await cdp.eval(`(() => {
      const sel = document.querySelector("#lib-access-tier");
      if (sel) { sel.value = ""; sel.dispatchEvent(new Event("change")); }
      const sortSel = document.querySelector("#lib-sort");
      if (sortSel) { sortSel.value = "downloads"; sortSel.dispatchEvent(new Event("change")); }
      document.querySelector("#lib-clear-q")?.click();
    })()`);
    const clearedHome = await cdp.waitFor(
      '!(document.querySelector("#lib-q")?.value) && document.querySelectorAll("#lib-results .card").length > 0 && document.querySelector("#lib-sort")?.hidden === false',
    );
    record("desktop_home_clear_reset", clearedHome, "cleared search and restored catalog cards");

    await cdp.eval(`document.querySelector("#lang-toggle")?.click()`);
    const zhReady = await cdp.waitFor(
      'document.documentElement.lang === "zh-CN" && /[\\u4e00-\\u9fff]/.test(document.querySelector("#nav-connect")?.textContent || "") && /[\\u4e00-\\u9fff]/.test(document.querySelector("#lib-access-tier option")?.textContent || "")',
    );
    const zhNavConnect = await cdp.eval<string>(`(document.querySelector("#nav-connect")?.textContent || "").trim()`);
    const zhOverflow = await checkViewportAndOverflow(1280);
    record(
      "desktop_bilingual_zh_toggle",
      zhReady && zhOverflow.ok,
      `lang=zh-CN navConnect="${zhNavConnect}" overflow=${zhOverflow.scrollWidth}/${zhOverflow.innerWidth}`,
    );

    await cdp.eval(`document.querySelector("#lang-toggle")?.click()`);
    const enRestored = await cdp.waitFor('document.documentElement.lang === "en"');
    const enToggleText = await cdp.eval<string>(`(document.querySelector("#lang-toggle")?.textContent || "").trim()`);
    record(
      "desktop_bilingual_en_restore",
      enRestored && enToggleText === "EN",
      `restored lang=en toggle="${enToggleText}"`,
    );

    let detailsWithCliCmd = 0;
    let versionSwitchesChecked = 0;
    let reportPanelChecked = false;
    let v4CardTabCount = 0;
    let sawSkillCardApi = false;
    let fileClickChecked = false;

    for (const objectId of detailIds) {
      let apiHasCard = false;
      try {
        const objApiRes = await fetch(`${targetUrl}/api/objects/${encodeURIComponent(objectId)}`);
        if (objApiRes.ok) {
          const objApi = (await objApiRes.json()) as { skillCard?: unknown } | null;
          apiHasCard = Boolean(objApi?.skillCard);
        }
      } catch {
        apiHasCard = false;
      }
      if (apiHasCard) sawSkillCardApi = true;
      await cdp.navigate(`${targetUrl}/#/object/${encodeURIComponent(objectId)}`);
      const detailReady = await cdp.waitFor(
        'Boolean(document.querySelector(".detail-name")?.textContent?.trim()) && (document.querySelector("#install-cmd") !== null || document.querySelector(".install-link-btn") !== null || document.querySelector(".install-hint") !== null)',
      );
      const detailState = await cdp.eval<{
        name: string;
        installCmd: string;
        hasFallbackLink: boolean;
        hasMultiHint: boolean;
        tabLabels: string[];
        versionCount: number;
        hasCardTab: boolean;
        cardTabSelected: boolean;
        cardPanelVisible: boolean;
        cardMdLen: number;
        sourcePanelHidden: boolean;
        treeInsideSourcePanel: boolean;
        metaRowCount: number;
        metaTextSnapshot: string;
      }>(`(() => {
        const cardTab = document.querySelector('.doc-tab[data-doc-tab="card"]');
        const cardPanel = document.querySelector("#doc-panel-card");
        const srcPanel = document.querySelector("#doc-panel-source");
        const treeEl = document.querySelector("#tree");
        return {
          name: (document.querySelector(".detail-name")?.textContent || "").trim(),
          installCmd: (document.querySelector("#install-cmd")?.textContent || "").trim(),
          hasFallbackLink: document.querySelector(".install-link-btn") !== null,
          hasMultiHint: (document.querySelector("#install-panel")?.textContent || "").includes("Multiple upstream mirrors"),
          tabLabels: [...document.querySelectorAll(".agent-tab[data-install-idx]")].map(b => (b.textContent || "").trim()),
          versionCount: document.querySelectorAll("#obj-version option").length,
          hasCardTab: cardTab !== null,
          cardTabSelected: cardTab?.getAttribute("aria-selected") === "true",
          cardPanelVisible: cardPanel !== null && !cardPanel.hidden,
          cardMdLen: (document.querySelector("#card-md")?.textContent || "").trim().length,
          sourcePanelHidden: srcPanel !== null && srcPanel.hidden,
          treeInsideSourcePanel: Boolean(srcPanel && treeEl && srcPanel.contains(treeEl)),
          metaRowCount: document.querySelectorAll(".detail-grid .meta tr").length,
          metaTextSnapshot: (document.querySelector(".detail-grid .meta")?.textContent || "").trim()
        };
      })()`);

      if (detailState.installCmd) detailsWithCliCmd += 1;
      if (detailState.hasCardTab) {
        v4CardTabCount += 1;
      }
      const uniqueLabels = new Set(detailState.tabLabels);
      const noDupTabs = uniqueLabels.size === detailState.tabLabels.length;
      const detailOverflow = await checkViewportAndOverflow(1280);
      let tabSwitchOk = true;
      if (detailState.tabLabels.length >= 2) {
        const beforeState = await cdp.eval<{ cmd: string; href: string }>(`(() => ({
          cmd: (document.querySelector("#install-cmd")?.textContent || "").trim(),
          href: (document.querySelector(".install-link-btn")?.getAttribute("href") || "").trim()
        }))()`);
        await cdp.eval(`document.querySelectorAll(".agent-tab[data-install-idx]")[1]?.click()`);
        const afterState = await cdp.eval<{ cmd: string; href: string }>(`(() => ({
          cmd: (document.querySelector("#install-cmd")?.textContent || "").trim(),
          href: (document.querySelector(".install-link-btn")?.getAttribute("href") || "").trim()
        }))()`);
        tabSwitchOk =
          (Boolean(afterState.cmd) && afterState.cmd !== beforeState.cmd) ||
          (Boolean(afterState.href) && afterState.href !== beforeState.href);
      }

      let docTabSwitchOk = !apiHasCard || detailState.hasCardTab;
      if (detailState.hasCardTab) {
        docTabSwitchOk =
          detailState.cardTabSelected &&
          detailState.cardPanelVisible &&
          detailState.cardMdLen > 0 &&
          detailState.sourcePanelHidden &&
          detailState.treeInsideSourcePanel;
        if (docTabSwitchOk) {
          await cdp.eval(`document.querySelector('.doc-tab[data-doc-tab="source"]')?.click()`);
          const afterSwitch = await cdp.eval<{
            sourceSelected: boolean;
            sourceVisible: boolean;
            cardHidden: boolean;
            hasTree: boolean;
            hasMd: boolean;
            metaRowCount: number;
            metaTextSnapshot: string;
            clickableFilePath: string;
          }>(`(() => {
            const firstClickable = document.querySelector("#tree .tree-file[data-file-path]");
            return {
              sourceSelected: document.querySelector('.doc-tab[data-doc-tab="source"]')?.getAttribute("aria-selected") === "true",
              sourceVisible: document.querySelector("#doc-panel-source") !== null && !document.querySelector("#doc-panel-source").hidden,
              cardHidden: document.querySelector("#doc-panel-card") !== null && document.querySelector("#doc-panel-card").hidden,
              hasTree: document.querySelector("#tree") !== null,
              hasMd: document.querySelector("#md") !== null,
              metaRowCount: document.querySelectorAll(".detail-grid .meta tr").length,
              metaTextSnapshot: (document.querySelector(".detail-grid .meta")?.textContent || "").trim(),
              clickableFilePath: firstClickable?.getAttribute("data-file-path") || ""
            };
          })()`);
          let fileSwitchOk = true;
          if (!fileClickChecked && afterSwitch.clickableFilePath) {
            fileClickChecked = true;
            await cdp.eval(`document.querySelector("#tree .tree-file[data-file-path]")?.click()`);
            const fileLoaded = await cdp.waitFor(
              `(() => {
                const mdEl = document.querySelector("#md");
                const txt = (mdEl?.textContent || "").trim();
                return mdEl?.dataset.loading !== "1" && txt.length > 0;
              })()`,
            );
            const activeAfterClick = await cdp.eval<{ activePath: string; metaText: string }>(`(() => ({
              activePath: (document.querySelector("#active-file-path")?.textContent || "").trim(),
              metaText: (document.querySelector(".detail-grid .meta")?.textContent || "").trim()
            }))()`);
            fileSwitchOk =
              fileLoaded &&
              activeAfterClick.activePath === afterSwitch.clickableFilePath &&
              activeAfterClick.metaText === detailState.metaTextSnapshot;
          }
          const switchOverflow = await checkViewportAndOverflow(1280);
          docTabSwitchOk =
            afterSwitch.sourceSelected &&
            afterSwitch.sourceVisible &&
            afterSwitch.cardHidden &&
            afterSwitch.hasTree &&
            afterSwitch.hasMd &&
            afterSwitch.metaRowCount === detailState.metaRowCount &&
            afterSwitch.metaTextSnapshot === detailState.metaTextSnapshot &&
            fileSwitchOk &&
            switchOverflow.ok;
          await cdp.eval(`document.querySelector('.doc-tab[data-doc-tab="card"]')?.click()`);
        }
      }

      const hasInstallOrFallback = Boolean(detailState.installCmd) || detailState.hasFallbackLink;
      record(
        `desktop_detail_${objectId}`,
        detailReady &&
          Boolean(detailState.name) &&
          hasInstallOrFallback &&
          !detailState.hasMultiHint &&
          noDupTabs &&
          tabSwitchOk &&
          docTabSwitchOk &&
          detailOverflow.ok,
        `name="${detailState.name.slice(0, 36)}" tabs=${detailState.tabLabels.length} noDupTabs=${noDupTabs} docTabs=${docTabSwitchOk} versions=${detailState.versionCount} overflow=${detailOverflow.scrollWidth}/${detailOverflow.innerWidth}`,
      );

      if (!reportPanelChecked) {
        reportPanelChecked = true;
        await cdp.eval(`document.querySelector("#report-issue-btn")?.click()`);
        const panelVisible = await cdp.waitFor(
          'document.querySelector("#report-panel") !== null && !document.querySelector("#report-panel").hidden',
        );
        await cdp.eval(`document.querySelector('.report-cat[data-report-cat="install_error"]')?.click()`);
        const catActive = await cdp.eval<boolean>(
          `document.querySelector('.report-cat[data-report-cat="install_error"]')?.getAttribute("aria-checked") === "true"`,
        );
        const panelOverflow = await checkViewportAndOverflow(1280);
        await cdp.eval(`document.querySelector("#report-cancel-btn")?.click()`);
        const panelClosed = await cdp.waitFor('Boolean(document.querySelector("#report-panel")?.hidden)');
        record(
          "desktop_detail_report_issue_panel",
          panelVisible && catActive && panelOverflow.ok && panelClosed,
          `visible=${panelVisible} catActive=${catActive} overflow=${panelOverflow.scrollWidth}/${panelOverflow.innerWidth} closed=${panelClosed}`,
        );
      }

      if (detailState.versionCount >= 2 && versionSwitchesChecked < 3) {
        versionSwitchesChecked += 1;
        const altVerVal = await cdp.eval<string>(
          `document.querySelectorAll("#obj-version option")[1]?.value || ""`,
        );
        if (altVerVal) {
          const beforeVerReqIdx = observedApiUrls.length;
          await cdp.eval(`(() => {
            const sel = document.querySelector("#obj-version");
            if (sel) { sel.value = ${JSON.stringify(altVerVal)}; sel.dispatchEvent(new Event("change")); }
          })()`);
          const versionReqFired = await waitForRequestMatch(
            beforeVerReqIdx,
            (u) =>
              (u.pathname.endsWith("/wiki") ||
                u.pathname.endsWith(`/objects/${encodeURIComponent(objectId)}`) ||
                u.pathname.endsWith(`/objects/${objectId}`)) &&
              u.searchParams.get("versionId") === altVerVal,
          );
          const selectedMatches = await cdp.waitFor(
            `document.querySelector("#obj-version")?.value === ${JSON.stringify(altVerVal)}`,
          );
          record(
            `desktop_version_switch_${objectId}`,
            versionReqFired && selectedMatches,
            `versionId=${altVerVal} apiFired=${versionReqFired}`,
          );
        }
      }
    }

    record(
      "desktop_details_cli_coverage",
      detailsWithCliCmd > 0,
      `cliCmdRendered=${detailsWithCliCmd}/${detailIds.length}`,
    );
    if (sawSkillCardApi) {
      record(
        "desktop_details_v4_card_tabs",
        v4CardTabCount > 0 && fileClickChecked,
        `cardTabs=${v4CardTabCount}/${detailIds.length} fileClickChecked=${fileClickChecked}`,
      );
    }

    await cdp.navigate(`${targetUrl}/#/connect`);
    const connectReady = await cdp.waitFor('document.querySelector("#connect-mcp-cmd") !== null');
    const mcpTabsCount = await cdp.eval<number>(`document.querySelectorAll("[data-mcp-tab]").length`);
    const trustCards = await cdp.eval<number>(`document.querySelectorAll(".trust-card").length`);
    const claudeCmd = await cdp.eval<string>(`(document.querySelector("#connect-mcp-cmd")?.textContent || "").trim()`);
    await cdp.eval(`document.querySelector('[data-mcp-tab="codex"]')?.click()`);
    const codexCmd = await cdp.eval<string>(`(document.querySelector("#connect-mcp-cmd")?.textContent || "").trim()`);
    await cdp.eval(`document.querySelector('[data-mcp-tab="json"]')?.click()`);
    const jsonCmd = await cdp.eval<string>(`(document.querySelector("#connect-mcp-cmd")?.textContent || "").trim()`);
    await cdp.eval(`document.querySelector('[data-mcp-tab="gemini-cli"]')?.click()`);
    const geminiCmd = await cdp.eval<string>(`(document.querySelector("#connect-mcp-cmd")?.textContent || "").trim()`);
    const geminiNote = await cdp.eval<string>(`(document.querySelector("#connect-mcp-note")?.textContent || "").trim()`);
    await cdp.eval(`document.querySelector('[data-mcp-tab="opencode"]')?.click()`);
    const opencodeCmd = await cdp.eval<string>(`(document.querySelector("#connect-mcp-cmd")?.textContent || "").trim()`);
    const connectOverflow = await checkViewportAndOverflow(1280);
    record(
      "desktop_connect_install_page",
      connectReady &&
        mcpTabsCount === 5 &&
        trustCards === 4 &&
        claudeCmd.includes("claude mcp add") &&
        codexCmd.includes("codex mcp add") &&
        jsonCmd.includes('"mcpServers"') &&
        geminiCmd.includes('"httpUrl"') &&
        geminiCmd.includes('"trust": true') &&
        geminiNote.includes("settings.json") &&
        opencodeCmd.includes('"servers"') &&
        connectOverflow.ok,
      `mcpTabs=${mcpTabsCount} trustCards=${trustCards} overflow=${connectOverflow.scrollWidth}/${connectOverflow.innerWidth}`,
    );

    await cdp.navigate(`${targetUrl}/#/interfaces?id=sec-edgar`);
    const focusedIfaceReady = await cdp.waitFor(
      'document.querySelectorAll(".iface-card").length === 1 && document.querySelector("#drawer-sec-edgar:not([hidden])") !== null',
    );
    const focusedCardCount = await cdp.eval<number>(`document.querySelectorAll(".iface-card").length`);
    const focusedDrawerOpen = await cdp.eval<boolean>(
      `Boolean(document.querySelector("#drawer-sec-edgar") && !document.querySelector("#drawer-sec-edgar").hidden)`,
    );
    record(
      "desktop_focused_interface_deeplink",
      focusedIfaceReady && focusedCardCount === 1 && focusedDrawerOpen,
      `cards=${focusedCardCount} drawerOpen=${focusedDrawerOpen}`,
    );

    const beforeUpdIdx = observedApiUrls.length;
    await cdp.navigate(`${targetUrl}/#/updates`);
    const updListFired = await waitForRequestMatch(beforeUpdIdx, (u) => u.pathname.endsWith("/update-reports"));
    const updatesReady = await cdp.waitFor(
      'document.querySelector("#app .loading") === null && (document.querySelector("#app h1") !== null || document.querySelector("#app .empty") !== null)',
    );
    const updatesOverflow = await checkViewportAndOverflow(1280);
    const updatesCellsOk = await cdp.eval<boolean>(
      `(() => {
        const rows = Array.from(document.querySelectorAll(".upd-history tr"));
        if (rows.length === 0) return true;
        return rows.every((tr) => {
          const cells = Array.from(tr.children);
          for (let i = 0; i < cells.length; i += 1) {
            if (cells[i].scrollWidth > cells[i].clientWidth + 1) return false;
            if (i + 1 < cells.length) {
              const a = cells[i].getBoundingClientRect();
              const b = cells[i + 1].getBoundingClientRect();
              if (a.right > b.left + 1) return false;
            }
          }
          return true;
        });
      })()`,
    );
    record(
      "desktop_updates_page",
      updListFired && updatesReady && updatesOverflow.ok && updatesCellsOk,
      `apiFired=${updListFired} cellsOk=${updatesCellsOk} overflow=${updatesOverflow.scrollWidth}/${updatesOverflow.innerWidth}`,
    );

    await cdp.setViewport(390, 844, true);
    const mobileRoutes: { label: string; hash: string; waitExpr: string }[] = [
      { label: "mobile_home_en", hash: "#/", waitExpr: 'document.querySelectorAll("#lib-results .card").length > 0' },
      {
        label: "mobile_detail",
        hash: `#/object/${encodeURIComponent(detailIds[0] || "")}`,
        waitExpr: 'Boolean(document.querySelector(".detail-name")?.textContent?.trim())',
      },
      { label: "mobile_connect", hash: "#/connect", waitExpr: 'document.querySelector("#connect-mcp-cmd") !== null' },
      { label: "mobile_updates", hash: "#/updates", waitExpr: 'document.querySelector("#app .loading") === null' },
    ];
    for (const r of mobileRoutes) {
      if (r.label === "mobile_detail" && !detailIds[0]) continue;
      await cdp.navigate(`${targetUrl}/${r.hash}`);
      const okWait = await cdp.waitFor(r.waitExpr);
      const ov = await checkViewportAndOverflow(390);
      record(r.label, okWait && ov.ok, `overflow=${ov.scrollWidth}/${ov.innerWidth}`);
    }

    await cdp.navigate(`${targetUrl}/#/`);
    const mobCollapsedOk = await cdp.waitFor(
      '(() => { const f = document.querySelector("#lib-filters-panel"); const q = document.querySelector("#lib-quick-strip"); return Boolean(f && q && getComputedStyle(f).display === "none" && getComputedStyle(q).display === "none"); })()',
    );
    await cdp.eval(`document.querySelector("#lib-filters-toggle")?.click()`);
    const mobExpandedOk = await cdp.waitFor(
      '(() => { const f = document.querySelector("#lib-filters-panel"); return Boolean(f && getComputedStyle(f).display !== "none"); })()',
    );
    await cdp.eval(`document.querySelector("#lib-quick-toggle")?.click()`);
    const mobQuickExpandedOk = await cdp.waitFor(
      '(() => { const q = document.querySelector("#lib-quick-strip"); return Boolean(q && getComputedStyle(q).display !== "none"); })()',
    );
    const mobExpandedOv = await checkViewportAndOverflow(390);
    record(
      "mobile_home_collapsible_filters",
      mobCollapsedOk && mobExpandedOk && mobQuickExpandedOk && mobExpandedOv.ok,
      `collapsed=${mobCollapsedOk} filters=${mobExpandedOk} quick=${mobQuickExpandedOk} overflow=${mobExpandedOv.scrollWidth}/${mobExpandedOv.innerWidth}`,
    );

    await cdp.eval(`document.querySelector("#lang-toggle")?.click()`);
    const mobZhReady = await cdp.waitFor(
      'document.documentElement.lang === "zh-CN" && /[\\u4e00-\\u9fff]/.test(document.querySelector("#nav-connect")?.textContent || "") && /[\\u4e00-\\u9fff]/.test(document.querySelector("#lang-toggle")?.textContent || "")',
    );
    const mobZhOv = await checkViewportAndOverflow(390);
    record("mobile_home_zh", mobZhReady && mobZhOv.ok, `overflow=${mobZhOv.scrollWidth}/${mobZhOv.innerWidth}`);

    await new Promise((r) => setTimeout(r, 250));
    const checksOk = checks.every((c) => c.ok);
    const ok = checksOk && pageErrors.length === 0 && consoleErrors.length === 0 && httpErrors.length === 0;

    return {
      ok,
      targetUrl,
      chromePath,
      seed,
      sampledDetails: detailIds.length,
      checks,
      pageErrors,
      consoleErrors,
      httpErrors,
      durationMs: Date.now() - t0,
    };
  } finally {
    cdp?.close();
    if (chrome) {
      await stopChromeProcess(chrome.proc, chrome.userDataDir);
    }
    if (localServer) {
      await localServer.close();
    }
  }
}

function readIntArg(prefix: string, fallback: number | undefined): number | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (!hit) return fallback;
  const n = Number.parseInt(hit.slice(prefix.length), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

async function main(): Promise<void> {
  const urlArg = process.argv.find((a) => a.startsWith("--url="));
  const dbArg = process.argv.find((a) => a.startsWith("--db="));
  const asJson = process.argv.includes("--json");

  const report = await runBrowserE2E({
    targetUrl: urlArg ? urlArg.slice("--url=".length) : undefined,
    dbPath: dbArg ? path.resolve(dbArg.slice("--db=".length)) : undefined,
    perPlatform: readIntArg("--per-platform=", undefined),
    perLang: readIntArg("--per-lang=", undefined),
    maxDetails: readIntArg("--max-details=", undefined),
    seed: readIntArg("--seed=", undefined),
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Layer 4 Browser E2E (${report.targetUrl}, seed=${report.seed}, sampledDetails=${report.sampledDetails}, ${report.durationMs}ms):`,
    );
    for (const c of report.checks) {
      console.log(`  [${c.ok ? "PASS" : "FAIL"}] ${c.name}: ${c.detail}`);
    }
    if (report.pageErrors.length > 0) console.log("Page errors:", report.pageErrors);
    if (report.consoleErrors.length > 0) console.log("Console errors:", report.consoleErrors);
    if (report.httpErrors.length > 0) console.log("HTTP errors:", report.httpErrors);
    console.log(
      `Summary: ${report.ok ? "OK" : "FAILED"} (checks=${report.checks.filter((c) => c.ok).length}/${report.checks.length}, pageErrors=${report.pageErrors.length}, consoleErrors=${report.consoleErrors.length}, httpErrors=${report.httpErrors.length})`,
    );
  }
  if (!report.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
