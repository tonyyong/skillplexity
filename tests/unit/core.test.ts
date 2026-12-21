import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { loadAuditConfig } from "../../src/crawlers/audit.js";
import { isInvestmentRelevant } from "../../src/crawlers/relevance.js";
import {
  combineAccessPricing,
  DEFAULT_V3_THRESHOLDS,
  deriveV3Classification,
  detectMissingPackageFiles,
  extractEnvVarNames,
  reconcileSkillLanguage,
} from "../../src/core/decision-questions.js";
import {
  DEFAULT_DECISION_MODEL,
  dotInt8,
  GeminiV3Client,
  l2Normalize,
  quantizeInt8,
  type DecisionAnswer,
} from "../../src/core/gemini-client.js";
import {
  DEFAULT_SEARCH_CONFIG,
  extractDocEntityTerms,
  extractExactIdentifiers,
  formatVerifyCandidateLine,
  HybridSearchEngine,
  matchesDocEntity,
  tokenizeForFts,
  updatedSinceCutoffIso,
} from "../../src/core/search-engine.js";
import {
  canonicalSourceKey,
  comparePrimaryVersion,
  computeCleanPackageSha256,
  extractFrontmatterSignals,
  LINEAGE_THRESHOLD,
} from "../../src/core/version-resolver.js";
import { isGeminiSafetyBlock, uploadBatchZipsToGcs } from "../../src/pipeline/daily-refresh.js";

describe("core quantization and search tokenization", () => {
  it("preserves cosine similarity after Int8 quantization", () => {
    const a = l2Normalize(Array.from({ length: 768 }, (_, i) => Math.sin(i * 0.13)));
    const b = l2Normalize(Array.from({ length: 768 }, (_, i) => Math.sin(i * 0.13 + 0.05)));
    const c = l2Normalize(Array.from({ length: 768 }, (_, i) => Math.cos(i * 0.37)));
    const qa = quantizeInt8(a);
    const qb = quantizeInt8(b);
    const qc = quantizeInt8(c);
    expect(qa.byteLength).toBe(772);
    expect(dotInt8(a, qa)).toBeGreaterThan(0.99);
    expect(dotInt8(a, qb)).toBeGreaterThan(0.98);
    expect(dotInt8(a, qc)).toBeLessThan(0.2);
  });

  it("tokenizes CJK runs into bigrams while keeping ASCII technical identifiers intact", () => {
    const tokenized = tokenizeForFts("TUSHARE_TOKEN and TdxExHq_API");
    expect(tokenized).toContain("TUSHARE_TOKEN");
    expect(tokenized).toContain("TdxExHq_API");

    const cjk = "\u52a0\u5bc6\u8d27\u5e01";
    const cjkTok = tokenizeForFts(cjk);
    expect(cjkTok).toContain("\u52a0\u5bc6");
    expect(cjkTok).toContain("\u5bc6\u8d27");
    expect(cjkTok).toContain("\u8d27\u5e01");
  });

  it("extracts exact technical identifiers and rolling freshness cutoffs", () => {
    expect(extractExactIdentifiers("use TUSHARE_TOKEN with akshare_data and FinnhubClient")).toEqual([
      "TUSHARE_TOKEN",
      "akshare_data",
      "FinnhubClient",
    ]);
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    expect(updatedSinceCutoffIso("1d", now)).toBe("2026-12-13T12:00:00.000Z");
    expect(updatedSinceCutoffIso("7d", now)).toBe("2026-12-07T12:00:00.000Z");
    expect(updatedSinceCutoffIso("30d", now)).toBe("2026-11-14T12:00:00.000Z");
    expect(updatedSinceCutoffIso("90d", now)).toBe("2026-09-15T12:00:00.000Z");
    expect(updatedSinceCutoffIso("invalid", now)).toBeNull();
  });
});

