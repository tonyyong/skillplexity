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
    delete process.env.PACKAGE_DOWNLOAD_TOKEN;
  });

  it("serves health, stats, and static SPA assets", async () => {
    const h = await app.request("/health");
    expect(h.status).toBe(200);
    const hJson = (await h.json()) as { ok: boolean; objects: number };
    expect(hJson.ok).toBe(true);
    expect(hJson.objects).toBe(15);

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

    const byPricing = await app.request("/objects/search?accessPricing=paid");
    const byPricingJson = (await byPricing.json()) as { data: { taxonomy: { accessPricing: string } }[] };
    expect(byPricingJson.data.length).toBe(1);
    expect(byPricingJson.data[0].taxonomy.accessPricing).toBe("paid");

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

  it("supports multi-version object inspection and version-scoped file reading", async () => {
    const objRes = await app.request(`/objects/${encodeURIComponent(secObjectId)}`);
    expect(objRes.status).toBe(200);
    const objJson = (await objRes.json()) as { versions: { versionId: string }[] };
    expect(objJson.versions.length).toBe(2);

    const prevWiki = await app.request(
      `/objects/${encodeURIComponent(secObjectId)}/wiki?versionId=${encodeURIComponent(secPrevVersionId)}`,
    );
    expect(prevWiki.status).toBe(200);
    const prevWikiJson = (await prevWiki.json()) as { primarySkillId: string; versionId: string };
    expect(prevWikiJson.versionId).toBe(secPrevVersionId);

    const prevMd = await app.request(
      `/skills/${encodeURIComponent(prevWikiJson.primarySkillId)}/file?path=SKILL.md`,
    );
    expect(prevMd.status).toBe(200);
    expect(await prevMd.text()).toContain("v2.0.0");
  });

  it("preserves all 5 skill-eval compatibility contracts and protects package.zip downloads", async () => {
    const browse = await app.request("/browse?limit=5&accessPricing=free");
    expect(browse.status).toBe(200);
    const browseJson = (await browse.json()) as { total: number; data: { id: string; objectId: string }[] };
    expect(browseJson.total).toBeGreaterThan(0);
    expect(browseJson.data.length).toBeLessThanOrEqual(5);

    const facets = await app.request("/browse/facets");
    expect(facets.status).toBe(200);
    const facetsJson = (await facets.json()) as { total: number; accessPricings: unknown[]; markets: unknown[] };
    expect(facetsJson.total).toBe(15);
    expect(facetsJson.accessPricings.length).toBe(4);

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

    const fileRes = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=scripts/calc_iv.py`,
    );
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toContain("iv=0.28");

    const traversal = await app.request(
      `/skills/${encodeURIComponent(optionsSkillId)}/file?path=../secret.txt`,
    );
    expect(traversal.status).toBe(400);

    delete process.env.ENABLE_PACKAGE_DOWNLOAD;
    process.env.PACKAGE_DOWNLOAD_TOKEN = "internal-eval-secret";

    const blocked = await app.request(`/skills/${encodeURIComponent(optionsSkillId)}/package.zip`);
    expect(blocked.status).toBe(403);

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

    const malformed = await app.request("/skills/%ZZ");
    expect(malformed.status).toBe(404);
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
    const mode = pubDb
      .prepare("SELECT value FROM meta WHERE key = 'distribution_mode'")
      .get() as { value: string };
    pubDb.close();

    expect(nonEmptyMd.c).toBe(0);
    expect(nonNullZip.c).toBe(0);
    expect(mode.value).toBe("public-metadata-index");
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
