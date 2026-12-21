import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_V3_THRESHOLDS } from "../../src/core/decision-questions.js";
import { DEFAULT_DECISION_MODEL } from "../../src/core/gemini-client.js";
import { DEFAULT_SEARCH_CONFIG } from "../../src/core/search-engine.js";
import { LINEAGE_THRESHOLD } from "../../src/core/version-resolver.js";
import { AGENT_SKILLS_DIR, BENCHMARK_MIRROR_RE } from "../../src/core/skill-card.js";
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

    for (const rel of [
      "src/crawlers/jobs/refresh-metadata.ts",
      "src/crawlers/jobs/backfill-packages.ts",
      "src/crawlers/jobs/scan-access.ts",
    ]) {
      const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), "utf8");
      expect(content, `${rel} must skip excluded_fingerprints via loadExcludedCatalogLookup`).toContain(
        "loadExcludedCatalogLookup(",
      );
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
      "migrate-v4",
      "takedown",
    ];
    for (const scriptName of requiredDocumentedScripts) {
      expect(pkg.scripts[scriptName], `missing script ${scriptName} in package.json`).toBeTruthy();
      expect(agentsMd, `script "${scriptName}" missing from AGENTS.md`).toContain(scriptName);
    }

    const documentedEnvVars = [
      "GEMINI_API_KEY",
      "GITHUB_TOKEN",
      "SKILLS_DB_PATH",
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
      "PORT",
    ];
    for (const envName of documentedEnvVars) {
      expect(deploymentMd, `env var ${envName} missing from docs/deployment.md`).toContain(envName);
    }

    const publicRoutes = [
      "/health",
      "/stats",
      "/api/objects/search",
      "/api/objects/:objectId",
      "/api/objects/:objectId/install",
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
    expect(apiMd).toContain("skill-card@1");
    expect(readmeEn).toContain("inspect_skills");
    expect(readmeZh).toContain("inspect_skills");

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
    expect(archMd).toContain(
      `is_investment >= ${fmt2(DEFAULT_V3_THRESHOLDS.isInvestment)} AND is_substantive >= ${fmt2(DEFAULT_V3_THRESHOLDS.isSubstantive)}`,
    );
    expect(archMd).toContain(`no specific philosophy \`>= ${fmt2(DEFAULT_V3_THRESHOLDS.family)}\``);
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
    expect(webApp).not.toContain("function buildSourceInstallOptions");
    expect(cliJs).toContain(BENCHMARK_MIRROR_RE.source);
    expect(mcpTs).not.toContain("code_and_doc");
    expect(mcpTs).not.toContain("static_only");

    const instrMatch = /instructions:\s*"([^"]+)"/.exec(mcpTs);
    expect(instrMatch?.[1]?.length ?? 999).toBeLessThanOrEqual(420);
    expect(instrMatch?.[1]?.length ?? 0).toBeGreaterThan(50);
    for (const toolDescMatch of mcpTs.matchAll(/server\.registerTool\(\s*"[^"]+",\s*\{[\s\S]*?description:\s*"([^"]+)"/g)) {
      expect(toolDescMatch[1].length).toBeLessThanOrEqual(420);
      expect(apiMd).toContain(toolDescMatch[1]);
    }
  });
});
