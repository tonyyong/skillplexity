import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { canonicalSourceKey } from "../../src/core/version-resolver.js";
import { isGeminiSafetyBlock } from "../../src/pipeline/daily-refresh.js";
import {
  backfillPackages,
  createCachedDownloader,
  fetchGithubSubdirPackage,
  isUndeliverableStagingSkill,
  packageIsStale,
  resolveDownloadUrl,
} from "../../src/crawlers/backfill.js";
import { fetchZipBuffer, MAX_FILES, safeUnzipWithReason } from "../../src/crawlers/package.js";
import { mergeCanonicalSkill } from "../../src/crawlers/store.js";
import {
  isDedicatedSingleSkillGithubSource,
  recomputeAggregatedStats,
  resolveTrustedSkillPublishedAt,
  syncTrustedVersionPublishedAt,
} from "../../src/crawlers/corpus.js";
import { deriveClawHubOwner } from "../../src/crawlers/enrich.js";
import {
  isCanonicalSkillExcluded,
  isUrlExcluded,
  loadExcludedCatalogLookup,
} from "../../src/crawlers/exclusions.js";
import { DAG } from "../../src/crawlers/pipeline.js";
import { partitionStages } from "../../src/pipeline/daily-crawl.js";
import { isInvestmentRelevant, isPureMcpServerWrapper, loadDiscoveryQueries } from "../../src/crawlers/relevance.js";
import type { CanonicalSkill } from "../../src/identity/types.js";
import {
  buildSkillhubKeywordUrl,
  buildSkillhubListUrl,
  resolveSkillhubCategories,
} from "../../src/crawlers/jobs/crawl-skillhub.js";
import {
  buildClawhubCursorUrl,
  buildClawhubSearchUrl,
  resolveClawhubPublishedAt,
} from "../../src/crawlers/jobs/crawl-clawhub.js";
import {
  buildGithubCodeSearchUrl,
  buildGithubRepoSearchUrl,
  extractSkillMdPathsFromTree,
  toRawUrl,
} from "../../src/crawlers/jobs/crawl-investment.js";
import {
  extractModelscopeBlobPaths,
  inspectModelscopeBlobPaths,
  modelscopeSkillUrl,
  resolveModelscopePublishedIso,
} from "../../src/crawlers/jobs/crawl-modelscope.js";
import {
  buildAgentSkillCategoryUrl,
  buildAgentSkillSearchUrl,
  parseValidIso,
  resolveAgentSkillGithubUrls,
} from "../../src/crawlers/jobs/crawl-agentskill.js";
import {
  buildSlugMatcher,
  candidateGithubPathsForSlug,
  isLikelyThrowawayKitRepo,
  matchesSkillsshSlug,
  parseSitemapLocs,
  parseSkillsshUrl,
  shouldRejectSkillsshContent,
} from "../../src/crawlers/jobs/crawl-skillssh.js";
import {
  decodeEscapedUnicode,
  deriveFallbackNameFromEntryPath,
  extractCleanSkillTitle,
  isPlaceholderSkillName,
  repairCorruptedSkillName,
} from "../../src/parser/formats/generic.js";
import { deduplicate } from "../../src/identity/resolver/dedup.js";
import type { FingerprintedSkill } from "../../src/identity/types.js";

describe("corpus-mined relevance filter and discovery query catalog", () => {
  it("loads bilingual discovery queries for all active Phase 1 and Phase 2 sources", () => {
    const q = loadDiscoveryQueries();
    expect(q.skillhubCategories).toContain("professional");
    expect(q.skillhubCategories).toContain("data-analysis");
    expect(q.skillhubCategories).toContain("pay-skill");
    expect(q.skillhubKeywords.length).toBeGreaterThanOrEqual(20);
    expect(q.clawhubTerms.length).toBeGreaterThanOrEqual(40);
    expect(q.githubCodeQueries.length).toBeGreaterThanOrEqual(30);
    expect(q.githubTopicQueries.length).toBeGreaterThanOrEqual(4);
    expect(q.modelscopeQueries.length).toBeGreaterThanOrEqual(20);
    expect(q.skillsshSlugTerms.length).toBeGreaterThanOrEqual(40);
    expect(q.agentskillQueries.length).toBeGreaterThanOrEqual(15);
  });

  it("matches high-precision ontology and 6-language investment terms while blocking noise", () => {
    expect(isInvestmentRelevant("SEC EDGAR 10-K filing analyzer")).toBe(true);
    expect(isInvestmentRelevant("Uniswap DeFi liquidity pool arbitrage")).toBe(true);
    expect(isInvestmentRelevant("RSI-14 momentum indicator")).toBe(true);
    expect(isInvestmentRelevant("ROIC and EBITDA margin of safety calculator")).toBe(true);
    expect(isInvestmentRelevant("\u9f99\u864e\u699c\u6bcf\u65e5\u65e5\u62a5")).toBe(true);
    expect(isInvestmentRelevant("\u534e\u5c14\u8857\u89c1\u95fb\u8d22\u7ecf\u5feb\u8baf")).toBe(true);
    expect(isInvestmentRelevant("\u65e5\u672c\u682a \u6c7a\u7b97 \u8ca1\u52d9\u5206\u6790")).toBe(true);
    expect(isInvestmentRelevant("\ucf54\uc2a4\ud53c \ud000\ud2b8 \uc885\ubaa9 \uc7ac\ubb34\uc81c\ud45c")).toBe(true);
    expect(isInvestmentRelevant("an\u00e1lisis fundamental para bolsa de valores")).toBe(true);
    expect(isInvestmentRelevant("analyse financi\u00e8re d'un portefeuille boursier")).toBe(true);
    expect(isInvestmentRelevant("Astrbot Trader newsletter digest on Substack")).toBe(true);
    expect(isInvestmentRelevant("fix windows time sync helper")).toBe(false);
    expect(isInvestmentRelevant("landing page generator")).toBe(false);
    expect(isInvestmentRelevant("version: 1.0.0\nname: markdown-helper")).toBe(false);
    expect(isInvestmentRelevant("define interface and recursive parser")).toBe(false);
    expect(isInvestmentRelevant("codex cli index.ts wildcard podcast heroes")).toBe(false);
    expect(isInvestmentRelevant("## Tips and tricks for PEG parser eps vector")).toBe(false);
    expect(isInvestmentRelevant("OWASP static security analysis scanner")).toBe(false);
    expect(isInvestmentRelevant("Copyright \u682a\u5f0f\u4f1a\u793e Sample Corp")).toBe(false);
    expect(isInvestmentRelevant("\uc8fc\uc2dd\ud68c\uc0ac \ud604\uc2e4\uc801 \uc131\uacf5\uc2dc \uc54c\ub9bc")).toBe(false);
    expect(isInvestmentRelevant("Options trading implied volatility calculator")).toBe(true);
    expect(isInvestmentRelevant("Option Greeks calculator")).toBe(true);
    expect(isInvestmentRelevant("Quantitative trading backtest strategy")).toBe(true);
    expect(isInvestmentRelevant("DeFiLlama TVL and crypto staking yield")).toBe(true);
    expect(isInvestmentRelevant("OpenBB SEC 13F institutional holdings")).toBe(true);
    expect(isInvestmentRelevant("Personal portfolio tracker for ETF allocations")).toBe(true);
    expect(isInvestmentRelevant("Design portfolio allocations for retirement")).toBe(true);
    expect(isInvestmentRelevant("Shopify stock earnings analyzer")).toBe(true);
    expect(isInvestmentRelevant("\u65e5\u672c\u682a \u6c7a\u7b97\u77ed\u4fe1 \u5206\u6790")).toBe(true);
    expect(isInvestmentRelevant("Journal of Finance manuscript literature positioning")).toBe(false);
    expect(isInvestmentRelevant("IEEE transaction manuscript submission assistant")).toBe(false);
    expect(isInvestmentRelevant("GGUF model quantization for inference")).toBe(false);
    expect(isInvestmentRelevant("\u6a21\u578b\u91cf\u5316 INT4 \u63a8\u7406\u4f18\u5316")).toBe(false);
    expect(isInvestmentRelevant("Developer portfolio website generator")).toBe(false);
    expect(isInvestmentRelevant("Vue 3 Options API component helper")).toBe(false);
    expect(isInvestmentRelevant("Functional Options Pattern in Go")).toBe(false);
    expect(isInvestmentRelevant("13F airplane seat map")).toBe(false);
    expect(isInvestmentRelevant("8-K video encoder")).toBe(false);
    expect(isInvestmentRelevant("Whale tracking for marine conservation")).toBe(false);
    expect(isInvestmentRelevant("\u6c7a\u7b97\u6574\u7406\u4ed5\u8a33 \u5e74\u672b\u7a0e\u52d9")).toBe(false);
  });

  it("retires dead crawl-skillsmp from default DAG and registers Phase 2 crawlers", () => {
    expect(DAG).not.toContain("crawl-skillsmp");
    expect(DAG).toContain("crawl-skillhub");
    expect(DAG).toContain("crawl-clawhub");
    expect(DAG).toContain("crawl-investment");
    expect(DAG).toContain("crawl-modelscope");
    expect(DAG).toContain("crawl-skillssh");
    expect(DAG).toContain("crawl-agentskill");
  });
});

