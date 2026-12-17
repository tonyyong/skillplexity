import * as fs from "node:fs";
import * as path from "node:path";
import { unzipSync } from "fflate";
import { resolveStoredZipPath } from "../crawlers/package-store.js";

export const SKILL_CARD_SCHEMA_VERSION = "skill-card@1";
export const SKILL_CARD_SCANNER_VERSION = "access-scanner@5.2";
export const SKILL_CARD_SEMANTICS_VERSION = "card-sem@1.2";

export const SKILL_CARD_MODES = [
  "runnable_script",
  "library_wrapper",
  "prompt_guide",
  "mcp_server",
] as const;
export type SkillCardMode = (typeof SKILL_CARD_MODES)[number];

export const SKILL_CARD_DATA_INPUTS = [
  "built_in_fetcher",
  "requires_user_data",
  "hybrid",
  "none",
] as const;
export type SkillCardDataInput = (typeof SKILL_CARD_DATA_INPUTS)[number];

export const SKILL_CARD_IMPL_QUALITIES = [
  "real_implementation",
  "partial_or_hardcoded",
  "stub_or_mock",
  "doc_only",
  "unverified",
] as const;
export type SkillCardImplQuality = (typeof SKILL_CARD_IMPL_QUALITIES)[number];

export const SKILL_CARD_COMPLETENESS_STATUSES = [
  "complete",
  "no_manifest_deps_unverified",
  "possible_stub",
  "mirror_mismatch",
  "doc_only",
] as const;
export type SkillCardCompletenessStatus = (typeof SKILL_CARD_COMPLETENESS_STATUSES)[number];

export const SKILL_CARD_SIDE_EFFECTS = [
  "read_only",
  "local_write",
  "external_mutation",
  "unverified",
] as const;
export type SkillCardSideEffect = (typeof SKILL_CARD_SIDE_EFFECTS)[number];

export const SKILL_CARD_EXECUTION_RISKS = [
  "none",
  "paper_or_backtest",
  "live_broker_order",
  "unverified",
] as const;
export type SkillCardExecutionRisk = (typeof SKILL_CARD_EXECUTION_RISKS)[number];

export const SKILL_CARD_ACCESS_TIERS = [
  "free",
  "free_with_key",
  "freemium",
  "paid",
] as const;
export type SkillCardAccessTier = (typeof SKILL_CARD_ACCESS_TIERS)[number];

export const SKILL_CARD_AUTH_MECHANISMS = [
  "env_var",
  "file_or_cookie",
  "oauth_or_cli",
] as const;
export type SkillCardAuthMechanism = (typeof SKILL_CARD_AUTH_MECHANISMS)[number];

export const SKILL_CARD_INSTALL_READINESSES = [
  "direct_git",
  "npx_zero_install",
  "needs_cli_bootstrap",
  "unavailable",
] as const;
export type SkillCardInstallReadiness = (typeof SKILL_CARD_INSTALL_READINESSES)[number];

export interface StaticEnvEvidence {
  envVar: string;
  inCode: boolean;
  hardFail: boolean;
}

export interface SkillCardStaticFacts {
  scannerVersion: string;
  packageSource: "zip" | "db_metadata_only";
  fileCount: number;
  scriptsCount: number;
  scriptsSummary: string[];
  hasManifest: boolean;
  engines: string[];
  pip: string[];
  npm: string[];
  osBlockers: string[];
  codeDomains: string[];
  docDomains: string[];
  gatedCodeDomains: string[];
  dataProviders: string[];
  envEvidence: StaticEnvEvidence[];
  staticWarnings: string[];
  hasLocalWrites: boolean;
  hasBrokerOrders: boolean;
}

export interface SkillCardPromptContext {
  name: string;
  language: string;
  fileTreePreview: string[];
  envSnippets: { envVar: string; inCode: boolean; hardFail: boolean; snippets: string[] }[];
  localWriteEvidence: string[];
  brokerOrderEvidence: string[];
  skillMdExcerpt: string;
  primaryScript: { rel: string; loc: number; excerpt: string } | null;
  secondaryScript: { rel: string; loc: number; excerpt: string } | null;
  groundingText: string;
}

export interface LlmCredentialAssessment {
  provider: string;
  envVar: string | null;
  authMechanism: SkillCardAuthMechanism;
  accessTier: SkillCardAccessTier;
  required: boolean;
  rationale: string;
}

export interface SkillCardLlmSemantics {
  semanticsVersion: string;
  model?: string;
  extractedAt?: string;
  summary: string;
  tags: string[];
  capabilities: string[];
  limitations: string[];
  mode: SkillCardMode;
  dataInput: SkillCardDataInput;
  implementationQuality: SkillCardImplQuality;
  docCodeDriftDetected: boolean;
  docCodeDriftNote: string;
  credentials: LlmCredentialAssessment[];
  sideEffects: SkillCardSideEffect;
  executionRisk: SkillCardExecutionRisk;
  localWritePaths: string[];
  quickStartHints: string[];
}

export interface SkillCardCredential {
  provider: string;
  envVar: string | null;
  authMechanism: SkillCardAuthMechanism;
  accessTier: SkillCardAccessTier;
  required: boolean;
  rationale: string;
  evidenceSource: "static_text+llm_verified" | "gated_domain+llm_verified" | "doc_auth+llm_verified" | "static_only";
}

export interface SkillCardInstallMethod {
  source: string;
  matchesPrimaryVersion: boolean;
  command: string | null;
  sourceUrl: string | null;
  cliBootstrap?: string | null;
}

export interface SkillCardV1 {
  schemaVersion: typeof SKILL_CARD_SCHEMA_VERSION;
  objectId: string;
  versionId: string;
  name: string;
  language: string;
  indexedAt: string;
  purpose: {
    summary: string;
    capabilities: string[];
    limitations: string[];
    mode: SkillCardMode;
    dataInput: SkillCardDataInput;
    tags: string[];
  };
  completeness: {
    status: SkillCardCompletenessStatus;
    scriptsCount: number;
    hasManifest: boolean;
    packageSource: "zip" | "db_metadata_only";
    implementationQuality: SkillCardImplQuality;
    docCodeDriftDetected: boolean;
    docCodeDriftNote: string;
    warnings: string[];
    verification: "static_only" | "hybrid_static_llm";
  };
  runtime: {
    engines: string[];
    packages: {
      weight: "light" | "medium" | "heavy";
      hasManifest: boolean;
      pip: string[];
      npm: string[];
      osBlockers: string[];
    };
    accessTier: SkillCardAccessTier;
    credentials: SkillCardCredential[];
    domains: string[];
    sideEffects: SkillCardSideEffect;
    localWritePaths: string[];
  };
  install: {
    readiness: SkillCardInstallReadiness;
    methods: SkillCardInstallMethod[];
    quickStartHints: string[];
  };
  domain: {
    finance: {
      markets: string[];
      assetClasses: string[];
      family: string;
      dataProviders: string[];
      executionRisk: SkillCardExecutionRisk;
    };
  };
}

export interface PackageTextEntry {
  rel: string;
  size: number;
  text: string | null;
}

export interface CompileSkillCardContext {
  objectId: string;
  versionId: string;
  name: string;
  language: string;
  summaryFallback: string;
  tagsFallback?: string[];
  indexedAt: string;
  accessTier: string;
  markets: string[];
  assetClasses: string[];
  family: string;
  installReadiness: SkillCardInstallReadiness;
  installMethods: SkillCardInstallMethod[];
  groundingText?: string;
}

const IGNORE_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", ".clawhub", ".pytest_cache", "dist", "build",
]);
const IGNORE_FILES = new Set(["skill-card.md", "_meta.json", ".DS_Store"]);
const TEXT_EXTS = new Set([
  ".md", ".txt", ".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".bash", ".json", ".toml",
  ".yaml", ".yml", ".env", ".example", ".cfg", ".ini",
]);
const SCRIPT_EXT_RE = /\.(py|js|mjs|cjs|ts|sh|bash|rb|go|r)$/i;
const MANIFEST_RE = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|package\.json|Pipfile|environment\.ya?ml)$/i;

