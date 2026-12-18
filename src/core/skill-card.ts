import * as fs from "node:fs";
import * as path from "node:path";
import { clauseForIndex, FALLBACK_ENV_EXPR_RE, isFallbackEnvOccurrence } from "../access/scanner.js";
import { decodeEscapedUnicode } from "../parser/formats/generic.js";
import { packagesDirPath } from "../crawlers/package-store.js";
import {
  cleanArchiveRelPath,
  detectArchiveWrapper,
  EXCLUDE_DIRS,
  hashEntries,
  isKept,
  MAX_FILE_BYTES,
  MAX_TOTAL_DECOMPRESSED,
  streamingUnzipBounded,
} from "../crawlers/package.js";

export const SKILL_CARD_SCHEMA_VERSION = "skill-card@1";
export const SKILL_CARD_SCANNER_VERSION = "access-scanner@5.4";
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

export const SKILL_CARD_EVIDENCE_SOURCES = [
  "static_text+llm_verified",
  "gated_domain+llm_verified",
  "doc_auth+llm_verified",
  "static_only",
] as const;
export type SkillCardEvidenceSource = (typeof SKILL_CARD_EVIDENCE_SOURCES)[number];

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
  knownScriptPaths?: string[];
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
  hasExternalMutations?: boolean;
  hasDocTradeSignal?: boolean;
  hasDocMutationSignal?: boolean;
  hasDocLocalWrites?: boolean;
  hasDocUserDataCue?: boolean;
  hasDocFetcherCue?: boolean;
  hasLibraryWrapperCue?: boolean;
  hasMcpServerCue?: boolean;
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
  ...EXCLUDE_DIRS,
  ".clawhub",
  ".pytest_cache",
]);
const IGNORE_FILES = new Set(["skill-card.md", "_meta.json", ".DS_Store"]);
const TEXT_EXTS = new Set([
  ".md", ".txt", ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".sh", ".bash", ".json", ".toml",
  ".yaml", ".yml", ".env", ".example", ".cfg", ".ini",
]);
const SCRIPT_EXT_RE = /\.(py|js|mjs|cjs|ts|tsx|jsx|sh|bash|rb|go|r)$/i;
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
  metatrader5: "MetaTrader5 (requires Windows-only MetaTrader 5 terminal)",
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
const HOST_HOME_PATH_RE = /(?:\/Users\/[^\s"'`<>\\/]+|\/home\/[^\s"'`<>\\/]+|[A-Za-z]:[\\/]Users[\\/][^\s"'`<>\\/]+)/gu;
const SECRET_TOKEN_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{25,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gu;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,120}$/i;
const SAFE_GH_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const DANGEROUS_HINT_COMMANDS = new Set([
  "eval", "exec", "curl", "wget", "rm", "rmdir", "sudo", "su", "chmod", "chown",
  "shutdown", "reboot", "halt", "poweroff", "mkfs", "dd", "kill", "pkill",
  "powershell", "pwsh", "nc", "netcat", "source", ".",
]);
const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "csh", "tcsh"]);
const PYTHON_BINARY_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py)$/i;
const NODE_BINARY_RE = /^(?:node(?:js)?|bun|deno|tsx|ts-node)(?:\d+(?:\.\d+)*)?$/i;
const EVAL_FLAG_BINARY_RE = /^(?:ruby|perl)(?:\d+(?:\.\d+)*)?$/i;

function tokenizeShellHint(input: string): string[] | null {
  if (/[\\`$;|&><()\r\n\0]/.test(input)) return null;
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

function hasUnsafePathToken(tok: string): boolean {
  const candidate = tok.includes("=") && tok.startsWith("-") ? tok.slice(tok.indexOf("=") + 1) : tok;
  if (/^[a-z]+:\/\//i.test(candidate)) return false;
  const norm = candidate.replace(/\\/g, "/");
  return (
    norm === "~" ||
    norm.startsWith("~/") ||
    norm.startsWith("/") ||
    norm.split("/").some((seg) => seg === "..")
  );
}

function hasUnsafeShellTokenUsage(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (hasUnsafePathToken(tok)) return true;
    if (/^[a-z]+:\/\//i.test(tok) || tok.startsWith("-")) continue;
    const baseRaw = path.posix.basename(tok.replace(/\\/g, "/")).toLowerCase();
    const atIdx = baseRaw.lastIndexOf("@");
    const base = atIdx > 0 ? baseRaw.slice(0, atIdx) : baseRaw;
    if (DANGEROUS_HINT_COMMANDS.has(base)) return true;
    const isShell = SHELL_BINARIES.has(base) || base === "npx" || base === "bunx";
    const isPython = PYTHON_BINARY_RE.test(base);
    const isNode = NODE_BINARY_RE.test(base);
    const isEvalBin = EVAL_FLAG_BINARY_RE.test(base);
    if (isShell || isPython || isNode || isEvalBin) {
      for (let j = i + 1; j < tokens.length; j += 1) {
        const arg = tokens[j];
        if (arg === "--") break;
        if (
          isShell &&
          (/^-[A-Za-z]*c/i.test(arg) ||
            arg === "--command" ||
            arg.startsWith("--command=") ||
            arg === "--call" ||
            arg.startsWith("--call="))
        ) {
          return true;
        }
        if (isPython && /^-[A-Za-z]*c/i.test(arg)) return true;
        if (
          isNode &&
          (/^-[A-Za-z]*[ep]/i.test(arg) ||
            arg === "--eval" ||
            arg.startsWith("--eval=") ||
            arg === "--print" ||
            arg.startsWith("--print="))
        ) {
          return true;
        }
        if (isEvalBin && (/^-[A-Za-z]*e/i.test(arg) || arg === "--eval" || arg.startsWith("--eval="))) return true;
      }
    }
  }
  return false;
}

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

export function sanitizeQuickStartHint(input: string): string | null {
  if (!input || /[\r\n\0]/.test(input)) return null;
  const cleaned = sanitizeCardText(input, 200);
  if (!cleaned) return null;
  const tokens = tokenizeShellHint(cleaned);
  if (!tokens || hasUnsafeShellTokenUsage(tokens)) return null;
  return cleaned;
}

const ENV_KEY_RE = /\b(?:[A-Z][A-Z0-9_]+(?:_API_KEY|_APIKEY|_TOKEN|_SECRET|_SECRET_KEY|_PASSWORD|_CREDENTIALS?|_USER_AGENT|_IDENTITY)|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN)\b/gu;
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
  if (!trimmed || trimmed.includes("\0") || path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return null;
  }
  const normalizedSlashes = trimmed.replace(/\\/g, "/");
  const norm = normalizedSlashes.replace(/^(?:data\/(?:corpus\/)?)?packages\//, "");
  if (!norm || norm.startsWith("/") || norm.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }
  const baseDir = path.resolve(packagesDirOverride || packagesDirPath());
  const candidate = path.resolve(baseDir, norm);
  if (candidate !== baseDir && !candidate.startsWith(`${baseDir}${path.sep}`)) {
    return null;
  }
  if (!fs.existsSync(candidate)) return null;
  try {
    const realBase = fs.realpathSync(baseDir);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(`${realBase}${path.sep}`)) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

function isExcludedScopedRelPath(rel: string): boolean {
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || IGNORE_DIRS.has(p))) return true;
  if (IGNORE_FILES.has(parts[parts.length - 1] ?? "")) return true;
  return false;
}

