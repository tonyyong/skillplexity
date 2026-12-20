import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  browseV3Objects,
  getV3Facets,
  hydrateV3CardsByIds,
  initV3Schema,
} from "../../src/core/db.js";
import { dotInt8, quantizeInt8, type GeminiV3Client } from "../../src/core/gemini-client.js";
import {
  buildV4EmbeddingDocument,
  computeObjectStars,
  distillSkillMd,
  EMBEDDING_BYTE_LENGTH,
  initV4Schema,
  INVESTMENT_PHILOSOPHY_TAXONOMY,
  isV4CleanDb,
  loadV4SearchDocuments,
  normalizeV4Markets,
  openV4Db,
  parseV4Credentials,
  projectSkillCardFromV4,
  resolveIndexedAt,
  upsertV4FtsRow,
  type V4ObjectRow,
  type V4SourceRow,
  type V4VersionRow,
} from "../../src/core/schema-v4.js";
import {
  formatVerifyCandidateLine,
  HybridSearchEngine,
  implementationQualityPenalty,
} from "../../src/core/search-engine.js";
import { renderMiniSkillCardMarkdown } from "../../src/core/skill-card.js";
import { createV3App } from "../../src/server/api.js";

describe("Clean-Slate v4 schema, embedding document, real-time projection, and MCP integration", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-v4-"));
  const dbPath = path.join(tmpDir, "v4-test.db");

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("builds high-SNR v4 embedding documents with structure-preserving distilled SKILL.md and supports quantitative philosophy", () => {
    expect(INVESTMENT_PHILOSOPHY_TAXONOMY.some((p) => p.id === "quantitative")).toBe(true);

    const doc = buildV4EmbeddingDocument({
      name: "EDINET Japan Filings",
      summary: "Downloads Japanese company and J-REIT financial statements from EDINET.",
      expectedInput: "EDINET code or Japanese stock ticker",
      capabilities: ["Fetch J-REIT quarterly reports", "Convert XBRL to Markdown"],
      markets: ["JP"],
      assetClasses: ["stock", "reit"],
      investmentPhilosophy: ["value", "quantitative", "Neutral"],
      dataProviders: ["EDINET"],
      envVars: ["EDINET_API_KEY"],
      executionMode: "runnable_script",
      dataInput: "built_in_fetcher",
      accessTier: "free_with_key",
      skillMd:
        "---\nname: edinet\n---\n# EDINET\n## Installation\n```bash\npip install requests\n```\n## Financial Metrics\nSupports \u6c7a\u7b97\u77ed\u4fe1 and FFO metrics.",
    });
    expect(doc).toContain("Japan (JP)");
    expect(doc).toContain("REIT / real estate investment trusts");
    expect(doc).toContain("Expected input: EDINET code or Japanese stock ticker");
    expect(doc).toContain("Investment philosophy: value, quantitative");
    expect(doc).toContain("executable runnable script");
    expect(doc).toContain("\u6c7a\u7b97\u77ed\u4fe1");
    expect(doc).not.toContain("pip install requests");
    expect(doc).not.toContain("name: edinet");

    const longMd = [
      "# Semiconductor Expert",
      "## Overview",
      "Provides deep semiconductor supply chain research. ".repeat(15),
      "## Installation",
      "Run pip install foo bar baz.",
      "## HBM & Advanced Packaging",
      "Tracks CoWoS capacity, HBM3e margins, and DRAM wafer starts across SK Hynix and TSMC.",
      "## Valuation Discipline",
      "Applies cycle-adjusted EV/EBITDA and profit pool concentration scoring.",
    ].join("\n\n");
    const compact300 = distillSkillMd(longMd, 300);
    expect(compact300.length).toBeLessThanOrEqual(300);
    expect(compact300).toContain("Topics:");
    expect(compact300).toContain("HBM & Advanced Packaging");
    expect(compact300).toContain("Valuation Discipline");
    expect(compact300).not.toContain("pip install");

    const deep1200 = distillSkillMd(longMd, 1200);
    expect(deep1200).toContain("HBM & Advanced Packaging");
    expect(deep1200).toContain("Valuation Discipline");
    expect(deep1200).toContain("CoWoS capacity");
    expect(deep1200).not.toContain("Installation");

    expect(
      computeObjectStars([
        { platform: "github", url: "https://github.com/acme/repo", stars: 1200 },
        { platform: "agentskill", url: "https://agentskill.sh/acme/repo", stars: 1180 },
        { platform: "clawhub", url: "https://clawhub.ai/acme/repo", stars: 95 },
      ]),
    ).toBe(1200);
    expect(
      computeObjectStars([
        { platform: "clawhub", url: "https://clawhub.ai/acme/repo", stars: 95 },
        { platform: "skillhub", url: "https://skillhub.cn/skills/acme/repo", stars: 140 },
      ]),
    ).toBe(140);
  });

  it("initializes v4-clean tables without object_facets, projects skill cards live, and serves MCP search and inspect", async () => {
    const db = openV4Db(dbPath, false);
    expect(isV4CleanDb(db)).toBe(true);

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toContain("objects");
    expect(tables).toContain("object_versions");
    expect(tables).toContain("object_sources");
    expect(tables).not.toContain("object_facets");

    const embed = quantizeInt8(new Float32Array(768).fill(0.05));
    expect(embed.byteLength).toBe(EMBEDDING_BYTE_LENGTH);
    expect(EMBEDDING_BYTE_LENGTH).toBe(772);
    expect(dotInt8(new Float32Array(768).fill(0.05), embed)).toBeGreaterThan(0.5);
    db.prepare(
      `INSERT INTO objects (
         object_id, name, author, summary, language, primary_version_id,
         downloads, installs, source_count, version_count, first_seen, last_updated, embedding
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "obj:jp-reit-1",
      "EDINET Japan Filings",
      "jpfin",
      "Downloads Japanese equity and J-REIT quarterly filings from EDINET as Markdown.",
      "zh",
      "ver:jp-reit-1",
      500,
      120,
      1,
      1,
      "2017-06-17T13:23:57.000Z",
      "2026-12-18T00:00:00Z",
      embed,
    );

    db.prepare(
      `INSERT INTO object_versions (
         version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
         entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
         markets, asset_classes, investment_philosophy, expected_input, sample_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?
       )`,
    ).run(
      "ver:jp-reit-1",
      "obj:jp-reit-1",
      "skill:jp-reit-1",
      "1.2.0",
      "2026-12-01T00:00:00Z",
      1,
      500,
      "SKILL.md",
      "",
      null,
      null,
      null,
      "---\nname: edinet\n---\n# EDINET\nFetch Japanese J-REIT filings.",
      "[]",
      JSON.stringify(["JP", "GLOBAL"]),
      JSON.stringify(["stock", "reit"]),
      JSON.stringify(["value"]),
      "Japanese ticker or EDINET code",
      "E00001 (annual report)",
      "Markdown financial filing",
      JSON.stringify(["Download EDINET annual and quarterly reports", "Extract J-REIT financials"]),
      JSON.stringify(["Requires a free EDINET API key"]),
      "runnable_script",
      "built_in_fetcher",
      "static_and_ai",
      "zip",
      2,
      1,
      "clean",
      "",
      "code_implementation",
      "",
      "local_write",
      "none",
      JSON.stringify([]),
      "free_with_key",
      JSON.stringify([
        {
          provider: "EDINET",
          envVar: "EDINET_API_KEY",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: true,
          rationale: "Free FSA EDINET v2 key",
          evidenceSource: "static_text+llm_verified",
        },
      ]),
      JSON.stringify([]),
      JSON.stringify(["python"]),
      JSON.stringify({ pip: ["requests"], npm: [], systemRequirements: [] }),
      JSON.stringify({ mcps: [], skills: [], cliTools: [] }),
      JSON.stringify(["EDINET"]),
      JSON.stringify(["api.edinet-fsa.go.jp"]),
      JSON.stringify(["python scripts/fetch_edinet.py --code E00001"]),
      JSON.stringify({ scannerVersion: "test", decisionModel: "gemini-decision-2" }),
    );

    db.prepare(
      `INSERT INTO object_sources (
         object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "obj:jp-reit-1",
      "ver:jp-reit-1",
      "skillssh",
      "https://github.com/jpfin/edinet-skill/blob/main/SKILL.md",
      "jpfin/edinet-skill",
      "jpfin",
      500,
      42,
      "MIT",
      "2026-12-18T00:00:00Z",
    );

    upsertV4FtsRow(db, {
      objectId: "obj:jp-reit-1",
      name: "EDINET Japan Filings",
      summary: "Downloads Japanese equity and J-REIT quarterly filings from EDINET as Markdown.",
      capabilities: ["Download EDINET annual and quarterly reports", "Extract J-REIT financials"],
      expectedInput: "Japanese ticker or EDINET code",
      envVars: ["EDINET_API_KEY"],
      skillMd: "# EDINET\nFetch Japanese J-REIT filings.",
    });

    const objRow = db.prepare("SELECT * FROM objects WHERE object_id = ?").get("obj:jp-reit-1") as unknown as V4ObjectRow;
    const verRow = db.prepare("SELECT * FROM object_versions WHERE version_id = ?").get("ver:jp-reit-1") as unknown as V4VersionRow;
    const srcRows = db.prepare("SELECT * FROM object_sources WHERE object_id = ?").all("obj:jp-reit-1") as unknown as V4SourceRow[];

    const projected = projectSkillCardFromV4(objRow, verRow, srcRows);
    expect(projected.purpose.expectedInput).toBe("Japanese ticker or EDINET code");
    expect(projected.purpose.sampleInput).toBe("E00001 (annual report)");
    expect(projected.purpose.expectedOutput).toBe("Markdown financial filing");
    expect(projected.domain.finance.markets).toEqual(["JP"]);
    expect(projected.domain.finance.assetClasses).toEqual(["stock", "reit"]);
    expect(projected.domain.finance.investmentPhilosophy).toEqual(["value"]);
    expect(projected.runtime.outboundHosts).toEqual(["api.edinet-fsa.go.jp"]);
    expect(projected.runtime.scriptRuntimes).toEqual(["python"]);
    expect(projected.runtime.mutationScope).toBe("local_write");
    expect(projected.domain.finance.liveTrading).toBe("none");
    expect(projected.completeness.securityStatus).toBe("clean");
    expect(projected.completeness.implementationQuality).toBe("code_implementation");
    expect(projected.install.readiness).toBe("direct_git");
    expect(projected.upstreamUpdatedAt).toBe("2026-12-01T00:00:00Z");
    expect(projected.indexedAt).toBe("2026-12-18T00:00:00Z");

    expect(normalizeV4Markets(["HK", "US", "JP", "GLOBAL"])).toEqual(["HK", "US", "JP"]);
    expect(normalizeV4Markets(["CN_A", "HK", "US", "JP"])).toEqual(["GLOBAL"]);
    expect(normalizeV4Markets([])).toEqual(["GLOBAL"]);
    expect(resolveIndexedAt("2017-06-17T13:23:57.000Z", ["2026-12-15T08:57:01.090Z"])).toBe(
      "2026-12-15T08:57:01.090Z",
    );

    const md = renderMiniSkillCardMarkdown(projected);
    expect(md).toContain("**Investment philosophy**: value");
    expect(md).toContain("**Expected input**: Japanese ticker or EDINET code");
    expect(md).toContain("**Sample input**: E00001 (annual report)");
    expect(md).toContain("**Expected output**: Markdown financial filing");
    expect(md).toContain("Market: JP - Assets: stock, reit");
    expect(md).toContain("outbound hosts: api.edinet-fsa.go.jp");
    expect(md).toContain("Mutation scope & live trading");
    expect(md).toContain("Implementation**: code implementation");
    expect(md).toContain("Script runtimes");
    expect(md).toContain("(per docs)");

    const docs = loadV4SearchDocuments(db);
    expect(docs).toHaveLength(1);
    expect(docs[0].dataProviders).toEqual(["EDINET"]);
    expect(docs[0].scriptsCount).toBe(2);
    const verifyLine = formatVerifyCandidateLine(0, docs[0]);
    expect(verifyLine).toContain("scripts=2");
    expect(verifyLine).toContain("impl=code_implementation");
    expect(verifyLine).toContain("phil=value");
    expect(verifyLine).toContain("in: Japanese ticker or EDINET code");
    expect(verifyLine).toContain("md:");
    expect(verifyLine).toContain("mkt=JP");
    expect(verifyLine).toContain("asset=stock,reit");
    expect(verifyLine).toContain("providers=EDINET");

    expect(() =>
      db
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("obj:bad-embed", "Valid", "auth", "Valid summary", "en", "ver:x", 0, 0, 0, 0, 1, "", "", new Uint8Array(768)),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("obj:too-long", "Valid", "auth", "x".repeat(261), "en", "ver:x", 0, 0, 0, 0, 1, "", "", embed),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      db
        .prepare(
          "INSERT INTO object_versions (version_id, object_id, skill_id, expected_input) VALUES (?, ?, ?, ?)",
        )
        .run("ver:too-long", "obj:jp-reit-1", "skill:x", "y".repeat(201)),
    ).toThrow(/CHECK constraint failed/);

    db.close();

    const { app, db: appDb } = createV3App({
      dbPath,
      geminiClient: null,
      enableLogger: false,
      installResolverOptions: {
        fetchProvider: () => Promise.resolve({ status: 404, bodyText: "" }),
      },
    });
    try {
      const searchRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query: "EDINET J-REIT" } },
          }),
        }),
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as {
        result?: {
          structuredContent?: unknown;
          content?: { type: string; text: string }[];
        };
      };
      expect(searchJson.result?.structuredContent).toBeUndefined();
      const searchPayload = JSON.parse(searchJson.result?.content?.[0]?.text ?? "{}") as {
        results: {
          objectId: string;
          language?: string;
          markets: string[];
          assetClasses: string[];
          card: {
            executionMode: string;
            installReadiness: string;
            scriptsCount?: number;
            investmentPhilosophy?: string[];
            dataProviders?: string[];
          };
        }[];
      };
      expect(searchPayload.results[0]?.objectId).toBe("obj:jp-reit-1");
      expect(searchPayload.results[0]?.language).toBeUndefined();
      expect(searchPayload.results[0]?.markets).toEqual(["JP"]);
      expect(searchPayload.results[0]?.assetClasses).toEqual(["stock", "reit"]);
      expect(searchPayload.results[0]?.card.executionMode).toBe("runnable_script");
      expect(searchPayload.results[0]?.card.scriptsCount).toBeUndefined();
      expect(searchPayload.results[0]?.card.installReadiness).toBe("direct_git");
      expect(searchPayload.results[0]?.card.investmentPhilosophy).toEqual(["value"]);
      expect(searchPayload.results[0]?.card.dataProviders).toEqual(["EDINET"]);

      const inspectRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "inspect_skills", arguments: { objectIds: ["obj:jp-reit-1"] } },
          }),
        }),
      );
      expect(inspectRes.status).toBe(200);
      const inspectJson = (await inspectRes.json()) as {
        result?: {
          content?: { type: string; text: string }[];
          structuredContent?: unknown;
        };
      };
      expect(inspectJson.result?.structuredContent).toBeUndefined();
      const inspectText = inspectJson.result?.content?.[0]?.text ?? "";
      expect(inspectText).toContain("**Investment philosophy**: value");
      expect(inspectText).toContain("**Expected input**: Japanese ticker or EDINET code");
      expect(inspectText).toContain("**Sample input**: E00001 (annual report)");
      expect(inspectText).toContain("**Expected output**: Markdown financial filing");
      expect(inspectText).toContain("**Security**: no exfiltration or prompt-injection signals detected");
      expect(inspectText).toContain("**Implementation**: code implementation");
      expect(inspectText).toContain("no trade/order execution");
      expect(inspectText).toContain("500 downloads; 42 stars");
      expect(inspectText).not.toContain("120 installs");

      const facetsRes = await app.fetch(new Request("http://localhost/browse/facets"));
      expect(facetsRes.status).toBe(200);
      const facetsJson = (await facetsRes.json()) as { total: number; markets: { value: string; count: number }[] };
      expect(facetsJson.total).toBe(1);
      expect(facetsJson.markets).toEqual([{ value: "JP", count: 1 }]);

      const objRes = await app.fetch(new Request("http://localhost/objects/obj:jp-reit-1"));
      expect(objRes.status).toBe(200);
      const objJson = (await objRes.json()) as {
        objectId: string;
        versions: { versionId: string }[];
        sources: { platform: string }[];
      };
      expect(objJson.objectId).toBe("obj:jp-reit-1");
      expect(objJson.versions[0]?.versionId).toBe("ver:jp-reit-1");
      expect(objJson.sources[0]?.platform).toBe("skillssh");

      const wikiRes = await app.fetch(new Request("http://localhost/objects/obj:jp-reit-1/wiki"));
      expect(wikiRes.status).toBe(200);
      const wikiJson = (await wikiRes.json()) as {
        description: string;
        frontmatterName: string | null;
        taxonomy: { toolCoverageMarkets: string[]; assetClasses: string[]; families: string[]; envVars: string[]; accessTier: string };
      };
      expect(wikiJson.description).toContain("EDINET");
      expect(wikiJson.frontmatterName).toBe("edinet");
      expect(wikiJson.taxonomy.toolCoverageMarkets).toEqual(["JP"]);
      expect(wikiJson.taxonomy.assetClasses).toEqual(["stock", "reit"]);
      expect(wikiJson.taxonomy.families).toEqual(["value"]);
      expect(wikiJson.taxonomy.envVars).toContain("EDINET_API_KEY");
      expect(wikiJson.taxonomy.accessTier).toBe("free_with_key");

      const resolveRes = await app.fetch(new Request("http://localhost/objects/resolve?skillId=skill:jp-reit-1"));
      expect(resolveRes.status).toBe(200);
      const resolveJson = (await resolveRes.json()) as { objectId: string };
      expect(resolveJson.objectId).toBe("obj:jp-reit-1");

      const legacySkillRes = await app.fetch(new Request("http://localhost/skills/skill:jp-reit-1"));
      expect(legacySkillRes.status).toBe(200);
      const legacySkillJson = (await legacySkillRes.json()) as {
        id: string;
        objectId: string;
        classification: { assetClass: string; language: string };
      };
      expect(legacySkillJson.id).toBe("skill:jp-reit-1");
      expect(legacySkillJson.objectId).toBe("obj:jp-reit-1");
      expect(legacySkillJson.classification.assetClass).toBe("stock");
      expect(legacySkillJson.classification.language).toBe("zh");

      const accessRes = await app.fetch(new Request("http://localhost/skills/skill:jp-reit-1/access"));
      expect(accessRes.status).toBe(200);
      const accessJson = (await accessRes.json()) as {
        skillId: string;
        access: { auth_tier: string; domains: string[]; external_api: { required: boolean; evidence: { detail: string }[] } };
      };
      expect(accessJson.skillId).toBe("skill:jp-reit-1");
      expect(accessJson.access.auth_tier).toBe("yes");
      expect(accessJson.access.external_api.required).toBe(true);
      expect(accessJson.access.external_api.evidence[0]?.detail).toContain("EDINET_API_KEY");
      expect(accessJson.access.domains).toContain("api.edinet-fsa.go.jp");

      const ftsSearchRes = await app.fetch(new Request("http://localhost/api/objects/search?q=EDINET"));
      expect(ftsSearchRes.status).toBe(200);
      const ftsSearchJson = (await ftsSearchRes.json()) as { data: { objectId: string }[] };
      expect(ftsSearchJson.data[0]?.objectId).toBe("obj:jp-reit-1");

      const browseUpdatedRes = await app.fetch(new Request("http://localhost/browse?updatedWithin=30d"));
      expect(browseUpdatedRes.status).toBe(200);
      const browseUpdatedJson = (await browseUpdatedRes.json()) as { data: { objectId: string }[] };
      expect(browseUpdatedJson.data.length).toBeGreaterThanOrEqual(1);
    } finally {
      appDb.close();
    }
  });

  it("handles malformed JSON arrays safely and excludes taken-down source URLs from v4 MCP cards", async () => {
    const malDbPath = path.join(tmpDir, "v4-edge.db");
    const db = openV4Db(malDbPath, false);
    const embed = quantizeInt8(new Float32Array(768).fill(0.05));
    db.prepare(
      `INSERT INTO objects (
         object_id, name, author, summary, language, primary_version_id,
         downloads, installs, source_count, version_count, first_seen, last_updated, embedding
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "obj:edge-1",
      "Edge Safe Skill",
      "tester",
      "Resilience test skill for malformed arrays and source takedown.",
      "en",
      "ver:edge-1",
      10,
      2,
      2,
      1,
      "2017-06-17T13:23:57.000Z",
      "2026-12-18T00:00:00Z",
      embed,
    );
    db.prepare(
      `INSERT INTO object_versions (
         version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
         entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
         markets, asset_classes, investment_philosophy, expected_input, sample_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?
       )`,
    ).run(
      "ver:edge-1",
      "obj:edge-1",
      "skill:edge-1",
      "1.0.0",
      "2026-12-01T00:00:00Z",
      1,
      10,
      "SKILL.md",
      "",
      null,
      null,
      null,
      "# Edge Safe Skill",
      "[]",
      "[null, 123, \"US\"]",
      "[null, \"stock\"]",
      "[null, \"value\"]",
      "US ticker",
      "AAPL",
      "Summary",
      "[null, \"Safe capability\"]",
      "[null]",
      "methodology_guide",
      "none",
      "doc_only",
      "db_metadata_only",
      0,
      0,
      "clean",
      "",
      "no_code",
      "",
      "read_only",
      "none",
      "[]",
      "free",
      "[null, {\"provider\": \"Valid\", \"envVar\": \"VALID_KEY\", \"authMechanism\": \"env_var\", \"accessTier\": \"free_with_key\", \"required\": false, \"rationale\": \"ok\", \"evidenceSource\": \"static_only\"}]",
      "[null, \"CFG_VAR\"]",
      "[]",
      "{\"pip\":[],\"npm\":[],\"systemRequirements\":[]}",
      "{\"mcps\":[],\"skills\":[],\"cliTools\":[]}",
      "[]",
      "[]",
      "[]",
      "{}",
    );
    db.prepare(
      `INSERT INTO object_sources (
         object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "obj:edge-1",
      "ver:edge-1",
      "skillssh",
      "https://github.com/tester/removed-repo/blob/main/SKILL.md",
      "tester/removed-repo",
      "tester",
      10,
      1,
      "MIT",
      "2026-12-18T00:00:00Z",
    );
    db.prepare(
      `INSERT INTO object_sources (
         object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "obj:edge-1",
      "ver:edge-1",
      "skillssh",
      "https://github.com/tester/active-repo/blob/main/SKILL.md",
      "tester/active-repo",
      "tester",
      10,
      1,
      "MIT",
      "2026-12-18T00:00:00Z",
    );
    db.prepare(
      `INSERT INTO excluded_fingerprints (
         fingerprint, object_id, skill_id, name, source_url, reason,
         is_investment_prob, is_substantive_prob, excluded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "fp:removed-repo",
      null,
      null,
      "Removed Repo",
      "https://github.com/tester/removed-repo/blob/main/SKILL.md",
      "takedown:test_case",
      null,
      null,
      "2026-12-18T00:00:00Z",
    );
    upsertV4FtsRow(db, {
      objectId: "obj:edge-1",
      name: "Edge Safe Skill",
      summary: "Resilience test skill for malformed arrays and source takedown.",
      capabilities: ["Safe capability"],
      expectedInput: "US ticker",
      envVars: ["VALID_KEY"],
      skillMd: "# Edge Safe Skill",
    });

    const docs = loadV4SearchDocuments(db);
    expect(docs).toHaveLength(1);
    expect(docs[0]?.markets).toEqual(["US"]);
    expect(docs[0]?.envVars).toContain("VALID_KEY");
    db.close();

    const { app, db: appDb } = createV3App({
      dbPath: malDbPath,
      geminiClient: null,
      enableLogger: false,
      installResolverOptions: {
        fetchProvider: () => Promise.resolve({ status: 404, bodyText: "" }),
      },
    });
    try {
      const inspectRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "inspect_skills", arguments: { objectIds: ["obj:edge-1"] } },
          }),
        }),
      );
      expect(inspectRes.status).toBe(200);
      const inspectJson = (await inspectRes.json()) as {
        result?: {
          structuredContent?: unknown;
          content?: { type: string; text: string }[];
        };
      };
      expect(inspectJson.result?.structuredContent).toBeUndefined();
      const text = inspectJson.result?.content?.[0]?.text ?? "";
      expect(text).toContain("active-repo");
      expect(text).not.toContain("removed-repo");

      const normalizedCreds = parseV4Credentials(
        JSON.stringify([
          {
            provider: "Tushare Pro",
            envVar: "TUSHARE_TOKEN",
            authMechanism: "env_var",
            accessTier: "freemium",
            required: false,
            rationale: "Required to authenticate and access Tushare data services.",
            evidenceSource: "static_text+llm_verified",
          },
        ]),
      );
      expect(normalizedCreds[0]?.required).toBe(true);
    } finally {
      appDb.close();
    }
  });

  it("hard-excludes suspicious and stub_or_mock skills and deprioritizes doc_code_mismatch in search", async () => {
    const secDbPath = path.join(tmpDir, "v4-security-quality.db");
    const db = openV4Db(secDbPath, false);
    const vec = quantizeInt8(new Float32Array(768).fill(0.05));

    const insertSkill = (
      id: string,
      name: string,
      securityStatus: string,
      securityNote: string,
      implQuality: string,
      driftNote: string,
    ): void => {
      db.prepare(
        `INSERT INTO objects (
           object_id, name, author, summary, language, primary_version_id,
           downloads, installs, source_count, version_count, first_seen, last_updated, embedding
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        name,
        "author",
        `US equity options analysis tool (${name}).`,
        "en",
        `ver:${id}`,
        100,
        10,
        1,
        1,
        "2026-12-18T00:00:00Z",
        "2026-12-18T00:00:00Z",
        vec,
      );
      db.prepare(
        `INSERT INTO object_versions (
           version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
           entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
           markets, asset_classes, investment_philosophy, expected_input, sample_input, expected_output, capabilities, limitations,
           execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
           security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
           access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
           data_providers, outbound_hosts, quick_start_hints, pipeline_meta
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?
         )`,
      ).run(
        `ver:${id}`,
        id,
        `skill:${id}`,
        "1.0.0",
        "2026-12-18T00:00:00Z",
        1,
        100,
        "SKILL.md",
        "",
        null,
        null,
        null,
        `# ${name}\nAnalyze US equity options.`,
        "[]",
        JSON.stringify(["US"]),
        JSON.stringify(["option"]),
        JSON.stringify(["alternatives"]),
        "US stock ticker",
        "NVDA",
        "Options report",
        JSON.stringify(["Options pricing"]),
        JSON.stringify([]),
        "runnable_script",
        "built_in_fetcher",
        "static_and_ai",
        "zip",
        1,
        1,
        securityStatus,
        securityNote,
        implQuality,
        driftNote,
        "read_only",
        "none",
        "[]",
        "free",
        "[]",
        "[]",
        JSON.stringify(["python"]),
        JSON.stringify({ pip: [], npm: [], systemRequirements: [] }),
        JSON.stringify({ mcps: [], skills: [], cliTools: [] }),
        JSON.stringify([]),
        JSON.stringify([]),
        JSON.stringify([]),
        "{}",
      );
      upsertV4FtsRow(db, {
        objectId: id,
        name,
        summary: `US equity options analysis tool (${name}).`,
        capabilities: ["Options pricing"],
        expectedInput: "US stock ticker",
        envVars: [],
        skillMd: `# ${name}\nAnalyze US equity options.`,
      });
    };

    insertSkill("obj:clean-good", "Clean Options Tool", "clean", "", "code_implementation", "");
    insertSkill("obj:mismatch", "Mismatch Options Tool", "clean", "", "doc_code_mismatch", "Hardcoded author path");
    insertSkill("obj:uninspected", "Uninspected Options Tool", "uninspected", "", "uninspected", "");
    insertSkill("obj:stub", "Stub Options Tool", "clean", "", "stub_or_mock", "");
    insertSkill("obj:suspicious", "Suspicious Options Tool", "suspicious", "Exfiltrates env vars", "code_implementation", "");

    expect(implementationQualityPenalty("doc_code_mismatch")).toBe(0.1);
    expect(implementationQualityPenalty("uninspected")).toBe(0.03);
    expect(implementationQualityPenalty("code_implementation")).toBe(0);

    const docs = loadV4SearchDocuments(db);
    const fakeClient = {
      embedText: () => Promise.resolve(new Float32Array(768).fill(0.05)),
      decide: (_input: string, questions: Record<string, unknown>) => {
        const answers: Record<string, { type: "noul"; noul: number }> = {};
        const keys = Object.keys(questions);
        for (const k of keys) {
          answers[k] = { type: "noul", noul: 0.9 };
        }
        return Promise.resolve({
          answers,
          latencyMs: 5,
          usage: { total_input_tokens: 100 },
        });
      },
    } as unknown as GeminiV3Client;

    const engine = new HybridSearchEngine(db, fakeClient, docs, { coarseCosineFloor: 0.5 });
    const res = await engine.search("US equity options", {}, { page: 1, pageSize: 10 });
    const ids = res.items.map((x) => x.objectId);
    expect(ids).not.toContain("obj:suspicious");
    expect(ids).not.toContain("obj:stub");
    expect(ids).toEqual(["obj:clean-good", "obj:uninspected", "obj:mismatch"]);
    expect(res.items.find((x) => x.objectId === "obj:mismatch")?.likelihood).toBe(0.9);
    db.close();

    const { app, db: appDb } = createV3App({
      dbPath: secDbPath,
      geminiClient: null,
      enableLogger: false,
      installResolverOptions: {
        fetchProvider: () => Promise.resolve({ status: 404, bodyText: "" }),
      },
    });
    try {
      const ftsRes = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query: "US equity options" } },
          }),
        }),
      );
      expect(ftsRes.status).toBe(200);
      const ftsJson = (await ftsRes.json()) as {
        result?: {
          structuredContent?: unknown;
          content?: { type: string; text: string }[];
        };
      };
      expect(ftsJson.result?.structuredContent).toBeUndefined();
      const ftsPayload = JSON.parse(ftsJson.result?.content?.[0]?.text ?? "{}") as {
        results: { objectId: string; card: { implementationQuality?: string; investmentPhilosophy?: string[] } }[];
      };
      const ftsIds = ftsPayload.results.map((r) => r.objectId);
      expect(ftsIds).not.toContain("obj:suspicious");
      expect(ftsIds).not.toContain("obj:stub");
      expect(ftsIds).toContain("obj:clean-good");
      const mismatchItem = ftsPayload.results.find((r) => r.objectId === "obj:mismatch");
      expect(mismatchItem?.card.implementationQuality).toBe("doc_code_mismatch");
      expect(mismatchItem?.card.investmentPhilosophy).toEqual(["alternatives"]);

      const inspectSusp = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "inspect_skills", arguments: { objectIds: ["obj:suspicious"] } },
          }),
        }),
      );
      expect(inspectSusp.status).toBe(200);
      const suspJson = (await inspectSusp.json()) as {
        result?: {
          content?: { type: string; text: string }[];
          structuredContent?: unknown;
        };
      };
      expect(suspJson.result?.structuredContent).toBeUndefined();
      expect(suspJson.result?.content?.[0]?.text).toContain("SUSPICIOUS SECURITY RISK DETECTED — Exfiltrates env vars");
    } finally {
      appDb.close();
    }
  });

  it("handles distillSkillMd edge cases linearly, migrates older v4 DBs, and enforces v3 visibility", () => {
    const adversarial = "![![![".repeat(5500);
    const t0 = Date.now();
    const advOut = distillSkillMd(adversarial, 300);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(advOut.length).toBeLessThanOrEqual(300);

    const relLinkAdversarial = `${"[a](b".repeat(15000)})`;
    const tRel = Date.now();
    const relOut = distillSkillMd(relLinkAdversarial, 300);
    expect(Date.now() - tRel).toBeLessThan(200);
    expect(relOut.length).toBeLessThanOrEqual(300);

    const cjkMd = [
      "# \u6295\u8d44\u5206\u6790",
      "## \u5b89\u88c5\u6b65\u9aa4",
      "pip install requests",
      "## \u4f30\u503c\u6846\u67b6",
      "\u4f7f\u7528\u73b0\u91d1\u6d41\u6298\u73b0\u6a21\u578b\u5206\u6790\u9f99\u5934\u516c\u53f8\u3002",
    ].join("\n\n");
    const cjkDistilled = distillSkillMd(cjkMd, 500);
    expect(cjkDistilled).not.toContain("pip install");
    expect(cjkDistilled).toContain("\u4f30\u503c\u6846\u67b6");

    expect(distillSkillMd("# Long Title\n## Section A\nDetails here.", 3).length).toBeLessThanOrEqual(3);
    expect(distillSkillMd("## Overview\n## Usage\n", 100).length).toBeGreaterThan(0);

    const manySections = Array.from({ length: 120 }, (_, i) => `## Topic ${i}\nBody content for section ${i}.`).join("\n\n");
    const manyOut = distillSkillMd(manySections, 1000);
    expect(manyOut.length).toBeGreaterThan(200);
    expect(manyOut.length).toBeLessThanOrEqual(1000);
    expect(manyOut).toContain("Body content for section 0");

    const giantHeadingOnly = `# ${"Macro".repeat(150)}`;
    const giantOut = distillSkillMd(giantHeadingOnly, 700);
    expect(giantOut.length).toBeGreaterThan(0);
    expect(giantOut.length).toBeLessThanOrEqual(700);

    const legacyV4Path = path.join(tmpDir, "legacy-v4.db");
    const ldb = new DatabaseSync(legacyV4Path);
    ldb.exec(`
      CREATE TABLE objects (
        object_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT 'en',
        primary_version_id TEXT NOT NULL,
        downloads INTEGER NOT NULL DEFAULT 0,
        installs INTEGER NOT NULL DEFAULT 0,
        source_count INTEGER NOT NULL DEFAULT 0,
        version_count INTEGER NOT NULL DEFAULT 1,
        first_seen TEXT NOT NULL DEFAULT '',
        last_updated TEXT NOT NULL DEFAULT '',
        embedding BLOB NOT NULL CHECK (length(embedding) = 768)
      );
      CREATE TABLE object_versions (
        version_id TEXT PRIMARY KEY,
        object_id TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        version_label TEXT NOT NULL DEFAULT '',
        published_at TEXT NOT NULL DEFAULT '',
        is_primary INTEGER NOT NULL DEFAULT 0,
        downloads INTEGER NOT NULL DEFAULT 0,
        entry_path TEXT,
        root_dir TEXT NOT NULL DEFAULT '',
        zip_key TEXT,
        package_sha256 TEXT,
        clean_package_sha256 TEXT,
        skill_md TEXT NOT NULL DEFAULT '',
        file_tree TEXT NOT NULL DEFAULT '[]',
        markets TEXT NOT NULL DEFAULT '["US"]',
        asset_classes TEXT NOT NULL DEFAULT '["stock"]',
        invest_families TEXT NOT NULL DEFAULT '["value"]',
        capabilities TEXT NOT NULL DEFAULT '[]',
        limitations TEXT NOT NULL DEFAULT '[]',
        execution_mode TEXT NOT NULL DEFAULT 'methodology_guide',
        data_input TEXT NOT NULL DEFAULT 'none',
        analysis_scope TEXT NOT NULL DEFAULT 'doc_only',
        package_source TEXT NOT NULL DEFAULT 'db_metadata_only',
        scripts_count INTEGER NOT NULL DEFAULT 0,
        has_manifest INTEGER NOT NULL DEFAULT 0,
        implementation_quality TEXT NOT NULL DEFAULT 'no_code',
        doc_code_drift_note TEXT NOT NULL DEFAULT '',
        mutation_scope TEXT NOT NULL DEFAULT 'read_only',
        trading_risk TEXT NOT NULL DEFAULT 'none',
        warnings TEXT NOT NULL DEFAULT '[]',
        access_tier TEXT NOT NULL DEFAULT 'free',
        credentials TEXT NOT NULL DEFAULT '[]',
        config_env_vars TEXT NOT NULL DEFAULT '[]',
        script_runtimes TEXT NOT NULL DEFAULT '[]',
        package_dependencies TEXT NOT NULL DEFAULT '{"pip":[],"npm":[],"systemRequirements":[]}',
        external_dependencies TEXT NOT NULL DEFAULT '{"mcps":[],"skills":[],"cliTools":[]}',
        data_providers TEXT NOT NULL DEFAULT '[]',
        outbound_hosts TEXT NOT NULL DEFAULT '[]',
        quick_start_hints TEXT NOT NULL DEFAULT '[]',
        pipeline_meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE object_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        object_id TEXT NOT NULL,
        version_id TEXT,
        platform TEXT NOT NULL,
        url TEXT NOT NULL,
        raw_id TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        downloads INTEGER NOT NULL DEFAULT 0,
        stars INTEGER,
        license TEXT,
        fetched_at TEXT NOT NULL DEFAULT ''
      );
      CREATE VIRTUAL TABLE objects_fts USING fts5(
        object_id UNINDEXED,
        name,
        summary,
        capabilities,
        env_vars,
        skill_md
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', 'v4-clean');
    `);
    const qvec = quantizeInt8(new Float32Array(768).fill(0.05));
    const old768 = new Uint8Array(768);
    ldb
      .prepare(
        "INSERT INTO objects (object_id, name, primary_version_id, embedding) VALUES ('obj:oldv4', 'Old V4 Skill', 'ver:oldv4', ?)",
      )
      .run(old768);
    ldb
      .prepare(
        "INSERT INTO object_versions (version_id, object_id, skill_id, is_primary, scripts_count, analysis_scope, implementation_quality, invest_families, trading_risk) VALUES ('ver:oldv4', 'obj:oldv4', 'skill:oldv4', 1, 2, 'static_scripts_only', 'uninspected', '[\"value\"]', 'paper_or_backtest')",
      )
      .run();
    ldb.close();

    const roLegacy = new DatabaseSync(legacyV4Path, { readOnly: true });
    const roDocs = loadV4SearchDocuments(roLegacy);
    expect(roDocs).toHaveLength(1);
    expect(roDocs[0]?.families).toEqual(["value"]);
    expect(roDocs[0]?.liveTrading).toBe("paper_or_backtest");
    expect(browseV3Objects(roLegacy, {}).total).toBe(1);
    roLegacy.close();

    const rwLegacy = new DatabaseSync(legacyV4Path);
    initV4Schema(rwLegacy);
    const migratedRow = rwLegacy
      .prepare("SELECT investment_philosophy, live_trading, security_status FROM object_versions WHERE version_id = 'ver:oldv4'")
      .get() as { investment_philosophy: string; live_trading: string; security_status: string };
    expect(migratedRow.investment_philosophy).toBe('["value"]');
    expect(migratedRow.live_trading).toBe("paper_or_backtest");
    expect(migratedRow.security_status).toBe("uninspected");
    rwLegacy
      .prepare(
        "INSERT INTO objects (object_id, name, primary_version_id, embedding) VALUES ('obj:new772', 'New 772 Skill', 'ver:new772', ?)",
      )
      .run(qvec);
    upsertV4FtsRow(rwLegacy, {
      objectId: "obj:new772",
      name: "New 772 Skill",
      summary: "Migrated FTS works",
      capabilities: ["Cap"],
      expectedInput: "Ticker",
      envVars: [],
      skillMd: "# Skill",
    });
    rwLegacy.close();

    const v3DbPath = path.join(tmpDir, "v3-visibility.db");
    const v3db = new DatabaseSync(v3DbPath);
    initV3Schema(v3db);
    const insertV3 = (id: string, cardJson: string): void => {
      v3db
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, primary_version_id, group_kind, content_type, auth_tier,
             cost_status, access_pricing, language, quality_score, downloads, installs, source_count,
             version_count, first_seen, last_updated, embedding
           ) VALUES (?, ?, 'a', 'US stock skill', ?, 'single', 'tool', 'no', 'free', 'free', 'en', 80, 10, 1, 1, 1, '2026-01-01', '2026-01-01', ?)`,
        )
        .run(id, id, `ver:${id}`, qvec);
      v3db
        .prepare(
          `INSERT INTO object_versions (
             version_id, object_id, skill_id, version_label, published_at, is_primary, downloads, skill_md, skill_card_json
           ) VALUES (?, ?, ?, '1.0.0', '2026-01-01', 1, 10, '# Skill', ?)`,
        )
        .run(`ver:${id}`, id, `skill:${id}`, cardJson);
      v3db
        .prepare("INSERT INTO object_facets (object_id, facet_type, value) VALUES (?, 'market', 'US')")
        .run(id);
    };
    insertV3("obj:v3-ok", JSON.stringify({ completeness: { securityStatus: "clean", implementationQuality: "code_implementation" } }));
    insertV3("obj:v3-susp", JSON.stringify({ completeness: { securityStatus: "suspicious", implementationQuality: "code_implementation" } }));
    insertV3("obj:v3-stub", JSON.stringify({ completeness: { securityStatus: "clean", implementationQuality: "stub_or_mock" } }));

    expect(browseV3Objects(v3db, {}).items.map((x) => x.objectId)).toEqual(["obj:v3-ok"]);
    expect(getV3Facets(v3db).total).toBe(1);
    expect(hydrateV3CardsByIds(v3db, ["obj:v3-ok", "obj:v3-susp", "obj:v3-stub"]).map((x) => x.objectId)).toEqual([
      "obj:v3-ok",
    ]);
    v3db.close();
  });
});