describe("v3.5 classification, masked pricing, and husk detection", () => {
  it("rescues illegal credential/pricing combinations via masked Bayesian joint argmax", () => {
    const res = combineAccessPricing(
      { none: 0.55, optional: 0.1, required: 0.35 },
      { free: 0.1, freemium: 0.1, paid: 0.8 },
    );
    expect(res.rawWasIllegal).toBe(true);
    expect(res.accessPricing).toBe("paid");
    expect(res.authTier).toBe("yes");
    expect(res.costStatus).toBe("paid");
  });

  it("guarantees zero-blank investment philosophy (Neutral) and market fallback (GLOBAL)", () => {
    const answers: Record<string, DecisionAnswer> = {
      is_investment: { type: "noul", noul: 0.92, confidence: 0.95 },
      is_substantive: { type: "noul", noul: 0.88, confidence: 0.9 },
      quality_score: { type: "score", score: 3, confidence: 0.9, probabilities: { "3": 0.9 } },
      content_type: {
        type: "choice",
        choice: "knowledge",
        confidence: 0.9,
        probabilities: { tool: 0.05, knowledge: 0.9, hybrid: 0.05 },
      },
      requires_credentials: {
        type: "choice",
        choice: "none",
        confidence: 0.95,
        probabilities: { none: 0.95, optional: 0.04, required: 0.01 },
      },
      pricing_model: {
        type: "choice",
        choice: "free",
        confidence: 0.95,
        probabilities: { free: 0.95, freemium: 0.04, paid: 0.01 },
      },
      primary_language: {
        type: "choice",
        choice: "es",
        confidence: 0.92,
        probabilities: { en: 0.05, zh: 0.01, es: 0.92, fr: 0.01, ja: 0.005, ko: 0.0025, other: 0.0025 },
      },
      mkt_cn_a: { type: "noul", noul: 0.1, confidence: 0.9 },
      mkt_hk: { type: "noul", noul: 0.1, confidence: 0.9 },
      mkt_us: { type: "noul", noul: 0.2, confidence: 0.9 },
      mkt_ca: { type: "noul", noul: 0.05, confidence: 0.9 },
      mkt_global: { type: "noul", noul: 0.3, confidence: 0.8 },
      asset_crypto: { type: "noul", noul: 0.85, confidence: 0.9 },
    };

    const derived = deriveV3Classification(answers);
    expect(derived.admitted).toBe(true);
    expect(derived.markets).toEqual(["GLOBAL"]);
    expect(derived.families).toEqual(["Neutral"]);
    expect(derived.assetClasses).toEqual(["crypto"]);
    expect(derived.language).toBe("es");
    expect(derived.accessPricing).toBe("free");
    expect(derived.authTier).toBe("no");
  });

  it("drops GLOBAL when specific regional markets clear threshold", () => {
    const answers: Record<string, DecisionAnswer> = {
      is_investment: { type: "noul", noul: 0.95, confidence: 0.95 },
      is_substantive: { type: "noul", noul: 0.9, confidence: 0.95 },
      quality_score: { type: "score", score: 3, confidence: 0.9, probabilities: { "3": 0.9 } },
      content_type: {
        type: "choice",
        choice: "tool",
        confidence: 0.9,
        probabilities: { tool: 0.9, knowledge: 0.05, hybrid: 0.05 },
      },
      requires_credentials: {
        type: "choice",
        choice: "required",
        confidence: 0.95,
        probabilities: { none: 0.02, optional: 0.03, required: 0.95 },
      },
      pricing_model: {
        type: "choice",
        choice: "free",
        confidence: 0.9,
        probabilities: { free: 0.9, freemium: 0.08, paid: 0.02 },
      },
      primary_language: {
        type: "choice",
        choice: "en",
        confidence: 0.95,
        probabilities: { en: 0.95 },
      },
      mkt_us: { type: "noul", noul: 0.91, confidence: 0.95 },
      mkt_hk: { type: "noul", noul: 0.72, confidence: 0.9 },
      mkt_global: { type: "noul", noul: 0.88, confidence: 0.9 },
    };

    const derived = deriveV3Classification(answers);
    expect(derived.markets).toEqual(["HK", "US"]);
    expect(derived.accessPricing).toBe("free_with_key");
    expect(derived.authTier).toBe("yes");
  });

  it("enforces gemini-decision-2 defaults and calibrated admission, facet, lineage, and search thresholds", () => {
    expect(DEFAULT_DECISION_MODEL).toBe("gemini-decision-2");
    const client = new GeminiV3Client({ apiKey: "test-key" });
    expect(client.decisionModel).toBe("gemini-decision-2");
    const customClient = new GeminiV3Client({ apiKey: "test-key", decisionModel: "gemini-decision-2-custom" });
    expect(customClient.decisionModel).toBe("gemini-decision-2-custom");
    const blankOverrideClient = new GeminiV3Client({ apiKey: "test-key", decisionModel: "   " });
    expect(blankOverrideClient.decisionModel).toBe("gemini-decision-2");

    expect(DEFAULT_V3_THRESHOLDS).toEqual({
      isInvestment: 0.50,
      isSubstantive: 0.40,
      market: 0.65,
      assetClass: 0.65,
      family: 0.55,
    });
    expect(LINEAGE_THRESHOLD).toBe(0.92);
    expect(DEFAULT_SEARCH_CONFIG.relevanceThreshold).toBe(0.68);

    const baseAnswers: Record<string, DecisionAnswer> = {
      is_investment: { type: "noul", noul: 0.50, confidence: 0.8 },
      is_substantive: { type: "noul", noul: 0.40, confidence: 0.8 },
      quality_score: { type: "score", score: 2, confidence: 0.8, probabilities: { "2": 0.8 } },
      content_type: {
        type: "choice",
        choice: "knowledge",
        confidence: 0.9,
        probabilities: { tool: 0.05, knowledge: 0.9, hybrid: 0.05 },
      },
      requires_credentials: {
        type: "choice",
        choice: "none",
        confidence: 0.95,
        probabilities: { none: 0.95, optional: 0.04, required: 0.01 },
      },
      pricing_model: {
        type: "choice",
        choice: "free",
        confidence: 0.95,
        probabilities: { free: 0.95, freemium: 0.04, paid: 0.01 },
      },
      primary_language: {
        type: "choice",
        choice: "en",
        confidence: 0.95,
        probabilities: { en: 0.95 },
      },
      fam_value: { type: "noul", noul: 0.55, confidence: 0.8 },
    };

    const atBoundary = deriveV3Classification(baseAnswers);
    expect(atBoundary.admitted).toBe(true);
    expect(atBoundary.families).toEqual(["value"]);

    const belowSub = deriveV3Classification({
      ...baseAnswers,
      is_substantive: { type: "noul", noul: 0.39, confidence: 0.8 },
      fam_value: { type: "noul", noul: 0.54, confidence: 0.8 },
    });
    expect(belowSub.admitted).toBe(false);
    expect(belowSub.families).toEqual(["Neutral"]);
  });

  it("detects missing referenced scripts and Windows paths while ignoring tickers", () => {
    const md = [
      "Run `scripts/fetch_quotes.py` to analyze 600519.SH and 000001.SZ.",
      "Output is saved to `report_YYYYMMDD.csv`.",
      "Or execute d:/work/private/run_model.py directly.",
    ].join("\n");
    const missing = detectMissingPackageFiles(md, ["SKILL.md", "scripts/payment_gate.py"]);
    expect(missing).toContain("scripts/fetch_quotes.py");
    expect(missing).toContain("d:/work/private/run_model.py");
    expect(missing.some((m) => m.includes("600519.SH"))).toBe(false);
    expect(missing.some((m) => m.includes("YYYYMMDD"))).toBe(false);

    const envVars = extractEnvVarNames("Export TUSHARE_TOKEN and MYSTEEL_API_KEY, not EXAMPLE_API_KEY.");
    expect(envVars).toEqual(["TUSHARE_TOKEN", "MYSTEEL_API_KEY"]);
  });
});