const PY_STDLIB = new Set([
  "abc", "argparse", "array", "ast", "asyncio", "base64", "bisect", "builtins", "calendar", "cmath",
  "collections", "concurrent", "configparser", "contextlib", "copy", "csv", "ctypes", "dataclasses",
  "datetime", "decimal", "difflib", "email", "enum", "errno", "fcntl", "fnmatch", "fractions",
  "functools", "gc", "getopt", "getpass", "glob", "gzip", "hashlib", "heapq", "hmac", "html", "http",
  "importlib", "inspect", "io", "ipaddress", "itertools", "json", "keyword", "linecache", "locale",
  "logging", "lzma", "math", "mimetypes", "multiprocessing", "numbers", "operator", "os", "pathlib",
  "pickle", "pkgutil", "platform", "pprint", "profile", "queue", "random", "re", "readline", "reprlib",
  "secrets", "select", "selectors", "shelve", "shlex", "shutil", "signal", "site", "smtplib", "socket",
  "sqlite3", "ssl", "stat", "statistics", "string", "struct", "subprocess", "sys", "sysconfig",
  "tarfile", "tempfile", "textwrap", "threading", "time", "timeit", "tkinter", "tomllib", "traceback",
  "tracemalloc", "types", "typing", "unicodedata", "unittest", "urllib", "uuid", "venv", "warnings",
  "wave", "weakref", "webbrowser", "xml", "xmlrpc", "zipfile", "zlib", "zoneinfo", "__future__",
]);

const IMPORT_TO_PYPI: Record<string, string> = {
  yaml: "pyyaml",
  bs4: "beautifulsoup4",
  cv2: "opencv-python",
  pil: "pillow",
  PIL: "pillow",
  sklearn: "scikit-learn",
  dotenv: "python-dotenv",
  dateutil: "python-dateutil",
  fitz: "pymupdf",
  duckduckgo_search: "duckduckgo-search",
  talib: "ta-lib",
  Crypto: "pycryptodome",
  OpenSSL: "pyopenssl",
  lxml: "lxml",
};

const OS_BLOCKERS: Record<string, string> = {
  weasyprint: "weasyprint (requires native libpango/libcairo)",
  playwright: "playwright (requires Chromium browser binary)",
  "ta-lib": "ta-lib (requires native libta-lib C library)",
  talib: "ta-lib (requires native libta-lib C library)",
  pyaudio: "pyaudio (requires native portaudio C library)",
  pytesseract: "pytesseract (requires Tesseract OCR binary)",
  pdf2image: "pdf2image (requires poppler binary)",
  pycairo: "pycairo (requires native cairo C library)",
  mysqlclient: "mysqlclient (requires native libmysqlclient)",
};

const HEAVY_PACKAGES = new Set([
  "torch", "tensorflow", "transformers", "scipy", "scikit-learn", "xgboost", "lightgbm",
  "catboost", "playwright", "weasyprint", "ta-lib", "quantlib", "vectorbt", "qlib",
  "opencv-python", "pymupdf", "selenium",
]);

const PLATFORM_HOSTS = new Set([
  "github.com", "raw.githubusercontent.com", "clawhub.ai", "npmjs.com", "pypi.org", "python.org",
  "nodejs.org", "docs.python.org", "example.com", "localhost", "127.0.0.1", "0.0.0.0",
  "agentskills.io", "skillplexity.com", "w3.org", "shields.io", "img.shields.io",
]);

const DOMAIN_TO_PROVIDER: readonly [RegExp, string][] = [
  [/finance\.yahoo\.com|yahoo/i, "Yahoo Finance"],
  [/sec\.gov/i, "SEC EDGAR"],
  [/coingecko\.com/i, "CoinGecko"],
  [/binance\.(?:com|us)/i, "Binance"],
  [/eastmoney\.com/i, "EastMoney"],
  [/gtimg\.cn/i, "Tencent Finance"],
  [/sinajs\.cn|finance\.sina\.com/i, "Sina Finance"],
  [/finviz\.com/i, "Finviz"],
  [/hkexnews\.hk/i, "HKEXnews"],
  [/hyperliquid\.xyz/i, "Hyperliquid"],
  [/tushare\.pro/i, "Tushare Pro"],
  [/financialmodelingprep\.com/i, "Financial Modeling Prep (FMP)"],
  [/polygon\.io/i, "Polygon.io"],
  [/finnhub\.io/i, "Finnhub"],
  [/alphavantage\.co/i, "Alpha Vantage"],
  [/fintel\.io/i, "Fintel"],
  [/stlouisfed\.org/i, "FRED"],
  [/xueqiu\.com/i, "Xueqiu"],
  [/tradingview\.com/i, "TradingView"],
];

const GATED_DOMAIN_TO_ENV_PREFIXES: Record<string, readonly string[]> = {
  "tushare.pro": ["TUSHARE"],
  "financialmodelingprep.com": ["FMP", "FINANCIAL_MODELING_PREP"],
  "polygon.io": ["POLYGON", "MASSIVE"],
  "finnhub.io": ["FINNHUB"],
  "alphavantage.co": ["ALPHA_VANTAGE", "ALPHAVANTAGE"],
  "fintel.io": ["FINTEL"],
  "api.fintel.io": ["FINTEL"],
  "api.stlouisfed.org": ["FRED"],
  "pro-api.coinmarketcap.com": ["CMC", "COINMARKETCAP"],
  "api.tradier.com": ["TRADIER"],
  "api.alpaca.markets": ["ALPACA"],
};

