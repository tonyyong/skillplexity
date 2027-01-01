import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DEFAULT_DECISION_MODEL } from "../../src/core/gemini-client.js";
import { initV4Schema } from "../../src/core/schema-v4.js";
import { DEFAULT_SEARCH_CONFIG } from "../../src/core/search-engine.js";
import { LINEAGE_THRESHOLD } from "../../src/core/version-resolver.js";
import {
  AGENT_SKILLS_DIR,
  AGGREGATOR_OR_BACKUP_MIRROR_RE,
  BENCHMARK_MIRROR_RE,
  INSTALLED_COPY_DIR_RE,
  STRUCTURAL_MIRROR_PATH_RE,
  WARNING_LABELS,
} from "../../src/core/skill-card.js";
import { SUPPORTED_AGENTS } from "../../src/server/install.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("repo-wide call-site invariants and docs parity", () => {
  it("enforces ClawHub ownerHandle propagation across every src call site and prevents is_primary overwrite regressions", () => {
    const srcFiles = walkTsFiles(path.join(PROJECT_ROOT, "src"));
    const bareClawSites: string[] = [];
    const callRe = /clawhub\.ai\/api\/(?:skill|download)\?[^`"'\n]+/g;
    for (const file of srcFiles) {
      const rel = path.relative(PROJECT_ROOT, file);
      const txt = fs.readFileSync(file, "utf8");
      const lines = txt.split("\n");
      lines.forEach((line, idx) => {
        if (!callRe.test(line)) return;
        callRe.lastIndex = 0;
        const windowTxt = lines.slice(Math.max(0, idx - 6), idx + 3).join("\n");
        if (!windowTxt.includes("ownerHandle")) {
          bareClawSites.push(`${rel}:${idx + 1}`);
        }
      });
    }
    expect(bareClawSites).toEqual([]);

    const dailyRefresh = fs.readFileSync(path.join(PROJECT_ROOT, "src/pipeline/daily-refresh.ts"), "utf8");
    expect(dailyRefresh).not.toMatch(/is_primary\s*=\s*excluded\.is_primary/);
    expect(dailyRefresh).toContain("detectSkillLanguage(");
    expect(dailyRefresh).toContain("callSinglePassAnthropicCompatible(");
    expect(dailyRefresh).toContain("buildV4EmbeddingDocument(");
    expect(dailyRefresh).toContain("canonicalizeGitHubUrlPath(");
    expect(dailyRefresh).toContain("repairV3Sources(");
    expect(dailyRefresh).toContain("auditV3Db(");
    expect(dailyRefresh).toContain("resolveTrustedSkillPublishedAt(");
    expect(dailyRefresh).toContain("resolveUpstreamUpdatedAt(");
    expect(dailyRefresh).toContain("package archive missing or unreadable; will retry next run");

    const dedupSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/identity/resolver/dedup.ts"), "utf8");
    expect(dedupSrc).not.toMatch(/publishedAt:\s*(?:v|skill)\.raw\.crawledAt/);
    const auditSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/pipeline/audit-db.ts"), "utf8");
    expect(auditSrc).toContain("untrusted_version_published_at");
    const pipelineDoc = fs.readFileSync(path.join(PROJECT_ROOT, "docs/pipeline.md"), "utf8");
    expect(pipelineDoc).toContain("untrusted_version_published_at");
    expect(dailyRefresh).not.toContain("accessProfileFor(");
    expect(dailyRefresh).not.toContain("scan-access");

    for (const rel of [
      "src/crawlers/jobs/refresh-metadata.ts",
      "src/crawlers/jobs/backfill-packages.ts",
    ]) {
      const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
      expect(content, `${rel} must skip excluded_fingerprints via loadExcludedCatalogLookup`).toContain(
        "loadExcludedCatalogLookup(",
      );
    }

    const forbiddenLegacyPatterns = [
      "deriveLegacyContentType",
      "deriveLegacyAuthTier",
      "legacy_id_map",
      "scan-access",
      "skill-access.json",
      "decision-questions",
      "migrate-v4",
      "process-v4",
      "authTier",
      "accessPricing",
    ];
    for (const file of srcFiles) {
      const rel = path.relative(PROJECT_ROOT, file);
      const txt = fs.readFileSync(file, "utf8");
      for (const pat of forbiddenLegacyPatterns) {
        expect(txt, `${rel} must not re-introduce legacy pattern "${pat}"`).not.toContain(pat);
      }
    }
    const webAppTxt = fs.readFileSync(path.join(PROJECT_ROOT, "web/app.js"), "utf8");
    const cliJsTxt = fs.readFileSync(path.join(PROJECT_ROOT, "packages/cli/lib/cli.js"), "utf8");
    for (const [label, txt] of [
      ["web/app.js", webAppTxt],
      ["packages/cli/lib/cli.js", cliJsTxt],
    ] as const) {
      for (const pat of ["contentType", "authTier", "accessPricing"]) {
        expect(txt, `${label} must not re-introduce legacy alias "${pat}"`).not.toContain(pat);
      }
    }
  });

  it("keeps operational npm scripts, public env vars, and docs synchronized", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const agentsMd = fs.readFileSync(path.join(PROJECT_ROOT, "AGENTS.md"), "utf8");
    const deploymentMd = fs.readFileSync(path.join(PROJECT_ROOT, "docs/deployment.md"), "utf8");
    const apiMd = fs.readFileSync(path.join(PROJECT_ROOT, "docs/api.md"), "utf8");
    const readmeEn = fs.readFileSync(path.join(PROJECT_ROOT, "README.md"), "utf8");
    const readmeZh = fs.readFileSync(path.join(PROJECT_ROOT, "README.zh-CN.md"), "utf8");
    const archMd = fs.readFileSync(path.join(PROJECT_ROOT, "docs/architecture.md"), "utf8");

    const requiredDocumentedScripts = [
      "dev",
      "typecheck",
      "lint",
      "test",
      "audit",
      "refresh",
      "audit-db",
      "canary-links",
      "test:corpus",
      "test:e2e",
      "export-public-db",
      "sync-interfaces",
      "takedown",
    ];
    for (const scriptName of requiredDocumentedScripts) {
      expect(pkg.scripts[scriptName], `missing script ${scriptName} in package.json`).toBeTruthy();
      expect(agentsMd, `script "${scriptName}" missing from AGENTS.md`).toContain(scriptName);
    }

    const envExample = fs.readFileSync(path.join(PROJECT_ROOT, ".env.example"), "utf8");
    const documentedEnvVars = [
      "GEMINI_API_KEY",
      "GITHUB_TOKEN",
      "SKILLS_DB_PATH",
      "CRAWL_STAGING_DB_PATH",
      "SKILL_PACKAGES_DIR",
      "SKILL_PACKAGES_BUCKET",
      "GCS_ACCESS_TOKEN",
      "ENABLE_FILE_INSPECTION",
      "MCP_ALLOWED_ORIGINS",
      "SKILLPLEXITY_API_BASE",
      "TELEMETRY_ENABLED",
      "TELEMETRY_LOG_PATH",
      "OFFLINE_LLM_PROVIDER",
      "OFFLINE_LLM_API_KEY",
      "OFFLINE_LLM_BASE_URL",
      "OFFLINE_LLM_MODEL",
      "SKILLPLEXITY_ENV_FILE",
      "CHROME_PATH",
      "SKILLS_DB_RELEASE_URL",
      "PORT",
    ];
    for (const envName of documentedEnvVars) {
      expect(deploymentMd, `env var ${envName} missing from docs/deployment.md`).toContain(envName);
      expect(envExample, `env var ${envName} missing from .env.example`).toContain(`${envName}=`);
    }

    const publicRoutes = [
      "/health",
      "/stats",
      "/api/objects/search",
      "/api/objects/:objectId",
      "/api/objects/:objectId/install",
      "/api/interfaces",
      "/api/interfaces/:id",
      "/api/events",
      "/objects/:objectId/wiki",
      "/mcp",
      "/browse",
      "/browse/facets",
      "/skills/:id",
      "/skills/:id/access",
      "/skills/:id/file",
      "/update-reports",
    ];
    for (const route of publicRoutes) {
      expect(apiMd, `route ${route} missing from docs/api.md`).toContain(route);
    }

    expect(archMd).not.toContain("Links-Only Public View");
    expect(readmeEn).not.toContain("Pick your agent (`codex`");
    expect(readmeZh).not.toContain("Pick your agent");
    expect(readmeEn).toContain("packages/cli/");
    expect(apiMd).toContain("inspect_skills");
    expect(apiMd).toContain("search_interfaces");
    expect(apiMd).toContain("skill-card@1");
    expect(readmeEn).toContain("inspect_skills");
    expect(readmeEn).toContain("search_interfaces");
    expect(readmeZh).toContain("inspect_skills");
    expect(readmeZh).toContain("search_interfaces");

    const pipelineMd = fs.readFileSync(path.join(PROJECT_ROOT, "docs/pipeline.md"), "utf8");
    const dailyRefresh = fs.readFileSync(path.join(PROJECT_ROOT, "src/pipeline/daily-refresh.ts"), "utf8");
    const srcFiles = walkTsFiles(path.join(PROJECT_ROOT, "src"));
    for (const file of srcFiles) {
      const rel = path.relative(PROJECT_ROOT, file);
      const txt = fs.readFileSync(file, "utf8");
      expect(txt, `${rel} must not reference legacy gemini-decision-1`).not.toContain("gemini-decision-1");
    }
    expect(dailyRefresh).toContain("SINGLE_PASS_SEMANTICS_VERSION");

    for (const [docName, docText] of [
      ["docs/architecture.md", archMd],
      ["docs/pipeline.md", pipelineMd],
      ["docs/deployment.md", deploymentMd],
      ["AGENTS.md", agentsMd],
    ] as const) {
      expect(docText, `${docName} must reference ${DEFAULT_DECISION_MODEL}`).toContain(DEFAULT_DECISION_MODEL);
      expect(docText, `${docName} must not reference legacy gemini-decision-1`).not.toContain("gemini-decision-1");
    }

    const fmt2 = (n: number): string => n.toFixed(2);
    expect(archMd).toContain(`threshold >= ${fmt2(DEFAULT_SEARCH_CONFIG.relevanceThreshold)}`);
    expect(archMd).toContain(`same_skill_lineage >= ${fmt2(LINEAGE_THRESHOLD)}`);
    expect(pipelineMd).toContain(`same_skill_lineage >= ${fmt2(LINEAGE_THRESHOLD)}`);

    const publicContractDocs = [
      "docs/api.md",
      "docs/architecture.md",
      "docs/skill-lab-api.md",
      "docs/pipeline.md",
      "README.md",
      "README.zh-CN.md",
      "packages/cli/README.md",
      "skills/find-investment-skills/SKILL.md",
      ".github/ISSUE_TEMPLATE/skill-issue.yml",
    ];
    for (const rel of publicContractDocs) {
      const txt = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
      expect(txt, `${rel} must use accessTier instead of accessPricing`).not.toContain("accessPricing");
      expect(txt, `${rel} must use accessTiers instead of accessPricings`).not.toContain("accessPricings");
      expect(txt, `${rel} must use --access-tier instead of --pricing`).not.toContain("--pricing");
      expect(txt, `${rel} must not use runtime.pricing`).not.toContain("runtime.pricing");
    }
    expect(apiMd).toContain("accessTier");
    expect(apiMd).toContain("rankScore");
    expect(apiMd).toContain("demotedReason");
    expect(archMd).toContain("accessTier");
    expect(archMd).toContain("githubStarsBoost");
    expect(archMd).toContain("queryLanguageBoost");

    const discoverySkillMd = fs.readFileSync(path.join(PROJECT_ROOT, "skills/find-investment-skills/SKILL.md"), "utf8");
    expect(discoverySkillMd).not.toContain("sampleInput");
    expect(discoverySkillMd).not.toContain("possible_stub");
    expect(discoverySkillMd).not.toContain("prompt_guide");
    const cliReadme = fs.readFileSync(path.join(PROJECT_ROOT, "packages/cli/README.md"), "utf8");
    expect(cliReadme).not.toContain("|quality|");

    const skillLabMd = fs.readFileSync(path.join(PROJECT_ROOT, "docs/skill-lab-api.md"), "utf8");
    for (const agent of SUPPORTED_AGENTS) {
      expect(apiMd, `agent ${agent} missing from docs/api.md`).toContain(`\`${agent}\``);
      expect(skillLabMd, `agent ${agent} missing from docs/skill-lab-api.md`).toContain(`\`${agent}\``);
      expect(Object.hasOwn(AGENT_SKILLS_DIR, agent), `agent ${agent} missing from AGENT_SKILLS_DIR`).toBe(true);
    }

    const webApp = fs.readFileSync(path.join(PROJECT_ROOT, "web/app.js"), "utf8");
    const cliJs = fs.readFileSync(path.join(PROJECT_ROOT, "packages/cli/lib/cli.js"), "utf8");
    expect(cliJs).not.toContain('"quality"');
    const mcpTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/server/mcp.ts"), "utf8");
    const repairSourcesTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/pipeline/repair-sources.ts"), "utf8");
    const apiTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/server/api.ts"), "utf8");
    const dbTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/core/db.ts"), "utf8");
    expect(webApp).not.toContain("function buildSourceInstallOptions");
    expect(cliJs).toContain(BENCHMARK_MIRROR_RE.source);
    expect(cliJs).toContain(AGGREGATOR_OR_BACKUP_MIRROR_RE.source);
    expect(cliJs).toContain(STRUCTURAL_MIRROR_PATH_RE.source);
    expect(cliJs).toContain(INSTALLED_COPY_DIR_RE.source);
    expect(dailyRefresh).toContain("classifyVersionProvenance(");
    expect(dailyRefresh).toContain("reconcileV4StaticFacts(");
    expect(repairSourcesTs).toContain("classifyVersionProvenance(");
    expect(apiTs).toContain("searchV3FtsPage(");
    expect(apiTs).toContain("buildFtsMatchExpression(");
    const searchEngineTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/core/search-engine.ts"), "utf8");
    expect(searchEngineTs).toContain("buildFtsMatchExpression(");
    expect(searchEngineTs).toContain("extractQueryAnchoredKwic(");
    expect(searchEngineTs).toContain("deriveServiceDiversityKey(");
    expect(searchEngineTs).toContain("deriveNameFamilyKey(");
    expect(searchEngineTs).toContain("isServiceExplicitlyRequested(");
    expect(dbTs).toContain("visibleV4ObjectWhere(");
    expect(mcpTs).not.toContain("code_and_doc");
    expect(mcpTs).not.toContain("static_only");

    const instrMatch = /instructions:\s*"([^"]+)"/.exec(mcpTs);
    const instrLen = instrMatch?.[1]?.length ?? 999;
    expect(instrLen).toBeLessThanOrEqual(420);
    expect(instrLen).toBeGreaterThan(50);
    expect(apiMd).toContain(`\`instructions\`: ${instrLen} chars`);
    for (const toolDescMatch of mcpTs.matchAll(/server\.registerTool\(\s*"[^"]+",\s*\{[\s\S]*?description:\s*"([^"]+)"/g)) {
      expect(toolDescMatch[1].length).toBeLessThanOrEqual(420);
      expect(apiMd).toContain(toolDescMatch[1]);
    }

    const memDb = new DatabaseSync(":memory:");
    initV4Schema(memDb);
    const schemaTables = (
      memDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'objects_fts_%'")
        .all() as { name: string }[]
    ).map((r) => r.name);
    const schemaIndexes = (
      memDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((r) => r.name);
    memDb.close();
    const dataSchemaMd = fs.readFileSync(path.join(PROJECT_ROOT, "docs/data-schema.md"), "utf8");
    for (const tbl of schemaTables) {
      expect(dataSchemaMd, `table ${tbl} missing from docs/data-schema.md`).toContain(tbl);
      expect(archMd, `table ${tbl} missing from docs/architecture.md`).toContain(tbl);
    }
    for (const idx of schemaIndexes) {
      expect(dataSchemaMd, `index ${idx} missing from docs/data-schema.md`).toContain(idx);
    }

    expect(apiMd).toContain("packageStorageConfigured");
    expect(apiMd).not.toContain("gcsBucket");
    expect(apiMd).toContain("toolCoverageMarkets");
    expect(apiMd).toContain("methodMarkets");
    expect(discoverySkillMd).not.toContain("--auth-tier");

    const indexHtml = fs.readFileSync(path.join(PROJECT_ROOT, "web/index.html"), "utf8");
    const cssVer = /\/style\.css\?v=(\d+)/.exec(indexHtml)?.[1];
    const appVer = /\/app\.js\?v=(\d+)/.exec(indexHtml)?.[1];
    const zhVer = /\/i18n\/zh\.json\?v=(\d+)/.exec(webApp)?.[1];
    expect(cssVer).toBeTruthy();
    expect(appVer).toBe(cssVer);
    expect(zhVer).toBe(cssVer);

    for (const tabLabel of ["Claude Code", "Codex", "Cursor", "Windsurf", "Antigravity", "Gemini CLI", "OpenCode"]) {
      expect(webApp, `MCP tab ${tabLabel} missing from web/app.js`).toContain(tabLabel);
      expect(readmeEn, `MCP client ${tabLabel} missing from README.md`).toContain(tabLabel);
      expect(readmeZh, `MCP client ${tabLabel} missing from README.zh-CN.md`).toContain(tabLabel);
    }
    const zhJson = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "web/i18n/zh.json"), "utf8")) as {
      card: {
        dataSourcesOffline: string;
        credsNonFreeStaticMissing: string;
        moreCount: string;
        liveTradingBanner: string;
        securityAndReview: string;
        codeCheck: string;
        review: string;
        sideEffects: string;
        sideEffectsUnverified: string;
        sideEffectsUnverifiedDoc: string;
        scriptSingular: string;
        oneFile: string;
        manyFiles: string;
        entryDocOnly: string;
        entryDocWithOneCompanion: string;
        entryDocWithCompanions: string;
        dataInputs: Record<string, string>;
        securityStatuses: Record<string, string>;
        implQualities: Record<string, string>;
        reviewTemplates: Record<string, string>;
        warningLabels: Record<string, string>;
      };
      connect: {
        mcpNotes: Record<string, string>;
        toolGetDesc: string;
      };
      types: Record<string, string>;
      investmentPhilosophies: Record<string, string>;
      accessTiers: Record<string, string>;
      sortAria: string;
      sortOptions: Record<string, string>;
    };
    expect(webApp).toContain("Batch-inspect 1-10 skills");
    expect(webApp).not.toContain("Batch-inspect 1-5 skills");
    expect(zhJson.sortAria).toBeTruthy();
    expect(zhJson.sortOptions.downloads).toBeTruthy();
    expect(zhJson.sortOptions.recent).toBeTruthy();
    expect(zhJson.connect.toolGetDesc).toContain("1\u201310");
    expect(zhJson.connect.toolGetDesc).not.toContain("1\u20135");
    for (const mcpTab of ["claude-code", "codex", "json", "gemini-cli", "opencode"]) {
      expect(webApp, `EN mcpNote "${mcpTab}" missing from web/app.js`).toContain(mcpTab);
      expect(zhJson.connect.mcpNotes[mcpTab], `ZH mcpNote "${mcpTab}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    expect(webApp).toContain("~/.gemini/settings.json");
    expect(webApp).toContain("trust: true");
    expect(webApp).not.toContain("gemini mcp add --transport http");
    for (const secKey of [
      "clean",
      "suspicious",
      "suspiciousDefault",
      "uninspected",
      "uninspectedScriptsCap",
      "uninspectedPreStrip",
      "uninspectedUnfetchedScripts",
      "uninspectedUnfetchedDocs",
      "uninspectedOversizedDocsWithScripts",
      "uninspectedOversizedDocs",
    ]) {
      expect(webApp, `security status label "${secKey}" missing from web/app.js`).toContain(`${secKey}:`);
      expect(zhJson.card.securityStatuses[secKey], `ZH security status "${secKey}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    for (const cardKey of [
      "dataSourcesOffline",
      "credsNonFreeStaticMissing",
      "moreCount",
      "liveTradingBanner",
      "securityAndReview",
      "codeCheck",
      "review",
      "sideEffects",
      "sideEffectsUnverified",
      "sideEffectsUnverifiedDoc",
      "scriptSingular",
      "oneFile",
      "manyFiles",
      "entryDocOnly",
      "entryDocWithOneCompanion",
      "entryDocWithCompanions",
    ] as const) {
      expect(webApp, `card label "${cardKey}" missing from web/app.js`).toContain(`${cardKey}:`);
      expect(zhJson.card[cardKey], `ZH card label "${cardKey}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    for (const diKey of [
      "built_in_fetcher",
      "built_in_fetcher_api",
      "built_in_fetcher_host",
      "requires_user_data",
      "hybrid",
      "not_applicable",
      "none",
    ]) {
      expect(webApp, `dataInput label "${diKey}" missing from web/app.js`).toContain(`${diKey}:`);
      expect(zhJson.card.dataInputs[diKey], `ZH dataInput "${diKey}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    for (const implKey of ["code_implementation", "doc_code_mismatch", "stub_or_mock", "no_code", "uninspected"]) {
      expect(webApp, `impl quality label "${implKey}" missing from web/app.js`).toContain(`${implKey}:`);
      expect(zhJson.card.implQualities[implKey], `ZH impl quality "${implKey}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    for (const revKey of [
      "staticAndAiTag",
      "fullPackage",
      "docOnlyEntry",
      "docOnlyFull",
      "docOnlyTextOnly",
      "docOnlyNotText",
      "docOnlyPartial",
      "docOnlyUnfetched",
    ]) {
      expect(webApp, `review template "${revKey}" missing from web/app.js`).toContain(`${revKey}:`);
      expect(zhJson.card.reviewTemplates[revKey], `ZH review template "${revKey}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    for (const warnKey of Object.keys(WARNING_LABELS)) {
      expect(webApp, `warning label "${warnKey}" missing from web/app.js`).toContain(`${warnKey}:`);
      expect(zhJson.card.warningLabels[warnKey], `ZH warning label "${warnKey}" missing from web/i18n/zh.json`).toBeTruthy();
    }
    for (const k of ["runnable_script", "api_or_cli_guide", "methodology_guide"]) {
      const label = zhJson.types[k];
      expect(readmeZh, `ZH type label "${label}" missing from README.zh-CN.md`).toContain(label);
    }
    for (const [k, label] of Object.entries(zhJson.investmentPhilosophies)) {
      if (!k) continue;
      expect(readmeZh, `ZH philosophy label "${label}" missing from README.zh-CN.md`).toContain(label);
    }
    for (const [k, label] of Object.entries(zhJson.accessTiers)) {
      if (!k) continue;
      expect(readmeZh, `ZH accessTier label "${label}" missing from README.zh-CN.md`).toContain(label);
    }

    const privacySensitive = [
      new RegExp(["gen-lang", "-client-\\d+"].join("")),
      new RegExp(["pro", "jects/\\d{10,}"].join("")),
      new RegExp(["/Us", "ers/(?!YOUR_USERNAME\\b)"].join("")),
      new RegExp(["Launch", "Agents"].join("")),
      new RegExp(["\\.local/", "bin"].join("")),
      new RegExp(["skillplexity-", "labs"].join("")),
      new RegExp(["skill-", "eval"].join("")),
      new RegExp(["dev", "2000"].join("")),
      new RegExp(["local-", "ops"].join("")),
    ];
    const internalOnlyLeak = [
      new RegExp(["ENABLE_PACKAGE_", "DOWNLOAD"].join("")),
      new RegExp(["PACKAGE_DOWNLOAD_", "TOKEN"].join("")),
      new RegExp(["package\\.", "zip"].join("")),
      new RegExp(["gcs", "Bucket"].join("")),
      new RegExp(["launch", "ctl"].join("")),
      new RegExp(["com\\.skillplexity\\.", "daily-refresh"].join("")),
      new RegExp(["gs://", "(?!your-|example-|demo-|<)[a-z0-9][a-z0-9._-]{2,}"].join(""), "i"),
      new RegExp(["SKILL_PACKAGES_", "BUCKET['\"]?[ \\t]*[:=][ \\t]*['\"]?(?![\\r\\n]|$|['\"]|your-|example-|demo-|<)[A-Za-z0-9._-]+"].join("")),
      new RegExp(["--pro", "ject(?:=|[ \\t]+)['\"]?(?!your-|example-|YOUR_|<)[a-z0-9][a-z0-9-]{4,}"].join(""), "i"),
      new RegExp(["project[_ -]*", "number['\"]?[ \\t]*[:=][ \\t]*['\"]?(?![\\r\\n]|$|['\"]|your-|example-|YOUR_|<)\\d{10,}"].join(""), "i"),
      new RegExp(["project[_ -]*", "id['\"]?[ \\t]*[:=][ \\t]*['\"]?(?![\\r\\n]|$|['\"]|your-|example-|demo-|test-|sample-|placeholder|YOUR_|<)[a-z][a-z0-9-]{5,}"].join(""), "i"),
      new RegExp(["-[0-9]{10,}\\.", "[a-z0-9-]+\\.run\\.app"].join("")),
    ];
    const syntheticLeaks = [
      ["SKILL_PACKAGES_", "BUCKET=\"my-real-bucket\""].join(""),
      ["SKILL_PACKAGES_", "BUCKET: my-real-bucket"].join(""),
      ["\"SKILL_PACKAGES_", "BUCKET\": \"my-real-bucket\""].join(""),
      ["--pro", "ject \"real-gcp-proj\""].join(""),
      ["project_", "number: \"123456789012\""].join(""),
      ["\"project_", "number\": \"123456789012\""].join(""),
      ["project_", "id: '", "gen-lang", "-client-123456'"].join(""),
      ["\"project_", "id\": \"acme-prod-gcp\""].join(""),
      ["gs://", "my-real-bucket/obj"].join(""),
    ];
    for (const sample of syntheticLeaks) {
      expect(
        internalOnlyLeak.some((re) => re.test(sample)),
        `privacy guard failed to match synthetic leak: ${sample}`,
      ).toBe(true);
    }
    const publicFilesToScan = [
      "README.md",
      "README.zh-CN.md",
      "AGENTS.md",
      "CONTRIBUTING.md",
      "DATA_POLICY.md",
      "NOTICE.md",
      ".env.example",
      "Dockerfile",
      ".github/workflows/ci.yml",
      ".github/PULL_REQUEST_TEMPLATE.md",
      "packages/cli/README.md",
      "skills/find-investment-skills/SKILL.md",
      ...fs.readdirSync(path.join(PROJECT_ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`),
    ];
    for (const rel of publicFilesToScan) {
      const txt = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
      for (const re of privacySensitive) {
        expect(re.test(txt), `${rel} matched sensitive pattern ${re.source}`).toBe(false);
      }
      for (const re of internalOnlyLeak) {
        expect(re.test(txt), `${rel} leaked internal identifier ${re.source}`).toBe(false);
      }
    }
  });
});
