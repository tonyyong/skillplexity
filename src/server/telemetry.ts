import * as fs from "node:fs";
import { isIP } from "node:net";
import * as path from "node:path";

export type TelemetryChannel = "web" | "mcp" | "cli" | "api";

export type TelemetryClientFamily =
  | "skillplexity-cli"
  | "browser"
  | "mcp-client"
  | "curl"
  | "python"
  | "node"
  | "bot"
  | "other";

export type TelemetryEventName =
  | "page_entry"
  | "page_view"
  | "api_search"
  | "api_browse"
  | "skill_view"
  | "install_resolve"
  | "mcp_search"
  | "mcp_get_skill"
  | "mcp_inspect_skills"
  | "mcp_rpc"
  | "catalog_meta"
  | "copy_install"
  | "outbound_click"
  | "issue_report_open";

export interface TelemetryRecord {
  severity: "INFO";
  logType: "skillplexity_event";
  ts: string;
  event: TelemetryEventName;
  channel: TelemetryChannel;
  client: TelemetryClientFamily;
  clientVersion?: string;
  refererHost?: string;
  status?: number;
  latencyMs?: number;
  [key: string]: unknown;
}

export interface TelemetryOptions {
  enabled?: boolean;
  logPath?: string;
  sink?: (record: TelemetryRecord) => void;
}

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const CLI_UA_RE = /^skillplexity-cli\/([0-9A-Za-z._+-]{1,32})/i;
const BOT_UA_RE =
  /\b(?:bot|crawler|spider|slurp|googlebot|bingbot|gptbot|claudebot|anthropic-ai|headlesschrome|lighthouse|uptime|monitor|checkly|pingdom)\b/i;
const CURL_UA_RE = /\b(?:curl|wget|httpie)\b/i;
const PYTHON_UA_RE = /\b(?:python-requests|python-httpx|python-urllib|aiohttp|python\/)\b/i;
const NODE_UA_RE = /\b(?:undici|node-fetch|axios|got\/|node)\b/i;
const MCP_UA_RE = /\b(?:modelcontextprotocol|mcp|claude|codex|gemini(?:-?cli)?|cursor|windsurf|opencode|openclaw|antigravity|hermes)\b/i;
const BROWSER_UA_RE = /\b(?:mozilla\/|chrome\/|safari\/|firefox\/|edg\/)\b/i;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const SAFE_PROVIDER_RE = /^[a-z0-9._-]{1,32}$/;

const ALLOWED_CLIENT_EVENTS = new Set([
  "page_view",
  "copy_install",
  "outbound_click",
  "issue_report_open",
]);
const ALLOWED_PAGES = new Set(["library", "object", "connect", "updates"]);
const ALLOWED_UI_LANGS = new Set(["en", "zh"]);
const ALLOWED_COPY_TARGETS = new Set([
  "skill_cli",
  "quick_skill",
  "quick_mcp",
  "connect_skill",
  "connect_mcp",
  "connect_rest",
  "starter_prompt",
]);
const ALLOWED_OUTBOUND_KINDS = new Set(["upstream", "cli_docs", "report_issue"]);
const ALLOWED_ISSUE_CATEGORIES = new Set([
  "broken_link",
  "install_error",
  "wrong_metadata",
  "access_tier",
  "access_pricing",
  "takedown",
  "other",
]);