const GATED_DOMAINS = Object.keys(GATED_DOMAIN_TO_ENV_PREFIXES);

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/gu;
const HOST_HOME_PATH_RE = /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/gu;
const SECRET_TOKEN_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{25,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gu;
const UNSAFE_HINT_RE = /(?:`|\$\(|\|\||&&|[;|]|\beval\s|\bcurl\s|\bwget\s)/i;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,120}$/i;
const SAFE_GH_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function sanitizeUtf16(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += input[i];
    }
  }
  return out;
}

export function sanitizeCardText(input: string, maxLen = 240): string {
  return sanitizeUtf16(
    input
      .replace(CTRL_CHARS_RE, " ")
      .replace(HOST_HOME_PATH_RE, "<home>")
      .replace(SECRET_TOKEN_RE, "[REDACTED]")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, maxLen),
  );
}

function sanitizeQuickStartHint(input: string): string | null {
  const cleaned = sanitizeCardText(input, 200);
  if (!cleaned || UNSAFE_HINT_RE.test(cleaned)) return null;
  return cleaned;
}

const ENV_KEY_RE = /\b[A-Z][A-Z0-9_]{2,}(?:_API_KEY|_APIKEY|_TOKEN|_SECRET|_SECRET_KEY|_PASSWORD|_CREDENTIALS?|_USER_AGENT|_IDENTITY)\b/gu;
const PLACEHOLDER_ENV_RE = /^(?:YOUR|MY|THE|EXAMPLE|TEST|DEMO|SAMPLE|REPLACE|INSERT|XXX|FOO|BAR|PASTE|DUMMY)_/u;
const PROVIDED_ENV_KEYS = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "LLM_API_KEY", "GITHUB_TOKEN"]);
const FREE_IDENTITY_ENV_RE = /^(?:SEC_USER_AGENT|EDGAR_IDENTITY|USER_AGENT)$/i;
const DUMMY_ENV_RE = /^(?:none|\(none\)|n\/a|null|unknown|-|no)$/i;

export const SKILL_CARD_SEMANTICS_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    capabilities: { type: "array", items: { type: "string" } },
    limitations: { type: "array", items: { type: "string" } },
    mode: { type: "string", enum: [...SKILL_CARD_MODES] },
    dataInput: { type: "string", enum: [...SKILL_CARD_DATA_INPUTS] },
    implementationQuality: { type: "string", enum: ["real_implementation", "partial_or_hardcoded", "stub_or_mock", "doc_only"] },
    docCodeDriftDetected: { type: "boolean" },
    docCodeDriftNote: { type: "string" },
    credentials: {
      type: "array",
      items: {
        type: "object",
        properties: {
          provider: { type: "string" },
          envVar: { type: "string" },
          authMechanism: { type: "string", enum: [...SKILL_CARD_AUTH_MECHANISMS] },
          accessTier: { type: "string", enum: [...SKILL_CARD_ACCESS_TIERS] },
          required: { type: "boolean" },
          rationale: { type: "string" },
        },
        required: ["provider", "envVar", "authMechanism", "accessTier", "required", "rationale"],
      },
    },
    sideEffects: { type: "string", enum: ["read_only", "local_write", "external_mutation"] },
    executionRisk: { type: "string", enum: ["none", "paper_or_backtest", "live_broker_order"] },
    localWritePaths: { type: "array", items: { type: "string" } },
    quickStartHints: { type: "array", items: { type: "string" } },
  },
  required: [
    "summary",
    "tags",
    "capabilities",
    "limitations",
    "mode",
    "dataInput",
    "implementationQuality",
    "docCodeDriftDetected",
    "docCodeDriftNote",
    "credentials",
    "sideEffects",
    "executionRisk",
    "localWritePaths",
    "quickStartHints",
  ],
} as const;

function parseHostname(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    if (!h || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) || PLATFORM_HOSTS.has(h)) return null;
    return h;
  } catch {
    return null;
  }
}

function countLoc(text: string | null): number {
  if (!text) return 0;
  return text.split("\n").filter((l) => l.trim().length > 0 && !/^\s*(#|\/\/)/.test(l)).length;
}

function scoreEntryScript(script: PackageTextEntry, skillMd: string): number {
  const base = path.basename(script.rel).toLowerCase();
  const stem = base.replace(/\.[^.]+$/, "");
  let score = Math.min(script.size, 15000);
  if (skillMd.includes(script.rel) || skillMd.includes(base)) score += 20000;
  if (/^(cli|main|run|app|index|sq|analyze|analyzer|query|fetch|backtest|strategy|watch|options|news)/.test(stem)) {
    score += 6000;
  }
  if (/(^|\/)(scripts|bin)\//.test(script.rel)) score += 3000;
  if (/(utils?|helpers?|common|config|constants?|types?|format|models?|base|spider|client|parser)/.test(stem)) {
    score -= 8000;
  }
  if (/(test_|_test\.|spec\.|setup\.py$)/.test(base)) score -= 25000;
  return score;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function resolvePackageZipFile(zipKey: string | null | undefined, packagesDirOverride?: string): string | null {
  if (!zipKey) return null;
  const trimmed = zipKey.trim();
  if (!trimmed) return null;
  if (packagesDirOverride) {
    const norm = trimmed.replace(/^(?:data[/\\](?:corpus[/\\])?)?packages[/\\]/, "");
    const candidate = path.isAbsolute(trimmed) ? trimmed : path.join(packagesDirOverride, norm);
    return fs.existsSync(candidate) ? candidate : null;
  }
  const normalized = trimmed.startsWith("packages/") ? `data/corpus/${trimmed}` : trimmed;
  const candidate = resolveStoredZipPath(normalized);
  return fs.existsSync(candidate) ? candidate : null;
}

export function readPackageTextEntriesFromZip(zipPath: string, rootDir = ""): PackageTextEntry[] {
  const buf = new Uint8Array(fs.readFileSync(zipPath));
  const rootNorm = rootDir.replace(/^\/+|\/+$/g, "");
  const entries = unzipSync(buf, {
    filter: (f) => {
      if (f.originalSize === 0 || f.originalSize > 512 * 1024) return false;
      const parts = f.name.split("/");
      if (parts.some((p) => IGNORE_DIRS.has(p))) return false;
      if (IGNORE_FILES.has(parts[parts.length - 1] ?? "")) return false;
      return true;
    },
  });

  const allPaths = Object.keys(entries);
  const out: PackageTextEntry[] = [];
  for (const rawName of allPaths) {
    let rel = rawName.replace(/^\/+/, "");
    if (rootNorm) {
      const idx = rel.toLowerCase().indexOf(`${rootNorm.toLowerCase()}/`);
      if (idx === -1) continue;
      rel = rel.slice(idx + rootNorm.length + 1);
    } else if (allPaths.length > 1) {
      const firstSeg = allPaths[0]?.split("/")[0] ?? "";
      if (firstSeg && allPaths.every((p) => p.startsWith(`${firstSeg}/`))) {
        rel = rel.slice(firstSeg.length + 1);
      }
    }
    if (!rel || rel.endsWith("/")) continue;
    const ext = path.extname(rel).toLowerCase();
    const base = path.basename(rel);
    const isText = TEXT_EXTS.has(ext) || base === "Pipfile" || base === "Makefile";
    const bytes = entries[rawName];
    out.push({
      rel,
      size: bytes.byteLength,
      text: isText ? Buffer.from(bytes).toString("utf8") : null,
    });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function extractStaticFacts(params: {
  name: string;
  language: string;
  skillMd: string;
  entryPath?: string | null;
  fileTreeJson?: string | null;
  accessProfileJson?: string | null;
  zipEntries?: PackageTextEntry[] | null;
}): { staticFacts: SkillCardStaticFacts; promptContext: SkillCardPromptContext } {
  const zipEntries = params.zipEntries && params.zipEntries.length > 0 ? params.zipEntries : null;
  const packageSource: "zip" | "db_metadata_only" = zipEntries ? "zip" : "db_metadata_only";
  const files: PackageTextEntry[] = zipEntries ? [...zipEntries] : [];

  const zipSkillMd =
    (files.find((f) => f.rel === "SKILL.md") ?? files.find((f) => f.rel.endsWith("/SKILL.md")))?.text ?? "";
  const skillMd = zipSkillMd.length >= params.skillMd.length ? zipSkillMd : params.skillMd;
  if (files.length === 0 && skillMd) {
    files.push({
      rel: params.entryPath || "SKILL.md",
      size: Buffer.byteLength(skillMd, "utf8"),
      text: skillMd,
    });
  }

  const fileTreeFromDb = parseJsonSafe<(string | { path?: string; size?: number })[]>(params.fileTreeJson, []);
  const accessProfile = parseJsonSafe<{ pip?: unknown[]; npm?: unknown[]; domains?: unknown[] } | null>(
    params.accessProfileJson,
    null,
  );

  const scripts = files.filter(
    (f) => SCRIPT_EXT_RE.test(f.rel) && !/(^|\/)(test_|tests\/|__init__\.py$)/.test(f.rel),
  );
  const dbScriptPaths = fileTreeFromDb
    .map((f) => (typeof f === "string" ? f : (f.path ?? "")))
    .filter((p) => p.length > 0 && SCRIPT_EXT_RE.test(p) && !/(^|\/)(test_|tests\/|__init__\.py$)/.test(p));
  const effectiveScriptsCount = packageSource === "zip" ? scripts.length : dbScriptPaths.length;

  const manifests = files.filter((f) => MANIFEST_RE.test(f.rel));
  const engines = new Set<string>();
  const scriptPathsForEngines = packageSource === "zip" ? scripts.map((x) => x.rel) : dbScriptPaths;
  for (const s of scriptPathsForEngines) {
    if (/\.py$/i.test(s)) engines.add("python");
    else if (/\.(js|mjs|cjs|ts)$/i.test(s)) engines.add("node");
    else if (/\.(sh|bash)$/i.test(s)) engines.add("bash");
  }

  const pip = new Set<string>(
    (accessProfile?.pip ?? [])
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.toLowerCase()),
  );
  const npm = new Set<string>(
    (accessProfile?.npm ?? []).filter((x): x is string => typeof x === "string" && x.trim().length > 0),
  );

  const localPyModules = new Set<string>(
    files.filter((f) => /\.py$/i.test(f.rel)).map((f) => path.basename(f.rel, ".py")),
  );
  for (const f of files) {
    const parts = f.rel.split("/");
    if (parts.length > 1 && parts[0]) localPyModules.add(parts[0]);
  }

  let hasHashPinnedReqs = false;
  for (const m of manifests) {
    if (!m.text) continue;
    if (/requirement.*\.txt$/i.test(m.rel)) {
      if (/--hash=sha256:/i.test(m.text)) hasHashPinnedReqs = true;
      for (const line of m.text.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#") || t.startsWith("-")) continue;
        const pkg = /^[A-Za-z0-9_.-]+/.exec(t)?.[0];
        if (pkg) pip.add(pkg.toLowerCase());
      }
    } else if (/pyproject\.toml$/i.test(m.rel)) {
      for (const blk of m.text.matchAll(/dependencies\s*=\s*\[([\s\S]*?)\]/g)) {
        for (const q of blk[1].matchAll(/["']([A-Za-z0-9_.-]+)/g)) {
          if (q[1]) pip.add(q[1].toLowerCase());
        }
      }
    } else if (/package\.json$/i.test(m.rel)) {
      try {
        const pkg = JSON.parse(m.text) as Record<string, unknown>;
        for (const k of ["dependencies", "peerDependencies"]) {
          const deps = pkg[k];
          if (deps && typeof deps === "object" && !Array.isArray(deps)) {
            for (const name of Object.keys(deps)) npm.add(name);
          }
        }
      } catch {
      }
    }
  }

  const scriptImports: string[] = [];
  for (const s of scripts) {
    if (!s.text) continue;
    if (/\.py$/i.test(s.rel)) {
      for (const m of s.text.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
        const root = m[1];
        if (!root || PY_STDLIB.has(root) || localPyModules.has(root) || root.startsWith("_")) continue;
        const mapped = (IMPORT_TO_PYPI[root] ?? root).toLowerCase();
        pip.add(mapped);
        scriptImports.push(mapped);
      }
    } else if (/\.(js|mjs|cjs|ts)$/i.test(s.rel)) {
      for (const m of s.text.matchAll(/(?:require\(\s*["']|from\s*["'])([A-Za-z@][^"']+?)["']/g)) {
        const mod = m[1];
        if (
          !mod ||
          mod.startsWith("node:") ||
          mod.startsWith(".") ||
          /^(fs|path|http|https|url|os|crypto|child_process|util|stream|zlib|readline)$/.test(mod)
        ) {
          continue;
        }
        const pkg = mod.startsWith("@") ? mod.split("/").slice(0, 2).join("/") : (mod.split("/")[0] ?? mod);
        npm.add(pkg);
      }
    }
  }

  for (const block of skillMd.matchAll(/```(?:bash|sh|shell|zsh)?\n([\s\S]*?)```/gi)) {
    for (const line of block[1].split("\n")) {
      const m = /(?:pip3?|uv pip)\s+install\s+(.+)/i.exec(line);
      if (!m?.[1]) continue;
      for (const tok of m[1].split(/\s+/)) {
        if (!tok || tok.startsWith("-") || tok.includes("/") || tok.includes("$")) continue;
        const clean = /^[A-Za-z0-9_.-]+/.exec(tok)?.[0]?.toLowerCase();
        if (clean && !["requirements.txt", "editable", "upgrade", "quiet", "user"].includes(clean)) {
          pip.add(clean);
        }
      }
    }
  }

  const osBlockers: string[] = [];
  for (const pkg of [...pip, ...npm]) {
    const hit = OS_BLOCKERS[pkg];
    if (hit && !osBlockers.includes(hit)) osBlockers.push(hit);
  }
  if (/weasyprint|libcairo|libpango/i.test(skillMd) && !osBlockers.some((x) => x.startsWith("weasyprint"))) {
    osBlockers.push(OS_BLOCKERS.weasyprint);
  }

  const codeDomains = new Set<string>();
  const docDomains = new Set<string>(
    (accessProfile?.domains ?? [])
      .filter((d): d is string => typeof d === "string")
      .map((d) => d.toLowerCase())
      .filter((d) => !PLATFORM_HOSTS.has(d)),
  );
  const envMap = new Map<string, { envVar: string; inCode: boolean; hardFail: boolean; snippets: string[] }>();
  const staticWarnings = new Set<string>();
  const localWriteEvidence: string[] = [];
  const brokerOrderEvidence: string[] = [];
  const groundingChunks: string[] = [skillMd];

  for (const f of files) {
    if (!f.text) continue;
    if (f.text !== skillMd) groundingChunks.push(f.text);
    const isCode = SCRIPT_EXT_RE.test(f.rel);
    for (const u of f.text.matchAll(/https?:\/\/[^\s"'`<>)\]}]+/g)) {
      const h = parseHostname(u[0]);
      if (!h) continue;
      if (isCode) codeDomains.add(h);
      else docDomains.add(h);
    }

    if (isCode) {
      if (/(?:os\.system|subprocess\.(?:run|call|check_call|Popen))\([^)]*pip\s+install/i.test(f.text)) {
        staticWarnings.add("self_installs_packages_at_runtime");
      }
      if (/(?:~\/\.openclaw\/|\/Users\/[A-Za-z0-9_.-]+\/|\/home\/[A-Za-z0-9_.-]+\/|C:\\Users\\[^\s"']+)/.test(f.text)) {
        staticWarnings.add("references_hardcoded_local_path");
      }
      for (const line of f.text.split("\n")) {
        if (
          /(?:~\/\.config\/|os\.path\.expanduser\(["']~|homedir\(\)|\.config\/|writeFileSync\(|open\([^)]*["'][wa]["']\))/.test(
            line,
          )
        ) {
          if (localWriteEvidence.length < 4) localWriteEvidence.push(`${f.rel}: ${line.trim().slice(0, 120)}`);
        }
        if (
          /\b(?:place_order|create_order|submit_order|cancel_order|ib_insync|MetaTrader5|mt5\.order_send)\b/i.test(line)
        ) {
          if (brokerOrderEvidence.length < 3) brokerOrderEvidence.push(`${f.rel}: ${line.trim().slice(0, 120)}`);
        }
      }
    }

    for (const line of f.text.split("\n")) {
      for (const m of line.matchAll(ENV_KEY_RE)) {
        const name = m[0];
        if (PROVIDED_ENV_KEYS.has(name) || PLACEHOLDER_ENV_RE.test(name)) continue;
        const entry = envMap.get(name) ?? { envVar: name, inCode: false, hardFail: false, snippets: [] };
        if (isCode) entry.inCode = true;
        const hardRe = new RegExp(
          `os\\.environ\\[\\s*["']${name}["']\\s*\\]|process\\.env\\.${name}\\b(?!\\s*(?:\\?\\?|\\|\\|))`,
        );
        if (hardRe.test(line)) entry.hardFail = true;
        if (entry.snippets.length < 2) entry.snippets.push(`${f.rel}: ${line.trim().slice(0, 130)}`);
        envMap.set(name, entry);
      }
    }
  }

  const hasManifest =
    manifests.length > 0 ||
    fileTreeFromDb.some((f) => MANIFEST_RE.test(typeof f === "string" ? f : (f.path ?? "")));

  if (hasHashPinnedReqs) staticWarnings.add("pinned_hash_requirements_risk");
  if (effectiveScriptsCount > 0 && !hasManifest && scriptImports.length > 0) {
    staticWarnings.add("no_manifest_with_third_party_imports");
  }
  if (packageSource === "db_metadata_only" && effectiveScriptsCount > 0) {
    staticWarnings.add("source_zip_missing_locally");
  }

  const rankedScripts = [...scripts]
    .map((s) => ({ ...s, loc: countLoc(s.text), score: scoreEntryScript(s, skillMd) }))
    .sort((a, b) => b.score - a.score);

  const primaryScript = rankedScripts.at(0) ?? null;
  const secondaryScript = rankedScripts.at(1) ?? null;

  const allDomains = [...new Set([...codeDomains, ...docDomains])].sort();
  const gatedCodeDomains = [...codeDomains].filter((d) =>
    GATED_DOMAINS.some((g) => d === g || d.endsWith(`.${g}`)),
  );
  const dataProviders = new Set<string>();
  for (const d of allDomains) {
    for (const [re, label] of DOMAIN_TO_PROVIDER) {
      if (re.test(d)) dataProviders.add(label);
    }
  }
  if (pip.has("yfinance") || npm.has("yahoo-finance2")) dataProviders.add("Yahoo Finance");
  if (pip.has("akshare")) dataProviders.add("AkShare / EastMoney");
  if (pip.has("edgartools") || pip.has("edgar")) dataProviders.add("SEC EDGAR");
  if (pip.has("tushare")) dataProviders.add("Tushare Pro");

  const envSnippets = [...envMap.values()].sort((a, b) => a.envVar.localeCompare(b.envVar));

  const staticFacts: SkillCardStaticFacts = {
    scannerVersion: SKILL_CARD_SCANNER_VERSION,
    packageSource,
    fileCount: packageSource === "zip" ? files.length : fileTreeFromDb.length,
    scriptsCount: effectiveScriptsCount,
    scriptsSummary:
      packageSource === "zip"
        ? rankedScripts.slice(0, 10).map((s) => `${s.rel} (${s.loc} LOC)`)
        : dbScriptPaths.slice(0, 10),
    hasManifest,
    engines: [...engines].sort(),
    pip: [...pip].sort(),
    npm: [...npm].sort(),
    osBlockers: [...osBlockers].sort(),
    codeDomains: [...codeDomains].sort(),
    docDomains: [...docDomains].sort(),
    gatedCodeDomains: [...gatedCodeDomains].sort(),
    dataProviders: [...dataProviders].sort(),
    envEvidence: envSnippets.map((e) => ({ envVar: e.envVar, inCode: e.inCode, hardFail: e.hardFail })),
    staticWarnings: [...staticWarnings].sort(),
    hasLocalWrites: localWriteEvidence.length > 0,
    hasBrokerOrders: brokerOrderEvidence.length > 0,
  };

  const fileTreePreview =
    packageSource === "zip"
      ? files.slice(0, 25).map((f) => `${f.rel} (${f.size}B)`)
      : fileTreeFromDb.slice(0, 25).map((f) => (typeof f === "string" ? f : `${f.path ?? ""} (${f.size ?? 0}B)`));

  const promptContext: SkillCardPromptContext = {
    name: params.name,
    language: params.language,
    fileTreePreview,
    envSnippets,
    localWriteEvidence,
    brokerOrderEvidence,
    skillMdExcerpt: sanitizeUtf16(skillMd.slice(0, 3500)),
    primaryScript: primaryScript
      ? { rel: primaryScript.rel, loc: primaryScript.loc, excerpt: sanitizeUtf16((primaryScript.text ?? "").slice(0, 2800)) }
      : null,
    secondaryScript: secondaryScript
      ? { rel: secondaryScript.rel, loc: secondaryScript.loc, excerpt: sanitizeUtf16((secondaryScript.text ?? "").slice(0, 1000)) }
      : null,
    groundingText: groundingChunks.join("\n"),
  };

  return { staticFacts, promptContext };
}

