import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { zipSync, strToU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DB_PATH } from "../../src/core/db.js";
import { quantizeInt8, type GeminiV3Client } from "../../src/core/gemini-client.js";
import { exportPublicIndexDb } from "../../src/pipeline/export-public-db.js";
import { executeTakedown } from "../../src/pipeline/takedown.js";
import { createV3App } from "../../src/server/api.js";

describe("regression: API, filters, 5 downstream compatibility contracts, takedown & public export", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-reg-"));
  const testDbPath = path.join(tmpDir, "test-skills.db");
  const testZipPath = path.join(tmpDir, "demo-pkg.zip");

  let app: ReturnType<typeof createV3App>["app"];
  let dbHandle: ReturnType<typeof createV3App>["db"];
  let secObjectId = "";
  let secPrevVersionId = "";
  let optionsObjectId = "";
  let optionsSkillId = "";

  beforeAll(() => {
    fs.copyFileSync(DEMO_DB_PATH, testDbPath);
    const zipBytes = zipSync({
      "SKILL.md": strToU8("# Options Volatility Surface Toolkit\n"),
      "scripts/calc_iv.py": strToU8("print('iv=0.28')\n"),
    });
    fs.writeFileSync(testZipPath, zipBytes);

    const wdb = new DatabaseSync(testDbPath);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const isoDaysAgo = (d: number): string => new Date(nowMs - d * 86_400_000).toISOString();
    const setPrimaryUpdated = (nameLike: string, iso: string): void => {
      wdb.prepare("UPDATE objects SET last_updated = ? WHERE name LIKE ?").run(iso, nameLike);
      wdb
        .prepare(
          `UPDATE object_versions SET published_at = ?
           WHERE version_id IN (SELECT primary_version_id FROM objects WHERE name LIKE ?)`,
        )
        .run(iso, nameLike);
      wdb
        .prepare(
          `UPDATE object_sources SET fetched_at = ?
           WHERE object_id IN (SELECT object_id FROM objects WHERE name LIKE ?)`,
        )
        .run(nowIso, nameLike);
    };
    setPrimaryUpdated("%SEC EDGAR%", isoDaysAgo(0.1));
    setPrimaryUpdated("%Options Volatility%", isoDaysAgo(10));
    setPrimaryUpdated("%Semiconductor%", isoDaysAgo(120));

    const secRow = wdb
      .prepare("SELECT object_id FROM objects WHERE name LIKE '%SEC EDGAR%'")
      .get() as { object_id: string };
    secObjectId = secRow.object_id;
    const prevVer = wdb
      .prepare("SELECT version_id FROM object_versions WHERE object_id = ? AND is_primary = 0")
      .get(secObjectId) as { version_id: string };
    secPrevVersionId = prevVer.version_id;

    const optRow = wdb
      .prepare("SELECT o.object_id, v.skill_id, v.version_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE o.name LIKE '%Options Volatility%'")
      .get() as { object_id: string; skill_id: string; version_id: string };
    optionsObjectId = optRow.object_id;
    optionsSkillId = optRow.skill_id;

    wdb
      .prepare("UPDATE object_versions SET zip_key = ?, file_tree = ? WHERE version_id = ?")
      .run(
        testZipPath,
        JSON.stringify([
          { path: "SKILL.md", size: 36 },
          { path: "scripts/calc_iv.py", size: 17 },
        ]),
        optRow.version_id,
      );
    wdb
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('gcs_bucket', 'internal-private-bucket')")
      .run();
    wdb.close();

    const created = createV3App({ dbPath: testDbPath, geminiClient: null, enableLogger: false });
    app = created.app;
    dbHandle = created.db;
  });

  afterAll(() => {
    dbHandle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.ENABLE_PACKAGE_DOWNLOAD;
    delete process.env.ENABLE_FILE_INSPECTION;
    delete process.env.PACKAGE_DOWNLOAD_TOKEN;
  });

  it("serves health, stats, and static SPA assets", async () => {
    delete process.env.ENABLE_FILE_INSPECTION;
    const h = await app.request("/health");
    expect(h.status).toBe(200);
    expect(h.headers.get("x-content-type-options")).toBe("nosniff");
    expect(h.headers.get("x-frame-options")).toBe("DENY");
    expect(h.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    const hJson = (await h.json()) as { ok: boolean; objects: number; fileInspectionEnabled: boolean };
    expect(hJson.ok).toBe(true);
    expect(hJson.objects).toBe(15);
    expect(hJson.fileInspectionEnabled).toBe(false);

    const htmlRes = await app.request("/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("script-src 'self'");

    const s = await app.request("/stats");
    expect(s.status).toBe(200);
    const sJson = (await s.json()) as { meta?: Record<string, string> };
    expect("gcs_bucket" in (sJson.meta ?? {})).toBe(false);
    expect(JSON.stringify(sJson)).not.toContain("internal-private-bucket");

    const html = await app.request("/");
    expect(html.status).toBe(200);
    expect(await html.text()).toContain("Skillplexity");
  });

  it("filters accurately across all 7 homepage dimensions", async () => {
    const byType = await app.request("/objects/search?executionMode=methodology_guide");
    const byTypeJson = (await byType.json()) as { data: { taxonomy: { executionMode: string } }[] };
    expect(byTypeJson.data.length).toBeGreaterThan(0);
    expect(byTypeJson.data.every((x) => x.taxonomy.executionMode === "methodology_guide")).toBe(true);

    const byMarket = await app.request("/objects/search?market=CN_A");
    const byMarketJson = (await byMarket.json()) as { data: { taxonomy: { toolCoverageMarkets: string[] } }[] };
    expect(byMarketJson.data.length).toBe(1);
    expect(byMarketJson.data[0].taxonomy.toolCoverageMarkets).toContain("CN_A");

    const byAsset = await app.request("/objects/search?assetClass=crypto");
    const byAssetJson = (await byAsset.json()) as { data: { taxonomy: { assetClasses: string[] } }[] };
    expect(byAssetJson.data.length).toBeGreaterThan(0);
    expect(byAssetJson.data.every((x) => x.taxonomy.assetClasses.includes("crypto"))).toBe(true);

    const byPhil = await app.request("/objects/search?investmentPhilosophy=Neutral");
    const byPhilJson = (await byPhil.json()) as { data: { taxonomy: { investmentPhilosophy: string[] } }[] };
    expect(byPhilJson.data.length).toBeGreaterThan(0);
    expect(byPhilJson.data.every((x) => x.taxonomy.investmentPhilosophy.includes("Neutral"))).toBe(true);

    const byAccessTier = await app.request("/objects/search?accessTier=paid");
    const byAccessTierJson = (await byAccessTier.json()) as { data: { taxonomy: { accessTier: string } }[] };
    expect(byAccessTierJson.data.length).toBe(1);
    expect(byAccessTierJson.data[0].taxonomy.accessTier).toBe("paid");

    const byLang = await app.request("/objects/search?language=es");
    const byLangJson = (await byLang.json()) as { data: { language: string }[] };
    expect(byLangJson.data.length).toBe(1);
    expect(byLangJson.data[0].language).toBe("es");

    const by1d = await app.request("/objects/search?updatedWithin=1d");
    const by1dJson = (await by1d.json()) as { total: number };
    const by90d = await app.request("/objects/search?updatedWithin=90d");
    const by90dJson = (await by90d.json()) as { total: number };
    expect(by1dJson.total).toBeGreaterThanOrEqual(1);
    expect(by90dJson.total).toBeGreaterThan(by1dJson.total);
    expect(by90dJson.total).toBeLessThan(15);
  });

  it("runs offline FTS5 search with filter scoping and clean abstention", async () => {
    const hit = await app.request("/objects/search?q=POLYGON_API_KEY&assetClass=option");
    const hitJson = (await hit.json()) as { mode: string; data: { objectId: string }[] };
    expect(hitJson.mode).toBe("search");
    expect(hitJson.data.some((d) => d.objectId === optionsObjectId)).toBe(true);

    const miss = await app.request("/objects/search?q=POLYGON_API_KEY&assetClass=bond");
    const missJson = (await miss.json()) as { abstained: boolean; data: unknown[] };
    expect(missJson.abstained).toBe(true);
    expect(missJson.data).toHaveLength(0);

    const missPage2 = await app.request("/objects/search?q=POLYGON_API_KEY&assetClass=bond&page=2");
    const missPage2Json = (await missPage2.json()) as { abstained: boolean; data: unknown[] };
    expect(missPage2Json.abstained).toBe(true);
    expect(missPage2Json.data).toHaveLength(0);

    const hitPage2 = await app.request("/objects/search?q=POLYGON_API_KEY&assetClass=option&page=2");
    const hitPage2Json = (await hitPage2.json()) as { abstained: boolean; data: unknown[] };
    expect(hitPage2Json.abstained).toBe(false);
    expect(hitPage2Json.data).toHaveLength(0);
  });

  it("supports multi-version object inspection and guards companion file reading publicly", async () => {
    delete process.env.ENABLE_FILE_INSPECTION;
    delete process.env.PACKAGE_DOWNLOAD_TOKEN;

    const objRes = await app.request(`/objects/${encodeURIComponent(secObjectId)}`);
    expect(objRes.status).toBe(200);
    const objJson = (await objRes.json()) as {
      versions: { versionId: string; entryPath: string; hasOwnFiles: boolean }[];
    };
    expect(objJson.versions.length).toBe(2);
    expect(objJson.versions.every((v) => v.hasOwnFiles === true && v.entryPath === "SKILL.md")).toBe(true);

    const prevWiki = await app.request(
      `/objects/${encodeURIComponent(secObjectId)}/wiki?versionId=${encodeURIComponent(secPrevVersionId)}`,
    );
    expect(prevWiki.status).toBe(200);
    const prevWikiJson = (await prevWiki.json()) as {
      primarySkillId: string;
      versionId: string;
      entryPath: string;
      hasOwnFiles: boolean;
    };
    expect(prevWikiJson.versionId).toBe(secPrevVersionId);
    expect(prevWikiJson.entryPath).toBe("SKILL.md");
    expect(prevWikiJson.hasOwnFiles).toBe(true);

    const publicPrimaryMd = await app.request(
      `/skills/${encodeURIComponent(prevWikiJson.primarySkillId)}/file?path=SKILL.md`,
    );
    expect(publicPrimaryMd.status).toBe(200);
    expect(await publicPrimaryMd.text()).toContain("v2.0.0");

    const publicCompanionDenied = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=scripts/calc_iv.py`,
    );
    expect(publicCompanionDenied.status).toBe(403);

    const nestedSkillMdDenied = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=sub/SKILL.md`,
    );
    expect(nestedSkillMdDenied.status).toBe(403);

    const customDb = new DatabaseSync(testDbPath);
    const origVer = customDb
      .prepare("SELECT entry_path, file_tree FROM object_versions WHERE version_id = ?")
      .get(secPrevVersionId) as { entry_path: string; file_tree: string };
    try {
      customDb
        .prepare("UPDATE object_versions SET entry_path = ?, file_tree = ? WHERE version_id = ?")
        .run(
          "valuation_skill.md",
          JSON.stringify([
            { path: "release..notes/valuation_skill.md", size: 64, sha256: "abc" },
            { path: "release..notes/helper.py", size: 32, sha256: "def" },
          ]),
          secPrevVersionId,
        );
      const customWiki = await app.request(
        `/objects/${encodeURIComponent(secObjectId)}/wiki?versionId=${encodeURIComponent(secPrevVersionId)}`,
      );
      expect(customWiki.status).toBe(200);
      const customWikiJson = (await customWiki.json()) as { entryPath: string; primarySkillId: string };
      expect(customWikiJson.entryPath).toBe("release..notes/valuation_skill.md");

      const wrappedEntryRes = await app.request(
        `/skills/${encodeURIComponent(customWikiJson.primarySkillId)}/file?path=${encodeURIComponent("release..notes/valuation_skill.md")}`,
      );
      expect(wrappedEntryRes.status).toBe(200);
      expect(await wrappedEntryRes.text()).toContain("v2.0.0");

      const customEntryRes = await app.request(
        `/skills/${encodeURIComponent(customWikiJson.primarySkillId)}/file?path=valuation_skill.md`,
      );
      expect(customEntryRes.status).toBe(200);
      expect(await customEntryRes.text()).toContain("v2.0.0");

      const defaultEntryRes = await app.request(
        `/skills/${encodeURIComponent(customWikiJson.primarySkillId)}/file`,
      );
      expect(defaultEntryRes.status).toBe(200);
      expect(await defaultEntryRes.text()).toContain("v2.0.0");

      const wrappedCompanionRes = await app.request(
        `/skills/${encodeURIComponent(customWikiJson.primarySkillId)}/file?path=${encodeURIComponent("release..notes/helper.py")}`,
      );
      expect(wrappedCompanionRes.status).toBe(403);
    } finally {
      customDb
        .prepare("UPDATE object_versions SET entry_path = ?, file_tree = ? WHERE version_id = ?")
        .run(origVer.entry_path, origVer.file_tree, secPrevVersionId);
      customDb.close();
    }

    process.env.ENABLE_FILE_INSPECTION = "true";
    try {
      const enabledHealth = await app.request("/health");
      const enabledHealthJson = (await enabledHealth.json()) as { fileInspectionEnabled: boolean };
      expect(enabledHealthJson.fileInspectionEnabled).toBe(true);

      const companionAllowed = await app.request(
        `/skills/${encodeURIComponent(optionsSkillId)}/file?path=scripts/calc_iv.py`,
      );
      expect(companionAllowed.status).toBe(200);
      expect(await companionAllowed.text()).toContain("iv=0.28");
    } finally {
      delete process.env.ENABLE_FILE_INSPECTION;
    }
  });

  it("preserves all 5 downstream compatibility contracts and protects file and package.zip downloads", async () => {
    delete process.env.ENABLE_PACKAGE_DOWNLOAD;
    delete process.env.ENABLE_FILE_INSPECTION;
    delete process.env.PACKAGE_DOWNLOAD_TOKEN;

    const browse = await app.request("/browse?limit=5&accessTier=free");
    expect(browse.status).toBe(200);
    const browseJson = (await browse.json()) as { total: number; data: { id: string; objectId: string }[] };
    expect(browseJson.total).toBeGreaterThan(0);
    expect(browseJson.data.length).toBeLessThanOrEqual(5);

    const facets = await app.request("/browse/facets");
    expect(facets.status).toBe(200);
    const facetsJson = (await facets.json()) as {
      total: number;
      accessTiers: unknown[];
      markets: unknown[];
    };
    expect(facetsJson.total).toBe(15);
    expect(facetsJson.accessTiers.length).toBe(4);
    expect("accessPricings" in facetsJson).toBe(false);

    const skillRes = await app.request(`/skills/${encodeURIComponent(optionsSkillId)}`);
    expect(skillRes.status).toBe(200);
    const skillJson = (await skillRes.json()) as { id: string; objectId: string };
    expect(skillJson.objectId).toBe(optionsObjectId);

    const accessRes = await app.request(`/skills/${encodeURIComponent(optionsSkillId)}/access`);
    expect(accessRes.status).toBe(200);
    const accessJson = (await accessRes.json()) as {
      access: { schema_version: string; external_api: { required: boolean } };
    };
    expect(accessJson.access.schema_version).toBe("skill-access@1");
    expect(accessJson.access.external_api.required).toBe(true);

    const publicFileBlocked = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=scripts/calc_iv.py`,
    );
    expect(publicFileBlocked.status).toBe(403);

    process.env.PACKAGE_DOWNLOAD_TOKEN = "internal-eval-secret";

    const authedFile = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=scripts/calc_iv.py`,
      { headers: { Authorization: "Bearer internal-eval-secret" } },
    );
    expect(authedFile.status).toBe(200);
    expect(authedFile.headers.get("cache-control")).toBe("private, no-store");
    expect(authedFile.headers.get("vary")).toBe("Authorization");
    expect(await authedFile.text()).toContain("iv=0.28");

    const traversal = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=../secret.txt`,
      { headers: { Authorization: "Bearer internal-eval-secret" } },
    );
    expect(traversal.status).toBe(400);

    const blocked = await app.request(`/skills/${encodeURIComponent(optionsSkillId)}/package.zip`);
    expect(blocked.status).toBe(403);

    const objZipBlocked = await app.request(
      `/objects/${encodeURIComponent(optionsObjectId)}/versions/${encodeURIComponent(secPrevVersionId)}/package.zip`,
    );
    expect(objZipBlocked.status).toBe(403);

    const wrongToken = await app.request(`/skills/${encodeURIComponent(optionsSkillId)}/package.zip`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrongToken.status).toBe(403);

    const authed = await app.request(`/skills/${encodeURIComponent(optionsSkillId)}/package.zip`, {
      headers: { Authorization: "Bearer internal-eval-secret" },
    });
    expect(authed.status).toBe(200);
    expect(authed.headers.get("content-type")).toBe("application/zip");
    expect(authed.headers.get("cache-control")).toBe("private, no-store");
    expect(authed.headers.get("vary")).toBe("Authorization");

    delete process.env.PACKAGE_DOWNLOAD_TOKEN;

    const malformed = await app.request("/skills/%ZZ");
    expect(malformed.status).toBe(404);
  });

  it("enforces Skill Lab /api/objects/* install resolution, version isolation, takedown invalidation, timeouts, and rate limits", async () => {
    const installDbPath = path.join(tmpDir, "install-reg.db");
    const optOutPath = path.join(tmpDir, "install-opt-out.json");
    fs.copyFileSync(testDbPath, installDbPath);

    const commitV1 = "1".repeat(40);
    const commitV2 = "2".repeat(40);
    const wdb = new DatabaseSync(installDbPath);
    const secPrimary = (
      wdb
        .prepare("SELECT primary_version_id FROM objects WHERE object_id = ?")
        .get(secObjectId) as { primary_version_id: string }
    ).primary_version_id;
    wdb
      .prepare("UPDATE object_sources SET url = ?, author = 'demo-quant' WHERE object_id = ? AND version_id = ?")
      .run(
        `https://github.com/demo-quant/sec-edgar/blob/${commitV2}/skills/v2/SKILL.md`,
        secObjectId,
        secPrimary,
      );
    wdb
      .prepare("UPDATE object_versions SET root_dir = 'skills/v2', skill_md = '---\nname: sec-edgar\n---\n# SEC EDGAR v2\n' WHERE version_id = ?")
      .run(secPrimary);

    const optPrimary = (
      wdb
        .prepare("SELECT primary_version_id FROM objects WHERE object_id = ?")
        .get(optionsObjectId) as { primary_version_id: string }
    ).primary_version_id;
    wdb
      .prepare("UPDATE object_sources SET url = ?, author = 'vol-research' WHERE object_id = ? AND version_id = ?")
      .run("https://clawhub.ai/vol-research/us-options-iv-surface", optionsObjectId, optPrimary);
    wdb.close();

    let simulateTimeout = false;
    const created = createV3App({
      dbPath: installDbPath,
      geminiClient: null,
      enableLogger: false,
      ingressRateLimit: { maxRequests: 25, windowMs: 60_000 },
      installResolverOptions: {
        optOutPath,
        fetchProvider: (req) => {
          if (simulateTimeout) {
            return Promise.reject(new Error("timeout"));
          }
          if (req.provider === "github") {
            return Promise.resolve({
              status: 200,
              bodyText: JSON.stringify([{ name: "SKILL.md", type: "file" }]),
            });
          }
          return Promise.resolve({
            status: 200,
            bodyText: JSON.stringify({
              skill: { slug: "us-options-iv-surface" },
              owner: { handle: "vol-research" },
              latestVersion: { version: "1.4.2" },
            }),
          });
        },
      },
    });

    try {
      const apiSearch = await created.app.request("/api/objects/search?q=EDGAR&limit=5");
      expect(apiSearch.status).toBe(200);
      const apiObj = await created.app.request(`/api/objects/${encodeURIComponent(secObjectId)}`);
      expect(apiObj.status).toBe(200);

      const legacyDenied = await created.app.request(
        `/api/objects/${encodeURIComponent(optionsSkillId)}/install?agent=openclaw`,
      );
      expect(legacyDenied.status).toBe(404);
      const legacyJson = (await legacyDenied.json()) as { error: { code: string } };
      expect(legacyJson.error.code).toBe("unknown_object");

      const placeholderDenied = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?versionId=v2&agent=codex`,
      );
      expect(placeholderDenied.status).toBe(404);
      expect(((await placeholderDenied.json()) as { error: { code: string } }).error.code).toBe("unknown_version");

      const crossObjectDenied = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?versionId=${encodeURIComponent(optPrimary)}&agent=codex`,
      );
      expect(crossObjectDenied.status).toBe(404);
      expect(((await crossObjectDenied.json()) as { error: { code: string } }).error.code).toBe("unknown_version");

      const badParam = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?unknown=1`,
      );
      expect(badParam.status).toBe(400);
      expect(((await badParam.json()) as { error: { code: string } }).error.code).toBe("invalid_parameter");

      const repeatedParam = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?agent=codex&agent=openclaw`,
      );
      expect(repeatedParam.status).toBe(400);

      const missingSource = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?versionId=${encodeURIComponent(secPrevVersionId)}&agent=codex`,
      );
      expect(missingSource.status).toBe(200);
      expect(missingSource.headers.get("cache-control")).toBe("no-store");
      const missingJson = (await missingSource.json()) as {
        versionId: string;
        installation: { status: string; reason: string; argv: unknown };
      };
      expect(missingJson.versionId).toBe(secPrevVersionId);
      expect(missingJson.installation.status).toBe("unavailable");
      expect(missingJson.installation.reason).toBe("no_source");
      expect(missingJson.installation.argv).toBeNull();

      const wdb2 = new DatabaseSync(installDbPath);
      wdb2
        .prepare(
          `INSERT INTO object_sources (
            object_id, version_id, platform, url, raw_id, author, downloads,
            stars, license, fetched_at
          ) VALUES (?, ?, 'github', ?, '', 'demo-quant', 10, NULL, 'MIT', '2026-12-01T00:00:00Z')`,
        )
        .run(
          secObjectId,
          secPrevVersionId,
          `https://github.com/demo-quant/sec-edgar/blob/${commitV1}/skills/v1/SKILL.md`,
        );
      wdb2
        .prepare("UPDATE object_versions SET root_dir = 'skills/v1', skill_md = '---\nname: sec-edgar\n---\n# SEC EDGAR v1\n' WHERE version_id = ?")
        .run(secPrevVersionId);
      wdb2.close();

      const pinnedPrev = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?versionId=${encodeURIComponent(secPrevVersionId)}&agent=codex`,
      );
      expect(pinnedPrev.status).toBe(200);
      const pinnedPrevJson = (await pinnedPrev.json()) as {
        versionId: string;
        installation: { status: string; sourceUrl: string; argv: string[] };
      };
      expect(pinnedPrevJson.versionId).toBe(secPrevVersionId);
      expect(pinnedPrevJson.installation.status).toBe("verified");
      expect(pinnedPrevJson.installation.sourceUrl).toContain(commitV1);

      const wdbPrimaryFlip = new DatabaseSync(installDbPath);
      wdbPrimaryFlip
        .prepare("UPDATE objects SET primary_version_id = ? WHERE object_id = ?")
        .run(secPrevVersionId, secObjectId);
      wdbPrimaryFlip.close();

      const explicitOldPrimary = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?versionId=${encodeURIComponent(secPrimary)}&agent=codex`,
      );
      expect(explicitOldPrimary.status).toBe(200);
      const explicitOldPrimaryJson = (await explicitOldPrimary.json()) as {
        versionId: string;
        installation: { status: string; sourceUrl: string };
      };
      expect(explicitOldPrimaryJson.versionId).toBe(secPrimary);
      expect(explicitOldPrimaryJson.installation.sourceUrl).toContain(commitV2);

      const warmed = await created.app.request(
        `/api/objects/${encodeURIComponent(optionsObjectId)}/install?agent=openclaw`,
      );
      expect(warmed.status).toBe(200);
      expect(((await warmed.json()) as { installation: { status: string } }).installation.status).toBe("verified");

      executeTakedown({
        idOrUrl: optionsObjectId,
        reason: "author-request",
        dbPath: installDbPath,
        optOutPath,
        packagesDir: tmpDir,
        deleteGcs: false,
      });

      const afterTakedown = await created.app.request(
        `/api/objects/${encodeURIComponent(optionsObjectId)}/install?agent=openclaw`,
      );
      expect(afterTakedown.status).toBe(404);
      expect(((await afterTakedown.json()) as { error: { code: string } }).error.code).toBe("unknown_object");

      created.installResolver.clearCache();
      simulateTimeout = true;
      const timedOut = await created.app.request(
        `/api/objects/${encodeURIComponent(secObjectId)}/install?agent=codex`,
      );
      expect(timedOut.status).toBe(200);
      const timedOutJson = (await timedOut.json()) as {
        installation: { status: string; reason: string; argv: unknown };
      };
      expect(timedOutJson.installation.status).toBe("link_only");
      expect(timedOutJson.installation.reason).toBe("check_failed");
      expect(timedOutJson.installation.argv).toBeNull();
    } finally {
      created.db.close();
    }

    const throttled = createV3App({
      dbPath: installDbPath,
      geminiClient: null,
      enableLogger: false,
      ingressRateLimit: { maxRequests: 1, windowMs: 60_000 },
    });
    try {
      const ok1 = await throttled.app.request(`/api/objects/${encodeURIComponent(secObjectId)}/install`, {
        headers: { "X-Forwarded-For": "198.51.100.7" },
      });
      expect(ok1.status).toBe(200);

      const limited = await throttled.app.request(`/api/objects/${encodeURIComponent(secObjectId)}/install`, {
        headers: { "X-Forwarded-For": "198.51.100.7" },
      });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      throttled.db.close();
    }
  });

  it("serves daily update reports and separates new vs updated counts without treating v3 gate rejections as removals", async () => {
    const list = await app.request("/update-reports");
    expect(list.status).toBe(200);
    const listJson = (await list.json()) as {
      total: number;
      data: {
        id: string;
        newCount: number | null;
        updatedCount: number;
        addedCount: number | null;
        deletedCount: number | null;
      }[];
    };
    expect(listJson.total).toBe(1);
    expect(listJson.data[0].newCount).toBe(15);
    expect(listJson.data[0].updatedCount).toBe(0);
    expect(listJson.data[0].deletedCount).toBe(0);

    const latest = await app.request("/update-report");
    expect(latest.status).toBe(200);

    const byId = await app.request(`/update-reports/${encodeURIComponent(listJson.data[0].id)}`);
    expect(byId.status).toBe(200);

    const wdb = new DatabaseSync(testDbPath);
    const reportId = "2026-12-18T09-01-54-000Z";
    const summaryOnlyId = "2026-08-19T13-37-36-424Z";
    const legacyChurnId = "2026-12-14T08-17-01-692Z";
    const malformedNullId = "2026-08-01T00-00-00-000Z";
    const malformedShapeId = "2026-08-02T00-00-00-000Z";
    const insReport = wdb.prepare("INSERT OR REPLACE INTO update_reports VALUES (?, ?, ?)");
    insReport.run(
      reportId,
      "2026-12-18T09:01:54.000Z",
      JSON.stringify({
        date: "2026-12-18",
        runAt: "2026-12-18T09:01:54.000Z",
        generatedAt: "2026-12-18T09:01:54.000Z",
        pipeline: "daily-refresh-v3",
        corpusBefore: 100,
        corpusAfter: 102,
        netDelta: 2,
        addedCount: 3,
        deletedCount: 4,
        removedRealCount: 4,
        churnedCount: 0,
        added: [
          { name: "New Skill A", source: "github", assetClass: "stock", updated: false },
          { name: "New Skill B", source: "clawhub", assetClass: "crypto", updated: false },
          { name: "Updated Skill C", source: "github", assetClass: "option", updated: true },
        ],
        deleted: [
          { name: "Rejected Husk", source: "github", reason: "non-investment (p=0.10)" },
          { name: "Thin Stub", source: "skillsmp", reason: "non-substantive (p=0.35)" },
          { name: "Tiny Stub", source: "clawhub", reason: "empty-or-tiny-skill-md" },
          { name: "Blocked Item", source: "github", reason: "gemini-prohibited-content" },
        ],
      }),
    );
    insReport.run(
      summaryOnlyId,
      "2026-08-19T13:37:36.424Z",
      JSON.stringify({
        runAt: "2026-08-19T13:37:36.424Z",
        corpusBefore: 1836,
        corpusAfter: 2061,
        netDelta: 225,
        addedCount: 446,
        deletedCount: 221,
        summaryOnly: true,
      }),
    );
    insReport.run(
      legacyChurnId,
      "2026-12-14T08:17:01.692Z",
      JSON.stringify({
        runAt: "2026-12-14T08:17:01.692Z",
        corpusBefore: 1000,
        corpusAfter: 1015,
        netDelta: 15,
        removedRealCount: 2,
        churnedCount: 9,
        added: [
          { name: "Legacy New", source: "github", updated: false },
          { name: "Legacy Rekeyed", source: "github", updated: true },
        ],
        deleted: [
          { name: "Legacy Rekeyed", source: "github", reason: "re-ingested (not a removal)" },
          { name: "Legacy Removed", source: "github", reason: "upstream-gone" },
        ],
      }),
    );
    insReport.run(malformedNullId, "2026-08-01T00:00:00.000Z", "null");
    insReport.run(
      malformedShapeId,
      "2026-08-02T00:00:00.000Z",
      JSON.stringify({ added: {}, deleted: [null], runAt: 123 }),
    );
    wdb.close();

    try {
      const listAfter = await app.request("/update-reports");
      expect(listAfter.status).toBe(200);
      const listAfterJson = (await listAfter.json()) as {
        data: {
          id: string;
          newCount: number | null;
          updatedCount: number;
          addedCount: number | null;
          deletedCount: number | null;
          removedRealCount: number | null;
          churnedCount: number | null;
        }[];
      };
      const row = listAfterJson.data.find((d) => d.id === reportId);
      expect(row).toBeDefined();
      expect(row?.newCount).toBe(2);
      expect(row?.updatedCount).toBe(1);
      expect(row?.addedCount).toBe(3);
      expect(row?.deletedCount).toBe(0);
      expect(row?.removedRealCount).toBe(0);

      const summaryRow = listAfterJson.data.find((d) => d.id === summaryOnlyId);
      expect(summaryRow?.newCount).toBe(446);
      expect(summaryRow?.deletedCount).toBe(221);

      const legacyRow = listAfterJson.data.find((d) => d.id === legacyChurnId);
      expect(legacyRow?.newCount).toBe(1);
      expect(legacyRow?.updatedCount).toBe(1);
      expect(legacyRow?.removedRealCount).toBe(2);
      expect(legacyRow?.churnedCount).toBe(9);

      const latestNormalized = await app.request("/update-report");
      expect(latestNormalized.status).toBe(200);
      const latestJson = (await latestNormalized.json()) as {
        newCount: number;
        updatedCount: number;
        deletedCount: number;
        deleted: unknown[];
      };
      expect(latestJson.newCount).toBe(2);
      expect(latestJson.updatedCount).toBe(1);
      expect(latestJson.deletedCount).toBe(0);
      expect(latestJson.deleted).toEqual([]);

      const detailRes = await app.request(`/update-reports/${encodeURIComponent(reportId)}`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        newCount: number;
        updatedCount: number;
        deletedCount: number;
        deleted: unknown[];
      };
      expect(detailJson.newCount).toBe(2);
      expect(detailJson.updatedCount).toBe(1);
      expect(detailJson.deletedCount).toBe(0);
      expect(detailJson.deleted).toEqual([]);

      const nullRes = await app.request(`/update-reports/${encodeURIComponent(malformedNullId)}`);
      expect(nullRes.status).toBe(200);
      const shapeRes = await app.request(`/update-reports/${encodeURIComponent(malformedShapeId)}`);
      expect(shapeRes.status).toBe(200);
      const shapeJson = (await shapeRes.json()) as { deletedCount?: number; deleted?: unknown[] };
      expect(shapeJson.deletedCount).toBe(0);
      expect(shapeJson.deleted).toEqual([]);

      const shapeSummary = listAfterJson.data.find((d) => d.id === malformedShapeId);
      expect(shapeSummary?.deletedCount).toBe(0);

      const vm = await import("node:vm");
      const webSource = fs.readFileSync(path.join(process.cwd(), "web/app.js"), "utf8");
      const detailEl = { innerHTML: "" };
      const ctx: Record<string, unknown> = {
        app: detailEl,
        location: { hash: "#/updates" },
        updRequest: 0,
        updDetailRequest: 0,
        uiLang: "en",
        API: "",
        trackEvent: () => {},
        L: () => ({
          updates: {
            title: "Daily refresh report",
            archivedMeta: "{n}",
            runHistory: "Run history",
            colRunAt: "run at (UTC)",
            colNet: "net",
            colCorpus: "corpus",
            colDelta: "changes",
            colStatus: "status",
            loadingReport: "Loading",
            addedHeading: "Added",
            reportPrefix: "Report — ",
            noneThisRun: "none",
            updatedCountLabel: "updated",
            newCountLabel: "new",
            removedCountLabel: "removed",
            evaluatedLabel: "evaluated",
            autoGenerated: "Auto",
          },
        }),
        document: {
          querySelector: () => null,
          querySelectorAll: () => [],
          getElementById: () => detailEl,
        },
        getJSON: async () => ctx.payload,
      };
      vm.createContext(ctx);
      vm.runInContext(
        `${webSource.slice(webSource.indexOf("const esc"), webSource.indexOf("const safeUrl"))}\n` +
          `${webSource.slice(webSource.indexOf("const srcClass"), webSource.indexOf("const go"))}\n` +
          `${webSource.slice(webSource.indexOf("const updState"), webSource.indexOf("function safeDecode("))}`,
        ctx,
      );

      ctx.payload = await (await app.request(`/update-reports/${encodeURIComponent(legacyChurnId)}`)).json();
      await (ctx.loadUpdateReport as (id: string) => Promise<void>)(legacyChurnId);
      expect(detailEl.innerHTML).toContain("Added (1)");
      expect(detailEl.innerHTML).toContain("1 updated · 2 removed");
      expect(detailEl.innerHTML).toContain("Legacy New");
      expect(detailEl.innerHTML).not.toContain("Removed (");
      expect(detailEl.innerHTML).not.toContain("Legacy Removed");
      expect(detailEl.innerHTML).not.toContain("upstream-gone");
      expect(detailEl.innerHTML).not.toContain("Legacy Rekeyed");

      ctx.payload = await (await app.request(`/update-reports/${encodeURIComponent(reportId)}`)).json();
      await (ctx.loadUpdateReport as (id: string) => Promise<void>)(reportId);
      expect(detailEl.innerHTML).toContain("Added (2)");
      expect(detailEl.innerHTML).toContain("1 updated");
      expect(detailEl.innerHTML).not.toContain("removed");

      ctx.payload = await (await app.request(`/update-reports/${encodeURIComponent(summaryOnlyId)}`)).json();
      await (ctx.loadUpdateReport as (id: string) => Promise<void>)(summaryOnlyId);
      expect(detailEl.innerHTML).toContain("221 removed");

      ctx.payload = {
        runAt: "2026-12-10T00:00:00.000Z",
        corpusBefore: 100,
        corpusAfter: 100,
        netDelta: 0,
        deletedCount: 1,
        added: [{ name: "Rekeyed Skill", source: "github", updated: true }],
        deleted: [{ name: "Rekeyed Skill", source: "github", reason: "id re-keyed (not a removal)" }],
      };
      await (ctx.loadUpdateReport as (id: string) => Promise<void>)("churn-only");
      expect(detailEl.innerHTML).toContain("1 updated");
      expect(detailEl.innerHTML).not.toContain("removed");

      ctx.payload = {
        runAt: { toString: null },
        added: [null, { name: { toString: null }, source: { toString: null } }],
        deleted: [null],
        stages: { crawl: { toString: null } },
      };
      await (ctx.loadUpdateReport as (id: string) => Promise<void>)("bad");
      expect(detailEl.innerHTML).toContain("Added (1)");
      expect(detailEl.innerHTML).not.toContain("Removed (");
    } finally {
      const cleanupDb = new DatabaseSync(testDbPath);
      cleanupDb
        .prepare("DELETE FROM update_reports WHERE run_date IN (?, ?, ?, ?, ?)")
        .run(reportId, summaryOnlyId, legacyChurnId, malformedNullId, malformedShapeId);
      cleanupDb.close();
    }
  });

  it("exports metadata-only public index snapshot without raw SKILL.md bodies", () => {
    const outDb = path.join(tmpDir, "public-index.db");
    const res = exportPublicIndexDb(testDbPath, outDb, true);
    expect(res.objects).toBe(15);
    expect(res.gzPath).toBe(`${outDb}.gz`);
    expect(fs.existsSync(`${outDb}.gz`)).toBe(true);

    const unzipped = zlib.gunzipSync(fs.readFileSync(`${outDb}.gz`));
    expect(unzipped.byteLength).toBe(res.dbBytes);

    const pubDb = new DatabaseSync(outDb, { readOnly: true });
    const nonEmptyMd = pubDb
      .prepare("SELECT count(*) as c FROM object_versions WHERE length(skill_md) > 0")
      .get() as { c: number };
    const nonNullZip = pubDb
      .prepare("SELECT count(*) as c FROM object_versions WHERE zip_key IS NOT NULL")
      .get() as { c: number };
    const excludedCount = pubDb
      .prepare("SELECT count(*) as c FROM excluded_fingerprints")
      .get() as { c: number };
    const mode = pubDb
      .prepare("SELECT value FROM meta WHERE key = 'distribution_mode'")
      .get() as { value: string };
    pubDb.close();

    expect(nonEmptyMd.c).toBe(0);
    expect(nonNullZip.c).toBe(0);
    expect(excludedCount.c).toBe(0);
    expect(mode.value).toBe("public-metadata-index");
    expect(() => exportPublicIndexDb(testDbPath, testDbPath, false)).toThrow("must not alias");
  });

  it("enforces catalog read rate limits, clamps deep search pages, and honors SKILL_PACKAGES_DIR", async () => {
    const guarded = createV3App({
      dbPath: testDbPath,
      geminiClient: null,
      enableLogger: false,
      catalogReadRateLimit: { maxRequests: 2, windowMs: 60_000 },
    });
    try {
      const r1 = await guarded.app.request("/browse?limit=2", { headers: { "X-Forwarded-For": "198.51.100.2" } });
      const r2 = await guarded.app.request("/browse?limit=2", { headers: { "X-Forwarded-For": "198.51.100.2" } });
      const r3 = await guarded.app.request("/browse?limit=2", { headers: { "X-Forwarded-For": "198.51.100.2" } });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(r3.headers.get("retry-after")).toBeTruthy();

      const clamped = await guarded.app.request("/api/objects/search?q=options&page=99&limit=5");
      expect(clamped.status).toBe(200);
      const clampedJson = (await clamped.json()) as { page: number };
      expect(clampedJson.page).toBe(10);
    } finally {
      guarded.db.close();
    }

    const customPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-pkgdir-"));
    const customZipName = "custom-pkg.zip";
    fs.writeFileSync(
      path.join(customPkgDir, customZipName),
      zipSync({
        "SKILL.md": strToU8("# Options Volatility Surface Toolkit\n"),
        "scripts/calc_iv.py": strToU8("print('iv=0.28')\n"),
      }),
    );
    const prevPkgDir = process.env.SKILL_PACKAGES_DIR;
    const prevInspect = process.env.ENABLE_FILE_INSPECTION;
    const prevVitest = process.env.VITEST;
    const wdb = new DatabaseSync(testDbPath);
    const origZipRow = wdb
      .prepare("SELECT zip_key FROM object_versions WHERE skill_id = ?")
      .get(optionsSkillId) as { zip_key: string | null };
    try {
      wdb.prepare("UPDATE object_versions SET zip_key = ? WHERE skill_id = ?").run(customZipName, optionsSkillId);
      process.env.SKILL_PACKAGES_DIR = customPkgDir;
      process.env.ENABLE_FILE_INSPECTION = "true";
      delete process.env.VITEST;
      const compRes = await app.request(
        `/skills/${encodeURIComponent(optionsSkillId)}/file?path=scripts/calc_iv.py`,
      );
      expect(compRes.status).toBe(200);
      expect(await compRes.text()).toContain("iv=0.28");
    } finally {
      wdb.prepare("UPDATE object_versions SET zip_key = ? WHERE skill_id = ?").run(origZipRow.zip_key, optionsSkillId);
      wdb.close();
      if (prevPkgDir === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkgDir;
      if (prevInspect === undefined) delete process.env.ENABLE_FILE_INSPECTION;
      else process.env.ENABLE_FILE_INSPECTION = prevInspect;
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
      fs.rmSync(customPkgDir, { recursive: true, force: true });
    }
  });

  it("permanently purges an object and blocks URL prefixes via takedown CLI", () => {
    const tdDbPath = path.join(tmpDir, "takedown-skills.db");
    const optOutPath = path.join(tmpDir, "opt-out.json");
    fs.copyFileSync(testDbPath, tdDbPath);

    const res = executeTakedown({
      idOrUrl: "https://github.com/skillplexity-demo",
      reason: "author-request",
      dbPath: tdDbPath,
      optOutPath,
      packagesDir: tmpDir,
      deleteGcs: false,
    });

    expect(res.removedObjectIds.length).toBe(15);
    expect(res.recordedFingerprints.length).toBeGreaterThan(0);
    expect(res.recordedUrls).toContain("https://github.com/skillplexity-demo");

    const checkDb = new DatabaseSync(tdDbPath, { readOnly: true });
    const remaining = checkDb
      .prepare("SELECT count(*) as c FROM objects")
      .get() as { c: number };
    const prefixExcluded = checkDb
      .prepare("SELECT count(*) as c FROM excluded_fingerprints WHERE source_url = 'https://github.com/skillplexity-demo'")
      .get() as { c: number };
    checkDb.close();

    expect(remaining.c).toBe(0);
    expect(prefixExcluded.c).toBeGreaterThan(0);

    const optOutJson = JSON.parse(fs.readFileSync(optOutPath, "utf8")) as { sourceUrl: string }[];
    expect(optOutJson.some((e) => e.sourceUrl === "https://github.com/skillplexity-demo")).toBe(true);
  });

  it("sanitizes crawl-timestamp published_at across /objects/:id, /wiki, /skills/:id, browse, and FTS freshness filters", async () => {
    const wdb = new DatabaseSync(testDbPath);
    const srcFetchRow = wdb
      .prepare("SELECT fetched_at FROM object_sources WHERE object_id = ? LIMIT 1")
      .get(secObjectId) as { fetched_at: string };
    const crawlTs = srcFetchRow.fetched_at;
    const origRow = wdb
      .prepare("SELECT skill_id, published_at FROM object_versions WHERE version_id = ?")
      .get(secPrevVersionId) as { skill_id: string; published_at: string };
    const origOptObj = wdb
      .prepare("SELECT last_updated FROM objects WHERE object_id = ?")
      .get(optionsObjectId) as { last_updated: string };
    try {
      wdb
        .prepare("UPDATE object_versions SET published_at = ? WHERE version_id = ?")
        .run(crawlTs, secPrevVersionId);

      const objRes = await app.request(`/objects/${encodeURIComponent(secObjectId)}`);
      expect(objRes.status).toBe(200);
      const objJson = (await objRes.json()) as {
        versions: { versionId: string; isPrimary: boolean; publishedAt: string | null }[];
      };
      const prevInObj = objJson.versions.find((v) => v.versionId === secPrevVersionId);
      const primInObj = objJson.versions.find((v) => v.isPrimary);
      expect(prevInObj?.publishedAt).toBeNull();
      expect(primInObj?.publishedAt).toBeTruthy();

      const wikiRes = await app.request(`/objects/${encodeURIComponent(secObjectId)}/wiki`);
      expect(wikiRes.status).toBe(200);
      const wikiJson = (await wikiRes.json()) as {
        versions: { versionId: string; publishedAt: string | null }[];
      };
      expect(wikiJson.versions.find((v) => v.versionId === secPrevVersionId)?.publishedAt).toBeNull();

      const skillRes = await app.request(`/skills/${encodeURIComponent(secObjectId)}`);
      expect(skillRes.status).toBe(200);
      const skillJson = (await skillRes.json()) as {
        versions: { versionId: string; publishedAt: string | null }[];
      };
      expect(skillJson.versions.find((v) => v.versionId === secPrevVersionId)?.publishedAt).toBeNull();

      const secSkillRes = await app.request(`/skills/${encodeURIComponent(origRow.skill_id)}`);
      expect(secSkillRes.status).toBe(200);
      const secSkillJson = (await secSkillRes.json()) as {
        stats: { lastUpdated: string | null };
        versions: { versionId: string; publishedAt: string | null }[];
      };
      expect(secSkillJson.stats.lastUpdated).toBeNull();
      expect(secSkillJson.versions.find((v) => v.versionId === secPrevVersionId)?.publishedAt).toBeNull();

      const fakeRecentIso = new Date(Date.now() - 60_000).toISOString();
      wdb
        .prepare("UPDATE objects SET last_updated = ? WHERE object_id = ?")
        .run(fakeRecentIso, optionsObjectId);
      const recentBrowse = await app.request("/objects/search?updatedWithin=1d&sort=recent");
      expect(recentBrowse.status).toBe(200);
      const recentBrowseJson = (await recentBrowse.json()) as {
        data: { objectId: string; lastUpdated: string }[];
      };
      expect(recentBrowseJson.data.some((d) => d.objectId === optionsObjectId)).toBe(false);
      expect(recentBrowseJson.data.some((d) => d.objectId === secObjectId)).toBe(true);

      const recentFts = await app.request("/objects/search?q=POLYGON_API_KEY&updatedWithin=1d");
      expect(recentFts.status).toBe(200);
      const recentFtsJson = (await recentFts.json()) as {
        data: { objectId: string }[];
      };
      expect(recentFtsJson.data.some((d) => d.objectId === optionsObjectId)).toBe(false);
    } finally {
      wdb
        .prepare("UPDATE object_versions SET published_at = ? WHERE version_id = ?")
        .run(origRow.published_at, secPrevVersionId);
      wdb
        .prepare("UPDATE objects SET last_updated = ? WHERE object_id = ?")
        .run(origOptObj.last_updated, optionsObjectId);
      wdb.close();
    }
  });

  it("warms hybrid search lazily with single-flight semantics and respects abort and budget guards", async () => {
    let embedCalls = 0;
    const mockClient = {
      decisionModel: "gemini-decision-2",
      embedText: async () => {
        embedCalls += 1;
        return new Float32Array(768).fill(0.05);
      },
      decide: async (_prompt: string, qs: Record<string, unknown>) => {
        const answers: Record<string, unknown> = {};
        for (const k of Object.keys(qs)) {
          answers[k] = { type: "noul", noul: 0.9 };
        }
        return { answers, usage: { total_input_tokens: 80 }, latencyMs: 4 };
      },
    } as unknown as GeminiV3Client;

    const lazyApp = createV3App({
      dbPath: DEMO_DB_PATH,
      enableLogger: false,
      geminiClient: mockClient,
      geminiSearchBudgetLimit: { maxRequests: 2, windowMs: 60_000 },
    });
    try {
      const before = (await (await lazyApp.app.request("/health")).json()) as {
        hybridSearchReady: boolean;
        hybridSearchWarmed: boolean;
      };
      expect(before.hybridSearchReady).toBe(true);
      expect(before.hybridSearchWarmed).toBe(false);

      await lazyApp.app.request("/api/objects/search?limit=5");
      await lazyApp.app.request("/stats");
      const hAfterBrowse = (await (await lazyApp.app.request("/health")).json()) as {
        hybridSearchWarmed: boolean;
      };
      expect(hAfterBrowse.hybridSearchWarmed).toBe(false);

      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new Error("client_disconnected"));
      const abortedRes = await lazyApp.app.fetch(
        new Request("http://localhost/api/objects/search?q=options", { signal: abortedCtrl.signal }),
      );
      expect(abortedRes.status).toBe(499);
      const hAfterAbort = (await (await lazyApp.app.request("/health")).json()) as {
        hybridSearchWarmed: boolean;
      };
      expect(hAfterAbort.hybridSearchWarmed).toBe(false);
      expect(embedCalls).toBe(0);

      const [r1, r2] = await Promise.all([
        lazyApp.app.request("/api/objects/search?q=options"),
        lazyApp.app.request("/api/objects/search?q=options"),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(embedCalls).toBe(1);

      const after = (await (await lazyApp.app.request("/health")).json()) as {
        hybridSearchReady: boolean;
        hybridSearchWarmed: boolean;
      };
      expect(after.hybridSearchReady).toBe(true);
      expect(after.hybridSearchWarmed).toBe(true);

      const budgetLimitedRes = await lazyApp.app.request("/api/objects/search?q=sec%20filings");
      expect(budgetLimitedRes.status).toBe(200);
      expect(embedCalls).toBe(1);
    } finally {
      lazyApp.db.close();
    }

    const mcpAbortApp = createV3App({
      dbPath: DEMO_DB_PATH,
      enableLogger: false,
      geminiClient: mockClient,
    });
    try {
      const mcpAbortCtrl = new AbortController();
      mcpAbortCtrl.abort(new Error("client_disconnected"));
      const mcpRes = await mcpAbortApp.app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query: "options volatility" } },
          }),
          signal: mcpAbortCtrl.signal,
        }),
      );
      const mcpBody = await mcpRes.text();
      expect(mcpBody.includes("client_disconnected") || mcpBody.includes("isError") || mcpRes.status >= 400).toBe(true);
      expect(embedCalls).toBe(1);
      const hMcp = (await (await mcpAbortApp.app.request("/health")).json()) as {
        hybridSearchWarmed: boolean;
      };
      expect(hMcp.hybridSearchWarmed).toBe(false);
    } finally {
      mcpAbortApp.db.close();
    }

    const verDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-dv-"));
    try {
      const verDbPath = path.join(verDir, "dv.db");
      fs.copyFileSync(DEMO_DB_PATH, verDbPath);
      const unitEmb = quantizeInt8(new Float32Array(768).fill(0.05));
      let targetObjId = "";
      const initW = new DatabaseSync(verDbPath);
      try {
        targetObjId = (initW.prepare("SELECT object_id FROM objects LIMIT 1").get() as { object_id: string }).object_id;
        initW.prepare("UPDATE objects SET embedding = ? WHERE object_id = ?").run(unitEmb, targetObjId);
      } finally {
        initW.close();
      }
      const seenPrompts: string[] = [];
      const dvClient = {
        decisionModel: "gemini-decision-2",
        embedText: async () => new Float32Array(768).fill(0.05),
        decide: async (prompt: string, qs: Record<string, unknown>) => {
          seenPrompts.push(prompt);
          const answers: Record<string, unknown> = {};
          for (const k of Object.keys(qs)) {
            answers[k] = { type: "noul", noul: 0.9 };
          }
          return { answers, usage: { total_input_tokens: 80 }, latencyMs: 4 };
        },
      } as unknown as GeminiV3Client;
      const dvApp = createV3App({
        dbPath: verDbPath,
        enableLogger: false,
        geminiClient: dvClient,
      });
      try {
        const res1 = await dvApp.app.request("/api/objects/search?q=options");
        expect(res1.status).toBe(200);
        const res1Json = (await res1.json()) as { data: { objectId: string }[] };
        expect(res1Json.data.some((d) => d.objectId === targetObjId)).toBe(true);
        const writer = new DatabaseSync(verDbPath);
        try {
          writer
            .prepare("UPDATE objects SET summary = 'Updated summary after external write' WHERE object_id = ?")
            .run(targetObjId);
        } finally {
          writer.close();
        }
        const hAfterWrite = (await (await dvApp.app.request("/health")).json()) as {
          hybridSearchWarmed: boolean;
        };
        expect(hAfterWrite.hybridSearchWarmed).toBe(false);
        const res2 = await dvApp.app.request("/api/objects/search?q=options");
        expect(res2.status).toBe(200);
        expect(seenPrompts.some((p) => p.includes("Updated summary after external write"))).toBe(true);
      } finally {
        dvApp.db.close();
      }

      const supDbPath = path.join(verDir, "superseded.db");
      fs.copyFileSync(DEMO_DB_PATH, supDbPath);
      const seedW = new DatabaseSync(supDbPath);
      try {
        const tmplObj = seedW.prepare("SELECT * FROM objects LIMIT 1").get() as Record<string, unknown>;
        const tmplVer = seedW
          .prepare("SELECT * FROM object_versions WHERE version_id = ?")
          .get(String(tmplObj.primary_version_id)) as Record<string, unknown>;
        seedW.exec("BEGIN");
        const insObj = seedW.prepare(
          `INSERT INTO objects (
            object_id, name, author, summary, language, primary_version_id,
            downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insVer = seedW.prepare(
          `INSERT INTO object_versions (
            version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
            entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
            markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
            execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
            security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
            access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
            data_providers, outbound_hosts, quick_start_hints, pipeline_meta
          ) VALUES (
            ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          )`,
        );
        for (let i = 0; i < 520; i += 1) {
          const oid = `obj:sup-${String(i).padStart(4, "0")}`;
          const vid = `ver:sup-${String(i).padStart(4, "0")}`;
          insObj.run(
            oid,
            `Seed Skill ${i}`,
            "tester",
            "Baseline seeded summary",
            "en",
            vid,
            10,
            0,
            0,
            0,
            1,
            String(tmplObj.first_seen),
            String(tmplObj.last_updated),
            unitEmb,
          );
          insVer.run(
            vid,
            oid,
            oid,
            "1.0.0",
            String(tmplVer.published_at),
            10,
            "SKILL.md",
            "",
            `sha-${i}`,
            `csha-${i}`,
            "# Seed Skill\n",
            '["SKILL.md"]',
            '["US"]',
            '["option"]',
            '["Neutral"]',
            "",
            "",
            '["Options"]',
            "[]",
            "runnable_script",
            "built_in_fetcher",
            "single_security",
            "github",
            1,
            0,
            "clean",
            "",
            "code_implementation",
            "",
            "read_only",
            "none",
            "[]",
            "free",
            "[]",
            "[]",
            '["python"]',
            "{}",
            "{}",
            "[]",
            "[]",
            "[]",
            "{}",
          );
        }
        seedW.exec("COMMIT");
      } finally {
        seedW.close();
      }
      const supPrompts: string[] = [];
      const supClient = {
        decisionModel: "gemini-decision-2",
        embedText: async () => new Float32Array(768).fill(0.05),
        decide: async (prompt: string, qs: Record<string, unknown>) => {
          supPrompts.push(prompt);
          const answers: Record<string, unknown> = {};
          for (const k of Object.keys(qs)) answers[k] = { type: "noul", noul: 0.9 };
          return { answers, usage: { total_input_tokens: 50 }, latencyMs: 2 };
        },
      } as unknown as GeminiV3Client;
      const supApp = createV3App({
        dbPath: supDbPath,
        enableLogger: false,
        geminiClient: supClient,
      });
      try {
        const pReq = supApp.app.request("/api/objects/search?q=options");
        const wMid = new DatabaseSync(supDbPath);
        try {
          wMid
            .prepare("UPDATE objects SET summary = 'Mid-yield superseded write marker' WHERE object_id = 'obj:sup-0000'")
            .run();
        } finally {
          wMid.close();
        }
        const supRes = await pReq;
        expect(supRes.status).toBe(200);
        const hSup = (await (await supApp.app.request("/health")).json()) as { hybridSearchWarmed: boolean };
        expect(hSup.hybridSearchWarmed).toBe(true);
        const supRes2 = await supApp.app.request("/api/objects/search?q=Mid-yield%20superseded%20write%20marker");
        expect(supRes2.status).toBe(200);
        expect(supPrompts.some((p) => p.includes("Mid-yield superseded write marker"))).toBe(true);
      } finally {
        supApp.db.close();
      }
    } finally {
      fs.rmSync(verDir, { recursive: true, force: true });
    }
  });
});
