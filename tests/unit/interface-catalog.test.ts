import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyInterfaceDependencyRollup,
  auditInterfaceCatalogDb,
  buildInterfaceCandidateIndex,
  buildInterfaceEmbeddingDocument,
  countInterfacesNeedingEmbedding,
  diffInterfacesState,
  drainPendingInterfaceRelinks,
  embedInterfacesInDb,
  enqueuePendingInterfaceRelinkIds,
  formatInterfaceDeltaLogLine,
  linkNewInterfacesAcrossCorpus,
  loadInterfaceCatalogEntriesFromDb,
  loadInterfacesCatalogConfig,
  normalizeInterfaceCatalogEntry,
  readPendingInterfaceRelinkIds,
  recallInterfaceCandidates,
  recomputeSkillDependenciesInDb,
  sanitizeUnmatchedInterfaceLabel,
  searchInterfaces,
  searchInterfacesForMcp,
  searchInterfacesForMcpHybrid,
  searchInterfacesHybrid,
  snapshotInterfacesState,
  syncInterfacesCatalogToDb,
  type InterfaceCatalogEntry,
} from "../../src/core/interface-catalog.js";
import { l2Normalize } from "../../src/core/gemini-client.js";
import { syncInterfacesAndRecompute } from "../../src/pipeline/sync-interfaces.js";
import { initV4Schema } from "../../src/core/schema-v4.js";
import {
  buildSinglePassUserPayload,
  normalizeSinglePassResult,
  SINGLE_PASS_SEMANTICS_VERSION,
} from "../../src/core/single-pass-extractor.js";
import { extractStaticFacts } from "../../src/core/skill-card.js";
import { createV3App } from "../../src/server/api.js";
import { DEMO_DB_PATH } from "../../src/core/db.js";

function makeEntry(overrides: Partial<InterfaceCatalogEntry> = {}): InterfaceCatalogEntry {
  return {
    interface_id: "sample-api",
    name: "Sample API",
    provider: "Sample Provider",
    aliases: ["Sample API", "\u6837\u672c\u63a5\u53e3"],
    kind: "rest_api",
    official_status: "official",
    side_effect_class: "read_only_data",
    access_tier: "free",
    auth_type: "none",
    purpose: "Sample public financial data endpoint.",
    datasets_by_tier: { free: ["equities_eod"] },
    scope: { markets: ["US"], asset_classes: ["stock"] },
    base_hosts: ["api.sample-finance.example"],
    env_var_patterns: [],
    package_names: { pip: [], npm: [] },
    mcp_names: [],
    api_versions: [{ version: "v1", status: "deprecated", path_prefix: "/v1/" }],
    wraps_interface_ids: [],
    free_tier_limits: "Unlimited keyless access",
    docs_url: "https://docs.sample-finance.example/",
    discovered_from: "test",
    verification_status: "l3_live_verified",
    ...overrides,
  };
}

