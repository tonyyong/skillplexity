import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanArchiveRelPath, detectArchiveWrapper, EXCLUDE_DIRS } from "../crawlers/package.js";

export const DATA_SOURCE_MAP_DEFAULT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../data/curation/data-source-map.json",
);

export interface DataSourceMap {
  schema_version: string;

  modules: Record<string, { source_id: string; hosts: string[] }>;

  gated_domains: string[];
}

export function loadDataSourceMap(filePath: string = DATA_SOURCE_MAP_DEFAULT_PATH): DataSourceMap {
  const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`data-source map must be an object: ${filePath}`);
  }
  const map = raw as Record<string, unknown>;
  if (map.schema_version !== "data-source-map@1") {
    throw new Error("data-source map schema_version must be data-source-map@1");
  }
  if (typeof map.modules !== "object" || map.modules === null || Array.isArray(map.modules)) {
    throw new Error("data-source map must declare a modules object");
  }
  if (!Array.isArray(map.gated_domains) || map.gated_domains.some((d) => typeof d !== "string")) {
    throw new Error("data-source map must declare gated_domains as string[]");
  }
  for (const [name, entry] of Object.entries(map.modules as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`data-source map module "${name}" must be an object`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.source_id !== "string" || !Array.isArray(e.hosts)
      || e.hosts.some((h) => typeof h !== "string")) {
      throw new Error(`data-source map module "${name}" needs source_id + hosts[]`);
    }
  }
  return { schema_version: "data-source-map@1", modules: map.modules as DataSourceMap["modules"], gated_domains: map.gated_domains as string[] };
}

export interface AccessEvidence {
  kind:
    | "env-key" | "gated-domain" | "auth-header" | "api-key-phrase"
    | "mcp";
  detail: string;
}

export interface AccessProfile {
  schema_version: "skill-access@1";
  external_api: { required: boolean; evidence: AccessEvidence[] };

  domains: string[];

  data_sources: string[];
  pip: string[];
  npm: string[];
  scanned_by: string;
}

export const SCANNER_VERSION = "access-scanner@4.5";

export interface ScannableFile {
  path: string;
  text: string;
}

const TEXT_EXT = new Set([
  ".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc", ".org", ".tex",
  ".py", ".pyi", ".rb", ".go", ".rs", ".js", ".mjs", ".cjs", ".ts", ".tsx",
  ".jsx", ".sh", ".bash", ".zsh", ".ps1", ".sql", ".r", ".jl", ".lua",
  ".json", ".json5", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".conf", ".properties", ".env", ".xml", ".html", ".htm", ".csv", ".tsv",
]);

