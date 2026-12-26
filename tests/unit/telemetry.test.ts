import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { HybridSearchEngine } from "../../src/core/search-engine.js";
import { DEMO_DB_PATH } from "../../src/core/db.js";
import { l2Normalize, type DecisionAnswer, type GeminiV3Client } from "../../src/core/gemini-client.js";
import { createV3App } from "../../src/server/api.js";
import {
  classifyClient,
  detectChannel,
  extractRefererHost,
  extractTraceTag,
  hashMcpSessionId,
  MAX_LOG_LINE_BYTES,
  parseClientEventPayload,
  redactSensitiveText,
  sanitizeLogString,
  sanitizeMultilineLogString,
  TelemetryLogger,
  type TelemetryRecord,
} from "../../src/server/telemetry.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEMO_DB = path.join(PROJECT_ROOT, "data/demo/skills-demo.db");

describe("structured access telemetry and event logging", () => {
  it("classifies clients, channels, referer hosts, and sanitizes hostile strings", () => {
    expect(classifyClient("skillplexity-cli/0.1.0")).toEqual({
      client: "skillplexity-cli",
      clientVersion: "0.1.0",
    });
    expect(classifyClient("Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36")).toEqual({
      client: "browser",
    });
    expect(classifyClient("curl/8.7.1")).toEqual({ client: "curl" });
    expect(classifyClient("Googlebot/2.1")).toEqual({ client: "bot" });
    expect(classifyClient("Claude-Code-MCP/1.0")).toEqual({ client: "mcp-client" });
    expect(classifyClient("GeminiCLI/0.1.0")).toEqual({ client: "mcp-client" });
    expect(classifyClient("Cline/3.12.0")).toEqual({ client: "mcp-client" });
    expect(classifyClient("RooCode/1.0")).toEqual({ client: "mcp-client" });

    expect(extractTraceTag(new Headers({ "x-skillplexity-trace": "tony-cline:run1" }))).toBe(
      "tony-cline:run1",
    );
    expect(extractTraceTag(new Headers({ "x-trace-tag": "gemini-dev" }))).toBeUndefined();
    expect(extractTraceTag(new Headers({ "x-skillplexity-trace": "bad tag with spaces" }))).toBeUndefined();
    expect(extractTraceTag(new Headers({ "x-skillplexity-trace": "a".repeat(64) }))).toBe("a".repeat(64));
    expect(extractTraceTag(new Headers({ "x-skillplexity-trace": "a".repeat(65) }))).toBeUndefined();
    expect(
      extractTraceTag(new Headers({ "x-skillplexity-trace": `${"a".repeat(64)} /invalid` })),
    ).toBeUndefined();
    expect(sanitizeMultilineLogString("# Title\r\n- item\t1\u0007\n", 100)).toEqual({
      text: "# Title\n- item\t1",
      truncated: false,
    });
    expect(
      redactSensitiveText(
        "https://user:pass@example.com/path?token=secret123 Bearer abcdef123456 203.0.113.42 [2001:db8::1] sk-1234567890abcdef",
      ),
    ).not.toMatch(/user:pass|secret123|abcdef123456|203\.0\.113\.42|2001:db8::1|sk-1234567890abcdef/);

    const webHeaders = new Headers({ "x-skillplexity-channel": "web", "user-agent": "Mozilla/5.0" });
    expect(detectChannel(webHeaders)).toBe("web");
    const cliHeaders = new Headers({ "user-agent": "skillplexity-cli/0.1.0" });
    expect(detectChannel(cliHeaders)).toBe("cli");
    const apiHeaders = new Headers({ "user-agent": "curl/8.7.1" });
    expect(detectChannel(apiHeaders)).toBe("api");
    expect(detectChannel(apiHeaders, "mcp")).toBe("mcp");

    expect(extractRefererHost("https://news.ycombinator.com/item?id=123&secret=abc")).toBe(
      "news.ycombinator.com",
    );
    expect(extractRefererHost("http://203.0.113.10/private")).toBeUndefined();
    expect(extractRefererHost("http://[::1]:3000/test")).toBeUndefined();
    expect(extractRefererHost("javascript:alert(1)")).toBeUndefined();

    expect(sanitizeLogString("hello\r\n{\"injected\":true}\t  world", 40)).toBe(
      "hello {\"injected\":true} world",
    );
    expect(sanitizeLogString("a".repeat(250), 200)?.length).toBe(200);
    expect(sanitizeLogString("a".repeat(350), 300)?.length).toBe(300);
  });

  it("validates SPA telemetry event payloads strictly", () => {
    expect(parseClientEventPayload({ event: "page_view", page: "library", uiLang: "en" })).toEqual({
      ok: true,
      value: { event: "page_view", fields: { page: "library", uiLang: "en" } },
    });
    expect(
      parseClientEventPayload({
        event: "issue_report_open",
        objectId: "obj:1234567890abcdef",
        category: "broken_link",
        provider: "github",
        uiLang: "zh",
      }),
    ).toEqual({
      ok: true,
      value: {
        event: "issue_report_open",
        fields: {
          category: "broken_link",
          objectId: "obj:1234567890abcdef",
          provider: "github",
          uiLang: "zh",
        },
      },
    });

    expect(parseClientEventPayload({ event: "arbitrary_custom_event" }).ok).toBe(false);
    expect(parseClientEventPayload({ event: "issue_report_open", category: "broken_link" }).ok).toBe(false);
    expect(
      parseClientEventPayload({
        event: "page_view",
        page: "object",
        objectId: "bad id with spaces",
      }).ok,
    ).toBe(false);
    expect(
      parseClientEventPayload({
        event: "copy_install",
        target: "not_allowed",
      }).ok,
    ).toBe(false);
  });

  it("records structured events across web, CLI, REST, legacy, and MCP routes without logging /health", async () => {
    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
      telemetryRateLimit: { maxRequests: 5, windowMs: 60_000 },
    });

    try {
      const healthRes = await app.fetch(new Request("http://localhost/health"));
      expect(healthRes.status).toBe(200);
      expect(events).toHaveLength(0);

      const homeRes = await app.fetch(
        new Request("http://localhost/", {
          headers: {
            "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
            referer: "https://github.com/tonyyong/skillplexity",
          },
        }),
      );
      expect(homeRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        logType: "skillplexity_event",
        event: "page_entry",
        channel: "web",
        client: "browser",
        refererHost: "github.com",
        status: 200,
      });

      const cliBrowseRes = await app.fetch(
        new Request("http://localhost/api/objects/search?limit=5&market=US", {
          headers: { "user-agent": "skillplexity-cli/0.1.0" },
        }),
      );
      expect(cliBrowseRes.status).toBe(200);
      const cliBrowseJson = (await cliBrowseRes.json()) as {
        data: { objectId: string; primarySkillId: string }[];
      };
      expect(cliBrowseJson.data.length).toBeGreaterThan(0);
      const firstObjId = cliBrowseJson.data[0].objectId;
      expect(events.at(-1)).toMatchObject({
        event: "api_browse",
        channel: "cli",
        client: "skillplexity-cli",
        clientVersion: "0.1.0",
        route: "objects_search",
        filters: { market: "US" },
        status: 200,
      });

      const webSearchRes = await app.fetch(
        new Request("http://localhost/objects/search?q=sec%0Ainjected&language=en", {
          headers: {
            "x-skillplexity-channel": "web",
            "user-agent": "Mozilla/5.0 Safari/605.1.15",
          },
        }),
      );
      expect(webSearchRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "api_search",
        channel: "web",
        client: "browser",
        query: "sec injected",
        searchEngine: "fts5",
        filters: { language: "en" },
        status: 200,
      });

      const zeroRes = await app.fetch(
        new Request("http://localhost/api/objects/search?q=zzz_nonexistent_skill_99999"),
      );
      expect(zeroRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "api_search",
        channel: "api",
        zeroResults: true,
        abstained: true,
      });

      const objRes = await app.fetch(
        new Request(`http://localhost/api/objects/${encodeURIComponent(firstObjId)}`, {
          headers: { "x-skillplexity-channel": "web" },
        }),
      );
      expect(objRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "skill_view",
        route: "object",
        objectId: firstObjId,
        channel: "web",
        found: true,
      });

      const installRes = await app.fetch(
        new Request(`http://localhost/api/objects/${encodeURIComponent(firstObjId)}/install?agent=codex`, {
          headers: { "user-agent": "curl/8.7.1" },
        }),
      );
      expect(installRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "install_resolve",
        channel: "api",
        client: "curl",
        objectId: firstObjId,
        agent: "codex",
        status: 200,
      });

      const mcpSearchRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Codex-MCP/1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query: "earnings", limit: 3 } },
          }),
        }),
      );
      expect(mcpSearchRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "mcp_search",
        channel: "mcp",
        client: "mcp-client",
        query: "earnings",
        status: 200,
      });

      const mcpGetRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Codex-MCP/1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "inspect_skills", arguments: { objectIds: [firstObjId] } },
          }),
        }),
      );
      expect(mcpGetRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "mcp_inspect_skills",
        channel: "mcp",
        foundCount: 1,
        errorCount: 0,
        status: 200,
      });

      const mcpInitRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/list",
          }),
        }),
      );
      expect(mcpInitRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "mcp_rpc",
        channel: "mcp",
        rpcMethod: "tools/list",
        ok: true,
        status: 200,
      });

      const mcpInvalidToolRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "search_skills", arguments: { unknownField: 1 } },
          }),
        }),
      );
      expect(mcpInvalidToolRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "mcp_rpc",
        channel: "mcp",
        rpcMethod: "tools/call",
        rpcToolName: "search_skills",
        ok: false,
      });
      expect(
        typeof events.at(-1)?.rpcErrorCode === "number" || events.at(-1)?.errorCode === "tool_error",
      ).toBe(true);

      const beaconOk = await app.fetch(
        new Request("http://localhost/api/events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost",
            "user-agent": "Mozilla/5.0 Chrome/130.0.0.0",
          },
          body: JSON.stringify({
            event: "issue_report_open",
            objectId: firstObjId,
            category: "broken_link",
            provider: "github",
            uiLang: "en",
          }),
        }),
      );
      expect(beaconOk.status).toBe(204);
      expect(events.at(-1)).toMatchObject({
        event: "issue_report_open",
        channel: "web",
        objectId: firstObjId,
        category: "broken_link",
        provider: "github",
        status: 204,
      });

      const beaconForeignOrigin = await app.fetch(
        new Request("http://localhost/api/events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ event: "page_view", page: "library" }),
        }),
      );
      expect(beaconForeignOrigin.status).toBe(403);

      const beaconTooLarge = await app.fetch(
        new Request("http://localhost/api/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "page_view", page: "library", pad: "x".repeat(5000) }),
        }),
      );
      expect(beaconTooLarge.status).toBe(413);

      const beaconBadEvent = await app.fetch(
        new Request("http://localhost/api/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "evil_event" }),
        }),
      );
      expect(beaconBadEvent.status).toBe(400);

      for (let i = 0; i < 3; i += 1) {
        await app.fetch(
          new Request("http://localhost/api/events", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ event: "page_view", page: "connect" }),
          }),
        );
      }
      const beaconLimited = await app.fetch(
        new Request("http://localhost/api/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "page_view", page: "connect" }),
        }),
      );
      expect(beaconLimited.status).toBe(429);
    } finally {
      db.close();
    }
  });

  it("enforces global telemetry budget even when client forwarding headers rotate", async () => {
    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
      telemetryRateLimit: { maxRequests: 100, windowMs: 60_000 },
      globalTelemetryRateLimit: { maxRequests: 2, windowMs: 60_000 },
    });
    try {
      for (let i = 1; i <= 2; i += 1) {
        const okRes = await app.fetch(
          new Request("http://localhost/api/events", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": `198.51.100.${i}`,
            },
            body: JSON.stringify({ event: "page_view", page: "library" }),
          }),
        );
        expect(okRes.status).toBe(204);
      }
      const blocked = await app.fetch(
        new Request("http://localhost/api/events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.99",
          },
          body: JSON.stringify({ event: "page_view", page: "library" }),
        }),
      );
      expect(blocked.status).toBe(429);
      expect(events).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("writes JSONL records when telemetryLogPath is configured", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-telemetry-"));
    const logFile = path.join(tmpDir, "events.jsonl");
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      enableTelemetry: true,
      telemetryLogPath: logFile,
    });
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      const res = await app.fetch(new Request("http://localhost/stats"));
      expect(res.status).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      const lines = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as TelemetryRecord);
      expect(lines.length).toBe(1);
      expect(lines[0]).toMatchObject({
        logType: "skillplexity_event",
        event: "catalog_meta",
        route: "stats",
        status: 200,
      });
    } finally {
      process.stdout.write = origWrite;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("logs full request, client, search diagnostics, and bounded response details without altering MCP/API output", async () => {
    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
    });

    try {
      const preflightRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "OPTIONS",
          headers: {
            origin: "https://skillplexity.com",
            "access-control-request-method": "POST",
            "access-control-request-headers": "Content-Type, X-Skillplexity-Trace",
          },
        }),
      );
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get("access-control-allow-headers")).toContain("X-Skillplexity-Trace");

      const initRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Cline/3.12.0",
            "x-skillplexity-trace": "tony-cline",
            "mcp-session-id": "sess-abc-123",
            "mcp-protocol-version": "2025-03-26",
            authorization: "Bearer must-not-log",
            cookie: "sid=must-not-log",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "cline", version: "3.12.0" },
            },
          }),
        }),
      );
      expect(initRes.status).toBe(200);
      const initEv = events.at(-1);
      expect(initEv).toBeDefined();
      expect(initEv).toMatchObject({
        event: "mcp_rpc",
        channel: "mcp",
        client: "mcp-client",
        userAgent: "Cline/3.12.0",
        traceTag: "tony-cline",
        mcpSessionHash: hashMcpSessionId("sess-abc-123"),
        mcpProtocolVersion: "2025-03-26",
        rpcMethod: "initialize",
        clientInfo: { name: "cline", version: "3.12.0" },
      });
      expect(typeof initEv?.requestId).toBe("string");
      expect(String(initEv?.mcpSessionHash)).toHaveLength(16);
      expect(JSON.stringify(initEv)).not.toContain("sess-abc-123");
      expect(JSON.stringify(initEv)).not.toContain("must-not-log");

      const searchRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Cline/3.12.0",
            "x-skillplexity-trace": "tony-cline",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query: "SEC filings", limit: 2 } },
          }),
        }),
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as {
        result: { content: { text: string }[] };
      };
      const returnedPayload = JSON.parse(searchJson.result.content[0].text) as {
        results: { objectId: string; name: string }[];
        page: number;
        hasMore: boolean;
        abstained: boolean;
      };
      expect(returnedPayload.results.length).toBeGreaterThan(0);
      const mcpSearchEv = events.at(-1);
      expect(mcpSearchEv).toMatchObject({
        event: "mcp_search",
        channel: "mcp",
        client: "mcp-client",
        traceTag: "tony-cline",
        query: "SEC filings",
        searchEngine: "fts5",
        fallbackReason: "no_search_engine",
        responsePayload: returnedPayload,
      });

      const targetId = returnedPayload.results[0].objectId;
      const inspectRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "GeminiCLI/0.1.0",
            "x-skillplexity-trace": "tony-gemini",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "inspect_skills",
              arguments: { objectIds: [targetId, "obj:does-not-exist"], agent: "gemini-cli" },
            },
          }),
        }),
      );
      expect(inspectRes.status).toBe(200);
      const inspectJson = (await inspectRes.json()) as {
        result: { content: { text: string }[] };
      };
      const returnedMd = inspectJson.result.content[0].text;
      expect(returnedMd).toContain("obj:does-not-exist");
      const inspectEv = events.at(-1);
      expect(inspectEv).toMatchObject({
        event: "mcp_inspect_skills",
        channel: "mcp",
        client: "mcp-client",
        traceTag: "tony-gemini",
        agent: "gemini-cli",
        foundCount: 1,
        errorCount: 1,
        responseMarkdown: returnedMd.replace("obj:does-not-exist", "[invalid_id]").trim(),
      });
      expect(String(inspectEv?.responseMarkdown)).toContain("\n");
      expect(Array.isArray(inspectEv?.items)).toBe(true);
      expect((inspectEv?.items as { objectId: string }[])[0].objectId).toBe(targetId);
      expect(Array.isArray(inspectEv?.errors)).toBe(true);

      const badCallRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Cline/3.12.0 Bearer ua-secret-999 203.0.113.77",
            "mcp-session-id": "raw-session-secret-888",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "search_skills",
              arguments: {
                query: "sec",
                authorization: "Bearer arg-auth-secret-111",
                cookie: "sid=arg-cookie-secret-222",
                token: "arg-token-secret-333",
              },
            },
          }),
        }),
      );
      expect(badCallRes.status).toBe(200);
      const badEv = events.at(-1);
      expect(badEv).toMatchObject({
        event: "mcp_rpc",
        rpcMethod: "tools/call",
        rpcToolName: "search_skills",
        ok: false,
      });
      const badSerialized = JSON.stringify(badEv);
      expect(badSerialized).not.toContain("arg-auth-secret-111");
      expect(badSerialized).not.toContain("arg-cookie-secret-222");
      expect(badSerialized).not.toContain("arg-token-secret-333");
      expect(badSerialized).not.toContain("ua-secret-999");
      expect(badSerialized).not.toContain("203.0.113.77");
      expect(badSerialized).not.toContain("raw-session-secret-888");
      expect(badEv?.rpcArgSummary).toMatchObject({
        query: "sec",
      });
      expect((badEv?.rpcArgSummary as { argKeys: string[] }).argKeys).toEqual(
        expect.arrayContaining(["query", "authorization", "cookie", "token"]),
      );

      const hostileIdRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "GeminiCLI/0.1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
              name: "inspect_skills",
              arguments: { objectIds: ["bad id token=freeform-secret-444"] },
            },
          }),
        }),
      );
      expect(hostileIdRes.status).toBe(200);
      const hostileJson = (await hostileIdRes.json()) as { result: { content: { text: string }[] } };
      expect(hostileJson.result.content[0].text).toContain("bad id token=freeform-secret-444");
      const hostileEv = events.at(-1);
      expect(hostileEv?.objectIds).toEqual(["[invalid_id]"]);
      expect(JSON.stringify(hostileEv)).not.toContain("freeform-secret-444");

      const emptyTokRes = await app.fetch(new Request("http://localhost/api/objects/search?q=!!!"));
      expect(emptyTokRes.status).toBe(200);
      expect(events.at(-1)).toMatchObject({
        event: "api_search",
        searchEngine: "fts5",
        fallbackReason: "no_search_engine",
        ftsEmptyTokens: true,
      });

      const apiSearchRes = await app.fetch(
        new Request("http://localhost/api/objects/search?q=SEC&limit=2", {
          headers: { "user-agent": "curl/8.7.1", "x-skillplexity-trace": "api-test" },
        }),
      );
      expect(apiSearchRes.status).toBe(200);
      const apiSearchBody = (await apiSearchRes.json()) as { data: Record<string, unknown>[] };
      const apiSearchEv = events.at(-1);
      expect(apiSearchEv).toMatchObject({
        event: "api_search",
        traceTag: "api-test",
        searchEngine: "fts5",
        fallbackReason: "no_search_engine",
      });
      const loggedFirst = (apiSearchEv?.results as Record<string, unknown>[])[0];
      expect(loggedFirst).toMatchObject({
        objectId: targetId,
        primarySkillId: apiSearchBody.data[0].primarySkillId,
        taxonomy: apiSearchBody.data[0].taxonomy,
        implementationQuality: apiSearchBody.data[0].implementationQuality,
      });

      const compatBrowseRes = await app.fetch(new Request("http://localhost/browse?limit=2"));
      expect(compatBrowseRes.status).toBe(200);
      const compatBrowseBody = (await compatBrowseRes.json()) as { data: { objectId: string }[] };
      const compatBrowseEv = events.at(-1);
      expect(compatBrowseEv).toMatchObject({
        event: "api_browse",
        route: "browse",
        resultCount: compatBrowseBody.data.length,
      });
      expect((compatBrowseEv?.results as { objectId: string }[]).map((r) => r.objectId)).toEqual(
        compatBrowseBody.data.map((r) => r.objectId),
      );

      const objDetailRes = await app.fetch(
        new Request(`http://localhost/api/objects/${encodeURIComponent(targetId)}?agent=codex`),
      );
      expect(objDetailRes.status).toBe(200);
      const objEv = events.at(-1);
      expect(objEv).toMatchObject({
        event: "skill_view",
        route: "object",
        objectId: targetId,
        agent: "codex",
      });
      expect(Array.isArray(objEv?.installMethods)).toBe(true);

      const installRes = await app.fetch(
        new Request(`http://localhost/api/objects/${encodeURIComponent(targetId)}/install?agent=codex`),
      );
      expect(installRes.status).toBe(200);
      const installEv = events.at(-1);
      expect(installEv).toMatchObject({
        event: "install_resolve",
        objectId: targetId,
        agent: "codex",
      });
      expect(typeof installEv?.installStatus).toBe("string");

      const bounded: TelemetryRecord[] = [];
      const logger = new TelemetryLogger({ enabled: true, sink: (r) => bounded.push(r) });
      logger.emitFromHeaders(
        "mcp_inspect_skills",
        new Headers({ "user-agent": "Cline/3.12.0" }),
        { query: "x".repeat(320), responseMarkdown: `# Card\n${"line-item-".repeat(25_000)}` },
        { channel: "mcp", status: 200 },
      );
      logger.emitFromHeaders(
        "skill_view",
        new Headers({ "user-agent": "curl/8.7.1" }),
        {
          installMethods: [{ source: "github", command: `cmd ${"\u754c".repeat(70_000)}`, sourceUrl: "https://user:pass@example.com/a?token=leak999" }],
        },
        { channel: "api", status: 200 },
      );
      logger.emitFromHeaders(
        "skill_view",
        new Headers({ "user-agent": "curl/8.7.1" }),
        {
          hugeUnknown: "\u754c".repeat(70_000),
        },
        { channel: "api", status: 200 },
      );
      expect(bounded).toHaveLength(3);
      expect(bounded[0].responseTruncated).toBe(true);
      expect(String(bounded[0].query).length).toBe(300);
      for (const rec of bounded) {
        expect(Buffer.byteLength(`${JSON.stringify(rec)}\n`, "utf8")).toBeLessThanOrEqual(
          MAX_LOG_LINE_BYTES,
        );
      }
      expect(JSON.stringify(bounded[1])).not.toContain("user:pass");
      expect(JSON.stringify(bounded[1])).not.toContain("leak999");

      const memDb = new DatabaseSync(":memory:");
      const origNow = Date.now;
      Date.now = () => 1_700_000_000_000;
      try {
        const mockEngine = new HybridSearchEngine(
          memDb,
          {
            embedText: () => Promise.resolve(new Float32Array(768)),
            decide: () =>
              Promise.resolve({ answers: {}, usage: { total_input_tokens: 0 }, latencyMs: 0 }),
          } as never,
          [],
        );
        const cold = await mockEngine.search("empty pool query");
        expect(cold.cacheHit).toBe(false);
        const warm = await mockEngine.search("empty pool query");
        expect(warm.cacheHit).toBe(true);
      } finally {
        Date.now = origNow;
        memDb.close();
      }
    } finally {
      db.close();
    }
  });

  it("records MCP rate-limit failure telemetry with ok=false", async () => {
    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
      ingressRateLimit: { maxRequests: 1, windowMs: 60_000 },
    });
    try {
      const mkReq = () =>
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Cline/3.12.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query: "sec", token: "never-log-on-429" } },
          }),
        });
      expect((await app.fetch(mkReq())).status).toBe(200);
      expect((await app.fetch(mkReq())).status).toBe(429);
      const rlEv = events.at(-1);
      expect(rlEv).toMatchObject({
        event: "mcp_rpc",
        ok: false,
        errorCode: "rate_limited",
        status: 429,
      });
      expect(JSON.stringify(rlEv)).not.toContain("never-log-on-429");
    } finally {
      db.close();
    }
  });

  it("enforces round-2 redaction, invalid-id masking, truncation tracking, reserved metadata guards, and MCP 500 parity", async () => {
    expect(classifyClient("skillplexity-cli/ghp_0123456789abcdef")).toEqual({
      client: "skillplexity-cli",
    });
    expect(extractTraceTag(new Headers({ "x-skillplexity-trace": "192.0.2.42" }))).toBeUndefined();
    expect(extractTraceTag(new Headers({ "x-skillplexity-trace": "2001:db8::1" }))).toBeUndefined();
    expect(
      extractTraceTag(new Headers({ "x-skillplexity-trace": "ghp_0123456789abcdef" })),
    ).toBeUndefined();

    const redactedQuoted = redactSensitiveText(
      `password="DEMO_QUOTED_PASSWORD" token='DEMO_SINGLE_QUOTED'`,
    );
    expect(redactedQuoted).not.toContain("DEMO_QUOTED_PASSWORD");
    expect(redactedQuoted).not.toContain("DEMO_SINGLE_QUOTED");

    const redactedJson = redactSensitiveText(
      `{"password":"DEMO_JSON_PASSWORD","token":"DEMO_JSON_TOKEN"}`,
    );
    expect(redactedJson).not.toContain("DEMO_JSON_PASSWORD");
    expect(redactedJson).not.toContain("DEMO_JSON_TOKEN");
    expect(JSON.parse(redactedJson)).toEqual({ password: "[REDACTED]", token: "[REDACTED]" });

    const redactedUrl = redactSensitiveText(
      "https://DEMO_USERNAME_ONLY@example.com/path?%74oken=DEMO_ENCODED_TOKEN",
    );
    expect(redactedUrl).not.toContain("DEMO_USERNAME_ONLY");
    expect(redactedUrl).not.toContain("DEMO_ENCODED_TOKEN");

    const redactedCookie = redactSensitiveText("Cookie: sid=DEMO_COOKIE_ONE; theme=DEMO_COOKIE_TWO");
    expect(redactedCookie).not.toContain("DEMO_COOKIE_ONE");
    expect(redactedCookie).not.toContain("DEMO_COOKIE_TWO");

    const direct: TelemetryRecord[] = [];
    const logger = new TelemetryLogger({ enabled: true, sink: (r) => direct.push(r) });
    logger.emitFromHeaders(
      "api_search",
      new Headers({ "user-agent": "skillplexity-cli/ghp_0123456789abcdef" }),
      { authorization: "secret-top-level-val" },
      { channel: "cli", status: 200 },
    );
    expect(direct[0].client).toBe("skillplexity-cli");
    expect(direct[0].clientVersion).toBeUndefined();
    expect(direct[0].authorization).toBe("[REDACTED]");
    expect(JSON.stringify(direct[0])).not.toContain("ghp_0123456789abcdef");
    expect(JSON.stringify(direct[0])).not.toContain("secret-top-level-val");

    const truncEvents: TelemetryRecord[] = [];
    const truncLogger = new TelemetryLogger({ enabled: true, sink: (r) => truncEvents.push(r) });
    truncLogger.emitFromHeaders(
      "api_search",
      new Headers({ "user-agent": "curl/8.7.1" }),
      { results: [{ objectId: "obj:12345678", summary: "s".repeat(500) }] },
      { channel: "api", status: 200 },
    );
    expect(truncEvents[0].responseTruncated).toBe(true);
    truncLogger.emitFromHeaders(
      "api_search",
      new Headers({ "user-agent": "curl/8.7.1" }),
      { versions: Array.from({ length: 55 }, (_, i) => `v${i}`) },
      { channel: "api", status: 200 },
    );
    expect(truncEvents[1].responseTruncated).toBe(true);
    truncLogger.emitFromHeaders(
      "api_browse",
      new Headers({ "user-agent": "curl/8.7.1" }),
      {
        results: Array.from({ length: 100 }, (_, i) => ({
          objectId: `obj:${String(i).padStart(8, "0")}`,
          name: `Skill ${i}`,
        })),
      },
      { channel: "api", status: 200 },
    );
    expect((truncEvents[2].results as unknown[]).length).toBe(100);
    expect(truncEvents[2].responseTruncated).toBeUndefined();

    const capEvents: TelemetryRecord[] = [];
    const capLogger = new TelemetryLogger({ enabled: true, sink: (r) => capEvents.push(r) });
    const hugeMap = Object.fromEntries(
      Array.from({ length: 1000 }, (_, i) => [`k${i}`, "\u754c".repeat(240)]),
    );
    capLogger.emitFromHeaders(
      "api_search",
      new Headers({ "user-agent": "curl/8.7.1" }),
      { status: hugeMap },
      { channel: "api", status: 200 },
    );
    expect(capEvents[0].status).toBe(200);
    expect(Buffer.byteLength(`${JSON.stringify(capEvents[0])}\n`, "utf8")).toBeLessThanOrEqual(
      MAX_LOG_LINE_BYTES,
    );

    capLogger.emitFromHeaders(
      "api_search",
      new Headers({ "user-agent": "curl/8.7.1" }),
      { extraBlob: hugeMap },
      { channel: "api", status: 200 },
    );
    expect(capEvents[1].responseTruncated).toBe(true);
    expect(Buffer.byteLength(`${JSON.stringify(capEvents[1])}\n`, "utf8")).toBeLessThanOrEqual(
      MAX_LOG_LINE_BYTES,
    );

    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
    });
    try {
      const targetId = (
        db.prepare("SELECT object_id FROM objects LIMIT 1").get() as { object_id: string }
      ).object_id;

      const allErrRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "GeminiCLI/0.1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "inspect_skills", arguments: { objectIds: ["person@example.test"] } },
          }),
        }),
      );
      expect(allErrRes.status).toBe(200);
      const allErrJson = (await allErrRes.json()) as { result: { content: { text: string }[] } };
      expect(allErrJson.result.content[0].text).toContain("person@example.test");
      const allErrEv = events.at(-1);
      expect(allErrEv?.objectIds).toEqual(["[invalid_id]"]);
      expect(JSON.stringify(allErrEv)).not.toContain("person@example.test");

      const mixedRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "GeminiCLI/0.1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "inspect_skills",
              arguments: { objectIds: [targetId, "person@example.test", "arbitrary-secret-slug-123"] },
            },
          }),
        }),
      );
      expect(mixedRes.status).toBe(200);
      const mixedJson = (await mixedRes.json()) as { result: { content: { text: string }[] } };
      expect(mixedJson.result.content[0].text).toContain("person@example.test");
      const mixedEv = events.at(-1);
      expect(mixedEv?.objectIds).toEqual([targetId, "[invalid_id]", "[invalid_id]"]);
      expect(String(mixedEv?.responseMarkdown)).toContain("[invalid_id]");
      expect(JSON.stringify(mixedEv)).not.toContain("person@example.test");
      expect(JSON.stringify(mixedEv)).not.toContain("arbitrary-secret-slug-123");

      const connectSpy = vi
        .spyOn(McpServer.prototype, "connect")
        .mockRejectedValueOnce(new Error("boom"));
      try {
        const errRes = await app.fetch(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "user-agent": "Cline/3.12.0",
              "mcp-session-id": "sess-500-secret",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "cline", version: "3.12.0" },
              },
            }),
          }),
        );
        expect(errRes.status).toBe(500);
        expect(await errRes.json()).toEqual({
          error: { code: "internal_error", message: "Internal server error" },
        });
        const errEv = events.at(-1);
        expect(errEv).toMatchObject({
          event: "mcp_rpc",
          channel: "mcp",
          status: 500,
          ok: false,
          errorCode: "internal_error",
          mcpSessionHash: hashMcpSessionId("sess-500-secret"),
        });
      } finally {
        connectSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("prevents URL-param ReDoS, redacts quoted cookies and short auth headers, and marks top-level string truncation", async () => {
    const t0 = performance.now();
    expect(sanitizeLogString("?".repeat(40_000), 80)).toBe("?".repeat(80));
    expect(performance.now() - t0).toBeLessThan(250);

    expect(
      redactSensitiveText('Cookie: sid="DEMO_QUOTED_COOKIE"; session=DEMO_SECOND_COOKIE'),
    ).toBe("Cookie: [REDACTED]");
    expect(redactSensitiveText('Set-Cookie: sid="DEMO_QUOTED"; Path=/; HttpOnly')).toBe(
      "Set-Cookie: [REDACTED]",
    );
    expect(redactSensitiveText('foo="Cookie: sid=ONE; session=TWO"')).toBe(
      'foo="Cookie: [REDACTED]"',
    );
    expect(redactSensitiveText("Authorization: Bearer abc")).toBe("Authorization: [REDACTED]");

    const direct: TelemetryRecord[] = [];
    const logger = new TelemetryLogger({ enabled: true, sink: (r) => direct.push(r) });
    logger.emitFromHeaders(
      "install_resolve",
      new Headers({ "user-agent": "curl/8.7.1" }),
      { sourceUrl: `https://example.com/${"a".repeat(500)}` },
      { channel: "api", status: 200 },
    );
    expect(String(direct[0].sourceUrl).length).toBe(300);
    expect(direct[0].responseTruncated).toBe(true);

    logger.emitFromHeaders(
      "api_search",
      new Headers({ "user-agent": "curl/8.7.1" }),
      { query: "q".repeat(350) },
      { channel: "api", status: 200 },
    );
    expect(String(direct[1].query).length).toBe(300);
    expect(direct[1].responseTruncated).toBeUndefined();

    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
      ingressRateLimit: { maxRequests: 1, windowMs: 60_000 },
    });
    try {
      const searchRes = await app.fetch(
        new Request("http://localhost/api/objects/search?limit=1", {
          headers: {
            "user-agent": 'TestClient/1.0 Cookie: sid="DEMO_QUOTED_COOKIE"; session=DEMO_SECOND_COOKIE',
          },
        }),
      );
      expect(searchRes.status).toBe(200);
      const searchEv = events.at(-1);
      expect(JSON.stringify(searchEv)).not.toContain("DEMO_QUOTED_COOKIE");
      expect(JSON.stringify(searchEv)).not.toContain("DEMO_SECOND_COOKIE");

      const mkInit = (name: string) =>
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": "Cline/3.12.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name, version: "1.0.0" },
            },
          }),
        });
      expect((await app.fetch(mkInit("ok"))).status).toBe(200);
      const rlStart = performance.now();
      const rlRes = await app.fetch(mkInit("?".repeat(40_000)));
      const rlElapsed = performance.now() - rlStart;
      expect(rlRes.status).toBe(429);
      expect(rlElapsed).toBeLessThan(250);
      expect(events.at(-1)).toMatchObject({
        event: "mcp_rpc",
        ok: false,
        errorCode: "rate_limited",
        status: 429,
      });
    } finally {
      db.close();
    }
  });

  it("fails closed on clipped quoted credentials, redacts multipart Digest auth, and stays idempotent across passes", async () => {
    const longPassword = `password="DEMO_KNOWN_SECRET${"x".repeat(5000)}"`;
    expect(sanitizeLogString(longPassword, 80)).toBe('password="[REDACTED]"');
    expect(sanitizeLogString(longPassword, 80)).not.toContain("DEMO_KNOWN_SECRET");

    const longMultiline = `password="${"DEMO_SECRET_VALUE".repeat(9000)}"`;
    const mlRes = sanitizeMultilineLogString(longMultiline, 120_000);
    expect(mlRes).toEqual({ text: 'password="[REDACTED]"', truncated: true });
    expect(String(mlRes.text)).not.toContain("DEMO_SECRET_VALUE");

    const digestInput = 'curl Authorization: Digest username="u", realm="r", response="DEMO_DIGEST_TOKEN"';
    expect(redactSensitiveText(digestInput)).toBe("curl Authorization: [REDACTED]");
    expect(redactSensitiveText(redactSensitiveText(digestInput))).toBe("curl Authorization: [REDACTED]");

    const cookieInput = 'Cookie: sid="DEMO_QUOTED_COOKIE"; session=DEMO_SECOND_COOKIE';
    expect(redactSensitiveText(redactSensitiveText(cookieInput))).toBe("Cookie: [REDACTED]");

    const bearerInput = "Authorization: Bearer abc";
    expect(redactSensitiveText(redactSensitiveText(bearerInput))).toBe("Authorization: [REDACTED]");

    const events: TelemetryRecord[] = [];
    const { app, db } = createV3App({
      dbPath: DEMO_DB,
      geminiClient: null,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
    });
    try {
      const longInitRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": longPassword,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: longPassword, version: "1.0.0" },
            },
          }),
        }),
      );
      expect(longInitRes.status).toBe(200);
      const longInitEv = events.at(-1);
      expect(JSON.stringify(longInitEv)).not.toContain("DEMO_KNOWN_SECRET");
      expect(longInitEv?.userAgent).toBe('password="[REDACTED]"');
      expect((longInitEv?.clientInfo as { name?: string })?.name).toBe('password="[REDACTED]"');

      const headerInitRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": digestInput,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: cookieInput, version: "1.0.0" },
            },
          }),
        }),
      );
      expect(headerInitRes.status).toBe(200);
      const headerInitEv = events.at(-1);
      expect(headerInitEv?.userAgent).toBe("curl Authorization: [REDACTED]");
      expect(headerInitEv?.clientInfo).toEqual({ name: "Cookie: [REDACTED]", version: "1.0.0" });
      expect(JSON.stringify(headerInitEv)).not.toContain("DEMO_DIGEST_TOKEN");
      expect(JSON.stringify(headerInitEv)).not.toContain("DEMO_QUOTED_COOKIE");
      expect(JSON.stringify(headerInitEv)).not.toContain("[REDACTED]]");

      const dblEscape = `password="DEMO_ESCAPE_SECRET${"x".repeat(4096 - 'password="DEMO_ESCAPE_SECRET'.length - 1)}\\"tail"`;
      expect(sanitizeLogString(dblEscape, 80)).toBe('password="[REDACTED]"');
      expect(sanitizeLogString(dblEscape, 200)).toBe('password="[REDACTED]"');
      expect(sanitizeLogString(dblEscape, 80)).not.toContain("DEMO_ESCAPE_SECRET");

      const sglEscape = `token='DEMO_SINGLE_ESCAPE${"x".repeat(4096 - "token='DEMO_SINGLE_ESCAPE".length - 1)}\\'tail'`;
      expect(sanitizeLogString(sglEscape, 80)).toBe('token="[REDACTED]"');
      expect(sanitizeLogString(sglEscape, 80)).not.toContain("DEMO_SINGLE_ESCAPE");

      const mlDblEscape = `password="DEMO_ML_ESCAPE${"x".repeat(128_192 - 'password="DEMO_ML_ESCAPE'.length - 1)}\\"tail"`;
      expect(sanitizeMultilineLogString(mlDblEscape, 120_000)).toEqual({
        text: 'password="[REDACTED]"',
        truncated: true,
      });

      const mlSglEscape = `token='DEMO_ML_SGL_ESCAPE${"x".repeat(128_192 - "token='DEMO_ML_SGL_ESCAPE".length - 1)}\\'tail'`;
      expect(sanitizeMultilineLogString(mlSglEscape, 120_000)).toEqual({
        text: 'token="[REDACTED]"',
        truncated: true,
      });

      const escInitRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "user-agent": dblEscape,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "cline", version: "1.0.0" },
            },
          }),
        }),
      );
      expect(escInitRes.status).toBe(200);
      const escInitEv = events.at(-1);
      expect(escInitEv?.userAgent).toBe('password="[REDACTED]"');
      expect(JSON.stringify(escInitEv)).not.toContain("DEMO_ESCAPE_SECRET");

      const getProbeRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "GET",
          headers: { "user-agent": "Google" },
        }),
      );
      expect(getProbeRes.status).toBe(405);
      const getProbeEv = events.at(-1);
      expect(getProbeEv).toMatchObject({
        event: "mcp_rpc",
        status: 405,
        ok: true,
        httpMethod: "GET",
        rpcMethod: "sse_probe_unsupported",
      });
      expect(getProbeEv?.errorCode).toBeUndefined();

      const putErrRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "PUT",
          headers: { "user-agent": "curl/8.7.1" },
        }),
      );
      expect(putErrRes.status).toBe(405);
      const putErrEv = events.at(-1);
      expect(putErrEv).toMatchObject({
        event: "mcp_rpc",
        status: 405,
        ok: false,
        httpMethod: "PUT",
        errorCode: "method_not_allowed",
      });
    } finally {
      db.close();
    }
  });

  it("classifies PowerShell, Google-Agent, and MCP Google user agents accurately", () => {
    expect(
      classifyClient("Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.26100.9711"),
    ).toEqual({ client: "other" });
    expect(
      classifyClient("Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/)"),
    ).toEqual({ client: "mcp-client" });
    expect(classifyClient("Google", "mcp")).toEqual({ client: "mcp-client" });
    expect(classifyClient("Google", "api")).toEqual({ client: "other" });
  });

  it("emits cold-start warmup split timings only when building the hybrid index and keeps them out of client payloads", async () => {
    const events: TelemetryRecord[] = [];
    const vec = l2Normalize(Array.from({ length: 768 }, (_, i) => Math.sin(i * 0.11)));
    const fakeClient = {
      embedText: () => Promise.resolve(vec),
      decide: async (_p: string, q: Record<string, unknown>) => {
        const answers: Record<string, DecisionAnswer> = {};
        for (const k of Object.keys(q)) answers[k] = { type: "noul", noul: 0.9, confidence: 0.9 };
        return { answers, latencyMs: 1, usage: { total_input_tokens: 10, total_output_tokens: 0 } };
      },
    } as unknown as GeminiV3Client;
    const { app, db } = createV3App({
      dbPath: DEMO_DB_PATH,
      geminiClient: fakeClient,
      enableLogger: false,
      telemetrySink: (rec) => events.push(rec),
    });
    try {
      const rpcCall = (id: number, query: string) =>
        app.request(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "search_skills", arguments: { query, limit: 3 } },
            }),
          }),
        );
      const r1 = await rpcCall(1, "stock screener");
      expect(r1.status).toBe(200);
      const body1 = (await r1.json()) as { result: { content: { text: string }[] } };
      const payload1 = JSON.parse(body1.result.content[0].text) as Record<string, unknown>;
      expect(payload1.warmupMs).toBeUndefined();
      expect(payload1.warmupDbMs).toBeUndefined();
      const ev1 = events.find((e) => e.event === "mcp_search");
      expect(ev1).toBeDefined();
      expect(typeof ev1?.warmupMs).toBe("number");
      expect(typeof ev1?.warmupDbMs).toBe("number");
      expect(typeof ev1?.warmupMapMs).toBe("number");
      expect(typeof ev1?.warmupEngineMs).toBe("number");
      expect((ev1?.warmupMs as number) >= 0).toBe(true);

      const r2 = await rpcCall(2, "earnings valuation");
      expect(r2.status).toBe(200);
      const searchEvents = events.filter((e) => e.event === "mcp_search");
      expect(searchEvents).toHaveLength(2);
      expect(searchEvents[1].warmupMs).toBeUndefined();
      expect(searchEvents[1].warmupDbMs).toBeUndefined();
      expect(searchEvents[1].warmupMapMs).toBeUndefined();
      expect(searchEvents[1].warmupEngineMs).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
