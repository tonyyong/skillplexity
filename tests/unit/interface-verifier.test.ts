import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  buildInterfaceProbeUrls,
  classifyHttpProbeResult,
  computeInterfaceProbeKey,
  computeNextVerificationStatus,
  ensureInterfaceCheckLogsTable,
  probeInterfaceUrls,
  sanitizeProbeUrlForLog,
  verifyInterfacesInDb,
} from "../../src/core/interface-verifier.js";
import { syncInterfacesCatalogToDb, type InterfaceCatalogEntry } from "../../src/core/interface-catalog.js";
import { initV4Schema } from "../../src/core/schema-v4.js";

function makeEntry(overrides: Partial<InterfaceCatalogEntry> = {}): InterfaceCatalogEntry {
  return {
    interface_id: "sample-free",
    name: "Sample Free API",
    provider: "Sample",
    aliases: ["Sample Free"],
    kind: "rest_api",
    official_status: "official",
    side_effect_class: "read_only_data",
    access_tier: "free",
    auth_type: "none",
    purpose: "Public sample market data API.",
    datasets_by_tier: { free: ["macro_indicators"] },
    scope: { markets: ["GLOBAL"], asset_classes: ["macro"] },
    base_hosts: ["api.sample-free.example"],
    env_var_patterns: [],
    package_names: { pip: [], npm: [] },
    mcp_names: [],
    api_versions: [],
    wraps_interface_ids: [],
    free_tier_limits: "Keyless",
    docs_url: "https://docs.sample-free.example/",
    discovered_from: "catalog",
    verification_status: "l2_endpoint_reachable",
    ...overrides,
  };
}