const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const URL_RE = /https?:\/\/[^\s"'`<>)\]}]+/gu;
const QUOTED_NAME_RE = /["']([A-Za-z0-9_.\-/>=<!~^]+)["']/gu;
const PY_IMPORT_RE = /^\s*(?:import|from)\s+([A-Za-z_][\w.]*)/gmu;
const JS_IMPORT_RE = /(?:require\(|from\s*["'])([A-Za-z@][\w.@/-]*)/gu;
const ENV_KEY_RE = /\b(?:[A-Z][A-Z0-9_]+(?:_API_KEY|_APIKEY|_TOKEN|_SECRET|_SECRET_KEY|_PASSWORD|_CREDENTIALS?)|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN)\b/gu;

const AUTH_RE = /["'](?:Authorization|x-api-key|X-MBX-APIKEY)["']|Bearer\s+[A-Za-z0-9._-]{8,}/iu;
const API_KEY_PHRASE_RE = /api[ _-]?key/iu;
const PHRASE_TRIGGER_RE = /need|requir|must|obtain|sign ?up|register|subscribe|paid/iu;
const MCP_RE = /\bmcp__|model context protocol|"mcpServers"/iu;
const MAX_EVIDENCE_PER_KIND = 8;

const PROVIDED_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL",
]);

const PLACEHOLDER_ENV_RE = /^(?:YOUR|MY|THE|EXAMPLE|TEST|DEMO|SAMPLE|REPLACE|REPLACEME|INSERT|XXX|FOO|BAR|PASTE|ACME|DUMMY)_/u;

const BOOLEAN_CONFIG_ENV_RE = /(?:^|_)(?:REQUIRE|REQUIRES|ENABLE|DISABLE|SKIP|IGNORE|FORCE|VERIFY|CONFIRM|USE)_[A-Z0-9_]*_(?:TOKEN|KEY|SECRET|PASSWORD|API_KEY|APIKEY)$/u;

const WORKS_WITHOUT_KEY_RE = /^\s*(?:[-*•>]\s*)?(?:it|this|the)?\s*(?:skill\s+)?works?\s+without\s+(?:an?\s+)?api\s*key|no\s+api\s+keys?\s+(?:(?:are|is)\s+)?(?:required|needed)\s*(?:[.!]|$)|^\s*(?:[-*•>]\s*)?(?:it|this|the)?\s*(?:skill\s+)?(?:can|runs?)\s+(?:be\s+\w+\s+)?without[^.\n]{0,20}(?:an?\s+)?(?:api\s*)?key/iu;

const API_KEY_NEGATION_RE = /\bno\b|\bnot\b|\bwithout\b|\bfree\b|\bpublic\b|unrequired/iu;

const API_KEY_ADVISORY_RE = /mitigat|read-only|readonly|withdrawal|rotat|disabl|best practice/iu;

const PHRASE_UNCERTAIN_RE = /\b(?:may|might|could|possibly|perhaps)\b/iu;

const OPTIONAL_MCP_RE = /\bif\b[^.\n]{0,50}\bavailab|\boptional\b|\bfallback\b|\binstead\b|\balternativ/iu;

const MANDATORY_MCP_RE = /["']?mcpServers["']?|(?:use|invoke|call|require|need)[^.\n]{0,25}(?:mcp__|model context protocol|\bMCP\b)/iu;

const GATING_KINDS: ReadonlySet<AccessEvidence["kind"]> = new Set([
  "env-key", "gated-domain", "api-key-phrase", "mcp",
]);

const NEED_LINE_RE = /\b(?:requir|must|mandatory|obtain|sign ?up|register)\w*\b/iu;

function isHardEnvOccurrence(text: string, absIdx: number, name: string, line: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const before = text.slice(Math.max(0, absIdx - 48), absIdx);
  const after = text.slice(absIdx + name.length);

  if (
    new RegExp(`os\\.environ\\[\\s*["']$`, "u").test(before) &&
    new RegExp(`^["']\\s*\\]`, "u").test(after)
  ) {
    return true;
  }
  if (
    new RegExp(`os\\.(?:environ\\.get|getenv)\\(\\s*["']$`, "u").test(before) &&
    new RegExp(`^["']\\s*,\\s*["'][^"']*(?:your|xxx|replace|insert|paste|<|sk_)`, "iu").test(after)
  ) {
    return true;
  }
  if (isFallbackEnvOccurrence(text, absIdx, name)) {
    return false;
  }
  if (
    before.endsWith("process.env.") ||
    (new RegExp(`process\\.env\\[\\s*["']$`, "u").test(before) && new RegExp(`^["']\\s*\\]`, "u").test(after))
  ) {
    return true;
  }
  return new RegExp(
    `["']?env["']?\\s*[:=]\\s*\\[[^\\]]*\\b${esc}\\b|-\\s*name:\\s*["']?${esc}["']?\\s*$`,
    "iu",
  ).test(line);
}

export function isFallbackEnvOccurrence(text: string, absIdx: number, name: string): boolean {
  const before = text.slice(Math.max(0, absIdx - 48), absIdx);
  const after = text.slice(absIdx + name.length);
  if (before.endsWith("process.env.")) {
    return /^(?:\s*\))*\s*(?:\?\?|\|\|)/u.test(after);
  }
  if (/process\.env\[\s*["']$/u.test(before)) {
    return /^["']\s*\](?:\s*\))*\s*(?:\?\?|\|\|)/u.test(after);
  }
  return false;
}

export const FALLBACK_ENV_EXPR_RE = /process\.env(?:\.[A-Z0-9_]+|\[[^\]]+\])(?:\s*\))*\s*(?:\?\?|\|\|)\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[A-Za-z0-9_.$()[\]]*)/gu;

export function clauseForIndex(line: string, idx: number): string {
  let start = 0;
  let end = line.length;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (line[i] === ";") {
      start = i + 1;
      break;
    }
  }
  for (let i = idx; i < line.length; i += 1) {
    if (line[i] === ";") {
      end = i;
      break;
    }
  }
  return line.slice(start, end);
}

function hostOf(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.length > 0 ? h : null;
  } catch {
    return null;
  }
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./u, "");
}

function truncate(text: string, max = 160): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function isScannableHost(host: string): boolean {

  if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0") return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(host)) return false;

  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/u.test(host)) return false;
  return true;
}

function pipName(spec: string): string {
  const m = /^[A-Za-z][A-Za-z0-9_.\-]*/u.exec(spec.trim());
  return m ? m[0] : "";
}

function apiKeyPhrases(text: string): string[] {
  const hits: string[] = [];
  for (const sentence of text.split(/(?<=[.!?\n])/u)) {
    if (API_KEY_PHRASE_RE.test(sentence) && PHRASE_TRIGGER_RE.test(sentence)
      && !API_KEY_NEGATION_RE.test(sentence) && !API_KEY_ADVISORY_RE.test(sentence)
      && !PHRASE_UNCERTAIN_RE.test(sentence)) {
      hits.push(truncate(sentence));
      if (hits.length >= MAX_EVIDENCE_PER_KIND) break;
    }
  }
  return hits;
}