export function buildSkillCardPrompt(
  staticFacts: SkillCardStaticFacts,
  ctx: SkillCardPromptContext,
  includeJsonSchemaText: boolean,
): string {
  const evidencePacket = {
    name: ctx.name,
    language: ctx.language,
    packageSource: staticFacts.packageSource,
    scriptsCount: staticFacts.scriptsCount,
    scriptsSummary: staticFacts.scriptsSummary,
    hasManifest: staticFacts.hasManifest,
    engines: staticFacts.engines,
    pip: staticFacts.pip,
    npm: staticFacts.npm,
    osBlockers: staticFacts.osBlockers,
    codeDomains: staticFacts.codeDomains,
    gatedCodeDomains: staticFacts.gatedCodeDomains,
    dataProviders: staticFacts.dataProviders,
    candidateEnvVars: ctx.envSnippets,
    staticWarnings: staticFacts.staticWarnings,
    localWriteEvidence: ctx.localWriteEvidence,
    brokerOrderEvidence: ctx.brokerOrderEvidence,
    fileTree: ctx.fileTreePreview,
  };

  const lines = [
    `You are an offline static-verification analyst generating a factual skill-card@1 semantic profile (semantics_version=${SKILL_CARD_SEMANTICS_VERSION}).`,
    "STRICT RULES:",
    "1. LANGUAGE: Write `summary` in the skill's primary language (`language`, under 200 chars, factual, no marketing fluff). Write ALL other technical fields (`capabilities`, `limitations`, `docCodeDriftNote`, `credentials[].rationale`) in concise, uniform ENGLISH.",
    "2. MODE: Use `runnable_script` if scriptsCount > 0; `mcp_server` if the skill configures/wraps an MCP server; `library_wrapper` if scriptsCount == 0 AND SKILL.md teaches calling a specific pip/npm/npx library or external CLI tool; `prompt_guide` ONLY for pure methodology/workflow prompts.",
    "3. DATA INPUT: Use `built_in_fetcher` ONLY if the skill fetches live/remote market data over HTTP/API/MCP/library. Reading a pre-existing local SQLite database or user-supplied CSV/OHLCV file is `requires_user_data` (NOT `built_in_fetcher`). Use `hybrid` if it both fetches remote data AND processes user-supplied files/portfolios. Use `none` for pure methodology/formula prompts with no external fetch and no user file input.",
    "4. DOC-VS-CODE DRIFT & QUALITY: Whenever scriptsCount > 0 and script code is shown, actively compare SKILL.md claims against ACTUAL script code and fileTree! Set `docCodeDriftDetected=true` and explain concisely in `docCodeDriftNote` + `limitations` if SKILL.md promises markets/scripts/modules missing from the package, if the script is a mock/echo stub, or if it hardcodes a private local path/DB. Use `stub_or_mock` for mock/echo placeholders, `partial_or_hardcoded` for hardcoded local DBs or missing promised features/scripts, and `real_implementation` when code matches docs. If scriptsCount == 0, set `implementationQuality='doc_only'` and `docCodeDriftDetected=false`.",
    "5. CREDENTIALS (ZERO HALLUCINATION): ONLY evaluate credentials explicitly present in `candidateEnvVars`, `gatedCodeDomains`, or `SKILL.md`. Emit ONE entry per single env var name (NEVER join multiple names with `/` or use wildcards `*`). Set `authMechanism='env_var'` for environment variables, `'file_or_cookie'` for token files or browser cookies (with `envVar=''`), or `'oauth_or_cli'` for CLI login flows. If NO credentials/tokens/headers are mentioned anywhere in the skill, return `credentials: []`. NEVER emit placeholder values like 'none' or invent env vars.",
    "6. EXECUTION RISK: Use `live_broker_order` ONLY if the skill submits real brokerage/exchange orders; `paper_or_backtest` ONLY for simulated trading, strategy backtesting, or paper-order execution engines (NEVER for pure quote lookup, technical indicators, valuation, or research reports — those are `none`).",
    "7. QUICK START: Return 0-2 clean runnable CLI commands normalized relative to the skill root (strip `.cursor/skills/<slug>/` prefixes).",
  ];

  if (includeJsonSchemaText) {
    lines.push(
      "",
      "Return ONLY one raw valid JSON object (NO markdown fences, NO extra prose) containing ALL 14 required keys:",
      JSON.stringify({
        summary: "string (<200 chars)",
        tags: ["string"],
        capabilities: ["string (English)"],
        limitations: ["string (English)"],
        mode: "runnable_script | library_wrapper | prompt_guide | mcp_server",
        dataInput: "built_in_fetcher | requires_user_data | hybrid | none",
        implementationQuality: "real_implementation | partial_or_hardcoded | stub_or_mock | doc_only",
        docCodeDriftDetected: false,
        docCodeDriftNote: "string (English, empty if false)",
        credentials: [
          {
            provider: "string",
            envVar: "string (single env var name, or empty string for file_or_cookie/oauth_or_cli)",
            authMechanism: "env_var | file_or_cookie | oauth_or_cli",
            accessTier: "free | free_with_key | freemium | paid",
            required: true,
            rationale: "string (English)",
          },
        ],
        sideEffects: "read_only | local_write | external_mutation",
        executionRisk: "none | paper_or_backtest | live_broker_order",
        localWritePaths: ["string"],
        quickStartHints: ["string"],
      }),
    );
  }

  lines.push(
    "",
    "=== STATIC EVIDENCE JSON ===",
    JSON.stringify(evidencePacket, null, 2),
    "",
    "=== SKILL.md EXCERPT ===",
    ctx.skillMdExcerpt,
    "",
    ctx.primaryScript
      ? `=== PRIMARY SCRIPT (${ctx.primaryScript.rel}, ${ctx.primaryScript.loc} LOC) ===\n${ctx.primaryScript.excerpt}`
      : "=== PRIMARY SCRIPT: NONE ===",
  );

  if (ctx.secondaryScript) {
    lines.push(
      "",
      `=== SECONDARY SCRIPT (${ctx.secondaryScript.rel}, ${ctx.secondaryScript.loc} LOC) ===\n${ctx.secondaryScript.excerpt}`,
    );
  }

  return sanitizeUtf16(lines.join("\n"));
}