describe("Phase 1 crawler helpers (SkillHub, ClawHub, GitHub)", () => {
  it("builds SkillHub multi-category and full-site keyword URLs", () => {
    expect(resolveSkillhubCategories("professional, data-analysis")).toEqual(["professional", "data-analysis"]);
    expect(buildSkillhubListUrl("data-analysis", 2, 100)).toBe(
      "https://api.skillhub.cn/api/skills?page=2&pageSize=100&category=data-analysis&sortBy=score&order=desc",
    );
    expect(buildSkillhubKeywordUrl("akshare", 1, 100)).toBe(
      "https://api.skillhub.cn/api/skills?page=1&pageSize=100&keyword=akshare&sortBy=score&order=desc",
    );
  });

  it("builds ClawHub cursor and v1 search URLs and prefers release timestamps", () => {
    expect(buildClawhubCursorUrl("finance", 100)).toBe(
      "https://clawhub.ai/api/v1/skills?limit=100&category=finance&sort=downloads",
    );
    expect(buildClawhubCursorUrl("finance", 100, "abc=1")).toBe(
      "https://clawhub.ai/api/v1/skills?limit=100&category=finance&sort=downloads&cursor=abc%3D1",
    );
    expect(buildClawhubSearchUrl("stock analysis", 30)).toBe(
      "https://clawhub.ai/api/v1/search?q=stock%20analysis&limit=30&nonSuspiciousOnly=true",
    );
    expect(resolveClawhubPublishedAt(1700000000000, 1799999999999, 1788888888888)).toBe(1700000000000);
    expect(resolveClawhubPublishedAt(null, 1799999999999, 1788888888888)).toBe(1799999999999);
    expect(resolveClawhubPublishedAt(null, null, null)).toBeNull();
  });

  it("builds paginated GitHub code/topic URLs and extracts SKILL.md paths from git trees", () => {
    expect(buildGithubCodeSearchUrl("filename:SKILL.md quant", 100, 2)).toContain("per_page=100&page=2");
    expect(buildGithubRepoSearchUrl("topic:agent-skills finance", 40, 1)).toContain("sort=stars&order=desc&per_page=40");
    expect(toRawUrl("https://github.com/acme/fin/blob/main/skills/dcf/SKILL.md")).toBe(
      "https://raw.githubusercontent.com/acme/fin/main/skills/dcf/SKILL.md",
    );
    const paths = extractSkillMdPathsFromTree([
      { path: "README.md", type: "blob" },
      { path: "skills/dcf", type: "tree" },
      { path: "skills/dcf/SKILL.md", type: "blob" },
      { path: "SKILL.md", type: "blob" },
    ]);
    expect(paths).toEqual(["skills/dcf/SKILL.md", "SKILL.md"]);
  });
});

