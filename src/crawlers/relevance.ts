import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";

export const CURATION_DIR = process.env.SKILLPLEXITY_CURATION_DIR || path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), "../../data/curation");

function loadTerms(file: string): string[] {
  const p = path.join(CURATION_DIR, file);
  if (!fs.existsSync(p)) return [];
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf-8")) as { terms?: string[] };
    return (j.terms ?? []).map((t) => t.toLowerCase());
  } catch {
    return [];
  }
}

export const INVESTMENT_SEEDS: string[] = loadTerms("relevance-seeds.json");

export const BLOCKLIST: string[] = loadTerms("relevance-blocklist.json");

export const PROTECTED: string[] = loadTerms("relevance-protected.json");

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileSeedMatcher(term: string): (text: string) => boolean {
  if (/^[\p{Script=Latin}\d\s\-_./'&]+$/u.test(term)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(term)}(?![\\p{L}\\p{N}])`, "iu");
    return (text: string) => re.test(text);
  }
  return (text: string) => text.includes(term);
}

const SEED_MATCHERS: readonly ((text: string) => boolean)[] = INVESTMENT_SEEDS.map(compileSeedMatcher);

export function isBlocklisted(text: string): boolean {
  const t = (text || "").toLowerCase();
  return t !== "" && BLOCKLIST.some((b) => t.includes(b));
}

export interface DiscoveryQueries {
  skillhubCategories: string[];
  skillhubKeywords: string[];
  clawhubTerms: string[];
  githubCodeQueries: string[];
  githubTopicQueries: string[];
  modelscopeQueries: string[];
  skillsshSlugTerms: string[];
  agentskillQueries: string[];
}

export function loadDiscoveryQueries(dir = CURATION_DIR): DiscoveryQueries {
  const p = path.join(dir, "discovery-queries.json");
  const empty: DiscoveryQueries = {
    skillhubCategories: ["professional"],
    skillhubKeywords: [],
    clawhubTerms: [],
    githubCodeQueries: [],
    githubTopicQueries: [],
    modelscopeQueries: [],
    skillsshSlugTerms: [],
    agentskillQueries: [],
  };
  if (!fs.existsSync(p)) return empty;
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf-8")) as Partial<DiscoveryQueries>;
    const list = (arr: unknown): string[] =>
      Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
    return {
      skillhubCategories: list(j.skillhubCategories).length ? list(j.skillhubCategories) : empty.skillhubCategories,
      skillhubKeywords: list(j.skillhubKeywords),
      clawhubTerms: list(j.clawhubTerms),
      githubCodeQueries: list(j.githubCodeQueries),
      githubTopicQueries: list(j.githubTopicQueries),
      modelscopeQueries: list(j.modelscopeQueries),
      skillsshSlugTerms: list(j.skillsshSlugTerms),
      agentskillQueries: list(j.agentskillQueries),
    };
  } catch {
    return empty;
  }
}

const PURE_MCP_NAME_RE = /(?:^mcp[-_\s]?server\b|\bmcp\s+server\b|(?:^|[-_\s]|[^\x00-\x7F])mcp(?:[-_\s]+(?:server|tools?|skills?|connectors?|services?|setup))?(?:\s*\([^)]*\))?$)/i;
const YAML_FRONTMATTER_RE = /^---\r?\n([\s\S]{0,1500}?)\r?\n---/;
const FRONTMATTER_NAME_LINE_RE = /^[ \t]*name:[ \t]*["']?([^\n"']+)/m;

export function isPureMcpServerWrapper(name: string, skillMd: string, scriptsCount = 0): boolean {
  if (scriptsCount > 0) return false;
  if (PURE_MCP_NAME_RE.test((name || "").trim())) return true;
  const fm = YAML_FRONTMATTER_RE.exec(skillMd || "");
  if (fm) {
    const nm = FRONTMATTER_NAME_LINE_RE.exec(fm[1]);
    if (nm && PURE_MCP_NAME_RE.test(nm[1].trim())) return true;
  }
  return false;
}

export function isInvestmentRelevant(text: string): boolean {
  const t = (text || "").normalize("NFC").toLowerCase();
  if (!t) return false;
  if (PROTECTED.some((p) => p !== "" && t.includes(p))) return true;
  if (BLOCKLIST.some((b) => t.includes(b))) return false;
  return SEED_MATCHERS.some((match) => match(t));
}