describe("weekly interface re-verifier", () => {
  it("classifies HTTP probe responses accurately without treating WAF, 429, or error JSON as live data", () => {
    expect(classifyHttpProbeResult(200, "application/json", 120, JSON.stringify({ data: [1, 2] }))).toBe("ok_live_json");
    expect(classifyHttpProbeResult(200, "application/json", 16384, "{\"items\":[1,2,3", true)).toBe("ok_live_json");
    expect(classifyHttpProbeResult(200, "application/json", 16384, "{\"success\":false,\"error\":\"denied\"}", true)).toBe("network_err");
    expect(classifyHttpProbeResult(200, "application/json", 16384, "{\"error\":\"rate_limited\",\"detail\":\"x\"}", true)).toBe("network_err");
    expect(classifyHttpProbeResult(200, "application/json", 16384, "<html>bad</html>", true)).toBe("network_err");
    expect(classifyHttpProbeResult(200, "text/csv", 80, "date,price\n2026-01-01,10")).toBe("ok_live_json");
    expect(classifyHttpProbeResult(200, "application/json", 30, JSON.stringify({ error: "unauthorized" }))).toBe("network_err");
    expect(classifyHttpProbeResult(200, "application/json", 20, JSON.stringify({ success: false }))).toBe("network_err");
    expect(classifyHttpProbeResult(200, "text/html", 500)).toBe("ok_html_docs");
    expect(classifyHttpProbeResult(200, "text/markdown; charset=UTF-8", 240, "# API Docs")).toBe("ok_html_docs");
    expect(classifyHttpProbeResult(200, 'text/markdown; profile="application/xml"', 240, "# API Docs")).toBe(
      "ok_html_docs",
    );
    expect(classifyHttpProbeResult(200, "text/html", 0)).toBe("timeout_5xx");
    expect(classifyHttpProbeResult(401, "application/json", 20)).toBe("ok_auth_gate_401");
    expect(
      classifyHttpProbeResult(405, "application/json", 0, "", false, {
        isBaseHostProbe: true,
        allowHeader: "POST",
      }),
    ).toBe("ok_method_not_allowed_405");
    expect(
      classifyHttpProbeResult(405, "text/html", 0, "", false, {
        isBaseHostProbe: false,
        allowHeader: "POST",
      }),
    ).toBe("network_err");
    expect(
      classifyHttpProbeResult(405, "text/html", 0, "", false, {
        isBaseHostProbe: true,
        allowHeader: "HEAD",
      }),
    ).toBe("network_err");
    expect(classifyHttpProbeResult(403, "text/html", 200)).toBe("waf_403");
    expect(classifyHttpProbeResult(429, "application/json", 20)).toBe("rate_limit_429");
    expect(classifyHttpProbeResult(404, "text/html", 20)).toBe("not_found_404_410");
    expect(classifyHttpProbeResult(410, "text/html", 20)).toBe("not_found_404_410");
    expect(classifyHttpProbeResult(503, "text/html", 20)).toBe("timeout_5xx");
  });

  it("redacts credentials, query strings, and fragments from logged probe URLs", () => {
    expect(sanitizeProbeUrlForLog("https://user:secret@api.example.com/v1/data?token=abc#frag")).toBe(
      "https://api.example.com/v1/data",
    );
    expect(sanitizeProbeUrlForLog("javascript:alert(1)")).toBe("");
    expect(sanitizeProbeUrlForLog("not a url")).toBe("");
  });

  it("enforces direct upgrades, tier ceiling, idempotent daily downgrades, and 4-day strong-dead deprecation", () => {
    const upFree = computeNextVerificationStatus({
      prevStatus: "l0_unreachable",
      accessTier: "free",
      authType: "none",
      probeClass: "ok_live_json",
      checkedAt: "2026-12-30T00:00:00Z",
      isBaseHostProbe: true,
      recentLogs: [],
    });
    expect(upFree.nextStatus).toBe("l3_live_verified");
    expect(upFree.updateLastVerified).toBe(true);

    const upDocsOnly = computeNextVerificationStatus({
      prevStatus: "l2_endpoint_reachable",
      accessTier: "free",
      authType: "none",
      probeClass: "ok_live_json",
      checkedAt: "2026-12-30T00:00:00Z",
      isBaseHostProbe: false,
      recentLogs: [],
    });
    expect(upDocsOnly.nextStatus).toBe("l2_endpoint_reachable");

    const upPaid = computeNextVerificationStatus({
      prevStatus: "l0_unreachable",
      accessTier: "paid",
      authType: "api_key",
      probeClass: "ok_live_json",
      checkedAt: "2026-12-30T00:00:00Z",
      recentLogs: [],
    });
    expect(upPaid.nextStatus).toBe("l2_endpoint_reachable");

    const upMethodNotAllowed = computeNextVerificationStatus({
      prevStatus: "l1_docs_reachable",
      accessTier: "free",
      authType: "none",
      probeClass: "ok_method_not_allowed_405",
      checkedAt: "2026-12-30T00:00:00Z",
      isBaseHostProbe: true,
      recentLogs: [],
    });
    expect(upMethodNotAllowed.nextStatus).toBe("l2_endpoint_reachable");
    expect(upMethodNotAllowed.updateLastVerified).toBe(true);

    const offHost405Hold = computeNextVerificationStatus({
      prevStatus: "l0_unreachable",
      accessTier: "free",
      authType: "none",
      probeClass: "ok_method_not_allowed_405",
      checkedAt: "2026-12-30T00:00:00Z",
      isBaseHostProbe: false,
      recentLogs: [],
    });
    expect(offHost405Hold.nextStatus).toBe("l0_unreachable");

    const wafHold = computeNextVerificationStatus({
      prevStatus: "l3_live_verified",
      accessTier: "free",
      authType: "none",
      probeClass: "waf_403",
      checkedAt: "2026-12-30T00:00:00Z",
      recentLogs: [
        { checked_at: "2026-12-23T00:00:00Z", probe_url: "https://a.example/", error_class: "waf_403", applied_status: "l3_live_verified" },
      ],
    });
    expect(wafHold.nextStatus).toBe("l3_live_verified");
    expect(wafHold.updateLastVerified).toBe(false);

    const retrySameDayHold = computeNextVerificationStatus({
      prevStatus: "l2_endpoint_reachable",
      accessTier: "free",
      authType: "none",
      probeClass: "timeout_5xx",
      checkedAt: "2026-12-30T12:00:00Z",
      recentLogs: [
        { checked_at: "2026-12-30T01:00:00Z", probe_url: "https://a.example/", error_class: "timeout_5xx", applied_status: "l2_endpoint_reachable" },
        { checked_at: "2026-12-23T00:00:00Z", probe_url: "https://a.example/", error_class: "timeout_5xx", applied_status: "l3_live_verified" },
      ],
    });
    expect(retrySameDayHold.nextStatus).toBe("l2_endpoint_reachable");
    expect(retrySameDayHold.note).toBe("same_day_hold");

    const twoDayDown = computeNextVerificationStatus({
      prevStatus: "l3_live_verified",
      accessTier: "free",
      authType: "none",
      probeClass: "timeout_5xx",
      checkedAt: "2026-12-30T00:00:00Z",
      recentLogs: [
        { checked_at: "2026-12-23T00:00:00Z", probe_url: "https://a.example/", error_class: "timeout_5xx", applied_status: "l3_live_verified" },
      ],
    });
    expect(twoDayDown.nextStatus).toBe("l2_endpoint_reachable");

    const fourDayDead = computeNextVerificationStatus({
      prevStatus: "l0_unreachable",
      accessTier: "free",
      authType: "none",
      probeClass: "nxdomain",
      checkedAt: "2026-12-30T00:00:00Z",
      recentLogs: [
        { checked_at: "2026-12-23T00:00:00Z", probe_url: "https://a.example/", error_class: "not_found_404_410", applied_status: "l0_unreachable" },
        { checked_at: "2026-12-16T00:00:00Z", probe_url: "https://a.example/", error_class: "nxdomain", applied_status: "l1_docs_reachable" },
        { checked_at: "2026-12-09T00:00:00Z", probe_url: "https://a.example/", error_class: "not_found_404_410", applied_status: "l2_endpoint_reachable" },
      ],
    });
    expect(fourDayDead.nextStatus).toBe("deprecated");
  });

  it("deduplicates probe URLs cleanly", () => {
    expect(
      buildInterfaceProbeUrls({
        docs_url: "https://api.example.com/docs",
        base_hosts: JSON.stringify(["api.example.com", "ws.example.com", "bad host"]),
      }),
    ).toEqual(["https://api.example.com/docs", "https://api.example.com/", "https://ws.example.com/"]);
  });

  it("checks current probe URLs, real object_version_interfaces links, DNS temp errors, URL redaction, and prune guards", async () => {
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    ensureInterfaceCheckLogsTable(db);
    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({
          interface_id: "recover-data",
          base_hosts: ["api.recover.example"],
          docs_url: "https://api.recover.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "dead-unlinked",
          base_hosts: ["dead-unlinked.example"],
          docs_url: "https://dead-unlinked.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "dead-hidden-link",
          base_hosts: ["dead-hidden.example"],
          docs_url: "https://dead-hidden.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "moved-endpoint",
          base_hosts: ["new.moved.example"],
          docs_url: "https://new.moved.example/",
          verification_status: "deprecated",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "dns-temp",
          base_hosts: ["dns-temp.example"],
          docs_url: "https://dns-temp.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "redact-me",
          base_hosts: ["redact.example"],
          docs_url: "https://redact.example/",
          verification_status: "l2_endpoint_reachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "fresh-skip",
          base_hosts: ["fresh.example"],
          docs_url: "https://fresh.example/",
          verification_status: "l3_live_verified",
          last_verified_at: "2026-12-29T00:00:00Z",
        }),
      ],
      { generatedAt: "2026-12-01T00:00:00Z" },
    );

    db.prepare(
      "INSERT INTO objects (object_id, name, author, summary, language, primary_version_id, first_seen, last_updated, embedding) VALUES ('obj:1', 'Skill One', 'tester', 'Summary', 'en', 'ver:1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', zeroblob(772))",
    ).run();
    db.prepare(
      "INSERT INTO object_versions (version_id, object_id, skill_id, skill_md, file_tree) VALUES ('ver:1', 'obj:1', 'skill-one', '# Skill', '[]')",
    ).run();
    db.prepare(
      "INSERT INTO object_versions (version_id, object_id, skill_id, skill_md, file_tree) VALUES ('ver:2', 'obj:1', 'skill-one-old', '# Skill Old', '[]')",
    ).run();
    db.prepare(
      "INSERT INTO object_version_interfaces (version_id, interface_id, requirement, observed_version) VALUES ('ver:2', 'dead-hidden-link', 'required', '')",
    ).run();

    const keyFor = (id: string, url: string) => computeInterfaceProbeKey(buildInterfaceProbeUrls({ docs_url: url, base_hosts: JSON.stringify([new URL(url).hostname]) }));
    for (const dt of ["2026-12-02T00:00:00Z", "2026-12-09T00:00:00Z", "2026-12-16T00:00:00Z"]) {
      for (const [id, url] of [
        ["dead-unlinked", "https://dead-unlinked.example/"],
        ["dead-hidden-link", "https://dead-hidden.example/"],
        ["moved-endpoint", "https://old.moved.example/"],
        ["dns-temp", "https://dns-temp.example/"],
      ]) {
        db.prepare(
          `INSERT INTO interface_check_logs (
            interface_id, checked_at, probe_url, probe_key, prev_status, http_code, latency_ms, error_class, applied_status, note
          ) VALUES (?, ?, ?, ?, 'l0_unreachable', 404, 10, 'not_found_404_410', 'l0_unreachable', 'seed')`,
        ).run(id, dt, url, keyFor(id, url));
      }
    }

    const report = await verifyInterfacesInDb(db, {
      staleDays: 7,
      pruneConfirmed: true,
      deps: {
        now: () => new Date("2026-12-30T08:00:00Z"),
        resolveTarget: (rawUrl) => {
          if (rawUrl.includes("dead-") || rawUrl.includes("new.moved.example")) {
            return Promise.resolve({ ok: false, reason: "nxdomain" });
          }
          if (rawUrl.includes("dns-temp.example")) {
            return Promise.resolve({ ok: false, reason: "dns_temp_err" });
          }
          if (rawUrl.includes("secret=")) {
            return Promise.resolve({ ok: false, reason: "ssrf_blocked" });
          }
          return Promise.resolve({
            ok: true,
            target: { url: new URL(rawUrl), address: "93.184.216.34", family: 4 },
          });
        },
        request: (target) => {
          if (target.url.href === "https://redact.example/") {
            return Promise.resolve({
              status: 302,
              location: "https://user:pass@127.0.0.1/private?secret=topsecret",
              contentType: "text/html",
              body: "",
            });
          }
          return Promise.resolve({
            status: 200,
            location: null,
            contentType: "application/json",
            body: JSON.stringify({ status: "ok", prices: [1, 2, 3] }),
          });
        },
      },
    });

    expect(report.checked).toBe(6);
    expect(report.skippedFresh).toBe(1);
    expect(report.upgraded.map((u) => u.interfaceId)).toEqual(["recover-data"]);
    expect(report.deprecated.map((d) => d.interfaceId).sort()).toEqual(["dead-hidden-link", "dead-unlinked"]);
    expect(report.pendingDeleteCandidates.sort()).toEqual(["dead-hidden-link", "dead-unlinked"]);
    expect(report.prunedIds).toEqual(["dead-unlinked"]);

    const dnsTempRow = db
      .prepare("SELECT verification_status FROM interfaces WHERE interface_id = 'dns-temp'")
      .get() as { verification_status: string };
    expect(dnsTempRow.verification_status).toBe("l0_unreachable");

    const redactedLog = db
      .prepare("SELECT probe_url, error_class FROM interface_check_logs WHERE interface_id = 'redact-me'")
      .get() as { probe_url: string; error_class: string };
    expect(redactedLog.error_class).toBe("ssrf_blocked");
    expect(redactedLog.probe_url).toBe("https://127.0.0.1/private");
    expect(redactedLog.probe_url).not.toContain("pass");
    expect(redactedLog.probe_url).not.toContain("topsecret");

    const hiddenStillExists = db
      .prepare("SELECT 1 FROM interfaces WHERE interface_id = 'dead-hidden-link'")
      .get();
    expect(hiddenStillExists).toBeTruthy();

    db.close();
  });

  it("requires a current strong-dead result for pruning, handles redirected 404 streaks, and keys queries separately", async () => {
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    ensureInterfaceCheckLogsTable(db);
    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({
          interface_id: "blocked-after-dead",
          base_hosts: ["blocked.example"],
          docs_url: "https://blocked.example/",
          verification_status: "deprecated",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "redirect-dead",
          base_hosts: ["redir.example"],
          docs_url: "https://redir.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
        makeEntry({
          interface_id: "query-changed",
          base_hosts: ["query.example"],
          docs_url: "https://query.example/data?v=2",
          verification_status: "deprecated",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
      ],
      { generatedAt: "2026-12-01T00:00:00Z" },
    );

    const blockedKey = computeInterfaceProbeKey(
      buildInterfaceProbeUrls({ docs_url: "https://blocked.example/", base_hosts: JSON.stringify(["blocked.example"]) }),
    );
    const redirKey = computeInterfaceProbeKey(
      buildInterfaceProbeUrls({ docs_url: "https://redir.example/", base_hosts: JSON.stringify(["redir.example"]) }),
    );
    const oldQueryKey = computeInterfaceProbeKey(
      buildInterfaceProbeUrls({ docs_url: "https://query.example/data?v=1", base_hosts: JSON.stringify(["query.example"]) }),
    );
    for (const dt of ["2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z", "2026-12-15T00:00:00Z", "2026-12-22T00:00:00Z"]) {
      db.prepare(
        `INSERT INTO interface_check_logs (
          interface_id, checked_at, probe_url, probe_key, prev_status, http_code, latency_ms, error_class, applied_status, note
        ) VALUES ('blocked-after-dead', ?, 'https://blocked.example/', ?, 'deprecated', 404, 10, 'not_found_404_410', 'deprecated', 'seed')`,
      ).run(dt, blockedKey);
      db.prepare(
        `INSERT INTO interface_check_logs (
          interface_id, checked_at, probe_url, probe_key, prev_status, http_code, latency_ms, error_class, applied_status, note
        ) VALUES ('query-changed', ?, 'https://query.example/data', ?, 'deprecated', 404, 10, 'not_found_404_410', 'deprecated', 'seed')`,
      ).run(dt, oldQueryKey);
    }
    for (const dt of ["2026-12-08T00:00:00Z", "2026-12-15T00:00:00Z", "2026-12-22T00:00:00Z"]) {
      db.prepare(
        `INSERT INTO interface_check_logs (
          interface_id, checked_at, probe_url, probe_key, prev_status, http_code, latency_ms, error_class, applied_status, note
        ) VALUES ('redirect-dead', ?, 'https://gone.redir.example/404', ?, 'l0_unreachable', 404, 10, 'not_found_404_410', 'l0_unreachable', 'seed')`,
      ).run(dt, redirKey);
    }

    const report = await verifyInterfacesInDb(db, {
      staleDays: 7,
      pruneConfirmed: true,
      deps: {
        now: () => new Date("2026-12-30T08:00:00Z"),
        resolveTarget: (rawUrl) => {
          if (rawUrl.includes("127.0.0.1")) return Promise.resolve({ ok: false, reason: "ssrf_blocked" });
          return Promise.resolve({ ok: true, target: { url: new URL(rawUrl), address: "93.184.216.34", family: 4 } });
        },
        request: (target) => {
          if (target.url.href === "https://blocked.example/") {
            return Promise.resolve({ status: 302, location: "https://127.0.0.1/stop", contentType: "text/html", body: "" });
          }
          if (target.url.href === "https://redir.example/") {
            return Promise.resolve({ status: 302, location: "https://gone.redir.example/404", contentType: "text/html", body: "" });
          }
          return Promise.resolve({ status: 404, location: null, contentType: "text/html", body: "missing" });
        },
      },
    });

    expect(report.deprecated.map((d) => d.interfaceId)).toEqual(["redirect-dead"]);
    expect(report.prunedIds).toEqual(["redirect-dead"]);
    expect(db.prepare("SELECT 1 FROM interfaces WHERE interface_id = 'blocked-after-dead'").get()).toBeTruthy();
    expect(db.prepare("SELECT 1 FROM interfaces WHERE interface_id = 'query-changed'").get()).toBeTruthy();
    db.close();
  });

  it("rolls back status updates and logs if auditInterfaceCatalogDb fails", async () => {
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    ensureInterfaceCheckLogsTable(db);
    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({
          interface_id: "good-one",
          base_hosts: ["good.example"],
          docs_url: "https://good.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
      ],
      { generatedAt: "2026-12-01T00:00:00Z" },
    );
    db.prepare("UPDATE interfaces SET docs_url = 'not-a-valid-url' WHERE interface_id = 'good-one'").run();

    await expect(
      verifyInterfacesInDb(db, {
        staleDays: 7,
        deps: {
          now: () => new Date("2026-12-30T08:00:00Z"),
          resolveTarget: (rawUrl) =>
            Promise.resolve({ ok: true, target: { url: new URL(rawUrl), address: "93.184.216.34", family: 4 } }),
          request: () =>
            Promise.resolve({
              status: 200,
              location: null,
              contentType: "application/json",
              body: JSON.stringify({ data: [1] }),
            }),
        },
      }),
    ).rejects.toThrow("interface_verify_audit_failed");

    const status = (db.prepare("SELECT verification_status FROM interfaces WHERE interface_id = 'good-one'").get() as { verification_status: string }).verification_status;
    const logCount = (db.prepare("SELECT COUNT(*) c FROM interface_check_logs").get() as { c: number }).c;
    expect(status).toBe("l0_unreachable");
    expect(logCount).toBe(0);
    db.close();
  });

  it("supports dry-run cleanly against a legacy interface_check_logs table without probe_key", async () => {
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    db.exec(`
      CREATE TABLE interface_check_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        interface_id TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        probe_url TEXT NOT NULL,
        prev_status TEXT NOT NULL,
        http_code INTEGER,
        latency_ms INTEGER NOT NULL,
        error_class TEXT NOT NULL,
        applied_status TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );
    `);
    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({
          interface_id: "legacy-one",
          base_hosts: ["legacy.example"],
          docs_url: "https://legacy.example/",
          verification_status: "l0_unreachable",
          last_verified_at: "2026-12-01T00:00:00Z",
        }),
      ],
      { generatedAt: "2026-12-01T00:00:00Z" },
    );
    db.prepare(
      `INSERT INTO interface_check_logs (
        interface_id, checked_at, probe_url, prev_status, http_code, latency_ms, error_class, applied_status, note
      ) VALUES ('legacy-one', '2026-12-15T00:00:00Z', 'https://legacy.example/', 'l0_unreachable', 404, 10, 'not_found_404_410', 'l0_unreachable', 'seed')`,
    ).run();

    const report = await verifyInterfacesInDb(db, {
      dryRun: true,
      staleDays: 7,
      deps: {
        now: () => new Date("2026-12-30T08:00:00Z"),
        resolveTarget: (rawUrl) =>
          Promise.resolve({ ok: true, target: { url: new URL(rawUrl), address: "93.184.216.34", family: 4 } }),
        request: () =>
          Promise.resolve({
            status: 200,
            location: null,
            contentType: "application/json",
            body: JSON.stringify({ data: [1, 2, 3] }),
          }),
      },
    });
    expect(report.checked).toBe(1);
    expect(report.upgraded.map((u) => u.interfaceId)).toEqual(["legacy-one"]);
    db.close();
  });

  it("does not short-circuit on base-host POST 405 so subsequent live JSON fallback still wins", async () => {
    const out = await probeInterfaceUrls(
      ["https://mcp.example.com/mcp", "https://api.example.com/health"],
      5_000,
      {
        resolveTarget: (rawUrl) =>
          Promise.resolve({ ok: true, target: { url: new URL(rawUrl), address: "93.184.216.34", family: 4 } }),
        request: (target) => {
          if (target.url.href === "https://mcp.example.com/mcp") {
            return Promise.resolve({
              status: 405,
              location: null,
              contentType: "text/plain; charset=utf-8",
              allow: "POST",
              body: "Method Not Allowed",
            });
          }
          return Promise.resolve({
            status: 200,
            location: null,
            contentType: "application/json",
            allow: null,
            body: JSON.stringify({ status: "ok", items: [1] }),
          });
        },
      },
      ["mcp.example.com", "api.example.com"],
    );
    expect(out.errorClass).toBe("ok_live_json");
    expect(out.probeUrl).toBe("https://api.example.com/health");
  });
});