describe("interface catalog invariants, rollup, and discovery", () => {
  it("loads SQLite demo interfaces and JSONL catalogs with zero invariant errors", () => {
    const demoDb = new DatabaseSync(DEMO_DB_PATH, { readOnly: true });
    try {
      const demoEntries = loadInterfaceCatalogEntriesFromDb(demoDb);
      expect(demoEntries.length).toBeGreaterThanOrEqual(10);
      const checks = auditInterfaceCatalogDb(demoDb);
      const failures = checks.filter((c) => c.severity === "error" && c.count > 0);
      expect(failures).toEqual([]);
    } finally {
      demoDb.close();
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-jsonl-cat-"));
    try {
      const jsonlPath = path.join(tmpDir, "interfaces.jsonl");
      const sampleRows = [
        makeEntry({ interface_id: "sec-edgar", name: "SEC EDGAR", base_hosts: ["data.sec.gov"] }),
        makeEntry({
          interface_id: "akshare",
          name: "AkShare",
          aliases: ["AkShare", "\u4e1c\u65b9\u8d22\u5bcc"],
          scope: { markets: ["CN_A", "HK"], asset_classes: ["stock"] },
          base_hosts: ["akshare.akfamily.xyz"],
          package_names: { pip: ["akshare"], npm: [] },
        }),
      ];
      fs.writeFileSync(jsonlPath, `${sampleRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
      const cfg = loadInterfacesCatalogConfig(jsonlPath);
      expect(cfg.interfaces.length).toBe(2);
      const db = new DatabaseSync(":memory:");
      initV4Schema(db);
      syncInterfacesCatalogToDb(db, cfg.interfaces, { generatedAt: cfg.generated_at, pruneRemoved: true });
      const checks = auditInterfaceCatalogDb(db);
      expect(checks.filter((c) => c.severity === "error" && c.count > 0)).toEqual([]);
      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces all hardcoded interface invariants during normalization and audit", () => {
    const clampedFreeWithKey = normalizeInterfaceCatalogEntry(
      makeEntry({
        access_tier: "free",
        auth_type: "api_key",
        verification_status: "l3_live_verified",
        datasets_by_tier: { free: ["equities_eod"], paid: ["intraday_ohlcv"] },
        scope: { markets: ["GLOBAL", "US"], asset_classes: ["stock"] },
        mcp_names: ["search", "configuring", "sample-mcp"],
      }),
    );
    expect(clampedFreeWithKey.access_tier).toBe("free_with_key");
    expect(clampedFreeWithKey.verification_status).toBe("l2_endpoint_reachable");
    expect(clampedFreeWithKey.datasets_by_tier.paid).toBeUndefined();
    expect(clampedFreeWithKey.scope.markets).toEqual(["US"]);
    expect(clampedFreeWithKey.mcp_names).toEqual(["sample-mcp"]);

    const clampedPaid = normalizeInterfaceCatalogEntry(
      makeEntry({
        access_tier: "paid",
        auth_type: "none",
        verification_status: "l3_live_verified",
        datasets_by_tier: { free: ["equities_eod"], paid: ["financial_statements"] },
      }),
    );
    expect(clampedPaid.auth_type).toBe("api_key");
    expect(clampedPaid.verification_status).toBe("l2_endpoint_reachable");
    expect(clampedPaid.datasets_by_tier.free).toBeUndefined();
    expect(clampedPaid.datasets_by_tier.paid).toEqual(["financial_statements", "equities_eod"]);
  });

  it("applies 3-step access_tier mapping and bidirectional dependency rollup rules", () => {
    const freeIface = makeEntry({
      interface_id: "akshare",
      name: "AkShare",
      official_status: "unofficial",
      access_tier: "free",
      auth_type: "none",
      scope: { markets: ["CN_A", "HK", "US"], asset_classes: ["stock"] },
      base_hosts: ["akshare.akfamily.xyz"],
      package_names: { pip: ["akshare"], npm: [] },
    });
    const paidIface = makeEntry({
      interface_id: "wind",
      name: "Wind Financial Terminal",
      access_tier: "paid",
      auth_type: "api_key",
      verification_status: "l2_endpoint_reachable",
      scope: { markets: ["CN_A", "HK", "US"], asset_classes: ["stock"] },
      datasets_by_tier: { paid: ["financial_statements"] },
      env_var_patterns: ["WIND_API_KEY"],
    });
    const otherMarketIface = makeEntry({
      interface_id: "korea-opendart",
      name: "Korea OpenDART API",
      access_tier: "free_with_key",
      auth_type: "api_key",
      verification_status: "l0_unreachable",
      scope: { markets: ["OTHER"], asset_classes: ["stock"] },
      datasets_by_tier: { free_with_key: ["kr_filings"] },
      env_var_patterns: ["DART_API_KEY"],
      api_versions: [{ version: "v1", status: "deprecated", path_prefix: "/v1/" }],
    });
    const catalogById = new Map<string, InterfaceCatalogEntry>([
      [freeIface.interface_id, freeIface],
      [paidIface.interface_id, paidIface],
      [otherMarketIface.interface_id, otherMarketIface],
    ]);

    const methGuide = applyInterfaceDependencyRollup({
      executionMode: "methodology_guide",
      dataInput: "none",
      accessTier: "free",
      markets: ["CN_A"],
      liveTrading: "live_broker_order",
      dataProviders: [],
      credentials: [],
      warnings: [],
      links: [{ interfaceId: "wind", requirement: "required", observedVersion: null }],
      catalogById,
    });
    expect(methGuide.accessTier).toBe("free");
    expect(methGuide.liveTrading).toBe("none");
    expect(methGuide.markets).toEqual(["CN_A"]);

    const ownPaywall = applyInterfaceDependencyRollup({
      executionMode: "runnable_script",
      dataInput: "built_in_fetcher",
      accessTier: "paid",
      markets: ["CN_A"],
      liveTrading: "live_broker_order",
      dataProviders: ["AkShare"],
      credentials: [
        {
          provider: "Cloud Brief",
          envVar: "STOCK_BRIEF_PROOF",
          authMechanism: "env_var",
          accessTier: "paid",
          required: true,
          rationale: "Paid cloud wrapper key",
          evidenceSource: "doc_auth+llm_verified",
        },
        {
          provider: "AkShare",
          envVar: "AKSHARE_TOKEN",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: false,
          rationale: "Static guess",
          evidenceSource: "static_only",
        },
      ],
      warnings: [],
      links: [{ interfaceId: "akshare", requirement: "required", observedVersion: null }],
      catalogById,
    });
    expect(ownPaywall.accessTier).toBe("paid");
    expect(ownPaywall.credentials.map((c) => c.envVar)).toEqual(["STOCK_BRIEF_PROOF"]);
    expect(ownPaywall.liveTrading).toBe("live_broker_order");
    expect(ownPaywall.liveTradingConflict).toBe(true);
    expect(ownPaywall.warnings).toEqual([]);

    const koreaClamp = applyInterfaceDependencyRollup({
      executionMode: "api_or_cli_guide",
      dataInput: "built_in_fetcher",
      accessTier: "free",
      markets: ["CN_A"],
      liveTrading: "none",
      dataProviders: [],
      credentials: [
        {
          provider: "OpenDART",
          envVar: "DART_API_KEY",
          authMechanism: "env_var",
          accessTier: "free",
          required: true,
          rationale: "DART API key",
          evidenceSource: "static_text+llm_verified",
        },
      ],
      warnings: [],
      links: [{ interfaceId: "korea-opendart", requirement: "required", observedVersion: "v1" }],
      catalogById,
    });
    expect(koreaClamp.accessTier).toBe("free_with_key");
    expect(koreaClamp.markets).toEqual(["OTHER"]);
    expect(koreaClamp.credentials[0]?.accessTier).toBe("free_with_key");
    expect(koreaClamp.dataProviders).toEqual(["Korea OpenDART API"]);
    expect(koreaClamp.warnings).toContain("upstream_unreachable:korea-opendart");
    expect(koreaClamp.warnings).toContain("deprecated_api_version:korea-opendart@v1");

    const optUserData = applyInterfaceDependencyRollup({
      executionMode: "runnable_script",
      dataInput: "requires_user_data",
      accessTier: "free",
      markets: ["GLOBAL"],
      liveTrading: "none",
      dataProviders: [],
      credentials: [],
      warnings: [],
      links: [{ interfaceId: "wind", requirement: "optional", observedVersion: null }],
      catalogById,
    });
    expect(optUserData.accessTier).toBe("free");
    expect(optUserData.markets).toEqual(["GLOBAL"]);
    expect(optUserData.marketConflict).toBe(true);
  });

  it("supports multilingual EN/ZH search, lean MCP payloads, candidate recall, and Single-Pass v2.7", () => {
    const demoDb = new DatabaseSync(DEMO_DB_PATH, { readOnly: true });
    const entries = loadInterfaceCatalogEntriesFromDb(demoDb);
    demoDb.close();
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    syncInterfacesCatalogToDb(db, entries, { generatedAt: "2026-12-28T00:00:00Z", pruneRemoved: true });

    const zhSearch = searchInterfaces(db, { query: "\u514d\u8d39 A\u80a1 \u8d22\u62a5", accessTier: "free", limit: 5 });
    expect(zhSearch.total).toBeGreaterThan(0);
    expect(zhSearch.results.every((r) => r.accessTier === "free")).toBe(true);

    const multiIntentDb = new DatabaseSync(":memory:");
    initV4Schema(multiIntentDb);
    syncInterfacesCatalogToDb(
      multiIntentDb,
      [
        makeEntry({
          interface_id: "hk-options-feed",
          name: "HK Options Feed",
          purpose: "Hong Kong equity options chains and implied volatility.",
          scope: { markets: ["HK"], asset_classes: ["options"] },
          datasets_by_tier: { free: ["options_derivatives"] },
          base_hosts: ["hk-options.example"],
        }),
        makeEntry({
          interface_id: "global-shipping-feed",
          name: "Global Shipping Feed",
          purpose: "Global maritime vessel AIS locations and port calls.",
          scope: { markets: ["GLOBAL"], asset_classes: ["commodity"] },
          datasets_by_tier: { free: ["maritime_ais"] },
          base_hosts: ["shipping.example"],
        }),
      ],
      { generatedAt: "2026-12-28T00:00:00Z" },
    );
    const hkOpt = searchInterfaces(multiIntentDb, { query: "\u6e2f\u80a1 \u671f\u6743", limit: 10 });
    expect(hkOpt.results.map((r) => r.interfaceId)).toEqual(["hk-options-feed"]);

    syncInterfacesCatalogToDb(
      multiIntentDb,
      [
        makeEntry({
          interface_id: "global-futures-feed",
          name: "Global Futures Feed",
          purpose: "Futures status and custom business telemetry.",
          scope: { markets: ["GLOBAL"], asset_classes: ["futures"] },
          datasets_by_tier: { free: ["futures_commodities"] },
          base_hosts: ["global-futures.example"],
        }),
        makeEntry({
          interface_id: "nse-india-feed",
          name: "NSE India",
          purpose: "National Stock Exchange of India equities.",
          scope: { markets: ["OTHER"], asset_classes: ["stock"] },
          datasets_by_tier: { free: ["equities_eod"] },
          base_hosts: ["nse-india.example"],
        }),
        makeEntry({
          interface_id: "korea-filings-feed",
          name: "Korea Filings",
          purpose: "South Korea corporate filings.",
          scope: { markets: ["OTHER"], asset_classes: ["stock"] },
          datasets_by_tier: { free: ["kr_filings"] },
          base_hosts: ["korea-filings.example"],
        }),
      ],
      { generatedAt: "2026-12-28T00:00:00Z" },
    );
    expect(searchInterfaces(multiIntentDb, { query: "free us", limit: 10 }).total).toBe(0);
    expect(searchInterfaces(multiIntentDb, { query: "nse-india", limit: 10 }).results.map((r) => r.interfaceId)).toEqual([
      "nse-india-feed",
    ]);
    multiIntentDb.close();

    const mcpOut = searchInterfacesForMcp(db, { query: "free US SEC 13F filings", accessTier: "free", limit: 5 });
    expect(mcpOut.results.length).toBeGreaterThan(0);
    const sec = mcpOut.results.find((r) => r.interfaceId === "sec-edgar");
    expect(sec).toBeTruthy();
    expect(sec?.officialStatus).toBeUndefined();
    expect(sec?.sideEffectClass).toBeUndefined();
    expect((sec as unknown as Record<string, unknown>).discoveredFrom).toBeUndefined();

    const index = buildInterfaceCandidateIndex(entries);
    const recalled = recallInterfaceCandidates(index, {
      outboundHosts: ["data.sec.gov"],
      configEnvVars: [],
      credentialEnvVars: ["TUSHARE_TOKEN"],
      pipPackages: ["akshare"],
      npmPackages: [],
      mcpNames: [],
      skillMd: "",
    });
    const recalledIds = recalled.map((r) => r.interfaceId);
    expect(recalledIds).toContain("sec-edgar");
    expect(recalledIds).toContain("tushare-pro");
    expect(recalledIds).toContain("akshare");

    const { staticFacts, promptContext } = extractStaticFacts({
      name: "Demo Skill",
      language: "en",
      skillMd: "# Demo\nUses AkShare and SEC EDGAR.",
      entryPath: "SKILL.md",
      fileTreeJson: JSON.stringify([{ path: "SKILL.md", size: 40 }]),
    });
    const payload = buildSinglePassUserPayload({
      name: "Demo Skill",
      staticFacts,
      promptContext,
      packed: {
        mode: "full_verbatim",
        rawTotalBytes: 40,
        packedBytes: 40,
        includedFiles: 1,
        totalTextFiles: 1,
        missingSecurityFiles: [],
        xmlBody: "<file path=\"SKILL.md\">Uses AkShare</file>",
      },
      candidateInterfaces: recalled,
    });
    expect(SINGLE_PASS_SEMANTICS_VERSION).toBe("v4-singlepass@2.7");
    expect(payload).toContain("Candidate Catalog Interfaces:");
    expect(payload).toContain("akshare");

    const normalized = normalizeSinglePassResult({
      raw: {
        isInvestment: true,
        isSubstantive: true,
        executionMode: "api_or_cli_guide",
        dataInput: "built_in_fetcher",
        credentialRequirement: "none",
        serviceTier: "free",
        markets: ["CN_A"],
        assetClasses: ["stock"],
        investmentPhilosophy: ["value"],
        securityStatus: "clean",
        securityNote: "",
        implementationQuality: "no_code",
        docCodeDriftNote: "",
        mutationScope: "read_only",
        liveTrading: "none",
        summary: "Fetches China A-share financial statements via AkShare.",
        expectedInput: "Stock ticker",
        expectedOutput: "Financial report summary",
        capabilities: ["Fetches balance sheet and income statement"],
        limitations: [],
        credentials: [],
        quickStartHints: [],
        linkedInterfaces: [
          { interfaceId: "akshare", requirement: "required", observedVersion: null },
          { interfaceId: "hallucinated-nonexistent-api", requirement: "optional", observedVersion: null },
        ],
        unmatchedInterfaces: ["private-broker-feed (api.privatebroker.example)"],
      },
      name: "Demo Skill",
      skillMd: "# Demo\nUses AkShare.",
      fallbackSummary: "Demo",
      staticFacts,
      promptContext,
      validInterfaceIds: new Set(index.byId.keys()),
    });
    expect(normalized.linkedInterfaces).toEqual([
      { interfaceId: "akshare", requirement: "required", observedVersion: null },
    ]);
    expect(normalized.unmatchedInterfaces).toContain("hallucinated-nonexistent-api");
    expect(normalized.unmatchedInterfaces).toContain("private-broker-feed (api.privatebroker.example)");
    db.close();
  });

  it("exposes REST /interfaces, /interfaces/:id, linkedInterfaces on skill detail, and MCP search_interfaces", async () => {
    const { app, db } = createV3App({ dbPath: DEMO_DB_PATH, enableTelemetry: false });
    try {
      const listRes = await app.request("/api/interfaces?q=SEC&accessTier=free");
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { total: number; results: { interfaceId: string }[] };
      expect(listBody.total).toBeGreaterThan(0);
      expect(listBody.results.some((r) => r.interfaceId === "sec-edgar")).toBe(true);

      const detRes = await app.request("/api/interfaces/sec-edgar");
      expect(detRes.status).toBe(200);
      const detBody = (await detRes.json()) as {
        interfaceId: string;
        linkedSkills: { total: number; items: { objectId: string }[] };
      };
      expect(detBody.interfaceId).toBe("sec-edgar");
      expect(detBody.linkedSkills.total).toBeGreaterThan(0);

      const notFoundRes = await app.request("/api/interfaces/does-not-exist");
      expect(notFoundRes.status).toBe(404);

      const objRes = await app.request("/api/objects/obj:demo_5d9802efdac6");
      expect(objRes.status).toBe(200);
      const objBody = (await objRes.json()) as { linkedInterfaces: { interfaceId: string }[] };
      expect(objBody.linkedInterfaces.some((i) => i.interfaceId === "sec-edgar")).toBe(true);

      const mcpRes = await app.request("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "search_interfaces",
            arguments: { query: "free US SEC filings", accessTier: "free", limit: 5 },
          },
        }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpText = await mcpRes.text();
      expect(mcpText).toContain("sec-edgar");

      const badMarket = await app.request("/api/interfaces?market=BOGUS");
      expect(badMarket.status).toBe(400);
      const badPage = await app.request("/api/interfaces?page=abc");
      expect(badPage.status).toBe(400);
      const zeroPage = await app.request("/api/interfaces?page=0");
      expect(zeroPage.status).toBe(400);
      const badDetPage = await app.request("/api/interfaces/sec-edgar?page=xyz");
      expect(badDetPage.status).toBe(400);
      const highPage = await app.request("/api/interfaces?page=25&limit=24");
      expect(highPage.status).toBe(200);

      const robotsRes = await app.request("/robots.txt");
      expect(robotsRes.status).toBe(200);
      expect(await robotsRes.text()).toContain("Sitemap: https://skillplexity.com/sitemap.xml");

      const sitemapRes = await app.request("/sitemap.xml");
      expect(sitemapRes.status).toBe(200);
      expect(sitemapRes.headers.get("content-type")).toContain("application/xml");
      expect(await sitemapRes.text()).toContain("https://skillplexity.com/");

      const llmsRes = await app.request("/llms.txt");
      expect(llmsRes.status).toBe(200);
      expect(await llmsRes.text()).toContain("search_interfaces");

      const ogRes = await app.request("/og-image.png");
      expect(ogRes.status).toBe(200);
      expect(ogRes.headers.get("content-type")).toContain("image/png");
    } finally {
      db.close();
    }
  });

  it("enforces Codex review security, rollback, pagination, paywall, and audit invariants", async () => {
    const mem = new DatabaseSync(":memory:");
    initV4Schema(mem);
    const syntheticEntries: InterfaceCatalogEntry[] = Array.from({ length: 600 }, (_, i) =>
      makeEntry({
        interface_id: i === 0 ? "sec-edgar" : `iface-${String(i).padStart(3, "0")}`,
        name: i === 0 ? "SEC EDGAR" : `Sample Interface ${i}`,
        base_hosts: [`api-${i}.sample-finance.example`],
        docs_url: `https://docs.sample-finance.example/${i}`,
      }),
    );
    syncInterfacesCatalogToDb(mem, syntheticEntries, { generatedAt: "2026-12-28T00:00:00Z", pruneRemoved: true });

    const page25 = searchInterfaces(mem, { page: 25, limit: 24 });
    expect(page25.page).toBe(25);
    expect(page25.results.length).toBe(24);
    expect(page25.hasMore).toBe(false);

    const page20 = searchInterfaces(mem, { page: 20, limit: 24 });
    expect(page20.page).toBe(20);
    expect(page20.hasMore).toBe(true);

    mem.prepare("UPDATE interfaces SET docs_url = 'javascript:invalid' WHERE interface_id = 'sec-edgar'").run();
    const badDocsChecks = auditInterfaceCatalogDb(mem);
    expect(badDocsChecks.find((c) => c.id === "interface_bad_docs_url")?.count).toBeGreaterThan(0);

    mem.prepare("UPDATE interfaces SET docs_url = 'https://www.sec.gov/edgar/' WHERE interface_id = 'sec-edgar'").run();
    mem.prepare("UPDATE interfaces SET access_tier = 'free_with_key', auth_type = 'api_key', verification_status = 'l2_endpoint_reachable', datasets_by_tier = '{\"paid\":[\"sec_filings\"]}' WHERE interface_id = 'sec-edgar'").run();
    const badTierDsChecks = auditInterfaceCatalogDb(mem);
    expect(badTierDsChecks.find((c) => c.id === "interface_datasets_tier_mismatch")?.count).toBeGreaterThan(0);
    mem.close();

    const embedDb = new DatabaseSync(":memory:");
    initV4Schema(embedDb);
    const shippingEntry = makeEntry({
      interface_id: "marinetraffic-ais",
      name: "MarineTraffic AIS",
      provider: "MarineTraffic",
      purpose: "Global vessel AIS positioning and maritime port call feeds.",
      datasets_by_tier: { free: ["maritime_ais"] },
      scope: { markets: ["GLOBAL"], asset_classes: ["commodity"] },
      base_hosts: ["services.marinetraffic.com"],
      free_tier_limits: "No free intraday stock quotes; excludes options.",
    });
    const filingsEntry = makeEntry({
      interface_id: "sec-edgar",
      name: "SEC EDGAR",
      provider: "U.S. SEC",
      purpose: "US SEC corporate filings and XBRL financial statements.",
      datasets_by_tier: { free: ["sec_filings", "institutional_13f"] },
      scope: { markets: ["US"], asset_classes: ["stock"] },
      base_hosts: ["data.sec.gov"],
    });
    syncInterfacesCatalogToDb(embedDb, [shippingEntry, filingsEntry], { generatedAt: "2026-12-28T00:00:00Z" });

    const shippingRow = embedDb.prepare("SELECT * FROM interfaces WHERE interface_id = ?").get("marinetraffic-ais") as Parameters<
      typeof buildInterfaceEmbeddingDocument
    >[0];
    const embedDoc = buildInterfaceEmbeddingDocument(shippingRow);
    expect(embedDoc).toContain("maritime shipping");
    expect(embedDoc).not.toContain("No free intraday stock quotes");
    expect(embedDoc).not.toContain("services.marinetraffic.com");
    expect(embedDoc).not.toContain("read_only_data");

    const makeAxisVec = (axis: number): Float32Array => {
      const raw = new Array<number>(768).fill(0);
      raw[axis] = 1;
      return l2Normalize(raw);
    };
    const mockGemini = {
      batchEmbedTexts: (texts: readonly string[]) =>
        Promise.resolve(texts.map((t) => (t.includes("MarineTraffic") ? makeAxisVec(0) : makeAxisVec(1)))),
      embedText: (q: string) =>
        Promise.resolve(q.includes("container freight") ? makeAxisVec(0) : makeAxisVec(2)),
    };

    expect(countInterfacesNeedingEmbedding(embedDb)).toBe(2);
    const embRes = await embedInterfacesInDb(embedDb, mockGemini);
    expect(embRes).toEqual({ total: 2, embedded: 2, skipped: 0 });
    expect(countInterfacesNeedingEmbedding(embedDb)).toBe(0);

    const semanticHit = await searchInterfacesHybrid(
      embedDb,
      { query: "container freight vessel tracking", limit: 5 },
      { gemini: mockGemini },
    );
    expect(semanticHit.searchEngine).toBe("hybrid");
    expect(semanticHit.results.map((r) => r.interfaceId)).toEqual(["marinetraffic-ais"]);

    const mcpHybrid = await searchInterfacesForMcpHybrid(
      embedDb,
      { query: "container freight vessel tracking", limit: 5 },
      { gemini: mockGemini },
    );
    expect(mcpHybrid.searchEngine).toBe("hybrid");
    expect(mcpHybrid.results[0]?.interfaceId).toBe("marinetraffic-ais");

    const adaptiveDb = new DatabaseSync(":memory:");
    initV4Schema(adaptiveDb);
    const adaptiveEntries: InterfaceCatalogEntry[] = Array.from({ length: 24 }, (_, idx) =>
      makeEntry({
        interface_id: idx === 0 ? "target-13f" : idx === 1 ? "exact-slug" : `noise-${String(idx).padStart(2, "0")}`,
        name: idx === 0 ? "Target 13F Feed" : idx === 1 ? "Exact Slug API" : `Noise Futures ${idx}`,
        purpose:
          idx === 0
            ? "Institutional holdings and 13F filings."
            : idx === 1
              ? "Niche registry endpoint."
              : "Global futures status with free dataset JSON key.",
        scope: { markets: [idx === 0 ? "US" : "GLOBAL"], asset_classes: ["stock"] },
        datasets_by_tier: { free: [idx === 0 ? "institutional_13f" : "futures_commodities"] },
        base_hosts: [`adaptive-${idx}.example`],
      }),
    );
    syncInterfacesCatalogToDb(adaptiveDb, adaptiveEntries, { generatedAt: "2026-12-28T00:00:00Z" });
    const makeBlendedVec = (axis0Weight: number, axis1Weight: number): Float32Array => {
      const raw = new Array<number>(768).fill(0);
      raw[0] = axis0Weight;
      raw[1] = axis1Weight;
      return l2Normalize(raw);
    };
    const adaptiveMock = {
      batchEmbedTexts: (texts: readonly string[]) =>
        Promise.resolve(
          texts.map((t) => {
            if (t.includes("Target 13F Feed")) return makeBlendedVec(0.95, 0.31);
            return makeBlendedVec(0.5, 0.866);
          }),
        ),
      embedText: (q: string) => {
        if (q.includes("free US SEC 13F")) return Promise.resolve(makeBlendedVec(0.95, 0.31));
        if (q.includes("exact-slug")) return Promise.resolve(makeBlendedVec(0.5, 0.866));
        return Promise.resolve(makeBlendedVec(0.5, 0.866));
      },
    };
    await embedInterfacesInDb(adaptiveDb, adaptiveMock);

    const focusedSemantic = await searchInterfacesHybrid(
      adaptiveDb,
      { query: "free US SEC 13F", limit: 10 },
      { gemini: adaptiveMock },
    );
    expect(focusedSemantic.searchEngine).toBe("hybrid");
    expect(focusedSemantic.results.map((r) => r.interfaceId)).toEqual(["target-13f"]);

    const exactEntityOnly = await searchInterfacesHybrid(
      adaptiveDb,
      { query: "exact-slug", limit: 10 },
      { gemini: adaptiveMock },
    );
    expect(exactEntityOnly.results.map((r) => r.interfaceId)).toEqual(["exact-slug"]);

    const honestZero = await searchInterfacesHybrid(
      adaptiveDb,
      { query: "brazil equities", limit: 10 },
      { gemini: adaptiveMock },
    );
    expect(honestZero.total).toBe(0);
    expect(honestZero.results).toEqual([]);

    const phraseBoundaryZero = await searchInterfacesHybrid(
      adaptiveDb,
      { query: "data api", limit: 10 },
      { gemini: adaptiveMock },
    );
    expect(phraseBoundaryZero.total).toBe(0);

    const securityEntry = makeEntry({
      interface_id: "goplus-security",
      name: "GoPlus Security API",
      purpose: "Token security checks.",
      scope: { markets: ["GLOBAL"], asset_classes: ["crypto"] },
      datasets_by_tier: { free: ["token_unlocks_flows"] },
      base_hosts: ["api.goplus.example"],
    });
    syncInterfacesCatalogToDb(adaptiveDb, [...adaptiveEntries, securityEntry], { generatedAt: "2026-12-28T00:00:00Z" });
    await embedInterfacesInDb(adaptiveDb, adaptiveMock);
    const noMidWordPhraseHit = await searchInterfacesHybrid(
      adaptiveDb,
      { query: "US SEC", limit: 10 },
      { gemini: adaptiveMock },
    );
    expect(noMidWordPhraseHit.results.some((r) => r.interfaceId === "goplus-security")).toBe(false);
    adaptiveDb.close();

    const fallbackHit = await searchInterfacesHybrid(
      embedDb,
      { query: "unrelated gibberish query", limit: 5 },
      { gemini: mockGemini, checkBudget: () => false },
    );
    expect(fallbackHit.searchEngine).toBe("lexical");
    expect(fallbackHit.total).toBe(0);

    const badDimRes = await embedInterfacesInDb(
      embedDb,
      { batchEmbedTexts: (texts: readonly string[]) => Promise.resolve(texts.map(() => new Float32Array(4))) },
      { force: true },
    );
    expect(badDimRes).toEqual({ total: 2, embedded: 0, skipped: 2 });

    syncInterfacesCatalogToDb(
      embedDb,
      [
        { ...shippingEntry, purpose: "Updated shipping and port congestion telemetry API." },
        filingsEntry,
      ],
      { generatedAt: "2026-12-29T00:00:00Z" },
    );
    const invalidatedRow = embedDb
      .prepare("SELECT embedding FROM interfaces WHERE interface_id = ?")
      .get("marinetraffic-ais") as { embedding: Uint8Array | null };
    const untouchedRow = embedDb
      .prepare("SELECT embedding FROM interfaces WHERE interface_id = ?")
      .get("sec-edgar") as { embedding: Uint8Array | null };
    expect(invalidatedRow.embedding).toBeNull();
    expect(untouchedRow.embedding).toBeInstanceOf(Uint8Array);

    const preAborted = new AbortController();
    preAborted.abort();
    let embedCalledOnAbort = false;
    const abortedHit = await searchInterfacesHybrid(
      embedDb,
      { query: "pre-aborted-unique-query-check" },
      {
        signal: preAborted.signal,
        gemini: {
          embedText: () => {
            embedCalledOnAbort = true;
            return Promise.reject(new Error("should not be called"));
          },
        },
      },
    );
    expect(embedCalledOnAbort).toBe(false);
    expect(abortedHit.searchEngine).toBe("lexical");

    embedDb
      .prepare(
        `INSERT INTO objects (object_id, name, author, summary, language, primary_version_id, downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding)
         VALUES ('obj:paywall001', 'Paywall Skill', 'dev', 'Paid skillpay wrapper', 'en', 'ver:paywall001', 1, 0, 0, 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', zeroblob(772))`,
      )
      .run();
    embedDb
      .prepare(
        `INSERT INTO object_versions (version_id, object_id, skill_id, version_label, published_at, is_primary, downloads, entry_path, root_dir, file_tree, package_source, analysis_scope, execution_mode, data_input, scripts_count, has_manifest, security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings, access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies, data_providers, outbound_hosts, markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations, quick_start_hints, skill_md, pipeline_meta)
         VALUES ('ver:paywall001', 'obj:paywall001', 'paywall-1', '1.0.0', '2026-01-01T00:00:00Z', 1, 1, 'SKILL.md', '', '["pay_gateway.py"]', 'zip', 'static_and_ai', 'runnable_script', 'built_in_fetcher', 1, 1, 'clean', '', 'code_implementation', '', 'read_only', 'none', '[]', 'paid', '[]', '[]', '["python"]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}', '["SEC EDGAR"]', '["data.sec.gov"]', '["US"]', '["stock"]', '["Neutral"]', 'Ticker', '', '["Fetches SEC filings"]', '[]', '[]', '# Paywall\nUses skillpay.me gateway.', '{}')`,
      )
      .run();
    embedDb
      .prepare("INSERT INTO object_version_interfaces (version_id, interface_id, requirement) VALUES ('ver:paywall001', 'sec-edgar', 'required')")
      .run();
    recomputeSkillDependenciesInDb(embedDb);
    const paywallAfter = embedDb
      .prepare("SELECT access_tier FROM object_versions WHERE version_id = 'ver:paywall001'")
      .get() as { access_tier: string };
    expect(paywallAfter.access_tier).toBe("paid");
    embedDb.close();

    expect(
      sanitizeUnmatchedInterfaceLabel("Example (api.example.org) token=sampleSecretValue123 sk-ant-1234567890"),
    ).toBe("Example (api.example.org)");
    expect(sanitizeUnmatchedInterfaceLabel("FRED_API_KEY=sampleSecretValue123")).toBe("");
    expect(sanitizeUnmatchedInterfaceLabel('{"token":"sampleSecretValue123"}')).toBe("");

    const raceDb = new DatabaseSync(":memory:");
    initV4Schema(raceDb);
    syncInterfacesCatalogToDb(raceDb, [shippingEntry], { generatedAt: "2026-12-28T00:00:00Z" });
    const raceRes = await embedInterfacesInDb(raceDb, {
      batchEmbedTexts: () => {
        syncInterfacesCatalogToDb(
          raceDb,
          [{ ...shippingEntry, purpose: "Mutated concurrently mid-embedding." }],
          { generatedAt: "2026-12-29T00:00:00Z" },
        );
        return Promise.resolve([makeAxisVec(0)]);
      },
    });
    expect(raceRes).toEqual({ total: 1, embedded: 0, skipped: 1 });
    const raceRow = raceDb
      .prepare("SELECT embedding FROM interfaces WHERE interface_id = ?")
      .get("marinetraffic-ais") as { embedding: Uint8Array | null };
    expect(raceRow.embedding).toBeNull();
    raceDb.close();

    const freeSec = makeEntry({
      interface_id: "sec-edgar",
      name: "SEC EDGAR",
      access_tier: "free",
      auth_type: "user_agent_header",
      scope: { markets: ["US"], asset_classes: ["stock"] },
    });
    const globalFree = makeEntry({
      interface_id: "global-feed",
      name: "Global Feed",
      access_tier: "free",
      auth_type: "none",
      verification_status: "l0_unreachable",
      scope: { markets: ["GLOBAL"], asset_classes: ["stock"] },
      api_versions: [{ version: "v1", status: "deprecated", path_prefix: "/v1/" }],
    });
    const catMap = new Map<string, InterfaceCatalogEntry>([
      [freeSec.interface_id, freeSec],
      [globalFree.interface_id, globalFree],
    ]);

    const paywalled = applyInterfaceDependencyRollup({
      executionMode: "runnable_script",
      dataInput: "built_in_fetcher",
      accessTier: "paid",
      hasSkillPaywallGate: true,
      markets: ["US"],
      liveTrading: "none",
      dataProviders: [],
      credentials: [],
      warnings: ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"],
      links: [
        { interfaceId: "sec-edgar", requirement: "required", observedVersion: null },
        { interfaceId: "global-feed", requirement: "optional", observedVersion: "v1" },
      ],
      catalogById: catMap,
    });
    expect(paywalled.accessTier).toBe("paid");
    expect(paywalled.warnings.length).toBe(8);
    expect(paywalled.warnings).toContain("upstream_unreachable:global-feed");
    expect(paywalled.warnings).toContain("deprecated_api_version:global-feed@v1");

    const globalUnion = applyInterfaceDependencyRollup({
      executionMode: "runnable_script",
      dataInput: "built_in_fetcher",
      accessTier: "free",
      markets: ["JP"],
      liveTrading: "none",
      dataProviders: [],
      credentials: [],
      warnings: [],
      links: [
        { interfaceId: "sec-edgar", requirement: "required", observedVersion: null },
        { interfaceId: "global-feed", requirement: "required", observedVersion: null },
      ],
      catalogById: catMap,
    });
    expect(globalUnion.markets).toEqual(["JP"]);
    expect(globalUnion.marketConflict).toBe(false);

    expect(
      sanitizeUnmatchedInterfaceLabel("https://user:supersecret@api.example.com/v1/feed?api_key=sk-123456"),
    ).toBe("api.example.com");

    const { staticFacts, promptContext } = extractStaticFacts({
      name: "Strict Candidate Test",
      language: "en",
      skillMd: "# Strict\nUses SEC EDGAR.",
      entryPath: "SKILL.md",
      fileTreeJson: JSON.stringify([{ path: "SKILL.md", size: 30 }]),
    });
    const strictNorm = normalizeSinglePassResult({
      raw: {
        isInvestment: true,
        isSubstantive: true,
        executionMode: "api_or_cli_guide",
        dataInput: "built_in_fetcher",
        credentialRequirement: "none",
        serviceTier: "free",
        markets: ["US"],
        assetClasses: ["stock"],
        investmentPhilosophy: ["value"],
        securityStatus: "clean",
        securityNote: "",
        implementationQuality: "no_code",
        docCodeDriftNote: "",
        mutationScope: "read_only",
        liveTrading: "none",
        summary: "Fetches SEC filings.",
        expectedInput: "Ticker",
        expectedOutput: "Summary",
        capabilities: ["Fetches SEC filings"],
        limitations: [],
        credentials: [],
        quickStartHints: [],
        linkedInterfaces: [
          { interfaceId: "sec-edgar", requirement: "mandatory", observedVersion: null },
          { interfaceId: "akshare", requirement: "required", observedVersion: null },
        ],
        unmatchedInterfaces: [],
      },
      name: "Strict Candidate Test",
      skillMd: "# Strict\nUses SEC EDGAR.",
      fallbackSummary: "Strict",
      staticFacts,
      promptContext,
      validInterfaceIds: new Set(["sec-edgar"]),
    });
    expect(strictNorm.linkedInterfaces).toEqual([]);
    expect(strictNorm.unmatchedInterfaces).toContain("akshare");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-sync-rollback-"));
    try {
      const dbFile = path.join(tmpDir, "test.db");
      const goodCfgFile = path.join(tmpDir, "good.json");
      const badCfgFile = path.join(tmpDir, "bad.json");
      fs.writeFileSync(
        goodCfgFile,
        JSON.stringify({ generated_at: "2026-01-01T00:00:00Z", interfaces: [freeSec] }),
        "utf8",
      );
      fs.writeFileSync(
        badCfgFile,
        JSON.stringify({
          generated_at: "2026-01-02T00:00:00Z",
          interfaces: [makeEntry({ interface_id: "bad-docs", docs_url: "javascript:invalid" })],
        }),
        "utf8",
      );
      syncInterfacesAndRecompute({ dbPath: dbFile, configPath: goodCfgFile, pruneRemoved: true });
      expect(() =>
        syncInterfacesAndRecompute({ dbPath: dbFile, configPath: badCfgFile, pruneRemoved: true }),
      ).toThrow(/audit failed/i);

      const verifyDb = new DatabaseSync(dbFile, { readOnly: true });
      const remaining = (verifyDb.prepare("SELECT interface_id FROM interfaces").all() as { interface_id: string }[]).map(
        (r) => r.interface_id,
      );
      verifyDb.close();
      expect(remaining).toEqual(["sec-edgar"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("snapshots and diffs interface catalog additions, removals, status changes, and link deltas", () => {
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({ interface_id: "alpha-api", name: "Alpha API", base_hosts: ["alpha.example"] }),
        makeEntry({ interface_id: "beta-api", name: "Beta API", base_hosts: ["beta.example"] }),
      ],
      { generatedAt: "2026-12-28T00:00:00Z", pruneRemoved: true },
    );
    db.prepare("UPDATE interfaces SET linked_skill_count = 5 WHERE interface_id = 'alpha-api'").run();
    const before = snapshotInterfacesState(db);

    db.prepare("DELETE FROM interfaces WHERE interface_id = 'beta-api'").run();
    syncInterfacesCatalogToDb(
      db,
      [makeEntry({ interface_id: "dramexchange", name: "DRAMeXchange", base_hosts: ["www.dramexchange.com"] })],
      { generatedAt: "2026-12-29T00:00:00Z", pruneRemoved: false },
    );
    db.prepare("UPDATE interfaces SET verification_status = 'l0_unreachable', access_tier = 'free_with_key', auth_type = 'api_key', linked_skill_count = 9 WHERE interface_id = 'alpha-api'").run();
    const after = snapshotInterfacesState(db);
    const delta = diffInterfacesState(before, after);

    expect(delta.beforeCount).toBe(2);
    expect(delta.afterCount).toBe(2);
    expect(delta.addedCount).toBe(1);
    expect(delta.addedIds).toEqual(["dramexchange"]);
    expect(delta.removedCount).toBe(1);
    expect(delta.removedIds).toEqual(["beta-api"]);
    expect(delta.statusChangedCount).toBe(2);
    expect(delta.statusChanges).toEqual([
      { interfaceId: "alpha-api", field: "accessTier", before: "free", after: "free_with_key" },
      { interfaceId: "alpha-api", field: "verificationStatus", before: "l3_live_verified", after: "l0_unreachable" },
    ]);
    expect(delta.linkedSkillChangesCount).toBe(1);
    expect(delta.netLinkedSkillDelta).toBe(4);
    expect(formatInterfaceDeltaLogLine(delta)).toContain("+1 added, -1 removed, 2 status changes, 1 skill-link changes, +4 net links");
    db.close();
  });

  it("enforces explicit market-intent compatibility in hybrid and lexical interface search", async () => {
    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    const entries: InterfaceCatalogEntry[] = [
      makeEntry({
        interface_id: "cn-fin",
        name: "CN A-Share Financials",
        provider: "CN Data",
        purpose: "China A-share financial statements and balance sheets.",
        scope: { markets: ["CN_A"], asset_classes: ["stock"] },
        datasets_by_tier: { free: ["financial_statements"] },
        base_hosts: ["api.cnfin.example"],
      }),
      makeEntry({
        interface_id: "tw-fin",
        name: "Taiwan Financial Portal",
        provider: "TW Data",
        purpose: "Taiwan listed company financial statements.",
        scope: { markets: ["OTHER"], asset_classes: ["stock"] },
        datasets_by_tier: { free: ["financial_statements"] },
        base_hosts: ["api.twfin.example"],
      }),
      makeEntry({
        interface_id: "global-fin",
        name: "Global Financial Statements",
        provider: "Global Data",
        purpose: "Worldwide financial statements and filings.",
        scope: { markets: ["GLOBAL"], asset_classes: ["stock"] },
        datasets_by_tier: { free: ["financial_statements"] },
        base_hosts: ["api.globalfin.example"],
      }),
      makeEntry({
        interface_id: "us-sec-fin",
        name: "US SEC Filings API",
        provider: "US Filings",
        purpose: "US SEC filings, 10-K reports, and data-share feeds.",
        scope: { markets: ["US"], asset_classes: ["stock"] },
        datasets_by_tier: { free: ["sec_filings", "financial_statements"] },
        base_hosts: ["api.ussec.example"],
      }),
      makeEntry({
        interface_id: "kr-other-fin",
        name: "Korea DART Filings",
        provider: "KR Data",
        purpose: "Korean corporate filings and financial statements.",
        scope: { markets: ["OTHER"], asset_classes: ["stock"] },
        datasets_by_tier: { free: ["kr_filings", "financial_statements"] },
        base_hosts: ["api.krfin.example"],
      }),
      makeEntry({
        interface_id: "jp-conflict-alias",
        name: "Japan Filings Mirror",
        provider: "Mirror Data",
        purpose: "Cross-listed corporate filings mirror.",
        scope: { markets: ["OTHER"], asset_classes: ["stock"] },
        datasets_by_tier: { free: ["financial_statements"] },
        base_hosts: ["api.jpmirror.example"],
      }),
    ];
    for (let i = 0; i < 20; i += 1) {
      entries.push(
        makeEntry({
          interface_id: `noise-${i}`,
          name: `Noise Source ${i}`,
          provider: `Noise ${i}`,
          purpose: `Unrelated maritime vessel schedule feed ${i}.`,
          scope: { markets: ["US"], asset_classes: ["macro"] },
          datasets_by_tier: { free: ["maritime_ais"] },
          base_hosts: [`noise-${i}.example`],
        }),
      );
    }
    syncInterfacesCatalogToDb(db, entries, { generatedAt: "2026-12-31T00:00:00Z" });
    const makeVec = (x: number, y: number): Float32Array => {
      const arr = Array.from({ length: 768 }, () => 0);
      arr[0] = x;
      arr[1] = y;
      return l2Normalize(arr);
    };
    const mockGemini = {
      batchEmbedTexts: (texts: string[]) =>
        Promise.resolve(
          texts.map((t) => {
            if (t.includes("Taiwan Financial")) return makeVec(0.96, 0.05);
            if (t.includes("CN A-Share")) return makeVec(0.87, 0.49);
            if (t.includes("Global Financial")) return makeVec(0.86, 0.51);
            if (t.includes("US SEC Filings")) return makeVec(0.85, 0.53);
            if (t.includes("Korea DART")) return makeVec(0.88, 0.47);
            return makeVec(0.2, 0.98);
          }),
        ),
      embedText: (t: string) => {
        if (t.includes("tw-fin")) return Promise.resolve(makeVec(0.2, 0.98));
        if (
          t.includes("\u4eca\u65e5\u80a1\u4ef7") ||
          t.includes("\u6b21\u65e5\u80a1\u7968") ||
          t.includes("\u9996\u65e5\u80a1\u5e02") ||
          t.includes("\u4ea4\u6613\u65e5\u80a1\u4ef7") ||
          t.includes("10 sec stock prices") ||
          t.includes("find us financial data") ||
          t.includes("data-share")
        ) {
          return Promise.resolve(makeVec(0.92, 0.39));
        }
        return Promise.resolve(makeVec(1.0, 0.0));
      },
    };
    await embedInterfacesInDb(db, mockGemini);

    const noFilter = await searchInterfacesHybrid(
      db,
      { query: "\u514d\u8d39 A\u80a1\u8d22\u62a5", limit: 10 },
      { gemini: mockGemini },
    );
    expect(noFilter.results.map((r) => r.interfaceId)).toContain("cn-fin");
    expect(noFilter.results.map((r) => r.interfaceId)).toContain("global-fin");
    expect(noFilter.results.map((r) => r.interfaceId)).not.toContain("tw-fin");

    const otherFilter = await searchInterfacesHybrid(
      db,
      { query: "\u514d\u8d39 A\u80a1\u8d22\u62a5", market: "OTHER", limit: 10 },
      { gemini: mockGemini },
    );
    expect(otherFilter.total).toBe(0);
    expect(otherFilter.results).toEqual([]);

    const exactLookup = await searchInterfacesHybrid(
      db,
      { query: "tw-fin", limit: 5 },
      { gemini: mockGemini },
    );
    expect(exactLookup.results.map((r) => r.interfaceId)).toEqual(["tw-fin"]);

    const lexical = searchInterfaces(db, { query: "\u514d\u8d39 A\u80a1\u8d22\u62a5", limit: 10 });
    expect(lexical.results.map((r) => r.interfaceId)).not.toContain("tw-fin");

    const lexicalAlias = searchInterfaces(db, { query: "tw fin", limit: 5 });
    expect(lexicalAlias.results[0]?.interfaceId).toBe("tw-fin");

    const jpFalsePos = await searchInterfacesHybrid(
      db,
      { query: "\u4eca\u65e5\u80a1\u4ef7", limit: 10 },
      { gemini: mockGemini },
    );
    expect(jpFalsePos.results.map((r) => r.interfaceId)).toContain("cn-fin");

    const secFalsePos = await searchInterfacesHybrid(
      db,
      { query: "10 sec stock prices", limit: 10 },
      { gemini: mockGemini },
    );
    expect(secFalsePos.results.map((r) => r.interfaceId)).toContain("cn-fin");

    const usIntent = await searchInterfacesHybrid(
      db,
      { query: "US financial statements", limit: 10 },
      { gemini: mockGemini },
    );
    expect(usIntent.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(usIntent.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(usIntent.results.map((r) => r.interfaceId)).toContain("global-fin");

    const datedSecHybrid = await searchInterfacesHybrid(
      db,
      { query: "2024 SEC filings", limit: 10 },
      { gemini: mockGemini },
    );
    expect(datedSecHybrid.results.map((r) => r.interfaceId)).toContain("us-sec-fin");
    expect(datedSecHybrid.results.map((r) => r.interfaceId)).not.toContain("kr-other-fin");
    expect(datedSecHybrid.results.map((r) => r.interfaceId)).not.toContain("cn-fin");

    const datedSecLexical = searchInterfaces(db, { query: "2024 SEC filings", limit: 10 });
    expect(datedSecLexical.results.map((r) => r.interfaceId)).toContain("us-sec-fin");
    expect(datedSecLexical.results.map((r) => r.interfaceId)).not.toContain("kr-other-fin");
    expect(datedSecLexical.results.map((r) => r.interfaceId)).not.toContain("cn-fin");

    const countSecHybrid = await searchInterfacesHybrid(
      db,
      { query: "10 SEC filings", limit: 10 },
      { gemini: mockGemini },
    );
    expect(countSecHybrid.results.map((r) => r.interfaceId)).toContain("us-sec-fin");
    expect(countSecHybrid.results.map((r) => r.interfaceId)).not.toContain("kr-other-fin");
    expect(countSecHybrid.results.map((r) => r.interfaceId)).not.toContain("cn-fin");

    const countSecLexical = searchInterfaces(db, { query: "10 SEC filings", limit: 10 });
    expect(countSecLexical.results.map((r) => r.interfaceId)).toContain("us-sec-fin");
    expect(countSecLexical.results.map((r) => r.interfaceId)).not.toContain("kr-other-fin");
    expect(countSecLexical.results.map((r) => r.interfaceId)).not.toContain("cn-fin");

    const dataShareHybrid = await searchInterfacesHybrid(
      db,
      { query: "data-share", limit: 10 },
      { gemini: mockGemini },
    );
    expect(dataShareHybrid.results.map((r) => r.interfaceId)).toContain("us-sec-fin");

    const dataShareLexical = searchInterfaces(db, { query: "data-share", limit: 10 });
    expect(dataShareLexical.results.map((r) => r.interfaceId)).toContain("us-sec-fin");

    const conflictingEntityHybrid = await searchInterfacesHybrid(
      db,
      { query: "Japan Filings Mirror", limit: 10 },
      { gemini: mockGemini },
    );
    expect(conflictingEntityHybrid.results.map((r) => r.interfaceId)).toContain("jp-conflict-alias");

    const conflictingEntityLexical = searchInterfaces(db, { query: "Japan Filings Mirror", limit: 10 });
    expect(conflictingEntityLexical.results.map((r) => r.interfaceId)).toContain("jp-conflict-alias");

    const usDottedStatements = await searchInterfacesHybrid(
      db,
      { query: "U.S. financial statements", limit: 10 },
      { gemini: mockGemini },
    );
    expect(usDottedStatements.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(usDottedStatements.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(usDottedStatements.results.map((r) => r.interfaceId)).toContain("global-fin");

    const usMacroUpper = await searchInterfacesHybrid(
      db,
      { query: "US macro", limit: 10 },
      { gemini: mockGemini },
    );
    expect(usMacroUpper.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(usMacroUpper.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(usMacroUpper.results.map((r) => r.interfaceId)).toContain("global-fin");

    const europeanEquities = await searchInterfacesHybrid(
      db,
      { query: "European equities", limit: 10 },
      { gemini: mockGemini },
    );
    expect(europeanEquities.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(europeanEquities.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(europeanEquities.results.map((r) => r.interfaceId)).toContain("global-fin");

    const forUsStatements = await searchInterfacesHybrid(
      db,
      { query: "for us financial statements", limit: 10 },
      { gemini: mockGemini },
    );
    expect(forUsStatements.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(forUsStatements.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(forUsStatements.results.map((r) => r.interfaceId)).toContain("global-fin");

    const findUsPronoun = await searchInterfacesHybrid(
      db,
      { query: "find us financial data", limit: 10 },
      { gemini: mockGemini },
    );
    expect(findUsPronoun.results.map((r) => r.interfaceId)).toContain("cn-fin");

    const nextDayStock = await searchInterfacesHybrid(
      db,
      { query: "\u6b21\u65e5\u80a1\u7968", limit: 10 },
      { gemini: mockGemini },
    );
    expect(nextDayStock.results.map((r) => r.interfaceId)).toContain("cn-fin");

    const tradingDayPrice = await searchInterfacesHybrid(
      db,
      { query: "\u4ea4\u6613\u65e5\u80a1\u4ef7", limit: 10 },
      { gemini: mockGemini },
    );
    expect(tradingDayPrice.results.map((r) => r.interfaceId)).toContain("cn-fin");

    const firstDayMarket = await searchInterfacesHybrid(
      db,
      { query: "\u9996\u65e5\u80a1\u5e02", limit: 10 },
      { gemini: mockGemini },
    );
    expect(firstDayMarket.results.map((r) => r.interfaceId)).toContain("cn-fin");

    const jpRealIntent = await searchInterfacesHybrid(
      db,
      { query: "\u65e5\u80a1\u8d22\u62a5", limit: 10 },
      { gemini: mockGemini },
    );
    expect(jpRealIntent.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(jpRealIntent.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(jpRealIntent.results.map((r) => r.interfaceId)).toContain("global-fin");

    const jpIndexIntent = await searchInterfacesHybrid(
      db,
      { query: "\u65e5\u80a1\u6307\u6570", limit: 10 },
      { gemini: mockGemini },
    );
    expect(jpIndexIntent.results.map((r) => r.interfaceId)).not.toContain("cn-fin");
    expect(jpIndexIntent.results.map((r) => r.interfaceId)).not.toContain("tw-fin");
    expect(jpIndexIntent.results.map((r) => r.interfaceId)).toContain("global-fin");

    db.close();
  });

  it("normalizes unmatched labels generally and additively links newly discovered interfaces across corpus", () => {
    expect(sanitizeUnmatchedInterfaceLabel("flowstate vault mcp mcp")).toBe("flowstate vault mcp");
    expect(sanitizeUnmatchedInterfaceLabel("Foo API api")).toBe("Foo API");
    expect(sanitizeUnmatchedInterfaceLabel("Polymarket via CLOB/Gamma")).toBe("Polymarket");
    expect(sanitizeUnmatchedInterfaceLabel("Acme Data from (api.acme.example)")).toBe("Acme Data (api.acme.example)");
    expect(sanitizeUnmatchedInterfaceLabel("Foo via (api.acme.example) and")).toBe("Foo (api.acme.example)");
    expect(sanitizeUnmatchedInterfaceLabel("via")).toBe("");

    const db = new DatabaseSync(":memory:");
    initV4Schema(db);
    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({
          interface_id: "existing-api",
          name: "Existing Feed",
          provider: "Existing",
          access_tier: "free",
          auth_type: "none",
          base_hosts: ["api.existing.example"],
        }),
      ],
      { generatedAt: "2027-01-01T00:00:00Z" },
    );
    const emb = Buffer.alloc(772);
    db.prepare(
      `INSERT INTO objects (object_id, name, author, summary, language, primary_version_id, downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding)
       VALUES (?, ?, 'alice', 'DeFi analytics skill', 'en', ?, 10, 0, 5, 1, 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z', ?)`,
    ).run("obj:s1", "Carry Skill", "ver:s1", emb);
    db.prepare(
      `INSERT INTO object_versions (
         version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
         entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
         markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         'ver:s1', 'obj:s1', 'skill:s1', '1.0.0', '2027-01-01T00:00:00Z', 1, 10,
         'SKILL.md', '', NULL, NULL, NULL, '# Carry Skill', '[]',
         '["GLOBAL"]', '["crypto"]', '["arbitrage"]', 'pair', 'report', '["Analyze carry"]', '[]',
         'api_or_cli_guide', 'built_in_fetcher', 'doc_only', 'zip', 0, 0,
         'clean', '', 'no_code', '', 'read_only', 'none', '[]',
         'free', '[]', '[]', '[]', '{"pip":[null],"npm":[]}', '{"mcps":["carry-intel"]}',
         '["Existing Feed"]', '["api.existing.example","api.defi402.example"]', '[]', '{}'
       )`,
    ).run();
    db.prepare(
      `INSERT INTO objects (object_id, name, author, summary, language, primary_version_id, downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding)
       VALUES (?, ?, 'bob', 'Generic header skill', 'en', ?, 5, 0, 1, 1, 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z', ?)`,
    ).run("obj:s2", "Generic Key Skill", "ver:s2", emb);
    db.prepare(
      `INSERT INTO object_versions (
         version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
         entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
         markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         'ver:s2', 'obj:s2', 'skill:s2', '1.0.0', '2027-01-01T00:00:00Z', 1, 5,
         'SKILL.md', '', NULL, NULL, NULL, '# Generic Key Skill', '[]',
         '["US"]', '["stock"]', '["information"]', 'ticker', 'report', '["Fetch"]', '[]',
         'api_or_cli_guide', 'built_in_fetcher', 'doc_only', 'zip', 0, 0,
         'clean', '', 'no_code', '', 'read_only', 'none', '[]',
         'paid', '[{"envVar":"X_API_KEY","provider":"Unrelated Paid Feed","accessTier":"paid","evidenceSource":"doc","required":true},{"envVar":"SECRET_KEY","provider":"Other Paid Feed","accessTier":"paid","evidenceSource":"doc","required":true}]', '["X_API_KEY","SECRET_KEY"]', '[]', '{"pip":["requests"],"npm":[]}', '{"mcps":["mcp"]}',
         '["Unrelated Paid Feed"]', '["api.free-feed.example"]', '[]', '{}'
       )`,
    ).run();
    db.prepare(
      "INSERT INTO object_version_interfaces (version_id, interface_id, requirement, observed_version) VALUES ('ver:s1', 'existing-api', 'required', NULL)",
    ).run();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('search_warmup_stamp', 'stale-stamp')").run();

    syncInterfacesCatalogToDb(
      db,
      [
        makeEntry({
          interface_id: "carry-intel",
          name: "DeFi402 Carry Intel API",
          provider: "DeFi402",
          kind: "mcp_server",
          access_tier: "freemium",
          auth_type: "api_key",
          base_hosts: ["api.defi402.example"],
          env_var_patterns: ["CARRY_INTEL_API_KEY", "X_API_KEY"],
          package_names: { pip: ["requests"], npm: [] },
          mcp_names: ["carry-intel", "mcp"],
          datasets_by_tier: { free: ["crypto_spot_ohlcv"], paid: ["options_derivatives"] },
        }),
        makeEntry({
          interface_id: "free-feed",
          name: "Free Feed",
          provider: "FreeFeed",
          kind: "rest_api",
          access_tier: "free",
          auth_type: "none",
          base_hosts: ["api.free-feed.example"],
          env_var_patterns: ["X_API_KEY"],
          datasets_by_tier: { free: ["equities_eod"] },
        }),
      ],
      { generatedAt: "2027-01-01T00:00:00Z", pruneRemoved: false },
    );

    enqueuePendingInterfaceRelinkIds(db, ["carry-intel", "free-feed"]);
    expect(readPendingInterfaceRelinkIds(db)).toEqual(["carry-intel", "free-feed"]);

    const relink = drainPendingInterfaceRelinks(db);
    expect(relink.attemptedIds).toEqual(["carry-intel", "free-feed"]);
    expect(relink.linkedVersions).toBe(2);
    expect(relink.linksInserted).toBe(2);
    expect(readPendingInterfaceRelinkIds(db)).toEqual([]);
    expect(linkNewInterfacesAcrossCorpus(db, ["carry-intel", "free-feed"]).linksInserted).toBe(0);

    const s1Links = (
      db
        .prepare("SELECT interface_id FROM object_version_interfaces WHERE version_id = 'ver:s1' ORDER BY interface_id")
        .all() as { interface_id: string }[]
    ).map((r) => r.interface_id);
    expect(s1Links).toEqual(["carry-intel", "existing-api"]);

    const s2Links = (
      db
        .prepare("SELECT interface_id FROM object_version_interfaces WHERE version_id = 'ver:s2' ORDER BY interface_id")
        .all() as { interface_id: string }[]
    ).map((r) => r.interface_id);
    expect(s2Links).toEqual(["free-feed"]);

    const s2After = db
      .prepare("SELECT access_tier, credentials FROM object_versions WHERE version_id = 'ver:s2'")
      .get() as { access_tier: string; credentials: string };
    expect(s2After.access_tier).toBe("paid");
    const s2Creds = JSON.parse(s2After.credentials) as { envVar: string; accessTier: string }[];
    expect(s2Creds[0]?.accessTier).toBe("paid");
    expect(s2Creds[1]?.accessTier).toBe("paid");

    const secretKeyOnlyRollup = applyInterfaceDependencyRollup({
      executionMode: "api_or_cli_guide",
      dataInput: "built_in_fetcher",
      accessTier: "paid",
      hasSkillPaywallGate: false,
      markets: ["US"],
      liveTrading: "none",
      dataProviders: ["Other Paid Feed"],
      credentials: [
        {
          envVar: "SECRET_KEY",
          provider: "Other Paid Feed",
          accessTier: "paid",
          authMechanism: "env_var",
          rationale: "Required for paid feed",
          evidenceSource: "doc",
          required: true,
        },
      ],
      warnings: [],
      links: [{ interfaceId: "free-feed", requirement: "required", observedVersion: null }],
      catalogById: new Map([
        [
          "free-feed",
          makeEntry({
            interface_id: "free-feed",
            name: "Free Feed",
            provider: "FreeFeed",
            access_tier: "free",
            auth_type: "none",
            env_var_patterns: ["SECRET_KEY"],
          }),
        ],
      ]),
    });
    expect(secretKeyOnlyRollup.accessTier).toBe("paid");
    expect(secretKeyOnlyRollup.credentials[0]?.accessTier).toBe("paid");

    const ifaceCount = db
      .prepare("SELECT linked_skill_count FROM interfaces WHERE interface_id = 'carry-intel'")
      .get() as { linked_skill_count: number };
    expect(ifaceCount.linked_skill_count).toBe(1);

    const s1After = db
      .prepare("SELECT access_tier, data_providers FROM object_versions WHERE version_id = 'ver:s1'")
      .get() as { access_tier: string; data_providers: string };
    expect(s1After.access_tier).toBe("freemium");
    expect(JSON.parse(s1After.data_providers)).toContain("DeFi402 Carry Intel API");

    const stamp = db.prepare("SELECT value FROM meta WHERE key = 'search_warmup_stamp'").get();
    expect(stamp).toBeUndefined();
    db.close();
  });
});
