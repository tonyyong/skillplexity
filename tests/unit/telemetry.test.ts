import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createV3App } from "../../src/server/api.js";
import {
  classifyClient,
  detectChannel,
  extractRefererHost,
  parseClientEventPayload,
  sanitizeLogString,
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
});