export function sanitizeLogString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(CTRL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function classifyClient(userAgent: string | null | undefined): {
  client: TelemetryClientFamily;
  clientVersion?: string;
} {
  const ua = (userAgent ?? "").trim();
  if (!ua) return { client: "other" };
  const cliMatch = CLI_UA_RE.exec(ua);
  if (cliMatch) {
    return { client: "skillplexity-cli", clientVersion: cliMatch[1] };
  }
  if (BOT_UA_RE.test(ua)) return { client: "bot" };
  if (CURL_UA_RE.test(ua)) return { client: "curl" };
  if (PYTHON_UA_RE.test(ua)) return { client: "python" };
  if (MCP_UA_RE.test(ua)) return { client: "mcp-client" };
  if (BROWSER_UA_RE.test(ua)) return { client: "browser" };
  if (NODE_UA_RE.test(ua)) return { client: "node" };
  return { client: "other" };
}

export function extractRefererHost(referer: string | null | undefined): string | undefined {
  if (!referer) return undefined;
  try {
    const parsed = new URL(referer);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const rawHost = parsed.hostname.toLowerCase();
    const unbracketed = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    if (!unbracketed || isIP(unbracketed) !== 0) return undefined;
    return sanitizeLogString(unbracketed, 120);
  } catch {
    return undefined;
  }
}

export function detectChannel(headers: Headers, forcedChannel?: TelemetryChannel): TelemetryChannel {
  if (forcedChannel) return forcedChannel;
  if (headers.get("x-skillplexity-channel")?.trim().toLowerCase() === "web") {
    return "web";
  }
  if (classifyClient(headers.get("user-agent")).client === "skillplexity-cli") {
    return "cli";
  }
  return "api";
}

export function compactFilters(
  filters: Record<string, string | undefined>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) {
    const clean = sanitizeLogString(v, 64);
    if (clean) out[k] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface ParsedClientEvent {
  event: "page_view" | "copy_install" | "outbound_click" | "issue_report_open";
  fields: Record<string, unknown>;
}

function parseSafeOptionalId(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (!SAFE_ID_RE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

function parseSafeOptionalProvider(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim().toLowerCase();
  if (!SAFE_PROVIDER_RE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

export function parseClientEventPayload(
  raw: unknown,
): { ok: true; value: ParsedClientEvent } | { ok: false; message: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "Event payload must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const event = typeof obj.event === "string" ? obj.event.trim() : "";
  if (!ALLOWED_CLIENT_EVENTS.has(event)) {
    return { ok: false, message: "Unsupported telemetry event type." };
  }

  const objectId = parseSafeOptionalId(obj.objectId);
  if (!objectId.ok) return { ok: false, message: "Invalid objectId." };
  const versionId = parseSafeOptionalId(obj.versionId);
  if (!versionId.ok) return { ok: false, message: "Invalid versionId." };
  const provider = parseSafeOptionalProvider(obj.provider);
  if (!provider.ok) return { ok: false, message: "Invalid provider." };

  let uiLangRaw: string | undefined;
  if (obj.uiLang !== undefined && obj.uiLang !== null && obj.uiLang !== "") {
    if (typeof obj.uiLang !== "string") {
      return { ok: false, message: "Invalid uiLang." };
    }
    uiLangRaw = obj.uiLang.trim().toLowerCase();
    if (!ALLOWED_UI_LANGS.has(uiLangRaw)) {
      return { ok: false, message: "Invalid uiLang." };
    }
  }

  if (event === "page_view") {
    const page = typeof obj.page === "string" ? obj.page.trim() : "";
    if (!ALLOWED_PAGES.has(page)) {
      return { ok: false, message: "Invalid page value for page_view." };
    }
    return {
      ok: true,
      value: {
        event: "page_view",
        fields: {
          page,
          ...(objectId.value ? { objectId: objectId.value } : {}),
          ...(versionId.value ? { versionId: versionId.value } : {}),
          ...(uiLangRaw ? { uiLang: uiLangRaw } : {}),
        },
      },
    };
  }

  if (event === "copy_install") {
    const target = typeof obj.target === "string" ? obj.target.trim() : "";
    if (!ALLOWED_COPY_TARGETS.has(target)) {
      return { ok: false, message: "Invalid target value for copy_install." };
    }
    return {
      ok: true,
      value: {
        event: "copy_install",
        fields: {
          target,
          ...(objectId.value ? { objectId: objectId.value } : {}),
          ...(provider.value ? { provider: provider.value } : {}),
          ...(uiLangRaw ? { uiLang: uiLangRaw } : {}),
        },
      },
    };
  }

  if (event === "outbound_click") {
    const kind = typeof obj.kind === "string" ? obj.kind.trim() : "";
    if (!ALLOWED_OUTBOUND_KINDS.has(kind)) {
      return { ok: false, message: "Invalid kind value for outbound_click." };
    }
    return {
      ok: true,
      value: {
        event: "outbound_click",
        fields: {
          kind,
          ...(objectId.value ? { objectId: objectId.value } : {}),
          ...(provider.value ? { provider: provider.value } : {}),
        },
      },
    };
  }

  const category = typeof obj.category === "string" ? obj.category.trim() : "";
  if (!ALLOWED_ISSUE_CATEGORIES.has(category)) {
    return { ok: false, message: "Invalid category value for issue_report_open." };
  }
  if (!objectId.value) {
    return { ok: false, message: "objectId is required for issue_report_open." };
  }
  return {
    ok: true,
    value: {
      event: "issue_report_open",
      fields: {
        category,
        objectId: objectId.value,
        ...(versionId.value ? { versionId: versionId.value } : {}),
        ...(provider.value ? { provider: provider.value } : {}),
        ...(uiLangRaw ? { uiLang: uiLangRaw } : {}),
      },
    },
  };
}

const MAX_QUEUED_LOG_LINES = 500;
let stdoutPipeGuardInstalled = false;

function ensureStdoutPipeGuard(): void {
  if (stdoutPipeGuardInstalled) return;
  stdoutPipeGuardInstalled = true;
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") return;
  });
}

export class TelemetryLogger {
  private readonly enabled: boolean;
  private readonly logPath: string | null;
  private readonly sink: ((record: TelemetryRecord) => void) | null;
  private dirReadyPromise: Promise<void> | null = null;
  private readonly pendingLines: string[] = [];
  private flushing = false;

  constructor(opts: TelemetryOptions = {}) {
    const envEnabled = process.env.TELEMETRY_ENABLED?.trim().toLowerCase();
    this.enabled = opts.enabled ?? (envEnabled !== "false");
    const rawPath = (opts.logPath ?? process.env.TELEMETRY_LOG_PATH ?? "").trim();
    this.logPath = rawPath ? path.resolve(rawPath) : null;
    this.sink = opts.sink ?? null;
  }

  private enqueueFileWrite(line: string): void {
    if (!this.logPath) return;
    if (this.pendingLines.length >= MAX_QUEUED_LOG_LINES) return;
    this.pendingLines.push(line);
    if (this.flushing) return;
    this.flushing = true;
    void this.flushFileQueue();
  }

  private async flushFileQueue(): Promise<void> {
    if (!this.logPath) {
      this.flushing = false;
      return;
    }
    try {
      this.dirReadyPromise ??= fs.promises
        .mkdir(path.dirname(this.logPath), { recursive: true })
        .then(() => undefined);
      await this.dirReadyPromise;
      while (this.pendingLines.length > 0) {
        const batch = this.pendingLines.splice(0, 64).join("");
        await fs.promises.appendFile(this.logPath, batch, "utf8");
      }
    } catch {
      this.pendingLines.length = 0;
    } finally {
      this.flushing = false;
    }
  }

  emitFromHeaders(
    event: TelemetryEventName,
    headers: Headers,
    fields: Record<string, unknown> = {},
    opts: { channel?: TelemetryChannel; status?: number; latencyMs?: number } = {},
  ): void {
    if (!this.enabled) return;
    try {
      const { client, clientVersion } = classifyClient(headers.get("user-agent"));
      const refererHost = extractRefererHost(headers.get("referer"));
      const channel = detectChannel(headers, opts.channel);
      const record: TelemetryRecord = {
        severity: "INFO",
        logType: "skillplexity_event",
        ts: new Date().toISOString(),
        event,
        channel,
        client,
        ...(clientVersion ? { clientVersion } : {}),
        ...(refererHost ? { refererHost } : {}),
        ...(opts.status !== undefined ? { status: opts.status } : {}),
        ...(opts.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(opts.latencyMs)) } : {}),
      };
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined) continue;
        if (typeof v === "string") {
          const clean = sanitizeLogString(v, k === "query" ? 200 : 160);
          if (clean !== undefined) record[k] = clean;
        } else {
          record[k] = v;
        }
      }
      if (this.sink) {
        this.sink(record);
        return;
      }
      const line = `${JSON.stringify(record)}\n`;
      if (process.stdout.writable && !process.stdout.destroyed) {
        ensureStdoutPipeGuard();
        process.stdout.write(line, () => undefined);
      }
      if (this.logPath) {
        this.enqueueFileWrite(line);
      }
    } catch {
    }
  }
}