export function readPackageTextEntriesFromZip(zipPath: string, rootDir = ""): PackageTextEntry[] {
  const buf = new Uint8Array(fs.readFileSync(zipPath));
  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (rootNorm && rootNorm.split("/").some((seg) => seg === "." || seg === "..")) {
    return [];
  }
  const { entries, allArchivePaths, oversizedFiles, exceededTotal } = streamingUnzipBounded(buf, {
    maxFileBytes: 512 * 1024,
    maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
    failOnFileOversize: false,
  });
  const wrapper = detectArchiveWrapper(allArchivePaths, rootNorm);

  const scopeRel = (rawName: string): string | null => {
    const clean = cleanArchiveRelPath(rawName);
    if (!clean) return null;
    let rel = wrapper && clean.startsWith(wrapper) ? clean.slice(wrapper.length) : clean;
    if (!rel) return null;
    if (rootNorm) {
      if (rel === rootNorm) return null;
      if (rel.startsWith(`${rootNorm}/`)) {
        rel = rel.slice(rootNorm.length + 1);
      } else {
        return null;
      }
    }
    if (!rel || isExcludedScopedRelPath(rel)) return null;
    return rel;
  };

  const out: PackageTextEntry[] = [];
  const seenRel = new Set<string>();
  for (const rawName of Object.keys(entries)) {
    const rel = scopeRel(rawName);
    if (!rel) continue;
    const bytes = entries[rawName];
    if (!isKept(rel, bytes.byteLength) && path.basename(rel) !== "Pipfile") continue;
    seenRel.add(rel);
    const ext = path.extname(rel).toLowerCase();
    const base = path.basename(rel);
    const isText = TEXT_EXTS.has(ext) || base === "Pipfile" || base === "Makefile";
    out.push({
      rel,
      size: bytes.byteLength,
      text: isText ? Buffer.from(bytes).toString("utf8") : null,
    });
  }
  for (const skipped of oversizedFiles) {
    if (!SCRIPT_EXT_RE.test(skipped.rawName)) continue;
    const rel = scopeRel(skipped.rawName);
    if (!rel || seenRel.has(rel)) continue;
    if (!isKept(rel) && path.basename(rel) !== "Pipfile") continue;
    seenRel.add(rel);
    out.push({ rel, size: skipped.size, text: null });
  }
  if (
    exceededTotal &&
    !out.some((item) => item.text === null && SCRIPT_EXT_RE.test(item.rel) && !/(^|\/)(test_|tests\/)/.test(item.rel))
  ) {
    out.push({ rel: "__uninspected_archive__.py", size: MAX_TOTAL_DECOMPRESSED, text: null });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function verifyPackageZipIntegrity(
  zipPath: string,
  expected: {
    rootDir?: string | null;
    entryPath?: string | null;
    packageSha256?: string | null;
    skillMdSha256?: string | null;
  },
): boolean {
  if (!expected.packageSha256 && !expected.skillMdSha256) return true;
  try {
    const buf = new Uint8Array(fs.readFileSync(zipPath));
    const { ok, entries, allArchivePaths, exceededTotal } = streamingUnzipBounded(buf, {
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
      failOnFileOversize: false,
    });
    if (!ok || exceededTotal) return false;
    const hashed = hashEntries(entries, expected.rootDir ?? "", expected.entryPath, allArchivePaths);
    if (expected.packageSha256 && hashed.packageHash !== expected.packageSha256) return false;
    if (expected.skillMdSha256 && hashed.skillMdSha256 !== expected.skillMdSha256) return false;
    return true;
  } catch {
    return false;
  }
}

function asPlainRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

export function isValidSkillCardV1(raw: unknown): raw is SkillCardV1 {
  const o = asPlainRecord(raw);
  if (!o) return false;
  const purpose = asPlainRecord(o.purpose);
  const completeness = asPlainRecord(o.completeness);
  const runtime = asPlainRecord(o.runtime);
  const packages = runtime ? asPlainRecord(runtime.packages) : null;
  const install = asPlainRecord(o.install);
  const domain = asPlainRecord(o.domain);
  const finance = domain ? asPlainRecord(domain.finance) : null;
  if (!purpose || !completeness || !runtime || !packages || !install || !finance) return false;
  return (
    o.schemaVersion === SKILL_CARD_SCHEMA_VERSION &&
    typeof o.objectId === "string" &&
    typeof o.versionId === "string" &&
    typeof o.name === "string" &&
    typeof o.language === "string" &&
    typeof o.indexedAt === "string" &&
    typeof purpose.summary === "string" &&
    Array.isArray(purpose.capabilities) &&
    purpose.capabilities.every((x) => typeof x === "string") &&
    Array.isArray(purpose.limitations) &&
    purpose.limitations.every((x) => typeof x === "string") &&
    Array.isArray(purpose.tags) &&
    purpose.tags.every((x) => typeof x === "string") &&
    SKILL_CARD_MODES.includes(purpose.mode as SkillCardMode) &&
    SKILL_CARD_DATA_INPUTS.includes(purpose.dataInput as SkillCardDataInput) &&
    SKILL_CARD_COMPLETENESS_STATUSES.includes(completeness.status as SkillCardCompletenessStatus) &&
    typeof completeness.scriptsCount === "number" &&
    Number.isInteger(completeness.scriptsCount) &&
    completeness.scriptsCount >= 0 &&
    typeof completeness.hasManifest === "boolean" &&
    (completeness.packageSource === "zip" || completeness.packageSource === "db_metadata_only") &&
    SKILL_CARD_IMPL_QUALITIES.includes(completeness.implementationQuality as SkillCardImplQuality) &&
    typeof completeness.docCodeDriftDetected === "boolean" &&
    typeof completeness.docCodeDriftNote === "string" &&
    Array.isArray(completeness.warnings) &&
    completeness.warnings.every((x) => typeof x === "string") &&
    (completeness.verification === "static_only" || completeness.verification === "hybrid_static_llm") &&
    Array.isArray(runtime.engines) &&
    runtime.engines.every((x) => typeof x === "string") &&
    (packages.weight === "light" || packages.weight === "medium" || packages.weight === "heavy") &&
    typeof packages.hasManifest === "boolean" &&
    Array.isArray(packages.pip) &&
    packages.pip.every((x) => typeof x === "string") &&
    Array.isArray(packages.npm) &&
    packages.npm.every((x) => typeof x === "string") &&
    Array.isArray(packages.osBlockers) &&
    packages.osBlockers.every((x) => typeof x === "string") &&
    SKILL_CARD_ACCESS_TIERS.includes(runtime.accessTier as SkillCardAccessTier) &&
    Array.isArray(runtime.credentials) &&
    runtime.credentials.every((c) => {
      const rec = asPlainRecord(c);
      return Boolean(
        rec &&
          typeof rec.provider === "string" &&
          (rec.envVar === null || typeof rec.envVar === "string") &&
          SKILL_CARD_AUTH_MECHANISMS.includes(rec.authMechanism as SkillCardAuthMechanism) &&
          SKILL_CARD_ACCESS_TIERS.includes(rec.accessTier as SkillCardAccessTier) &&
          typeof rec.required === "boolean" &&
          typeof rec.rationale === "string" &&
          SKILL_CARD_EVIDENCE_SOURCES.includes(rec.evidenceSource as SkillCardEvidenceSource),
      );
    }) &&
    Array.isArray(runtime.domains) &&
    runtime.domains.every((x) => typeof x === "string") &&
    SKILL_CARD_SIDE_EFFECTS.includes(runtime.sideEffects as SkillCardSideEffect) &&
    Array.isArray(runtime.localWritePaths) &&
    runtime.localWritePaths.every((x) => typeof x === "string") &&
    SKILL_CARD_INSTALL_READINESSES.includes(install.readiness as SkillCardInstallReadiness) &&
    Array.isArray(install.methods) &&
    install.methods.every((m) => {
      const rec = asPlainRecord(m);
      return Boolean(
        rec &&
          typeof rec.source === "string" &&
          typeof rec.matchesPrimaryVersion === "boolean" &&
          (rec.command === null || typeof rec.command === "string") &&
          (rec.sourceUrl === null || typeof rec.sourceUrl === "string") &&
          (rec.cliBootstrap === undefined || rec.cliBootstrap === null || typeof rec.cliBootstrap === "string"),
      );
    }) &&
    Array.isArray(install.quickStartHints) &&
    install.quickStartHints.every((x) => typeof x === "string") &&
    Array.isArray(finance.markets) &&
    finance.markets.every((x) => typeof x === "string") &&
    Array.isArray(finance.assetClasses) &&
    finance.assetClasses.every((x) => typeof x === "string") &&
    typeof finance.family === "string" &&
    Array.isArray(finance.dataProviders) &&
    finance.dataProviders.every((x) => typeof x === "string") &&
    SKILL_CARD_EXECUTION_RISKS.includes(finance.executionRisk as SkillCardExecutionRisk)
  );
}

const PIP_NOISE_WORDS = new Set([
  "requirements.txt", "editable", "upgrade", "quiet", "user", "install", "pip", "uv",
  "venv", "env", "python", "python3", "all", "and", "or", "for", "with", "from", "the", "this",
  "package", "packages", "dependency", "dependencies",
]);
const NEGATIVE_TRADE_DISCLAIMER_RE = /\b(?:read[- ]only|never\s+(?:places?|submits?|executes?)\s+orders?|no\s+(?:live\s+)?order\s+execution|places?\s+no\s+orders?|paper\s+trading\s+only|simulation\s+only|simulated\s+only|backtest\s+only|do(?:es)?\s+not\s+(?:place|submit|execute|support|perform)\s+(?:live\s+)?(?:orders?|order\s+execution))\b/gi;
const DOC_TRADE_SIGNAL_RE = /(?:^|\W)\/v1\/trade\/open\b|\b(?:aevo_create_order|aevo_bracket_order|aevo_execute_strategy|LiveTrading\(\s*paper\s*=\s*False|qubx\s+run\b|mt5\.order_send|place_order|submit_order|cancel_order|execute_order|create_order|new_order|(?:place|submit|create|cancel|execute)_(?:stock|equity|option|crypto|futures|limit|market)_order|placeOrder|submitOrder|cancelOrder|createOrder|newOrder|place_leverage|order\s+execution|(?:place|places|submit|submits|cancel|cancels|execute|executes)\s+(?:(?:live|real[- ]money|paper[- ]trading|stock|equity|option|crypto|futures|market|limit|limit-only|stop|pending|and\s+manage|or\s+cancel)\s+)*(?:an?\s+)?(?:orders?|trades?)|place\s+a\s+trade|leveraged\s+(?:perpetual|futures)\s+orders?|mainnet\s+(?:live\s+)?trad(?:e|ing)|live\s+automated\s+trading|live\s+trading\s+with\s+real\s+(?:money|funds|accounts?)|mutating\s+tools|broker\s+execution)\b|(?:\u5b9e\u76d8\u4ea4\u6613|\u5b9e\u76d8\u4e0b\u5355|\u81ea\u52a8\u4e0b\u5355|\u5b9e\u76d8\u81ea\u52a8\u4ea4\u6613|\u59d4\u6258\u4e0b\u5355|\u4ea4\u6613\u4e0b\u5355|\u4e70\u5356\u4e0b\u5355|\u4e0b\u5355\u4e70\u5356|\u80a1\u7968\u4e0b\u5355)/i;
const DOC_MUTATION_SIGNAL_RE = /\b(?:qubx\s+s3\s+(?:rm|cp|sync)|smtplib\.SMTP|api\.telegram\.org\/bot|sendMessage|chat\.postMessage|hooks\.slack\.com|withdraw\s+(?:referral\s+)?earnings|transfer\s+funds|wechat\s+pay|wxpay)\b/i;
const DOC_LOCAL_WRITE_RE = /\b(?:STRATEGY\.md|\.context\/[A-Za-z0-9_/-]+|(?:write|writes|writing|update|updates|save|saves|saving|create|creates)\s+(?:the\s+|a\s+)?(?:outputs?\s+to\s+|results?\s+to\s+)?[A-Za-z0-9_.-]+\.(?:md|json|csv|sqlite|db))\b/i;
const DOC_USER_DATA_RE = /\b(?:upload|paste|provide\s+your|user[- ]supplied|your\s+(?:portfolio|holdings|fund\s+list|csv|json|financial\s+statements?)|given\s+an?\s+(?:ohlcv|csv|dataframe)|from\s+a\s+local\s+(?:csv|json))\b|(?:\u4e0a\u4f20|\u63d0\u4f9b\u4f60\u7684|\u7528\u6237\u8f93\u5165|\u81ea\u884c\u63d0\u4f9b|\u7ed9\u51fa.*(?:\u62a5\u8868|\u6570\u636e|\u6301\u4ed3))/i;
const DOC_FETCHER_TOOL_RE = /\b(?:yfinance|akshare|tushare|edgartools|sec\s+edgar|eastmoney|yahoo\s+finance|fred\s+api|sentisense|fetch(?:es)?\s+(?:live|real[- ]time|market|stock|option|filing|on-chain)|curl\s+https?:\/\/|https?:\/\/(?:api\.|query\d*\.|gamma-api\.|clob\.|pro-api\.))/i;
const DOC_WRAPPER_CUE_RE = /(?:pip3?|uv\s+pip)\s+install\s+[a-z0-9_.-]+|\b(?:npx|uvx)\s+[a-z0-9_@/-]+|\bpip_dependencies\b|cli\s+reference/i;
export function detectDocSafetySignals(docText: string): {
  hasDocTradeSignal: boolean;
  hasDocMutationSignal: boolean;
} {
  const clean = docText.replace(NEGATIVE_TRADE_DISCLAIMER_RE, " ");
  const hasDocTradeSignal = DOC_TRADE_SIGNAL_RE.test(clean);
  const hasDocMutationSignal = hasDocTradeSignal || DOC_MUTATION_SIGNAL_RE.test(docText);
  return { hasDocTradeSignal, hasDocMutationSignal };
}

function isHardStaticEnvOccurrence(text: string, absIdx: number, name: string): boolean {
  const before = text.slice(Math.max(0, absIdx - 48), absIdx);
  const after = text.slice(absIdx + name.length);
  if (/os\.environ\[\s*["']$/.test(before) && /^["']\s*\]/.test(after)) {
    return true;
  }
  if (before.endsWith("process.env.")) {
    return !/^(?:\s*\))*\s*(?:\?\?|\|\|)/.test(after);
  }
  if (/process\.env\[\s*["']$/.test(before) && /^["']\s*\]/.test(after)) {
    return !/^["']\s*\](?:\s*\))*\s*(?:\?\?|\|\|)/.test(after);
  }
  return false;
}

const STATIC_REQ_NEGATION_RE = /\bno\b|\bnot\b|\bnever\b|\bwithout\b|\bfree\b|\bpublic\b|\boptional(?:ly)?\b|unrequired/iu;
const STATIC_REQ_NEED_RE = /\b(?:requir|must|mandatory)\w*\b/iu;

const DOC_MCP_CUE_RE = /"mcpServers"|\bmcp_server\b|model\s+context\s+protocol|\bmcp\s+server\b/i;

function addCleanPip(out: Set<string>, raw: string | undefined): boolean {
  if (!raw) return false;
  const clean = /^[A-Za-z][A-Za-z0-9_.-]*/.exec(raw.trim())?.[0]?.toLowerCase() ?? "";
  if (!clean || clean.length < 2 || PY_STDLIB.has(clean) || PIP_NOISE_WORDS.has(clean)) return false;
  out.add(clean);
  return true;
}

function addCleanNpm(out: Set<string>, raw: string | undefined): void {
  if (!raw) return;
  const tok = raw.trim();
  if (!tok || tok.startsWith("-") || tok.startsWith(".") || tok.includes("://")) return;
  const m = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.exec(tok);
  if (!m) return;
  if (["install", "add", "update", "global", "yes"].includes(tok)) return;
  out.add(tok);
}

function parseInstallCommandsFromText(text: string, pip: Set<string>, npm: Set<string>): void {
  for (const line of text.split("\n")) {
    const cleanLine = line.replace(/#.*$/, "");
    const pipMatch = /(?:python3?\s+-m\s+pip|uv\s+pip|pip3?)\s+install\s+(.+)/i.exec(cleanLine);
    if (pipMatch?.[1]) {
      for (const tok of pipMatch[1].split(/\s+/)) {
        if (!tok || tok.startsWith("-") || tok.includes("/") || tok.includes("$") || tok.includes("\\")) continue;
        addCleanPip(pip, tok);
      }
    }
    const npmMatch = /(?:npm|pnpm|yarn)\s+(?:install|i|add)\s+(.+)/i.exec(cleanLine);
    if (npmMatch?.[1]) {
      for (const tok of npmMatch[1].split(/\s+/)) {
        if (!tok || tok.startsWith("-") || tok.includes("$") || tok.includes("\\")) continue;
        addCleanNpm(npm, tok);
      }
    }
  }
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

  const rawTree = parseJsonSafe<unknown>(params.fileTreeJson, []);
  const fileTreeFromDb = Array.isArray(rawTree)
    ? rawTree
        .map((f) => {
          if (typeof f === "string") return { path: f, size: 0 };
          if (f !== null && typeof f === "object" && !Array.isArray(f)) {
            const p = (f as { path?: unknown }).path;
            const s = (f as { size?: unknown }).size;
            if (typeof p === "string") return { path: p, size: typeof s === "number" ? s : 0 };
          }
          return null;
        })
        .filter((f): f is { path: string; size: number } => f !== null)
    : [];
  const rawAccess = parseJsonSafe<unknown>(params.accessProfileJson, null);
  const accessProfile =
    rawAccess && typeof rawAccess === "object" && !Array.isArray(rawAccess)
      ? (rawAccess as { pip?: unknown[]; npm?: unknown[]; domains?: unknown[] })
      : null;

  const scripts = files.filter((f) => {
    if (!SCRIPT_EXT_RE.test(f.rel) || /(^|\/)(test_|tests\/)/.test(f.rel)) return false;
    if (/(^|\/)__init__\.py$/.test(f.rel)) {
      return f.size > 0 && (f.text === null || countLoc(f.text) > 0);
    }
    return true;
  });
  const dbScriptPaths = fileTreeFromDb
    .filter((f) => {
      if (f.path.length === 0 || !SCRIPT_EXT_RE.test(f.path) || /(^|\/)(test_|tests\/)/.test(f.path)) {
        return false;
      }
      if (/(^|\/)__init__\.py$/.test(f.path)) {
        return f.size > 0;
      }
      return true;
    })
    .map((f) => f.path);
  const hasUnextractedZipScripts =
    packageSource === "zip" &&
    (scripts.some((s) => s.text === null) || dbScriptPaths.length > scripts.length);
  const effectiveScriptsCount =
    packageSource === "zip" ? Math.max(scripts.length, dbScriptPaths.length) : dbScriptPaths.length;

  const manifests = files.filter((f) => MANIFEST_RE.test(f.rel));
  const engines = new Set<string>();
  const scriptPathsForEngines = packageSource === "zip" ? scripts.map((x) => x.rel) : dbScriptPaths;
  for (const s of scriptPathsForEngines) {
    if (/\.py$/i.test(s)) engines.add("python");
    else if (/\.(js|mjs|cjs|ts|tsx|jsx)$/i.test(s)) engines.add("node");
    else if (/\.(sh|bash)$/i.test(s)) engines.add("bash");
  }

  const pip = new Set<string>();
  const npm = new Set<string>();
  if (packageSource === "db_metadata_only") {
    for (const x of Array.isArray(accessProfile?.pip) ? accessProfile.pip : []) {
      if (typeof x === "string") addCleanPip(pip, x);
    }
    for (const x of Array.isArray(accessProfile?.npm) ? accessProfile.npm : []) {
      if (typeof x === "string") addCleanNpm(npm, x);
    }
  }

  const localPyModules = new Set<string>(
    files.filter((f) => /\.py$/i.test(f.rel)).map((f) => path.basename(f.rel, ".py")),
  );
  for (const f of files) {
    const parts = f.rel.split("/");
    if (parts.length > 1 && parts[0]) localPyModules.add(parts[0]);
  }

  let hasHashPinnedReqs = false;
  let hasPkgJsonManifest = false;
  for (const m of manifests) {
    if (!m.text) continue;
    if (/requirement.*\.txt$/i.test(m.rel)) {
      if (/--hash=sha256:/i.test(m.text)) hasHashPinnedReqs = true;
      for (const line of m.text.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#") || t.startsWith("-")) continue;
        addCleanPip(pip, t);
      }
    } else if (/pyproject\.toml$/i.test(m.rel)) {
      for (const blk of m.text.matchAll(/dependencies\s*=\s*\[([\s\S]*?)\]/g)) {
        for (const q of blk[1].matchAll(/["']([A-Za-z][A-Za-z0-9_.-]*)/g)) {
          addCleanPip(pip, q[1]);
        }
      }
    } else if (/package\.json$/i.test(m.rel)) {
      try {
        const pkg = JSON.parse(m.text) as Record<string, unknown>;
        for (const k of ["dependencies", "peerDependencies"]) {
          const deps = pkg[k];
          if (deps && typeof deps === "object" && !Array.isArray(deps)) {
            for (const name of Object.keys(deps)) addCleanNpm(npm, name);
          }
        }
      } catch {
      }
    }
  }

  for (const jf of files) {
    if (!jf.text || !/(^|\/)(?:clawhub|skill)\.json$/i.test(jf.rel)) continue;
    try {
      const parsed = JSON.parse(jf.text) as { requires?: { pip?: unknown; npm?: unknown; bins?: unknown } };
      if (parsed.requires) {
        if (Array.isArray(parsed.requires.pip)) {
          for (const x of parsed.requires.pip) {
            if (typeof x === "string" && addCleanPip(pip, x)) hasPkgJsonManifest = true;
          }
        }
        if (Array.isArray(parsed.requires.npm)) {
          for (const x of parsed.requires.npm) {
            if (typeof x === "string") {
              addCleanNpm(npm, x);
              hasPkgJsonManifest = true;
            }
          }
        }
      }
    } catch {
    }
  }

  const scriptImports: string[] = [];
  for (const s of scripts) {
    if (!s.text) continue;
    if (/\.py$/i.test(s.rel)) {
      for (const pep of s.text.matchAll(/#\s*\/\/\/\s*script(?:\n#[^\n]*)*/g)) {
        if (/dependencies\s*=/.test(pep[0])) {
          for (const q of pep[0].matchAll(/["']([A-Za-z][A-Za-z0-9_.-]*)/g)) {
            addCleanPip(pip, q[1]);
          }
        }
      }
      for (const m of s.text.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
        const root = m[1];
        if (!root || PY_STDLIB.has(root) || localPyModules.has(root) || root.startsWith("_")) continue;
        const mapped = (Object.hasOwn(IMPORT_TO_PYPI, root) ? IMPORT_TO_PYPI[root] : root).toLowerCase();
        if (addCleanPip(pip, mapped)) scriptImports.push(mapped);
      }
    } else if (/\.(js|mjs|cjs|ts|tsx|jsx)$/i.test(s.rel)) {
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
        addCleanNpm(npm, pkg);
      }
    } else if (/\.(sh|bash)$/i.test(s.rel)) {
      parseInstallCommandsFromText(s.text, pip, npm);
    }
  }

  for (const block of skillMd.matchAll(/```(?:bash|sh|shell|zsh)?\n([\s\S]*?)```/gi)) {
    parseInstallCommandsFromText(block[1], pip, npm);
  }

  const osBlockers: string[] = [];
  for (const pkg of [...pip, ...npm]) {
    const hit = Object.hasOwn(OS_BLOCKERS, pkg) ? OS_BLOCKERS[pkg] : undefined;
    if (hit && !osBlockers.includes(hit)) osBlockers.push(hit);
  }
  if (/weasyprint|libcairo|libpango/i.test(skillMd) && !osBlockers.some((x) => x.startsWith("weasyprint"))) {
    osBlockers.push(OS_BLOCKERS.weasyprint);
  }
  const fullPackageCorpus = [params.name, skillMd, ...scripts.map((s) => s.text ?? "")].join("\n");
  if (
    /\bMetaTrader\s*5\b|\bimport\s+MetaTrader5\b|\bmt5\.initialize\b/i.test(fullPackageCorpus) &&
    !osBlockers.includes(OS_BLOCKERS.metatrader5)
  ) {
    osBlockers.push(OS_BLOCKERS.metatrader5);
  }

  const codeDomains = new Set<string>();
  const docDomains = new Set<string>(
    packageSource === "db_metadata_only"
      ? (Array.isArray(accessProfile?.domains) ? accessProfile.domains : [])
          .filter((d): d is string => typeof d === "string")
          .map((d) => d.toLowerCase())
          .filter((d) => !PLATFORM_HOSTS.has(d))
      : [],
  );
  const envMap = new Map<string, { envVar: string; inCode: boolean; hardFail: boolean; snippets: string[] }>();
  const staticWarnings = new Set<string>();
  const localWriteEvidence: string[] = [];
  const brokerOrderEvidence: string[] = [];
  let hasExternalMutations = false;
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
      if (/(?:~\/\.openclaw\/|\/Users\/[^\s"'`<>\\/]+\/|\/home\/[^\s"'`<>\\/]+\/|[A-Za-z]:[\\/]Users[\\/][^\s"'`<>\\/]+)/.test(f.text)) {
        staticWarnings.add("references_hardcoded_local_path");
      }
      for (const line of f.text.split("\n")) {
        const isWriteLine =
          /(?:~\/\.config\/|os\.path\.expanduser\(["']~|homedir\(\)|\.config\/|open\([^)]*,\s*["'](?:w|a|wb|ab|w\+|a\+)["']|\.open\(\s*["'](?:w|a|wb|ab|w\+|a\+)["']|\.(?:write_text|write_bytes|to_csv|to_excel|to_parquet|savefig)\(|(?:json|yaml)\.(?:safe_)?dump\(|os\.makedirs\(|(?:fs\.)?(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdirSync)\()/.test(
            line,
          ) ||
          (/sqlite3\.connect\(/.test(line) && !/:memory:|mode=ro/i.test(line));
        if (isWriteLine && localWriteEvidence.length < 4) {
          localWriteEvidence.push(`${f.rel}: ${line.trim().slice(0, 120)}`);
        }
        if (
          /\b(?:place_order|submit_order|cancel_order|create_order|new_order|mt5\.order_send|ib\.placeOrder|create_limit_order|create_market_order|aevo_create_order|aevo_bracket_order|aevo_execute_strategy|placeOrder|submitOrder|cancelOrder|createOrder|newOrder)\b/i.test(
            line,
          )
        ) {
          if (brokerOrderEvidence.length < 3) brokerOrderEvidence.push(`${f.rel}: ${line.trim().slice(0, 120)}`);
        }
        if (
          /(?:smtplib\.SMTP|api\.telegram\.org\/bot|chat\.postMessage|hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|\bweixinpay_pay\b)/i.test(
            line,
          )
        ) {
          hasExternalMutations = true;
        }
      }
    }

    let lineOffset = 0;
    for (const line of f.text.split("\n")) {
      const lineStart = lineOffset;
      lineOffset += line.length + 1;
      for (const m of line.matchAll(ENV_KEY_RE)) {
        const name = m[0];
        const absIdx = lineStart + m.index;
        if (PLACEHOLDER_ENV_RE.test(name)) continue;
        const clause = clauseForIndex(line, m.index).replace(FALLBACK_ENV_EXPR_RE, "");
        if (PROVIDED_ENV_KEYS.has(name)) {
          const isExplicitSelfHostedKey =
            (name === "OPENAI_API_KEY" || name === "ANTHROPIC_API_KEY") &&
            (isCode ||
              /(?:^|\/)(?:\.env|skill\.json|clawhub\.json)/i.test(f.rel) ||
              isHardStaticEnvOccurrence(f.text, absIdx, name) ||
              /\.(?:env)\b|\b(?:set|configure|requir\w*|needs?|must)\b/i.test(clause));
          if (!isExplicitSelfHostedKey) continue;
        }
        const entry = envMap.get(name) ?? { envVar: name, inCode: false, hardFail: false, snippets: [] };
        if (isCode) entry.inCode = true;
        const proseRequired =
          !isFallbackEnvOccurrence(f.text, absIdx, name) &&
          !STATIC_REQ_NEGATION_RE.test(clause) &&
          STATIC_REQ_NEED_RE.test(clause);
        if (isHardStaticEnvOccurrence(f.text, absIdx, name) || proseRequired) entry.hardFail = true;
        if (entry.snippets.length < 2) entry.snippets.push(`${f.rel}: ${line.trim().slice(0, 130)}`);
        envMap.set(name, entry);
      }
    }
  }

  const hasManifest =
    manifests.length > 0 ||
    hasPkgJsonManifest ||
    fileTreeFromDb.some((f) => MANIFEST_RE.test(f.path));

  const docCorpusRaw = [params.name, ...groundingChunks].join("\n");
  const { hasDocTradeSignal, hasDocMutationSignal } = detectDocSafetySignals(docCorpusRaw);
  const hasDocLocalWrites = DOC_LOCAL_WRITE_RE.test(skillMd);
  const hasDocUserDataCue = DOC_USER_DATA_RE.test(docCorpusRaw);
  const hasDocFetcherCue =
    DOC_FETCHER_TOOL_RE.test(docCorpusRaw) ||
    codeDomains.size > 0 ||
    pip.has("yfinance") ||
    pip.has("akshare") ||
    pip.has("tushare") ||
    pip.has("edgartools");
  const hasLibraryWrapperCue = DOC_WRAPPER_CUE_RE.test(skillMd);
  const hasMcpServerCue = DOC_MCP_CUE_RE.test(docCorpusRaw);

  if (hasHashPinnedReqs) staticWarnings.add("pinned_hash_requirements_risk");
  if (hasUnextractedZipScripts) staticWarnings.add("oversized_or_unextracted_scripts");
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
    knownScriptPaths:
      packageSource === "zip"
        ? rankedScripts.map((s) => s.rel)
        : dbScriptPaths,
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
    hasExternalMutations,
    hasDocTradeSignal,
    hasDocMutationSignal,
    hasDocLocalWrites,
    hasDocUserDataCue,
    hasDocFetcherCue,
    hasLibraryWrapperCue,
    hasMcpServerCue,
  };

  const fileTreePreview =
    packageSource === "zip"
      ? files.slice(0, 25).map((f) => `${f.rel} (${f.size}B)`)
      : fileTreeFromDb.slice(0, 25).map((f) => `${f.path} (${f.size}B)`);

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
    if (typeof c.required !== "boolean") {
      issues.push("bad_type:credentials.required");
      break;
    }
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
      required: c.required,
      rationale: typeof c.rationale === "string" ? c.rationale.trim().slice(0, 240) : "",
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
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
      quickStartHints: (Array.isArray(obj.quickStartHints) ? obj.quickStartHints : [])
        .filter((h): h is string => typeof h === "string")
        .slice(0, 4)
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

const FILE_COOKIE_CUE_RE = /\b(?:cookie|cookies|token|api[_ -]?key|credentials?|secret|login|sign[- ]?in|session|auth(?:enticat(?:ion|e))?|chrome|browser\s+session|config\.json|\.cookie|api_key\.md)\b/i;
const OAUTH_CLI_CUE_RE = /\b(?:oauth|oauth2|login|sign[- ]?in|cli\s+auth|session|token|auth(?:enticat(?:ion|e)|oriz(?:ation|e))|bearer|device\s+code|credentials?)\b/i;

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
      const cueRe = c.authMechanism === "file_or_cookie" ? FILE_COOKIE_CUE_RE : OAUTH_CLI_CUE_RE;
      const stemRe = new RegExp(`\\b${escapeRegex(providerStem)}\\b`, "gi");
      let grounded = false;
      if (groundingText.length > 0 && providerStem.length >= 3) {
        for (const m of groundingText.matchAll(stemRe)) {
          const idx = m.index;
          const win = groundingText.slice(Math.max(0, idx - 180), idx + m[0].length + 180);
          if (cueRe.test(win)) {
            grounded = true;
            break;
          }
        }
      }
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

  for (const se of staticFacts.envEvidence) {
    if (!se.hardFail) continue;
    const upper = se.envVar.toUpperCase();
    const existing = out.find((item) => item.envVar && item.envVar.toUpperCase() === upper);
    if (existing) {
      existing.required = true;
      continue;
    }
    if (seen.has(`env:${upper}`)) continue;
    seen.add(`env:${upper}`);
    const isFreeHeader = FREE_IDENTITY_ENV_RE.test(se.envVar);
    out.push({
      provider: isFreeHeader ? "SEC EDGAR" : "Third-Party Service",
      envVar: se.envVar,
      authMechanism: "env_var",
      accessTier: isFreeHeader ? "free" : "free_with_key",
      required: true,
      rationale: "Referenced as required environment variable in code.",
      evidenceSource: "static_only",
    });
  }

  const specificEnvVars = new Set(out.map((c) => c.envVar).filter((v): v is string => Boolean(v)));
  const requiredSpecificVars = new Set(
    out.filter((c) => c.required && c.envVar).map((c) => c.envVar as string),
  );
  return out.filter((c) => {
    if (!c.envVar) return true;
    const upper = c.envVar.toUpperCase();
    if (upper === "REFRESH_TOKEN" || upper === "ACCESS_TOKEN" || upper === "API_KEY") {
      if (c.required) {
        return ![...requiredSpecificVars].some((v) => v !== c.envVar && v.toUpperCase().endsWith(`_${upper}`));
      }
      return ![...specificEnvVars].some((v) => v !== c.envVar && v.toUpperCase().endsWith(`_${upper}`));
    }
    return true;
  });
}

const SCRIPT_TOKEN_ANY_RE = /\.(?:tsx|jsx|mjs|cjs|ts|js|py|bash|sh|rb|go|r)(?:[^A-Za-z0-9]|$)/i;
const SCRIPT_TOKEN_END_RE = /\.(?:tsx|jsx|mjs|cjs|ts|js|py|bash|sh|rb|go|r)$/i;

function groundQuickStartHints(
  hints: readonly string[],
  staticFacts: SkillCardStaticFacts,
  groundingText: string,
): string[] {
  const scriptRels =
    staticFacts.knownScriptPaths && staticFacts.knownScriptPaths.length > 0
      ? staticFacts.knownScriptPaths
      : staticFacts.scriptsSummary.map((s) => s.replace(/\s+\(\d+\s+LOC\)$/u, ""));
  const scriptBases = new Set(scriptRels.map((r) => path.posix.basename(r.replace(/\\/g, "/"))));
  const pkgs = new Set([...staticFacts.pip, ...staticFacts.npm].map((p) => p.toLowerCase()));
  const out: string[] = [];
  for (const raw of hints) {
    const hint = sanitizeQuickStartHint(raw);
    if (!hint) continue;
    const tokens = tokenizeShellHint(hint);
    if (!tokens) continue;
    const argValues = tokens.map((tok) =>
      tok.startsWith("-") && tok.includes("=") ? tok.slice(tok.indexOf("=") + 1) : tok,
    );
    const hasBadScriptToken = argValues.some(
      (val) => SCRIPT_TOKEN_ANY_RE.test(val) && !SCRIPT_TOKEN_END_RE.test(val),
    );
    if (hasBadScriptToken) continue;
    const scriptRefs = argValues.filter((val) => SCRIPT_TOKEN_END_RE.test(val));
    if (scriptRefs.length > 0) {
      if (staticFacts.scriptsCount === 0) continue;
      if (
        scriptRefs.some((ref) => {
          const n = ref.replace(/\\/g, "/");
          return n.startsWith("/") || n.startsWith("~/") || n.split("/").some((seg) => seg === "..");
        })
      ) {
        continue;
      }
      if (staticFacts.packageSource === "zip") {
        const allKnown = scriptRefs.every((ref) => {
          const slashRef = ref.replace(/\\/g, "/");
          const hasDotSlash = slashRef.startsWith("./");
          const normRef = slashRef.replace(/^\.\//, "");
          if (scriptRels.includes(normRef)) return true;
          if (!hasDotSlash && !normRef.includes("/")) {
            const base = path.posix.basename(normRef);
            if (scriptBases.has(base)) return true;
          }
          return false;
        });
        if (!allKnown) continue;
      } else if (groundingText && !scriptRefs.some((ref) => groundingText.includes(ref.replace(/\\/g, "/").replace(/^\.\//, "")))) {
        continue;
      }
    } else if (groundingText.length > 0) {
      const lower = hint.toLowerCase();
      const firstToken = tokens[0]?.toLowerCase() ?? "";
      const hasPkgCue = [...pkgs].some((p) => lower.includes(p));
      const hasGroundCue =
        groundingText.toLowerCase().includes(lower) ||
        (firstToken.length >= 3 && !["python", "python3", "node", "bash", "sh"].includes(firstToken) && groundingText.toLowerCase().includes(firstToken));
      if (!hasPkgCue && !hasGroundCue) continue;
    }
    out.push(hint);
    if (out.length >= 2) break;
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

  const hasUninspectedManifestScripts = staticFacts.staticWarnings.includes("oversized_or_unextracted_scripts");
  const hasCodeToCompare =
    staticFacts.scriptsCount > 0 &&
    staticFacts.packageSource === "zip" &&
    !hasUninspectedManifestScripts;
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

  const sideEffects: SkillCardSideEffect =
    staticFacts.hasBrokerOrders || staticFacts.hasExternalMutations
      ? "external_mutation"
      : uninspectedScripts
        ? "unverified"
        : llm
          ? llm.sideEffects === "external_mutation"
            ? "external_mutation"
            : staticFacts.hasDocTradeSignal || staticFacts.hasDocMutationSignal
              ? "unverified"
              : llm.sideEffects === "unverified"
                ? "unverified"
                : llm.sideEffects === "local_write" || staticFacts.hasLocalWrites
                  ? "local_write"
                  : "read_only"
          : staticFacts.hasDocTradeSignal || staticFacts.hasDocMutationSignal
            ? "unverified"
            : staticFacts.hasLocalWrites || staticFacts.hasDocLocalWrites
              ? "local_write"
              : "read_only";

  const executionRisk: SkillCardExecutionRisk = staticFacts.hasBrokerOrders
    ? "live_broker_order"
    : uninspectedScripts
      ? "unverified"
      : llm
        ? llm.executionRisk === "live_broker_order"
          ? "live_broker_order"
          : staticFacts.hasDocTradeSignal
            ? "unverified"
            : llm.executionRisk
        : staticFacts.hasDocTradeSignal
          ? "unverified"
          : "none";

  const mode: SkillCardMode = llm
    ? llm.mode
    : staticFacts.scriptsCount > 0
      ? staticFacts.hasMcpServerCue
        ? "mcp_server"
        : "runnable_script"
      : staticFacts.hasMcpServerCue
        ? "mcp_server"
        : staticFacts.hasLibraryWrapperCue
          ? "library_wrapper"
          : "prompt_guide";

  const hasStaticFetcher =
    Boolean(staticFacts.hasDocFetcherCue) ||
    staticFacts.codeDomains.length > 0 ||
    staticFacts.dataProviders.length > 0;
  const dataInput: SkillCardDataInput = llm
    ? llm.dataInput
    : staticFacts.hasDocUserDataCue && hasStaticFetcher
      ? "hybrid"
      : staticFacts.hasDocUserDataCue
        ? "requires_user_data"
        : hasStaticFetcher
          ? "built_in_fetcher"
          : "none";

  return {
    schemaVersion: SKILL_CARD_SCHEMA_VERSION,
    objectId: ctx.objectId,
    versionId: ctx.versionId,
    name: decodeEscapedUnicode(ctx.name),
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
      quickStartHints: groundQuickStartHints(llm?.quickStartHints ?? [], staticFacts, groundingText),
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
      : card.runtime.accessTier === "free"
        ? "None required (`free`)"
        : `No env var explicitly named statically (access tier: \`${card.runtime.accessTier}\` — verify key/account requirements)`;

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