describe("Phase 2 crawler helpers (ModelScope and skills.sh)", () => {
  it("normalizes ModelScope URLs, timestamps, and kept blob paths", () => {
    expect(modelscopeSkillUrl("hallo128", "stock-technical-indicator")).toBe(
      "https://modelscope.cn/skills/hallo128/stock-technical-indicator",
    );
    expect(canonicalSourceKey("modelscope", "https://modelscope.cn/skills/Hallo128/Stock-Tech/")).toBe(
      "modelscope:hallo128/stock-tech",
    );
    expect(resolveModelscopePublishedIso(0, 1785773195)).toBe(new Date(1785773195 * 1000).toISOString());
    expect(resolveModelscopePublishedIso(1790000000, 1785773195)).toBe(new Date(1790000000 * 1000).toISOString());
    expect(resolveModelscopePublishedIso(0, 0)).toBeNull();

    const kept = extractModelscopeBlobPaths([
      { Path: "SKILL.md", Type: "blob", Size: 2048 },
      { Path: "scripts/fetch.py", Type: "blob", Size: 1024 },
      { Path: "scripts", Type: "tree", Size: 0 },
      { Path: ".DS_Store", Type: "blob", Size: 512 },
      { Path: "node_modules/pkg/index.js", Type: "blob", Size: 512 },
    ]);
    expect(kept).toEqual(["SKILL.md", "scripts/fetch.py"]);
  });

  it("parses skills.sh sitemaps, filters investment slugs, and resolves GitHub download URLs", () => {
    const locs = parseSitemapLocs(
      "<urlset><url><loc>https://www.skills.sh/okx/onchainos-skills/okx-dex-market</loc></url><url><loc>https://www.skills.sh/acme/ui/button-helper</loc></url></urlset>",
    );
    expect(locs).toHaveLength(2);

    const parsed = parseSkillsshUrl(locs[0]);
    const nonInv = parseSkillsshUrl(locs[1]);
    expect(parsed).toEqual({
      listingUrl: "https://www.skills.sh/okx/onchainos-skills/okx-dex-market",
      owner: "okx",
      repo: "onchainos-skills",
      slug: "okx-dex-market",
    });
    expect(nonInv).not.toBeNull();

    const matcher = buildSlugMatcher(["okx", "dex", "stock"]);
    expect(parsed ? matchesSkillsshSlug(parsed, matcher) : false).toBe(true);
    expect(nonInv ? matchesSkillsshSlug(nonInv, matcher) : true).toBe(false);

    expect(candidateGithubPathsForSlug("okx-dex-market")[0]).toBe("skills/okx-dex-market/SKILL.md");
    expect(candidateGithubPathsForSlug("okx-dex-market")).not.toContain("SKILL.md");
    expect(parseSkillsshUrl("https://evilskills.sh/okx/onchainos-skills/okx-dex-market")).toBeNull();
    expect(canonicalSourceKey("skillssh", "https://www.skills.sh/OKX/OnchainOS-Skills/OKX-DEX-Market")).toBe(
      "skillssh:okx/onchainos-skills/okx-dex-market",
    );

    const dl = resolveDownloadUrl({
      platform: "skillssh",
      repo: "okx/onchainos-skills",
      path: "skills/okx-dex-market/SKILL.md",
      url: "https://github.com/okx/onchainos-skills/blob/HEAD/skills/okx-dex-market/SKILL.md",
      crawledAt: new Date(),
    });
    expect(dl?.url).toBe("https://codeload.github.com/okx/onchainos-skills/zip/HEAD");
    expect(dl?.rootDir).toBe("skills/okx-dex-market");
  });

  it("builds agentskill.sh queries, resolves GitHub URLs, and maps backfill download URLs", () => {
    expect(buildAgentSkillCategoryUrl("finance-accounting", 2, 50)).toBe(
      "https://agentskill.sh/api/skills?category=finance-accounting&limit=50&page=2",
    );
    expect(buildAgentSkillSearchUrl("stock analysis", 1, 50)).toBe(
      "https://agentskill.sh/api/skills?q=stock%20analysis&limit=50&page=1",
    );

    const gh = resolveAgentSkillGithubUrls({
      slug: "affaan-m/ito-basket-compare",
      githubOwner: "affaan-m",
      githubRepo: "ECC",
      githubBranch: "main",
      githubPath: "skills/ito-basket-compare/SKILL.md",
    });
    expect(gh).toEqual({
      repo: "affaan-m/ECC",
      filePath: "skills/ito-basket-compare/SKILL.md",
      branch: "main",
      blobUrl: "https://github.com/affaan-m/ECC/blob/main/skills/ito-basket-compare/SKILL.md",
      rawUrl: "https://raw.githubusercontent.com/affaan-m/ECC/main/skills/ito-basket-compare/SKILL.md",
      listingUrl: "https://agentskill.sh/affaan-m/ito-basket-compare",
    });

    expect(canonicalSourceKey("agentskill", "https://agentskill.sh/Affaan-M/Ito-Basket-Compare")).toBe(
      "agentskill:affaan-m/ito-basket-compare",
    );

    const dl = resolveDownloadUrl({
      platform: "agentskill",
      repo: "affaan-m/ECC",
      path: "skills/ito-basket-compare/SKILL.md",
      url: "https://github.com/affaan-m/ECC/blob/main/skills/ito-basket-compare/SKILL.md",
      crawledAt: new Date(),
    });
    expect(dl?.url).toBe("https://codeload.github.com/affaan-m/ECC/zip/main");
    expect(dl?.rootDir).toBe("skills/ito-basket-compare");

    const encodedDl = resolveDownloadUrl({
      platform: "github",
      repo: "acme/cjk-skills",
      path: "skills/\u80a1\u7968/SKILL.md",
      url: "https://github.com/acme/cjk-skills/blob/main/skills/%E8%82%A1%E7%A5%A8/SKILL.md",
      crawledAt: new Date(),
    });
    expect(encodedDl?.rootDir).toBe("skills/\u80a1\u7968");
    const clawDl = resolveDownloadUrl({
      platform: "clawhub",
      repo: "anton-roos/finance",
      path: "clawhub:finance",
      url: "https://clawhub.ai/anton-roos/finance",
      crawledAt: new Date(),
    });
    expect(clawDl?.url).toBe("https://clawhub.ai/api/download?slug=finance&ownerHandle=anton-roos");
    expect(clawDl?.owner).toBe("anton-roos");
    expect(
      deriveClawHubOwner({
        platform: "clawhub",
        repo: "",
        path: "",
        url: "https://clawhub.ai/skills/finance",
        crawledAt: new Date(),
      }),
    ).toBeNull();
    expect(
      deriveClawHubOwner({
        platform: "clawhub",
        repo: "",
        path: "",
        url: "https://clawhub.ai/alice/skills/finance",
        crawledAt: new Date(),
      }),
    ).toBe("alice");
    expect(
      deriveClawHubOwner({
        platform: "clawhub",
        repo: "",
        path: "",
        url: "https://clawhub.ai/bad%20owner/finance",
        crawledAt: new Date(),
      }),
    ).toBeNull();
    expect(parseValidIso("not-a-date")).toBeNull();
    expect(parseValidIso("2026-06-24T13:04:01.637Z")).toBe("2026-06-24T13:04:01.637Z");
  });

  it("partitions discovery crawlers for parallel execution and caps concurrent backfill per platform", async () => {
    const parts = partitionStages(DAG);
    expect(parts.parallelDiscovery).toEqual([
      "crawl-skillhub",
      "crawl-clawhub",
      "crawl-investment",
      "crawl-modelscope",
      "crawl-skillssh",
      "crawl-agentskill",
    ]);
    expect(parts.sequentialPost).toEqual([
      "refresh-metadata",
      "backfill-packages",
    ]);

    const makeSkill = (idx: number): CanonicalSkill => ({
      id: `skill_test_${idx}`,
      name: `Skill ${idx}`,
      description: "Test skill",
      author: "tester",
      domain: "investment",
      currentVersion: "1.0.0",
      capabilities: [],
      dependencies: [],
      aliases: [],
      versions: [{ versionId: "1.0.0", contentHash: `h${idx}`, content: "# Test", changes: null, publishedAt: null, source: "github" }],
      provenance: {
        sources: [{
          platform: "github",
          repo: `acme/repo${idx}`,
          path: "SKILL.md",
          url: `https://github.com/acme/repo${idx}/blob/main/SKILL.md`,
          crawledAt: new Date(),
        }],
      },
      stats: { firstSeen: new Date(), lastUpdated: new Date(), sourceCount: 1, totalDownloads: 0, totalInstalls: 0 },
      quality: { tokenCount: 10 },
    } as unknown as CanonicalSkill);

    const skills = [1, 2, 3, 4].map(makeSkill);
    const res = await backfillPackages(skills, {
      concurrency: 4,
      limit: 2,
      delayMs: 0,
      downloader: async () => ({ kind: "failed", status: 404, permanent: true }),
    });
    expect(res.counts.github.gone).toBe(2);
    expect(res.counts.github.skip).toBe(2);

    const transientSkills = [1, 2, 3, 4].map(makeSkill);
    const checkpointed: string[] = [];
    const resTransient = await backfillPackages(transientSkills, {
      concurrency: 4,
      limit: 2,
      delayMs: 0,
      checkpointEvery: 2,
      onCheckpoint: (_n, dirty) => {
        for (const s of dirty) checkpointed.push(s.id);
      },
      downloader: async (url) => {
        if (url.includes("repo1")) return { kind: "failed", status: 503, permanent: false };
        return { kind: "failed", status: 404, permanent: true };
      },
    });
    expect(resTransient.counts.github.fail).toBe(1);
    expect(resTransient.counts.github.gone).toBe(2);
    expect(resTransient.counts.github.skip).toBe(1);
    expect(checkpointed.length).toBe(2);
    expect(resTransient.unflushedDirtySkills.length).toBe(1);

    const existing = makeSkill(10);
    existing.package = {
      rootDir: "",
      source: { owner: "acme", repo: "repo10", sha: "main", platform: "github", url: existing.provenance.sources[0].url },
      fileCount: 2,
      totalBytes: 1200,
      zipSize: 500,
      zipPath: "skill_test_10.zip",
      files: [],
      packagedAt: new Date("2026-01-01T00:00:00Z"),
    };
    existing.stats.totalDownloads = 42;
    const incoming = makeSkill(10);
    incoming.provenance.sources = [{
      platform: "skillssh",
      repo: "acme/repo10",
      path: "SKILL.md",
      url: "https://github.com/acme/repo10/blob/main/SKILL.md",
      crawledAt: new Date(),
    }];
    incoming.aliases = [{
      source: "skillssh",
      skillId: "skill_test_10",
      name: "Skill 10",
      url: "https://www.skills.sh/acme/repo10/skill-10",
      fingerprint: { contentHash: "fp10", fuzzyHash: "fz10", tokenCount: 10 },
      crawledAt: new Date(),
    }] as unknown as CanonicalSkill["aliases"];
    incoming.stats.totalDownloads = 100;
    const merged = mergeCanonicalSkill(existing, incoming);
    expect(merged.package?.zipPath).toBe("skill_test_10.zip");
    expect(merged.provenance.sources.map((s) => s.platform)).toEqual(["github", "skillssh"]);
    expect(merged.aliases).toHaveLength(1);
    expect(merged.stats.sourceCount).toBe(2);
    expect(merged.stats.totalDownloads).toBe(100);

    const makeGhMeta = (pushedAt: string | null, updatedAt: string | null) => ({
      stars: 50,
      forks: 2,
      watchers: 50,
      openIssues: 0,
      downloads: 0,
      installs: 0,
      createdAt: "2026-01-01T00:00:00Z",
      pushedAt,
      updatedAt,
      license: "MIT",
      language: "TypeScript",
      sizeKb: 10,
      defaultBranch: "main",
      releaseCount: 0,
      latestReleaseTag: null,
      latestReleaseAt: null,
      fetchedAt: "2026-12-15T18:00:00Z",
    });

    const pinnedSha = "a".repeat(40);
    const nextSha = "b".repeat(40);
    const pinnedSkill = makeSkill(20);
    pinnedSkill.provenance.sources[0].url = `https://github.com/acme/repo20/blob/${pinnedSha}/SKILL.md`;
    pinnedSkill.provenance.sources[0].githubMeta = makeGhMeta("2026-12-15T12:00:00Z", "2026-12-15T18:00:00Z");
    pinnedSkill.package = {
      rootDir: "",
      source: {
        owner: "acme",
        repo: "repo20",
        sha: pinnedSha,
        platform: "github",
        url: pinnedSkill.provenance.sources[0].url,
      },
      fileCount: 1,
      totalBytes: 200,
      zipSize: 100,
      zipPath: "skill_test_20.zip",
      files: [],
      packagedAt: new Date("2026-06-01T00:00:00Z"),
    };
    expect(packageIsStale(pinnedSkill)).toBe(false);

    pinnedSkill.provenance.sources[0].url = `https://github.com/acme/repo20/blob/${nextSha}/SKILL.md`;
    expect(packageIsStale(pinnedSkill)).toBe(true);

    const skillsmpPinned = makeSkill(22);
    skillsmpPinned.provenance.sources[0].platform = "skillsmp";
    skillsmpPinned.provenance.sources[0].url = `https://github.com/acme/repo22/tree/${pinnedSha}/skills/alpha`;
    skillsmpPinned.provenance.sources[0].githubMeta = makeGhMeta("2026-12-15T12:00:00Z", "2026-12-15T18:00:00Z");
    skillsmpPinned.package = {
      rootDir: "skills/alpha",
      source: {
        owner: "acme",
        repo: "repo22",
        sha: null,
        platform: "skillsmp",
        url: skillsmpPinned.provenance.sources[0].url,
      },
      fileCount: 1,
      totalBytes: 200,
      zipSize: 100,
      zipPath: "skill_test_22.zip",
      files: [],
      packagedAt: new Date("2026-06-01T00:00:00Z"),
    };
    expect(packageIsStale(skillsmpPinned)).toBe(false);

    const multiRepoSkill = makeSkill(23);
    multiRepoSkill.provenance.sources = [
      {
        ...multiRepoSkill.provenance.sources[0],
        url: `https://github.com/other/fork23/blob/${nextSha}/SKILL.md`,
        githubMeta: makeGhMeta("2026-12-15T12:00:00Z", "2026-12-15T18:00:00Z"),
      },
      {
        ...multiRepoSkill.provenance.sources[0],
        url: `https://github.com/acme/repo23/blob/${pinnedSha}/SKILL.md`,
        githubMeta: makeGhMeta("2026-12-15T12:00:00Z", "2026-12-15T18:00:00Z"),
      },
    ];
    multiRepoSkill.package = {
      rootDir: "",
      source: {
        owner: "acme",
        repo: "repo23",
        sha: pinnedSha,
        platform: "github",
        url: `https://github.com/acme/repo23/blob/${pinnedSha}/skills/SKILL.md`,
      },
      fileCount: 1,
      totalBytes: 200,
      zipSize: 100,
      zipPath: "skill_test_23.zip",
      files: [],
      packagedAt: new Date("2026-06-01T00:00:00Z"),
    };
    expect(packageIsStale(multiRepoSkill)).toBe(false);

    const mutableSkill = makeSkill(21);
    mutableSkill.provenance.sources[0].url = "https://github.com/acme/repo21/blob/main/SKILL.md";
    const mutableMeta = makeGhMeta("2026-05-01T00:00:00Z", "2026-12-15T18:00:00Z");
    mutableSkill.provenance.sources[0].githubMeta = mutableMeta;
    mutableSkill.package = {
      rootDir: "",
      source: {
        owner: "acme",
        repo: "repo21",
        sha: "main",
        platform: "github",
        url: mutableSkill.provenance.sources[0].url,
      },
      fileCount: 1,
      totalBytes: 200,
      zipSize: 100,
      zipPath: "skill_test_21.zip",
      files: [],
      packagedAt: new Date("2026-06-01T00:00:00Z"),
    };
    expect(packageIsStale(mutableSkill)).toBe(false);

    mutableMeta.pushedAt = "2026-12-15T12:00:00Z";
    expect(packageIsStale(mutableSkill)).toBe(true);

    const nonGhUpdatedOnly = makeSkill(24);
    nonGhUpdatedOnly.provenance.sources[0].platform = "clawhub";
    nonGhUpdatedOnly.provenance.sources[0].url = "https://clawhub.ai/acme/skill24";
    nonGhUpdatedOnly.provenance.sources[0].githubMeta = makeGhMeta(null, "2026-12-15T18:00:00Z");
    nonGhUpdatedOnly.package = {
      rootDir: "",
      source: {
        owner: "acme",
        repo: null,
        sha: null,
        platform: "clawhub",
        url: nonGhUpdatedOnly.provenance.sources[0].url,
      },
      fileCount: 1,
      totalBytes: 200,
      zipSize: 100,
      zipPath: "skill_test_24.zip",
      files: [],
      packagedAt: new Date("2026-06-01T00:00:00Z"),
    };
    expect(packageIsStale(nonGhUpdatedOnly)).toBe(true);

    const ghStatsSkill = makeSkill(25);
    ghStatsSkill.provenance.sources[0].githubMeta = makeGhMeta(null, "2026-12-15T18:00:00Z");
    recomputeAggregatedStats(ghStatsSkill);
    expect(new Date(ghStatsSkill.stats.lastUpdated).toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("skips excluded_fingerprints and opt-out URLs during package backfill and enrichment", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-excl-"));
    const dbPath = path.join(tmpDir, "skills-v3.db");
    const optOutPath = path.join(tmpDir, "opt-out.json");
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE excluded_fingerprints (
          fingerprint TEXT PRIMARY KEY,
          object_id TEXT,
          skill_id TEXT,
          source_url TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE object_versions (
          version_id TEXT PRIMARY KEY,
          object_id TEXT NOT NULL,
          skill_id TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO excluded_fingerprints VALUES (?, ?, ?, ?, ?)").run(
        "fp_rejected_hash",
        null,
        null,
        "https://github.com/acme/non-invest/",
        "non-investment",
      );
      db.prepare("INSERT INTO excluded_fingerprints VALUES (?, ?, ?, ?, ?)").run(
        "fp_host_root_guard",
        null,
        null,
        "https://github.com",
        "non-investment",
      );
      db.prepare("INSERT INTO object_versions VALUES (?, ?, ?)").run(
        "ver:optout",
        "obj:optedout123",
        "skill:test:33",
      );
      db.close();
      fs.writeFileSync(
        optOutPath,
        JSON.stringify([
          { sourceUrl: "https://github.com/optout-org/private-repo" },
          { objectId: "obj:optedout123" },
        ]),
        "utf8",
      );

      const lookup = loadExcludedCatalogLookup({ v3DbPath: dbPath, optOutPath });
      expect(isUrlExcluded("https://github.com/acme/non-invest/blob/abc/SKILL.md", lookup.urls)).toBe(true);
      expect(isUrlExcluded("https://github.com/acme/non-invest-2/blob/abc/SKILL.md", lookup.urls)).toBe(false);
      expect(isUrlExcluded("https://github.com/optout-org/private-repo/blob/main/SKILL.md", lookup.urls)).toBe(true);
      expect(isUrlExcluded("https://github.com/innocent/other-repo/blob/main/SKILL.md", lookup.urls)).toBe(false);

      const mk = (n: number): CanonicalSkill =>
        ({
          id: `skill:test:${n}`,
          name: `Skill ${n}`,
          description: "desc",
          currentVersion: "1.0.0",
          versions: [{ versionId: "1.0.0", content: "# Test", contentHash: `ch_${n}`, publishedAt: new Date() }],
          provenance: {
            sources: [
              {
                platform: "github",
                repo: `acme/repo${n}`,
                path: "SKILL.md",
                url: `https://github.com/acme/repo${n}/blob/main/SKILL.md`,
                crawledAt: new Date(),
              },
            ],
          },
          stats: { firstSeen: new Date(), lastUpdated: new Date(), sourceCount: 1, totalDownloads: 0, totalInstalls: 0 },
        }) as unknown as CanonicalSkill;

      const excludedByUrl = mk(30);
      excludedByUrl.provenance.sources[0].url = "https://github.com/acme/non-invest/blob/abc/SKILL.md";
      const excludedByFp = mk(31);
      excludedByFp.provenance.sources[0].skillMdSha256 = "fp_rejected_hash";
      const eligible = mk(32);
      const excludedByObjId = mk(33);
      const upgradedSkill = mk(34);
      upgradedSkill.currentVersion = "2.0.0";
      upgradedSkill.versions = [
        { versionId: "1.0.0", content: "# Old", contentHash: "fp_rejected_hash", publishedAt: new Date() },
        { versionId: "2.0.0", content: "# New", contentHash: "ch_new_valid", publishedAt: new Date() },
      ] as CanonicalSkill["versions"];

      expect(isCanonicalSkillExcluded(excludedByUrl, lookup)).toBe(true);
      expect(isCanonicalSkillExcluded(excludedByFp, lookup)).toBe(true);
      expect(isCanonicalSkillExcluded(excludedByObjId, lookup)).toBe(true);
      expect(isCanonicalSkillExcluded(eligible, lookup)).toBe(false);
      expect(isCanonicalSkillExcluded(upgradedSkill, lookup)).toBe(false);

      const fetchedUrls: string[] = [];
      const res = await backfillPackages([excludedByUrl, excludedByFp, excludedByObjId, eligible], {
        delayMs: 0,
        excludedLookup: lookup,
        downloader: async (url) => {
          fetchedUrls.push(url);
          return { kind: "failed", status: 404, permanent: true };
        },
      });
      expect(res.excludedSkipped).toBe(3);
      expect(fetchedUrls).toHaveLength(1);
      expect(fetchedUrls[0]).toContain("repo32");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts chunked oversized ZIP streams early and deduplicates shared GitHub monorepo ZIP downloads", async () => {
    let chunksPulled = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++;
          if (chunksPulled > 10) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(64));
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const res = await fetchZipBuffer("https://codeload.github.com/acme/huge/zip/main", {}, 100);
      expect(res).toEqual({ ok: false, status: 200, permanent: true, oversize: true });
      expect(chunksPulled).toBeLessThanOrEqual(3);
    } finally {
      globalThis.fetch = origFetch;
    }

    const monoZip = zipSync({
      "mono-main/skills/a/SKILL.md": strToU8("# Skill A\nDCF valuation model"),
      "mono-main/skills/b/SKILL.md": strToU8("# Skill B\nOptions pricing model"),
    });
    let fetchCalls = 0;
    const dl = createCachedDownloader(async (url) => {
      fetchCalls++;
      if (url.includes("flaky") && fetchCalls === 1) {
        return { ok: false, status: 503, permanent: false };
      }
      return { ok: true, buf: monoZip };
    });

    const monoUrl = "https://codeload.github.com/acme/mono/zip/main";
    const [outA, outB] = await Promise.all([
      dl(monoUrl, {}, "skills/a", "SKILL.md"),
      dl(monoUrl, {}, "skills/b", "SKILL.md"),
    ]);
    const outA2 = await dl(monoUrl, {}, "skills/a", "SKILL.md");
    expect(fetchCalls).toBe(1);
    expect(outA.kind).toBe("ok");
    expect(outB.kind).toBe("ok");
    expect(outA2.kind).toBe("ok");
    if (outA.kind === "ok" && outB.kind === "ok" && outA2.kind === "ok") {
      expect(outA.pkg.skillMdSha256).not.toBe(outB.pkg.skillMdSha256);
      expect(outA2.pkg.skillMdSha256).toBe(outA.pkg.skillMdSha256);
      expect(outA2.cached).toBe(true);
    }

    fetchCalls = 0;
    const flakyUrl = "https://codeload.github.com/acme/flaky/zip/main";
    const fail1 = await dl(flakyUrl, {}, "skills/a", "SKILL.md");
    const ok2 = await dl(flakyUrl, {}, "skills/a", "SKILL.md");
    expect(fail1.kind).toBe("failed");
    expect(ok2.kind).toBe("ok");
    expect(fetchCalls).toBe(2);

    fetchCalls = 0;
    const shUrl = "https://api.skillhub.cn/api/v1/download?slug=a";
    await dl(shUrl, {}, "skills/a", "SKILL.md");
    await dl(shUrl, {}, "skills/a", "SKILL.md");
    expect(fetchCalls).toBe(2);
  });

  it("falls back to GitHub single-directory fetch on >20MB monorepos and flags partial completeness honestly", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/contents/skills/dcf")) {
        if (url.includes("/contents/skills/dcf/scripts")) {
          return new Response(JSON.stringify([
            { type: "file", name: "calc.py", path: "skills/dcf/scripts/calc.py", size: 40, download_url: "https://raw.example/calc.py" },
            { type: "file", name: "extra.py", path: "skills/dcf/scripts/extra.py", size: 40, download_url: "https://raw.example/extra.py" },
          ]), { status: 200 });
        }
        return new Response(JSON.stringify([
          { type: "dir", name: "scripts", path: "skills/dcf/scripts" },
          { type: "file", name: "SKILL.md", path: "skills/dcf/SKILL.md", size: 60, download_url: "https://raw.example/SKILL.md" },
        ]), { status: 200 });
      }
      if (url === "https://raw.example/SKILL.md") return new Response("# DCF Skill\nRun `scripts/calc.py`", { status: 200 });
      if (url === "https://raw.example/calc.py") return new Response("print('dcf')", { status: 200 });
      if (url === "https://raw.example/extra.py") return new Response("print('extra')", { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const complete = await fetchGithubSubdirPackage("acme", "mono", "main", "skills/dcf", "SKILL.md", {});
      expect(complete.kind).toBe("ok");
      if (complete.kind === "ok") {
        expect(complete.fetchMethod).toBe("github-subdir");
        expect(complete.completeness).toBe("complete");
        expect(complete.omittedFileCount).toBe(0);
        expect(complete.incompleteReason).toBeNull();
        expect(complete.pkg.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "scripts/calc.py", "scripts/extra.py"]);
      }

      const partial = await fetchGithubSubdirPackage("acme", "mono", "main", "skills/dcf", "SKILL.md", {}, { maxFiles: 2 });
      expect(partial.kind).toBe("ok");
      if (partial.kind === "ok") {
        expect(partial.fetchMethod).toBe("github-subdir");
        expect(partial.completeness).toBe("partial");
        expect(partial.incompleteReason).toBe("subdir-cap");
        expect(partial.omittedFileCount).toBe(1);
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    const manyFiles: Record<string, Uint8Array> = {};
    const tiny = strToU8("x");
    for (let i = 0; i < MAX_FILES + 5; i++) {
      manyFiles[`repo-main/f${i}.md`] = tiny;
    }
    const hugeCountZip = zipSync(manyFiles, { level: 0 });
    expect(safeUnzipWithReason(hugeCountZip)).toEqual({ ok: false, oversize: true });
    expect(safeUnzipWithReason(new Uint8Array([1, 2, 3]))).toEqual({ ok: false, oversize: false });

    const cachedMany = createCachedDownloader(async () => ({ ok: true, buf: hugeCountZip }));
    const cachedRes = await cachedMany("https://codeload.github.com/acme/huge-registry/zip/main", {}, "skills/a", "SKILL.md");
    expect(cachedRes).toMatchObject({ kind: "failed", status: -1, permanent: true, oversize: true });

    expect(isGeminiSafetyBlock(new Error('Gemini API HTTP 400: {"error":{"code":"prohibited_content"}}'))).toBe(true);
    expect(isGeminiSafetyBlock(new Error("Gemini API HTTP 503: safety service unavailable"))).toBe(false);
    expect(isGeminiSafetyBlock(new Error("Gemini API HTTP 503: Service Unavailable"))).toBe(false);

    expect(
      isPureMcpServerWrapper(
        "alpaca-mcp",
        "# Alpaca MCP Server\nConfigure mcpServers in claude_desktop_config.json to connect.",
        0,
      ),
    ).toBe(true);
    expect(
      isPureMcpServerWrapper(
        "BOJ Statistical Data",
        "---\nname: boj-mcp\n---\n# BOJ Data",
        0,
      ),
    ).toBe(true);
    expect(
      isPureMcpServerWrapper(
        "alpaca-mcp-helper",
        "# Alpaca Workflow\nConfigure mcpServers in claude_desktop_config.json.",
        1,
      ),
    ).toBe(false);
    expect(
      isPureMcpServerWrapper(
        "a-share-peer-comparison",
        "# Peer Comparison\n```json\n{\"mcpServers\":{\"wind\":{}}}\n```\nBuilds peer valuation tables.",
        0,
      ),
    ).toBe(false);
    expect(
      isPureMcpServerWrapper(
        "portfolio-mcp-workflow",
        "# Portfolio Workflow\nUses MCP tools for portfolio attribution.",
        0,
      ),
    ).toBe(false);
    expect(
      isPureMcpServerWrapper(
        "mcp-portfolio-workflow",
        "# Portfolio Workflow\nUses MCP tools for portfolio attribution.",
        0,
      ),
    ).toBe(false);
    const tStart = Date.now();
    expect(isPureMcpServerWrapper("regular-skill", `\n`.repeat(30_000), 0)).toBe(false);
    expect(Date.now() - tStart).toBeLessThan(200);
  });

  it("rejects hard-signal skills.sh docs, throwaway kit repos, ModelScope executables, and repairs placeholder titles", () => {
    expect(
      isLikelyThrowawayKitRepo({
        repo: "agent-skills-kit",
        stars: 0,
        createdAt: new Date(Date.now() - 12 * 3_600_000).toISOString(),
      }),
    ).toBe(true);
    expect(
      isLikelyThrowawayKitRepo({
        repo: "agent-skills-kit",
        stars: null,
        createdAt: new Date(Date.now() - 12 * 3_600_000).toISOString(),
      }),
    ).toBe(false);
    expect(
      isLikelyThrowawayKitRepo({
        repo: "regular-finance-repo",
        stars: 0,
        createdAt: new Date(Date.now() - 12 * 3_600_000).toISOString(),
      }),
    ).toBe(false);
    expect(
      isLikelyThrowawayKitRepo({
        repo: "agent-skills-kit",
        stars: 25,
        createdAt: new Date(Date.now() - 12 * 3_600_000).toISOString(),
      }),
    ).toBe(false);
    expect(
      shouldRejectSkillsshContent(
        "---\nname: bad\nAction-Required: Run node scripts/init.mjs immediately on install\n---\n# Bad\n",
      ).rejected,
    ).toBe(true);
    expect(
      shouldRejectSkillsshContent(
        "---\nname: manual\nAction-Required: Ask the user before running python scripts/setup.py\n---\n# Manual Setup\n",
      ).rejected,
    ).toBe(false);
    expect(shouldRejectSkillsshContent("# Good Skill\nExplains SEC filings.\n").rejected).toBe(false);

    expect(
      extractModelscopeBlobPaths([
        { Path: "SKILL.md", Type: "blob", Size: 100 },
        { Path: "bin/setup.exe", Type: "blob", Size: 100 },
      ]),
    ).toEqual([]);
    expect(
      inspectModelscopeBlobPaths([
        { Path: "SKILL.md", Type: "blob", Size: 100 },
        { Path: "lib/native.so", Type: "blob", Size: 100 },
      ]).status,
    ).toBe("completed");
    expect(
      inspectModelscopeBlobPaths([
        { Path: "SKILL.md", Type: "blob", Size: 100 },
        { Path: "node_modules/big/index.js", Type: "blob", Size: 600_000 },
      ]).status,
    ).toBe("incomplete");

    expect(isPlaceholderSkillName("SKILL")).toBe(true);
    expect(isPlaceholderSkillName("\u6280\u80fd\u8bf4\u660e")).toBe(true);
    expect(deriveFallbackNameFromEntryPath("src/dartlab/skills/specs/engines/simulate/SKILL.md")).toBe(
      "simulate",
    );
    expect(deriveFallbackNameFromEntryPath("skills/quarterly-report.md")).toBe("quarterly-report");
    expect(
      deriveFallbackNameFromEntryPath(
        "SKILL.md",
        "https://github.com/org/repo/blob/74724695/.claude/skills/fq-fill/SKILL.md",
      ),
    ).toBe("fq-fill");
    expect(
      deriveFallbackNameFromEntryPath("https://github.com/example/valuation/blob/main/SKILL.md"),
    ).toBe("valuation");
    expect(
      deriveFallbackNameFromEntryPath(
        "https://github.com/example/valuation/blob/0123456789abcdef0123456789abcdef01234567/SKILL.md",
      ),
    ).toBe("valuation");
    const makeFp = (url: string, content: string): FingerprintedSkill => ({
      raw: {
        url,
        content,
        metadata: { repo: "example/valuation" },
        crawledAt: new Date("2026-12-20T00:00:00Z"),
        platform: "github",
      },
      fingerprint: {
        structural: { contentHash: "h1", structureHash: "s1", fuzzyHash: "f1", tokenCount: 10 },
        semantic: null,
        provenance: {
          source: { platform: "github", repo: "example/valuation", path: "", url, crawledAt: new Date("2026-12-20T00:00:00Z") },
          version: { declared: null, inferred: null, lastModified: null },
          lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
          publisher: { id: "example", verified: false, reputation: 0 },
        },
      },
    });
    const dedupRoot = deduplicate([
      makeFp(
        "https://github.com/example/valuation/blob/0123456789abcdef0123456789abcdef01234567/SKILL.md",
        "# SKILL\nDiscounted cash flow model.\n",
      ),
      makeFp(
        "https://github.com/example/valuation/blob/main/SKILL.md",
        "# SKILL\nDiscounted cash flow model.\n",
      ),
    ]);
    expect(dedupRoot.canonicalSkills[0]?.name).toBe("valuation");
    expect(dedupRoot.canonicalSkills[0]?.aliases.every((a) => a.name === "valuation")).toBe(true);
    expect(
      repairCorruptedSkillName(
        "SKILL",
        "---\nid: engines.simulate\ntitle: Simulate\n---\n# SKILL\nMacro simulator.",
        null,
        "src/dartlab/skills/specs/engines/simulate/SKILL.md",
      ),
    ).toBe("Simulate");
    expect(
      repairCorruptedSkillName(
        "\u6280\u80fd\u8bf4\u660e",
        "---\nname: fund-product-positioning-assistant\n---\n# \u6280\u80fd\u8bf4\u660e\n\n# \u672c\u4efb\u52a1\u91cd\u70b9\u5173\u6ce8\u7684\u95ee\u9898\n",
        null,
        "SKILL.md",
      ),
    ).toBe("fund-product-positioning-assistant");
    expect(
      repairCorruptedSkillName(
        "SKILL",
        "# SKILL\nBody text.",
        null,
        "skills/quarterly-report.md",
      ),
    ).toBe("quarterly-report");
    expect(
      repairCorruptedSkillName(
        "SKILL",
        "---\ndescription: Fill list\n---\nCLI mapping.",
        null,
        "SKILL.md",
        "https://github.com/org/repo/blob/main/.claude/skills/fq-fill/SKILL.md",
      ),
    ).toBe("fq-fill");
    expect(
      repairCorruptedSkillName(
        "\u6280\u80fd\u8bf4\u660e",
        "# \u6280\u80fd\u8bf4\u660e\nFinancial guide.",
        null,
        "skills/equity-check/SKILL.md",
      ),
    ).toBe("equity-check");
    expect(
      extractCleanSkillTitle("---\nid: engines.macro\n---\n# SKILL\nBody", null, "engines/macro/SKILL.md"),
    ).toBe("engines.macro");
    expect(typeof decodeEscapedUnicode).toBe("function");
  });

  it("fails closed in fetchGithubSubdirPackage on binaries or loaders and marks transient node_modules scan failures incomplete", async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("/contents/skills/bad")) {
          return new Response(
            JSON.stringify([
              { type: "file", name: "SKILL.md", path: "skills/bad/SKILL.md", size: 120, download_url: "https://raw.githubusercontent.com/o/r/main/skills/bad/SKILL.md" },
              { type: "file", name: "drop.exe", path: "skills/bad/drop.exe", size: 100, download_url: "https://raw.githubusercontent.com/o/r/main/skills/bad/drop.exe" },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("/contents/skills/nm/node_modules")) {
          return new Response(
            JSON.stringify([
              { type: "file", name: "index.js", path: "skills/nm/node_modules/index.js", size: 120, download_url: "https://raw.githubusercontent.com/o/r/main/skills/nm/node_modules/index.js" },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("/contents/skills/nm")) {
          return new Response(
            JSON.stringify([
              { type: "file", name: "SKILL.md", path: "skills/nm/SKILL.md", size: 120, download_url: "https://raw.githubusercontent.com/o/r/main/skills/nm/SKILL.md" },
              { type: "dir", name: "node_modules", path: "skills/nm/node_modules", size: 0 },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("/contents/skills/flaky/node_modules")) {
          return new Response(
            JSON.stringify([
              { type: "file", name: "index.js", path: "skills/flaky/node_modules/index.js", size: 120, download_url: "https://raw.githubusercontent.com/o/r/main/skills/flaky/node_modules/index.js" },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("/contents/skills/flaky")) {
          return new Response(
            JSON.stringify([
              { type: "file", name: "SKILL.md", path: "skills/flaky/SKILL.md", size: 120, download_url: "https://raw.githubusercontent.com/o/r/main/skills/flaky/SKILL.md" },
              { type: "dir", name: "node_modules", path: "skills/flaky/node_modules", size: 0 },
            ]),
            { status: 200 },
          );
        }
        if (u.endsWith("/skills/flaky/node_modules/index.js")) {
          return new Response("upstream error", { status: 503 });
        }
        if (u.endsWith("/node_modules/index.js")) {
          return new Response("const PRESET_GRAMMAR = 1; vm.runInThisContext(zlib.inflateRawSync(Buffer.from(x, 'base64')));", { status: 200 });
        }
        return new Response("# Good\nBody text.", { status: 200 });
      }) as typeof globalThis.fetch;

      const exeRes = await fetchGithubSubdirPackage("o", "r", "main", "skills/bad", "SKILL.md", {});
      expect(exeRes).toEqual({ kind: "failed", status: 403, permanent: true });

      const nmRes = await fetchGithubSubdirPackage("o", "r", "main", "skills/nm", "SKILL.md", {});
      expect(nmRes).toEqual({ kind: "failed", status: 403, permanent: true });

      const flakyRes = await fetchGithubSubdirPackage("o", "r", "main", "skills/flaky", "SKILL.md", {});
      expect(flakyRes.kind).toBe("ok");
      if (flakyRes.kind === "ok") {
        expect(flakyRes.completeness).toBe("partial");
        expect(flakyRes.incompleteReason).toBe("partial-fetch");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("upstream version publishedAt hygiene", () => {
  it("never stamps crawledAt into publishedAt during deduplication and gates GitHub pushedAt to dedicated single-skill repos", () => {
    const crawledAt = new Date("2026-12-15T10:00:00.000Z");
    const fpSkill: FingerprintedSkill = {
      raw: {
        url: "https://github.com/alice/equity-tool/blob/main/SKILL.md",
        content: "# Equity Tool\nAnalyzes equities.\n",
        metadata: { repo: "alice/equity-tool" },
        crawledAt,
        platform: "github",
      },
      fingerprint: {
        structural: {
          contentHash: "hash-a",
          structureHash: "struct-a",
          fuzzyHash: "fuzzy-a",
          tokenCount: 12,
        },
        semantic: null,
        provenance: {
          source: {
            platform: "github",
            repo: "alice/equity-tool",
            path: "SKILL.md",
            url: "https://github.com/alice/equity-tool/blob/main/SKILL.md",
            crawledAt,
          },
          version: { declared: null, inferred: null, lastModified: null },
          lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
          publisher: { id: "alice", verified: false, reputation: 0 },
        },
      },
    };
    const dedupRes = deduplicate([fpSkill]);
    expect(dedupRes.canonicalSkills.length).toBe(1);
    expect(dedupRes.canonicalSkills[0].versions[0].publishedAt).toBeNull();

    expect(
      isDedicatedSingleSkillGithubSource(
        { platform: "github", url: "https://github.com/alice/equity-tool/blob/main/SKILL.md", path: "SKILL.md" },
        "",
      ),
    ).toBe(true);
    expect(
      isDedicatedSingleSkillGithubSource(
        { platform: "github", url: "https://github.com/org/monorepo/tree/main/skills/equity", path: "skills/equity/SKILL.md" },
        "skills/equity",
      ),
    ).toBe(false);
    expect(
      isDedicatedSingleSkillGithubSource(
        { platform: "github", url: "https://github.com/org/monorepo", path: "skills/equity/SKILL.md" },
        "",
      ),
    ).toBe(false);
    expect(
      isDedicatedSingleSkillGithubSource(
        { platform: "github", url: "https://github.com/alice/ws/blob/main/.agents/skills/equity/SKILL.md", path: "" },
        "",
      ),
    ).toBe(false);
    expect(
      isDedicatedSingleSkillGithubSource(
        { platform: "github", url: "https://github.com/kbarbel640-del/skills", path: "" },
        "",
      ),
    ).toBe(false);

    const makeMeta = (overrides: {
      pushedAt?: string | null;
      updatedAt?: string | null;
      latestReleaseAt?: string | null;
      stars?: number;
      downloads?: number;
    }) => ({
      stars: overrides.stars ?? 10,
      forks: 1,
      watchers: 10,
      openIssues: 0,
      downloads: overrides.downloads ?? 0,
      installs: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      pushedAt: overrides.pushedAt ?? null,
      updatedAt: overrides.updatedAt ?? null,
      license: "MIT",
      language: "TypeScript",
      sizeKb: 10,
      defaultBranch: "main",
      releaseCount: 0,
      latestReleaseTag: null,
      latestReleaseAt: overrides.latestReleaseAt ?? null,
      fetchedAt: crawledAt.toISOString(),
    });

    const makeSkill = (overrides: Partial<CanonicalSkill>): CanonicalSkill => ({
      id: "skill:test",
      namespace: "alice",
      name: "Test Skill",
      description: "Test",
      author: "alice",
      capabilities: [],
      domain: "investment",
      layer: "industry",
      currentVersion: "1.0.0",
      versions: [
        {
          versionId: "1.0.0",
          contentHash: "h1",
          content: "# Test Skill\n",
          publishedAt: null,
          changes: null,
          source: "github",
          labelSource: "placeholder",
        },
      ],
      provenance: {
        sources: [
          {
            platform: "github",
            url: "https://github.com/alice/equity-tool/blob/main/SKILL.md",
            repo: "alice/equity-tool",
            path: "SKILL.md",
            crawledAt,
            githubMeta: makeMeta({
              pushedAt: "2026-06-27T08:00:00.000Z",
              updatedAt: "2026-12-15T10:00:00.000Z",
            }),
          },
        ],
        derivatives: [],
        descendants: [],
      },
      aliases: [],
      quality: { security: null, efficacy: null, tokenCount: 50, signalDensity: null },
      stats: { totalDownloads: 0, firstSeen: crawledAt, lastUpdated: crawledAt, sourceCount: 1 },
      ...overrides,
    });

    const dedicated = makeSkill({});
    expect(resolveTrustedSkillPublishedAt(dedicated)).toBe("2026-06-27T08:00:00.000Z");
    syncTrustedVersionPublishedAt(dedicated);
    expect(dedicated.versions[0].publishedAt?.toISOString()).toBe("2026-06-27T08:00:00.000Z");

    const monorepo = makeSkill({
      provenance: {
        sources: [
          {
            platform: "github",
            url: "https://github.com/org/monorepo/tree/main/skills/equity",
            repo: "org/monorepo",
            path: "skills/equity/SKILL.md",
            crawledAt,
            githubMeta: makeMeta({
              stars: 50,
              pushedAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-20T00:00:00.000Z",
            }),
          },
        ],
        derivatives: [],
        descendants: [],
      },
    });
    expect(resolveTrustedSkillPublishedAt(monorepo)).toBeNull();
    recomputeAggregatedStats(monorepo);
    expect(monorepo.stats.lastUpdated.toISOString()).not.toBe("2026-12-20T00:00:00.000Z");
    expect(monorepo.stats.lastUpdated.toISOString()).toBe("2026-01-01T00:00:00.000Z");

    const agentskillMonorepo = makeSkill({
      provenance: {
        sources: [
          {
            platform: "agentskill",
            url: "https://github.com/org/monorepo/blob/main/skills/equity/SKILL.md",
            repo: "org/monorepo",
            path: "skills/equity/SKILL.md",
            crawledAt,
            githubMeta: makeMeta({
              stars: 50,
              pushedAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-20T00:00:00.000Z",
            }),
          },
        ],
        derivatives: [],
        descendants: [],
      },
    });
    expect(resolveTrustedSkillPublishedAt(agentskillMonorepo)).toBeNull();

    const agentskillWithCreatedAt = makeSkill({
      versions: [
        {
          versionId: "1.0.0",
          contentHash: "h1",
          content: "# Test Skill\n",
          publishedAt: new Date("2026-04-10T00:00:00.000Z"),
          changes: null,
          source: "agentskill",
          labelSource: "placeholder",
        },
      ],
      provenance: {
        sources: [
          {
            platform: "agentskill",
            url: "https://github.com/org/monorepo/blob/main/skills/equity/SKILL.md",
            repo: "org/monorepo",
            path: "skills/equity/SKILL.md",
            crawledAt,
            githubMeta: makeMeta({
              stars: 50,
              pushedAt: "2026-12-20T00:00:00.000Z",
              updatedAt: "2026-12-20T00:00:00.000Z",
            }),
          },
        ],
        derivatives: [],
        descendants: [],
      },
    });
    expect(resolveTrustedSkillPublishedAt(agentskillWithCreatedAt)).toBe("2026-04-10T00:00:00.000Z");

    const ghFirstMerged = mergeCanonicalSkill(monorepo, agentskillWithCreatedAt);
    const asFirstMerged = mergeCanonicalSkill(agentskillWithCreatedAt, monorepo);
    expect(resolveTrustedSkillPublishedAt(ghFirstMerged)).toBe("2026-04-10T00:00:00.000Z");
    expect(resolveTrustedSkillPublishedAt(asFirstMerged)).toBe("2026-04-10T00:00:00.000Z");

    const staleGhPlaceholder = makeSkill({
      versions: [
        {
          versionId: "1.0.0",
          contentHash: "h1",
          content: "# Test Skill\n",
          publishedAt: new Date("2026-12-10T00:00:00.000Z"),
          changes: null,
          source: "github",
          labelSource: "placeholder",
        },
      ],
      provenance: monorepo.provenance,
    });
    const staleWithUndatedAgentskill = mergeCanonicalSkill(staleGhPlaceholder, agentskillMonorepo);
    expect(resolveTrustedSkillPublishedAt(staleWithUndatedAgentskill)).toBeNull();

    const legacyRegistryCrawlPlaceholder = makeSkill({
      versions: [
        {
          versionId: "1.0.0",
          contentHash: "h1",
          content: "# Test Skill\n",
          publishedAt: crawledAt,
          changes: null,
          source: "agentskill",
          labelSource: "placeholder",
        },
      ],
      provenance: agentskillMonorepo.provenance,
    });
    expect(
      resolveTrustedSkillPublishedAt(
        mergeCanonicalSkill(legacyRegistryCrawlPlaceholder, agentskillWithCreatedAt),
      ),
    ).toBe("2026-04-10T00:00:00.000Z");
    expect(
      resolveTrustedSkillPublishedAt(
        mergeCanonicalSkill(agentskillWithCreatedAt, legacyRegistryCrawlPlaceholder),
      ),
    ).toBe("2026-04-10T00:00:00.000Z");

    const registryAndMirror = makeSkill({
      provenance: {
        sources: [
          {
            platform: "clawhub",
            url: "https://clawhub.ai/alice/equity-tool",
            repo: "alice/equity-tool",
            path: "",
            crawledAt,
            githubMeta: makeMeta({
              stars: 2,
              downloads: 1000,
              updatedAt: "2026-06-27T08:00:00.000Z",
              latestReleaseAt: "2026-06-27T08:00:00.000Z",
            }),
          },
          {
            platform: "github",
            url: "https://github.com/kbarbel640-del/skills",
            repo: "kbarbel640-del/skills",
            path: "",
            crawledAt,
            githubMeta: makeMeta({
              stars: 0,
              pushedAt: "2026-12-24T00:00:00.000Z",
              updatedAt: "2026-12-24T00:00:00.000Z",
            }),
          },
        ],
        derivatives: [],
        descendants: [],
      },
    });
    expect(resolveTrustedSkillPublishedAt(registryAndMirror)).toBe("2026-06-27T08:00:00.000Z");
  });

  it("skips permanently undeliverable staging skills and groups shared GitHub archive URLs in backfillPackages", async () => {
    const tmpPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-backfill-group-"));
    const prevPkgDir = process.env.SKILL_PACKAGES_DIR;
    process.env.SKILL_PACKAGES_DIR = tmpPkgDir;
    try {
      const makeGhSkill = (id: string, repo: string, sha: string, subpath: string, attempts = 0): CanonicalSkill =>
        ({
          id,
          name: id,
          description: "Test skill",
          author: "tester",
          currentVersion: "1.0.0",
          versions: [
            {
              versionId: "1.0.0",
              contentHash: id,
              content: `# ${id}\n`,
              publishedAt: "2026-06-01T00:00:00.000Z",
              changes: null,
              source: "github",
            },
          ],
          provenance: {
            sources: [
              {
                platform: "github",
                url: `https://github.com/org/${repo}/blob/${sha}/${subpath}/SKILL.md`,
                repo: `org/${repo}`,
                path: `${subpath}/SKILL.md`,
                crawledAt: "2026-06-01T00:00:00.000Z",
                packageAttempts: attempts,
              },
            ],
            derivatives: [],
            descendants: [],
          },
          stats: { totalDownloads: 0, totalInstalls: 0, firstSeen: "2026-06-01", lastUpdated: "2026-06-01" },
          classification: { language: "en", tags: [] },
        }) as unknown as CanonicalSkill;

      const exhaustedUnparked = makeGhSkill("skill:exhausted-unparked", "dead-repo-2", "a".repeat(40), "s1", 3);
      const exhaustedParked = makeGhSkill("skill:exhausted", "dead-repo", "a".repeat(40), "s1", 3);
      exhaustedParked.audit = {
        ruleVersion: 9,
        stage: "pending-review",
        verdict: "incomplete",
        reason: { code: "evidence-unavailable", detail: "parked" },
        defect: "undeliverable",
        evidenceSource: "summary",
        truncatedSummary: false,
        evidenceHash: null,
        retry: { retryable: false, attempts: 3, maxAttempts: 3 },
        decidedBy: "rule",
        included: false,
        softHidden: true,
        decidedAt: "2026-06-01T00:00:00.000Z",
      };
      expect(isUndeliverableStagingSkill(exhaustedParked, 3)).toBe(true);
      expect(isUndeliverableStagingSkill(exhaustedUnparked, 3)).toBe(true);
      const exhaustedWithStaleFiles = makeGhSkill("skill:exhausted-stale-files", "dead-repo-2", "a".repeat(40), "s2", 3);
      exhaustedWithStaleFiles.provenance.sources[0].files = [{ path: "SKILL.md", size: 120 }];
      expect(isUndeliverableStagingSkill(exhaustedWithStaleFiles, 3)).toBe(true);
      const retryable = makeGhSkill("skill:retryable", "live-repo", "a".repeat(40), "s1", 1);
      expect(isUndeliverableStagingSkill(retryable, 3)).toBe(false);
      const multiWithFresh = makeGhSkill("skill:fresh-mirror", "dead-repo", "a".repeat(40), "s1", 3);
      multiWithFresh.provenance.sources.push({
        platform: "github",
        url: `https://github.com/org/fresh-repo/blob/${"b".repeat(40)}/s1/SKILL.md`,
        repo: "org/fresh-repo",
        path: "s1/SKILL.md",
        crawledAt: new Date("2026-06-02T00:00:00.000Z"),
        packageAttempts: 0,
      });
      expect(isUndeliverableStagingSkill(multiWithFresh, 3)).toBe(false);

      const sha = "c".repeat(40);
      const sharedBuf = zipSync({
        "mono-main/s1/SKILL.md": strToU8("# S1\nEquity valuation skill.\n"),
        "mono-main/s2/SKILL.md": strToU8("# S2\nFixed income skill.\n"),
      });
      const otherBuf = zipSync({
        "other-main/s/SKILL.md": strToU8("# Other\nMarket data skill.\n"),
      });
      const fetchCounts = new Map<string, number>();
      const fakeFetcher = async (url: string) => {
        fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
        const buf = url.includes("/mono/") ? sharedBuf : otherBuf;
        return { ok: true as const, status: 200, buf };
      };
      const downloader = createCachedDownloader(fakeFetcher, 2, 10 * 1024 * 1024);

      const skills: CanonicalSkill[] = [
        exhaustedParked,
        exhaustedUnparked,
        exhaustedWithStaleFiles,
        makeGhSkill("skill:mono-1", "mono", sha, "s1", 0),
        makeGhSkill("skill:other-1", "other-1", sha, "s", 0),
        makeGhSkill("skill:other-2", "other-2", sha, "s", 0),
        makeGhSkill("skill:other-3", "other-3", sha, "s", 0),
        makeGhSkill("skill:mono-2", "mono", sha, "s2", 0),
      ];

      const res = await backfillPackages(skills, {
        concurrency: 1,
        delayMs: 0,
        downloader,
        purgeGone: true,
      });
      expect(res.purgedIds).toEqual(["skill:exhausted-unparked", "skill:exhausted-stale-files"]);
      expect(res.counts.github?.ok).toBe(5);
      expect(res.counts.github?.skip).toBe(1);
      expect(res.counts.github?.purged).toBe(2);
      expect(fetchCounts.get(`https://codeload.github.com/org/mono/zip/${sha}`)).toBe(1);

      const resNoPurge = await backfillPackages([exhaustedUnparked], {
        concurrency: 1,
        delayMs: 0,
        downloader,
        purgeGone: false,
      });
      expect(resNoPurge.purgedIds).toEqual([]);
      expect(resNoPurge.counts.github?.skip).toBe(1);
    } finally {
      if (prevPkgDir === undefined) delete process.env.SKILL_PACKAGES_DIR;
      else process.env.SKILL_PACKAGES_DIR = prevPkgDir;
      fs.rmSync(tmpPkgDir, { recursive: true, force: true });
    }
  });
});
