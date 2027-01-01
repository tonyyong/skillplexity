import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { browseV3Objects, countVisibleV4Objects, getV3Facets, openV3Db } from "../../src/core/db.js";
import { compareIsoTimestampsDesc, isAtOrAfterCutoff } from "../../src/core/search-engine.js";
import { resolveUpstreamUpdatedAt } from "../../src/core/skill-card.js";
import { auditV3Db } from "../../src/pipeline/audit-db.js";
import { probeUpstreamUrl, runCanaryLinks } from "../../src/pipeline/canary-links.js";
import { exportPublicIndexDb } from "../../src/pipeline/export-public-db.js";
import { canonicalizeGitHubUrlPath, repairV3Sources } from "../../src/pipeline/repair-sources.js";
import { verifyCorpusMatrix } from "../../src/pipeline/verify-corpus.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-integrity-"));
  return { dir, dbPath: path.join(dir, "test.db") };
}

function seedObject(
  db: DatabaseSync,
  opts: {
    objectId: string;
    name: string;
    primaryVersionId: string;
    sourceCount?: number;
    versionCount?: number;
    downloads?: number;
  },
): void {
  db.prepare(
    `INSERT INTO objects (
      object_id, name, author, summary, language, primary_version_id,
      downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
    ) VALUES (?, ?, 'alice', 'Test investment skill', 'en', ?,
      ?, 0, 0, ?, ?, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z', ?)`,
  ).run(
    opts.objectId,
    opts.name,
    opts.primaryVersionId,
    opts.downloads ?? 100,
    opts.sourceCount ?? 1,
    opts.versionCount ?? 1,
    new Uint8Array(772),
  );
}

function seedVersion(
  db: DatabaseSync,
  opts: {
    versionId: string;
    objectId: string;
    skillId: string;
    versionLabel: string;
    isPrimary: number;
    downloads?: number;
    publishedAt?: string;
  },
): void {
  db.prepare(
    `INSERT INTO object_versions (
      version_id, object_id, skill_id, version_label, published_at,
      is_primary, downloads, entry_path, root_dir, zip_key, package_sha256, clean_package_sha256,
      skill_md, file_tree, execution_mode, data_input, access_tier
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'SKILL.md', '', NULL, NULL, NULL,
      '# Skill', '[{"path":"SKILL.md","size":10}]', 'methodology_guide', 'none', 'free')`,
  ).run(
    opts.versionId,
    opts.objectId,
    opts.skillId,
    opts.versionLabel,
    opts.publishedAt ?? "2026-12-10T00:00:00Z",
    opts.isPrimary,
    opts.downloads ?? 0,
  );
}

function seedSource(
  db: DatabaseSync,
  opts: {
    objectId: string;
    versionId: string;
    platform: string;
    url: string;
    author?: string;
    rawId?: string;
    fetchedAt?: string;
  },
): void {
  db.prepare(
    `INSERT INTO object_sources (
      object_id, version_id, platform, url, raw_id, author, downloads,
      stars, license, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)`,
  ).run(
    opts.objectId,
    opts.versionId,
    opts.platform,
    opts.url,
    opts.rawId ?? opts.url,
    opts.author ?? "alice",
    opts.fetchedAt ?? "2026-12-10T00:00:00Z",
  );
}