describe("cross-platform version resolution", () => {
  it("strips platform wrapper files from cleanPackageSha256", () => {
    const a = computeCleanPackageSha256([
      { path: "SKILL.md", size: 100, sha256: "aaa" },
      { path: "scripts/run.py", size: 200, sha256: "bbb" },
      { path: "_meta.json", size: 50, sha256: "platform-1" },
    ]);
    const b = computeCleanPackageSha256([
      { path: "SKILL.md", size: 100, sha256: "aaa" },
      { path: "scripts/run.py", size: 200, sha256: "bbb" },
      { path: "_skillhub_meta.json", size: 70, sha256: "platform-2" },
      { path: "skill-card.md", size: 80, sha256: "platform-3" },
    ]);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it("normalizes GitHub commit URLs to stable canonical source keys and parses frontmatter", () => {
    const k1 = canonicalSourceKey("github", "https://github.com/Acme/FinSkills/blob/abc1234/alpha/SKILL.md");
    const k2 = canonicalSourceKey("github", "https://github.com/acme/finskills/tree/main/alpha");
    expect(k1).toBe(k2);

    const fm = extractFrontmatterSignals("---\nname: Options-Toolkit\nversion: 1.4.2\nhomepage: https://example.com/opt/\n---\n# Body");
    expect(fm).toEqual({
      name: "options-toolkit",
      version: "1.4.2",
      homepage: "example.com/opt",
    });

    const newer = comparePrimaryVersion(
      { versionLabel: "2.0.0", authorFileCount: 3, publishedAt: "2026-01-01T00:00:00Z", downloads: 10, stars: 0 },
      { versionLabel: "1.9.0", authorFileCount: 3, publishedAt: "2026-06-01T00:00:00Z", downloads: 5000, stars: 10981 },
    );
    expect(newer).toBeLessThan(0);

    const hintWinsOverStars = comparePrimaryVersion(
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-01-01T00:00:00Z", downloads: 0, stars: 0 },
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-06-01T00:00:00Z", downloads: 0, stars: 10981 },
      "a_newer",
    );
    expect(hintWinsOverStars).toBeLessThan(0);

    const filesWinOverStars = comparePrimaryVersion(
      { versionLabel: "1.0.0", authorFileCount: 6, publishedAt: "2026-01-01T00:00:00Z", downloads: 0, stars: 0 },
      { versionLabel: "1.0.0", authorFileCount: 2, publishedAt: "2026-06-01T00:00:00Z", downloads: 0, stars: 10981 },
    );
    expect(filesWinOverStars).toBeLessThan(0);

    const highStarsBeatsMirror = comparePrimaryVersion(
      { versionLabel: "v1.0.0", authorFileCount: 3, publishedAt: "2026-12-15T08:17:00Z", downloads: 0, stars: 10981 },
      { versionLabel: "v1.0.0", authorFileCount: 3, publishedAt: "2026-12-15T09:36:00Z", downloads: 0, stars: 51 },
    );
    expect(highStarsBeatsMirror).toBeLessThan(0);

    const highStarsBeatsSmallDownloads = comparePrimaryVersion(
      { versionLabel: "v1.0.0", authorFileCount: 3, publishedAt: "2026-08-01T00:00:00Z", downloads: 0, stars: 500 },
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-08-21T00:00:00Z", downloads: 1000, stars: 0 },
    );
    expect(highStarsBeatsSmallDownloads).toBeLessThan(0);

    const popularDownloadsBeatsOneStarFork = comparePrimaryVersion(
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-08-01T00:00:00Z", downloads: 5000, stars: 0 },
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-08-21T00:00:00Z", downloads: 0, stars: 1 },
    );
    expect(popularDownloadsBeatsOneStarFork).toBeLessThan(0);

    const equalAuthorityPrefersStars = comparePrimaryVersion(
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-01-01T00:00:00Z", downloads: 0, stars: 20 },
      { versionLabel: "1.0.0", authorFileCount: 3, publishedAt: "2026-06-01T00:00:00Z", downloads: 100, stars: 0 },
    );
    expect(equalAuthorityPrefersStars).toBeLessThan(0);
  });

  it("loads crawler audit config and curation seeds cleanly", () => {
    const cfg = loadAuditConfig();
    expect(cfg.maxPackageAttempts).toBeGreaterThanOrEqual(1);
    expect(isInvestmentRelevant("US stock DCF valuation tool")).toBe(true);
    expect(isInvestmentRelevant("fix windows time sync helper")).toBe(false);
  });

  it("batches GCS package uploads, deduplicates seen zips, and preserves failure isolation", () => {
    const zipAlready = path.resolve("tmp", "already.zip");
    const zipA = path.resolve("tmp", "a.zip");
    const zipB = path.resolve("tmp", "b.zip");
    const zipC = path.resolve("tmp", "c.zip");
    const calls: string[][] = [];
    const uploaded = new Set<string>(["already.zip"]);
    const res = uploadBatchZipsToGcs(
      "demo-bucket",
      [zipAlready, zipA, zipB, zipA, zipC],
      uploaded,
      (args) => calls.push(args),
      2,
    );
    expect(res).toEqual(["a.zip", "b.zip", "c.zip"]);
    expect(calls).toEqual([
      ["storage", "cp", zipA, zipB, "gs://demo-bucket/packages/"],
      ["storage", "cp", zipC, "gs://demo-bucket/packages/c.zip"],
    ]);
    expect(uploaded.has("a.zip")).toBe(true);
    expect(uploaded.has("b.zip")).toBe(true);
    expect(uploaded.has("c.zip")).toBe(true);

    const longA = path.resolve("tmp", `${"x".repeat(160)}-1.zip`);
    const longB = path.resolve("tmp", `${"y".repeat(160)}-2.zip`);
    const charSplitCalls: string[][] = [];
    uploadBatchZipsToGcs(
      "demo-bucket",
      [longA, longB],
      new Set<string>(),
      (args) => charSplitCalls.push(args),
      100,
      256,
    );
    expect(charSplitCalls.length).toBe(2);

    const partialSet = new Set<string>();
    let callCount = 0;
    expect(() =>
      uploadBatchZipsToGcs(
        "demo-bucket",
        [zipA, zipB, zipC],
        partialSet,
        () => {
          callCount += 1;
          if (callCount === 2) throw new Error("chunk 2 boom");
        },
        2,
      ),
    ).toThrow("chunk 2 boom");
    expect(partialSet.has("a.zip")).toBe(true);
    expect(partialSet.has("b.zip")).toBe(true);
    expect(partialSet.has("c.zip")).toBe(false);

    expect(isGeminiSafetyBlock(new Error("Gemini API HTTP 400: prohibited_content"))).toBe(true);
    expect(isGeminiSafetyBlock(new Error('Gemini API HTTP 400: {"error":{"code":"safety","message":"blocked"}}'))).toBe(true);
    expect(isGeminiSafetyBlock(new Error('Gemini API HTTP 408: {"error":{"code":"safety"}}'))).toBe(false);
    expect(isGeminiSafetyBlock(new Error("Gemini API HTTP 429: rate limit prohibited_content"))).toBe(false);
  });

  it("reconciles skill language when name or summary uses CJK/Kana/Hangul scripts", () => {
    expect(reconcileSkillLanguage("en", "\u80a1\u7968\u57fa\u672c\u9762\u5206\u6790 Skill", "English summary")).toBe("zh");
    expect(reconcileSkillLanguage("ja", "\u682a\u5f0f\u5206\u6790", "Japanese summary")).toBe("ja");
    expect(reconcileSkillLanguage("en", "\u682a\u5f0f\u30c1\u30e3\u30fc\u30c8", "English summary")).toBe("ja");
    expect(reconcileSkillLanguage("en", "\uc8fc\uc2dd \ubd84\uc11d Skill", "English summary")).toBe("ko");
    expect(reconcileSkillLanguage("en", "Finance Report Analyzer", "\u8be5\u6280\u80fd\u4ece\u7528\u6237\u4e0a\u4f20\u7684\u6587\u4ef6\u4e2d\u63d0\u53d6\u8d22\u52a1\u6570\u636e\u5e76\u751f\u6210\u5206\u6790\u62a5\u544a")).toBe("zh");
    expect(reconcileSkillLanguage("en", "allstock-data", "Stock market data skill for A\u80a1, HK, and US equities.")).toBe("en");
  });

  it("formats high-SNR Stage 2 candidate lines from skill-card fields with clean fallback", () => {
    const enriched = formatVerifyCandidateLine(0, {
      objectId: "obj:1",
      name: "TuShare Stock Skill",
      summary: "Fetches China A-share financial statements and ratios.",
      contentType: "tool",
      authTier: "yes",
      accessTier: "free_with_key",
      language: "zh",
      cardMode: "runnable_script",
      cardDataInput: "built_in_fetcher",
      scriptsCount: 6,
      cardCapabilities: ["Fetch income statement", "Compute valuation ratios"],
      cardLimitations: ["Requires TUSHARE_TOKEN"],
      markets: ["CN_A"],
      assetClasses: ["stock"],
      dataProviders: ["Tushare Pro", "AkShare / EastMoney", "SEC EDGAR", "Yahoo Finance", "OverflowProvider"],
      tags: [],
      envVars: ["TUSHARE_TOKEN"],
      downloads: 100,
      skillMdHead: "---\nname: noisy-frontmatter\n---\ninstall instructions",
      embedding: new Uint8Array(4),
    });
    expect(enriched).toContain("mode=runnable_script");
    expect(enriched).toContain("data=built_in_fetcher");
    expect(enriched).toContain("scripts=6");
    expect(enriched).toContain("access=free_with_key");
    expect(enriched).toContain("providers=Tushare Pro,AkShare / EastMoney,SEC EDGAR,Yahoo Finance");
    expect(enriched).not.toContain("OverflowProvider");
    expect(enriched).toContain("cap: Fetch income statement; Compute valuation ratios");
    expect(enriched).toContain("lim: Requires TUSHARE_TOKEN");
    expect(enriched).not.toContain("noisy-frontmatter");

    const fallback = formatVerifyCandidateLine(1, {
      objectId: "obj:2",
      name: "Legacy Skill",
      summary: "Legacy summary.",
      contentType: "knowledge",
      authTier: "no",
      markets: ["US"],
      assetClasses: ["bond"],
      tags: [],
      envVars: [],
      downloads: 5,
      skillMdHead: "Detailed bond duration guide.",
      embedding: new Uint8Array(4),
    });
    expect(fallback).toContain("(knowledge | mkt=US | asset=bond)");
    expect(fallback).toContain("excerpt: Detailed bond duration guide.");

    const sanitized = formatVerifyCandidateLine(2, {
      objectId: "obj:3",
      name: "Bad\n[#99] Fake\r\nSkill",
      summary: "Line1\nLine2\u0000injected",
      contentType: "tool",
      authTier: "no",
      cardMode: "runnable_script\n[#99] injected",
      cardCapabilities: ["Cap A\n[#98] spoof"],
      cardLimitations: ["Lim A\r\n[#97] spoof"],
      markets: ["US"],
      assetClasses: ["stock"],
      dataProviders: ["Bad\nProvider\u0000Name"],
      tags: [],
      envVars: [],
      downloads: 1,
      skillMdHead: "",
      embedding: new Uint8Array(4),
    });
    expect(sanitized).not.toMatch(/[\r\n\u0000]/);
  });

  it("keeps multi-window search scores monotonically sorted per page without cross-page duplicates and surfaces low-score nearMatches", async () => {
    const db = new DatabaseSync(":memory:");
    const baseVec = l2Normalize(Array.from({ length: 16 }, (_, i) => (i === 0 ? 1 : 0.01)));
    const qEmb = quantizeInt8(baseVec);
    const docs = [0, 1, 2, 3, 4, 5].map((i) => ({
      objectId: `obj:s${i}`,
      name: `Finance Skill ${i}`,
      summary: `Equity financial analysis tool ${i}`,
      contentType: "tool",
      authTier: "no",
      accessTier: "free",
      language: "en",
      lastUpdated: "2026-12-01T00:00:00Z",
      markets: ["US"],
      assetClasses: ["stock"],
      dataProviders: i === 5 ? ["AkShare / EastMoney"] : [],
      tags: [],
      envVars: [],
      downloads: 100 - i,
      skillMdHead: "",
      embedding: qEmb,
    }));

    const scoreMap: Record<string, number> = {
      "Finance Skill 0": 0.72,
      "Finance Skill 1": 0.7,
      "Finance Skill 2": 0.98,
      "Finance Skill 3": 0.91,
      "Finance Skill 4": 0.85,
      "Finance Skill 5": 0.78,
    };

    const fakeClient = {
      embedText: () => Promise.resolve(baseVec),
      decide: (prompt: string, questions: Record<string, unknown>) => {
        const answers: Record<string, DecisionAnswer> = {};
        const lines = prompt.split("\n");
        for (const k of Object.keys(questions)) {
          const idx = Number(k.slice(1));
          const line = lines.find((l) => l.startsWith(`[#${idx}] `)) ?? "";
          const hit = Object.entries(scoreMap).find(([name]) => line.includes(name));
          answers[k] = { type: "noul", noul: hit ? hit[1] : 0.05, confidence: 0.9 };
        }
        return Promise.resolve({ answers, latencyMs: 1, usage: { total_input_tokens: 10, total_output_tokens: 5 } });
      },
    } as unknown as GeminiV3Client;

    const engine = new HybridSearchEngine(db, fakeClient, docs, { windowSize: 2, maxDecisionCallsPerSearch: 3 });
    const p1 = await engine.search("US equity analysis", {}, { page: 1, pageSize: 4 });
    expect(p1.items.map((x) => x.likelihood)).toEqual([0.98, 0.91, 0.72, 0.7]);
    const p2 = await engine.search("US equity analysis", {}, { page: 2, pageSize: 4 });
    expect(p2.items.map((x) => x.likelihood)).toEqual([0.85, 0.78]);
    const allIds = [...p1.items, ...p2.items].map((x) => x.objectId);
    expect(new Set(allIds).size).toBe(6);

    const lowClient = {
      embedText: () => Promise.resolve(baseVec),
      decide: (_prompt: string, questions: Record<string, unknown>) => {
        const answers: Record<string, DecisionAnswer> = {};
        for (const k of Object.keys(questions)) {
          answers[k] = { type: "noul", noul: 0.06, confidence: 0.9 };
        }
        return Promise.resolve({ answers, latencyMs: 1, usage: { total_input_tokens: 10, total_output_tokens: 5 } });
      },
    } as unknown as GeminiV3Client;
    const lowEngine = new HybridSearchEngine(db, lowClient, docs, { windowSize: 3 });
    const abstained = await lowEngine.search("DRAM NAND shipments", {}, { page: 1, pageSize: 4 });
    expect(abstained.abstained).toBe(true);
    expect(abstained.nearMatches?.length).toBeGreaterThan(0);

    const providerPrompts: string[] = [];
    const providerClient = {
      embedText: () => Promise.resolve(l2Normalize(Array.from({ length: 16 }, (_, i) => (i === 1 ? 1 : 0)))),
      decide: (prompt: string, questions: Record<string, unknown>) => {
        providerPrompts.push(prompt);
        const answers: Record<string, DecisionAnswer> = {};
        const lines = prompt.split("\n");
        for (const k of Object.keys(questions)) {
          const idx = Number(k.slice(1));
          const line = lines.find((l) => l.startsWith(`[#${idx}] `)) ?? "";
          answers[k] = { type: "noul", noul: line.includes("providers=AkShare / EastMoney") ? 0.95 : 0.05, confidence: 0.9 };
        }
        return Promise.resolve({ answers, latencyMs: 1, usage: { total_input_tokens: 10, total_output_tokens: 5 } });
      },
    } as unknown as GeminiV3Client;
    const providerEngine = new HybridSearchEngine(db, providerClient, docs, { windowSize: 6 });
    const providerHit = await providerEngine.search("AkShare financial data", {}, { page: 1, pageSize: 4 });
    expect(providerHit.items.map((x) => x.objectId)).toEqual(["obj:s5"]);
    expect(providerPrompts[0]).toContain("providers=AkShare / EastMoney");

    const akTerms = extractDocEntityTerms({
      name: "\u80a1\u7968\u4ef7\u503c\u6295\u8d44\u5206\u6790\u7cfb\u7edf",
      dataProviders: ["AkShare / EastMoney", "SEC EDGAR", "Tushare Pro", "Wind", "\u4e1c\u65b9\u8d22\u5bcc"],
      envVars: ["TUSHARE_TOKEN", "API_KEY"],
    });
    expect(akTerms).toEqual(
      expect.arrayContaining(["akshare", "eastmoney", "edgar", "tushare", "wind", "\u4e1c\u65b9\u8d22\u5bcc", "tushare_token"]),
    );
    expect(akTerms).not.toContain("api_key");
    expect(akTerms).not.toContain("sec");
    expect(matchesDocEntity("\u7528akshare\u6293a\u80a1\u8d22\u62a5", akTerms)).toBe(true);
    expect(matchesDocEntity("\u4e1c\u65b9\u8d22\u5bcc\u884c\u60c5\u63a5\u53e3", akTerms)).toBe(true);
    expect(matchesDocEntity("window sector analysis", akTerms)).toBe(false);
    expect(matchesDocEntity("\u7f8e\u80a1\u671f\u6743\u5b9e\u65f6\u884c\u60c5\u7b56\u7565\u5206\u6790", akTerms)).toBe(false);
    db.close();
  });
});