function pep723Dependencies(text: string): string[] {
  const out: string[] = [];
  const blockRe = /#\s*\/\/\/\s*script(?:\n#[^\n]*)*/gu;
  for (const block of text.matchAll(blockRe)) {
    if (!/^\s*#\s*dependencies\s*=/mu.test(block[0])) continue;
    for (const q of block[0].matchAll(QUOTED_NAME_RE)) {
      const name = pipName(q[1]);
      if (name) out.push(name);
    }
  }
  return out;
}

export function scanAccessProfile(
  files: ScannableFile[],
  map: DataSourceMap,
): AccessProfile {
  const evidence: AccessEvidence[] = [];
  const domains = new Set<string>();
  const codeDomains = new Set<string>();
  const dataSources = new Set<string>();
  const pip = new Set<string>();
  const npm = new Set<string>();
  const pushEvidence = (kind: AccessEvidence["kind"], detail: string, counts: Map<string, number>) => {
    const n = counts.get(kind) ?? 0;
    if (n < MAX_EVIDENCE_PER_KIND) {
      evidence.push({ kind, detail });
      counts.set(kind, n + 1);
    } else {
      counts.set(kind, n + 1);
    }
  };
  const evidenceCounts = new Map<string, number>();
  const phraseHits: { phrase: string; path: string }[] = [];
  const envKeys = new Map<string, { mandatory: number; inCode: boolean; paths: string[] }>();
  let worksWithoutKey = false;

  for (const file of files) {
    if (file.text.length > MAX_SCAN_BYTES) continue;
    const isCode = /\.(py|pyi|js|mjs|cjs|ts|tsx|jsx|rb|go|rs|sh|bash|zsh|ps1)$/u.test(file.path)
      || /\.(yaml|yml|toml|json|env)$/u.test(file.path);

    for (const url of file.text.matchAll(URL_RE)) {
      const host = hostOf(url[0]);
      if (host === null || !isScannableHost(host)) continue;
      const normalized = normalizeHost(host);
      domains.add(normalized);
      if (isCode) codeDomains.add(normalized);
    }

    if (/requirement.*\.txt$/iu.test(file.path)) {
      for (const line of file.text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("[") || trimmed.startsWith("-")) continue;
        const name = pipName(trimmed);
        if (name) pip.add(name);
      }
    }
    if (/(^|\/)pyproject\.toml$/u.test(file.path)) {
      for (const arr of file.text.matchAll(/dependencies\s*=\s*\[([^\]]*)\]/gu)) {
        for (const q of arr[1].matchAll(QUOTED_NAME_RE)) {
          const name = pipName(q[1]);
          if (name) pip.add(name);
        }
      }
    }
    for (const dep of pep723Dependencies(file.text)) pip.add(dep);
    if (/(^|\/)package\.json$/u.test(file.path)) {
      try {
        const pkg = JSON.parse(file.text) as Record<string, unknown>;
        for (const key of ["dependencies", "devDependencies", "peerDependencies"] as const) {
          const deps = pkg[key];
          if (typeof deps === "object" && deps !== null && !Array.isArray(deps)) {
            for (const name of Object.keys(deps)) npm.add(name);
          }
        }
      } catch {
      }
    }

    for (const m of file.text.matchAll(PY_IMPORT_RE)) {
      const root = m[1].split(".")[0] ?? "";
      const mapped = Object.hasOwn(map.modules, root) ? map.modules[root] : undefined;
      if (mapped !== undefined) {
        for (const host of mapped.hosts) domains.add(normalizeHost(host));
        dataSources.add(mapped.source_id);
      }
    }
    for (const m of file.text.matchAll(JS_IMPORT_RE)) {
      const name = m[1];
      const mapped = Object.hasOwn(map.modules, name) ? map.modules[name] : undefined;
      if (mapped !== undefined) {
        for (const host of mapped.hosts) domains.add(normalizeHost(host));
        dataSources.add(mapped.source_id);
      }
    }

    const cleanFallbackText = file.text.replace(FALLBACK_ENV_EXPR_RE, "");
    for (const phrase of apiKeyPhrases(cleanFallbackText)) {
      phraseHits.push({ phrase, path: file.path });
    }
    let lineOffset = 0;
    for (const line of file.text.split("\n")) {
      const lineStart = lineOffset;
      lineOffset += line.length + 1;
      if (WORKS_WITHOUT_KEY_RE.test(line)) worksWithoutKey = true;
      for (const m of line.matchAll(ENV_KEY_RE)) {
        const name = m[0];
        const absIdx = lineStart + (m.index ?? 0);
        if (isFallbackEnvOccurrence(file.text, absIdx, name)) continue;
        const clause = clauseForIndex(line, m.index ?? 0).replace(FALLBACK_ENV_EXPR_RE, "");
        const isHard = isHardEnvOccurrence(file.text, absIdx, name, line);
        if (PROVIDED_ENV_KEYS.has(name)) {
          const isExplicitSelfHostedKey =
            (name === "OPENAI_API_KEY" || name === "ANTHROPIC_API_KEY") &&
            (isCode ||
              /(?:^|\/)(?:\.env|skill\.json|clawhub\.json)/iu.test(file.path) ||
              isHard ||
              /\.(?:env)\b|\b(?:set|configure|requir\w*|needs?|must)\b/iu.test(clause));
          if (!isExplicitSelfHostedKey) continue;
        }
        if (PLACEHOLDER_ENV_RE.test(name) || BOOLEAN_CONFIG_ENV_RE.test(name)) continue;
        const stat = envKeys.get(name) ?? { mandatory: 0, inCode: false, paths: [] };
        const guarded = API_KEY_NEGATION_RE.test(clause) || API_KEY_ADVISORY_RE.test(clause);
        const codeHardUse = isCode && isHard;
        if (codeHardUse || (!guarded && (NEED_LINE_RE.test(clause) || isHard))) {
          stat.mandatory += 1;
          if (isCode) stat.inCode = true;
          if (stat.paths.length < 3) stat.paths.push(file.path);
        }
        envKeys.set(name, stat);
      }
    }
    if (isCode && AUTH_RE.test(file.text)) {
      pushEvidence("auth-header", `auth material in code (${file.path})`, evidenceCounts);
    }

    for (const line of file.text.split("\n")) {
      if (MCP_RE.test(line) && !OPTIONAL_MCP_RE.test(line) && MANDATORY_MCP_RE.test(line)) {
        pushEvidence("mcp", `MCP reference (${file.path})`, evidenceCounts);
        break;
      }
    }
  }

  for (const host of codeDomains) {
    if (map.gated_domains.some((g) => host === g || host.endsWith(`.${g}`))) {
      pushEvidence("gated-domain", host, evidenceCounts);
    }
  }

  if (!worksWithoutKey) {
    for (const hit of phraseHits) {
      pushEvidence("api-key-phrase", `${hit.phrase} (${hit.path})`, evidenceCounts);
    }
  }
  for (const [name, stat] of [...envKeys.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (stat.mandatory > 0 && (!worksWithoutKey || stat.inCode)) {
      pushEvidence("env-key", `${name} required (${stat.paths[0]})`, evidenceCounts);
    }
  }

  return {
    schema_version: "skill-access@1",

    external_api: { required: evidence.some((e) => GATING_KINDS.has(e.kind)), evidence },
    domains: [...domains].sort(),
    data_sources: [...dataSources].sort(),
    pip: [...pip].sort(),
    npm: [...npm].sort(),
    scanned_by: SCANNER_VERSION,
  };
}