describe("corpus integrity repair and audit-db gate", () => {
  it("encodes unsafe GitHub path chars and repairs orphan primaries, duplicate repos, is_primary flags, and source_count drift", () => {
    expect(
      canonicalizeGitHubUrlPath(
        "https://github.com/org/repo/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/skills/all skills/12 (by A)/SKILL.md",
      ),
    ).toBe(
      "https://github.com/org/repo/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/skills/all%20skills/12%20%28by%20A%29/SKILL.md",
    );
    expect(canonicalizeGitHubUrlPath("https://github.com/org/repo/blob/main/skills/ok/SKILL.md")).toBeNull();

    const { dir, dbPath } = createTempDbPath();
    try {
      const db = openV3Db(dbPath);
      const shaNew = "a".repeat(40);
      const shaOld = "b".repeat(40);

      seedObject(db, {
        objectId: "obj:orphan",
        name: "Orphan Primary Skill",
        primaryVersionId: "ver:orphan-v3",
        sourceCount: 9,
        versionCount: 2,
      });
      seedVersion(db, {
        versionId: "ver:orphan-v3",
        objectId: "obj:orphan",
        skillId: "skill:orphan-1",
        versionLabel: "v3.0.6",
        isPrimary: 1,
      });
      seedVersion(db, {
        versionId: "ver:orphan-v2",
        objectId: "obj:orphan",
        skillId: "skill:orphan-1",
        versionLabel: "3.0.4",
        isPrimary: 0,
      });
      seedSource(db, {
        objectId: "obj:orphan",
        versionId: "ver:orphan-v2",
        platform: "github",
        url: `https://github.com/Minara-AI/minara-skills/blob/${shaNew}/skills/minara/SKILL.md`,
        rawId: "Minara-AI/minara-skills",
      });

      seedObject(db, {
        objectId: "obj:dup-repo",
        name: "Duplicate Repo Skill",
        primaryVersionId: "ver:dup-1",
        sourceCount: 2,
        versionCount: 1,
      });
      seedVersion(db, {
        versionId: "ver:dup-1",
        objectId: "obj:dup-repo",
        skillId: "skill:dup-1",
        versionLabel: "1.0.0",
        isPrimary: 0,
      });
      seedSource(db, {
        objectId: "obj:dup-repo",
        versionId: "ver:dup-1",
        platform: "github",
        url: `https://github.com/howard/Fin-RSI/blob/${shaOld}/fin_skills/_skills/china/SKILL.md`,
        rawId: "howard/Fin-RSI",
        fetchedAt: "2026-12-09T00:00:00Z",
      });
      seedSource(db, {
        objectId: "obj:dup-repo",
        versionId: "ver:dup-1",
        platform: "github",
        url: `https://github.com/howard/Fin-RSI/blob/${shaNew}/plugins/fin-china/skills/china/SKILL.md`,
        rawId: "howard/Fin-RSI",
        fetchedAt: "2026-12-10T00:00:00Z",
      });

      seedObject(db, {
        objectId: "obj:space-url",
        name: "Space Path Skill",
        primaryVersionId: "ver:space-1",
        sourceCount: 1,
        versionCount: 1,
      });
      seedVersion(db, {
        versionId: "ver:space-1",
        objectId: "obj:space-url",
        skillId: "skill:space-1",
        versionLabel: "1.0.0",
        isPrimary: 1,
      });
      seedSource(db, {
        objectId: "obj:space-url",
        versionId: "ver:space-1",
        platform: "github",
        url: `https://github.com/luo/repo/blob/${shaNew}/skills/all skills/quant (v1)/SKILL.md`,
        rawId: "luo/repo",
      });

      const beforeAudit = auditV3Db(db);
      expect(beforeAudit.ok).toBe(false);
      const countOf = (rep: ReturnType<typeof auditV3Db>, id: string): number =>
        rep.checks.find((c) => c.id === id)?.count ?? -1;
      expect(countOf(beforeAudit, "orphan_primary_version")).toBe(1);
      expect(countOf(beforeAudit, "primary_flag_mismatch")).toBe(1);
      expect(countOf(beforeAudit, "duplicate_github_repo_sources")).toBe(1);
      expect(countOf(beforeAudit, "source_count_drift")).toBe(1);
      expect(countOf(beforeAudit, "invalid_source_urls")).toBe(1);

      const outPath = path.join(dir, "public.db");
      expect(() => exportPublicIndexDb(dbPath, outPath, false)).toThrow(/pre-export integrity audit/i);

      const drySummary = repairV3Sources(db, { dryRun: true });
      expect(drySummary.orphanPrimariesFixed).toBe(1);
      expect(drySummary.primaryFlagsFixed).toBe(1);
      expect(drySummary.sameRepoDuplicatesRemoved).toBe(1);
      expect(drySummary.githubUrlsNormalized).toBe(1);
      expect(auditV3Db(db).ok).toBe(false);

      const realSummary = repairV3Sources(db);
      expect(realSummary.orphanPrimariesFixed).toBe(1);
      expect(realSummary.primaryFlagsFixed).toBe(1);
      expect(realSummary.sameRepoDuplicatesRemoved).toBe(1);
      expect(realSummary.githubUrlsNormalized).toBe(1);

      const afterAudit = auditV3Db(db);
      expect(afterAudit.ok).toBe(true);
      expect(afterAudit.errorCount).toBe(0);

      const orphanObj = db
        .prepare("SELECT primary_version_id, source_count FROM objects WHERE object_id = ?")
        .get("obj:orphan") as { primary_version_id: string; source_count: number };
      expect(orphanObj.primary_version_id).toBe("ver:orphan-v2");
      expect(orphanObj.source_count).toBe(1);

      const dupSources = db
        .prepare("SELECT url FROM object_sources WHERE object_id = ?")
        .all("obj:dup-repo") as { url: string }[];
      expect(dupSources).toHaveLength(1);
      expect(dupSources[0].url).toContain("plugins/fin-china/skills/china/SKILL.md");

      const exported = exportPublicIndexDb(dbPath, outPath, false);
      expect(exported.objects).toBe(3);

      const pubDb = new DatabaseSync(outPath, { readOnly: true });
      const pubAudit = auditV3Db(pubDb);
      expect(pubAudit.ok).toBe(true);
      expect(pubAudit.isPublicMetadataIndex).toBe(true);
      pubDb.close();
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("canary link probe and corpus verification matrix", () => {
  it("detects SkillHub soft-404 shells, ClawHub 409/legacy slugs, and GitHub rate limits", async () => {
    const shSoft404 = await probeUpstreamUrl(
      {
        objectId: "obj:sh",
        name: "SH",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/ns/demo",
        downloads: 100,
        isTopTen: true,
      },
      {
        fetchImpl: (async () => new Response("<html>small shell</html>", { status: 200 })) as typeof globalThis.fetch,
      },
    );
    expect(shSoft404.status).toBe("failed");
    expect(shSoft404.reason).toContain("skillhub_soft_404");

    const shOk = await probeUpstreamUrl(
      {
        objectId: "obj:sh",
        name: "SH",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/ns/demo",
        downloads: 100,
        isTopTen: true,
      },
      {
        fetchImpl: (async () => new Response("x".repeat(20000), { status: 200 })) as typeof globalThis.fetch,
      },
    );
    expect(shOk.status).toBe("ok");

    const ch409 = await probeUpstreamUrl(
      {
        objectId: "obj:ch",
        name: "CH",
        platform: "clawhub",
        url: "https://clawhub.ai/owner/finance",
        downloads: 100,
        isTopTen: false,
      },
      {
        fetchImpl: (async (url: string | URL | Request) => {
          expect(String(url)).toContain("ownerHandle=owner");
          return new Response("{}", { status: 409 });
        }) as typeof globalThis.fetch,
      },
    );
    expect(ch409.status).toBe("failed");
    expect(ch409.reason).toBe("clawhub_api_http_409");

    const chLegacy = await probeUpstreamUrl({
      objectId: "obj:ch-leg",
      name: "CH Legacy",
      platform: "clawhub",
      url: "https://clawhub.ai/skills/finance",
      downloads: 10,
      isTopTen: false,
    });
    expect(chLegacy.status).toBe("failed");
    expect(chLegacy.reason).toBe("legacy_unnamespaced_clawhub_url");

    const ghRateLimited = await probeUpstreamUrl(
      {
        objectId: "obj:gh",
        name: "GH",
        platform: "github",
        url: "https://github.com/org/repo",
        downloads: 10,
        isTopTen: false,
      },
      {
        fetchImpl: (async () =>
          new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } })) as typeof globalThis.fetch,
      },
    );
    expect(ghRateLimited.status).toBe("rate_limited");

    const ghForbidden = await probeUpstreamUrl(
      {
        objectId: "obj:gh-403",
        name: "GH Private",
        platform: "github",
        url: "https://github.com/org/private-repo",
        downloads: 10,
        isTopTen: false,
      },
      {
        fetchImpl: (async () => new Response("", { status: 403 })) as typeof globalThis.fetch,
      },
    );
    expect(ghForbidden.status).toBe("failed");

    let calledInsecure = false;
    const ghInsecure = await probeUpstreamUrl(
      {
        objectId: "obj:gh-http",
        name: "GH HTTP",
        platform: "github",
        url: "http://github.com/org/repo",
        downloads: 10,
        isTopTen: false,
      },
      {
        githubToken: "secret-token",
        fetchImpl: (async () => {
          calledInsecure = true;
          return new Response("", { status: 200 });
        }) as typeof globalThis.fetch,
      },
    );
    expect(ghInsecure.status).toBe("failed");
    expect(ghInsecure.reason).toBe("unsafe_non_https_url");
    expect(calledInsecure).toBe(false);

    const demoDb = new DatabaseSync(path.join(PROJECT_ROOT, "data/demo/skills-demo.db"), { readOnly: true });
    try {
      const report = await runCanaryLinks(demoDb, {
        topN: 5,
        perPlatform: 2,
        fetchImpl: (async (url: string | URL | Request) => {
          const s = String(url);
          if (s.includes("skillhub.cn") || s.includes("modelscope.cn")) {
            return new Response("x".repeat(20000), { status: 200 });
          }
          return new Response("{}", { status: 200 });
        }) as typeof globalThis.fetch,
      });
      expect(report.ok).toBe(true);
      expect(report.totalChecked).toBeGreaterThan(0);
      expect(report.totalFailed).toBe(0);
    } finally {
      demoDb.close();
    }
  });

  it("verifies the demo database cleanly through audit-db and verifyCorpusMatrix", async () => {
    const demoDbPath = path.join(PROJECT_ROOT, "data/demo/skills-demo.db");
    const db = new DatabaseSync(demoDbPath, { readOnly: true });
    try {
      const audit = auditV3Db(db);
      expect(audit.ok).toBe(true);
      expect(audit.errorCount).toBe(0);
    } finally {
      db.close();
    }

    const matrix = await verifyCorpusMatrix(demoDbPath);
    expect(matrix.ok).toBe(true);
    expect(matrix.failures).toEqual([]);
    expect(matrix.sampledObjects).toBeGreaterThan(0);
    expect(matrix.endpointChecksPassed).toBeGreaterThan(20);
  });

  it("flags placeholder object names and exact package-plus-skill-md duplicates without flagging multi-skill repos", () => {
    const { dir, dbPath } = createTempDbPath();
    try {
      const db = openV3Db(dbPath);
      seedObject(db, { objectId: "obj:ph1", name: "SKILL", primaryVersionId: "ver:ph1" });
      seedVersion(db, { versionId: "ver:ph1", objectId: "obj:ph1", skillId: "s:ph1", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:ph1", versionId: "ver:ph1", platform: "github", url: "https://github.com/a/b/blob/main/SKILL.md" });

      seedObject(db, { objectId: "obj:dup1", name: "Alpha Tool", primaryVersionId: "ver:dup1" });
      seedVersion(db, { versionId: "ver:dup1", objectId: "obj:dup1", skillId: "s:d1", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:dup1", versionId: "ver:dup1", platform: "github", url: "https://github.com/a/d1/blob/main/SKILL.md" });

      seedObject(db, { objectId: "obj:dup2", name: "Alpha Tool Copy", primaryVersionId: "ver:dup2" });
      seedVersion(db, { versionId: "ver:dup2", objectId: "obj:dup2", skillId: "s:d2", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:dup2", versionId: "ver:dup2", platform: "github", url: "https://github.com/a/d2/blob/main/SKILL.md" });

      seedObject(db, { objectId: "obj:multi", name: "Beta Subskill", primaryVersionId: "ver:multi" });
      seedVersion(db, { versionId: "ver:multi", objectId: "obj:multi", skillId: "s:m", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:multi", versionId: "ver:multi", platform: "github", url: "https://github.com/a/d1/blob/main/sub/SKILL.md" });

      db.prepare("UPDATE object_versions SET clean_package_sha256 = 'abc123', skill_md = '# Same Doc' WHERE version_id IN ('ver:dup1', 'ver:dup2')").run();
      db.prepare("UPDATE object_versions SET clean_package_sha256 = 'abc123', skill_md = '# Different Subskill' WHERE version_id = 'ver:multi'").run();
      db.prepare("UPDATE object_versions SET skill_md = ? WHERE version_id = 'ver:ph1'").run(
        "---\nname: broken-fm\ndescription: Broken: unquoted colon\n---\n# Broken\n",
      );

      const report = auditV3Db(db);
      const countOf = (id: string): number => report.checks.find((c) => c.id === id)?.count ?? -1;
      expect(countOf("placeholder_object_name")).toBe(1);
      expect(countOf("duplicate_exact_package_entry")).toBe(1);
      expect(countOf("invalid_frontmatter_yaml")).toBe(1);
      expect(countOf("cjk_name_tagged_en")).toBe(0);

      seedObject(db, { objectId: "obj:emblem", name: "\u5200-Katana Japan Stock Screener", primaryVersionId: "ver:emblem" });
      seedVersion(db, { versionId: "ver:emblem", objectId: "obj:emblem", skillId: "s:emblem", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:emblem", versionId: "ver:emblem", platform: "github", url: "https://github.com/a/emblem/blob/main/SKILL.md" });

      seedObject(db, { objectId: "obj:zh_en", name: "A\u80a1\u8d22\u62a5\u52a9\u624b", primaryVersionId: "ver:zh_en" });
      seedVersion(db, { versionId: "ver:zh_en", objectId: "obj:zh_en", skillId: "s:zh_en", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:zh_en", versionId: "ver:zh_en", platform: "github", url: "https://github.com/a/zhen/blob/main/SKILL.md" });

      seedObject(db, { objectId: "obj:ko_en", name: "\ud55c\uad6d \uc8fc\uc2dd \ubd84\uc11d", primaryVersionId: "ver:ko_en" });
      seedVersion(db, { versionId: "ver:ko_en", objectId: "obj:ko_en", skillId: "s:ko_en", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:ko_en", versionId: "ver:ko_en", platform: "github", url: "https://github.com/a/koen/blob/main/SKILL.md" });

      seedObject(db, {
        objectId: "obj:cyr_en",
        name: "\u0410\u043d\u0430\u043b\u0438\u0437 \u0444\u0438\u043d\u0430\u043d\u0441\u043e\u0432\u044b\u0445 \u043e\u0442\u0447\u0435\u0442\u043e\u0432",
        primaryVersionId: "ver:cyr_en",
      });
      seedVersion(db, { versionId: "ver:cyr_en", objectId: "obj:cyr_en", skillId: "s:cyr_en", versionLabel: "1.0", isPrimary: 1 });
      seedSource(db, { objectId: "obj:cyr_en", versionId: "ver:cyr_en", platform: "github", url: "https://github.com/a/cyren/blob/main/SKILL.md" });

      const langReport = auditV3Db(db);
      const langCheck = langReport.checks.find((c) => c.id === "cjk_name_tagged_en");
      expect(langCheck?.count).toBe(2);
      const flaggedIds = (langCheck?.samples ?? []).map((s) => s.object_id);
      expect(flaggedIds).toContain("obj:zh_en");
      expect(flaggedIds).toContain("obj:ko_en");
      expect(flaggedIds).not.toContain("obj:emblem");
      expect(flaggedIds).not.toContain("obj:cyr_en");
      db.prepare("DELETE FROM object_sources WHERE object_id IN ('obj:emblem', 'obj:zh_en', 'obj:ko_en', 'obj:cyr_en')").run();
      db.prepare("DELETE FROM object_versions WHERE object_id IN ('obj:emblem', 'obj:zh_en', 'obj:ko_en', 'obj:cyr_en')").run();
      db.prepare("DELETE FROM objects WHERE object_id IN ('obj:emblem', 'obj:zh_en', 'obj:ko_en', 'obj:cyr_en')").run();
      const yamlSample = report.checks.find((c) => c.id === "invalid_frontmatter_yaml")?.samples[0] ?? {};
      expect(JSON.stringify(yamlSample)).not.toContain("Broken:");
      expect(JSON.stringify(yamlSample)).not.toContain("# Broken");
      const dupSample = report.checks.find((c) => c.id === "duplicate_exact_package_entry")?.samples[0] ?? {};
      expect("skill_md_head" in dupSample).toBe(false);
      expect(JSON.stringify(dupSample)).not.toContain("# Same Doc");

      expect(countVisibleV4Objects(db)).toBe(4);
      expect(getV3Facets(db).total).toBe(4);
      expect(browseV3Objects(db, {}, 1, 24).total).toBe(4);
      db.prepare("UPDATE object_versions SET security_status = 'suspicious' WHERE version_id = 'ver:dup2'").run();
      db.prepare("UPDATE object_versions SET implementation_quality = 'stub_or_mock' WHERE version_id = 'ver:multi'").run();
      expect(countVisibleV4Objects(db)).toBe(2);
      expect(getV3Facets(db).total).toBe(2);
      expect(browseV3Objects(db, {}, 1, 24).total).toBe(2);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags and repairs crawl timestamps stored as published_at and syncs objects.last_updated", async () => {
    expect(resolveUpstreamUpdatedAt("2026-06-27T00:00:00.000Z", [])).toBe("2026-06-27T00:00:00.000Z");
    expect(resolveUpstreamUpdatedAt("2026-12-15T10:00:00.000Z", ["2026-12-15T10:00:01.000Z"])).toBeNull();
    expect(resolveUpstreamUpdatedAt("2099-01-01T00:00:00.000Z", [])).toBeNull();
    expect(isAtOrAfterCutoff("2026-12-23T12:00:00Z", Date.parse("2026-12-23T12:00:00.500Z"))).toBe(false);
    expect(isAtOrAfterCutoff("2026-12-23T12:00:00.500Z", Date.parse("2026-12-23T12:00:00Z"))).toBe(true);
    expect(compareIsoTimestampsDesc("2026-12-23T12:00:00.500Z", "2026-12-23T12:00:00Z")).toBeLessThan(0);

    const { dir, dbPath } = createTempDbPath();
    try {
      const db = openV3Db(dbPath);
      seedObject(db, { objectId: "obj:ts1", name: "Equity Analyst", primaryVersionId: "ver:ts_primary" });
      db.prepare("UPDATE objects SET last_updated = '2026-12-15T10:00:00.000Z' WHERE object_id = 'obj:ts1'").run();
      seedVersion(db, {
        versionId: "ver:ts_primary",
        objectId: "obj:ts1",
        skillId: "s:ts_primary",
        versionLabel: "1.0.7",
        isPrimary: 1,
      });
      seedVersion(db, {
        versionId: "ver:ts_secondary",
        objectId: "obj:ts1",
        skillId: "s:ts_secondary",
        versionLabel: "v1.0.0",
        isPrimary: 0,
      });
      db.prepare("UPDATE object_versions SET published_at = '2026-06-27T08:00:00.000Z' WHERE version_id = 'ver:ts_primary'").run();
      db.prepare("UPDATE object_versions SET published_at = '2026-12-15T10:00:00.000Z' WHERE version_id = 'ver:ts_secondary'").run();
      seedSource(db, {
        objectId: "obj:ts1",
        versionId: "ver:ts_primary",
        platform: "clawhub",
        url: "https://clawhub.ai/alice/equity-analyst",
      });
      seedSource(db, {
        objectId: "obj:ts1",
        versionId: "ver:ts_secondary",
        platform: "github",
        url: "https://github.com/mirror/skills/blob/main/skills/equity-analyst/SKILL.md",
      });
      db.prepare("UPDATE object_sources SET fetched_at = '2026-12-24T10:00:00.000Z' WHERE object_id = 'obj:ts1'").run();

      const beforeAudit = auditV3Db(db);
      expect(beforeAudit.checks.find((c) => c.id === "untrusted_version_published_at")?.count).toBe(1);

      const summary = await repairV3Sources(db, {});
      expect(summary.crawlTimestampsCleared).toBe(1);

      const secRow = db
        .prepare("SELECT published_at FROM object_versions WHERE version_id = 'ver:ts_secondary'")
        .get() as { published_at: string };
      const primRow = db
        .prepare("SELECT published_at FROM object_versions WHERE version_id = 'ver:ts_primary'")
        .get() as { published_at: string };
      const objRow = db
        .prepare("SELECT last_updated FROM objects WHERE object_id = 'obj:ts1'")
        .get() as { last_updated: string };
      expect(secRow.published_at).toBe("");
      expect(primRow.published_at).toBe("2026-06-27T08:00:00.000Z");
      expect(objRow.last_updated).toBe("2026-06-27T08:00:00.000Z");

      const afterAudit = auditV3Db(db);
      expect(afterAudit.checks.find((c) => c.id === "untrusted_version_published_at")?.count).toBe(0);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
