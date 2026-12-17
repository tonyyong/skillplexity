import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { zipSync, strToU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_DB_PATH } from "../../src/core/db.js";
import { exportPublicIndexDb } from "../../src/pipeline/export-public-db.js";
import { executeTakedown } from "../../src/pipeline/takedown.js";
import { createV3App } from "../../src/server/api.js";

describe("regression: API, filters, 5 skill-eval contracts, takedown & public export", () => {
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
    const isoDaysAgo = (d: number): string => new Date(nowMs - d * 86_400_000).toISOString();
    wdb
      .prepare("UPDATE objects SET last_updated = ? WHERE name LIKE '%SEC EDGAR%'")
      .run(isoDaysAgo(0.1));
    wdb
      .prepare("UPDATE objects SET last_updated = ? WHERE name LIKE '%Options Volatility%'")
      .run(isoDaysAgo(10));
    wdb
      .prepare("UPDATE objects SET last_updated = ? WHERE name LIKE '%Semiconductor%'")
      .run(isoDaysAgo(120));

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
      .prepare("UPDATE object_versions SET zip_key = ?, file_tree_json = ? WHERE version_id = ?")
      .run(
        testZipPath,
        JSON.stringify([
          { path: "SKILL.md", size: 36 },
          { path: "scripts/calc_iv.py", size: 17 },
        ]),
        optRow.version_id,
      );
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

    const html = await app.request("/");
    expect(html.status).toBe(200);
    expect(await html.text()).toContain("Skillplexity");
  });

  it("filters accurately across all 7 homepage dimensions", async () => {
    const byType = await app.request("/objects/search?contentType=knowledge");
    const byTypeJson = (await byType.json()) as { data: { taxonomy: { contentType: string } }[] };
    expect(byTypeJson.data.length).toBeGreaterThan(0);
    expect(byTypeJson.data.every((x) => x.taxonomy.contentType === "knowledge")).toBe(true);

    const byMarket = await app.request("/objects/search?market=CN_A");
    const byMarketJson = (await byMarket.json()) as { data: { taxonomy: { toolCoverageMarkets: string[] } }[] };
    expect(byMarketJson.data.length).toBe(1);
    expect(byMarketJson.data[0].taxonomy.toolCoverageMarkets).toContain("CN_A");

    const byAsset = await app.request("/objects/search?assetClass=crypto");
    const byAssetJson = (await byAsset.json()) as { data: { taxonomy: { assetClasses: string[] } }[] };
    expect(byAssetJson.data.length).toBeGreaterThan(0);
    expect(byAssetJson.data.every((x) => x.taxonomy.assetClasses.includes("crypto"))).toBe(true);

    const byFamily = await app.request("/objects/search?family=Neutral");
    const byFamilyJson = (await byFamily.json()) as { data: { taxonomy: { families: string[] } }[] };
    expect(byFamilyJson.data.length).toBeGreaterThan(0);
    expect(byFamilyJson.data.every((x) => x.taxonomy.families.includes("Neutral"))).toBe(true);

    const byAccessTier = await app.request("/objects/search?accessTier=paid");
    const byAccessTierJson = (await byAccessTier.json()) as { data: { taxonomy: { accessTier: string } }[] };
    expect(byAccessTierJson.data.length).toBe(1);
    expect(byAccessTierJson.data[0].taxonomy.accessTier).toBe("paid");

    const byLegacyAlias = await app.request("/objects/search?accessPricing=paid");
    const byLegacyAliasJson = (await byLegacyAlias.json()) as { data: { taxonomy: { accessTier: string } }[] };
    expect(byLegacyAliasJson.data.length).toBe(1);
    expect(byLegacyAliasJson.data[0].taxonomy.accessTier).toBe("paid");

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
      .prepare("SELECT entry_path, file_tree_json FROM object_versions WHERE version_id = ?")
      .get(secPrevVersionId) as { entry_path: string; file_tree_json: string };
    try {
      customDb
        .prepare("UPDATE object_versions SET entry_path = ?, file_tree_json = ? WHERE version_id = ?")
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
        .prepare("UPDATE object_versions SET entry_path = ?, file_tree_json = ? WHERE version_id = ?")
        .run(origVer.entry_path, origVer.file_tree_json, secPrevVersionId);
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

  it("preserves all 5 skill-eval compatibility contracts and protects file and package.zip downloads", async () => {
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
      access: { schema_version: string; auth_tier: string; external_api: { required: boolean } };
    };
    expect(accessJson.access.schema_version).toBe("skill-access@1");
    expect(accessJson.access.auth_tier).toBe("yes");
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
      .prepare("UPDATE object_versions SET root_dir = 'skills/v2', frontmatter_name = 'sec-edgar' WHERE version_id = ?")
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
            stars, forks, license, safety_json, ai_eval_json, fetched_at
          ) VALUES (?, ?, 'github', ?, '', 'demo-quant', 10, NULL, NULL, 'MIT', NULL, NULL, '2026-12-01T00:00:00Z')`,
        )
        .run(
          secObjectId,
          secPrevVersionId,
          `https://github.com/demo-quant/sec-edgar/blob/${commitV1}/skills/v1/SKILL.md`,
        );
      wdb2
        .prepare("UPDATE object_versions SET root_dir = 'skills/v1', frontmatter_name = 'sec-edgar' WHERE version_id = ?")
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

  it("serves daily update reports", async () => {
    const list = await app.request("/update-reports");
    expect(list.status).toBe(200);
    const listJson = (await list.json()) as { total: number; data: { id: string }[] };
    expect(listJson.total).toBe(1);

    const latest = await app.request("/update-report");
    expect(latest.status).toBe(200);

    const byId = await app.request(`/update-reports/${encodeURIComponent(listJson.data[0].id)}`);
    expect(byId.status).toBe(200);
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
});
