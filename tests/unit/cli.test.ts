import { execFile } from "node:child_process";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createV3App } from "../../src/server/api.js";
import {
  buildSourceInstallOptions,
  CLI_VERSION,
  parseCliArgs,
  runCli,
  sanitizeTerminalText,
  selectSourcesForVersion,
  validateApiBaseUrl,
} from "../../packages/cli/lib/cli.js";

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_BIN = path.join(PROJECT_ROOT, "packages/cli/bin/skillplexity.js");

interface CapturedRun {
  code: number;
  out: string;
  err: string;
}

async function captureRun(
  argv: string[],
  opts: { fetch?: typeof globalThis.fetch; env?: Record<string, string | undefined> } = {},
): Promise<CapturedRun> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    fetch: opts.fetch,
    env: opts.env ?? {},
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("skillplexity CLI unit tests", () => {
  it("parses help, version, search, browse pagination, and info commands", () => {
    expect(parseCliArgs([])).toEqual({ command: "help", subcommand: null });
    expect(parseCliArgs(["--help"])).toEqual({ command: "help", subcommand: null });
    expect(parseCliArgs(["help", "search"])).toEqual({ command: "help", subcommand: "search" });
    expect(parseCliArgs(["search", "--market", "OTHER"])).toMatchObject({
      command: "search",
      opts: { market: "OTHER" },
    });
    expect(parseCliArgs(["info", "-h"])).toEqual({ command: "help", subcommand: "info" });
    expect(parseCliArgs(["--version"])).toEqual({ command: "version" });

    const search = parseCliArgs(
      [
        "search",
        "US",
        "options",
        "volatility",
        "--market",
        "US",
        "--asset-class=option",
        "--execution-mode",
        "runnable_script",
        "--philosophy",
        "arbitrage",
        "--access-tier",
        "free",
        "--lang",
        "en",
        "--updated",
        "30d",
        "--sort",
        "downloads",
        "--limit",
        "5",
        "--page=10",
        "--json",
      ],
      { SKILLPLEXITY_API_BASE: "https://skillplexity.com/" },
    );
    expect(search).toEqual({
      command: "search",
      opts: {
        query: "US options volatility",
        market: "US",
        assetClass: "option",
        executionMode: "runnable_script",
        investmentPhilosophy: "arbitrage",
        accessTier: "free",
        language: "en",
        updatedWithin: "30d",
        sort: "downloads",
        limit: 5,
        page: 10,
        json: true,
        baseUrl: "https://skillplexity.com",
      },
    });

    const browseDeep = parseCliArgs(["search", "--market", "US", "--access-tier", "free", "--page", "11"], {});
    expect(browseDeep.command).toBe("search");
    if (browseDeep.command === "search") {
      expect(browseDeep.opts.query).toBe("");
      expect(browseDeep.opts.accessTier).toBe("free");
      expect(browseDeep.opts.page).toBe(11);
    }

    const info = parseCliArgs(
      ["info", "obj:02647b4accaf8859", "--version", "ver:abc123", "--json", "--base-url", "http://127.0.0.1:3000/"],
      {},
    );
    expect(info).toEqual({
      command: "info",
      opts: {
        objectId: "obj:02647b4accaf8859",
        versionId: "ver:abc123",
        json: true,
        baseUrl: "http://127.0.0.1:3000",
      },
    });
  });

  it("rejects invalid arguments, search page > 10, dot-only IDs, and unsafe base URLs", async () => {
    const cases: string[][] = [
      ["bogus"],
      ["help", "unknown"],
      ["search", "--unknown-flag", "1"],
      ["search", "--market", "XX"],
      ["search", "--execution-mode", "invalid"],
      ["search", "--sort", "quality"],
      ["search", "--access-tier", "cheap"],
      ["search", "--limit", "0"],
      ["search", "--limit", "51"],
      ["search", "--limit", "abc"],
      ["search", "--page", "501"],
      ["search", "options", "--page", "11"],
      ["search", "--market"],
      ["search", "a".repeat(301)],
      ["search", "--base-url", "http://example.com"],
      ["search", "--base-url", "https://user:pass@skillplexity.com"],
      ["search", "--base-url", "https://skillplexity.com?foo=bar"],
      ["info"],
      ["info", "obj:one", "extra"],
      ["info", ".."],
      ["info", "..."],
      ["info", ".hidden"],
      ["info", "../etc/passwd"],
      ["info", "obj:abc?x=1"],
      ["info", "obj:abc", "--version", ".."],
      ["info", "obj:abc", "--version", "../bad"],
      ["info", "obj:abc", "--unknown", "1"],
    ];

    for (const argv of cases) {
      const res = await captureRun(argv);
      expect(res.code, `expected exit code 2 for ${argv.join(" ")}`).toBe(2);
      expect(res.err).toMatch(/^Error:/);
    }

    expect(validateApiBaseUrl("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(validateApiBaseUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(() => validateApiBaseUrl("ftp://skillplexity.com")).toThrow();
  });

  it("sanitizes ANSI escape sequences in both stdout and stderr diagnostics", async () => {
    const hostile = "\u001b[31mEvil\u001b[0m\u001b]0;pwned\u0007\n\tSkill\u0000Name";
    expect(sanitizeTerminalText(hostile)).toBe("Evil SkillName");
    expect(sanitizeTerminalText("1234567890", 7)).toBe("1234...");

    const errRes = await captureRun(["search", "--market", "\u001b[31mBAD\u001b[0m"]);
    expect(errRes.code).toBe(2);
    expect(errRes.err).not.toContain("\u001b");
    expect(errRes.err).toContain("BAD");

    const apiErrRes = await captureRun(["search", "options"], {
      fetch: (async () =>
        new Response(JSON.stringify({ error: "\u001b[31mboom\u001b[0m" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch,
    });
    expect(apiErrRes.code).toBe(1);
    expect(apiErrRes.err).not.toContain("\u001b");
    expect(apiErrRes.err).toContain("boom");
  });

  it("builds safe native install commands across platforms and enforces version pinning when --version is explicit", () => {
    const pinnedSha = "a".repeat(40);
    const allSources = [
      { versionId: "ver:v1", platform: "modelscope", url: "https://modelscope.cn/skills/@alice/fin-tool" },
      { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/clawhub_bob/stock-pro" },
      { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/solo-skill" },
      { versionId: "ver:v1", platform: "clawhub", url: "https://clawhub.ai/anton-roos/finance" },
      { versionId: "ver:v1", platform: "clawhub", url: "https://clawhub.ai/skills/ambiguous-only" },
      { versionId: "ver:v1", platform: "github", url: `https://github.com/org/repo/blob/${pinnedSha}/skills/alpha/SKILL.md` },
      { versionId: "ver:v1", platform: "github", url: "https://github.com/org/repo" },
      { versionId: null, platform: "github", url: "https://github.com/unversioned/legacy" },
      { versionId: "ver:v1", platform: "github", url: "http://github.com/org/repo" },
      { versionId: "ver:v1", platform: "github", url: "https://github.com:8443/org/repo" },
      { versionId: "ver:v1", platform: "github", url: "https://github.com/org/repo;rm -rf /" },
      { versionId: "ver:v1", platform: "github", url: "https://github.com/org/repo/blob/main/../../etc/passwd" },
      { versionId: "ver:v1", platform: "clawhub", url: "https://clawhub.ai/evil$(id)/slug" },
    ];

    const defaultScoped = selectSourcesForVersion(allSources, "ver:v1", false);
    expect(defaultScoped.some((s) => s.url?.includes("unversioned"))).toBe(false);

    const fallbackUnversioned = selectSourcesForVersion(
      [{ versionId: null, platform: "github", url: "https://github.com/org/repo" }],
      "ver:missing",
      false,
    );
    expect(fallbackUnversioned.length).toBe(1);

    const strictExplicit = selectSourcesForVersion(
      [{ versionId: null, platform: "github", url: "https://github.com/org/repo" }],
      "ver:missing",
      true,
    );
    expect(strictExplicit.length).toBe(0);

    const options = buildSourceInstallOptions(defaultScoped, "alpha-skill");
    expect(options.map((o) => o.command)).toEqual([
      `npx skills add https://github.com/org/repo/tree/${pinnedSha}/skills/alpha --skill alpha-skill`,
      "openclaw skills install @anton-roos/finance",
      "skillhub install stock-pro --dir YOUR_SKILLS_DIR",
      "skillhub install solo-skill --dir YOUR_SKILLS_DIR",
      "modelscope skills add @alice/fin-tool",
    ]);
    expect(options[0].pinned).toBe(true);

    const specialRepoOpts = buildSourceInstallOptions(
      [
        { platform: "github", url: `https://github.com/rollrat/.skills/blob/${pinnedSha}/stock/SKILL.md` },
        { platform: "github", url: `https://github.com/djny45/-MARKET-MIND-AI/blob/${pinnedSha}/SKILL.md` },
        { platform: "github", url: "https://github.com/org/.." },
      ],
      null,
    );
    expect(specialRepoOpts.map((o) => o.command)).toEqual([
      `npx skills add https://github.com/djny45/-MARKET-MIND-AI/tree/${pinnedSha}`,
      `npx skills add https://github.com/rollrat/.skills/tree/${pinnedSha}/stock`,
    ]);

    const explicitOptions = buildSourceInstallOptions(defaultScoped, "alpha-skill", {
      explicitVersion: true,
      versionLabel: "1.2.3",
    });
    expect(explicitOptions.map((o) => o.command)).toEqual([
      `npx skills add https://github.com/org/repo/tree/${pinnedSha}/skills/alpha --skill alpha-skill`,
      "openclaw skills install @anton-roos/finance --version 1.2.3",
    ]);
    expect(explicitOptions.every((o) => o.pinned)).toBe(true);

    const explicitUnpinnedOnly = buildSourceInstallOptions(
      [
        { versionId: "ver:v1", platform: "github", url: "https://github.com/org/repo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/org/solo-skill" },
      ],
      "alpha-skill",
      { explicitVersion: true, versionLabel: null },
    );
    expect(explicitUnpinnedOnly).toEqual([]);
  });

  it("blocks insecure redirects, handles body timeouts, and formats numeric vs HTTP-date Retry-After", async () => {
    const downgrade = await captureRun(["search", "options"], {
      fetch: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://evil.example.com/api/objects/search" },
        })) as typeof globalThis.fetch,
    });
    expect(downgrade.code).toBe(1);
    expect(downgrade.err).toContain("Blocked insecure redirect");

    const credRedirect = await captureRun(["search", "options"], {
      fetch: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://user:pass@skillplexity.com/api" },
        })) as typeof globalThis.fetch,
    });
    expect(credRedirect.code).toBe(1);
    expect(credRedirect.err).toContain("credentials");

    let hops = 0;
    const validHttpsRedirect = await captureRun(["search", "options", "--json"], {
      fetch: (async (url: string | URL | Request) => {
        hops += 1;
        if (hops === 1) {
          return new Response(null, {
            status: 301,
            headers: { location: "https://www.skillplexity.com/api/objects/search?q=options&limit=10&page=1" },
          });
        }
        expect(String(url)).toContain("https://www.skillplexity.com/");
        return new Response(JSON.stringify({ mode: "search", data: [], total: 0, page: 1, totalPages: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof globalThis.fetch,
    });
    expect(validHttpsRedirect.code).toBe(0);
    expect(hops).toBe(2);

    const bodyTimeout = await captureRun(["search", "options"], {
      fetch: (async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          const err = new Error("The operation was aborted due to timeout");
          err.name = "TimeoutError";
          throw err;
        },
      })) as unknown as typeof globalThis.fetch,
    });
    expect(bodyTimeout.code).toBe(1);
    expect(bodyTimeout.err).toContain("Timed out reading HTTP 200 response body");

    const res404 = await captureRun(["info", "obj:missing"], {
      fetch: (async () =>
        new Response(JSON.stringify({ error: "Object not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })) as typeof globalThis.fetch,
    });
    expect(res404.code).toBe(1);
    expect(res404.err).toContain("HTTP 404");
    expect(res404.err).toContain("Object not found");

    const res429Seconds = await captureRun(["search", "options"], {
      fetch: (async () =>
        new Response(JSON.stringify({ error: { message: "Too many requests" } }), {
          status: 429,
          headers: { "retry-after": "15" },
        })) as typeof globalThis.fetch,
    });
    expect(res429Seconds.code).toBe(1);
    expect(res429Seconds.err).toContain("Retry after 15s.");

    const res429Date = await captureRun(["search", "options"], {
      fetch: (async () =>
        new Response(JSON.stringify({ error: { message: "Too many requests" } }), {
          status: 429,
          headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" },
        })) as typeof globalThis.fetch,
    });
    expect(res429Date.code).toBe(1);
    expect(res429Date.err).toContain("Retry after Wed, 21 Oct 2026 07:28:00 GMT.");
    expect(res429Date.err).not.toContain("GMTs.");

    const resNet = await captureRun(["search", "options"], {
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof globalThis.fetch,
    });
    expect(resNet.code).toBe(1);
    expect(resNet.err).toContain("ECONNREFUSED");
  });

  it("handles info --version end-to-end with multi-version and unversioned sources", async () => {
    const shaV1 = "1".repeat(40);
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.includes("/wiki")) {
        return new Response(
          JSON.stringify({
            objectId: "obj:multi",
            versionId: "ver:v1",
            name: "Multi Version Skill",
            frontmatterName: "multi-skill",
            taxonomy: { accessTier: "free", executionMode: "runnable_script" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          objectId: "obj:multi",
          name: "Multi Version Skill",
          primaryVersionId: "ver:v2",
          downloads: 120,
          versions: [
            { versionId: "ver:v2", versionLabel: "2.0.0", isPrimary: true },
            { versionId: "ver:v1", versionLabel: "1.0.0", isPrimary: false },
          ],
          sources: [
            { versionId: "ver:v1", platform: "github", url: `https://github.com/org/repo/blob/${shaV1}/SKILL.md` },
            { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/org/multi-skill" },
            { versionId: "ver:v2", platform: "github", url: "https://github.com/org/repo" },
            { versionId: null, platform: "clawhub", url: "https://clawhub.ai/org/unversioned" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const res = await captureRun(["info", "obj:multi", "--version", "ver:v1", "--json"], { fetch: mockFetch });
    expect(res.code).toBe(0);
    expect(seenUrls.some((u) => u.includes("/objects/obj%3Amulti?versionId=ver%3Av1"))).toBe(true);
    expect(seenUrls.some((u) => u.includes("/objects/obj%3Amulti/wiki?versionId=ver%3Av1"))).toBe(true);
    const parsed = JSON.parse(res.out) as { installOptions: { command: string; pinned: boolean }[] };
    expect(parsed.installOptions).toHaveLength(1);
    expect(parsed.installOptions[0].pinned).toBe(true);
    expect(parsed.installOptions[0].command).toBe(
      `npx skills add https://github.com/org/repo/tree/${shaV1} --skill multi-skill`,
    );

    const human = await captureRun(["info", "obj:multi", "--version", "ver:v1"], { fetch: mockFetch });
    expect(human.code).toBe(0);
    expect(human.out).toContain("1.0.0 (ver:v1)");
    expect(human.out).not.toContain("unversioned");
    expect(human.out).not.toContain("skillhub install");
  });

  it("handles SkillHub multi-publisher ambiguity, cross-version conflict, 68-char prefixed namespaces, and malformed URLs", async () => {
    const sameVer = buildSourceInstallOptions(
      [
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/demo" },
      ],
      null,
    );
    expect(sameVer).toHaveLength(3);
    expect(sameVer.every((o) => o.command === null)).toBe(true);
    expect(new Set(sameVer.map((o) => o.sourceUrl))).toEqual(
      new Set([
        "https://skillhub.cn/skills/alice/demo",
        "https://skillhub.cn/skills/bob/demo",
        "https://skillhub.cn/skills/demo",
      ]),
    );

    const crossVer = buildSourceInstallOptions(
      [{ versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" }],
      null,
      {
        allSources: [
          { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
          { versionId: "ver:v2", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo" },
        ],
      },
    );
    expect(crossVer).toHaveLength(1);
    expect(crossVer[0].command).toBeNull();
    expect(crossVer[0].sourceUrl).toBe("https://skillhub.cn/skills/alice/demo");

    const base60 = "a".repeat(60);
    const prefixed68 = `clawhub_${base60}`;
    const orderA = buildSourceInstallOptions(
      [
        { versionId: "ver:v1", platform: "skillhub", url: `https://skillhub.cn/skills/${base60}/long-skill` },
        { versionId: "ver:v1", platform: "skillhub", url: `https://skillhub.cn/skills/${prefixed68}/long-skill` },
      ],
      null,
    );
    const orderB = buildSourceInstallOptions(
      [
        { versionId: "ver:v1", platform: "skillhub", url: `https://skillhub.cn/skills/${prefixed68}/long-skill` },
        { versionId: "ver:v1", platform: "skillhub", url: `https://skillhub.cn/skills/${base60}/long-skill` },
      ],
      null,
    );
    for (const opts of [orderA, orderB]) {
      expect(opts).toHaveLength(1);
      expect(opts[0].sourceUrl).toBe(`https://skillhub.cn/skills/${prefixed68}/long-skill`);
      expect(opts[0].publisher).toBe(prefixed68);
      expect(opts[0].command).toBe("skillhub install long-skill --dir YOUR_SKILLS_DIR");
    }

    const malformed = buildSourceInstallOptions(
      [
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn:8443/skills/alice/demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/x/../demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo?foo=bar" },
      ],
      null,
    );
    expect(malformed).toEqual([]);

    const whitespaceRejected = buildSourceInstallOptions(
      [
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo " },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/carol/demo\n" },
        { versionId: "ver:v1", platform: "skillhub", url: " https://skillhub.cn/skills/dave/demo" },
      ],
      null,
    );
    expect(whitespaceRejected).toHaveLength(1);
    expect(whitespaceRejected[0].sourceUrl).toBe("https://skillhub.cn/skills/alice/demo");
    expect(whitespaceRejected[0].command).toBe("skillhub install demo --dir YOUR_SKILLS_DIR");

    const ambigFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/wiki")) {
        return new Response(
          JSON.stringify({ objectId: "obj:ambig", versionId: "ver:v1", frontmatterName: "demo" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          objectId: "obj:ambig",
          name: "Demo",
          primaryVersionId: "ver:v1",
          versions: [{ versionId: "ver:v1", versionLabel: "1.0.0" }, { versionId: "ver:v2", versionLabel: "2.0.0" }],
          sources: [
            { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
            { versionId: "ver:v2", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const ambigHuman = await captureRun(["info", "obj:ambig"], { fetch: ambigFetch });
    expect(ambigHuman.code).toBe(0);
    expect(ambigHuman.out).toContain("[link-only]");
    expect(ambigHuman.out).toContain("https://skillhub.cn/skills/alice/demo");
    expect(ambigHuman.out).not.toContain("skillhub install demo");
    expect(ambigHuman.out).not.toMatch(/^\s+null$/m);

    const ambigJson = await captureRun(["info", "obj:ambig", "--json"], { fetch: ambigFetch });
    expect(ambigJson.code).toBe(0);
    const parsedAmbig = JSON.parse(ambigJson.out) as { installOptions: { command: string | null; sourceUrl: string }[] };
    expect(parsedAmbig.installOptions).toHaveLength(1);
    expect(parsedAmbig.installOptions[0].command).toBeNull();
    expect(parsedAmbig.installOptions[0].sourceUrl).toBe("https://skillhub.cn/skills/alice/demo");
  });
});

describe("skillplexity CLI E2E against local demo API server", () => {
  let server: http.Server | null = null;
  let closeDb: (() => void) | null = null;
  let baseUrl = "";
  let sampleObjectId = "";

  beforeAll(async () => {
    const demoDbPath = path.join(PROJECT_ROOT, "data/demo/skills-demo.db");
    const { app, db } = createV3App({
      dbPath: demoDbPath,
      geminiClient: null,
      enableLogger: false,
    });
    closeDb = () => db.close();

    const srv = http.createServer(async (req, res) => {
      try {
        const origin = `http://${req.headers.host || "127.0.0.1"}`;
        const webReq = new Request(`${origin}${req.url || "/"}`, {
          method: req.method || "GET",
          headers: req.headers as Record<string, string>,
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
    });
    server = srv;

    await new Promise<void>((resolve) => {
      srv.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = srv.address();
    if (!addr || typeof addr !== "object") {
      throw new Error("Failed to bind local test server");
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const browseRes = await fetch(`${baseUrl}/api/objects/search?limit=1`);
    const browseJson = (await browseRes.json()) as { data: { objectId: string }[] };
    sampleObjectId = browseJson.data[0].objectId;
  });

  afterAll(async () => {
    const srv = server;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    closeDb?.();
  });

  it("executes bin/skillplexity.js for --version, search, and info in human and JSON modes", async () => {
    const ver = await execFileAsync(process.execPath, [CLI_BIN, "--version"]);
    expect(ver.stdout.trim()).toBe(CLI_VERSION);

    const searchHuman = await execFileAsync(process.execPath, [
      CLI_BIN,
      "search",
      "--base-url",
      baseUrl,
      "--limit",
      "3",
    ]);
    expect(searchHuman.stdout).toContain("Browse catalog");
    expect(searchHuman.stdout).toContain(sampleObjectId);
    expect(searchHuman.stdout).toContain("skillplexity info <objectId>");

    const searchJson = await execFileAsync(process.execPath, [
      CLI_BIN,
      "search",
      "--base-url",
      baseUrl,
      "--limit",
      "2",
      "--json",
    ]);
    const parsedSearch = JSON.parse(searchJson.stdout) as { data: { objectId: string }[]; total: number };
    expect(parsedSearch.total).toBe(15);
    expect(parsedSearch.data.length).toBe(2);

    const infoHuman = await execFileAsync(process.execPath, [
      CLI_BIN,
      "info",
      sampleObjectId,
      "--base-url",
      baseUrl,
    ]);
    expect(infoHuman.stdout).toContain(`Object ID:  ${sampleObjectId}`);
    expect(infoHuman.stdout).toContain("Native install options");

    const infoJson = await execFileAsync(process.execPath, [
      CLI_BIN,
      "info",
      sampleObjectId,
      "--base-url",
      baseUrl,
      "--json",
    ]);
    const parsedInfo = JSON.parse(infoJson.stdout) as {
      object: { objectId: string };
      wiki: { objectId: string };
      installOptions: { command: string }[];
    };
    expect(parsedInfo.object.objectId).toBe(sampleObjectId);
    expect(parsedInfo.wiki.objectId).toBe(sampleObjectId);
    expect(Array.isArray(parsedInfo.installOptions)).toBe(true);
  });
});