function asStringArray(val: unknown, maxLen = 10, maxChars = 240): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => sanitizeCardText(x, maxChars))
    .filter((x) => x.length > 0)
    .slice(0, maxLen);
}

export function validateSkillCardSemantics(raw: unknown): {
  ok: true;
  semantics: SkillCardLlmSemantics;
} | {
  ok: false;
  issues: string[];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: ["not_an_object"] };
  }
  const obj = raw as Record<string, unknown>;
  const issues: string[] = [];
  for (const key of SKILL_CARD_SEMANTICS_SCHEMA.required) {
    if (!(key in obj)) issues.push(`missing:${key}`);
  }
  if (!SKILL_CARD_MODES.includes(obj.mode as SkillCardMode)) issues.push(`bad_enum:mode=${String(obj.mode)}`);
  if (!SKILL_CARD_DATA_INPUTS.includes(obj.dataInput as SkillCardDataInput)) {
    issues.push(`bad_enum:dataInput=${String(obj.dataInput)}`);
  }
  if (!SKILL_CARD_IMPL_QUALITIES.includes(obj.implementationQuality as SkillCardImplQuality)) {
    issues.push(`bad_enum:implementationQuality=${String(obj.implementationQuality)}`);
  }
  if (!SKILL_CARD_SIDE_EFFECTS.includes(obj.sideEffects as SkillCardSideEffect)) {
    issues.push(`bad_enum:sideEffects=${String(obj.sideEffects)}`);
  }
  if (!SKILL_CARD_EXECUTION_RISKS.includes(obj.executionRisk as SkillCardExecutionRisk)) {
    issues.push(`bad_enum:executionRisk=${String(obj.executionRisk)}`);
  }
  if (typeof obj.docCodeDriftDetected !== "boolean") issues.push("bad_type:docCodeDriftDetected");
  if (!Array.isArray(obj.credentials)) issues.push("bad_type:credentials");

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const credentials: LlmCredentialAssessment[] = [];
  for (const item of obj.credentials as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const c = item as Record<string, unknown>;
    const mech = SKILL_CARD_AUTH_MECHANISMS.includes(c.authMechanism as SkillCardAuthMechanism)
      ? (c.authMechanism as SkillCardAuthMechanism)
      : "env_var";
    const rawTier = c.accessTier ?? c.pricing;
    const accessTier = SKILL_CARD_ACCESS_TIERS.includes(rawTier as SkillCardAccessTier)
      ? (rawTier as SkillCardAccessTier)
      : "free_with_key";
    const envVarRaw = typeof c.envVar === "string" ? c.envVar.trim() : "";
    credentials.push({
      provider: typeof c.provider === "string" && c.provider.trim() ? c.provider.trim().slice(0, 80) : "Third-Party Service",
      envVar: envVarRaw.length > 0 ? envVarRaw.slice(0, 120) : null,
      authMechanism: mech,
      accessTier,
      required: Boolean(c.required),
      rationale: typeof c.rationale === "string" ? c.rationale.trim().slice(0, 240) : "",
    });
  }

  return {
    ok: true,
    semantics: {
      semanticsVersion: SKILL_CARD_SEMANTICS_VERSION,
      summary: typeof obj.summary === "string" ? sanitizeCardText(obj.summary, 400) : "",
      tags: asStringArray(obj.tags, 8, 40).map((t) => t.replace(/^#+/, "")),
      capabilities: asStringArray(obj.capabilities, 6, 200),
      limitations: asStringArray(obj.limitations, 6, 240),
      mode: obj.mode as SkillCardMode,
      dataInput: obj.dataInput as SkillCardDataInput,
      implementationQuality: obj.implementationQuality as SkillCardImplQuality,
      docCodeDriftDetected: Boolean(obj.docCodeDriftDetected),
      docCodeDriftNote: typeof obj.docCodeDriftNote === "string" ? sanitizeCardText(obj.docCodeDriftNote, 320) : "",
      credentials: credentials.map((c) => ({
        ...c,
        provider: sanitizeCardText(c.provider, 80) || "Third-Party Service",
        rationale: sanitizeCardText(c.rationale, 240),
      })),
      sideEffects: obj.sideEffects as SkillCardSideEffect,
      executionRisk: obj.executionRisk as SkillCardExecutionRisk,
      localWritePaths: asStringArray(obj.localWritePaths, 8, 160),
      quickStartHints: asStringArray(obj.quickStartHints, 4, 200)
        .map((h) => sanitizeQuickStartHint(h))
        .filter((h): h is string => h !== null)
        .slice(0, 2),
    },
  };
}

function normalizeAccessTier(raw: string): SkillCardAccessTier {
  if (SKILL_CARD_ACCESS_TIERS.includes(raw as SkillCardAccessTier)) return raw as SkillCardAccessTier;
  return "free";
}

function computePackageWeight(pip: readonly string[], npm: readonly string[], osBlockers: readonly string[]): "light" | "medium" | "heavy" {
  if (osBlockers.length > 0) return "heavy";
  const all = [...pip, ...npm];
  if (all.some((p) => HEAVY_PACKAGES.has(p.toLowerCase()))) return "heavy";
  if (all.length >= 6) return "medium";
  return "light";
}

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function groundCredentials(
  staticFacts: SkillCardStaticFacts,
  llm: SkillCardLlmSemantics | null,
  groundingText: string,
): SkillCardCredential[] {
  if (!llm) {
    return staticFacts.envEvidence.map((e) => ({
      provider: FREE_IDENTITY_ENV_RE.test(e.envVar) ? "SEC EDGAR" : "Third-Party Service",
      envVar: e.envVar,
      authMechanism: "env_var",
      accessTier: FREE_IDENTITY_ENV_RE.test(e.envVar) ? "free" : "free_with_key",
      required: e.hardFail,
      rationale: e.hardFail ? "Referenced as required environment variable in code." : "Referenced in skill files.",
      evidenceSource: "static_only",
    }));
  }

  const knownEnvSet = new Set(staticFacts.envEvidence.map((e) => e.envVar.toUpperCase()));
  const allowedGatedPrefixes = new Set<string>();
  for (const domain of staticFacts.gatedCodeDomains) {
    for (const [gatedHost, prefixes] of Object.entries(GATED_DOMAIN_TO_ENV_PREFIXES)) {
      if (domain === gatedHost || domain.endsWith(`.${gatedHost}`)) {
        for (const p of prefixes) allowedGatedPrefixes.add(p);
      }
    }
  }
  const out: SkillCardCredential[] = [];
  const seen = new Set<string>();

  for (const c of llm.credentials) {
    if (c.authMechanism === "file_or_cookie" || c.authMechanism === "oauth_or_cli") {
      const providerKey = `${c.authMechanism}:${c.provider.toLowerCase()}`;
      if (seen.has(providerKey)) continue;
      const providerStem = c.provider.split(/[(\s]/)[0]?.trim() ?? "";
      const grounded =
        groundingText.length > 0 &&
        providerStem.length >= 3 &&
        new RegExp(`\\b${escapeRegex(providerStem)}`, "i").test(groundingText);
      if (!grounded) continue;
      seen.add(providerKey);
      out.push({
        provider: sanitizeCardText(c.provider, 80) || "Third-Party Service",
        envVar: c.envVar && !DUMMY_ENV_RE.test(c.envVar) ? sanitizeCardText(c.envVar, 120) : null,
        authMechanism: c.authMechanism,
        accessTier: c.accessTier,
        required: c.required,
        rationale: sanitizeCardText(c.rationale, 240),
        evidenceSource: "doc_auth+llm_verified",
      });
      continue;
    }

    const rawVar = (c.envVar ?? "").trim();
    if (!rawVar || DUMMY_ENV_RE.test(rawVar)) continue;
    const tokens = rawVar
      .split(/\s*[/,|]\s*/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && !DUMMY_ENV_RE.test(t));

    for (const tok of tokens) {
      if (!/^[A-Za-z][A-Za-z0-9_]{1,80}\*?$/.test(tok)) continue;
      const upper = tok.toUpperCase();
      if (seen.has(`env:${upper}`)) continue;
      const isWildcard = tok.endsWith("*");
      const prefix = isWildcard ? tok.slice(0, -1) : tok;
      const verbatimMatch =
        knownEnvSet.has(upper) ||
        (groundingText.length > 0 &&
          (isWildcard
            ? prefix.length >= 3 && new RegExp(`\\b${escapeRegex(prefix)}[A-Z0-9_]*`, "i").test(groundingText)
            : new RegExp(`\\b${escapeRegex(tok)}\\b`, "i").test(groundingText)));
      const matchesGatedDomainPrefix = [...allowedGatedPrefixes].some((gp) => {
        const prefixMatchesTok = upper === gp || upper.startsWith(`${gp}_`);
        if (!prefixMatchesTok) return false;
        const alreadyHaveRealStaticVarForPrefix = [...knownEnvSet].some(
          (k) => k === gp || k.startsWith(`${gp}_`),
        );
        return !alreadyHaveRealStaticVarForPrefix;
      });
      if (!verbatimMatch && !matchesGatedDomainPrefix) continue;

      seen.add(`env:${upper}`);
      const isFreeHeader = FREE_IDENTITY_ENV_RE.test(tok);
      out.push({
        provider: sanitizeCardText(c.provider, 80) || "Third-Party Service",
        envVar: tok,
        authMechanism: "env_var",
        accessTier: isFreeHeader ? "free" : c.accessTier,
        required: c.required,
        rationale: sanitizeCardText(c.rationale, 240),
        evidenceSource: verbatimMatch ? "static_text+llm_verified" : "gated_domain+llm_verified",
      });
    }
  }

  return out;
}

export function compileSkillCardV1(
  staticFacts: SkillCardStaticFacts,
  llm: SkillCardLlmSemantics | null,
  ctx: CompileSkillCardContext,
): SkillCardV1 {
  const groundingText = ctx.groundingText ?? "";
  const credentials = groundCredentials(staticFacts, llm, groundingText);

  const hasCodeToCompare = staticFacts.scriptsCount > 0 && staticFacts.packageSource === "zip";
  const uninspectedScripts = staticFacts.scriptsCount > 0 && (!hasCodeToCompare || !llm);
  const docCodeDriftDetected = hasCodeToCompare && llm ? llm.docCodeDriftDetected : false;
  const docCodeDriftNote = docCodeDriftDetected && llm ? sanitizeCardText(llm.docCodeDriftNote, 320) : "";

  const implQuality: SkillCardImplQuality =
    staticFacts.scriptsCount === 0
      ? "doc_only"
      : uninspectedScripts
        ? "unverified"
        : llm
          ? llm.implementationQuality
          : "unverified";

  const warnings = new Set<string>(staticFacts.staticWarnings);
  if (implQuality === "stub_or_mock" && hasCodeToCompare) warnings.add("stub_or_mock_script");
  if (docCodeDriftDetected) warnings.add("doc_code_mismatch");

  const hasMatchingInstall =
    ctx.installMethods.length === 0 || ctx.installMethods.some((m) => m.matchesPrimaryVersion);
  if (!hasMatchingInstall) warnings.add("mirror_missing_scripts");

  const completenessStatus: SkillCardCompletenessStatus =
    staticFacts.scriptsCount === 0
      ? "doc_only"
      : !hasMatchingInstall
        ? "mirror_mismatch"
        : implQuality === "stub_or_mock" && hasCodeToCompare
          ? "possible_stub"
          : !staticFacts.hasManifest &&
              staticFacts.pip.length === 0 &&
              staticFacts.npm.length === 0 &&
              !staticFacts.engines.includes("bash")
            ? "no_manifest_deps_unverified"
            : "complete";

  const sideEffects: SkillCardSideEffect = staticFacts.hasBrokerOrders
    ? "external_mutation"
    : uninspectedScripts
      ? staticFacts.hasLocalWrites
        ? "local_write"
        : "unverified"
      : llm?.sideEffects === "external_mutation"
        ? "external_mutation"
        : llm?.sideEffects === "local_write" || staticFacts.hasLocalWrites
          ? "local_write"
          : "read_only";

  const executionRisk: SkillCardExecutionRisk = staticFacts.hasBrokerOrders
    ? "live_broker_order"
    : uninspectedScripts
      ? "unverified"
      : llm
        ? llm.executionRisk
        : "none";

  const mode: SkillCardMode = llm
    ? llm.mode
    : staticFacts.scriptsCount > 0
      ? "runnable_script"
      : staticFacts.pip.length > 0 || staticFacts.npm.length > 0
        ? "library_wrapper"
        : "prompt_guide";

  const dataInput: SkillCardDataInput = llm
    ? llm.dataInput
    : staticFacts.codeDomains.length > 0 || staticFacts.dataProviders.length > 0
      ? "built_in_fetcher"
      : "none";

  return {
    schemaVersion: SKILL_CARD_SCHEMA_VERSION,
    objectId: ctx.objectId,
    versionId: ctx.versionId,
    name: ctx.name,
    language: ctx.language || "en",
    indexedAt: ctx.indexedAt,
    purpose: {
      summary: sanitizeCardText(llm?.summary || ctx.summaryFallback, 400),
      capabilities: (llm?.capabilities ?? []).map((x) => sanitizeCardText(x, 200)).filter(Boolean),
      limitations: (llm?.limitations ?? []).map((x) => sanitizeCardText(x, 240)).filter(Boolean),
      mode,
      dataInput,
      tags: llm && llm.tags.length > 0 ? llm.tags : (ctx.tagsFallback ?? []),
    },
    completeness: {
      status: completenessStatus,
      scriptsCount: staticFacts.scriptsCount,
      hasManifest: staticFacts.hasManifest,
      packageSource: staticFacts.packageSource,
      implementationQuality: implQuality,
      docCodeDriftDetected,
      docCodeDriftNote,
      warnings: [...warnings].sort(),
      verification: llm ? "hybrid_static_llm" : "static_only",
    },
    runtime: {
      engines: staticFacts.engines,
      packages: {
        weight: computePackageWeight(staticFacts.pip, staticFacts.npm, staticFacts.osBlockers),
        hasManifest: staticFacts.hasManifest,
        pip: staticFacts.pip,
        npm: staticFacts.npm,
        osBlockers: staticFacts.osBlockers,
      },
      accessTier: normalizeAccessTier(ctx.accessTier),
      credentials,
      domains: staticFacts.codeDomains,
      sideEffects,
      localWritePaths: (llm?.localWritePaths ?? []).map((p) => sanitizeCardText(p, 160)).filter(Boolean),
    },
    install: {
      readiness: ctx.installReadiness,
      methods: ctx.installMethods,
      quickStartHints: (llm?.quickStartHints ?? [])
        .map((h) => sanitizeQuickStartHint(h))
        .filter((h): h is string => h !== null)
        .slice(0, 2),
    },
    domain: {
      finance: {
        markets: ctx.markets,
        assetClasses: ctx.assetClasses,
        family: ctx.family || "Neutral",
        dataProviders: staticFacts.dataProviders,
        executionRisk,
      },
    },
  };
}

export interface SourceInstallInput {
  versionId: string | null;
  platform: string;
  url: string;
  rawId?: string | null;
}

function isSafeClawhubSlug(candidate: string): boolean {
  return SAFE_SLUG_RE.test(candidate) && !candidate.includes("..") && !candidate.startsWith("-");
}

function extractClawhubSlug(url: string, rawId?: string | null): string | null {
  const candidates = [url, rawId ?? ""];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isSafeClawhubSlug(trimmed)) return trimmed;
    try {
      const u = new URL(trimmed);
      if (/clawhub\.ai$/i.test(u.hostname)) {
        const segs = u.pathname.split("/").filter(Boolean);
        let picked: string | null = null;
        if (segs.length >= 2 && segs[0] === "skills") picked = segs[1] ?? null;
        else if (segs.length >= 1) picked = segs[segs.length - 1] ?? null;
        if (picked && isSafeClawhubSlug(picked)) return picked;
      }
    } catch {
    }
  }
  return null;
}

function extractGithubCloneUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/^(?:www\.)?github\.com$/i.test(u.hostname)) return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length < 2) return null;
    const owner = segs[0] ?? "";
    const repo = (segs[1] ?? "").replace(/\.git$/i, "");
    if (!SAFE_GH_SEG_RE.test(owner) || !SAFE_GH_SEG_RE.test(repo) || owner.includes("..") || repo.includes("..")) {
      return null;
    }
    return `https://github.com/${owner}/${repo}.git`;
  } catch {
    return null;
  }
}

export function deriveInstallSummaryFromSources(
  sources: readonly SourceInstallInput[],
  primaryVersionId: string,
): { readiness: SkillCardInstallReadiness; methods: SkillCardInstallMethod[] } {
  const methods: SkillCardInstallMethod[] = [];
  const seen = new Set<string>();

  for (const src of sources) {
    const platform = src.platform.toLowerCase();
    const matchesPrimary = src.versionId === primaryVersionId;
    if (platform === "github") {
      const cloneUrl = extractGithubCloneUrl(src.url);
      const key = `github:${cloneUrl ?? src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      methods.push({
        source: "github",
        matchesPrimaryVersion: matchesPrimary,
        command: cloneUrl ? `git clone --depth 1 ${cloneUrl}` : null,
        sourceUrl: src.url,
      });
    } else if (platform === "clawhub") {
      const slug = extractClawhubSlug(src.url, src.rawId);
      const key = `clawhub:${slug ?? src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      methods.push({
        source: "clawhub",
        matchesPrimaryVersion: matchesPrimary,
        command: slug ? `npx -y clawhub@latest install ${slug} --workdir . --no-input` : null,
        sourceUrl: src.url,
      });
    } else if (platform === "skillhub") {
      const key = `skillhub:${src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      methods.push({
        source: "skillhub",
        matchesPrimaryVersion: matchesPrimary,
        command: null,
        sourceUrl: src.url,
        cliBootstrap: "skillhub CLI required; see upstream sourceUrl for installation instructions",
      });
    } else {
      const key = `${platform}:${src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      methods.push({
        source: platform,
        matchesPrimaryVersion: matchesPrimary,
        command: null,
        sourceUrl: src.url,
      });
    }
  }

  methods.sort((a, b) => {
    const score = (m: SkillCardInstallMethod): number => {
      let s = m.matchesPrimaryVersion ? 100 : 0;
      if (m.source === "clawhub" && m.command) s += 30;
      else if (m.source === "github" && m.command) s += 25;
      else if (m.command) s += 15;
      return s;
    };
    return score(b) - score(a);
  });

  const matchingWithCmd = methods.filter((m) => m.matchesPrimaryVersion && m.command);
  const anyWithCmd = methods.filter((m) => m.command);
  let readiness: SkillCardInstallReadiness = "unavailable";
  if (matchingWithCmd.some((m) => m.source === "github")) readiness = "direct_git";
  else if (matchingWithCmd.some((m) => m.source === "clawhub")) readiness = "npx_zero_install";
  else if (anyWithCmd.some((m) => m.source === "github")) readiness = "direct_git";
  else if (anyWithCmd.some((m) => m.source === "clawhub")) readiness = "npx_zero_install";
  else if (methods.some((m) => m.cliBootstrap)) readiness = "needs_cli_bootstrap";

  return { readiness, methods: methods.slice(0, 4) };
}

export function renderMiniSkillCardMarkdown(card: SkillCardV1): string {
  const lines: string[] = [
    `# ${card.name} (\`${card.objectId}\`) — \`${card.completeness.status}\` · \`${card.runtime.accessTier}\` · \`${card.install.readiness}\``,
    "",
    "## Purpose",
    `- **Summary**: ${card.purpose.summary}`,
    `- **Mode / Data**: \`${card.purpose.mode}\` · \`${card.purpose.dataInput}\` · Finance: \`${card.domain.finance.markets.join(", ") || "GLOBAL"}\` (\`${card.domain.finance.assetClasses.join(", ") || "general"}\`)`,
    `- **Providers**: ${card.domain.finance.dataProviders.join(", ") || "None"}`,
  ];

  if (card.purpose.capabilities.length > 0) {
    lines.push("- **Capabilities**:", ...card.purpose.capabilities.map((c) => `  - ${c}`));
  }
  if (card.purpose.limitations.length > 0) {
    lines.push("- **Limitations**:", ...card.purpose.limitations.map((l) => `  - ${l}`));
  }

  lines.push(
    "",
    "## Completeness & Caveats",
    `- **Status**: \`${card.completeness.status}\` (${card.completeness.scriptsCount} scripts, manifest: ${card.completeness.hasManifest ? "yes" : "no"}, quality: \`${card.completeness.implementationQuality}\`, verified via \`${card.completeness.verification}\`)`,
    `- **Warnings**: ${card.completeness.warnings.join(", ") || "None"}`,
  );
  if (card.completeness.docCodeDriftDetected && card.completeness.docCodeDriftNote) {
    lines.push(`- **Doc-Code Drift**: ${card.completeness.docCodeDriftNote}`);
  }

  const credLine =
    card.runtime.credentials.length > 0
      ? card.runtime.credentials
          .map((c) => {
            const varPart = c.envVar ? `\`${c.envVar}\`` : c.authMechanism;
            return `${c.provider} (${varPart}, ${c.required ? "REQUIRED" : "optional"}, ${c.accessTier})`;
          })
          .join("; ")
      : `None required (\`${card.runtime.accessTier}\`)`;

  const pkgs = [...card.runtime.packages.pip, ...card.runtime.packages.npm];
  lines.push(
    "",
    "## Runtime & Credentials",
    `- **Engines**: ${card.runtime.engines.join(", ") || "none"} | **Packages (\`${card.runtime.packages.weight}\`)**: ${pkgs.join(", ") || "none"} | **OS Blockers**: ${card.runtime.packages.osBlockers.join("; ") || "None"}`,
    `- **Credentials**: ${credLine}`,
    `- **Side Effects**: \`${card.runtime.sideEffects}\`${card.runtime.localWritePaths.length > 0 ? ` (${card.runtime.localWritePaths.join(", ")})` : ""} | **Execution Risk**: \`${card.domain.finance.executionRisk}\``,
    "",
    "## Install & Quick Start",
  );

  if (card.install.methods.length > 0) {
    for (const m of card.install.methods.slice(0, 2)) {
      const parity = m.matchesPrimaryVersion ? "matches indexed version" : "version mismatch";
      if (m.command) {
        lines.push(`- **${m.source}** (${parity}): \`${m.command}\``);
      } else if (m.sourceUrl) {
        lines.push(`- **${m.source}** (${parity}, link-only): ${m.sourceUrl}`);
      }
      if (m.cliBootstrap) {
        lines.push(`  - Bootstrap: \`${m.cliBootstrap}\``);
      }
    }
  } else {
    lines.push("- **Install**: No verified install command available");
  }

  if (card.install.quickStartHints.length > 0) {
    lines.push("- **Quick Start**:", ...card.install.quickStartHints.map((h) => `  - \`${h}\``));
  }

  return sanitizeUtf16(lines.join("\n"));
}