const EXCLUDED_DIR_SET = new Set(EXCLUDE_DIRS);

export function scannableFilesFromZip(
  entries: Record<string, Uint8Array>,
  rootDir = "",
): ScannableFile[] {
  const out: ScannableFile[] = [];
  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/gu, "");
  if (rootNorm && rootNorm.split("/").some((seg) => seg === "." || seg === "..")) {
    return out;
  }
  const safeEntries = Object.keys(entries).filter((p) => !p.endsWith("/"));
  const cleanPaths = safeEntries
    .map((p) => cleanArchiveRelPath(p))
    .filter((p): p is string => p !== null);
  const wrapper = detectArchiveWrapper(cleanPaths, rootNorm);

  for (const p of safeEntries) {
    let rel = cleanArchiveRelPath(p);
    if (!rel) continue;
    if (wrapper && rel.startsWith(wrapper)) {
      rel = rel.slice(wrapper.length);
      if (!rel) continue;
    }
    if (rootNorm) {
      if (rel === rootNorm) continue;
      if (rel.startsWith(`${rootNorm}/`)) {
        rel = rel.slice(rootNorm.length + 1);
      } else {
        continue;
      }
    }
    if (!rel || rel.split("/").some((seg) => EXCLUDED_DIR_SET.has(seg))) continue;
    const bytes = entries[p];
    if (!bytes || bytes.length === 0 || bytes.length > MAX_SCAN_BYTES) continue;
    const ext = path.extname(rel).toLowerCase();
    if (!TEXT_EXT.has(ext)) continue;
    out.push({ path: rel, text: new TextDecoder("utf-8", { fatal: false }).decode(bytes) });
  }
  return out;
}
