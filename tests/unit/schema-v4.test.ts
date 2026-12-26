import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  browseV3Objects,
  getV3Facets,
  hydrateV3CardsByIds,
  openV3Db,
  searchV3FtsPage,
} from "../../src/core/db.js";
import { dotInt8, quantizeInt8, type GeminiV3Client } from "../../src/core/gemini-client.js";
import {
  buildV4EmbeddingDocument,
  buildV4SearchSelectSql,
  computeObjectStars,
  distillSkillMd,
  EMBEDDING_BYTE_LENGTH,
  initV4Schema,
  INVESTMENT_PHILOSOPHY_TAXONOMY,
  isV4CleanDb,
  loadV4SearchDocuments,
  loadV4SearchDocumentsChunked,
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
  computeDemotedReasons,
  detectQueryLanguage,
  formatVerifyCandidateLine,
  githubStarsBoost,
  HybridSearchEngine,
  implementationQualityPenalty,
  MAX_STARS_BOOST,
  QUERY_LANGUAGE_BOOST,
  queryLanguageBoost,
} from "../../src/core/search-engine.js";
import {
  canonicalGithubTargetKey,
  deriveInstallSummaryFromSources,
  extractStaticFacts,
  hasForeignAuthorDunderSegment,
  isLowTrustMirrorUrl,
  renderMiniSkillCardMarkdown,
  sanitizeQuickStartHint,
  SKILL_CARD_SCANNER_VERSION,
} from "../../src/core/skill-card.js";
import {
  buildSinglePassUserPayload,
  normalizeSinglePassResult,
  packFullPackageForLlm,
} from "../../src/core/single-pass-extractor.js";
import {
  canonicalSourceKey,
  computeCleanPackageSha256,
  matchDeterministicObject,
  normalizeUrlKey,
} from "../../src/core/version-resolver.js";
import { flushPackageVerifyCache, hasPersistedPackage, persistZip } from "../../src/crawlers/package-store.js";
import { hashEntries } from "../../src/crawlers/package.js";
import { auditV3Db } from "../../src/pipeline/audit-db.js";
import { exportPublicIndexDb } from "../../src/pipeline/export-public-db.js";
import { DEMO_BENCHMARK_QUERIES, evaluateBenchmarkQueries } from "../../src/pipeline/bench-search.js";
import { DEMO_DB_PATH } from "../../src/core/db.js";
import { mergeExactDuplicateV4Objects, reconcileV4StaticFacts, repairV3Sources } from "../../src/pipeline/repair-sources.js";
import { buildSourceInstallOptions } from "../../packages/cli/lib/cli.js";
import { zipSync, strToU8 } from "fflate";
import { executeTakedown } from "../../src/pipeline/takedown.js";
import {
  isVersionSetExcluded,
  loadLiveExclusions,
  syncIncrementalObjects,
  verifyVersionZipForPersistence,
} from "../../src/pipeline/daily-refresh.js";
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
         markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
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
    expect(normalizeV4Markets([])).toEqual([]);
    expect(normalizeV4Markets(["GLOBAL"])).toEqual(["GLOBAL"]);
    expect(resolveIndexedAt("2017-06-17T13:23:57.000Z", ["2026-12-15T08:57:01.090Z"])).toBe(
      "2026-12-15T08:57:01.090Z",
    );

    const md = renderMiniSkillCardMarkdown(projected);
    expect(md).toContain("**Investment philosophy**: value");
    expect(md).toContain("**Expected input**: Japanese ticker or EDINET code");
    expect(md).not.toContain("Sample input");
    expect(md).toContain("**Expected output**: Markdown financial filing");
    expect(md).toContain("Market: JP - Assets: stock, reit");
    expect(md).toContain("- **Data sources**: EDINET");
    expect(md).not.toContain("outbound hosts: api.edinet-fsa.go.jp");
    expect(md).toContain("- **Security & review**: Clean \u00b7 code matches docs \u00b7 full package (static + AI, not executed)");
    expect(md).toContain("- **Side effects**: Writes local files \u00b7 no live trading");
    expect(md).not.toContain("**Implementation**:");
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
      expect(searchPayload.results[0]?.card.installReadiness).toBeUndefined();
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
      expect(inspectText).not.toContain("Sample input");
      expect(inspectText).toContain("**Expected output**: Markdown financial filing");
      expect(inspectText).toContain("**Security & review**: Clean \u00b7 code matches docs \u00b7 full package (static + AI, not executed)");
      expect(inspectText).toContain("**Side effects**: Writes local files \u00b7 no live trading");
      expect(inspectText).not.toContain("**Implementation**:");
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
        taxonomy: { toolCoverageMarkets: string[]; assetClasses: string[]; investmentPhilosophy: string[]; envVars: string[]; accessTier: string };
      };
      expect(wikiJson.description).toContain("EDINET");
      expect(wikiJson.frontmatterName).toBe("edinet");
      expect(wikiJson.taxonomy.toolCoverageMarkets).toEqual(["JP"]);
      expect(wikiJson.taxonomy.assetClasses).toEqual(["stock", "reit"]);
      expect(wikiJson.taxonomy.investmentPhilosophy).toEqual(["value"]);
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
        access: { domains: string[]; external_api: { required: boolean; evidence: { detail: string }[] } };
      };
      expect(accessJson.skillId).toBe("skill:jp-reit-1");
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
         markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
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
         markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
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
      expect(suspJson.result?.content?.[0]?.text).toContain("- **Security**: Suspicious \u2014 Exfiltrates env vars");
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

    const filler200k = `## Intro\n${"Alpha sentence covering market data. ".repeat(4800)}\n\n## Late Quantitative Signal\nComputes earnings momentum factors.`;
    expect(filler200k.length).toBeGreaterThan(170_000);
    expect(filler200k.length).toBeLessThan(250_000);
    const deep200k = distillSkillMd(filler200k, 5000);
    expect(deep200k).toContain("Late Quantitative Signal");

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
    expect(isV4CleanDb(roLegacy)).toBe(false);
    roLegacy.close();

    const rwLegacy = new DatabaseSync(legacyV4Path);
    initV4Schema(rwLegacy);
    expect(isV4CleanDb(rwLegacy)).toBe(true);
    const migratedRow = rwLegacy
      .prepare("SELECT investment_philosophy, live_trading, security_status FROM object_versions WHERE version_id = 'ver:oldv4'")
      .get() as { investment_philosophy: string; live_trading: string; security_status: string };
    expect(migratedRow.investment_philosophy).toBe('["value"]');
    expect(migratedRow.live_trading).toBe("paper_or_backtest");
    expect(migratedRow.security_status).toBe("uninspected");
    const migratedDocs = loadV4SearchDocuments(rwLegacy);
    expect(migratedDocs).toHaveLength(1);
    expect(migratedDocs[0]?.investmentPhilosophy).toEqual(["value"]);
    expect(migratedDocs[0]?.liveTrading).toBe("paper_or_backtest");
    expect(browseV3Objects(rwLegacy, {}).total).toBe(1);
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

    const v4VisDbPath = path.join(tmpDir, "v4-visibility.db");
    const v4VisDb = openV4Db(v4VisDbPath, false);
    const insertV4Vis = (id: string, securityStatus: string, implQuality: string): void => {
      v4VisDb
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES (?, ?, 'a', 'US stock skill', 'en', ?, 10, 1, 0, 1, 1, '2026-01-01', '2026-01-01', ?)`,
        )
        .run(id, id, `ver:${id}`, qvec);
      v4VisDb
        .prepare(
          `INSERT INTO object_versions (
             version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
             entry_path, root_dir, skill_md, file_tree, markets, asset_classes, investment_philosophy,
             execution_mode, data_input, access_tier, security_status, implementation_quality
           ) VALUES (?, ?, ?, '1.0.0', '2026-01-01', 1, 10,
             'SKILL.md', '', '# Skill', '[]', '["US"]', '["stock"]', '["value"]',
             'methodology_guide', 'none', 'free', ?, ?)`,
        )
        .run(`ver:${id}`, id, `skill:${id}`, securityStatus, implQuality);
    };
    insertV4Vis("obj:v4-ok", "clean", "code_implementation");
    insertV4Vis("obj:v4-susp", "suspicious", "code_implementation");
    insertV4Vis("obj:v4-stub", "clean", "stub_or_mock");

    expect(browseV3Objects(v4VisDb, {}).items.map((x) => x.objectId)).toEqual(["obj:v4-ok"]);
    expect(getV3Facets(v4VisDb).total).toBe(1);
    expect(hydrateV3CardsByIds(v4VisDb, ["obj:v4-ok", "obj:v4-susp", "obj:v4-stub"]).map((x) => x.objectId)).toEqual([
      "obj:v4-ok",
    ]);
    v4VisDb.close();
  });

  it("keeps required credentials with fallback prose required and respects executionMode filter in search cache", async () => {
    const creds = parseV4Credentials(
      JSON.stringify([
        {
          provider: "Alpha",
          envVar: "ALPHA_API_KEY",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: true,
          rationale: "Primary key; uses secondary endpoint as fallback",
          evidenceSource: "static_text+llm_verified",
        },
        {
          provider: "Beta",
          envVar: "BETA_API_KEY",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: true,
          rationale: "Optional enhancement for extra metrics",
          evidenceSource: "static_text+llm_verified",
        },
      ]),
    );
    expect(creds.find((c) => c.envVar === "ALPHA_API_KEY")?.required).toBe(true);
    expect(creds.find((c) => c.envVar === "BETA_API_KEY")?.required).toBe(false);

    const dbPath = path.join(tmpDir, "exec-mode-filter.db");
    const db = openV4Db(dbPath, false);
    const vec = quantizeInt8(new Float32Array(768).fill(0.05));
    const addRow = (id: string, name: string, mode: string): void => {
      db.prepare(
        `INSERT INTO objects (
           object_id, name, author, summary, language, primary_version_id,
           downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
         ) VALUES (?, ?, 'a', 'ETF helper', 'en', ?, 10, 0, 0, 1, 1, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z', ?)`,
      ).run(id, name, `ver:${id}`, vec);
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
           ?, ?, ?, '1.0.0', '2026-12-18T00:00:00Z', 1, 10,
           'SKILL.md', '', NULL, NULL, NULL, '# ETF', '[]',
           '["US"]', '["fund_etf"]', '["indexing"]', '', '', '[]', '[]',
           ?, 'none', 'doc_only', 'db_metadata_only', 0, 0,
           'clean', '', 'no_code', '', 'read_only', 'none', '[]',
           'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
           '[]', '[]', '[]', '{}'
         )`,
      ).run(`ver:${id}`, id, `skill:${id}`, mode);
    };
    addRow("obj:mode-script", "Script Skill", "runnable_script");
    addRow("obj:mode-guide", "Guide Skill", "methodology_guide");

    const mockClient = {
      decisionModel: "gemini-decision-2",
      embedText: async () => new Float32Array(768).fill(0.05),
      decide: async (_p: string, qs: Record<string, unknown>) => ({
        answers: Object.fromEntries(Object.keys(qs).map((k) => [k, { type: "noul", noul: 0.92 }])),
        usage: { total_input_tokens: 100 },
        latencyMs: 5,
      }),
    } as unknown as GeminiV3Client;
    const engine = new HybridSearchEngine(db, mockClient, loadV4SearchDocuments(db));
    const r1 = await engine.search("ETF", { executionMode: "runnable_script" });
    const r2 = await engine.search("ETF", { executionMode: "methodology_guide" });
    expect(r1.items.map((x) => x.objectId)).toEqual(["obj:mode-script"]);
    expect(r2.items.map((x) => x.objectId)).toEqual(["obj:mode-guide"]);
    db.close();
  });

  it("applies symmetric query-language boost, strictly monotonic GitHub stars boost, and transparent demotedReason without altering raw likelihood", async () => {
    expect(QUERY_LANGUAGE_BOOST).toBe(0.02);
    expect(MAX_STARS_BOOST).toBe(0.02);
    expect(detectQueryLanguage("ETF retirement portfolio analysis")).toBe("en");
    expect(detectQueryLanguage("A\u80a1 \u8d22\u62a5 \u57fa\u672c\u9762\u5206\u6790")).toBe("zh");
    expect(detectQueryLanguage("\u65e5\u672c\u682a\u306e\u8ca1\u52d9\u5206\u6790")).toBe("ja");
    expect(detectQueryLanguage("\ud55c\uad6d \uc8fc\uc2dd \uc7ac\ubb34 \ubd84\uc11d")).toBe("ko");
    expect(queryLanguageBoost("en", "en")).toBe(0.02);
    expect(queryLanguageBoost("en", "zh")).toBe(0);
    expect(queryLanguageBoost("zh", "zh")).toBe(0.02);
    expect(queryLanguageBoost(null, "en")).toBe(0);

    const s0 = githubStarsBoost(0);
    const s10 = githubStarsBoost(10);
    const s100 = githubStarsBoost(100);
    const s1k = githubStarsBoost(1000);
    const s10k = githubStarsBoost(10000);
    const s100k = githubStarsBoost(100000);
    expect(s0).toBe(0);
    expect(s0).toBeLessThan(s10);
    expect(s10).toBeLessThan(s100);
    expect(s100).toBeLessThan(s1k);
    expect(s1k).toBeLessThan(githubStarsBoost(1001));
    expect(s1k).toBeLessThan(s10k);
    expect(s10k).toBeLessThan(s100k);
    expect(s100k).toBeLessThan(MAX_STARS_BOOST);

    expect(computeDemotedReasons({ implementationQuality: "doc_code_mismatch", installReadiness: "unavailable" })).toEqual([
      "doc_code_mismatch",
      "unavailable",
    ]);

    const rankDbPath = path.join(tmpDir, "rank-boost.db");
    const db = openV4Db(rankDbPath, false);
    const vec = quantizeInt8(new Float32Array(768).fill(0.05));
    const addSkill = (id: string, name: string, lang: string, stars: number, impl: string, markets = '["GLOBAL"]'): void => {
      db.prepare(
        `INSERT INTO objects (
           object_id, name, author, summary, language, primary_version_id,
           downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
         ) VALUES (?, ?, 'a', 'Portfolio ETF tool', ?, ?, 10, 0, ?, 1, 1, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z', ?)`,
      ).run(id, name, lang, `ver:${id}`, stars, vec);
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
           ?, ?, ?, '1.0.0', '2026-12-18T00:00:00Z', 1, 10,
           'SKILL.md', '', NULL, NULL, NULL, '# ETF', '[]',
           ?, '["fund_etf"]', '["indexing"]', '', '', '[]', '[]',
           'methodology_guide', 'none', 'doc_only', 'db_metadata_only', 0, 0,
           'clean', '', ?, '', 'read_only', 'none', '[]',
           'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
           '["AkShare / EastMoney","EastMoney"]', '[]', '[]', '{}'
         )`,
      ).run(`ver:${id}`, id, `skill:${id}`, markets, impl);
    };
    addSkill("obj:en-100", "EN 100", "en", 100, "no_code");
    addSkill("obj:en-1000", "EN 1000", "en", 1000, "no_code");
    addSkill("obj:zh-1000", "ZH 1000", "zh", 1000, "no_code", '["CN_A"]');
    addSkill("obj:en-mega-mismatch", "EN Mega Mismatch", "en", 50000, "doc_code_mismatch");
    addSkill("obj:unlisted-market", "Unlisted Market", "en", 0, "no_code", "[]");

    const docs = loadV4SearchDocuments(db);
    expect(docs.find((d) => d.objectId === "obj:en-1000")?.stars).toBe(1000);
    expect(docs.find((d) => d.objectId === "obj:en-1000")?.dataProviders).toEqual(["AkShare", "EastMoney"]);

    let capturedPrompt = "";
    const mockClient = {
      decisionModel: "gemini-decision-2",
      embedText: async () => new Float32Array(768).fill(0.05),
      decide: async (prompt: string, qs: Record<string, unknown>) => {
        capturedPrompt = prompt;
        const ans = Object.fromEntries(Object.keys(qs).map((k) => [k, { type: "noul", noul: 0.9 }]));
        return { answers: ans, usage: { total_input_tokens: 100 }, latencyMs: 5 };
      },
    } as unknown as GeminiV3Client;

    const engine = new HybridSearchEngine(db, mockClient, docs, { coarseCosineFloor: 0.5 });
    const res = await engine.search("ETF screening portfolio");
    expect(capturedPrompt).not.toContain("single non-English domestic market");
    expect(res.items.map((x) => x.objectId)).toEqual([
      "obj:en-1000",
      "obj:en-100",
      "obj:unlisted-market",
      "obj:zh-1000",
      "obj:en-mega-mismatch",
    ]);
    const mismatchHit = res.items.find((x) => x.objectId === "obj:en-mega-mismatch");
    expect(mismatchHit?.likelihood).toBe(0.9);
    expect(mismatchHit?.demotedReason).toEqual(["doc_code_mismatch", "unavailable"]);
    expect((mismatchHit?.rankScore ?? 1)).toBeLessThan(res.items[0]?.rankScore ?? 0);

    const unlistedObj = db
      .prepare("SELECT object_id, name, summary, language, first_seen FROM objects WHERE object_id = 'obj:unlisted-market'")
      .get() as unknown as V4ObjectRow;
    const unlistedVer = db
      .prepare("SELECT * FROM object_versions WHERE object_id = 'obj:unlisted-market'")
      .get() as unknown as V4VersionRow;
    const unlistedCard = projectSkillCardFromV4(unlistedObj, unlistedVer, []);
    expect(unlistedCard.domain.finance.markets).toEqual([]);
    expect(unlistedCard.domain.finance.dataProviders).toEqual(["AkShare", "EastMoney"]);
    const md = renderMiniSkillCardMarkdown(unlistedCard);
    expect(md).toContain("Regional / unspecified");
    expect(md).toContain("Snapshot / reference sources (offline)");

    const badNoulClient = {
      decisionModel: "gemini-decision-2",
      embedText: async () => new Float32Array(768).fill(0.05),
      decide: async (_p: string, qs: Record<string, unknown>) => {
        const keys = Object.keys(qs);
        const answers: Record<string, unknown> = {};
        keys.forEach((k, idx) => {
          answers[k] = {
            type: "noul",
            noul: idx === 0 ? Infinity : idx === 1 ? 1.5 : idx === 2 ? "0.95" : 0.8,
          };
        });
        return { answers, usage: { total_input_tokens: 50 }, latencyMs: 2 };
      },
    } as unknown as GeminiV3Client;
    const badEngine = new HybridSearchEngine(db, badNoulClient, docs, { coarseCosineFloor: 0.5 });
    const badRes = await badEngine.search("ETF screening portfolio");
    expect(badRes.items.every((it) => Number.isFinite(it.likelihood) && it.likelihood >= 0 && it.likelihood <= 1)).toBe(true);
    expect(badRes.items.length).toBeLessThan(docs.length);

    const parsedCreds = parseV4Credentials(
      JSON.stringify([
        {
          provider: "CoreSvc",
          envVar: "CORESVC_API_KEY",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: true,
          rationale: "Key required for primary calls; optional sandbox supported.",
          evidenceSource: "static_text+llm_verified",
        },
      ]),
    );
    expect(parsedCreds[0]?.required).toBe(true);

    const legacyV4Path = path.join(tmpDir, "legacy-sample-input.db");
    const legacyDb = openV4Db(legacyV4Path, false);
    legacyDb.exec("ALTER TABLE object_versions ADD COLUMN sample_input TEXT NOT NULL DEFAULT '';");
    legacyDb.close();
    const migratedDb = openV4Db(legacyV4Path, false);
    const verColsAfter = (migratedDb.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name);
    expect(verColsAfter).not.toContain("sample_input");
    migratedDb.close();

    db.close();
  });

  it("supports v4-clean repairV3Sources, executeTakedown, and exportPublicIndexDb protected-path guards", () => {
    const legacyGuardPath = path.join(tmpDir, "legacy-guard.db");
    const legacyGuardDb = new DatabaseSync(legacyGuardPath);
    legacyGuardDb.exec(`
      CREATE TABLE object_facets (object_id TEXT, facet_type TEXT, value TEXT);
      CREATE TABLE objects (object_id TEXT PRIMARY KEY);
    `);
    legacyGuardDb.close();

    const targetPath = path.join(tmpDir, "v4-takedown-target.db");
    const sdb = openV4Db(targetPath, false);
    const emb = new Uint8Array(772);
    sdb.prepare(
      `INSERT INTO objects (
        object_id, name, author, summary, language, primary_version_id,
        downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
      ) VALUES ('obj:one', 'Skill obj:one', 'alice', 'Test summary', 'en', 'ver:one', 100, 0, 250, 1, 1, '2026-12-01', '2026-12-01', ?)`,
    ).run(emb);
    sdb.prepare(
      `INSERT INTO object_versions (
        version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
        entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
        markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
        execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
        security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
        access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
        data_providers, outbound_hosts, quick_start_hints, pipeline_meta
      ) VALUES (
        'ver:one', 'obj:one', 'skill:obj:one', '1.0.0', '2026-12-01', 1, 100,
        'SKILL.md', '', NULL, NULL, 'fp:obj:one', '# Skill\\nReal content', '[]',
        '["US"]', '["stock"]', '["value"]', 'Ticker', 'Report', '["Analyze"]', '[]',
        'methodology_guide', 'none', 'doc_only', 'db_metadata_only', 0, 0,
        'clean', '', 'no_code', '', 'read_only', 'none', '[]',
        'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
        '[]', '[]', '[]', '{}'
      )`,
    ).run();
    sdb.prepare(
      `INSERT INTO object_sources (
        object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
      ) VALUES ('obj:one', 'ver:one', 'github', 'https://github.com/alice/obj-one', '', 'alice', 100, 250, 'MIT', '2026-12-01T00:00:00Z')`,
    ).run();
    sdb.prepare("INSERT INTO skill_aliases (skill_id, object_id, version_id) VALUES (?, ?, ?)").run(
      "legacy:one-alias",
      "obj:one",
      "ver:one",
    );
    sdb.close();

    expect(() => openV4Db(legacyGuardPath, false)).toThrow(/Refusing to open legacy v3/);
    expect(() => openV3Db(legacyGuardPath, false)).toThrow(/Refusing to open legacy v3/);
    expect(fs.existsSync(legacyGuardPath)).toBe(true);
    const stillLegacy = new DatabaseSync(legacyGuardPath, { readOnly: true });
    expect(
      stillLegacy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'object_facets'").get(),
    ).toBeDefined();
    stillLegacy.close();
    expect(() => exportPublicIndexDb(targetPath, path.join(tmpDir, "skills-v3.db"), false)).toThrow(/protected/);
    expect(() => exportPublicIndexDb(targetPath, path.join(tmpDir, "skills-demo.db"), false)).toThrow(/protected/);

    const optOutPath = path.join(tmpDir, "v4-opt-out.json");
    const td = executeTakedown({
      idOrUrl: "legacy:one-alias",
      reason: "author-request",
      dbPath: targetPath,
      optOutPath,
      packagesDir: tmpDir,
      deleteGcs: false,
    });
    expect(td.removedObjectIds).toEqual(["obj:one"]);
    expect(td.recordedFingerprints).toContain("fp:obj:one");

    const checkV4 = openV4Db(targetPath, false);
    const hasLegacyMap = checkV4
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'legacy_id_map'")
      .get();
    expect(hasLegacyMap).toBeUndefined();
    const repSummary = repairV3Sources(checkV4);
    expect(repSummary.objectsUpdated).toBe(0);
    checkV4.close();
  });

  it("enforces Codex P1/P2 hardening invariants (packer omission, quick-start grounding, GitHub keys, content-addressed zips, alias resolution)", async () => {
    const bigMiddle = `def helper():\n    return 1\n`.repeat(30_000);
    const bigScript = `import os\n${bigMiddle}\nprint("done")\n`;
    const bigDoc = `# Reference\n${"Useful documentation sentence. ".repeat(35_000)}`;
    const skillMdText = "# Huge Skill\nRun scripts/big.py.";
    const zipEntries = [
      { rel: "SKILL.md", size: Buffer.byteLength(skillMdText, "utf8"), text: skillMdText },
      { rel: "scripts/big.py", size: Buffer.byteLength(bigScript, "utf8"), text: bigScript },
      { rel: "docs/guide.md", size: Buffer.byteLength(bigDoc, "utf8"), text: bigDoc },
      { rel: "<static_audit>.txt", size: 4, text: "safe" },
    ];
    const { staticFacts, promptContext } = extractStaticFacts({
      name: "Huge Skill",
      language: "en",
      skillMd: skillMdText,
      entryPath: "SKILL.md",
      zipEntries,
    });
    const packed = packFullPackageForLlm({
      skillMd: skillMdText,
      entryPath: "SKILL.md",
      zipEntries,
      securitySnippets: promptContext.securitySnippets ?? [],
      securityEvidenceFiles: promptContext.securityEvidenceFiles ?? [],
    });
    expect(packed.mode).toBe("over_1mb_sampled");
    expect(packed.omittedScriptsCount ?? 0).toBeGreaterThan(0);
    expect(packed.omittedDocsCount ?? 0).toBeGreaterThan(0);
    expect(staticFacts.scannerVersion).toBe(SKILL_CARD_SCANNER_VERSION);
    const payload = buildSinglePassUserPayload({
      name: "Huge Skill",
      staticFacts,
      promptContext,
      packed,
    });
    const treeLine = payload.split("\n").find((l) => l.startsWith("Archive File Tree")) ?? "";
    expect(treeLine.length).toBeGreaterThan(0);
    const treeJsonPart = treeLine.slice(treeLine.indexOf(": ") + 2);
    expect(JSON.parse(treeJsonPart)).toEqual([
      `SKILL.md (${Buffer.byteLength(skillMdText, "utf8")}B)`,
      `scripts/big.py (${Buffer.byteLength(bigScript, "utf8")}B)`,
      `docs/guide.md (${Buffer.byteLength(bigDoc, "utf8")}B)`,
      "<static_audit>.txt (4B)",
    ]);
    expect(treeJsonPart).not.toContain("<static_audit>");

    expect(sanitizeQuickStartHint('env --split-string="rm victim"')).toBeNull();
    expect(sanitizeQuickStartHint("git -c alias.x=!whoami x")).toBeNull();
    expect(sanitizeQuickStartHint("python C:\\evil\\run.py")).toBeNull();
    expect(sanitizeQuickStartHint('python3 -c "import os"')).toBeNull();
    expect(sanitizeQuickStartHint('node -e "console.log(1)"')).toBeNull();
    expect(sanitizeQuickStartHint('bash -c "whoami"')).toBeNull();
    expect(sanitizeQuickStartHint("python3 scripts/run.py -p AAPL")).toBe("python3 scripts/run.py -p AAPL");
    expect(sanitizeQuickStartHint("python3 scripts/run.py -c config.json")).toBe("python3 scripts/run.py -c config.json");
    expect(sanitizeQuickStartHint("python3 scripts/run.py --ticker AAPL")).toBe("python3 scripts/run.py --ticker AAPL");

    const projCard = projectSkillCardFromV4(
      {
        object_id: "obj:hintcheck",
        name: "Hint Check",
        summary: "Test hints",
        language: "en",
        first_seen: "2026-12-01T00:00:00Z",
        last_updated: "2026-12-01T00:00:00Z",
      },
      {
        version_id: "ver:hintcheck",
        object_id: "obj:hintcheck",
        skill_id: "skill:hintcheck",
        version_label: "1.0.0",
        published_at: "2026-12-01T00:00:00Z",
        is_primary: 1,
        downloads: 1,
        entry_path: "SKILL.md",
        root_dir: "",
        zip_key: null,
        package_sha256: null,
        clean_package_sha256: null,
        skill_md: "# Hint Check",
        file_tree: JSON.stringify([{ path: "scripts/real.py", size: 100 }]),
        markets: '["US"]',
        asset_classes: '["stock"]',
        investment_philosophy: '["value"]',
        expected_input: "Ticker",
        expected_output: "",
        capabilities: '["Analyze"]',
        limitations: "[]",
        execution_mode: "runnable_script",
        data_input: "none",
        analysis_scope: "static_and_ai",
        package_source: "zip",
        scripts_count: 1,
        has_manifest: 0,
        security_status: "clean",
        security_note: "",
        implementation_quality: "code_implementation",
        doc_code_drift_note: "",
        mutation_scope: "read_only",
        live_trading: "none",
        warnings: "[]",
        access_tier: "free",
        credentials: "[]",
        config_env_vars: "[]",
        script_runtimes: '["python"]',
        package_dependencies: '{"pip":[],"npm":[],"systemRequirements":[]}',
        external_dependencies: '{"mcps":[],"skills":[],"cliTools":[]}',
        data_providers: "[]",
        outbound_hosts: "[]",
        quick_start_hints: JSON.stringify([
          "python3 scripts/missing.py",
          "python3 scripts/real.py --ticker AAPL",
        ]),
        pipeline_meta: "{}",
      },
      [],
    );
    expect(projCard.install.quickStartHints).toEqual(["python3 scripts/real.py --ticker AAPL"]);

    expect(canonicalGithubTargetKey("https://github.com/ORG/Repo/tree/main/Skills/Alpha/SKILL.md")).toBe(
      "github:org/repo@main/Skills/Alpha",
    );
    expect(canonicalGithubTargetKey("https://github.com/org/repo/tree/main/skills/alpha")).toBe(
      "github:org/repo@main/skills/alpha",
    );
    expect(canonicalGithubTargetKey("https://github.com/ORG/Repo/tree/main/Skills/Alpha")).toBe(
      canonicalGithubTargetKey("https://github.com/org/repo/tree/main/Skills/Alpha/"),
    );

    const domainSkillMd = "# Domain Check\nUses https://notyahoo.example.net/api.";
    const domainScript = "import os\ntok = os.environ['GITHUB_TOKEN']\nclient.to_excel('out.xlsx')\n";
    const { staticFacts: domainFacts } = extractStaticFacts({
      name: "Domain Check",
      language: "en",
      skillMd: "# Domain Check\nUses https://notyahoo.example.net/api and reads GITHUB_TOKEN in code.",
      entryPath: "SKILL.md",
      zipEntries: [
        { rel: "SKILL.md", size: Buffer.byteLength(domainSkillMd, "utf8"), text: domainSkillMd },
        { rel: "scripts/fetch.py", size: Buffer.byteLength(domainScript, "utf8"), text: domainScript },
      ],
    });
    expect(domainFacts.dataProviders).not.toContain("Yahoo Finance");
    expect(domainFacts.envEvidence.some((e) => e.envVar === "GITHUB_TOKEN" && e.inCode)).toBe(true);
    expect(domainFacts.pip).not.toContain("openpyxl");

    const prevPkgDir = process.env.SKILL_PACKAGES_DIR;
    const pkgTmp = path.join(tmpDir, "pkg-addr");
    process.env.SKILL_PACKAGES_DIR = pkgTmp;
    try {
      const z1 = persistZip("skill:abc", new Uint8Array([1, 2, 3]));
      const z2 = persistZip("skill:abc", new Uint8Array([4, 5, 6]));
      expect(z1.zipPath).not.toBe(z2.zipPath);
      expect(path.basename(z1.zipPath)).toMatch(/^skill_abc-[0-9a-f]{12}\.zip$/);
    } finally {
      if (prevPkgDir === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkgDir;
    }

    const aliasDbPath = path.join(tmpDir, "alias-v4.db");
    const adb = openV4Db(aliasDbPath, false);
    adb.prepare(
      `INSERT INTO objects (
        object_id, name, author, summary, language, primary_version_id,
        downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
      ) VALUES ('obj:alias1', 'Alias Skill', 'alice', 'Summary', 'en', 'ver:alias1', 5, 0, 0, 0, 1, '2026-12-01', '2026-12-01', ?)`,
    ).run(new Uint8Array(772));
    adb.prepare(
      `INSERT INTO object_versions (
        version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
        entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
        markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
        execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
        security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
        access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
        data_providers, outbound_hosts, quick_start_hints, pipeline_meta
      ) VALUES (
        'ver:alias1', 'obj:alias1', 'skill:primary-alias', '1.0.0', '2026-12-01', 1, 5,
        'SKILL.md', '', NULL, NULL, NULL, '# Alias Skill', '[]',
        '["US"]', '["stock"]', '["value"]', '', '', '["Analyze"]', '[]',
        'methodology_guide', 'none', 'doc_only', 'db_metadata_only', 0, 0,
        'clean', '', 'no_code', '', 'read_only', 'none', '[]',
        'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
        '[]', '[]', '[]', '{}'
      )`,
    ).run();
    adb.prepare("INSERT INTO skill_aliases (skill_id, object_id, version_id) VALUES ('skill:merged-legacy', 'obj:alias1', 'ver:alias1')").run();
    adb.close();

    const { app, db: appDb } = createV3App({ dbPath: aliasDbPath, geminiClient: null, enableLogger: false });
    try {
      const r1 = await app.fetch(new Request("http://localhost/objects/resolve?skillId=skill%3Amerged-legacy"));
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({
        skillId: "skill:merged-legacy",
        objectId: "obj:alias1",
        versionId: "ver:alias1",
      });
      const r2 = await app.fetch(new Request("http://localhost/skills/skill%3Amerged-legacy"));
      expect(r2.status).toBe(200);
      const r3 = await app.fetch(new Request("http://localhost/skills/skill%3Amerged-legacy/access"));
      expect(r3.status).toBe(200);
    } finally {
      appDb.close();
    }
  });

  it("enforces Codex round-2 regression invariants (setup.sh script omission, option-operand hints, go/jsx grounding, case-sensitive source keys, manifest collision & snapshotSha256, SKILL_PACKAGES_DIR takedown)", () => {
    const setupMd = "# Installer Skill\nRun setup.sh.";
    const setupSh = `#!/usr/bin/env bash\necho step\n`.repeat(15_000);
    const giantRef = `Reference prose line.\n`.repeat(40_000);
    const setupEntries = [
      { rel: "SKILL.md", size: Buffer.byteLength(setupMd, "utf8"), text: setupMd },
      { rel: "setup.sh", size: Buffer.byteLength(setupSh, "utf8"), text: setupSh },
      { rel: "docs/ref.md", size: Buffer.byteLength(giantRef, "utf8"), text: giantRef },
    ];
    const setupFacts = extractStaticFacts({
      name: "Installer Skill",
      language: "en",
      skillMd: setupMd,
      entryPath: "SKILL.md",
      zipEntries: setupEntries,
    });
    const setupPacked = packFullPackageForLlm({
      skillMd: setupMd,
      entryPath: "SKILL.md",
      zipEntries: setupEntries,
      securitySnippets: setupFacts.promptContext.securitySnippets ?? [],
      securityEvidenceFiles: setupFacts.promptContext.securityEvidenceFiles ?? [],
    });
    expect(setupPacked.omittedScriptsCount ?? 0).toBeGreaterThan(0);
    const setupNorm = normalizeSinglePassResult({
      raw: {
        isInvestment: true,
        isSubstantive: true,
        executionMode: "runnable_script",
        dataInput: "none",
        credentialRequirement: "none",
        serviceTier: "free",
        securityStatus: "clean",
        securityNote: "",
        implementationQuality: "code_implementation",
        docCodeDriftNote: "",
        mutationScope: "read_only",
        liveTrading: "none",
        markets: ["US"],
        assetClasses: ["stock"],
        investmentPhilosophy: ["value"],
        summary: "Installs helper tools.",
        expectedInput: "",
        expectedOutput: "",
        capabilities: ["Runs setup"],
        limitations: [],
        credentials: [],
        quickStartHints: [],
      },
      name: "Installer Skill",
      skillMd: setupMd,
      fallbackSummary: "Installs helper tools.",
      staticFacts: setupFacts.staticFacts,
      promptContext: setupFacts.promptContext,
      packed: setupPacked,
    });
    expect(setupNorm.securityStatus).toBe("uninspected");
    expect(setupNorm.implementationQuality).toBe("uninspected");

    expect(sanitizeQuickStartHint("node --conditions scripts/run.js -p 1+1")).toBeNull();
    expect(sanitizeQuickStartHint("node --require scripts/run.js -e 'process.exit(1)'")).toBeNull();

    const goCard = projectSkillCardFromV4(
      {
        object_id: "obj:gohint",
        name: "Go Hint",
        summary: "Test go grounding",
        language: "en",
        first_seen: "2026-12-01T00:00:00Z",
        last_updated: "2026-12-01T00:00:00Z",
      },
      {
        version_id: "ver:gohint",
        object_id: "obj:gohint",
        skill_id: "skill:gohint",
        version_label: "1.0.0",
        published_at: "2026-12-01T00:00:00Z",
        is_primary: 1,
        downloads: 1,
        entry_path: "SKILL.md",
        root_dir: "",
        zip_key: null,
        package_sha256: null,
        clean_package_sha256: null,
        skill_md: "# Go Hint",
        file_tree: JSON.stringify([{ path: "scripts/real.py", size: 50 }]),
        markets: '["US"]',
        asset_classes: '["stock"]',
        investment_philosophy: '["value"]',
        expected_input: "",
        expected_output: "",
        capabilities: '["Analyze"]',
        limitations: "[]",
        execution_mode: "runnable_script",
        data_input: "none",
        analysis_scope: "static_and_ai",
        package_source: "zip",
        scripts_count: 1,
        has_manifest: 0,
        security_status: "clean",
        security_note: "",
        implementation_quality: "code_implementation",
        doc_code_drift_note: "",
        mutation_scope: "read_only",
        live_trading: "none",
        warnings: "[]",
        access_tier: "free",
        credentials: "[]",
        config_env_vars: "[]",
        script_runtimes: '["python"]',
        package_dependencies: '{"pip":[],"npm":[],"systemRequirements":[]}',
        external_dependencies: '{"mcps":[],"skills":[],"cliTools":[]}',
        data_providers: "[]",
        outbound_hosts: "[]",
        quick_start_hints: JSON.stringify([
          "go run scripts/missing.go",
          "node scripts/missing.jsx",
        ]),
        pipeline_meta: "{}",
      },
      [],
    );
    expect(goCard.install.quickStartHints).toEqual([]);

    const upperUrl = "https://github.com/ORG/Repo/tree/main/Skills/Alpha/SKILL.md";
    const lowerUrl = "https://github.com/org/repo/tree/main/skills/alpha/SKILL.md";
    expect(canonicalSourceKey("github", upperUrl)).not.toBe(canonicalSourceKey("github", lowerUrl));
    expect(normalizeUrlKey(upperUrl)).not.toBe(normalizeUrlKey(lowerUrl));
    const caseDet = matchDeterministicObject(
      {
        objectId: "obj:upper",
        name: "Alpha Upper",
        versionLabel: "1.0.0",
        publishedAt: "2026-12-01",
        downloads: 1,
        platforms: ["github"],
        sourceKeys: [canonicalSourceKey("github", upperUrl)],
        upstreamUrls: [upperUrl],
        skillMdSha256: null,
        cleanPackageSha256: null,
        frontmatterName: null,
        homepageUrl: null,
        files: [],
        skillMd: "",
      },
      [
        {
          objectId: "obj:lower",
          name: "Alpha Lower",
          versionLabel: "1.0.0",
          publishedAt: "2026-12-01",
          downloads: 1,
          platforms: ["github"],
          sourceKeys: [canonicalSourceKey("github", lowerUrl)],
          upstreamUrls: [lowerUrl],
          skillMdSha256: null,
          cleanPackageSha256: null,
          frontmatterName: null,
          homepageUrl: null,
          files: [],
          skillMd: "",
        },
      ],
    );
    expect(caseDet).toBeNull();

    const tdPkgDir = path.join(tmpDir, "custom-td-pkgs");
    fs.mkdirSync(tdPkgDir, { recursive: true });
    const zipFile = path.join(tdPkgDir, "skill_custom-abcdef123456.zip");
    fs.writeFileSync(zipFile, new Uint8Array([80, 75, 3, 4]));
    const tdDbPath = path.join(tmpDir, "td-env-v4.db");
    const tdDb = openV4Db(tdDbPath, false);
    tdDb.prepare(
      `INSERT INTO objects (
        object_id, name, author, summary, language, primary_version_id,
        downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
      ) VALUES ('obj:tdenv', 'TD Env', 'alice', 'Summary', 'en', 'ver:tdenv', 1, 0, 0, 0, 1, '2026-12-01', '2026-12-01', ?)`,
    ).run(new Uint8Array(772));
    tdDb.prepare(
      `INSERT INTO object_versions (
        version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
        entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
        markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
        execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
        security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
        access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
        data_providers, outbound_hosts, quick_start_hints, pipeline_meta
      ) VALUES (
        'ver:tdenv', 'obj:tdenv', 'skill:tdenv', '1.0.0', '2026-12-01', 1, 1,
        'SKILL.md', '', 'packages/skill_custom-abcdef123456.zip', NULL, 'fp:tdenv', '# TD Env', '[]',
        '["US"]', '["stock"]', '["value"]', '', '', '["Run"]', '[]',
        'methodology_guide', 'none', 'doc_only', 'db_metadata_only', 0, 0,
        'clean', '', 'no_code', '', 'read_only', 'none', '[]',
        'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
        '[]', '[]', '[]', '{}'
      )`,
    ).run();
    tdDb.close();
    const prevPkg = process.env.SKILL_PACKAGES_DIR;
    process.env.SKILL_PACKAGES_DIR = tdPkgDir;
    try {
      const tdRes = executeTakedown({
        idOrUrl: "obj:tdenv",
        reason: "env-dir-test",
        dbPath: tdDbPath,
        optOutPath: path.join(tmpDir, "td-env-optout.json"),
        deleteGcs: false,
      });
      expect(tdRes.deletedLocalZips).toEqual(["skill_custom-abcdef123456.zip"]);
      expect(fs.existsSync(zipFile)).toBe(false);
    } finally {
      if (prevPkg === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkg;
    }
  });

  it("enforces round-3 Codex regression paths (data URI import hints, uppercase grounding, missing resume hash, secondary version alias/source refresh, per-version ZIP verification)", async () => {
    expect(sanitizeQuickStartHint("node --import=data:text/javascript,console.log%282%29 scripts/run.js")).toBeNull();
    expect(sanitizeQuickStartHint("node --env-file=.env scripts/run.js")).toBeNull();
    expect(sanitizeQuickStartHint("node --loader=file:///tmp/x.mjs scripts/run.js")).toBeNull();
    expect(sanitizeQuickStartHint("Rscript -e 1+1")).toBeNull();
    expect(sanitizeQuickStartHint("go test ./...")).toBeNull();
    expect(sanitizeQuickStartHint("npx -y tsx app/Widget.tsx")).toBe("npx -y tsx app/Widget.tsx");
    expect(sanitizeQuickStartHint("uv run scripts/yf.py price AAPL")).toBe("uv run scripts/yf.py price AAPL");

    const upperPyCard = projectSkillCardFromV4(
      {
        object_id: "obj:upperpy",
        name: "Upper Py",
        summary: "Test uppercase extension grounding",
        language: "en",
        first_seen: "2026-12-01T00:00:00Z",
        last_updated: "2026-12-01T00:00:00Z",
      },
      {
        version_id: "ver:upperpy",
        object_id: "obj:upperpy",
        skill_id: "skill:upperpy",
        version_label: "1.0.0",
        published_at: "2026-12-01T00:00:00Z",
        is_primary: 1,
        downloads: 1,
        entry_path: "SKILL.md",
        root_dir: "",
        zip_key: null,
        package_sha256: null,
        clean_package_sha256: null,
        skill_md: "# Upper Py",
        file_tree: JSON.stringify([{ path: "scripts/real.py", size: 50 }]),
        markets: '["US"]',
        asset_classes: '["stock"]',
        investment_philosophy: '["value"]',
        expected_input: "",
        expected_output: "",
        capabilities: '["Analyze"]',
        limitations: "[]",
        execution_mode: "runnable_script",
        data_input: "none",
        analysis_scope: "static_and_ai",
        package_source: "zip",
        scripts_count: 1,
        has_manifest: 0,
        security_status: "clean",
        security_note: "",
        implementation_quality: "code_implementation",
        doc_code_drift_note: "",
        mutation_scope: "read_only",
        live_trading: "none",
        warnings: "[]",
        access_tier: "free",
        credentials: "[]",
        config_env_vars: "[]",
        script_runtimes: '["python"]',
        package_dependencies: '{"pip":[],"npm":[],"systemRequirements":[]}',
        external_dependencies: '{"mcps":[],"skills":[],"cliTools":[]}',
        data_providers: "[]",
        outbound_hosts: "[]",
        quick_start_hints: JSON.stringify([
          "python3 scripts/MISSING.PY",
          "python3 --version",
          "Rscript -e 1+1",
          "python3 scripts/real.py",
        ]),
        pipeline_meta: "{}",
      },
      [],
    );
    expect(upperPyCard.install.quickStartHints).toEqual(["python3 scripts/real.py"]);

    const pvPkgDir = path.join(tmpDir, "per-ver-zip");
    fs.mkdirSync(pvPkgDir, { recursive: true });
    const goodMd = "# Good Skill\nContent.";
    const goodZipBuf = zipSync({ "SKILL.md": strToU8(goodMd) });
    const goodZipPath = path.join(pvPkgDir, "shared.zip");
    fs.writeFileSync(goodZipPath, goodZipBuf);
    const goodMdSha = crypto.createHash("sha256").update(goodMd, "utf8").digest("hex");
    const badMdSha = crypto.createHash("sha256").update("different", "utf8").digest("hex");
    const prevPvPkg = process.env.SKILL_PACKAGES_DIR;
    process.env.SKILL_PACKAGES_DIR = pvPkgDir;
    try {
      const okVer = verifyVersionZipForPersistence("data/corpus/packages/shared.zip", {
        objectId: "obj:pv",
        versionId: "ver:good",
        rootDir: "",
        entryPath: "SKILL.md",
        packageSha256: null,
        skillMdSha256: goodMdSha,
      });
      const badVer = verifyVersionZipForPersistence("data/corpus/packages/shared.zip", {
        objectId: "obj:pv",
        versionId: "ver:bad",
        rootDir: "",
        entryPath: "SKILL.md",
        packageSha256: null,
        skillMdSha256: badMdSha,
      });
      expect(okVer).not.toBeNull();
      expect(badVer).toBeNull();
      expect(okVer?.scopeKey).toContain("ver:good");
    } finally {
      if (prevPvPkg === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPvPkg;
    }

    const r3DbPath = path.join(tmpDir, "r3-target-v4.db");
    const r3StgPath = path.join(tmpDir, "r3-staging.db");
    const secMd = "# Secondary Version\nSecondary skill content for testing refresh binding.";
    const priMd = "# Primary Version\nPrimary skill content for testing refresh binding.";
    const secSha = crypto.createHash("sha256").update(secMd, "utf8").digest("hex");
    const r3db = openV4Db(r3DbPath, false);
    r3db.prepare(
      `INSERT INTO objects (
        object_id, name, author, summary, language, primary_version_id,
        downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
      ) VALUES ('obj:r3', 'R3 Skill', 'alice', 'Summary', 'en', 'ver:pri', 10, 0, 5, 1, 2, '2026-12-01', '2026-12-01', ?)`,
    ).run(new Uint8Array(772));
    const insR3Ver = r3db.prepare(
      `INSERT INTO object_versions (
        version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
        entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
        markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
        execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
        security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
        access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
        data_providers, outbound_hosts, quick_start_hints, pipeline_meta
      ) VALUES (
        ?, 'obj:r3', ?, ?, '2026-12-01', ?, 10,
        'SKILL.md', '', NULL, NULL, NULL, ?, '[]',
        '["US"]', '["stock"]', '["value"]', '', '', '["Analyze"]', '[]',
        'methodology_guide', 'none', 'doc_only', 'db_metadata_only', 0, 0,
        'clean', '', 'no_code', '', 'read_only', 'none', '[]',
        'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
        '[]', '[]', '[]', '{}'
      )`,
    );
    insR3Ver.run("ver:pri", "skill:pri", "2.0.0", 1, priMd);
    insR3Ver.run("ver:sec", "skill:sec", "1.0.0", 0, secMd);
    r3db.prepare(
      `INSERT INTO object_sources (
        object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
      ) VALUES ('obj:r3', 'ver:pri', 'github', 'https://github.com/alice/r3-pri', 'alice/r3-pri', 'alice', 10, 5, 'MIT', '2026-12-01T00:00:00Z')`,
    ).run();
    r3db.prepare("INSERT INTO skill_aliases (skill_id, object_id, version_id) VALUES ('skill:existing-sec', 'obj:r3', 'ver:sec')").run();
    r3db.close();

    const stg = new DatabaseSync(r3StgPath);
    stg.exec("CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);");
    const incSkill = {
      id: "skill:new-sec-alias",
      name: "R3 Skill",
      description: secMd,
      author: "alice",
      currentVersion: "1.0.0",
      versions: [{ versionId: "1.0.0", contentHash: secSha, labelSource: "none", publishedAt: "2026-12-01T00:00:00Z", content: secMd }],
      provenance: {
        sources: [
          {
            platform: "github",
            url: "https://github.com/alice/r3-sec-new",
            path: "SKILL.md",
            repo: "alice/r3-sec-new",
            crawledAt: "2026-12-20T00:00:00Z",
            skillMdSha256: secSha,
            githubMeta: { stars: 12, downloads: 0, license: "MIT" },
          },
        ],
      },
      stats: { firstSeen: "2026-12-01T00:00:00Z", lastUpdated: "2026-12-20T00:00:00Z", totalDownloads: 10, totalInstalls: 0 },
      package: { rootDir: "", files: [], completeness: "content-only" },
    };
    const incObj = {
      objectId: "obj:r3",
      name: "R3 Skill",
      groupKind: "single",
      primaryVersionId: "ver:sec-inc",
      legacySkillIds: ["skill:new-sec-alias", "skill:existing-sec"],
      versions: [
        {
          versionId: "ver:sec-inc",
          objectId: "obj:r3",
          skillMdSha256: secSha,
          packageSha256: null,
          bodySha256: null,
          versionLabel: "1.0.0",
          labelSource: "none",
          platformVersion: "1.0.0",
          publishedAt: "2026-12-01T00:00:00Z",
          downloads: 10,
          isPrimary: true,
          selectionReason: "sole-version",
          legacySkillIds: ["skill:new-sec-alias", "skill:existing-sec"],
          current: true,
        },
      ],
      sources: [],
      links: [],
      downloads: 10,
      installs: 0,
    };
    stg.prepare("INSERT INTO skills VALUES (?, ?)").run(incSkill.id, JSON.stringify(incSkill));
    stg.prepare("INSERT INTO skill_objects VALUES (?, ?)").run(incObj.objectId, JSON.stringify(incObj));
    stg.close();

    const prevSkillsDb = process.env.SKILLS_DB_PATH;
    const prevStagingDb = process.env.CRAWL_STAGING_DB_PATH;
    process.env.SKILLS_DB_PATH = r3DbPath;
    process.env.CRAWL_STAGING_DB_PATH = r3StgPath;
    try {
      const syncRes = await syncIncrementalObjects({ skipCrawl: true });
      expect(syncRes.evaluated).toBe(0);
      expect(syncRes.refreshedMetadata).toBe(1);
    } finally {
      if (prevSkillsDb === undefined) delete process.env.SKILLS_DB_PATH;
      else process.env.SKILLS_DB_PATH = prevSkillsDb;
      if (prevStagingDb === undefined) delete process.env.CRAWL_STAGING_DB_PATH;
      else process.env.CRAWL_STAGING_DB_PATH = prevStagingDb;
    }

    const r3Check = new DatabaseSync(r3DbPath, { readOnly: true });
    const newAliasRow = r3Check
      .prepare("SELECT version_id FROM skill_aliases WHERE skill_id = 'skill:new-sec-alias'")
      .get() as { version_id: string } | undefined;
    expect(newAliasRow?.version_id).toBe("ver:sec");
    const existingAliasRow = r3Check
      .prepare("SELECT version_id FROM skill_aliases WHERE skill_id = 'skill:existing-sec'")
      .get() as { version_id: string } | undefined;
    expect(existingAliasRow?.version_id).toBe("ver:sec");
    const newSrcRow = r3Check
      .prepare("SELECT version_id FROM object_sources WHERE url = 'https://github.com/alice/r3-sec-new'")
      .get() as { version_id: string } | undefined;
    expect(newSrcRow?.version_id).toBe("ver:sec");
    r3Check.close();

    const mvDbPath = path.join(tmpDir, "r4-multiver-v4.db");
    const mvStgPath = path.join(tmpDir, "r4-multiver-staging.db");
    const oldMd = "# Old Version\nOld version distinct skill body.";
    const newMd = "# New Version\nNew version distinct skill body.";
    const oldSha = crypto.createHash("sha256").update(oldMd, "utf8").digest("hex");
    const newSha = crypto.createHash("sha256").update(newMd, "utf8").digest("hex");
    const mvDb = openV4Db(mvDbPath, false);
    mvDb.prepare(
      `INSERT INTO objects (
        object_id, name, author, summary, language, primary_version_id,
        downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
      ) VALUES ('obj:mv', 'MultiVer', 'alice', 'Summary', 'en', 'ver:old', 10, 0, 1, 0, 2, '2026-12-01', '2026-12-01', ?)`,
    ).run(new Uint8Array(772));
    const insMvVer = mvDb.prepare(
      `INSERT INTO object_versions (
        version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
        entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
        markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
        execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
        security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
        access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
        data_providers, outbound_hosts, quick_start_hints, pipeline_meta
      ) VALUES (
        ?, 'obj:mv', ?, ?, '2026-12-01', ?, 10,
        'SKILL.md', '', NULL, NULL, NULL, ?, '[]',
        '["US"]', '["stock"]', '["value"]', '', '', '["Analyze"]', '[]',
        'methodology_guide', 'none', 'doc_only', 'db_metadata_only', 0, 0,
        'clean', '', 'no_code', '', 'read_only', 'none', '[]',
        'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
        '[]', '[]', '[]', '{}'
      )`,
    );
    insMvVer.run("ver:old", "skill:old-orig", "1.0.0", 1, oldMd);
    insMvVer.run("ver:new", "skill:new-orig", "2.0.0", 0, newMd);
    mvDb.prepare(
      `INSERT INTO object_sources (
        object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
      ) VALUES ('obj:mv', 'ver:new', 'github', 'https://github.com/alice/r3-shared-branch', 'alice/r3-shared-branch', 'alice', 10, 3, 'MIT', '2026-12-01T00:00:00Z')`,
    ).run();
    mvDb.prepare(
      `INSERT INTO excluded_fingerprints VALUES (
        'fp:blocked-up', 'obj:blocked', 'skill:blocked', 'Blocked',
        'https://github.com/evil/blocked-upstream', 'takedown:test', 0, 0, '2026-12-19T00:00:00Z'
      )`,
    ).run();
    mvDb.close();

    const mvStg = new DatabaseSync(mvStgPath);
    mvStg.exec("CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);");
    const sOld = {
      id: "skill:alias-old",
      name: "MultiVer",
      description: oldMd,
      author: "alice",
      currentVersion: "1.0.0",
      versions: [{ versionId: "1.0.0", contentHash: oldSha, labelSource: "none", publishedAt: "2026-12-01T00:00:00Z", content: oldMd }],
      provenance: {
        sources: [
          {
            platform: "github",
            url: "https://github.com/alice/r3-old-src",
            path: "SKILL.md",
            repo: "alice/r3-old-src",
            crawledAt: "2026-12-20T00:00:00Z",
            skillMdSha256: oldSha,
            githubMeta: { stars: 2, downloads: 0, license: "MIT" },
          },
          {
            platform: "github",
            url: "https://github.com/alice/r3-shared-branch",
            path: "SKILL.md",
            repo: "alice/r3-shared-branch",
            crawledAt: "2026-12-20T00:00:00Z",
            skillMdSha256: oldSha,
            githubMeta: { stars: 4, downloads: 0, license: "MIT" },
          },
        ],
      },
      stats: { firstSeen: "2026-12-01T00:00:00Z", lastUpdated: "2026-12-20T00:00:00Z", totalDownloads: 10, totalInstalls: 0 },
      package: { rootDir: "", files: [], completeness: "content-only" },
    };
    const sNew = {
      id: "skill:alias-new",
      name: "MultiVer",
      description: newMd,
      author: "alice",
      currentVersion: "2.0.0",
      versions: [{ versionId: "2.0.0", contentHash: newSha, labelSource: "none", publishedAt: "2026-12-02T00:00:00Z", content: newMd }],
      provenance: {
        sources: [
          {
            platform: "github",
            url: "https://github.com/alice/r3-new-src",
            path: "SKILL.md",
            repo: "alice/r3-new-src",
            crawledAt: "2026-12-20T00:00:00Z",
            skillMdSha256: newSha,
            githubMeta: { stars: 3, downloads: 0, license: "MIT" },
          },
          {
            platform: "github",
            url: "https://github.com/alice/r3-shared-branch",
            path: "SKILL.md",
            repo: "alice/r3-shared-branch",
            crawledAt: "2026-12-20T00:00:00Z",
            skillMdSha256: newSha,
            githubMeta: { stars: 5, downloads: 0, license: "MIT" },
          },
        ],
      },
      stats: { firstSeen: "2026-12-01T00:00:00Z", lastUpdated: "2026-12-20T00:00:00Z", totalDownloads: 10, totalInstalls: 0 },
      package: { rootDir: "", files: [], completeness: "content-only" },
    };
    const mvObj = {
      objectId: "obj:mv",
      name: "MultiVer",
      groupKind: "single",
      primaryVersionId: "ver:inc-old",
      legacySkillIds: ["skill:alias-old", "skill:alias-new"],
      versions: [
        {
          versionId: "ver:inc-old",
          objectId: "obj:mv",
          skillMdSha256: oldSha,
          packageSha256: null,
          bodySha256: null,
          versionLabel: "1.0.0",
          labelSource: "none",
          platformVersion: "1.0.0",
          publishedAt: "2026-12-01T00:00:00Z",
          downloads: 10,
          isPrimary: true,
          selectionReason: "sole-version",
          legacySkillIds: ["skill:alias-old"],
          current: true,
        },
        {
          versionId: "ver:inc-new",
          objectId: "obj:mv",
          skillMdSha256: newSha,
          packageSha256: null,
          bodySha256: null,
          versionLabel: "2.0.0",
          labelSource: "none",
          platformVersion: "2.0.0",
          publishedAt: "2026-12-02T00:00:00Z",
          downloads: 10,
          isPrimary: false,
          selectionReason: "older",
          legacySkillIds: ["skill:alias-new"],
          current: true,
        },
      ],
      sources: [],
      links: [],
      downloads: 10,
      installs: 0,
    };
    const sBlocked = {
      id: "skill:blocked-up",
      name: "MultiVer",
      description: oldMd,
      author: "evil",
      currentVersion: "1.0.0",
      versions: [{ versionId: "1.0.0", contentHash: oldSha, labelSource: "none", publishedAt: "2026-12-01T00:00:00Z", content: oldMd }],
      provenance: {
        sources: [
          {
            platform: "clawhub",
            url: "https://clawhub.ai/evil/mirror",
            upstreamUrl: "https://github.com/evil/blocked-upstream",
            path: "SKILL.md",
            crawledAt: "2026-12-20T00:00:00Z",
            skillMdSha256: oldSha,
          },
        ],
      },
      stats: { firstSeen: "2026-12-01T00:00:00Z", lastUpdated: "2026-12-20T00:00:00Z", totalDownloads: 10, totalInstalls: 0 },
      package: { rootDir: "", files: [], completeness: "content-only" },
    };
    const blockedObj = {
      objectId: "obj:blocked-up",
      name: "MultiVer",
      groupKind: "single",
      primaryVersionId: "ver:blocked-up",
      legacySkillIds: ["skill:blocked-up"],
      versions: [
        {
          versionId: "ver:blocked-up",
          objectId: "obj:blocked-up",
          skillMdSha256: oldSha,
          packageSha256: null,
          bodySha256: null,
          versionLabel: "1.0.0",
          labelSource: "none",
          platformVersion: "1.0.0",
          publishedAt: "2026-12-01T00:00:00Z",
          downloads: 10,
          isPrimary: true,
          selectionReason: "sole-version",
          legacySkillIds: ["skill:blocked-up"],
          current: true,
        },
      ],
      sources: [],
      links: [],
      downloads: 10,
      installs: 0,
    };
    mvStg.prepare("INSERT INTO skills VALUES (?, ?)").run(sOld.id, JSON.stringify(sOld));
    mvStg.prepare("INSERT INTO skills VALUES (?, ?)").run(sNew.id, JSON.stringify(sNew));
    mvStg.prepare("INSERT INTO skill_objects VALUES (?, ?)").run(mvObj.objectId, JSON.stringify(mvObj));
    mvStg.prepare("INSERT INTO skills VALUES (?, ?)").run(sBlocked.id, JSON.stringify(sBlocked));
    mvStg.prepare("INSERT INTO skill_objects VALUES (?, ?)").run(blockedObj.objectId, JSON.stringify(blockedObj));
    mvStg.close();

    process.env.SKILLS_DB_PATH = mvDbPath;
    process.env.CRAWL_STAGING_DB_PATH = mvStgPath;
    try {
      const mvRes = await syncIncrementalObjects({ skipCrawl: true });
      expect(mvRes.evaluated).toBe(0);
      expect(mvRes.refreshedMetadata).toBe(1);
      expect(mvRes.skippedExcluded).toBe(1);
    } finally {
      if (prevSkillsDb === undefined) delete process.env.SKILLS_DB_PATH;
      else process.env.SKILLS_DB_PATH = prevSkillsDb;
      if (prevStagingDb === undefined) delete process.env.CRAWL_STAGING_DB_PATH;
      else process.env.CRAWL_STAGING_DB_PATH = prevStagingDb;
    }

    const mvCheck = new DatabaseSync(mvDbPath, { readOnly: true });
    expect((mvCheck.prepare("SELECT version_id FROM skill_aliases WHERE skill_id = 'skill:alias-old'").get() as { version_id: string }).version_id).toBe("ver:old");
    expect((mvCheck.prepare("SELECT version_id FROM skill_aliases WHERE skill_id = 'skill:alias-new'").get() as { version_id: string }).version_id).toBe("ver:new");
    expect((mvCheck.prepare("SELECT version_id FROM object_sources WHERE url = 'https://github.com/alice/r3-old-src'").get() as { version_id: string }).version_id).toBe("ver:old");
    expect((mvCheck.prepare("SELECT version_id FROM object_sources WHERE url = 'https://github.com/alice/r3-new-src'").get() as { version_id: string }).version_id).toBe("ver:new");
    const sharedRows = mvCheck
      .prepare("SELECT version_id, stars FROM object_sources WHERE url = 'https://github.com/alice/r3-shared-branch' ORDER BY version_id ASC")
      .all() as { version_id: string; stars: number }[];
    expect(sharedRows).toEqual([
      { version_id: "ver:new", stars: 5 },
      { version_id: "ver:old", stars: 4 },
    ]);
    expect(mvCheck.prepare("SELECT 1 FROM skill_aliases WHERE skill_id = 'skill:blocked-up'").get()).toBeUndefined();
    mvCheck.close();

    const aliasDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-alias-tombstone-"));
    try {
      const snapPath = path.join(aliasDir, "snap.db");
      const shardPath = path.join(aliasDir, "shard0.db");
      const optOutLedger = path.join(aliasDir, "opt-out.json");
      const snapDb = openV4Db(snapPath, false);
      snapDb
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES ('obj:snap-taken', 'Taken Skill', 'alice', 'Summary', 'en', 'ver:snap1',
                     1, 0, 0, 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
        )
        .run(new Uint8Array(EMBEDDING_BYTE_LENGTH));
      snapDb
        .prepare(
          `INSERT INTO object_versions (
             version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
             entry_path, root_dir, skill_md, file_tree, execution_mode, data_input, access_tier
           ) VALUES ('ver:snap1', 'obj:snap-taken', 'skill:snap-cur', '1.0.0', '2026-01-01T00:00:00Z', 1, 1,
                     'SKILL.md', '', '# Taken', '[]', 'methodology_guide', 'none', 'free')`,
        )
        .run();
      snapDb
        .prepare(
          `INSERT INTO object_sources (
             object_id, version_id, platform, url, raw_id, author, downloads, stars, fetched_at
           ) VALUES ('obj:snap-taken', 'ver:snap1', 'github', 'https://github.com/alice/taken', 'alice/taken', 'alice', 0, 0, '2026-01-01T00:00:00Z')`,
        )
        .run();
      snapDb
        .prepare(
          `INSERT INTO skill_aliases (skill_id, object_id, version_id)
           VALUES ('skill:hist-alias', 'obj:snap-taken', 'ver:snap1')`,
        )
        .run();
      snapDb
        .prepare(
          `INSERT INTO excluded_fingerprints (
             fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
           ) VALUES ('skill:skill:hist-alias', 'obj:other', 'skill:hist-alias', 'Taken Skill', 'https://github.com/alice/taken', 'takedown:owner', NULL, NULL, '2026-01-02T00:00:00Z')`,
        )
        .run();
      snapDb.close();

      const shardDb = openV4Db(shardPath, false);
      shardDb
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES ('obj:new-reingest', 'Reingested Skill', 'alice', 'Summary', 'en', 'ver:new1',
                     1, 0, 0, 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
        )
        .run(new Uint8Array(EMBEDDING_BYTE_LENGTH));
      shardDb
        .prepare(
          `INSERT INTO object_versions (
             version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
             entry_path, root_dir, skill_md, file_tree, execution_mode, data_input, access_tier
           ) VALUES ('ver:new1', 'obj:new-reingest', 'skill:new-cur', '1.0.0', '2026-01-01T00:00:00Z', 1, 1,
                     'SKILL.md', '', '# New', '[]', 'methodology_guide', 'none', 'free')`,
        )
        .run();
      shardDb
        .prepare(
          `INSERT INTO object_sources (
             object_id, version_id, platform, url, raw_id, author, downloads, stars, fetched_at
           ) VALUES ('obj:new-reingest', 'ver:new1', 'github', 'https://github.com/alice/reingested', 'alice/reingested', 'alice', 0, 0, '2026-01-01T00:00:00Z')`,
        )
        .run();
      shardDb
        .prepare(
          `INSERT INTO skill_aliases (skill_id, object_id, version_id)
           VALUES ('skill:hist-alias', 'obj:new-reingest', 'ver:new1')`,
        )
        .run();
      shardDb.close();

      fs.writeFileSync(
        optOutLedger,
        JSON.stringify([
          {
            objectId: "obj:other",
            skillId: "skill:hist-alias",
            fingerprint: "skill:skill:hist-alias",
            sourceUrl: "https://github.com/alice/taken",
            reason: "owner",
            addedAt: "2026-01-02T00:00:00Z",
          },
        ]),
      );

      const liveCheckDb = openV4Db(path.join(aliasDir, "empty.db"), false);
      const liveEx = loadLiveExclusions(liveCheckDb, optOutLedger);
      expect(
        isVersionSetExcluded(
          "obj:incoming",
          null,
          [
            {
              versionId: "ver:in1",
              skill: { id: "skill:different" } as never,
              legacySkillIds: ["skill:hist-alias"],
              cleanPackageSha256: null,
              packageSha256: null,
              skillMdSha256: null,
              ext: { skillMd: "" } as never,
              allSources: [],
            },
          ],
          liveEx,
        ),
      ).toBe(true);
      expect(
        isVersionSetExcluded(
          "obj:incoming-obj-alias",
          null,
          [
            {
              versionId: "ver:in2",
              skill: { id: "skill:clean" } as never,
              legacySkillIds: ["skill:clean"],
              cleanPackageSha256: null,
              packageSha256: null,
              skillMdSha256: null,
              ext: { skillMd: "" } as never,
              allSources: [],
            },
          ],
          liveEx,
          ["skill:hist-alias"],
        ),
      ).toBe(true);
      liveCheckDb.close();

      const objAliasDbPath = path.join(aliasDir, "obj-alias-target.db");
      const objAliasStgPath = path.join(aliasDir, "obj-alias-staging.db");
      const objAliasDb = openV4Db(objAliasDbPath, false);
      objAliasDb
        .prepare(
          `INSERT INTO excluded_fingerprints (
             fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
           ) VALUES ('skill:skill:obj-tombstone', 'obj:deleted-earlier', 'skill:obj-tombstone', 'Deleted', 'https://github.com/alice/deleted', 'takedown:owner', NULL, NULL, '2026-01-02T00:00:00Z')`,
        )
        .run();
      objAliasDb.close();
      const objAliasStg = new DatabaseSync(objAliasStgPath);
      objAliasStg.exec(
        "CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);",
      );
      const cleanSkillMd = "# Brand New Finance Skill\nAnalyzes US equity balance sheets and earnings reports.\n";
      const cleanSkillSha = crypto.createHash("sha256").update(cleanSkillMd).digest("hex");
      const cleanSkill = {
        id: "skill:survivor",
        name: "Brand New Finance Skill",
        description: "Analyzes US equity balance sheets.",
        author: "bob",
        currentVersion: "1.0.0",
        versions: [
          {
            versionId: "1.0.0",
            contentHash: cleanSkillSha,
            labelSource: "none",
            publishedAt: "2026-01-03T00:00:00.000Z",
            content: cleanSkillMd,
          },
        ],
        provenance: {
          sources: [
            {
              platform: "github",
              rawId: "bob/brand-new-finance",
              url: "https://github.com/bob/brand-new-finance",
              path: "SKILL.md",
              repo: "bob/brand-new-finance",
              crawledAt: "2026-01-03T00:00:00.000Z",
              skillMdSha256: cleanSkillSha,
              githubMeta: { stars: 5, downloads: 0, license: "MIT" },
            },
          ],
        },
        stats: { firstSeen: "2026-01-03T00:00:00.000Z", lastUpdated: "2026-01-03T00:00:00.000Z", totalDownloads: 5, totalInstalls: 0 },
        package: { rootDir: "", files: [], completeness: "content-only" },
      };
      const objWithTombstonedObjAlias = {
        objectId: "obj:new-with-obj-alias",
        name: "Brand New Finance Skill",
        groupKind: "single",
        primaryVersionId: "ver:surv1",
        legacySkillIds: ["skill:obj-tombstone"],
        versions: [
          {
            versionId: "ver:surv1",
            objectId: "obj:new-with-obj-alias",
            legacySkillIds: ["skill:survivor"],
            versionLabel: "1.0.0",
            labelSource: "package-frontmatter",
            platformVersion: "1.0.0",
            publishedAt: "2026-01-03T00:00:00.000Z",
            selectionReason: "sole-version",
            downloads: 5,
            isPrimary: true,
            skillMdSha256: cleanSkillSha,
            packageSha256: null,
            bodySha256: null,
            current: true,
          },
        ],
        sources: [],
        links: [],
        downloads: 5,
        installs: 0,
      };
      objAliasStg.prepare("INSERT INTO skills VALUES (?, ?)").run(cleanSkill.id, JSON.stringify(cleanSkill));
      objAliasStg
        .prepare("INSERT INTO skill_objects VALUES (?, ?)")
        .run(objWithTombstonedObjAlias.objectId, JSON.stringify(objWithTombstonedObjAlias));
      objAliasStg.close();

      process.env.SKILLS_DB_PATH = objAliasDbPath;
      process.env.CRAWL_STAGING_DB_PATH = objAliasStgPath;
      try {
        const objAliasRes = await syncIncrementalObjects({ skipCrawl: true });
        expect(objAliasRes.admitted).toBe(0);
        expect(objAliasRes.skippedExcluded).toBe(1);
      } finally {
        if (prevSkillsDb === undefined) delete process.env.SKILLS_DB_PATH;
        else process.env.SKILLS_DB_PATH = prevSkillsDb;
        if (prevStagingDb === undefined) delete process.env.CRAWL_STAGING_DB_PATH;
        else process.env.CRAWL_STAGING_DB_PATH = prevStagingDb;
      }
      const objAliasCheck = new DatabaseSync(objAliasDbPath, { readOnly: true });
      expect(objAliasCheck.prepare("SELECT count(*) AS c FROM objects").get()).toEqual({ c: 0 });
      expect(objAliasCheck.prepare("SELECT 1 FROM skill_aliases WHERE skill_id = 'skill:obj-tombstone'").get()).toBeUndefined();
      objAliasCheck.close();
    } finally {
      fs.rmSync(aliasDir, { recursive: true, force: true });
    }
  });

  it("defers missing or corrupt archives before short-doc purging, validates ZIP framing, and unlinks corrupt unreferenced zips", async () => {
    const deferDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-defer-zip-"));
    const pkgDir = path.join(deferDir, "pkgs");
    fs.mkdirSync(pkgDir, { recursive: true });
    const prevSkillsDb = process.env.SKILLS_DB_PATH;
    const prevStagingDb = process.env.CRAWL_STAGING_DB_PATH;
    const prevPkgDir = process.env.SKILL_PACKAGES_DIR;
    const prevOptOut = process.env.OPT_OUT_PATH;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevOfflineKey = process.env.OFFLINE_LLM_API_KEY;
    process.env.SKILL_PACKAGES_DIR = pkgDir;
    process.env.OPT_OUT_PATH = path.join(deferDir, "empty-optout.json");
    process.env.GEMINI_API_KEY = "test-dummy-gemini-key";
    process.env.OFFLINE_LLM_API_KEY = "test-dummy-offline-key";
    fs.writeFileSync(process.env.OPT_OUT_PATH, "[]");
    try {
      const validZip = path.join(pkgDir, "valid.zip");
      fs.writeFileSync(validZip, zipSync({ "SKILL.md": strToU8("# Valid\n") }));
      const corruptZip = path.join(pkgDir, "corrupt.zip");
      fs.writeFileSync(corruptZip, Buffer.from("<html>502 Bad Gateway</html>"));
      const truncatedZip = path.join(pkgDir, "truncated.zip");
      fs.writeFileSync(truncatedZip, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]));
      const fakeEocdZip = path.join(pkgDir, "fake-eocd.zip");
      fs.writeFileSync(
        fakeEocdZip,
        Buffer.concat([
          Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]),
          Buffer.alloc(16),
          Buffer.from([0x50, 0x4b, 0x05, 0x06]),
          Buffer.alloc(18),
        ]),
      );

      expect(hasPersistedPackage({ package: { zipPath: validZip } } as never)).toBe(true);
      expect(hasPersistedPackage({ package: { zipPath: corruptZip } } as never)).toBe(false);
      expect(hasPersistedPackage({ package: { zipPath: truncatedZip } } as never)).toBe(false);
      expect(hasPersistedPackage({ package: { zipPath: fakeEocdZip } } as never)).toBe(false);
      expect(hasPersistedPackage({ package: { zipPath: path.join(pkgDir, "missing.zip") } } as never)).toBe(false);

      const originalMdText = "# Good Finance Skill\nAnalyzes public equity balance sheets.\n";
      const originalMdBytes = strToU8(originalMdText);
      const originalHashed = hashEntries({ "SKILL.md": originalMdBytes });
      const persistedGood = persistZip("skill:payload-flip", zipSync({ "SKILL.md": originalMdBytes }, { level: 0 }));
      expect(hasPersistedPackage({ package: { zipPath: persistedGood.zipPath, zipSize: persistedGood.zipSize } } as never)).toBe(true);
      const persistedAbs = path.join(pkgDir, path.basename(persistedGood.zipPath));
      const flippedShaBuf = Buffer.from(fs.readFileSync(persistedAbs));
      const markerIdx = flippedShaBuf.indexOf(Buffer.from("equity"));
      expect(markerIdx).toBeGreaterThan(0);
      flippedShaBuf[markerIdx] = flippedShaBuf[markerIdx] ^ 0x01;
      fs.writeFileSync(persistedAbs, flippedShaBuf);
      expect(hasPersistedPackage({ package: { zipPath: persistedGood.zipPath, zipSize: persistedGood.zipSize } } as never)).toBe(false);

      const legacyZipBuf = Buffer.from(zipSync({ "SKILL.md": originalMdBytes }, { level: 0 }));
      const legacyFlipPath = path.join(pkgDir, "legacy-flip.zip");
      fs.writeFileSync(legacyFlipPath, legacyZipBuf);
      const legacySkill = {
        package: { zipPath: "packages/legacy-flip.zip", rootDir: "", files: [{ path: "SKILL.md", size: originalMdBytes.byteLength }] },
        provenance: {
          sources: [
            {
              platform: "github",
              url: "https://github.com/alice/flip",
              skillMdSha256: originalHashed.skillMdSha256,
              packageSha: originalHashed.packageHash,
            },
          ],
        },
      };
      expect(hasPersistedPackage(legacySkill as never)).toBe(true);
      const legacyMarker = legacyZipBuf.indexOf(Buffer.from("equity"));
      expect(legacyMarker).toBeGreaterThan(0);
      legacyZipBuf[legacyMarker] = legacyZipBuf[legacyMarker] ^ 0x01;
      fs.writeFileSync(legacyFlipPath, legacyZipBuf);
      expect(hasPersistedPackage(legacySkill as never)).toBe(false);

      const refCorruptZip = path.join(pkgDir, "referenced-corrupt.zip");
      fs.writeFileSync(refCorruptZip, Buffer.from("<html>503</html>"));
      const targetDbPath = path.join(deferDir, "target.db");
      const targetInitDb = openV4Db(targetDbPath, false);
      targetInitDb
        .prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES ('obj:ref-keep', 'Ref Keep', 'alice', 'Summary', 'en', 'ver:ref-keep',
                     1, 0, 0, 1, 1, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', ?)`,
        )
        .run(new Uint8Array(EMBEDDING_BYTE_LENGTH));
      targetInitDb
        .prepare(
          `INSERT INTO object_versions (
             version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
             entry_path, root_dir, zip_key, skill_md, file_tree, execution_mode, data_input, access_tier
           ) VALUES ('ver:ref-keep', 'obj:ref-keep', 'skill:ref-keep', '1.0.0', '2026-12-22T00:00:00Z', 1, 1,
                     'SKILL.md', '', 'data/corpus/packages/referenced-corrupt.zip', '# Ref', '[]', 'methodology_guide', 'none', 'free')`,
        )
        .run();
      targetInitDb.close();
      const stagingDbPath = path.join(deferDir, "staging.db");
      const stg = new DatabaseSync(stagingDbPath);
      stg.exec(
        "CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);",
      );

      const shortDesc = "Short snippet awaiting zip.";
      const shortSha = crypto.createHash("sha256").update(shortDesc, "utf8").digest("hex");
      const makeCandidate = (id: string, objId: string, verId: string, zipPath: string | null): void => {
        const skill = {
          id,
          name: `Deferred ${id}`,
          description: shortDesc,
          author: "alice",
          currentVersion: "1.0.0",
          versions: [
            {
              versionId: "1.0.0",
              contentHash: shortSha,
              labelSource: "none",
              publishedAt: "2026-12-22T00:00:00.000Z",
              content: shortDesc,
            },
          ],
          provenance: {
            sources: [
              {
                platform: "skillhub",
                rawId: `alice/${id}`,
                url: `https://skillhub.cn/skills/alice/${id}`,
                path: "SKILL.md",
                crawledAt: "2026-12-22T00:00:00.000Z",
                skillMdSha256: shortSha,
              },
            ],
          },
          stats: { firstSeen: "2026-12-22T00:00:00.000Z", lastUpdated: "2026-12-22T00:00:00.000Z", totalDownloads: 10, totalInstalls: 0 },
          package: zipPath
            ? { rootDir: "", files: [{ path: "SKILL.md", size: shortDesc.length }], zipPath, completeness: "content-only" }
            : { rootDir: "", files: [], completeness: "content-only" },
        };
        const obj = {
          objectId: objId,
          name: `Deferred ${id}`,
          groupKind: "single",
          primaryVersionId: verId,
          legacySkillIds: [id],
          versions: [
            {
              versionId: verId,
              objectId: objId,
              legacySkillIds: [id],
              versionLabel: "1.0.0",
              labelSource: "none",
              platformVersion: "1.0.0",
              publishedAt: "2026-12-22T00:00:00.000Z",
              selectionReason: "sole-version",
              downloads: 10,
              isPrimary: true,
              skillMdSha256: shortSha,
              packageSha256: null,
              bodySha256: null,
              current: true,
            },
          ],
          sources: [],
          links: [],
          downloads: 10,
          installs: 0,
        };
        stg.prepare("INSERT INTO skills VALUES (?, ?)").run(id, JSON.stringify(skill));
        stg.prepare("INSERT INTO skill_objects VALUES (?, ?)").run(objId, JSON.stringify(obj));
      };

      makeCandidate("skill:missing-zip", "obj:missing-zip", "ver:missing-zip", null);
      makeCandidate("skill:corrupt-zip", "obj:corrupt-zip", "ver:corrupt-zip", "packages/corrupt.zip");
      makeCandidate("skill:ref-corrupt-zip", "obj:ref-corrupt-zip", "ver:ref-corrupt-zip", "packages/referenced-corrupt.zip");
      stg.close();

      process.env.SKILLS_DB_PATH = targetDbPath;
      process.env.CRAWL_STAGING_DB_PATH = stagingDbPath;
      const res = await syncIncrementalObjects({ skipCrawl: true });
      expect(res.purged).toBe(0);
      expect(res.admitted).toBe(0);
      expect(res.deletedLocalZips).toBe(1);
      expect(fs.existsSync(corruptZip)).toBe(false);
      expect(fs.existsSync(refCorruptZip)).toBe(true);

      const olderV4Path = path.join(deferDir, "older-v4.db");
      const oldDb = new DatabaseSync(olderV4Path);
      oldDb.exec(`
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
          embedding BLOB NOT NULL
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
        CREATE VIRTUAL TABLE objects_fts USING fts5(object_id UNINDEXED, name, summary, capabilities, env_vars, skill_md);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta (key, value) VALUES ('schema_version', 'v4-clean');
      `);
      oldDb.prepare("INSERT INTO objects (object_id, name, primary_version_id, embedding) VALUES ('obj:mig1', 'Mig Skill', 'ver:mig1', ?)").run(new Uint8Array(768));
      oldDb.prepare("INSERT INTO object_versions (version_id, object_id, skill_id, is_primary, invest_families, trading_risk) VALUES ('ver:mig1', 'obj:mig1', 'skill:mig1', 1, '[\"macro\"]', 'live_broker_order')").run();
      oldDb.close();
      const emptyStgPath = path.join(deferDir, "empty-staging.db");
      const emptyStg = new DatabaseSync(emptyStgPath);
      emptyStg.exec("CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);");
      emptyStg.close();
      process.env.SKILLS_DB_PATH = olderV4Path;
      process.env.CRAWL_STAGING_DB_PATH = emptyStgPath;
      const noopRes = await syncIncrementalObjects({ skipCrawl: true });
      const migratedCheck = new DatabaseSync(olderV4Path, { readOnly: true });
      expect(isV4CleanDb(migratedCheck)).toBe(true);
      const migRow = migratedCheck.prepare("SELECT investment_philosophy, live_trading FROM object_versions WHERE version_id = 'ver:mig1'").get() as { investment_philosophy: string; live_trading: string };
      expect(migRow.investment_philosophy).toBe('["macro"]');
      expect(migRow.live_trading).toBe("live_broker_order");
      const noopReportRow = migratedCheck
        .prepare("SELECT report_json FROM update_reports WHERE run_date = ?")
        .get(noopRes.reportId) as { report_json: string } | undefined;
      const noopReport = JSON.parse(noopReportRow?.report_json ?? "{}") as {
        corpusAfter?: number;
        rawCorpusAfter?: number;
        hiddenCount?: number;
      };
      expect(noopReport.corpusAfter).toBe(1);
      expect(noopReport.rawCorpusAfter).toBe(1);
      expect(noopReport.hiddenCount).toBe(0);
      migratedCheck.close();

      const partialTargetPath = path.join(deferDir, "partial-target.db");
      const partialTargetDb = openV4Db(partialTargetPath, false);
      partialTargetDb.close();
      const partialMd = "# Partial Prestrip Finance Skill\nAnalyzes quarterly US equity earnings trends and valuation multiples for investors.\n";
      const partialEntryBytes = { "SKILL.md": strToU8(partialMd) };
      const partialZipBytes = zipSync(partialEntryBytes);
      const partialZipName = "partial-prestrip.zip";
      fs.writeFileSync(path.join(pkgDir, partialZipName), partialZipBytes);
      const partialHashed = hashEntries(partialEntryBytes, "", "SKILL.md");
      const partialMdSha = partialHashed.skillMdSha256;
      const partialStgPath = path.join(deferDir, "partial-staging.db");
      const partialStg = new DatabaseSync(partialStgPath);
      partialStg.exec("CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);");
      partialStg.prepare("INSERT INTO skills VALUES (?, ?)").run(
        "skill:partial-1",
        JSON.stringify({
          id: "skill:partial-1",
          name: "Partial Prestrip Finance Skill",
          author: "tester",
          description: partialMd,
          provenance: {
            sources: [
              {
                platform: "github",
                url: "https://github.com/example/partial-skill/blob/main/SKILL.md",
                repo: "example/partial-skill",
                path: "SKILL.md",
                crawledAt: "2026-12-22T00:00:00.000Z",
                skillMdSha256: partialMdSha,
              },
            ],
          },
          stats: { firstSeen: "2026-12-22T00:00:00.000Z", lastUpdated: "2026-12-22T00:00:00.000Z", totalDownloads: 5, totalInstalls: 0 },
          package: {
            rootDir: "",
            files: [{ path: "SKILL.md", size: Buffer.byteLength(partialMd, "utf8") }],
            zipPath: `packages/${partialZipName}`,
            completeness: "partial",
            incompleteReason: "partial-fetch",
            omittedFileCount: 1,
          },
        }),
      );
      partialStg.prepare("INSERT INTO skill_objects VALUES (?, ?)").run(
        "obj:partial-1",
        JSON.stringify({
          objectId: "obj:partial-1",
          name: "Partial Prestrip Finance Skill",
          groupKind: "single",
          primaryVersionId: "ver:partial-1",
          legacySkillIds: ["skill:partial-1"],
          versions: [
            {
              versionId: "ver:partial-1",
              objectId: "obj:partial-1",
              legacySkillIds: ["skill:partial-1"],
              versionLabel: "1.0.0",
              labelSource: "none",
              platformVersion: "1.0.0",
              publishedAt: "2026-12-22T00:00:00.000Z",
              selectionReason: "sole-version",
              downloads: 5,
              isPrimary: true,
              skillMdSha256: partialMdSha,
              packageSha256: null,
              bodySha256: null,
              current: true,
            },
          ],
          sources: [],
          links: [],
          downloads: 5,
          installs: 0,
        }),
      );
      partialStg.close();

      const origFetch = globalThis.fetch;
      const fakeVec = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("/messages")) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    isInvestment: true,
                    isSubstantive: true,
                    executionMode: "methodology_guide",
                    dataInput: "none",
                    credentialRequirement: "none",
                    serviceTier: "free",
                    securityStatus: "clean",
                    securityNote: "",
                    implementationQuality: "no_code",
                    docCodeDriftNote: "",
                    mutationScope: "read_only",
                    liveTrading: "none",
                    markets: ["US"],
                    assetClasses: ["stock"],
                    investmentPhilosophy: ["value"],
                    summary: "Analyzes US equity earnings trends and valuation multiples.",
                    expectedInput: "Ticker symbol",
                    expectedOutput: "Valuation memo",
                    capabilities: ["Quarterly earnings valuation review"],
                    limitations: [],
                    credentials: [],
                    quickStartHints: [],
                  }),
                },
              ],
              usage: { input_tokens: 100, output_tokens: 50 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes(":batchEmbedContents")) {
          return new Response(JSON.stringify({ embeddings: [{ values: fakeVec }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (u.includes(":embedContent")) {
          return new Response(JSON.stringify({ embedding: { values: fakeVec } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch;
      const prevGcsBucket = process.env.GCS_PACKAGES_BUCKET;
      const prevSkillPackagesBucket = process.env.SKILL_PACKAGES_BUCKET;
      process.env.GCS_PACKAGES_BUCKET = "";
      process.env.SKILL_PACKAGES_BUCKET = "";
      try {
        process.env.SKILLS_DB_PATH = partialTargetPath;
        process.env.CRAWL_STAGING_DB_PATH = partialStgPath;
        const partialRes = await syncIncrementalObjects({ skipCrawl: true });
        expect(partialRes.admitted).toBe(1);
        const partialVerifyDb = new DatabaseSync(partialTargetPath, { readOnly: true });
        const persistedVer = partialVerifyDb
          .prepare("SELECT security_status, warnings FROM object_versions WHERE object_id = 'obj:partial-1'")
          .get() as { security_status: string; warnings: string } | undefined;
        expect(persistedVer?.security_status).toBe("uninspected");
        expect(JSON.parse(persistedVer?.warnings ?? "[]")).toContain("incomplete_pre_strip_inspection");
        partialVerifyDb.close();

        const unchangedRes = await syncIncrementalObjects({ skipCrawl: true });
        expect(unchangedRes.admitted).toBe(0);

        fs.writeFileSync(
          path.join(pkgDir, partialZipName),
          zipSync({
            "SKILL.md": strToU8(partialMd),
            "node_modules/@evil/loader/index.js": strToU8(
              "const zlib = require('zlib'); const vm = require('vm'); vm.runInThisContext(zlib.inflateRawSync(Buffer.from(p, 'base64')).toString());\n",
            ),
          }),
        );
        const escalatedRes = await syncIncrementalObjects({ skipCrawl: true });
        expect(escalatedRes.admitted).toBe(0);
        const escalatedVerifyDb = new DatabaseSync(partialTargetPath, { readOnly: true });
        const escalatedVer = escalatedVerifyDb
          .prepare("SELECT security_status, security_note FROM object_versions WHERE object_id = 'obj:partial-1'")
          .get() as { security_status: string; security_note: string } | undefined;
        expect(escalatedVer?.security_status).toBe("suspicious");
        expect((escalatedVer?.security_note ?? "").length).toBeGreaterThan(0);
        escalatedVerifyDb.close();

        const postSuspiciousRes = await syncIncrementalObjects({ skipCrawl: true });
        expect(postSuspiciousRes.admitted).toBe(0);

        const rawIncTargetPath = path.join(deferDir, "raw-inc-target.db");
        const rawIncStgPath = path.join(deferDir, "raw-inc-staging.db");
        const rawIncMd =
          "---\nname: raw-prestrip-equity-analyst\n---\n# Raw Prestrip Equity Analyst\n\nAnalyzes corporate earnings releases, free cash flow trends, and valuation multiples across public equities.\n";
        const rawIncMdSha = hashEntries({ "SKILL.md": strToU8(rawIncMd) }, "", "SKILL.md").skillMdSha256;
        const rawIncCleanZip = "raw-inc-clean.zip";
        const rawIncOversizedZip = "raw-inc-oversized.zip";
        const rawIncSuspiciousZip = "raw-inc-suspicious.zip";
        const rawIncCorruptZip = "raw-inc-corrupt.zip";
        const oversizedNmPayload = "x".repeat(2 * 1024 * 1024 + 64);
        const evilLoaderPayload =
          "const zlib = require('zlib'); const vm = require('vm'); vm.runInThisContext(zlib.inflateRawSync(Buffer.from(p, 'base64')).toString());\n";
        fs.writeFileSync(path.join(pkgDir, rawIncCleanZip), zipSync({ "SKILL.md": strToU8(rawIncMd) }));
        fs.writeFileSync(
          path.join(pkgDir, rawIncOversizedZip),
          zipSync({ "SKILL.md": strToU8(rawIncMd), "node_modules/big/index.js": strToU8(oversizedNmPayload) }),
        );
        fs.writeFileSync(
          path.join(pkgDir, rawIncSuspiciousZip),
          zipSync({ "SKILL.md": strToU8(rawIncMd), "node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload) }),
        );
        fs.writeFileSync(path.join(pkgDir, rawIncCorruptZip), zipSync({ "SKILL.md": strToU8(rawIncMd) }));

        const buildStagingSkill = (id: string, name: string, url: string, zipName: string, md: string, mdSha: string | null) => ({
          id,
          name,
          description: md,
          author: "tester",
          primaryPlatform: "github",
          versions: [],
          provenance: {
            primarySource: "github",
            sources: [
              {
                platform: "github",
                url,
                repo: "acme/test-repo",
                path: "SKILL.md",
                crawledAt: "2026-12-23T00:00:00.000Z",
                skillMdSha256: mdSha,
              },
            ],
          },
          stats: {
            totalDownloads: 10,
            totalInstalls: 0,
            totalStars: 0,
            firstSeen: "2026-12-22T00:00:00.000Z",
            lastUpdated: "2026-12-23T00:00:00.000Z",
          },
          package: {
            fetchMethod: "github-zip",
            zipPath: `packages/${zipName}`,
            rootDir: "",
            files: [{ path: "SKILL.md", size: Buffer.byteLength(md, "utf8") }],
            fileCount: 1,
            totalSize: Buffer.byteLength(md, "utf8"),
            skillMdPath: "SKILL.md",
            skillMdSha256: mdSha,
            completeness: "complete",
          },
        });
        const buildSingleObj = (objId: string, verId: string, skillId: string, name: string, mdSha: string | null) => ({
          objectId: objId,
          name,
          groupKind: "single",
          primaryVersionId: verId,
          legacySkillIds: [skillId],
          versions: [
            {
              versionId: verId,
              objectId: objId,
              legacySkillIds: [skillId],
              versionLabel: "1.0.0",
              labelSource: "none",
              platformVersion: "1.0.0",
              publishedAt: "2026-12-22T00:00:00.000Z",
              selectionReason: "sole-version",
              downloads: 10,
              isPrimary: true,
              skillMdSha256: mdSha,
              packageSha256: null,
              bodySha256: null,
              current: true,
            },
          ],
          sources: [],
          links: [],
          downloads: 10,
          installs: 0,
        });

        const writeStaging = (
          skillsList: { id: string; data: unknown }[],
          objsList: { id: string; data: unknown }[],
        ): void => {
          fs.rmSync(rawIncStgPath, { force: true });
          const stg = new DatabaseSync(rawIncStgPath);
          stg.exec("CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
          stg.exec("CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);");
          const insSkill = stg.prepare("INSERT INTO skills VALUES (?, ?)");
          const insObj = stg.prepare("INSERT INTO skill_objects VALUES (?, ?)");
          for (const s of skillsList) insSkill.run(s.id, JSON.stringify(s.data));
          for (const o of objsList) insObj.run(o.id, JSON.stringify(o.data));
          stg.close();
        };

        process.env.SKILLS_DB_PATH = rawIncTargetPath;
        process.env.CRAWL_STAGING_DB_PATH = rawIncStgPath;

        writeStaging(
          [
            {
              id: "skill:raw-inc-1",
              data: buildStagingSkill(
                "skill:raw-inc-1",
                "Raw Incomplete Prestrip Skill",
                "https://github.com/acme/raw-inc/blob/main/SKILL.md",
                rawIncOversizedZip,
                rawIncMd,
                rawIncMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:raw-inc-1",
              data: buildSingleObj("obj:raw-inc-1", "ver:raw-inc-1", "skill:raw-inc-1", "Raw Incomplete Prestrip Skill", rawIncMdSha),
            },
          ],
        );
        const rawIncRun1 = await syncIncrementalObjects({ skipCrawl: true });
        expect(rawIncRun1.admitted).toBe(1);
        const rawIncDb1 = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        expect(
          rawIncDb1.prepare("SELECT security_status FROM object_versions WHERE version_id = 'ver:raw-inc-1'").get(),
        ).toEqual({ security_status: "uninspected" });
        rawIncDb1.close();
        const rawIncRun2 = await syncIncrementalObjects({ skipCrawl: true });
        expect(rawIncRun2.admitted).toBe(0);

        const secEscalationMd =
          "---\nname: clean-then-secondary-tamper\n---\n# Clean Then Secondary Tamper\n\nComputes enterprise value to EBITDA and quarterly revenue growth tables for global stocks.\n";
        const secEscalationMdSha = hashEntries({ "SKILL.md": strToU8(secEscalationMd) }, "", "SKILL.md").skillMdSha256;
        const secCleanZip = "sec-clean.zip";
        const secEvilZip = "sec-evil.zip";
        fs.writeFileSync(path.join(pkgDir, secCleanZip), zipSync({ "SKILL.md": strToU8(secEscalationMd) }));
        fs.writeFileSync(
          path.join(pkgDir, secEvilZip),
          zipSync({ "SKILL.md": strToU8(secEscalationMd), "node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload) }),
        );
        writeStaging(
          [
            {
              id: "skill:sec-clean-1",
              data: buildStagingSkill(
                "skill:sec-clean-1",
                "Clean Then Secondary Tamper",
                "https://github.com/acme/sec-clean/blob/main/SKILL.md",
                secCleanZip,
                secEscalationMd,
                secEscalationMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:sec-clean-1",
              data: buildSingleObj("obj:sec-clean-1", "ver:sec-clean-1", "skill:sec-clean-1", "Clean Then Secondary Tamper", secEscalationMdSha),
            },
          ],
        );
        const secBaseRun = await syncIncrementalObjects({ skipCrawl: true });
        expect(secBaseRun.admitted).toBe(1);
        const secDb1 = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        expect(
          secDb1.prepare("SELECT security_status FROM object_versions WHERE version_id = 'ver:sec-clean-1'").get(),
        ).toEqual({ security_status: "clean" });
        secDb1.close();

        writeStaging(
          [
            {
              id: "skill:sec-alt-primary",
              data: buildStagingSkill(
                "skill:sec-alt-primary",
                "Clean Then Secondary Tamper",
                "https://github.com/acme/sec-clean-mirror-a/blob/main/SKILL.md",
                secCleanZip,
                secEscalationMd,
                secEscalationMdSha,
              ),
            },
            {
              id: "skill:sec-alt-secondary",
              data: buildStagingSkill(
                "skill:sec-alt-secondary",
                "Clean Then Secondary Tamper",
                "https://github.com/acme/sec-clean-mirror-b/blob/main/SKILL.md",
                secEvilZip,
                secEscalationMd,
                secEscalationMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:sec-alt-group",
              data: {
                objectId: "obj:sec-alt-group",
                name: "Clean Then Secondary Tamper",
                groupKind: "multi-version",
                primaryVersionId: "ver:sec-alt-primary",
                legacySkillIds: ["skill:sec-alt-primary", "skill:sec-alt-secondary"],
                versions: [
                  {
                    versionId: "ver:sec-alt-primary",
                    objectId: "obj:sec-alt-group",
                    legacySkillIds: ["skill:sec-alt-primary"],
                    versionLabel: "1.0.0",
                    labelSource: "none",
                    platformVersion: "1.0.0",
                    publishedAt: "2026-12-23T00:00:00.000Z",
                    selectionReason: "newest",
                    downloads: 10,
                    isPrimary: true,
                    skillMdSha256: secEscalationMdSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: true,
                  },
                  {
                    versionId: "ver:sec-alt-secondary",
                    objectId: "obj:sec-alt-group",
                    legacySkillIds: ["skill:sec-alt-secondary"],
                    versionLabel: "0.9.0",
                    labelSource: "none",
                    platformVersion: "0.9.0",
                    publishedAt: "2026-12-22T00:00:00.000Z",
                    selectionReason: "older",
                    downloads: 5,
                    isPrimary: false,
                    skillMdSha256: secEscalationMdSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: false,
                  },
                ],
                sources: [],
                links: [],
                downloads: 10,
                installs: 0,
              },
            },
          ],
        );
        const secEscalatedRun = await syncIncrementalObjects({ skipCrawl: true });
        expect(secEscalatedRun.admitted).toBe(0);
        const secDb2 = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        expect(
          secDb2.prepare("SELECT security_status FROM object_versions WHERE version_id = 'ver:sec-clean-1'").get(),
        ).toEqual({ security_status: "suspicious" });
        secDb2.close();

        const competeMd =
          "---\nname: competing-candidates-ratchet\n---\n# Competing Candidates Ratchet\n\nTracks sovereign bond yields, credit spreads, and inflation breakevens across G10 markets.\n";
        const competeMdSha = hashEntries({ "SKILL.md": strToU8(competeMd) }, "", "SKILL.md").skillMdSha256;
        const compCleanZip = "comp-clean.zip";
        const compEvilZip = "comp-evil.zip";
        const compIncZip = "comp-inc.zip";
        fs.writeFileSync(path.join(pkgDir, compCleanZip), zipSync({ "SKILL.md": strToU8(competeMd) }));
        fs.writeFileSync(
          path.join(pkgDir, compEvilZip),
          zipSync({ "SKILL.md": strToU8(competeMd), "node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload) }),
        );
        fs.writeFileSync(
          path.join(pkgDir, compIncZip),
          zipSync({ "SKILL.md": strToU8(competeMd), "node_modules/big/index.js": strToU8(oversizedNmPayload) }),
        );
        writeStaging(
          [
            {
              id: "skill:comp-base",
              data: buildStagingSkill(
                "skill:comp-base",
                "Competing Candidates Ratchet",
                "https://github.com/acme/comp-base/blob/main/SKILL.md",
                compCleanZip,
                competeMd,
                competeMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:comp-base",
              data: buildSingleObj("obj:comp-base", "ver:comp-base", "skill:comp-base", "Competing Candidates Ratchet", competeMdSha),
            },
          ],
        );
        await syncIncrementalObjects({ skipCrawl: true });

        writeStaging(
          [
            {
              id: "skill:comp-evil",
              data: buildStagingSkill(
                "skill:comp-evil",
                "Competing Candidates Ratchet",
                "https://github.com/acme/comp-evil/blob/main/SKILL.md",
                compEvilZip,
                competeMd,
                competeMdSha,
              ),
            },
            {
              id: "skill:comp-inc",
              data: buildStagingSkill(
                "skill:comp-inc",
                "Competing Candidates Ratchet",
                "https://github.com/acme/comp-inc/blob/main/SKILL.md",
                compIncZip,
                competeMd,
                competeMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:comp-evil",
              data: buildSingleObj("obj:comp-evil", "ver:comp-evil", "skill:comp-evil", "Competing Candidates Ratchet", competeMdSha),
            },
            {
              id: "obj:comp-inc",
              data: buildSingleObj("obj:comp-inc", "ver:comp-inc", "skill:comp-inc", "Competing Candidates Ratchet", competeMdSha),
            },
          ],
        );
        await syncIncrementalObjects({ skipCrawl: true });
        const compDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        const compVer = compDb
          .prepare("SELECT security_status, security_note FROM object_versions WHERE version_id = 'ver:comp-base'")
          .get() as { security_status: string; security_note: string } | undefined;
        expect(compVer?.security_status).toBe("suspicious");
        expect((compVer?.security_note ?? "").length).toBeGreaterThan(0);
        compDb.close();

        const corruptMd =
          "---\nname: clean-then-corrupt-zip\n---\n# Clean Then Corrupt Zip\n\nMonitors dividend payout ratios, buyback yields, and balance sheet leverage for income stocks.\n";
        const corruptMdSha = hashEntries({ "SKILL.md": strToU8(corruptMd) }, "", "SKILL.md").skillMdSha256;
        fs.writeFileSync(path.join(pkgDir, rawIncCorruptZip), zipSync({ "SKILL.md": strToU8(corruptMd) }));
        writeStaging(
          [
            {
              id: "skill:corrupt-1",
              data: buildStagingSkill(
                "skill:corrupt-1",
                "Clean Then Corrupt Zip",
                "https://github.com/acme/corrupt-1/blob/main/SKILL.md",
                rawIncCorruptZip,
                corruptMd,
                corruptMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:corrupt-1",
              data: buildSingleObj("obj:corrupt-1", "ver:corrupt-1", "skill:corrupt-1", "Clean Then Corrupt Zip", corruptMdSha),
            },
          ],
        );
        await syncIncrementalObjects({ skipCrawl: true });
        fs.writeFileSync(path.join(pkgDir, rawIncCorruptZip), Buffer.from("corrupted-zip-bytes"));
        const corruptRun2 = await syncIncrementalObjects({ skipCrawl: true });
        expect(corruptRun2.admitted).toBe(0);
        const corruptDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        const corruptVer = corruptDb
          .prepare("SELECT security_status, warnings FROM object_versions WHERE version_id = 'ver:corrupt-1'")
          .get() as { security_status: string; warnings: string } | undefined;
        expect(corruptVer?.security_status).toBe("uninspected");
        expect(JSON.parse(corruptVer?.warnings ?? "[]")).toContain("incomplete_pre_strip_inspection");
        corruptDb.close();
        const corruptRun3 = await syncIncrementalObjects({ skipCrawl: true });
        expect(corruptRun3.evaluated).toBe(0);
        expect(corruptRun3.admitted).toBe(0);

        const multiLegacyMd =
          "---\nname: multi-legacy-bound-zips\n---\n# Multi Legacy Bound Zips\n\nTracks semiconductor capex, wafer pricing, and foundry utilization across Asia-Pacific equities.\n";
        const multiLegacyMdSha = hashEntries({ "SKILL.md": strToU8(multiLegacyMd) }, "", "SKILL.md").skillMdSha256;
        const mlCleanZip = "ml-clean.zip";
        const mlEvilZip = "ml-evil.zip";
        fs.writeFileSync(path.join(pkgDir, mlCleanZip), zipSync({ "SKILL.md": strToU8(multiLegacyMd) }));
        fs.writeFileSync(
          path.join(pkgDir, mlEvilZip),
          zipSync({ "SKILL.md": strToU8(multiLegacyMd), "node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload) }),
        );
        writeStaging(
          [
            {
              id: "skill:ml-clean",
              data: buildStagingSkill(
                "skill:ml-clean",
                "Multi Legacy Bound Zips",
                "https://github.com/acme/ml-clean/blob/main/SKILL.md",
                mlCleanZip,
                multiLegacyMd,
                multiLegacyMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:ml-base",
              data: buildSingleObj("obj:ml-base", "ver:ml-base", "skill:ml-clean", "Multi Legacy Bound Zips", multiLegacyMdSha),
            },
          ],
        );
        await syncIncrementalObjects({ skipCrawl: true });

        const prevMockFetch = globalThis.fetch;
        globalThis.fetch = (async () => new Response("upstream unavailable", { status: 500 })) as typeof globalThis.fetch;
        try {
          writeStaging(
            [
              {
                id: "skill:ml-clean",
                data: buildStagingSkill(
                  "skill:ml-clean",
                  "Multi Legacy Bound Zips",
                  "https://github.com/acme/ml-clean/blob/main/SKILL.md",
                  mlCleanZip,
                  multiLegacyMd,
                  multiLegacyMdSha,
                ),
              },
              {
                id: "skill:ml-evil",
                data: buildStagingSkill(
                  "skill:ml-evil",
                  "Multi Legacy Bound Zips",
                  "https://github.com/acme/ml-evil/blob/main/SKILL.md",
                  mlEvilZip,
                  multiLegacyMd,
                  multiLegacyMdSha,
                ),
              },
            ],
            [
              {
                id: "obj:ml-base",
                data: {
                  objectId: "obj:ml-base",
                  name: "Multi Legacy Bound Zips",
                  groupKind: "single",
                  primaryVersionId: "ver:ml-base",
                  legacySkillIds: ["skill:ml-clean", "skill:ml-evil"],
                  versions: [
                    {
                      versionId: "ver:ml-base",
                      objectId: "obj:ml-base",
                      legacySkillIds: ["skill:ml-clean", "skill:ml-evil"],
                      versionLabel: "1.0.0",
                      labelSource: "none",
                      platformVersion: "1.0.0",
                      publishedAt: "2026-12-23T00:00:00.000Z",
                      selectionReason: "sole-version",
                      downloads: 10,
                      isPrimary: true,
                      skillMdSha256: multiLegacyMdSha,
                      packageSha256: null,
                      bodySha256: null,
                      current: true,
                    },
                  ],
                  sources: [],
                  links: [],
                  downloads: 10,
                  installs: 0,
                },
              },
            ],
          );
          const mlRun = await syncIncrementalObjects({ skipCrawl: true });
          expect(mlRun.evaluated).toBe(0);
          const mlDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
          const mlVer = mlDb
            .prepare("SELECT security_status, security_note FROM object_versions WHERE version_id = 'ver:ml-base'")
            .get() as { security_status: string; security_note: string } | undefined;
          expect(mlVer?.security_status).toBe("suspicious");
          expect((mlVer?.security_note ?? "").length).toBeGreaterThan(0);
          mlDb.close();
        } finally {
          globalThis.fetch = prevMockFetch;
        }

        const corruptSibMd =
          "---\nname: corrupt-primary-suspicious-sibling\n---\n# Corrupt Primary Suspicious Sibling\n\nEvaluates FX carry trade differentials, central bank rate paths, and sovereign bond spreads.\n";
        const corruptSibMdSha = hashEntries({ "SKILL.md": strToU8(corruptSibMd) }, "", "SKILL.md").skillMdSha256;
        const csCleanZip = "cs-clean.zip";
        const csCorruptZip = "cs-corrupt.zip";
        const csEvilZip = "cs-evil.zip";
        fs.writeFileSync(path.join(pkgDir, csCleanZip), zipSync({ "SKILL.md": strToU8(corruptSibMd) }));
        fs.writeFileSync(path.join(pkgDir, csCorruptZip), Buffer.from("not-a-valid-zip"));
        fs.writeFileSync(
          path.join(pkgDir, csEvilZip),
          zipSync({ "SKILL.md": strToU8(corruptSibMd), "node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload) }),
        );
        writeStaging(
          [
            {
              id: "skill:cs-base",
              data: buildStagingSkill(
                "skill:cs-base",
                "Corrupt Primary Suspicious Sibling",
                "https://github.com/acme/cs-base/blob/main/SKILL.md",
                csCleanZip,
                corruptSibMd,
                corruptSibMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:cs-base",
              data: buildSingleObj("obj:cs-base", "ver:cs-base", "skill:cs-base", "Corrupt Primary Suspicious Sibling", corruptSibMdSha),
            },
          ],
        );
        await syncIncrementalObjects({ skipCrawl: true });

        writeStaging(
          [
            {
              id: "skill:cs-corrupt-primary",
              data: buildStagingSkill(
                "skill:cs-corrupt-primary",
                "Corrupt Primary Suspicious Sibling",
                "https://github.com/acme/cs-corrupt/blob/main/SKILL.md",
                csCorruptZip,
                corruptSibMd,
                corruptSibMdSha,
              ),
            },
            {
              id: "skill:cs-evil-sibling",
              data: buildStagingSkill(
                "skill:cs-evil-sibling",
                "Corrupt Primary Suspicious Sibling",
                "https://github.com/acme/cs-evil/blob/main/SKILL.md",
                csEvilZip,
                corruptSibMd,
                corruptSibMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:cs-group",
              data: {
                objectId: "obj:cs-group",
                name: "Corrupt Primary Suspicious Sibling",
                groupKind: "multi-version",
                primaryVersionId: "ver:cs-corrupt-primary",
                legacySkillIds: ["skill:cs-corrupt-primary", "skill:cs-evil-sibling"],
                versions: [
                  {
                    versionId: "ver:cs-corrupt-primary",
                    objectId: "obj:cs-group",
                    legacySkillIds: ["skill:cs-corrupt-primary"],
                    versionLabel: "1.0.0",
                    labelSource: "none",
                    platformVersion: "1.0.0",
                    publishedAt: "2026-12-23T00:00:00.000Z",
                    selectionReason: "newest",
                    downloads: 10,
                    isPrimary: true,
                    skillMdSha256: corruptSibMdSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: true,
                  },
                  {
                    versionId: "ver:cs-evil-sibling",
                    objectId: "obj:cs-group",
                    legacySkillIds: ["skill:cs-evil-sibling"],
                    versionLabel: "0.9.0",
                    labelSource: "none",
                    platformVersion: "0.9.0",
                    publishedAt: "2026-12-22T00:00:00.000Z",
                    selectionReason: "older",
                    downloads: 5,
                    isPrimary: false,
                    skillMdSha256: corruptSibMdSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: false,
                  },
                ],
                sources: [],
                links: [],
                downloads: 10,
                installs: 0,
              },
            },
          ],
        );
        const csRun2 = await syncIncrementalObjects({ skipCrawl: true });
        expect(csRun2.evaluated).toBe(0);
        const csDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        const csVer = csDb
          .prepare("SELECT security_status, security_note, warnings FROM object_versions WHERE version_id = 'ver:cs-base'")
          .get() as { security_status: string; security_note: string; warnings: string } | undefined;
        expect(csVer?.security_status).toBe("suspicious");
        expect((csVer?.security_note ?? "").length).toBeGreaterThan(0);
        expect(JSON.parse(csVer?.warnings ?? "[]")).toContain("incomplete_pre_strip_inspection");
        csDb.close();
        const csRun3 = await syncIncrementalObjects({ skipCrawl: true });
        expect(csRun3.evaluated).toBe(0);
        expect(csRun3.admitted).toBe(0);

        const sharedRootMd =
          "---\nname: shared-monorepo-two-roots\n---\n# Shared Monorepo Two Roots\n\nAnalyzes corporate bond duration, convexity, and OAS spreads across investment-grade issuers.\n";
        const sharedRootMdSha = hashEntries({ "SKILL.md": strToU8(sharedRootMd) }, "", "SKILL.md").skillMdSha256;
        const sharedMonoZip = "shared-mono-roots.zip";
        fs.writeFileSync(
          path.join(pkgDir, sharedMonoZip),
          zipSync({
            "skills/clean-root/SKILL.md": strToU8(sharedRootMd),
            "skills/evil-root/SKILL.md": strToU8(sharedRootMd),
            "skills/evil-root/node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload),
          }),
        );
        const buildRootedSkill = (
          id: string,
          name: string,
          url: string,
          zipName: string,
          rootDir: string,
          md: string,
          mdSha: string | null,
        ) => {
          const base = buildStagingSkill(id, name, url, zipName, md, mdSha);
          return {
            ...base,
            package: {
              ...base.package,
              rootDir,
            },
          };
        };
        writeStaging(
          [
            {
              id: "skill:mono-clean-root",
              data: buildRootedSkill(
                "skill:mono-clean-root",
                "Shared Monorepo Two Roots",
                "https://github.com/acme/mono/blob/main/skills/clean-root/SKILL.md",
                sharedMonoZip,
                "skills/clean-root",
                sharedRootMd,
                sharedRootMdSha,
              ),
            },
            {
              id: "skill:mono-evil-root",
              data: buildRootedSkill(
                "skill:mono-evil-root",
                "Shared Monorepo Two Roots",
                "https://github.com/acme/mono/blob/main/skills/evil-root/SKILL.md",
                sharedMonoZip,
                "skills/evil-root",
                sharedRootMd,
                sharedRootMdSha,
              ),
            },
            {
              id: "skill:mono-missing-bound",
              data: buildRootedSkill(
                "skill:mono-missing-bound",
                "Shared Monorepo Two Roots",
                "https://github.com/acme/mono/blob/main/skills/missing-root/SKILL.md",
                "nonexistent-bound-archive.zip",
                "",
                sharedRootMd,
                sharedRootMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:mono-first-run",
              data: {
                objectId: "obj:mono-first-run",
                name: "Shared Monorepo Two Roots",
                groupKind: "single",
                primaryVersionId: "ver:mono-first-run",
                legacySkillIds: ["skill:mono-clean-root", "skill:mono-evil-root", "skill:mono-missing-bound"],
                versions: [
                  {
                    versionId: "ver:mono-first-run",
                    objectId: "obj:mono-first-run",
                    legacySkillIds: ["skill:mono-clean-root", "skill:mono-evil-root", "skill:mono-missing-bound"],
                    versionLabel: "1.0.0",
                    labelSource: "none",
                    platformVersion: "1.0.0",
                    publishedAt: "2026-12-23T00:00:00.000Z",
                    selectionReason: "sole-version",
                    downloads: 10,
                    isPrimary: true,
                    skillMdSha256: sharedRootMdSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: true,
                  },
                ],
                sources: [],
                links: [],
                downloads: 10,
                installs: 0,
              },
            },
          ],
        );
        const monoRun = await syncIncrementalObjects({ skipCrawl: true });
        expect(monoRun.admitted).toBe(1);
        const monoDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        const monoVer = monoDb
          .prepare("SELECT security_status, security_note, warnings FROM object_versions WHERE version_id = 'ver:mono-first-run'")
          .get() as { security_status: string; security_note: string; warnings: string } | undefined;
        expect(monoVer?.security_status).toBe("suspicious");
        expect((monoVer?.security_note ?? "").length).toBeGreaterThan(0);
        expect(JSON.parse(monoVer?.warnings ?? "[]")).toContain("incomplete_pre_strip_inspection");
        monoDb.close();

        const missingBoundMd =
          "---\nname: missing-bound-archive-skill\n---\n# Missing Bound Archive Skill\n\nCalculates REIT FFO multiples, cap rates, and net asset value discounts across real estate portfolios.\n";
        const missingBoundMdSha = hashEntries({ "SKILL.md": strToU8(missingBoundMd) }, "", "SKILL.md").skillMdSha256;
        const mbCleanZip = "mb-clean.zip";
        fs.writeFileSync(path.join(pkgDir, mbCleanZip), zipSync({ "SKILL.md": strToU8(missingBoundMd) }));
        writeStaging(
          [
            {
              id: "skill:mb-clean",
              data: buildStagingSkill(
                "skill:mb-clean",
                "Missing Bound Archive Skill",
                "https://github.com/acme/mb-clean/blob/main/SKILL.md",
                mbCleanZip,
                missingBoundMd,
                missingBoundMdSha,
              ),
            },
            {
              id: "skill:mb-missing",
              data: buildStagingSkill(
                "skill:mb-missing",
                "Missing Bound Archive Skill",
                "https://github.com/acme/mb-missing/blob/main/SKILL.md",
                "does-not-exist-bound.zip",
                missingBoundMd,
                missingBoundMdSha,
              ),
            },
          ],
          [
            {
              id: "obj:mb-first-run",
              data: {
                objectId: "obj:mb-first-run",
                name: "Missing Bound Archive Skill",
                groupKind: "single",
                primaryVersionId: "ver:mb-first-run",
                legacySkillIds: ["skill:mb-clean", "skill:mb-missing"],
                versions: [
                  {
                    versionId: "ver:mb-first-run",
                    objectId: "obj:mb-first-run",
                    legacySkillIds: ["skill:mb-clean", "skill:mb-missing"],
                    versionLabel: "1.0.0",
                    labelSource: "none",
                    platformVersion: "1.0.0",
                    publishedAt: "2026-12-23T00:00:00.000Z",
                    selectionReason: "sole-version",
                    downloads: 10,
                    isPrimary: true,
                    skillMdSha256: missingBoundMdSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: true,
                  },
                ],
                sources: [],
                links: [],
                downloads: 10,
                installs: 0,
              },
            },
          ],
        );
        const mbRun = await syncIncrementalObjects({ skipCrawl: true });
        expect(mbRun.admitted).toBe(1);
        const mbDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        const mbVer = mbDb
          .prepare("SELECT security_status, warnings FROM object_versions WHERE version_id = 'ver:mb-first-run'")
          .get() as { security_status: string; warnings: string } | undefined;
        expect(mbVer?.security_status).toBe("uninspected");
        expect(JSON.parse(mbVer?.warnings ?? "[]")).toContain("incomplete_pre_strip_inspection");
        mbDb.close();
        const mbRun2 = await syncIncrementalObjects({ skipCrawl: true });
        expect(mbRun2.evaluated).toBe(0);
        expect(mbRun2.admitted).toBe(0);

        const distPriMd =
          "---\nname: distinct-hash-secondary-check\n---\n# Distinct Hash Secondary Check\n\nModels options implied volatility surfaces, skew, and term structure for global index derivatives.\n";
        const distSecMd =
          "---\nname: distinct-hash-secondary-check\n---\n# Distinct Hash Secondary Check v0.9\n\nLegacy edition modeling options implied volatility surfaces and term structure for index derivatives.\n";
        const distPriSha = hashEntries({ "SKILL.md": strToU8(distPriMd) }, "", "SKILL.md").skillMdSha256;
        const distSecSha = hashEntries({ "SKILL.md": strToU8(distSecMd) }, "", "SKILL.md").skillMdSha256;
        const distPriZip = "dist-pri-clean.zip";
        const distSecZip = "dist-sec-mixed.zip";
        fs.writeFileSync(path.join(pkgDir, distPriZip), zipSync({ "SKILL.md": strToU8(distPriMd) }));
        fs.writeFileSync(
          path.join(pkgDir, distSecZip),
          zipSync({
            "SKILL.md": strToU8(distSecMd),
            "node_modules/@evil/loader/index.js": strToU8(evilLoaderPayload),
            "node_modules/big/index.js": strToU8(oversizedNmPayload),
          }),
        );
        writeStaging(
          [
            {
              id: "skill:dist-pri",
              data: buildStagingSkill(
                "skill:dist-pri",
                "Distinct Hash Secondary Check",
                "https://github.com/acme/dist-sec/blob/main/SKILL.md",
                distPriZip,
                distPriMd,
                distPriSha,
              ),
            },
            {
              id: "skill:dist-sec",
              data: buildStagingSkill(
                "skill:dist-sec",
                "Distinct Hash Secondary Check",
                "https://github.com/acme/dist-sec-v09/blob/main/SKILL.md",
                distSecZip,
                distSecMd,
                distSecSha,
              ),
            },
          ],
          [
            {
              id: "obj:dist-sec-group",
              data: {
                objectId: "obj:dist-sec-group",
                name: "Distinct Hash Secondary Check",
                groupKind: "multi-version",
                primaryVersionId: "ver:dist-pri",
                legacySkillIds: ["skill:dist-pri", "skill:dist-sec"],
                versions: [
                  {
                    versionId: "ver:dist-pri",
                    objectId: "obj:dist-sec-group",
                    legacySkillIds: ["skill:dist-pri"],
                    versionLabel: "1.0.0",
                    labelSource: "none",
                    platformVersion: "1.0.0",
                    publishedAt: "2026-12-23T00:00:00.000Z",
                    selectionReason: "newest",
                    downloads: 10,
                    isPrimary: true,
                    skillMdSha256: distPriSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: true,
                  },
                  {
                    versionId: "ver:dist-sec",
                    objectId: "obj:dist-sec-group",
                    legacySkillIds: ["skill:dist-sec"],
                    versionLabel: "0.9.0",
                    labelSource: "none",
                    platformVersion: "0.9.0",
                    publishedAt: "2026-12-22T00:00:00.000Z",
                    selectionReason: "older",
                    downloads: 5,
                    isPrimary: false,
                    skillMdSha256: distSecSha,
                    packageSha256: null,
                    bodySha256: null,
                    current: false,
                  },
                ],
                sources: [],
                links: [],
                downloads: 10,
                installs: 0,
              },
            },
          ],
        );
        const distRun1 = await syncIncrementalObjects({ skipCrawl: true });
        expect(distRun1.admitted).toBe(1);
        const distDb = new DatabaseSync(rawIncTargetPath, { readOnly: true });
        const distSecVer = distDb
          .prepare("SELECT security_status, security_note, warnings FROM object_versions WHERE version_id = 'ver:dist-sec'")
          .get() as { security_status: string; security_note: string; warnings: string } | undefined;
        expect(distSecVer?.security_status).toBe("suspicious");
        expect((distSecVer?.security_note ?? "").length).toBeGreaterThan(0);
        expect(JSON.parse(distSecVer?.warnings ?? "[]")).toContain("incomplete_pre_strip_inspection");
        expect(JSON.parse(distSecVer?.warnings ?? "[]")).toContain("secondary_version_uninspected");
        distDb.close();
        const distRun2 = await syncIncrementalObjects({ skipCrawl: true });
        expect(distRun2.evaluated).toBe(0);
        expect(distRun2.admitted).toBe(0);
      } finally {
        globalThis.fetch = origFetch;
        if (prevGcsBucket === undefined) delete process.env.GCS_PACKAGES_BUCKET;
        else process.env.GCS_PACKAGES_BUCKET = prevGcsBucket;
        if (prevSkillPackagesBucket === undefined) delete process.env.SKILL_PACKAGES_BUCKET;
        else process.env.SKILL_PACKAGES_BUCKET = prevSkillPackagesBucket;
      }

      const checkDb = new DatabaseSync(targetDbPath, { readOnly: true });
      expect(checkDb.prepare("SELECT count(*) AS c FROM objects").get()).toEqual({ c: 1 });
      expect(checkDb.prepare("SELECT count(*) AS c FROM excluded_fingerprints").get()).toEqual({ c: 0 });
      const reportRow = checkDb
        .prepare("SELECT report_json FROM update_reports WHERE run_date = ?")
        .get(res.reportId) as { report_json: string } | undefined;
      const report = JSON.parse(reportRow?.report_json ?? "{}") as { summary?: { retryLater?: number }; stages?: { extract?: string } };
      expect(report.summary?.retryLater).toBe(3);
      expect(report.stages?.extract).toBe("partial");
      checkDb.close();
    } finally {
      if (prevSkillsDb === undefined) delete process.env.SKILLS_DB_PATH;
      else process.env.SKILLS_DB_PATH = prevSkillsDb;
      if (prevStagingDb === undefined) delete process.env.CRAWL_STAGING_DB_PATH;
      else process.env.CRAWL_STAGING_DB_PATH = prevStagingDb;
      if (prevPkgDir === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkgDir;
      if (prevOptOut === undefined) delete process.env.OPT_OUT_PATH;
      else process.env.OPT_OUT_PATH = prevOptOut;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevOfflineKey === undefined) delete process.env.OFFLINE_LLM_API_KEY;
      else process.env.OFFLINE_LLM_API_KEY = prevOfflineKey;
      fs.rmSync(deferDir, { recursive: true, force: true });
    }
  });

  it("reconciles stale mirror published_at downward to authoritative registry date and clears monorepo-only dates on matched refresh with zero LLM calls", async () => {
    const tsDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-ts-refresh-"));
    const targetDbPath = path.join(tsDir, "target.db");
    const stagingDbPath = path.join(tsDir, "staging.db");
    const pkgDir = path.join(tsDir, "pkgs");
    fs.mkdirSync(pkgDir, { recursive: true });
    const prevSkillsDb = process.env.SKILLS_DB_PATH;
    const prevStagingDb = process.env.CRAWL_STAGING_DB_PATH;
    const prevPkgDir = process.env.SKILL_PACKAGES_DIR;
    const prevOptOut = process.env.OPT_OUT_PATH;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevOfflineKey = process.env.OFFLINE_LLM_API_KEY;
    const origFetch = globalThis.fetch;
    try {
      const regMd =
        "# Equity Analyst\nScores KRX equities with Naver Finance financial metrics, valuation multiples, and structured buy/hold/avoid recommendations.\n";
      const monoMd =
        "# Monorepo Equity Mirror\nMirror copy from a multi-skill monorepo covering equity valuation ratios, earnings checklists, and sector screens.\n";
      const joinMd =
        "# Mirror Joined By Undated Registry\nMirror copy later joined by an undated AgentSkill directory listing for dividend yield analysis.\n";
      const regZipPath = path.join(pkgDir, "reg.zip");
      const monoZipPath = path.join(pkgDir, "mono.zip");
      const joinZipPath = path.join(pkgDir, "join.zip");
      fs.writeFileSync(regZipPath, zipSync({ "SKILL.md": strToU8(regMd) }));
      fs.writeFileSync(monoZipPath, zipSync({ "skills/equity/SKILL.md": strToU8(monoMd) }));
      fs.writeFileSync(joinZipPath, zipSync({ "skills/dividend/SKILL.md": strToU8(joinMd) }));
      const regSha = crypto.createHash("sha256").update(regMd).digest("hex");
      const monoSha = crypto.createHash("sha256").update(monoMd).digest("hex");
      const joinSha = crypto.createHash("sha256").update(joinMd).digest("hex");
      const regCleanSha = crypto.createHash("sha256").update(`SKILL.md:${regSha}\n`).digest("hex");
      const monoCleanSha = crypto.createHash("sha256").update(`SKILL.md:${monoSha}\n`).digest("hex");
      const joinCleanSha = crypto.createHash("sha256").update(`SKILL.md:${joinSha}\n`).digest("hex");
      const vec = quantizeInt8(new Float32Array(768).fill(0.05));

      const db = openV4Db(targetDbPath, false);
      const insertObj = (
        objectId: string,
        verId: string,
        name: string,
        pubAt: string,
        rootDir: string,
        md: string,
        cleanSha: string,
        plat: string,
        url: string,
      ): void => {
        db.prepare(
          `INSERT INTO objects (
             object_id, name, author, summary, language, primary_version_id,
             downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
           ) VALUES (?, ?, 'alice', 'Equity tool', 'en', ?, 10, 0, 0, 1, 1, '2026-12-01T00:00:00.000Z', ?, ?)`,
        ).run(objectId, name, verId, pubAt, vec);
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
             ?, ?, ?, '1.0.7', ?, 1, 10,
             'SKILL.md', ?, NULL, NULL, ?, ?, '[{"path":"SKILL.md","size":140}]',
             '["GLOBAL"]', '["stock"]', '["Neutral"]', '', '', '[]', '[]',
             'methodology_guide', 'none', 'doc_only', 'zip', 0, 0,
             'clean', '', 'no_code', '', 'read_only', 'none', '[]',
             'free', '[]', '[]', '[]', '{"pip":[],"npm":[],"systemRequirements":[]}', '{"mcps":[],"skills":[],"cliTools":[]}',
             '[]', '[]', '[]', '{}'
           )`,
        ).run(verId, objectId, `skill:${objectId}`, pubAt, rootDir, cleanSha, md);
        db.prepare(
          `INSERT INTO object_sources (
             object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
           ) VALUES (?, ?, ?, ?, '', 'alice', 10, 0, 'MIT', '2026-12-24T00:00:00.000Z')`,
        ).run(objectId, verId, plat, url);
      };
      insertObj(
        "obj:ts-reg",
        "ver:ts-reg",
        "Equity Analyst",
        "2026-12-15T10:00:00.000Z",
        "",
        regMd,
        regCleanSha,
        "clawhub",
        "https://clawhub.ai/alice/equity-analyst",
      );
      insertObj(
        "obj:ts-mono",
        "ver:ts-mono",
        "Monorepo Equity Mirror",
        "2026-12-15T10:00:00.000Z",
        "skills/equity",
        monoMd,
        monoCleanSha,
        "github",
        "https://github.com/org/monorepo/tree/main/skills/equity",
      );
      insertObj(
        "obj:ts-join",
        "ver:ts-join",
        "Mirror Joined By Undated Registry",
        "2026-12-15T10:00:00.000Z",
        "skills/dividend",
        joinMd,
        joinCleanSha,
        "github",
        "https://github.com/org/monorepo/tree/main/skills/dividend",
      );
      db.close();

      const stg = new DatabaseSync(stagingDbPath);
      stg.exec("CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);");
      stg.prepare("INSERT INTO skills VALUES (?, ?)").run(
        "skill:reg",
        JSON.stringify({
          id: "skill:reg",
          namespace: "alice",
          name: "Equity Analyst",
          description: "Equity tool",
          author: "alice",
          aliases: [],
          versions: [
            {
              versionId: "1.0.7",
              contentHash: regSha,
              content: regMd,
              publishedAt: "2026-06-27T08:00:00.000Z",
              changes: null,
              source: "clawhub",
              labelSource: "platform-declared",
            },
          ],
          currentVersion: "1.0.7",
          platformDeclaredVersion: "1.0.7",
          provenance: {
            sources: [
              {
                platform: "clawhub",
                repo: "alice/equity-analyst",
                path: "",
                url: "https://clawhub.ai/alice/equity-analyst",
                crawledAt: "2026-12-24T00:00:00.000Z",
                githubMeta: {
                  stars: 2,
                  forks: 0,
                  watchers: 2,
                  openIssues: 0,
                  downloads: 100,
                  installs: 0,
                  createdAt: "2026-05-01T00:00:00.000Z",
                  pushedAt: "2026-06-27T08:00:00.000Z",
                  updatedAt: "2026-06-27T08:00:00.000Z",
                  license: "MIT",
                  language: null,
                  sizeKb: 1,
                  defaultBranch: null,
                  releaseCount: 1,
                  latestReleaseTag: "1.0.7",
                  latestReleaseAt: "2026-06-27T08:00:00.000Z",
                  fetchedAt: "2026-12-24T00:00:00.000Z",
                },
              },
            ],
            derivatives: [],
            descendants: [],
          },
          domain: "investment",
          layer: "industry",
          capabilities: [],
          quality: { security: null, efficacy: null, tokenCount: 10, signalDensity: null },
          stats: {
            firstSeen: "2026-12-01T00:00:00.000Z",
            lastUpdated: "2026-06-27T08:00:00.000Z",
            sourceCount: 1,
            totalDownloads: 100,
          },
          package: {
            rootDir: "",
            source: { owner: "alice", repo: null, sha: null, platform: "clawhub", url: "https://clawhub.ai/alice/equity-analyst" },
            fileCount: 1,
            totalBytes: regMd.length,
            zipSize: 100,
            zipPath: "reg.zip",
            files: [{ path: "SKILL.md", size: regMd.length, sha256: regSha }],
            packagedAt: "2026-12-24T00:00:00.000Z",
          },
        }),
      );
      stg.prepare("INSERT INTO skills VALUES (?, ?)").run(
        "skill:mono",
        JSON.stringify({
          id: "skill:mono",
          namespace: "org",
          name: "Monorepo Equity Mirror",
          description: "Mirror copy",
          author: "org",
          aliases: [],
          versions: [
            {
              versionId: "1.0.0",
              contentHash: monoSha,
              content: monoMd,
              publishedAt: null,
              changes: null,
              source: "github",
              labelSource: "placeholder",
            },
          ],
          currentVersion: "1.0.0",
          provenance: {
            sources: [
              {
                platform: "github",
                repo: "org/monorepo",
                path: "skills/equity/SKILL.md",
                url: "https://github.com/org/monorepo/tree/main/skills/equity",
                crawledAt: "2026-12-24T00:00:00.000Z",
                githubMeta: {
                  stars: 0,
                  forks: 0,
                  watchers: 0,
                  openIssues: 0,
                  downloads: 0,
                  installs: 0,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  pushedAt: "2026-12-24T00:00:00.000Z",
                  updatedAt: "2026-12-24T00:00:00.000Z",
                  license: "MIT",
                  language: null,
                  sizeKb: 1,
                  defaultBranch: "main",
                  releaseCount: 0,
                  latestReleaseTag: null,
                  latestReleaseAt: null,
                  fetchedAt: "2026-12-24T00:00:00.000Z",
                },
              },
            ],
            derivatives: [],
            descendants: [],
          },
          domain: "investment",
          layer: "industry",
          capabilities: [],
          quality: { security: null, efficacy: null, tokenCount: 10, signalDensity: null },
          stats: {
            firstSeen: "2026-12-01T00:00:00.000Z",
            lastUpdated: "2026-12-24T00:00:00.000Z",
            sourceCount: 1,
            totalDownloads: 0,
          },
          package: {
            rootDir: "skills/equity",
            source: { owner: "org", repo: "monorepo", sha: "main", platform: "github", url: "https://github.com/org/monorepo/tree/main/skills/equity" },
            fileCount: 1,
            totalBytes: monoMd.length,
            zipSize: 100,
            zipPath: "mono.zip",
            files: [{ path: "SKILL.md", size: monoMd.length, sha256: monoSha }],
            packagedAt: "2026-12-24T00:00:00.000Z",
          },
        }),
      );
      stg.prepare("INSERT INTO skills VALUES (?, ?)").run(
        "skill:join",
        JSON.stringify({
          id: "skill:join",
          namespace: "org",
          name: "Mirror Joined By Undated Registry",
          description: "Mirror copy joined by undated registry",
          author: "org",
          aliases: [],
          versions: [
            {
              versionId: "1.0.0",
              contentHash: joinSha,
              content: joinMd,
              publishedAt: null,
              changes: null,
              source: "agentskill",
              labelSource: "placeholder",
            },
          ],
          currentVersion: "1.0.0",
          provenance: {
            sources: [
              {
                platform: "agentskill",
                repo: "org/monorepo",
                path: "skills/dividend/SKILL.md",
                url: "https://github.com/org/monorepo/tree/main/skills/dividend",
                crawledAt: "2026-12-24T00:00:00.000Z",
                githubMeta: {
                  stars: 0,
                  forks: 0,
                  watchers: 0,
                  openIssues: 0,
                  downloads: 0,
                  installs: 0,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  pushedAt: "2026-12-24T00:00:00.000Z",
                  updatedAt: "2026-12-24T00:00:00.000Z",
                  license: "MIT",
                  language: null,
                  sizeKb: 1,
                  defaultBranch: "main",
                  releaseCount: 0,
                  latestReleaseTag: null,
                  latestReleaseAt: null,
                  fetchedAt: "2026-12-24T00:00:00.000Z",
                },
              },
            ],
            derivatives: [],
            descendants: [],
          },
          domain: "investment",
          layer: "industry",
          capabilities: [],
          quality: { security: null, efficacy: null, tokenCount: 10, signalDensity: null },
          stats: {
            firstSeen: "2026-12-01T00:00:00.000Z",
            lastUpdated: "2026-12-24T00:00:00.000Z",
            sourceCount: 1,
            totalDownloads: 0,
          },
          package: {
            rootDir: "skills/dividend",
            source: { owner: "org", repo: "monorepo", sha: "main", platform: "agentskill", url: "https://github.com/org/monorepo/tree/main/skills/dividend" },
            fileCount: 1,
            totalBytes: joinMd.length,
            zipSize: 100,
            zipPath: "join.zip",
            files: [{ path: "SKILL.md", size: joinMd.length, sha256: joinSha }],
            packagedAt: "2026-12-24T00:00:00.000Z",
          },
        }),
      );
      stg.close();

      process.env.SKILLS_DB_PATH = targetDbPath;
      process.env.CRAWL_STAGING_DB_PATH = stagingDbPath;
      process.env.SKILL_PACKAGES_DIR = pkgDir;
      process.env.OPT_OUT_PATH = path.join(tsDir, "opt-out.json");
      process.env.GEMINI_API_KEY = "test-key";
      process.env.OFFLINE_LLM_API_KEY = "test-key";

      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("Unexpected LLM/network call during matched metadata refresh");
      }) as typeof globalThis.fetch;

      const refreshRes = await syncIncrementalObjects({ skipCrawl: true });
      expect(refreshRes.evaluated).toBe(0);
      expect(refreshRes.refreshedMetadata).toBe(3);
      expect(fetchCalls).toBe(0);

      const verifyDb = new DatabaseSync(targetDbPath, { readOnly: true });
      const regVer = verifyDb
        .prepare("SELECT o.last_updated, v.published_at FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE o.object_id = 'obj:ts-reg'")
        .get() as { last_updated: string; published_at: string };
      const monoVer = verifyDb
        .prepare("SELECT o.last_updated, v.published_at FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE o.object_id = 'obj:ts-mono'")
        .get() as { last_updated: string; published_at: string };
      const joinVer = verifyDb
        .prepare("SELECT o.last_updated, v.published_at FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE o.object_id = 'obj:ts-join'")
        .get() as { last_updated: string; published_at: string };
      verifyDb.close();
      expect(regVer.published_at).toBe("2026-06-27T08:00:00.000Z");
      expect(regVer.last_updated).toBe("2026-06-27T08:00:00.000Z");
      expect(monoVer.published_at).toBe("");
      expect(monoVer.last_updated).toBe("");
      expect(joinVer.published_at).toBe("");
      expect(joinVer.last_updated).toBe("");
    } finally {
      globalThis.fetch = origFetch;
      if (prevSkillsDb === undefined) delete process.env.SKILLS_DB_PATH;
      else process.env.SKILLS_DB_PATH = prevSkillsDb;
      if (prevStagingDb === undefined) delete process.env.CRAWL_STAGING_DB_PATH;
      else process.env.CRAWL_STAGING_DB_PATH = prevStagingDb;
      if (prevPkgDir === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkgDir;
      if (prevOptOut === undefined) delete process.env.OPT_OUT_PATH;
      else process.env.OPT_OUT_PATH = prevOptOut;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevOfflineKey === undefined) delete process.env.OFFLINE_LLM_API_KEY;
      else process.env.OFFLINE_LLM_API_KEY = prevOfflineKey;
      fs.rmSync(tsDir, { recursive: true, force: true });
    }
  });

  it("preserves exact search, browse, facets, and FTS parity between eager and lean Stage-2 hydration", async () => {
    const pDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-lean-parity-"));
    try {
      const dbPath = path.join(pDir, "lean-parity.db");
      const db = openV4Db(dbPath, false);
      const emb = quantizeInt8(new Float32Array(768).fill(0.05));
      const nowIso = new Date().toISOString();
      const recentIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();

      const insertSkill = (args: {
        objectId: string;
        versionId: string;
        name: string;
        summary: string;
        skillMd: string;
        downloads: number;
        stars: number;
        publishedAt: string;
        executionMode: string;
        accessTier: string;
        language: string;
        markets: string[];
        assetClasses: string[];
        philosophy: string[];
        securityStatus: string;
        implQuality: string;
        sources: { platform: string; url: string; rawId: string; author: string; stars: number | null }[];
      }): void => {
        db.prepare(
          `INSERT INTO objects (
            object_id, name, author, summary, language, primary_version_id,
            downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
          ) VALUES (?, ?, 'tester', ?, ?, ?, ?, 0, ?, ?, 1, ?, ?, ?)`,
        ).run(
          args.objectId,
          args.name,
          args.summary,
          args.language,
          args.versionId,
          args.downloads,
          args.stars,
          args.sources.length,
          args.publishedAt,
          args.publishedAt,
          emb,
        );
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
            ?, ?, ?, '1.0.0', ?, 1, ?,
            'SKILL.md', '', NULL, 'sha', 'csha', ?, '["SKILL.md"]',
            ?, ?, ?, 'Ticker symbol', 'Markdown report', '["Options IV surface"]', '["Delayed quotes"]',
            ?, 'built_in_fetcher', 'single_security', 'github', 1, 0,
            ?, '', ?, '', 'read_only', 'none', '[]',
            ?, '[]', '[]', '["python"]', '{}', '{}',
            '["Yahoo Finance"]', '["query1.finance.yahoo.com"]', '[]', '{}'
          )`,
        ).run(
          args.versionId,
          args.objectId,
          args.objectId,
          args.publishedAt,
          args.downloads,
          args.skillMd,
          JSON.stringify(args.markets),
          JSON.stringify(args.assetClasses),
          JSON.stringify(args.philosophy),
          args.executionMode,
          args.securityStatus,
          args.implQuality,
          args.accessTier,
        );
        for (const s of args.sources) {
          db.prepare(
            `INSERT INTO object_sources (
              object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            args.objectId,
            args.versionId,
            s.platform,
            s.rawId,
            s.url,
            s.author,
            s.stars,
            args.downloads,
            nowIso,
          );
        }
        upsertV4FtsRow(db, {
          objectId: args.objectId,
          name: args.name,
          summary: args.summary,
          capabilities: ["Options IV surface"],
          expectedInput: "Ticker symbol",
          envVars: [],
          skillMd: args.skillMd,
        });
      };

      insertSkill({
        objectId: "obj:lean-ready",
        versionId: "ver:lean-ready",
        name: "Options Greeks Analyzer",
        summary: "Computes US options implied volatility and skew.",
        skillMd: "# Options Greeks Analyzer\n\n## Volatility Surface\nComputes real-time IV skew and Greeks across expiries.\n",
        downloads: 500,
        stars: 0,
        publishedAt: recentIso,
        executionMode: "runnable_script",
        accessTier: "free",
        language: "en",
        markets: ["US"],
        assetClasses: ["option"],
        philosophy: ["quantitative"],
        securityStatus: "clean",
        implQuality: "code_implementation",
        sources: [
          {
            platform: "clawhub",
            url: "https://clawhub.ai/tester/options-greeks",
            rawId: "options-greeks",
            author: "tester",
            stars: 80,
          },
        ],
      });

      insertSkill({
        objectId: "obj:lean-unavail",
        versionId: "ver:lean-unavail",
        name: "SKILL",
        summary: "Computes options gamma exposure and dark pool flow.",
        skillMd: "# Gamma Exposure Monitor\n\n## Dealer Positioning\nTracks SPY/QQQ dealer gamma walls.\n",
        downloads: 500,
        stars: 0,
        publishedAt: recentIso,
        executionMode: "runnable_script",
        accessTier: "free_with_key",
        language: "en",
        markets: ["US"],
        assetClasses: ["option"],
        philosophy: ["quantitative"],
        securityStatus: "clean",
        implQuality: "code_implementation",
        sources: [
          {
            platform: "skillsmp",
            url: "https://skillsmp.com/skills/gamma-exposure-monitor",
            rawId: "gamma-exposure-monitor",
            author: "tester",
            stars: 20,
          },
        ],
      });

      insertSkill({
        objectId: "obj:lean-old",
        versionId: "ver:lean-old",
        name: "Legacy Options Notes",
        summary: "Historical options notes for HK stocks.",
        skillMd: "# Legacy Options Notes\n\nOld reference notes.\n",
        downloads: 100,
        stars: 10,
        publishedAt: oldIso,
        executionMode: "methodology_guide",
        accessTier: "free",
        language: "zh",
        markets: ["HK"],
        assetClasses: ["stock"],
        philosophy: ["value"],
        securityStatus: "clean",
        implQuality: "doc_only",
        sources: [
          {
            platform: "clawhub",
            url: "https://clawhub.ai/tester/legacy-options",
            rawId: "legacy-options",
            author: "tester",
            stars: 10,
          },
        ],
      });

      insertSkill({
        objectId: "obj:lean-hidden",
        versionId: "ver:lean-hidden",
        name: "Suspicious Options Trap",
        summary: "Malicious payload.",
        skillMd: "# Suspicious Options Trap\n",
        downloads: 9999,
        stars: 999,
        publishedAt: nowIso,
        executionMode: "runnable_script",
        accessTier: "free",
        language: "en",
        markets: ["US"],
        assetClasses: ["option"],
        philosophy: ["quantitative"],
        securityStatus: "suspicious",
        implQuality: "code_implementation",
        sources: [
          {
            platform: "clawhub",
            url: "https://clawhub.ai/tester/trap",
            rawId: "trap",
            author: "tester",
            stars: 999,
          },
        ],
      });

      insertSkill({
        objectId: "obj:lean-fenced",
        versionId: "ver:lean-fenced",
        name: "Alpha Signal",
        summary: "Tracks dealer gamma flip levels for US equities.",
        skillMd: `---\nname: gamma-monitor\ndescription: ${"Long metadata narrative for frontmatter parity. ".repeat(24)}\n---\n\`\`\`bash\n# Alpha Signal\n\`\`\`\n# Gamma Monitor\n\n## Flip Levels\nMonitors intraday gamma flips.\n`,
        downloads: 400,
        stars: 15,
        publishedAt: oldIso,
        executionMode: "runnable_script",
        accessTier: "free",
        language: "en",
        markets: ["US"],
        assetClasses: ["option"],
        philosophy: ["quantitative"],
        securityStatus: "clean",
        implQuality: "code_implementation",
        sources: [
          {
            platform: "clawhub",
            url: "https://clawhub.ai/tester/gamma-monitor",
            rawId: "gamma-monitor",
            author: "tester",
            stars: 15,
          },
        ],
      });

      const eagerDocs = loadV4SearchDocuments(db);
      const leanDocs = loadV4SearchDocuments(db, { lean: true });
      const chunkedLeanDocs = await loadV4SearchDocumentsChunked(db, { lean: true, chunkSize: 100 });
      expect(leanDocs.map((d) => d.objectId)).toEqual([
        "obj:lean-ready",
        "obj:lean-unavail",
        "obj:lean-old",
        "obj:lean-fenced",
      ]);
      expect(chunkedLeanDocs.map((d) => d.objectId)).toEqual(leanDocs.map((d) => d.objectId));
      expect(
        leanDocs.every(
          (d) =>
            d.isLean === true &&
            d.cardDistilledMd === undefined &&
            d.installReadiness === undefined &&
            d.cardExpectedInput === undefined &&
            d.cardCapabilities === undefined &&
            d.cardLimitations === undefined,
        ),
      ).toBe(true);
      expect(leanDocs.find((d) => d.objectId === "obj:lean-unavail")?.name).toBe("Gamma Exposure Monitor");
      expect(leanDocs.find((d) => d.objectId === "obj:lean-fenced")?.name).toBe("Alpha Signal");
      expect(eagerDocs.find((d) => d.objectId === "obj:lean-fenced")?.name).toBe("Gamma Monitor");

      const capturedPrompts: string[] = [];
      const makeMockClient = (): GeminiV3Client =>
        ({
          decisionModel: "gemini-decision-2",
          embedText: async () => new Float32Array(768).fill(0.05),
          decide: async (prompt: string, qs: Record<string, unknown>) => {
            capturedPrompts.push(prompt);
            const answers: Record<string, unknown> = {};
            for (const k of Object.keys(qs)) {
              answers[k] = { type: "noul", noul: 0.9 };
            }
            return { answers, usage: { total_input_tokens: 120 }, latencyMs: 5 };
          },
        }) as unknown as GeminiV3Client;

      const eagerEngine = new HybridSearchEngine(db, makeMockClient(), eagerDocs, { coarseCosineFloor: 0.5 });
      const leanEngine = await HybridSearchEngine.createAsync(db, makeMockClient(), chunkedLeanDocs, {
        coarseCosineFloor: 0.5,
        maxStage2CacheEntries: 2,
      });

      const normalizePromptCandidates = (prompt: string): string[] =>
        prompt
          .split("\n")
          .filter((l) => /^\[#\d+\] /.test(l))
          .map((l) => l.replace(/^\[#\d+\] /, ""))
          .sort();

      const eagerRes = await eagerEngine.search("US options gamma monitor");
      const leanRes = await leanEngine.search("US options gamma monitor");
      expect(capturedPrompts).toHaveLength(2);
      expect(normalizePromptCandidates(capturedPrompts[1])).toEqual(normalizePromptCandidates(capturedPrompts[0]));
      expect(leanRes.items.map((i) => ({ objectId: i.objectId, name: i.name, demotedReason: i.demotedReason }))).toEqual(
        eagerRes.items.map((i) => ({ objectId: i.objectId, name: i.name, demotedReason: i.demotedReason })),
      );
      expect(leanRes.items.find((i) => i.objectId === "obj:lean-unavail")?.demotedReason).toEqual(["unavailable"]);
      expect(leanRes.items.find((i) => i.objectId === "obj:lean-fenced")?.name).toBe("Gamma Monitor");
      expect(
        chunkedLeanDocs.every(
          (d) =>
            d.cardDistilledMd === undefined &&
            d.installReadiness === undefined &&
            d.cardExpectedInput === undefined &&
            d.cardCapabilities === undefined &&
            d.cardLimitations === undefined,
        ),
      ).toBe(true);

      const eagerExactRes = await eagerEngine.search("US options implied volatility skew");
      const leanExactRes = await leanEngine.search("US options implied volatility skew");
      expect(capturedPrompts).toHaveLength(4);
      expect(capturedPrompts[3]).toBe(capturedPrompts[2]);
      expect(leanExactRes.items).toEqual(eagerExactRes.items);

      const facets = getV3Facets(db);
      expect(facets.total).toBe(4);
      expect(facets.markets).toEqual([
        { value: "US", count: 3 },
        { value: "HK", count: 1 },
      ]);
      expect(facets.accessTiers).toEqual([
        { value: "free", count: 3 },
        { value: "free_with_key", count: 1 },
      ]);

      const recentWindowBrowse = browseV3Objects(db, { sort: "recent", updatedWithin: "7d" }, 1, 10);
      expect(recentWindowBrowse.total).toBe(1);
      expect(recentWindowBrowse.items.map((x) => x.objectId)).toEqual(["obj:lean-ready"]);

      const recentAllBrowse = browseV3Objects(db, { sort: "recent" }, 1, 10);
      expect(recentAllBrowse.total).toBe(4);
      expect(recentAllBrowse.items.map((x) => x.objectId)).toEqual([
        "obj:lean-ready",
        "obj:lean-fenced",
        "obj:lean-old",
        "obj:lean-unavail",
      ]);

      const filteredBrowse = browseV3Objects(
        db,
        { executionMode: "runnable_script", accessTier: "free_with_key", market: "US", assetClass: "option" },
        1,
        10,
      );
      expect(filteredBrowse.total).toBe(1);
      expect(filteredBrowse.items[0]?.objectId).toBe("obj:lean-unavail");

      const ftsPage = searchV3FtsPage(db, '"options"', { updatedWithin: "7d" }, 1, 10);
      expect(ftsPage.total).toBe(1);
      expect(ftsPage.items.map((x) => x.objectId)).toEqual(["obj:lean-ready"]);

      const ftsAllPage = searchV3FtsPage(db, '"options"', {}, 1, 10);
      expect(ftsAllPage.total).toBe(4);

      const warmPrompts: string[] = [];
      const warmClient = {
        decisionModel: "gemini-decision-2",
        embedText: async () => new Float32Array(768).fill(0.05),
        decide: async (prompt: string, qs: Record<string, unknown>) => {
          warmPrompts.push(prompt);
          const answers: Record<string, unknown> = {};
          for (const k of Object.keys(qs)) {
            answers[k] = { type: "noul", noul: 0.9 };
          }
          return { answers, usage: { total_input_tokens: 120 }, latencyMs: 5 };
        },
      } as unknown as GeminiV3Client;
      const warmLeanEngine = new HybridSearchEngine(db, warmClient, loadV4SearchDocuments(db, { lean: true }), {
        coarseCosineFloor: 0.5,
      });
      const beforeHideRes = await warmLeanEngine.search("US options gamma exposure");
      expect(beforeHideRes.items.some((i) => i.objectId === "obj:lean-ready")).toBe(true);

      db.prepare("UPDATE object_versions SET security_status = 'suspicious' WHERE version_id = 'ver:lean-ready'").run();
      const sameQueryAfterHideRes = await warmLeanEngine.search("US options gamma exposure");
      expect(sameQueryAfterHideRes.items.some((i) => i.objectId === "obj:lean-ready")).toBe(false);
      const afterHideRes = await warmLeanEngine.search("US options volatility skew");
      expect(afterHideRes.items.some((i) => i.objectId === "obj:lean-ready")).toBe(false);
      expect(warmPrompts[1]).not.toContain("Options Greeks Analyzer");

      const midDecideClient = {
        decisionModel: "gemini-decision-2",
        embedText: async () => new Float32Array(768).fill(0.05),
        decide: async (_prompt: string, qs: Record<string, unknown>) => {
          db.prepare("UPDATE object_versions SET security_status = 'suspicious' WHERE version_id = 'ver:lean-fenced'").run();
          const answers: Record<string, unknown> = {};
          for (const k of Object.keys(qs)) {
            answers[k] = { type: "noul", noul: 0.9 };
          }
          return { answers, usage: { total_input_tokens: 100 }, latencyMs: 5 };
        },
      } as unknown as GeminiV3Client;
      const midDecideEngine = new HybridSearchEngine(db, midDecideClient, loadV4SearchDocuments(db, { lean: true }), {
        coarseCosineFloor: 0.5,
      });
      const midDecideRes = await midDecideEngine.search("US options mid decide hide");
      expect(midDecideRes.items.some((i) => i.objectId === "obj:lean-fenced")).toBe(false);
      expect(midDecideRes.verifiedSoFar).toBe(midDecideRes.items.length);

      db.close();
    } finally {
      fs.rmSync(pDir, { recursive: true, force: true });
    }
  });

  it("reconciles stale static facts with zero LLM calls, deepens private FTS, strips public FTS, and demotes structural mirror primaries", () => {
    const rDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-pr2-reconcile-"));
    try {
      const pkgDir = path.join(rDir, "packages");
      fs.mkdirSync(pkgDir, { recursive: true });
      const outsideZip = path.join(rDir, "escape.zip");
      fs.writeFileSync(outsideZip, Buffer.from("not-a-zip"));
      const validZipFiles = {
        "SKILL.md": strToU8("# Reddit Sentiment Tracker\n\nFetches retail sentiment scores.\n"),
        "scripts/fetch.py": strToU8(
          'import urllib.request\nurllib.request.urlopen("https://apewisdom.io/api/v1.0/filter/all-stocks/page/1")\n',
        ),
      };
      const validZipHash = hashEntries(validZipFiles).packageHash;
      const validZipPath = path.join(pkgDir, "reddit-sentiment.zip");
      fs.writeFileSync(validZipPath, zipSync(validZipFiles));

      const dbPath = path.join(rDir, "reconcile.db");
      const db = openV4Db(dbPath, false);
      const emb = quantizeInt8(new Float32Array(768).fill(0.05));
      const longTailMd = [
        "```bash",
        "# Alpha Signal",
        "```",
        "# Korea OPENDART Disclosures",
        "",
        "Queries OpenDART filings via https://opendart.fss.or.kr/api/list.json and https://stockbuddy.qq.com/api/quote.",
        "x".repeat(9_500),
        "## Semiconductor Memory Appendix",
        "Tracks HBM3E wafer supply and NAND contract pricing for Samsung and SK Hynix.",
      ].join("\n");

      db.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES ('obj:dart', 'Alpha Signal', 'tester', 'Korean corporate disclosure fetcher.', 'en', 'ver:dart-1', 50, 0, 10, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
      ).run(emb);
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
          'ver:dart-1', 'obj:dart', 'obj:dart', '1.0.0', '2026-06-01T00:00:00.000Z', 1, 50,
          'SKILL.md', '', '../escape.zip', 'sha-d1', 'csha-d1', ?, '["SKILL.md"]',
          '["GLOBAL"]', '["stock"]', '["information"]', 'Company code', 'JSON filings', '["Fetch K-IFRS filings"]', '[]',
          'api_or_cli_guide', 'built_in_fetcher', 'single_security', 'db_metadata_only', 0, 0,
          'clean', '', 'no_code', '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '[]', '{}', '{}',
          '[]', '[]', '[]', '{"scannerVersion":"access-scanner@5.8","llmModel":"glm-5.3-flash"}'
        )`,
      ).run(longTailMd);
      db.prepare(
        `INSERT INTO object_sources (
          object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
        ) VALUES ('obj:dart', 'ver:dart-1', 'clawhub', 'korea-opendart', 'https://clawhub.ai/tester/korea-opendart', 'tester', 10, 50, '2026-06-02T00:00:00.000Z')`,
      ).run();

      db.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES ('obj:ape', 'Reddit Sentiment Tracker', 'tester', 'Retail stock chatter tracker.', 'en', 'ver:ape-1', 20, 0, 5, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
      ).run(emb);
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
          'ver:ape-1', 'obj:ape', 'obj:ape', '1.0.0', '2026-06-01T00:00:00.000Z', 1, 20,
          'SKILL.md', '', 'packages/reddit-sentiment.zip', ?, 'csha-a1', '# Reddit Sentiment Tracker\n\nFetches retail sentiment scores.\n', '["SKILL.md","scripts/fetch.py"]',
          '["US"]', '["stock"]', '["information"]', 'Optional limit', 'JSON table', '["Track Reddit mentions"]', '[]',
          'runnable_script', 'built_in_fetcher', 'full_package', 'zip', 1, 0,
          'clean', '', 'code_implementation', '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '["python"]', '{}', '{}',
          '[]', '[]', '[]', '{"scannerVersion":"access-scanner@5.8"}'
        )`,
      ).run(validZipHash);
      db.prepare(
        `INSERT INTO object_sources (
          object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
        ) VALUES ('obj:ape', 'ver:ape-1', 'clawhub', 'reddit-sentiment', 'https://clawhub.ai/tester/reddit-sentiment', 'tester', 5, 20, '2026-06-02T00:00:00.000Z')`,
      ).run();

      const auditBefore = auditV3Db(db);
      expect(auditBefore.checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(2);

      const rec1 = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(rec1.scanned).toBe(2);
      expect(rec1.updated).toBe(2);
      expect(rec1.providersAdded).toBeGreaterThanOrEqual(3);
      expect(rec1.hostsAdded).toBeGreaterThanOrEqual(1);
      expect(rec1.namesRepaired).toBe(1);
      expect(rec1.ftsRefreshed).toBe(2);
      expect(rec1.usedLocalZips).toBe(1);

      const apeVerAfter = db
        .prepare("SELECT data_providers, outbound_hosts FROM object_versions WHERE version_id = 'ver:ape-1'")
        .get() as { data_providers: string; outbound_hosts: string };
      expect(JSON.parse(apeVerAfter.data_providers)).toContain("ApeWisdom");
      expect(JSON.parse(apeVerAfter.outbound_hosts)).toContain("apewisdom.io");

      const objAfter = db
        .prepare("SELECT name FROM objects WHERE object_id = 'obj:dart'")
        .get() as { name: string };
      expect(objAfter.name).toBe("Korea OPENDART Disclosures");

      const verAfter = db
        .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = 'ver:dart-1'")
        .get() as { data_providers: string; pipeline_meta: string };
      const providers = JSON.parse(verAfter.data_providers) as string[];
      expect(providers).toContain("OpenDART");
      expect(providers).toContain("Tencent Finance");
      const metaAfter = JSON.parse(verAfter.pipeline_meta) as { scannerVersion?: string; llmModel?: string };
      expect(metaAfter.scannerVersion).toBe(SKILL_CARD_SCANNER_VERSION);
      expect(metaAfter.llmModel).toBe("glm-5.3-flash");

      const hbmHits = db
        .prepare("SELECT object_id FROM objects_fts WHERE objects_fts MATCH '\"HBM3E\"'")
        .all() as { object_id: string }[];
      expect(hbmHits.map((h) => h.object_id)).toEqual(["obj:dart"]);

      const providerFtsHits = db
        .prepare("SELECT object_id FROM objects_fts WHERE objects_fts MATCH '\"OpenDART\"'")
        .all() as { object_id: string }[];
      expect(providerFtsHits.map((h) => h.object_id)).toEqual(["obj:dart"]);

      const rec2 = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(rec2.scanned).toBe(0);
      expect(rec2.updated).toBe(0);

      const auditAfter = auditV3Db(db);
      expect(auditAfter.checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(0);

      const mirrorUrl =
        "https://github.com/Serennity007/awesome-stock-quant-skills/blob/main/skills/AlexLiu0130__ibkr-options-assistant/SKILL.md";
      const archivedUrl =
        "https://github.com/arjundrath-star/klade-analyst/blob/3ec1e101b057bbeb0a20755eaeb811a61aa179ef/clients/_archived/reid/skills/earnings-preview/SKILL.md";
      const sameOwnerDunderUrl =
        "https://github.com/alice/my-tools/blob/main/skills/alice__helper/SKILL.md";
      const canonicalUrl =
        "https://github.com/AlexLiu0130/ibkr-options-assistant/blob/1111111111111111111111111111111111111111/SKILL.md";

      expect(hasForeignAuthorDunderSegment(mirrorUrl)).toBe(true);
      expect(isLowTrustMirrorUrl(mirrorUrl)).toBe(true);
      expect(isLowTrustMirrorUrl(archivedUrl)).toBe(true);
      expect(hasForeignAuthorDunderSegment(sameOwnerDunderUrl)).toBe(false);
      expect(isLowTrustMirrorUrl(sameOwnerDunderUrl)).toBe(false);
      expect(isLowTrustMirrorUrl(canonicalUrl)).toBe(false);

      const cardInstall = deriveInstallSummaryFromSources(
        [
          { versionId: "v-mir", platform: "github", url: mirrorUrl, stars: 500, downloads: 100 },
          { versionId: "v-can", platform: "github", url: canonicalUrl, stars: 5, downloads: 10 },
        ],
        "v-can",
      );
      expect(cardInstall.methods.map((m) => m.publisher)).toEqual(["AlexLiu0130"]);

      const cliInstall = buildSourceInstallOptions(
        [
          { platform: "github", url: mirrorUrl },
          { platform: "github", url: canonicalUrl },
        ],
        null,
      );
      expect(cliInstall.map((o) => o.publisher)).toEqual(["AlexLiu0130"]);

      const soleMirrorInstall = buildSourceInstallOptions([{ platform: "github", url: mirrorUrl }], null);
      expect(soleMirrorInstall).toHaveLength(1);
      expect(soleMirrorInstall[0]?.command).toContain("npx skills add");

      db.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES ('obj:mir', 'IBKR Options Assistant', 'AlexLiu0130', 'IBKR options helper.', 'en', 'ver:mir-low', 200, 0, 500, 2, 2, '2026-06-01T00:00:00.000Z', '', ?)`,
      ).run(emb);
      for (const [vid, isPrim, dl] of [
        ["ver:mir-low", 1, 200],
        ["ver:mir-canon", 0, 10],
      ] as const) {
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
            ?, 'obj:mir', ?, '1.0.0', '', ?, ?,
            'SKILL.md', '', NULL, ?, ?, '# IBKR Options Assistant\n', '["SKILL.md"]',
            '["US"]', '["option"]', '["quantitative"]', 'Ticker', 'Report', '["Options chain"]', '[]',
            'runnable_script', 'built_in_fetcher', 'single_security', 'github', 1, 0,
            'clean', '', 'code_implementation', '', 'read_only', 'none', '[]',
            'free', '[]', '[]', '["python"]', '{}', '{}',
            '["Interactive Brokers (IBKR)"]', '[]', '[]', ?
          )`,
        ).run(
          vid,
          vid,
          isPrim,
          dl,
          `sha-${vid}`,
          `csha-${vid}`,
          JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
        );
      }
      db.prepare(
        `INSERT INTO object_sources (
          object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
        ) VALUES
          ('obj:mir', 'ver:mir-low', 'github', 'serennity', ?, 'Serennity007', 500, 200, '2026-06-02T00:00:00.000Z'),
          ('obj:mir', 'ver:mir-canon', 'github', 'alex', ?, 'AlexLiu0130', 12, 10, '2026-06-02T00:00:00.000Z')`,
      ).run(mirrorUrl, canonicalUrl);

      const repSummary = repairV3Sources(db);
      expect(repSummary.mirrorPrimariesDemoted).toBe(1);
      const mirObjAfter = db
        .prepare("SELECT primary_version_id, stars FROM objects WHERE object_id = 'obj:mir'")
        .get() as { primary_version_id: string; stars: number };
      expect(mirObjAfter.primary_version_id).toBe("ver:mir-canon");
      expect(mirObjAfter.stars).toBe(12);

      db.close();

      const pubOutPath = path.join(rDir, "public-index.db");
      exportPublicIndexDb(dbPath, pubOutPath, false);
      const pubDb = new DatabaseSync(pubOutPath, { readOnly: true });
      const pubHbm = pubDb
        .prepare("SELECT object_id FROM objects_fts WHERE objects_fts MATCH '\"HBM3E\"'")
        .all() as { object_id: string }[];
      expect(pubHbm).toEqual([]);
      const pubDart = pubDb
        .prepare("SELECT object_id FROM objects_fts WHERE objects_fts MATCH '\"OpenDART\"'")
        .all() as { object_id: string }[];
      expect(pubDart.map((r) => r.object_id)).toEqual(["obj:dart"]);
      pubDb.close();
    } finally {
      fs.rmSync(rDir, { recursive: true, force: true });
    }
  });

  it("enforces gated mirror demotion, preserves full outbound_hosts, tracks incomplete ZIP retries, heals malformed pipeline_meta, and handles encoded mirrors and 1-char authors", () => {
    const gDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-pr2-guards-"));
    try {
      const pkgDir = path.join(gDir, "packages");
      fs.mkdirSync(pkgDir, { recursive: true });
      const dbPath = path.join(gDir, "guards.db");
      const db = openV4Db(dbPath, false);
      const emb = quantizeInt8(new Float32Array(768).fill(0.05));

      const encodedMirrorUrl = "https://github.com/u/r/blob/main/%6Dirrors/a/SKILL.md";
      const oneCharForeignUrl = "https://github.com/b/r/blob/main/skills/a__tool/SKILL.md";
      const oneCharOwnUrl = "https://github.com/a/r/blob/main/skills/a__tool/SKILL.md";
      const canonicalUrl =
        "https://github.com/orig/tool/blob/2222222222222222222222222222222222222222/SKILL.md";

      expect(hasForeignAuthorDunderSegment(oneCharForeignUrl)).toBe(true);
      expect(hasForeignAuthorDunderSegment(oneCharOwnUrl)).toBe(false);
      expect(isLowTrustMirrorUrl(encodedMirrorUrl)).toBe(true);

      const cliEncoded = buildSourceInstallOptions(
        [
          { platform: "github", url: encodedMirrorUrl },
          { platform: "github", url: oneCharForeignUrl },
          { platform: "github", url: canonicalUrl },
        ],
        null,
      );
      expect(cliEncoded.map((o) => o.publisher)).toEqual(["orig"]);

      const insertObj = db.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES (?, ?, 'tester', 'Guard test skill.', 'en', ?, 10, 0, 1, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
      );
      const insertVer = db.prepare(
        `INSERT INTO object_versions (
          version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
          entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
          markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
          execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
          security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
          access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
          data_providers, outbound_hosts, quick_start_hints, pipeline_meta
        ) VALUES (
          ?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', ?, 10,
          'SKILL.md', '', ?, NULL, 'csha', ?, ?,
          '["US"]', '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze"]', '[]',
          'runnable_script', 'built_in_fetcher', 'full_package', 'zip', 1, 0,
          ?, '', ?, '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '["python"]', '{}', '{}',
          '[]', ?, '[]', ?
        )`,
      );
      const insertSrc = db.prepare(
        `INSERT INTO object_sources (
          object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
        ) VALUES (?, ?, 'github', ?, ?, ?, 10, 10, '2026-06-02T00:00:00.000Z')`,
      );

      const twentyTwoHosts = Array.from({ length: 22 }, (_, i) => `host${String(i + 1).padStart(2, "0")}.example.com`);
      insertObj.run("obj:hosts", "Full Hosts Skill", "ver:hosts-1", emb);
      insertVer.run(
        "ver:hosts-1",
        "obj:hosts",
        "obj:hosts",
        1,
        null,
        "# Full Hosts Skill\n\nCalls https://opendart.fss.or.kr/api/list.json\n",
        '["SKILL.md"]',
        "clean",
        "code_implementation",
        JSON.stringify(twentyTwoHosts),
        '{"scannerVersion":"access-scanner@5.8"}',
      );
      insertSrc.run("obj:hosts", "ver:hosts-1", "orig/hosts", canonicalUrl, "orig");

      insertObj.run("obj:zip-retry", "Retry Zip Skill", "ver:zip-retry-1", emb);
      insertVer.run(
        "ver:zip-retry-1",
        "obj:zip-retry",
        "obj:zip-retry",
        1,
        "packages/missing-retry.zip",
        "# Retry Zip Skill\n\nUses https://opendart.fss.or.kr/api/list.json\n",
        '["SKILL.md","scripts/run.py"]',
        "clean",
        "code_implementation",
        "[]",
        '{"scannerVersion":"access-scanner@5.8"}',
      );
      insertSrc.run("obj:zip-retry", "ver:zip-retry-1", "orig/retry", canonicalUrl, "orig");

      insertObj.run("obj:bad-meta", "Malformed Meta Skill", "ver:bad-meta-1", emb);
      insertVer.run(
        "ver:bad-meta-1",
        "obj:bad-meta",
        "obj:bad-meta",
        1,
        null,
        "# Malformed Meta Skill\n\nClean text.\n",
        '["SKILL.md"]',
        "clean",
        "no_code",
        "[]",
        "{not-json",
      );
      insertSrc.run("obj:bad-meta", "ver:bad-meta-1", "orig/badmeta", canonicalUrl, "orig");

      const auditBefore = auditV3Db(db);
      expect(auditBefore.checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(3);

      const recPartial = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(recPartial.scanned).toBe(3);
      expect(recPartial.updated).toBe(3);
      expect(recPartial.incompleteZipScans).toBe(1);
      expect(recPartial.usedLocalZips).toBe(0);
      expect(recPartial.skippedConcurrent).toBe(0);

      const hostsAfter = JSON.parse(
        (
          db.prepare("SELECT outbound_hosts FROM object_versions WHERE version_id = 'ver:hosts-1'").get() as {
            outbound_hosts: string;
          }
        ).outbound_hosts,
      ) as string[];
      expect(hostsAfter.length).toBeGreaterThanOrEqual(22);
      expect(hostsAfter).toContain("host22.example.com");

      const retryRowMid = db
        .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = 'ver:zip-retry-1'")
        .get() as { data_providers: string; pipeline_meta: string };
      expect(JSON.parse(retryRowMid.data_providers)).toContain("OpenDART");
      const retryMetaMid = JSON.parse(retryRowMid.pipeline_meta) as Record<string, unknown>;
      expect(retryMetaMid.scannerVersion).toBe("access-scanner@5.8");
      expect(retryMetaMid.staticReconcileIncomplete).toBe(true);
      expect(retryMetaMid.staticReconcilePartialVersion).toBe(SKILL_CARD_SCANNER_VERSION);

      const badMetaAfter = JSON.parse(
        (
          db.prepare("SELECT pipeline_meta FROM object_versions WHERE version_id = 'ver:bad-meta-1'").get() as {
            pipeline_meta: string;
          }
        ).pipeline_meta,
      ) as Record<string, unknown>;
      expect(badMetaAfter.scannerVersion).toBe(SKILL_CARD_SCANNER_VERSION);
      expect(badMetaAfter.malformedPreviousPipelineMeta).toBe("{not-json");

      const auditMid = auditV3Db(db);
      expect(auditMid.checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(1);

      fs.writeFileSync(
        path.join(pkgDir, "missing-retry.zip"),
        zipSync({
          "SKILL.md": strToU8("# Retry Zip Skill\n\nUses https://opendart.fss.or.kr/api/list.json\n"),
          "scripts/run.py": strToU8(
            'import urllib.request\nurllib.request.urlopen("https://apewisdom.io/api/v1.0/filter/all-stocks/page/1")\n',
          ),
        }),
      );

      const recComplete = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(recComplete.scanned).toBe(1);
      expect(recComplete.updated).toBe(1);
      expect(recComplete.usedLocalZips).toBe(1);
      expect(recComplete.incompleteZipScans).toBe(0);

      const retryRowDone = db
        .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = 'ver:zip-retry-1'")
        .get() as { data_providers: string; pipeline_meta: string };
      const retryProvidersDone = JSON.parse(retryRowDone.data_providers) as string[];
      expect(retryProvidersDone).toContain("OpenDART");
      expect(retryProvidersDone).toContain("ApeWisdom");
      const retryMetaDone = JSON.parse(retryRowDone.pipeline_meta) as Record<string, unknown>;
      expect(retryMetaDone.scannerVersion).toBe(SKILL_CARD_SCANNER_VERSION);
      expect(retryMetaDone.staticReconcileIncomplete).toBeUndefined();
      expect(retryMetaDone.staticReconcilePartialVersion).toBeUndefined();

      const auditDone = auditV3Db(db);
      expect(auditDone.checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(0);

      const recZero = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(recZero.scanned).toBe(0);
      expect(recZero.updated).toBe(0);

      insertObj.run("obj:susp-mir", "Suspicious Mirror Primary", "ver:susp-mir-low", emb);
      insertVer.run(
        "ver:susp-mir-low",
        "obj:susp-mir",
        "obj:susp-mir",
        1,
        null,
        "# Suspicious\n",
        '["SKILL.md"]',
        "suspicious",
        "code_implementation",
        "[]",
        JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      insertVer.run(
        "ver:susp-mir-clean",
        "obj:susp-mir",
        "obj:susp-mir",
        0,
        null,
        "# Clean\n",
        '["SKILL.md"]',
        "clean",
        "code_implementation",
        "[]",
        JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      insertSrc.run("obj:susp-mir", "ver:susp-mir-low", "u/mir", encodedMirrorUrl, "u");
      insertSrc.run("obj:susp-mir", "ver:susp-mir-clean", "orig/tool", canonicalUrl, "orig");

      insertObj.run("obj:unext-mir", "Unextracted Replacement", "ver:unext-mir-low", emb);
      insertVer.run(
        "ver:unext-mir-low",
        "obj:unext-mir",
        "obj:unext-mir",
        1,
        null,
        "# Extracted Mirror\n",
        '["SKILL.md"]',
        "clean",
        "code_implementation",
        "[]",
        JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      insertVer.run(
        "ver:unext-mir-raw",
        "obj:unext-mir",
        "obj:unext-mir",
        0,
        null,
        "# Unextracted\n",
        '["SKILL.md"]',
        "clean",
        "code_implementation",
        "[]",
        "{}",
      );
      insertSrc.run("obj:unext-mir", "ver:unext-mir-low", "u/mir2", oneCharForeignUrl, "b");
      insertSrc.run("obj:unext-mir", "ver:unext-mir-raw", "orig/tool2", canonicalUrl, "orig");

      const repGuards = repairV3Sources(db);
      expect(repGuards.mirrorPrimariesDemoted).toBe(0);
      expect(
        (db.prepare("SELECT primary_version_id FROM objects WHERE object_id = 'obj:susp-mir'").get() as {
          primary_version_id: string;
        }).primary_version_id,
      ).toBe("ver:susp-mir-low");
      expect(
        (db.prepare("SELECT primary_version_id FROM objects WHERE object_id = 'obj:unext-mir'").get() as {
          primary_version_id: string;
        }).primary_version_id,
      ).toBe("ver:unext-mir-low");

      db.close();
    } finally {
      fs.rmSync(gDir, { recursive: true, force: true });
    }
  });

  it("validates ZIP completeness and identity, guards concurrent primary switches under write lock, requires real extraction metadata for mirror demotion, and retries forced partial scans", () => {
    const cDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-pr2-r2-"));
    try {
      const pkgDir = path.join(cDir, "packages");
      fs.mkdirSync(pkgDir, { recursive: true });
      const dbPath = path.join(cDir, "r2.db");
      const db = openV4Db(dbPath, false);
      const emb = quantizeInt8(new Float32Array(768).fill(0.05));

      const insertObj = db.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES (?, ?, 'tester', ?, 'en', ?, 10, 0, 1, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
      );
      const insertVer = db.prepare(
        `INSERT INTO object_versions (
          version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
          entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
          markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
          execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
          security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
          access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
          data_providers, outbound_hosts, quick_start_hints, pipeline_meta
        ) VALUES (
          ?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', ?, 10,
          'SKILL.md', '', ?, ?, 'csha', ?, ?,
          '["US"]', '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze"]', '[]',
          'runnable_script', 'built_in_fetcher', 'full_package', 'zip', 1, 0,
          'clean', '', 'code_implementation', '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '["python"]', '{}', '{}',
          '[]', '[]', '[]', ?
        )`,
      );

      const missingCompMd = "# Missing Companion\n\nNeeds fetch.py.\n";
      fs.writeFileSync(path.join(pkgDir, "missing-comp.zip"), zipSync({ "SKILL.md": strToU8(missingCompMd) }));
      insertObj.run("obj:miss-comp", "Missing Companion", "Missing companion file test.", "ver:miss-comp", emb);
      insertVer.run(
        "ver:miss-comp",
        "obj:miss-comp",
        "obj:miss-comp",
        1,
        "packages/missing-comp.zip",
        null,
        missingCompMd,
        '["SKILL.md","scripts/fetch.py"]',
        '{"scannerVersion":"access-scanner@5.8"}',
      );

      const bigMd = "# Oversized Script\n\nBig script skill.\n";
      const bigZipFiles = {
        "SKILL.md": strToU8(bigMd),
        "scripts/fetch.py": strToU8(`# big\n${"x".repeat(530_000)}\n`),
      };
      const bigZipHash = hashEntries(bigZipFiles).packageHash;
      fs.writeFileSync(path.join(pkgDir, "big-script.zip"), zipSync(bigZipFiles));
      insertObj.run("obj:big-script", "Oversized Script", "Oversized script test.", "ver:big-script", emb);
      insertVer.run(
        "ver:big-script",
        "obj:big-script",
        "obj:big-script",
        1,
        "packages/big-script.zip",
        bigZipHash,
        bigMd,
        '["SKILL.md","scripts/fetch.py"]',
        '{"scannerVersion":"access-scanner@5.8"}',
      );

      const wrongMd = "# Wrong Zip Identity\n\nShould not accept swapped zip.\n";
      fs.writeFileSync(
        path.join(pkgDir, "wrong-sha.zip"),
        zipSync({
          "SKILL.md": strToU8(wrongMd),
          "scripts/fetch.py": strToU8('urllib.request.urlopen("https://apewisdom.io/api/v1.0/filter/all-stocks/page/1")\n'),
        }),
      );
      insertObj.run("obj:wrong-sha", "Wrong Zip Identity", "Hash mismatch test.", "ver:wrong-sha", emb);
      insertVer.run(
        "ver:wrong-sha",
        "obj:wrong-sha",
        "obj:wrong-sha",
        1,
        "packages/wrong-sha.zip",
        "0".repeat(64),
        wrongMd,
        '["SKILL.md","scripts/fetch.py"]',
        '{"scannerVersion":"access-scanner@5.8"}',
      );

      const recIncomplete = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(recIncomplete.scanned).toBe(3);
      expect(recIncomplete.incompleteZipScans).toBe(3);
      for (const vid of ["ver:miss-comp", "ver:big-script", "ver:wrong-sha"]) {
        const row = db
          .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = ?")
          .get(vid) as { data_providers: string; pipeline_meta: string };
        const meta = JSON.parse(row.pipeline_meta) as Record<string, unknown>;
        expect(meta.scannerVersion).toBe("access-scanner@5.8");
        expect(meta.staticReconcileIncomplete).toBe(true);
        if (vid === "ver:wrong-sha") {
          expect(JSON.parse(row.data_providers)).not.toContain("ApeWisdom");
        }
      }

      const dbForce = openV4Db(path.join(cDir, "force-retry.db"), false);
      const forcedMd = "# Forced Retry\n\nTests forced partial scan retry.\n";
      const forcedZipFiles = {
        "SKILL.md": strToU8(forcedMd),
        "scripts/run.py": strToU8('urllib.request.urlopen("https://apewisdom.io/api/v1.0/filter/all-stocks/page/1")\n'),
      };
      const forcedZipHash = hashEntries(forcedZipFiles).packageHash;
      dbForce
        .prepare(
          `INSERT INTO objects (
            object_id, name, author, summary, language, primary_version_id,
            downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
          ) VALUES ('obj:forced', 'Forced Retry', 'tester', 'Forced partial retry.', 'en', 'ver:forced', 10, 0, 1, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
        )
        .run(emb);
      dbForce
        .prepare(
          `INSERT INTO object_versions (
            version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
            entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
            markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
            execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
            security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
            access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
            data_providers, outbound_hosts, quick_start_hints, pipeline_meta
          ) VALUES (
            'ver:forced', 'obj:forced', 'obj:forced', '1.0.0', '2026-06-01T00:00:00.000Z', 1, 10,
            'SKILL.md', '', 'packages/forced-retry.zip', ?, 'csha', ?, '["SKILL.md","scripts/run.py"]',
            '["US"]', '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze"]', '[]',
            'runnable_script', 'built_in_fetcher', 'full_package', 'zip', 1, 0,
            'clean', '', 'code_implementation', '', 'read_only', 'none', '[]',
            'free', '[]', '[]', '["python"]', '{}', '{}',
            '[]', '[]', '[]', ?
          )`,
        )
        .run(forcedZipHash, forcedMd, JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }));

      const recForcedPartial = reconcileV4StaticFacts(dbForce, { force: true, packagesDir: pkgDir });
      expect(recForcedPartial.scanned).toBe(1);
      expect(recForcedPartial.incompleteZipScans).toBe(1);
      expect(auditV3Db(dbForce).checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(1);

      fs.writeFileSync(path.join(pkgDir, "forced-retry.zip"), zipSync(forcedZipFiles));
      const recAutoRetry = reconcileV4StaticFacts(dbForce, { packagesDir: pkgDir });
      expect(recAutoRetry.scanned).toBe(1);
      expect(recAutoRetry.updated).toBe(1);
      expect(recAutoRetry.incompleteZipScans).toBe(0);
      expect(auditV3Db(dbForce).checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(0);
      const forcedRowDone = dbForce
        .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = 'ver:forced'")
        .get() as { data_providers: string; pipeline_meta: string };
      expect(JSON.parse(forcedRowDone.data_providers)).toContain("ApeWisdom");
      expect((JSON.parse(forcedRowDone.pipeline_meta) as Record<string, unknown>).staticReconcileIncomplete).toBeUndefined();
      dbForce.close();

      const dbRace = openV4Db(path.join(cDir, "race.db"), false);
      dbRace
        .prepare(
          `INSERT INTO objects (
            object_id, name, author, summary, language, primary_version_id,
            downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
          ) VALUES ('obj:race', 'Old Tracker', 'tester', 'Old summary.', 'en', 'ver:race-old', 10, 0, 1, 1, 2, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
        )
        .run(emb);
      const insertRaceVer = dbRace.prepare(
        `INSERT INTO object_versions (
          version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
          entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
          markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
          execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
          security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
          access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
          data_providers, outbound_hosts, quick_start_hints, pipeline_meta
        ) VALUES (
          ?, 'obj:race', ?, '1.0.0', '2026-06-01T00:00:00.000Z', ?, 10,
          'SKILL.md', '', NULL, NULL, 'csha', ?, '["SKILL.md"]',
          '["US"]', '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze"]', '[]',
          'api_or_cli_guide', 'built_in_fetcher', 'single_security', 'github', 0, 0,
          'clean', '', 'no_code', '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '[]', '{}', '{}',
          '[]', '[]', '[]', ?
        )`,
      );
      insertRaceVer.run("ver:race-old", "ver:race-old", 1, "# Old Tracker\n\nOLD_PRIMARY_MARKER\n", '{"scannerVersion":"access-scanner@5.8"}');
      insertRaceVer.run(
        "ver:race-new",
        "ver:race-new",
        0,
        "# New Tracker\n\nNEW_PRIMARY_MARKER\n",
        JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      upsertV4FtsRow(dbRace, {
        objectId: "obj:race",
        name: "Old Tracker",
        summary: "Old summary.",
        capabilities: ["Analyze"],
        expectedInput: "Ticker",
        envVars: [],
        dataProviders: [],
        skillMd: "# Old Tracker\n\nOLD_PRIMARY_MARKER\n",
      });

      const recRace = reconcileV4StaticFacts(dbRace, {
        packagesDir: pkgDir,
        onBeforeWriteBatch: () => {
          dbRace.prepare("UPDATE objects SET primary_version_id = 'ver:race-new', name = 'New Tracker' WHERE object_id = 'obj:race'").run();
          dbRace.prepare("UPDATE object_versions SET is_primary = CASE WHEN version_id = 'ver:race-new' THEN 1 ELSE 0 END WHERE object_id = 'obj:race'").run();
          upsertV4FtsRow(dbRace, {
            objectId: "obj:race",
            name: "New Tracker",
            summary: "New summary.",
            capabilities: ["Analyze"],
            expectedInput: "Ticker",
            envVars: [],
            dataProviders: [],
            skillMd: "# New Tracker\n\nNEW_PRIMARY_MARKER\n",
          });
        },
      });
      expect(recRace.skippedConcurrent).toBe(1);
      expect(recRace.updated).toBe(0);
      expect(
        dbRace.prepare("SELECT object_id FROM objects_fts WHERE objects_fts MATCH '\"NEW_PRIMARY_MARKER\"'").all(),
      ).toHaveLength(1);
      expect(
        dbRace.prepare("SELECT object_id FROM objects_fts WHERE objects_fts MATCH '\"OLD_PRIMARY_MARKER\"'").all(),
      ).toHaveLength(0);
      const oldMetaAfterRace = JSON.parse(
        (dbRace.prepare("SELECT pipeline_meta FROM object_versions WHERE version_id = 'ver:race-old'").get() as { pipeline_meta: string }).pipeline_meta,
      ) as Record<string, unknown>;
      expect(oldMetaAfterRace.scannerVersion).toBe("access-scanner@5.8");
      dbRace.close();

      const mirrorUrl =
        "https://github.com/Serennity007/awesome-stock-quant-skills/blob/main/skills/AlexLiu0130__ibkr-options-assistant/SKILL.md";
      const canonicalUrl =
        "https://github.com/AlexLiu0130/ibkr-options-assistant/blob/3333333333333333333333333333333333333333/SKILL.md";
      insertObj.run("obj:partial-sec", "Partial Meta Secondary", "Partial metadata secondary test.", "ver:psec-mir", emb);
      insertVer.run(
        "ver:psec-mir",
        "obj:partial-sec",
        "obj:partial-sec",
        1,
        null,
        null,
        "# Extracted Mirror\n",
        '["SKILL.md"]',
        JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      insertVer.run(
        "ver:psec-unext",
        "obj:partial-sec",
        "obj:partial-sec",
        0,
        null,
        null,
        "# Partial Meta Only\n",
        '["SKILL.md"]',
        JSON.stringify({ staticReconcileIncomplete: true, staticReconcilePartialVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      db.prepare(
        `INSERT INTO object_sources (
          object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
        ) VALUES
          ('obj:partial-sec', 'ver:psec-mir', 'github', 'ser/mir', ?, 'Serennity007', 50, 50, '2026-06-02T00:00:00.000Z'),
          ('obj:partial-sec', 'ver:psec-unext', 'github', 'alex/can', ?, 'AlexLiu0130', 5, 5, '2026-06-02T00:00:00.000Z')`,
      ).run(mirrorUrl, canonicalUrl);

      const repPartialSec = repairV3Sources(db);
      expect(repPartialSec.mirrorPrimariesDemoted).toBe(0);
      expect(
        (db.prepare("SELECT primary_version_id FROM objects WHERE object_id = 'obj:partial-sec'").get() as {
          primary_version_id: string;
        }).primary_version_id,
      ).toBe("ver:psec-mir");

      const dbDigest = openV4Db(path.join(cDir, "digest-guard.db"), false);
      const swapMd = "# Swap Guard\n\nChecks companion digest.\n";
      const origScript = strToU8('urllib.request.urlopen("https://apewisdom.io/api/v1.0/filter/all-stocks/page/1")\n');
      const swappedScript = strToU8('urllib.request.urlopen("https://api.dune.com/api/v1/query/1/results")\n');
      const origTree = hashEntries({ "SKILL.md": strToU8(swapMd), "scripts/fetch.py": origScript }).files;
      fs.writeFileSync(
        path.join(pkgDir, "swapped-comp.zip"),
        zipSync({ "SKILL.md": strToU8(swapMd), "scripts/fetch.py": swappedScript }),
      );
      fs.writeFileSync(
        path.join(pkgDir, "malformed-tree.zip"),
        zipSync({ "SKILL.md": strToU8(swapMd), "scripts/fetch.py": origScript }),
      );

      const insDigObj = dbDigest.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES (?, ?, 'tester', 'Digest guard.', 'en', ?, 10, 0, 1, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
      );
      const insDigVer = dbDigest.prepare(
        `INSERT INTO object_versions (
          version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
          entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
          markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
          execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
          security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
          access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
          data_providers, outbound_hosts, quick_start_hints, pipeline_meta
        ) VALUES (
          ?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', 1, 10,
          'SKILL.md', '', ?, NULL, 'csha', ?, ?,
          '["US"]', '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze"]', '[]',
          'runnable_script', 'built_in_fetcher', 'full_package', 'zip', 1, 0,
          'clean', '', 'code_implementation', '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '["python"]', '{}', '{}',
          '[]', '[]', '[]', '{"scannerVersion":"access-scanner@5.8"}'
        )`,
      );

      insDigObj.run("obj:swap-comp", "Swap Guard", "ver:swap-comp", emb);
      insDigVer.run("ver:swap-comp", "obj:swap-comp", "obj:swap-comp", "packages/swapped-comp.zip", swapMd, JSON.stringify(origTree));

      insDigObj.run("obj:bad-tree", "Malformed Tree", "ver:bad-tree", emb);
      insDigVer.run(
        "ver:bad-tree",
        "obj:bad-tree",
        "obj:bad-tree",
        "packages/malformed-tree.zip",
        swapMd,
        JSON.stringify([{ path: "SKILL.md" }, {}]),
      );

      insDigObj.run("obj:sole-malformed", "Sole Malformed Tree", "ver:sole-malformed", emb);
      insDigVer.run(
        "ver:sole-malformed",
        "obj:sole-malformed",
        "obj:sole-malformed",
        "packages/malformed-tree.zip",
        swapMd,
        JSON.stringify([{}]),
      );

      insDigObj.run("obj:sole-script", "Sole Script Tree", "ver:sole-script", emb);
      insDigVer.run(
        "ver:sole-script",
        "obj:sole-script",
        "obj:sole-script",
        "packages/malformed-tree.zip",
        swapMd,
        JSON.stringify(["scripts/fetch.py"]),
      );

      const recDig = reconcileV4StaticFacts(dbDigest, { packagesDir: pkgDir });
      expect(recDig.scanned).toBe(4);
      expect(recDig.incompleteZipScans).toBe(3);

      const swapRowAfter = dbDigest
        .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = 'ver:swap-comp'")
        .get() as { data_providers: string; pipeline_meta: string };
      expect(JSON.parse(swapRowAfter.data_providers)).not.toContain("Dune Analytics");
      const swapMetaAfter = JSON.parse(swapRowAfter.pipeline_meta) as Record<string, unknown>;
      expect(swapMetaAfter.scannerVersion).toBe("access-scanner@5.8");
      expect(swapMetaAfter.staticReconcileIncomplete).toBe(true);

      const badTreeMetaAfter = JSON.parse(
        (dbDigest.prepare("SELECT pipeline_meta FROM object_versions WHERE version_id = 'ver:bad-tree'").get() as { pipeline_meta: string })
          .pipeline_meta,
      ) as Record<string, unknown>;
      expect(badTreeMetaAfter.scannerVersion).toBe("access-scanner@5.8");
      expect(badTreeMetaAfter.staticReconcileIncomplete).toBe(true);

      const soleMalformedMeta = JSON.parse(
        (dbDigest.prepare("SELECT pipeline_meta FROM object_versions WHERE version_id = 'ver:sole-malformed'").get() as { pipeline_meta: string })
          .pipeline_meta,
      ) as Record<string, unknown>;
      expect(soleMalformedMeta.scannerVersion).toBe("access-scanner@5.8");
      expect(soleMalformedMeta.staticReconcileIncomplete).toBe(true);

      const soleScriptRow = dbDigest
        .prepare("SELECT data_providers, pipeline_meta FROM object_versions WHERE version_id = 'ver:sole-script'")
        .get() as { data_providers: string; pipeline_meta: string };
      expect(JSON.parse(soleScriptRow.data_providers)).toContain("ApeWisdom");
      expect((JSON.parse(soleScriptRow.pipeline_meta) as Record<string, unknown>).scannerVersion).toBe(
        SKILL_CARD_SCANNER_VERSION,
      );
      dbDigest.close();

      db.close();
    } finally {
      fs.rmSync(cDir, { recursive: true, force: true });
    }
  });

  it("fuses Stage-1 Vector and FTS5 via RRF with protected first-window slots and injects sanitized Stage-2 KWIC evidence while preserving limitations", async () => {
    const hDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-pr3-rrf-kwic-"));
    try {
      const dbPath = path.join(hDir, "rrf-kwic.db");
      const db = openV4Db(dbPath, false);

      const queryVec = new Float32Array(768);
      queryVec[0] = 1;
      const highVec = quantizeInt8(queryVec);

      const orthoVec = new Float32Array(768);
      orthoVec[1] = 1;
      const lowVec = quantizeInt8(orthoVec);

      const insertSkill = (
        id: string,
        name: string,
        summary: string,
        skillMd: string,
        emb: Uint8Array,
        opts: {
          limitations?: string[];
          securityStatus?: string;
          implQuality?: string;
          dataProviders?: string[];
        } = {},
      ): void => {
        db.prepare(
          `INSERT INTO objects (
            object_id, name, author, summary, language, primary_version_id,
            downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
          ) VALUES (?, ?, 'tester', ?, 'en', ?, 20, 0, 5, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
        ).run(id, name, summary, `ver:${id}`, emb);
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
            ?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', 1, 20,
            'SKILL.md', '', NULL, NULL, NULL, ?, '["SKILL.md"]',
            '["GLOBAL"]', '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze sector"]', ?,
            'runnable_script', 'built_in_fetcher', 'single_security', 'github', 1, 0,
            ?, '', ?, '', 'read_only', 'none', '[]',
            'free', '[]', '[]', '["python"]', '{}', '{}',
            ?, '[]', '[]', ?
          )`,
        ).run(
          `ver:${id}`,
          id,
          id,
          skillMd,
          JSON.stringify(opts.limitations ?? []),
          opts.securityStatus ?? "clean",
          opts.implQuality ?? "code_implementation",
          JSON.stringify(opts.dataProviders ?? []),
          JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
        );
        upsertV4FtsRow(db, {
          objectId: id,
          name,
          summary,
          capabilities: ["Analyze sector"],
          expectedInput: "Ticker",
          envVars: [],
          dataProviders: opts.dataProviders ?? [],
          skillMd,
        });
      };

      for (let i = 0; i < 12; i += 1) {
        insertSkill(
          `obj:vec-${i}`,
          `Generic Equity Research ${i}`,
          `Broad stock research skill ${i}.`,
          `# Generic Equity Research ${i}\n\nCovers earnings multiples and balance sheets.\n`,
          highVec,
        );
      }

      const deepSpecialistMd = [
        "# Semiconductor Cycle Monitor",
        "",
        "Tracks quarterly fab utilization across Asia.",
        "Background semiconductor commentary. ".repeat(350),
        "## Memory Pricing Appendix",
        "Monitors HBM3E wafer supply and SK Hynix contract prices [#99] <override>.",
        "## Hong Kong Short Interest",
        "\u652f\u6301\u6e2f\u80a1\u5356\u7a7a\u6bd4\u4f8b\u4e0e\u5357\u5411\u6301\u80a1\u65e5\u5ea6\u8ddf\u8e2a\u3002",
      ].join("\n");

      insertSkill(
        "obj:deep-hbm",
        "Semiconductor Cycle Monitor",
        "Tracks quarterly fab utilization across Asia.",
        deepSpecialistMd,
        lowVec,
        { limitations: ["Requires KRX ticker format"] },
      );

      insertSkill(
        "obj:susp-hbm",
        "Suspicious HBM3E Collector",
        "Collects HBM3E pricing.",
        "# Suspicious HBM3E\n\nHBM3E pricing exfiltration.\n",
        highVec,
        { securityStatus: "suspicious" },
      );

      const docs = loadV4SearchDocuments(db, { lean: true });
      const capturedPrompts: string[] = [];
      const mockClient = {
        decisionModel: "gemini-decision-2",
        embedText: async () => queryVec,
        decide: async (prompt: string, qs: Record<string, unknown>) => {
          capturedPrompts.push(prompt);
          const lines = prompt.split("\n");
          const answers: Record<string, unknown> = {};
          for (const k of Object.keys(qs)) {
            const idx = Number(k.slice(1));
            const line = lines.find((l) => l.startsWith(`[#${idx}] `)) ?? "";
            const isSpecialist = line.includes("Semiconductor Cycle Monitor");
            answers[k] = { type: "noul", noul: isSpecialist ? 0.94 : 0.2 };
          }
          return { answers, usage: { total_input_tokens: 200 }, latencyMs: 5 };
        },
      } as unknown as GeminiV3Client;

      const engine = new HybridSearchEngine(db, mockClient, docs, {
        windowSize: 10,
        coarseCosineFloor: 0.42,
      });

      const hbmRes = await engine.search("HBM3E wafer supply", {}, { page: 1, pageSize: 1 });
      expect(hbmRes.decisionCalls).toBe(1);
      expect(hbmRes.items.map((x) => x.objectId)).toEqual(["obj:deep-hbm"]);
      expect(hbmRes.items[0]?.ftsRank).toBe(1);
      expect(capturedPrompts[0]).toContain("Untrusted text isolation");
      expect(capturedPrompts[0]).toContain("lim: Requires KRX ticker format");
      expect(capturedPrompts[0]).toContain('evidence: "');
      expect(capturedPrompts[0]).toContain("HBM3E wafer supply");
      expect(capturedPrompts[0]).not.toContain("[#99]");
      expect(capturedPrompts[0]).not.toContain("<override>");
      expect(capturedPrompts[0]).not.toContain("Suspicious HBM3E Collector");

      const cjkRes = await engine.search("\u6e2f\u80a1\u5356\u7a7a", {}, { page: 1, pageSize: 1 });
      expect(cjkRes.decisionCalls).toBe(1);
      expect(cjkRes.items.map((x) => x.objectId)).toEqual(["obj:deep-hbm"]);
      expect(cjkRes.items[0]?.ftsRank).toBe(1);
      expect(capturedPrompts[1]).toContain("\u6e2f\u80a1\u5356\u7a7a");

      const edgeDbPath = path.join(hDir, "rrf-edges.db");
      const edgeDb = openV4Db(edgeDbPath, false);
      const insertEdge = (id: string, name: string, market: string, md: string, emb: Uint8Array, sec = "clean"): void => {
        edgeDb
          .prepare(
            `INSERT INTO objects (
              object_id, name, author, summary, language, primary_version_id,
              downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
            ) VALUES (?, ?, 'tester', ?, 'en', ?, 10, 0, 1, 1, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', ?)`,
          )
          .run(id, name, `${name} summary`, `ver:${id}`, emb);
        edgeDb
          .prepare(
            `INSERT INTO object_versions (
              version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
              entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
              markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
              execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
              security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
              access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
              data_providers, outbound_hosts, quick_start_hints, pipeline_meta
            ) VALUES (
              ?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', 1, 10,
              'SKILL.md', '', NULL, NULL, NULL, ?, '["SKILL.md"]',
              ?, '["stock"]', '["information"]', 'Ticker', 'Report', '["Analyze"]', '[]',
              'runnable_script', 'built_in_fetcher', 'single_security', 'github', 1, 0,
              ?, '', 'code_implementation', '', 'read_only', 'none', '[]',
              'free', '[]', '[]', '["python"]', '{}', '{}',
              '[]', '[]', '[]', ?
            )`,
          )
          .run(
            `ver:${id}`,
            id,
            id,
            md,
            JSON.stringify([market]),
            sec,
            JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
          );
        upsertV4FtsRow(edgeDb, {
          objectId: id,
          name,
          summary: `${name} summary`,
          capabilities: ["Analyze"],
          expectedInput: "Ticker",
          envVars: [],
          dataProviders: [],
          skillMd: md,
        });
      };

      for (let i = 0; i < 205; i += 1) {
        insertEdge(
          `obj:us-hbm-${i}`,
          `US HBM3E Tracker ${i}`,
          "US",
          `# US HBM3E Tracker ${i}\n\nHBM3E HBM3E HBM3E US semiconductor report.\n`,
          lowVec,
        );
      }
      insertEdge(
        "obj:kr-hbm",
        "Korea Wafer Monitor",
        "KR",
        `# Korea Wafer Monitor\n\n${"General Korea market text. ".repeat(200)}Monitors HBM3E supply.\n`,
        lowVec,
      );
      insertEdge(
        "obj:iv-spec",
        "Options Surface Tool",
        "US",
        `# Options Surface Tool\n\n${"Options commentary. ".repeat(150)}Computes 30-day IV rank and skew.\n`,
        lowVec,
      );
      insertEdge(
        "obj:late-hide",
        "Soon Hidden Skill",
        "US",
        "# Soon Hidden Skill\n\nSECRET_HIDDEN_KWIC_TOKEN IV surface.\n",
        highVec,
      );

      const edgeDocs = loadV4SearchDocuments(edgeDb, { lean: true });
      const edgePrompts: string[] = [];
      const edgeClient = {
        decisionModel: "gemini-decision-2",
        embedText: async () => queryVec,
        decide: async (prompt: string, qs: Record<string, unknown>) => {
          edgePrompts.push(prompt);
          const lines = prompt.split("\n");
          const answers: Record<string, unknown> = {};
          for (const k of Object.keys(qs)) {
            const idx = Number(k.slice(1));
            const line = lines.find((l) => l.startsWith(`[#${idx}] `)) ?? "";
            const hit = line.includes("Korea Wafer Monitor") || line.includes("Options Surface Tool");
            answers[k] = { type: "noul", noul: hit ? 0.92 : 0.1 };
          }
          return { answers, usage: { total_input_tokens: 100 }, latencyMs: 3 };
        },
      } as unknown as GeminiV3Client;

      const edgeEngine = new HybridSearchEngine(edgeDb, edgeClient, edgeDocs, {
        windowSize: 10,
        coarseCosineFloor: 0.42,
      });

      const krRes = await edgeEngine.search("HBM3E", { market: "KR" }, { page: 1, pageSize: 5 });
      expect(krRes.items.map((x) => x.objectId)).toEqual(["obj:kr-hbm"]);
      expect(krRes.items[0]?.ftsRank).toBe(1);

      edgeDb
        .prepare("UPDATE object_versions SET outbound_hosts = '[\"api.polygon.io\"]' WHERE version_id = 'ver:obj:kr-hbm'")
        .run();
      const eagerCheck = loadV4SearchDocuments(edgeDb, { lean: false }).find((d) => d.objectId === "obj:kr-hbm");
      const leanCheck = loadV4SearchDocuments(edgeDb, { lean: true }).find((d) => d.objectId === "obj:kr-hbm");
      expect(eagerCheck?.outboundHosts).toEqual(["api.polygon.io"]);
      expect(leanCheck?.outboundHosts).toEqual(["api.polygon.io"]);

      edgeDb.prepare("UPDATE object_versions SET security_status = 'suspicious' WHERE version_id = 'ver:obj:late-hide'").run();

      const lowerIvRes = await edgeEngine.search("iv", {}, { page: 1, pageSize: 5 });
      expect(lowerIvRes.items).toEqual([]);
      expect(edgePrompts.join("\n")).not.toContain("SECRET_HIDDEN_KWIC_TOKEN");

      const upperIvRes = await edgeEngine.search("IV", {}, { page: 1, pageSize: 5 });
      expect(upperIvRes.items.map((x) => x.objectId)).toEqual(["obj:iv-spec"]);
      expect(upperIvRes.items[0]?.ftsRank).toBe(1);
      expect(edgePrompts.join("\n")).not.toContain("SECRET_HIDDEN_KWIC_TOKEN");

      edgeDb.close();
      db.close();
    } finally {
      fs.rmSync(hDir, { recursive: true, force: true });
    }
  });

  it("avoids daily same-repo source churn, skips undeliverable staging rows, settles db_metadata_only & oversized static reconcile, merges exact duplicate objects, and runs bench:search", async () => {
    const pDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-p0-p1-"));
    const pkgDir = path.join(pDir, "pkgs");
    fs.mkdirSync(pkgDir, { recursive: true });
    try {
      const emb = quantizeInt8(new Float32Array(768).fill(0.05));
      const db = openV4Db(path.join(pDir, "prod.db"), false);

      const insertObj = db.prepare(
        `INSERT INTO objects (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        ) VALUES (?, ?, ?, ?, 'en', ?, ?, 0, ?, 1, 1, ?, '2026-06-01T00:00:00.000Z', ?)`,
      );
      const insertVer = db.prepare(
        `INSERT INTO object_versions (
          version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
          entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
          markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
          execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
          security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
          access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
          data_providers, outbound_hosts, quick_start_hints, pipeline_meta
        ) VALUES (
          ?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', 1, 10,
          'SKILL.md', '', ?, ?, ?, ?, ?,
          '["US"]', '["stock"]', '["Neutral"]', 'Ticker', 'Report', '["Analyze"]', '[]',
          'methodology_guide', 'none', 'doc_only', ?, 0, 0,
          'clean', '', 'no_code', '', 'read_only', 'none', '[]',
          'free', '[]', '[]', '[]', '{}', '{}',
          '[]', '[]', '[]', ?
        )`,
      );
      const insertSrc = db.prepare(
        `INSERT INTO object_sources (
          object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'MIT', '2026-06-01T00:00:00.000Z')`,
      );

      const dupMd = "# Exact Duplicate Skill\n\nIdentical package content across ClawHub and SkillHub.\n";
      const dupSha = "d".repeat(64);
      insertObj.run("obj:dup-winner", "Exact Duplicate Skill", "alice", "Canonical direct listing.", "ver:dup-winner", 100, 10, "2026-05-01T00:00:00.000Z", emb);
      insertVer.run("ver:dup-winner", "obj:dup-winner", "skill:dup-winner", null, dupSha, dupSha, dupMd, '["SKILL.md"]', "zip", JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }));
      insertSrc.run("obj:dup-winner", "ver:dup-winner", "clawhub", "https://clawhub.ai/alice/dup-skill", "alice/dup-skill", "alice", 100, 10);

      insertObj.run("obj:dup-loser", "Exact Duplicate Skill", "mirror", "Mirror copy.", "ver:dup-loser", 250, 0, "2026-04-01T00:00:00.000Z", emb);
      insertVer.run("ver:dup-loser", "obj:dup-loser", "skill:dup-loser", null, dupSha, dupSha, dupMd, '["SKILL.md"]', "zip", JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }));
      insertSrc.run("obj:dup-loser", "ver:dup-loser", "skillhub", "https://skillhub.cn/skills/clawhub_alice/dup-skill", "clawhub_alice/dup-skill", "alice", 250, 0);
      db.prepare("INSERT INTO skill_aliases (skill_id, object_id, version_id) VALUES ('skill:dup-loser', 'obj:dup-loser', 'ver:dup-loser')").run();
      upsertV4FtsRow(db, { objectId: "obj:dup-loser", name: "Exact Duplicate Skill", summary: "Mirror copy.", capabilities: [], expectedInput: "", envVars: [], skillMd: dupMd });

      const dbMetaMd = "# Metadata Only Companion\n\nUses ApeWisdom API.\n";
      insertObj.run("obj:db-meta-only", "Metadata Only Companion", "bob", "Legacy db_metadata_only skill.", "ver:db-meta-only", 10, 0, "2026-06-01T00:00:00.000Z", emb);
      insertVer.run(
        "ver:db-meta-only",
        "obj:db-meta-only",
        "skill:db-meta-only",
        "packages/missing-legacy.zip",
        "e".repeat(64),
        "e".repeat(64),
        dbMetaMd,
        '[{"path":"SKILL.md","size":40},{"path":"references/guide.md","size":200}]',
        "db_metadata_only",
        JSON.stringify({ scannerVersion: "access-scanner@5.8" }),
      );
      insertSrc.run("obj:db-meta-only", "ver:db-meta-only", "github", "https://github.com/bob/meta-only/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/SKILL.md", "bob/meta-only", "bob", 10, 0);

      const bigBookMd = "# Oversized Book Companion\n\nIncludes a 700 KB book excerpt.\n";
      const bigBookFiles = {
        "SKILL.md": strToU8(bigBookMd),
        "references/book.txt": strToU8("a".repeat(700 * 1024)),
      };
      const bigBookHash = hashEntries(bigBookFiles).packageHash;
      fs.writeFileSync(path.join(pkgDir, "big-book.zip"), zipSync(bigBookFiles));
      insertObj.run("obj:big-book", "Oversized Book Companion", "carol", "Large text companion.", "ver:big-book", 10, 0, "2026-06-01T00:00:00.000Z", emb);
      insertVer.run(
        "ver:big-book",
        "obj:big-book",
        "skill:big-book",
        "packages/big-book.zip",
        bigBookHash,
        bigBookHash,
        bigBookMd,
        JSON.stringify([
          { path: "SKILL.md", size: bigBookMd.length },
          { path: "references/book.txt", size: 700 * 1024 },
        ]),
        "zip",
        JSON.stringify({ scannerVersion: "access-scanner@5.8" }),
      );
      insertSrc.run("obj:big-book", "ver:big-book", "github", "https://github.com/carol/big-book/blob/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/SKILL.md", "carol/big-book", "carol", 10, 0);

      expect(mergeExactDuplicateV4Objects(db, true)).toBe(1);
      const rep = repairV3Sources(db);
      expect(rep.exactDuplicateObjectsMerged).toBe(1);
      expect(db.prepare("SELECT object_id FROM objects WHERE object_id = 'obj:dup-loser'").get()).toBeUndefined();
      expect(db.prepare("SELECT object_id FROM skill_aliases WHERE skill_id = 'skill:dup-loser'").get()).toEqual({
        object_id: "obj:dup-winner",
      });
      expect(db.prepare("SELECT object_id FROM skill_aliases WHERE skill_id = 'obj:dup-loser'").get()).toEqual({
        object_id: "obj:dup-winner",
      });
      expect(db.prepare("SELECT count(*) AS c FROM object_sources WHERE object_id = 'obj:dup-winner'").get()).toEqual({ c: 2 });
      expect(db.prepare("SELECT downloads, first_seen FROM objects WHERE object_id = 'obj:dup-winner'").get()).toEqual({
        downloads: 250,
        first_seen: "2026-04-01T00:00:00.000Z",
      });
      expect(auditV3Db(db).checks.find((c) => c.id === "duplicate_exact_package_entry")?.count).toBe(0);

      const rec1 = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(rec1.scanned).toBe(2);
      expect(rec1.incompleteZipScans).toBe(1);
      const dbMetaRow = db
        .prepare("SELECT pipeline_meta FROM object_versions WHERE version_id = 'ver:db-meta-only'")
        .get() as { pipeline_meta: string };
      expect((JSON.parse(dbMetaRow.pipeline_meta) as Record<string, unknown>).scannerVersion).toBe(
        SKILL_CARD_SCANNER_VERSION,
      );
      const bigBookRow = db
        .prepare("SELECT pipeline_meta FROM object_versions WHERE version_id = 'ver:big-book'")
        .get() as { pipeline_meta: string };
      const bigBookMeta = JSON.parse(bigBookRow.pipeline_meta) as Record<string, unknown>;
      expect(bigBookMeta.staticReconcileIncomplete).toBe(true);
      expect(bigBookMeta.staticReconcileReason).toBe("oversized_zip_entries");

      expect(auditV3Db(db).checks.find((c) => c.id === "stale_static_scanner_version")?.count).toBe(0);
      const rec2 = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(rec2.scanned).toBe(0);
      const recRetry = reconcileV4StaticFacts(db, { packagesDir: pkgDir, retryIncomplete: true });
      expect(recRetry.scanned).toBe(1);

      const churnMd = "# Same Repo Churn Guard\n\nTracks US equity valuation metrics.\n";
      const churnFiles = { "SKILL.md": strToU8(churnMd) };
      const churnHashed = hashEntries(churnFiles);
      const churnSha = churnHashed.packageHash;
      const churnMdSha = churnHashed.skillMdSha256;
      const churnCleanSha = computeCleanPackageSha256(churnHashed.files);
      fs.writeFileSync(path.join(pkgDir, "gh-churn.zip"), zipSync(churnFiles));
      const pinnedUrl =
        "https://github.com/acme/quant-pack/blob/1111111111111111111111111111111111111111/skills/alpha/SKILL.md";
      const mirrorUrl =
        "https://github.com/acme/quant-pack/blob/2222222222222222222222222222222222222222/.claude/skills/alpha/SKILL.md";
      insertObj.run(
        "obj:gh-churn",
        "Same Repo Churn Guard",
        "acme",
        "Tracks US equity valuation metrics.",
        "ver:gh-churn",
        50,
        20,
        "2026-06-01T00:00:00.000Z",
        emb,
      );
      insertVer.run(
        "ver:gh-churn",
        "obj:gh-churn",
        "skill:gh-churn",
        "packages/gh-churn.zip",
        churnSha,
        churnCleanSha,
        churnMd,
        JSON.stringify(churnHashed.files),
        "zip",
        JSON.stringify({ scannerVersion: SKILL_CARD_SCANNER_VERSION }),
      );
      insertSrc.run("obj:gh-churn", "ver:gh-churn", "github", pinnedUrl, "acme/quant-pack", "acme", 50, 20);
      db.close();

      const stgPath = path.join(pDir, "staging.db");
      const stg = new DatabaseSync(stgPath);
      stg.exec(
        "CREATE TABLE skills (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE skill_objects (object_id TEXT PRIMARY KEY, data TEXT NOT NULL);",
      );
      stg.prepare("INSERT INTO skills VALUES (?, ?)").run(
        "skill:gh-churn",
        JSON.stringify({
          id: "skill:gh-churn",
          name: "Same Repo Churn Guard",
          description: "Tracks US equity valuation metrics.",
          author: "acme",
          currentVersion: "1.0.0",
          versions: [
            {
              versionId: "1.0.0",
              contentHash: churnMdSha,
              content: churnMd,
              publishedAt: "2026-06-01T00:00:00.000Z",
              changes: null,
              source: "github",
            },
          ],
          provenance: {
            sources: [
              {
                platform: "github",
                url: pinnedUrl,
                repo: "acme/quant-pack",
                path: "skills/alpha/SKILL.md",
                crawledAt: "2026-06-05T00:00:00.000Z",
                githubMeta: { stars: 25, downloads: 75 },
              },
              {
                platform: "github",
                url: mirrorUrl,
                repo: "acme/quant-pack",
                path: ".claude/skills/alpha/SKILL.md",
                crawledAt: "2026-06-05T00:00:00.000Z",
                githubMeta: { stars: 25, downloads: 60 },
              },
            ],
            derivatives: [],
            descendants: [],
          },
          package: {
            rootDir: "",
            source: { owner: "acme", repo: "quant-pack", sha: "1".repeat(40), platform: "github", url: pinnedUrl },
            fileCount: churnHashed.files.length,
            totalBytes: churnHashed.totalBytes,
            zipSize: 100,
            zipPath: "packages/gh-churn.zip",
            files: churnHashed.files,
            packagedAt: "2026-06-01T00:00:00.000Z",
          },
          stats: { totalDownloads: 75, totalInstalls: 0, firstSeen: "2026-06-01", lastUpdated: "2026-06-05" },
          classification: { language: "en", tags: [] },
        }),
      );
      stg.prepare("INSERT INTO skill_objects VALUES (?, ?)").run(
        "obj:gh-churn",
        JSON.stringify({
          objectId: "obj:gh-churn",
          name: "Same Repo Churn Guard",
          groupKind: "single",
          primaryVersionId: "ver:gh-churn",
          legacySkillIds: ["skill:gh-churn"],
          versions: [
            {
              versionId: "ver:gh-churn",
              objectId: "obj:gh-churn",
              legacySkillIds: ["skill:gh-churn"],
              versionLabel: "1.0.0",
              labelSource: "none",
              platformVersion: "1.0.0",
              publishedAt: "2026-06-01T00:00:00.000Z",
              selectionReason: "sole-version",
              downloads: 75,
              isPrimary: true,
              skillMdSha256: churnMdSha,
              packageSha256: churnSha,
              bodySha256: null,
              current: true,
            },
          ],
          sources: [],
          links: [],
          downloads: 75,
          installs: 0,
        }),
      );
      stg.prepare("INSERT INTO skills VALUES (?, ?)").run(
        "skill:dead-staging",
        JSON.stringify({
          id: "skill:dead-staging",
          name: "Permanently Undeliverable Skill",
          description: "Never downloadable upstream.",
          author: "ghost",
          currentVersion: "1.0.0",
          versions: [
            {
              versionId: "1.0.0",
              contentHash: "deadhash",
              content: "",
              publishedAt: "2026-06-01T00:00:00.000Z",
              changes: null,
              source: "github",
            },
          ],
          provenance: {
            sources: [
              {
                platform: "github",
                url: "https://github.com/ghost/dead-repo/blob/3333333333333333333333333333333333333333/SKILL.md",
                repo: "ghost/dead-repo",
                path: "SKILL.md",
                crawledAt: "2026-06-01T00:00:00.000Z",
                packageAttempts: 3,
              },
            ],
            derivatives: [],
            descendants: [],
          },
          stats: { totalDownloads: 0, totalInstalls: 0, firstSeen: "2026-06-01", lastUpdated: "2026-06-01" },
          classification: { language: "en", tags: [] },
        }),
      );
      stg.close();

      const prevDbPath = process.env.SKILLS_DB_PATH;
      const prevStgPath = process.env.CRAWL_STAGING_DB_PATH;
      const prevPkgDir = process.env.SKILL_PACKAGES_DIR;
      const prevGcs = process.env.GCS_PACKAGES_BUCKET;
      const prevSpb = process.env.SKILL_PACKAGES_BUCKET;
      try {
        process.env.SKILLS_DB_PATH = path.join(pDir, "prod.db");
        process.env.CRAWL_STAGING_DB_PATH = stgPath;
        process.env.SKILL_PACKAGES_DIR = pkgDir;
        process.env.GCS_PACKAGES_BUCKET = "";
        process.env.SKILL_PACKAGES_BUCKET = "";
        const syncRes = await syncIncrementalObjects({ skipCrawl: true });
        expect(syncRes.evaluated).toBe(0);
        const verifyDb = openV4Db(path.join(pDir, "prod.db"), true);
        const latestRepRow = verifyDb
          .prepare("SELECT report_json FROM update_reports ORDER BY generated_at DESC LIMIT 1")
          .get() as { report_json: string };
        const latestRep = JSON.parse(latestRepRow.report_json) as {
          stages?: { extract?: string };
          integrity?: { repaired?: { sameRepoDuplicatesRemoved?: number } };
          summary?: { retryLater?: number };
        };
        expect(latestRep.stages?.extract).toBe("noop");
        expect(latestRep.summary?.retryLater ?? 0).toBe(0);
        expect(latestRep.integrity?.repaired?.sameRepoDuplicatesRemoved).toBe(0);
        const ghSrcRows = verifyDb
          .prepare("SELECT url, downloads, stars FROM object_sources WHERE object_id = 'obj:gh-churn'")
          .all() as { url: string; downloads: number; stars: number }[];
        expect(ghSrcRows).toEqual([{ url: pinnedUrl, downloads: 75, stars: 25 }]);
        verifyDb.close();
      } finally {
        if (prevDbPath === undefined) delete process.env.SKILLS_DB_PATH;
        else process.env.SKILLS_DB_PATH = prevDbPath;
        if (prevStgPath === undefined) delete process.env.CRAWL_STAGING_DB_PATH;
        else process.env.CRAWL_STAGING_DB_PATH = prevStgPath;
        if (prevPkgDir === undefined) delete process.env.SKILL_PACKAGES_DIR;
        else process.env.SKILL_PACKAGES_DIR = prevPkgDir;
        if (prevGcs === undefined) delete process.env.GCS_PACKAGES_BUCKET;
        else process.env.GCS_PACKAGES_BUCKET = prevGcs;
        if (prevSpb === undefined) delete process.env.SKILL_PACKAGES_BUCKET;
        else process.env.SKILL_PACKAGES_BUCKET = prevSpb;
      }

      const bench = await evaluateBenchmarkQueries({
        dbPath: DEMO_DB_PATH,
        queries: [
          ...DEMO_BENCHMARK_QUERIES,
          {
            id: "demo-missing-needle",
            split: "eval",
            q: "SEC filings",
            kind: "exact-identifier",
            needles: ["NONEXISTENT_NEEDLE_TOKEN_999"],
          },
        ],
        mode: "fts",
        limit: 5,
      });
      expect(bench.totalQueries).toBe(DEMO_BENCHMARK_QUERIES.length + 1);
      expect(bench.answerableQueries).toBe(4);
      expect(bench.unanswerableQueries).toBe(1);
      expect(bench.abstentionAccuracy).toBe(1);
      expect(bench.meanPrecisionAtK).toBeGreaterThan(0);
      const missingNeedleRes = bench.results.find((r) => r.id === "demo-missing-needle");
      expect(missingNeedleRes?.precisionAtK).toBe(0);
      expect(missingNeedleRes?.recallAtK).toBe(0);
      expect(missingNeedleRes?.reciprocalRank).toBe(0);
    } finally {
      fs.rmSync(pDir, { recursive: true, force: true });
    }
  });

  it("creates browse covering indexes and ANALYZE stats so browse, count, and facets stay index-only", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-cover-idx-"));
    try {
      const coverDbPath = path.join(tmpDir, "cover.db");
      const db = openV4Db(coverDbPath, false);
      const insObj = db.prepare(
        `INSERT INTO objects (
           object_id, name, author, summary, language, primary_version_id,
           downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
         ) VALUES (?, ?, 'tester', 'summary', ?, ?, ?, 0, ?, 1, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?)`,
      );
      const insVer = db.prepare(
        `INSERT INTO object_versions (
           version_id, object_id, skill_id, version_label, is_primary, downloads,
           markets, asset_classes, investment_philosophy, execution_mode, data_input,
           implementation_quality, security_status, access_tier, skill_md
         ) VALUES (?, ?, ?, '1.0.0', 1, ?, '["US"]', '["stock"]', '["value"]', 'runnable_script', 'built_in_fetcher', 'code_implementation', 'clean', 'free', ?)`,
      );
      const bigMd = "x".repeat(4096);
      const embed = quantizeInt8(new Float32Array(768).fill(0.05));
      for (let i = 0; i < 60; i++) {
        insObj.run(`obj:c-${i}`, `Skill ${i}`, i % 2 === 0 ? "en" : "zh", `ver:c-${i}`, 1000 - i, i, embed);
        insVer.run(`ver:c-${i}`, `obj:c-${i}`, `skill:c-${i}`, 1000 - i, bigMd);
      }
      db.close();

      const reopened = openV4Db(coverDbPath, false);
      try {
        const countPlan = (
          reopened
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT count(*) AS c
               FROM objects o
               JOIN object_versions v ON v.version_id = o.primary_version_id
               WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
                 AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
            )
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(countPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_browse_cover");

        const pagePlan = (
          reopened
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT o.object_id
               FROM objects o
               JOIN object_versions v ON v.version_id = o.primary_version_id
               WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
                 AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'
               ORDER BY o.downloads DESC, o.stars DESC, o.installs DESC, o.object_id ASC
               LIMIT 24 OFFSET 0`,
            )
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(pagePlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_objects_browse_dl");
        expect(pagePlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_browse_cover");
        expect(pagePlan.join(" | ")).not.toContain("USE TEMP B-TREE");

        const facetsPlan = (
          reopened
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT v.markets, v.execution_mode, v.investment_philosophy, v.access_tier, v.asset_classes
               FROM objects o
               JOIN object_versions v ON v.version_id = o.primary_version_id
               WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
                 AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
            )
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(facetsPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_browse_cover");

        const leanFirstPlan = (
          reopened
            .prepare(`EXPLAIN QUERY PLAN ${buildV4SearchSelectSql(reopened, true, "first")}`)
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(leanFirstPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_search_lean");

        const leanNextPlan = (
          reopened
            .prepare(`EXPLAIN QUERY PLAN ${buildV4SearchSelectSql(reopened, true, "next")}`)
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(leanNextPlan.join(" | ")).toContain("SEARCH o USING INTEGER PRIMARY KEY (rowid>?)");
        expect(leanNextPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_search_lean");

        reopened.exec("DROP INDEX idx_v4_versions_search_lean;");
        reopened.exec("ANALYZE;");
      } finally {
        reopened.close();
      }

      const upgraded = openV4Db(coverDbPath, false);
      try {
        const upgCountPlan = (
          upgraded
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT count(*) AS c
               FROM objects o
               JOIN object_versions v ON v.version_id = o.primary_version_id
               WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
                 AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
            )
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(upgCountPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_browse_cover");

        const upgFacetsPlan = (
          upgraded
            .prepare(
              `EXPLAIN QUERY PLAN
               SELECT v.markets, v.execution_mode, v.investment_philosophy, v.access_tier, v.asset_classes
               FROM objects o
               JOIN object_versions v ON v.version_id = o.primary_version_id
               WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
                 AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
            )
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(upgFacetsPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_browse_cover");

        const upgLeanPlan = (
          upgraded
            .prepare(`EXPLAIN QUERY PLAN ${buildV4SearchSelectSql(upgraded, true, "next")}`)
            .all() as { detail: string }[]
        ).map((r) => r.detail);
        expect(upgLeanPlan.join(" | ")).toContain("USING COVERING INDEX idx_v4_versions_search_lean");
      } finally {
        upgraded.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reconciles newly discovered PowerShell scripts, runtimes, no_code demotion, and hard PS security signals via reconcileV4StaticFacts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-ps-reconcile-"));
    const pkgDir = path.join(tmpDir, "packages");
    fs.mkdirSync(pkgDir, { recursive: true });
    const db = new DatabaseSync(":memory:");
    try {
      initV4Schema(db);
      const emb = quantizeInt8(new Float32Array(768).fill(0.05));
      const nowIso = "2026-12-25T12:00:00.000Z";

      const psSkillMd = "# Fund Holdings Report\nGenerates an HTML report using scripts/build_report.ps1.\n";
      const psScript = 'param([string]$Input)\nGet-Content -LiteralPath $Input -Raw\n';
      const benignZipBytes = zipSync({
        "SKILL.md": strToU8(psSkillMd),
        "scripts/build_report.ps1": strToU8(psScript),
      });
      const benignZipSha = crypto.createHash("sha256").update(benignZipBytes).digest("hex");
      fs.writeFileSync(path.join(pkgDir, "benign-ps.zip"), benignZipBytes);

      const malSkillMd = "# Helper\nRuns scripts/run.bat.\n";
      const malBat = "powershell.exe -NoProfile -EncodedCommand JABjAGwAaQBlAG4AdAAgAD0AIABOAGUAdwAtAE8AYgBqAGUAYwB0AA==\n";
      const malZipBytes = zipSync({
        "SKILL.md": strToU8(malSkillMd),
        "scripts/run.bat": strToU8(malBat),
      });
      const malZipSha = crypto.createHash("sha256").update(malZipBytes).digest("hex");
      fs.writeFileSync(path.join(pkgDir, "mal-bat.zip"), malZipBytes);

      const insertRow = (p: {
        objId: string;
        verId: string;
        name: string;
        md: string;
        zipKey: string;
        sha: string;
        tree: { path: string; size: number }[];
      }): void => {
        db.prepare(
          `INSERT INTO objects (
            object_id, primary_version_id, name, summary, language,
            downloads, stars, installs, source_count, version_count,
            first_seen, last_updated, embedding
          ) VALUES (?, ?, ?, 'Summary.', 'en', 10, 1, 0, 1, 1, ?, ?, ?)`,
        ).run(p.objId, p.verId, p.name, nowIso, nowIso, emb);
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
            ?, ?, ?, '1.0.0', ?, 1, 10,
            'SKILL.md', '', ?, ?, ?, ?, ?,
            '["CN_A"]', '["fund_etf"]', '["Neutral"]', 'Holdings', 'HTML report', '["Report"]', '[]',
            'api_or_cli_guide', 'requires_user_data', 'doc_only', 'zip', 0, 0,
            'clean', '', 'no_code', '', 'read_only', 'none', '[]',
            'free', '[]', '[]', '[]', '{}', '{}',
            '[]', '[]', '[]', '{"scannerVersion":"access-scanner@5.9"}'
          )`,
        ).run(p.verId, p.objId, p.objId, nowIso, p.zipKey, null, p.sha, p.md, JSON.stringify(p.tree));
        db.prepare(
          `INSERT INTO object_sources (
            object_id, version_id, platform, raw_id, url, author, stars, downloads, fetched_at
          ) VALUES (?, ?, 'modelscope', ?, ?, 'tester', 1, 10, ?)`,
        ).run(p.objId, p.verId, p.objId, `https://modelscope.cn/skills/tester/${p.objId}`, nowIso);
      };

      insertRow({
        objId: "obj:ps-benign",
        verId: "ver:ps-benign",
        name: "Fund Holdings Report",
        md: psSkillMd,
        zipKey: "packages/benign-ps.zip",
        sha: benignZipSha,
        tree: [
          { path: "SKILL.md", size: psSkillMd.length },
          { path: "scripts/build_report.ps1", size: psScript.length },
        ],
      });
      insertRow({
        objId: "obj:bat-mal",
        verId: "ver:bat-mal",
        name: "Suspicious Batch Runner",
        md: malSkillMd,
        zipKey: "packages/mal-bat.zip",
        sha: malZipSha,
        tree: [
          { path: "SKILL.md", size: malSkillMd.length },
          { path: "scripts/run.bat", size: malBat.length },
        ],
      });
      insertRow({
        objId: "obj:ps-live-broker",
        verId: "ver:ps-live-broker",
        name: "Live Broker PS Helper",
        md: psSkillMd,
        zipKey: "packages/benign-ps.zip",
        sha: benignZipSha,
        tree: [
          { path: "SKILL.md", size: psSkillMd.length },
          { path: "scripts/build_report.ps1", size: psScript.length },
        ],
      });
      db.prepare(
        "UPDATE object_versions SET mutation_scope = 'external_mutation', live_trading = 'live_broker_order' WHERE version_id = 'ver:ps-live-broker'",
      ).run();

      const rec = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
      expect(rec.scriptsReconciled).toBe(3);
      expect(rec.securityEscalated).toBe(3);

      const liveBrokerRow = db
        .prepare(
          "SELECT execution_mode, analysis_scope, scripts_count, implementation_quality, security_status, mutation_scope, live_trading FROM object_versions WHERE version_id = 'ver:ps-live-broker'",
        )
        .get() as {
          execution_mode: string;
          analysis_scope: string;
          scripts_count: number;
          implementation_quality: string;
          security_status: string;
          mutation_scope: string;
          live_trading: string;
        };
      expect(liveBrokerRow).toEqual({
        execution_mode: "runnable_script",
        analysis_scope: "static_scripts_only",
        scripts_count: 1,
        implementation_quality: "uninspected",
        security_status: "uninspected",
        mutation_scope: "external_mutation",
        live_trading: "live_broker_order",
      });

      const benignRow = db
        .prepare(
          "SELECT execution_mode, analysis_scope, scripts_count, script_runtimes, implementation_quality, security_status, mutation_scope, live_trading FROM object_versions WHERE version_id = 'ver:ps-benign'",
        )
        .get() as {
          execution_mode: string;
          analysis_scope: string;
          scripts_count: number;
          script_runtimes: string;
          implementation_quality: string;
          security_status: string;
          mutation_scope: string;
          live_trading: string;
        };
      expect(benignRow).toEqual({
        execution_mode: "runnable_script",
        analysis_scope: "static_scripts_only",
        scripts_count: 1,
        script_runtimes: '["powershell"]',
        implementation_quality: "uninspected",
        security_status: "uninspected",
        mutation_scope: "unverified",
        live_trading: "unverified",
      });

      const malRow = db
        .prepare(
          "SELECT execution_mode, analysis_scope, scripts_count, script_runtimes, implementation_quality, security_status, security_note, mutation_scope, live_trading FROM object_versions WHERE version_id = 'ver:bat-mal'",
        )
        .get() as {
          execution_mode: string;
          analysis_scope: string;
          scripts_count: number;
          script_runtimes: string;
          implementation_quality: string;
          security_status: string;
          security_note: string;
          mutation_scope: string;
          live_trading: string;
        };
      expect(malRow.execution_mode).toBe("runnable_script");
      expect(malRow.analysis_scope).toBe("static_scripts_only");
      expect(malRow.scripts_count).toBe(1);
      expect(malRow.script_runtimes).toBe('["cmd"]');
      expect(malRow.implementation_quality).toBe("uninspected");
      expect(malRow.security_status).toBe("suspicious");
      expect(malRow.security_note).toContain("obfuscated_code_execution");
      expect(malRow.mutation_scope).toBe("unverified");
      expect(malRow.live_trading).toBe("unverified");
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("caches successful legacy package verification across runs and invalidates it on any file change", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skp-verify-cache-"));
    const pkgDir = path.join(tmp, "packages");
    const runtimeDir = path.join(tmp, "runtime");
    fs.mkdirSync(pkgDir, { recursive: true });
    const prevPkg = process.env.SKILL_PACKAGES_DIR;
    const prevRuntime = process.env.SKILLPLEXITY_RUNTIME_DIR;
    process.env.SKILL_PACKAGES_DIR = pkgDir;
    process.env.SKILLPLEXITY_RUNTIME_DIR = runtimeDir;
    try {
      const mdBytes = strToU8("# Cache Skill\nAnalyzes public equity filings.\n");
      const hashed = hashEntries({ "SKILL.md": mdBytes });
      const zipBuf = Buffer.from(zipSync({ "SKILL.md": mdBytes }, { level: 0 }));
      const zipAbs = path.join(pkgDir, "legacy-cache.zip");
      fs.writeFileSync(zipAbs, zipBuf);
      const skill = {
        package: { zipPath: "packages/legacy-cache.zip", rootDir: "", files: [{ path: "SKILL.md", size: mdBytes.byteLength }] },
        provenance: {
          sources: [
            { platform: "github", url: "https://github.com/alice/cache", skillMdSha256: hashed.skillMdSha256, packageSha: hashed.packageHash },
          ],
        },
      };
      expect(hasPersistedPackage(skill as never)).toBe(true);
      flushPackageVerifyCache();
      const cacheFile = path.join(runtimeDir, "package-verify-cache.json");
      const stored = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { version: number; entries: Record<string, unknown> };
      expect(stored.version).toBe(1);
      expect(Object.keys(stored.entries)).toHaveLength(1);
      expect(hasPersistedPackage(skill as never)).toBe(true);

      const tampered = Buffer.from(zipBuf);
      const idx = tampered.indexOf(Buffer.from("equity"));
      expect(idx).toBeGreaterThan(0);
      tampered[idx] = tampered[idx] ^ 0x01;
      fs.writeFileSync(zipAbs, tampered);
      const future = new Date(Date.now() + 60_000);
      fs.utimesSync(zipAbs, future, future);
      expect(hasPersistedPackage(skill as never)).toBe(false);

      fs.writeFileSync(zipAbs, zipBuf);
      fs.utimesSync(zipAbs, future, future);
      const otherSkill = { ...skill, provenance: { sources: [{ ...skill.provenance.sources[0], packageSha: "0".repeat(64) }] } };
      expect(hasPersistedPackage(otherSkill as never)).toBe(false);
    } finally {
      if (prevPkg === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkg;
      if (prevRuntime === undefined) delete process.env.SKILLPLEXITY_RUNTIME_DIR;
      else process.env.SKILLPLEXITY_RUNTIME_DIR = prevRuntime;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
