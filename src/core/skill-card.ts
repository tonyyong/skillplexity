import * as fs from "node:fs";
import * as path from "node:path";
import { decodeEscapedUnicode } from "../parser/formats/generic.js";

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
import { packagesDirPath } from "../crawlers/package-store.js";
import {
  cleanArchiveRelPath,
  computeCleanPackageSha256,
  detectArchiveWrapper,
  EXCLUDE_DIRS,
  hashEntries,
  isKept,
  isNodeModulesScriptPath,
  isPlatformWrapperFile,
  MAX_FILE_BYTES,
  MAX_TOTAL_DECOMPRESSED,
  PLATFORM_WRAPPER_BASENAMES,
  scanPreStripEntries,
  sha256Hex,
  streamingUnzipBounded,
  verifyZipPayloadsWithZlib,
  type PreStripSecurityEvidence,
} from "../crawlers/package.js";

export const SKILL_CARD_SCHEMA_VERSION = "skill-card@1";
export const SKILL_CARD_SCANNER_VERSION = "access-scanner@5.10";
export const SKILL_CARD_SEMANTICS_VERSION = "card-sem@1.2";

export const SKILL_CARD_ANALYSIS_SCOPES = [
  "static_and_ai",
  "static_scripts_only",
  "doc_only",
] as const;
export type SkillCardAnalysisScope = (typeof SKILL_CARD_ANALYSIS_SCOPES)[number];

export const SKILL_CARD_MODES = [
  "runnable_script",
  "api_or_cli_guide",
  "methodology_guide",
  "library_wrapper",
  "prompt_guide",
  "mcp_server",
] as const;
export type SkillCardMode = (typeof SKILL_CARD_MODES)[number];

export const SKILL_CARD_DATA_INPUTS = [
  "built_in_fetcher",
  "requires_user_data",
  "hybrid",
  "not_applicable",
  "none",
] as const;
export type SkillCardDataInput = (typeof SKILL_CARD_DATA_INPUTS)[number];

export const SKILL_CARD_IMPL_QUALITIES = [
  "code_implementation",
  "doc_code_mismatch",
  "stub_or_mock",
  "no_code",
  "uninspected",
] as const;
export type SkillCardImplQuality = (typeof SKILL_CARD_IMPL_QUALITIES)[number];

export const SKILL_CARD_SECURITY_STATUSES = [
  "clean",
  "suspicious",
  "uninspected",
] as const;
export type SkillCardSecurityStatus = (typeof SKILL_CARD_SECURITY_STATUSES)[number];

export function normalizeImplQuality(raw: unknown, hasDrift = false): SkillCardImplQuality {
  if (raw === "code_implementation" || raw === "real_implementation") {
    return hasDrift ? "doc_code_mismatch" : "code_implementation";
  }
  if (raw === "doc_code_mismatch") return "doc_code_mismatch";
  if (raw === "stub_or_mock") return "stub_or_mock";
  if (raw === "no_code" || raw === "not_applicable" || raw === "doc_only") return "no_code";
  if (raw === "partial_or_hardcoded") return hasDrift ? "doc_code_mismatch" : "code_implementation";
  return "uninspected";
}

export function normalizeDataInput(raw: unknown): SkillCardDataInput {
  if (raw === "built_in_fetcher" || raw === "requires_user_data" || raw === "hybrid" || raw === "none") {
    return raw;
  }
  return "none";
}

export const SKILL_CARD_COMPANION_COVERAGES = [
  "none",
  "full",
  "partial",
  "not_text",
  "unfetched",
] as const;
export type SkillCardCompanionCoverage = (typeof SKILL_CARD_COMPANION_COVERAGES)[number];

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

export const SKILL_CARD_LIVE_TRADING_STATES = [
  "none",
  "paper_or_backtest",
  "live_broker_order",
  "unverified",
] as const;
export type SkillCardLiveTradingState = (typeof SKILL_CARD_LIVE_TRADING_STATES)[number];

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

export interface ExternalDependencies {
  mcps: string[];
  skills: string[];
  cliTools: string[];
}

export interface SkillCardStaticFacts {
  scannerVersion: string;
  packageSource: "zip" | "db_metadata_only";
  scriptsCount: number;
  companionFilesCount?: number;
  companionAnalysisCoverage?: SkillCardCompanionCoverage;
  entryDocName?: string;
  scriptsSummary: string[];
  knownScriptPaths?: string[];
  hasManifest: boolean;
  engines: string[];
  pip: string[];
  npm: string[];
  osBlockers: string[];
  codeDomains: string[];
  gatedCodeDomains: string[];
  dataProviders: string[];
  envEvidence: StaticEnvEvidence[];
  configEnvVars: string[];
  externalDependencies: ExternalDependencies;
  staticWarnings: string[];
  securitySignals: string[];
  hasLocalWrites: boolean;
  hasBrokerOrders: boolean;
  hasExternalMutations?: boolean;
  hasDocTradeSignal?: boolean;
  hasDocMutationSignal?: boolean;
  hasDocLocalWrites?: boolean;
  hasDocUserDataCue?: boolean;
  hasDocFetcherCue?: boolean;
  hasActionableDocFetcherWorkflow?: boolean;
  hasLibraryWrapperCue?: boolean;
  hasMcpServerCue?: boolean;
  hasPaywallGate?: boolean;
  isExportOnlyScripts?: boolean;
  preStripInspectionStatus?: PreStripSecurityEvidence["status"];
}

export interface SkillCardPromptContext {
  name: string;
  language: string;
  fileTreePreview: string[];
  fileTreeTotalCount?: number;
  envSnippets: { envVar: string; inCode: boolean; hardFail: boolean; snippets: string[] }[];
  localWriteEvidence: string[];
  brokerOrderEvidence: string[];
  securitySnippets?: string[];
  securityEvidenceFiles?: string[];
  cliInputClues: string[];
  outputClues: string[];
  skillMdExcerpt: string;
  skillMdTotalChars: number;
  primaryScript: { rel: string; loc: number; totalChars: number; excerpt: string } | null;
  secondaryScript: { rel: string; loc: number; totalChars: number; excerpt: string } | null;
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
  executionRisk: SkillCardLiveTradingState;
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
  publisher?: string | null;
  pinned?: boolean;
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
  upstreamUpdatedAt: string | null;
  indexedAt: string;
  purpose: {
    summary: string;
    expectedInput?: string;
    expectedOutput?: string;
    capabilities: string[];
    limitations: string[];
    executionMode: SkillCardMode;
    dataInput: SkillCardDataInput;
  };
  completeness: {
    status: SkillCardCompletenessStatus;
    scriptsCount: number;
    companionFilesCount?: number;
    companionAnalysisCoverage?: SkillCardCompanionCoverage;
    entryDocName?: string;
    hasManifest: boolean;
    packageSource: "zip" | "db_metadata_only";
    securityStatus?: SkillCardSecurityStatus;
    securityNote?: string;
    implementationQuality: SkillCardImplQuality;
    docCodeDriftDetected: boolean;
    docCodeDriftNote: string;
    warnings: string[];
    analysisScope: SkillCardAnalysisScope;
  };
  runtime: {
    scriptRuntimes: string[];
    packageDependencies: {
      hasManifest: boolean;
      pip: string[];
      npm: string[];
      systemRequirements: string[];
    };
    accessTier: SkillCardAccessTier;
    credentials: SkillCardCredential[];
    configEnvVars: string[];
    externalDependencies: ExternalDependencies;
    outboundHosts: string[];
    mutationScope: SkillCardSideEffect;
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
      investmentPhilosophy: string[];
      dataProviders: string[];
      liveTrading: SkillCardLiveTradingState;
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
  upstreamUpdatedAt?: string | null;
  indexedAt: string;
  accessTier: string;
  markets: string[];
  assetClasses: string[];
  investmentPhilosophy?: string[];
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
  ".md", ".txt", ".rst", ".prompt", ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".sh", ".bash", ".zsh", ".fish", ".ksh", ".csh",
  ".ps1", ".psm1", ".psd1", ".bat", ".cmd", ".vbs", ".wsf",
  ".rb", ".go", ".r", ".php", ".pl", ".pm", ".lua", ".jl",
  ".json", ".csv", ".tsv", ".toml", ".yaml", ".yml", ".env", ".example", ".cfg", ".ini",
]);
export const SCRIPT_EXT_RE =
  /\.(?:py|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|fish|ksh|csh|ps1|psm1|psd1|bat|cmd|vbs|wsf|rb|go|r|php|pl|pm|lua|jl)$/i;
const COMPANION_DOC_EXT_RE = /\.(md|txt|rst|prompt)$/i;
const MANIFEST_RE = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|package\.json|Pipfile|environment\.ya?ml)$/i;
export const READ_ZIP_MAX_FILE_BYTES = 512 * 1024;
export const ONE_MB_PACK_BYTES = 1_000_000;
const CARD_WRAPPER_BASENAMES = new Set([
  "_meta.json",
  "_skillhub_meta.json",
  "skill-card.md",
  ".ds_store",
  "thumbs.db",
]);
export const CARD_LOCK_OR_NOISE_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|Pipfile\.lock|composer\.lock)$|\.min\.(?:js|css)$|\.map$/i;

export function escapeXmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ");
}

export function escapePromptTagClosers(raw: string): string {
  return raw
    .replace(/<\/(file|package_files|static_audit)\b/gi, "<\\/$1")
    .replace(/<(file|package_files|static_audit)\b/gi, "<\\$1");
}

export function formatFullVerbatimPackEntry(rel: string, text: string, bytes: number): string {
  return `<file path="${escapeXmlAttr(rel)}" bytes="${bytes}" full="true">\n${escapePromptTagClosers(text)}\n</file>`;
}

export function fitsFullVerbatimPack(params: {
  skillMd: string;
  entryPath?: string | null;
  entries: readonly PackageTextEntry[];
}): boolean {
  const rawEntries: { rel: string; text: string; bytes: number }[] = [];
  const seenRel = new Set<string>();
  const addEntry = (rel: string, text: string): void => {
    const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!norm || seenRel.has(norm) || CARD_LOCK_OR_NOISE_RE.test(norm)) return;
    seenRel.add(norm);
    rawEntries.push({ rel: norm, text, bytes: Buffer.byteLength(text, "utf8") });
  };

  for (const e of params.entries) {
    if (e.text === null) continue;
    addEntry(e.rel, e.text);
  }
  const normEntryPath = params.entryPath ? params.entryPath.replace(/\\/g, "/").replace(/^\.\//, "") : "";
  const entryRel =
    (normEntryPath ? rawEntries.find((e) => e.rel === normEntryPath)?.rel : undefined) ??
    rawEntries.find((e) => e.rel === "SKILL.md")?.rel ??
    rawEntries.find((e) => e.rel.endsWith("/SKILL.md"))?.rel;
  if (!entryRel && params.skillMd) {
    addEntry(params.entryPath || "SKILL.md", params.skillMd);
  }

  let rawTotalBytes = 0;
  for (const e of rawEntries) {
    rawTotalBytes += e.bytes;
    if (rawTotalBytes > ONE_MB_PACK_BYTES) return false;
  }

  let packedBytes = 0;
  for (let i = 0; i < rawEntries.length; i += 1) {
    const e = rawEntries[i];
    if (i > 0) packedBytes += 2;
    packedBytes += Buffer.byteLength(formatFullVerbatimPackEntry(e.rel, e.text, e.bytes), "utf8");
    if (packedBytes > ONE_MB_PACK_BYTES) return false;
  }
  return true;
}

const PY_STDLIB = new Set([
  "abc", "argparse", "array", "ast", "asyncio", "atexit", "base64", "binascii", "bisect", "builtins",
  "bz2", "calendar", "cmath", "codecs", "collections", "compileall", "concurrent", "configparser",
  "contextlib", "contextvars", "copy", "cProfile", "csv", "ctypes", "curses", "dataclasses",
  "datetime", "dbm", "decimal", "difflib", "dis", "email", "enum", "errno", "faulthandler", "fcntl",
  "filecmp", "fileinput", "fnmatch", "fractions", "ftplib", "functools", "gc", "getopt", "getpass",
  "glob", "graphlib", "gzip", "hashlib", "heapq", "hmac", "html", "http", "imaplib", "importlib",
  "inspect", "io", "ipaddress", "itertools", "json", "keyword", "linecache", "locale", "logging",
  "lzma", "mailbox", "marshal", "math", "mimetypes", "multiprocessing", "netrc", "numbers",
  "operator", "os", "pathlib", "pickle", "pkgutil", "platform", "plistlib", "poplib", "pprint",
  "profile", "pstats", "py_compile", "queue", "quopri", "random", "re", "readline", "reprlib",
  "runpy", "sched", "secrets", "select", "selectors", "shelve", "shlex", "shutil", "signal", "site",
  "smtplib", "socket", "sqlite3", "ssl", "stat", "statistics", "string", "struct", "subprocess",
  "sys", "sysconfig", "tarfile", "tempfile", "termios", "textwrap", "threading", "time", "timeit",
  "tkinter", "tomllib", "trace", "traceback", "tracemalloc", "tty", "types", "typing", "unicodedata",
  "unittest", "urllib", "uuid", "venv", "warnings", "wave", "weakref", "webbrowser", "xml", "xmlrpc",
  "zipapp", "zipfile", "zlib", "zoneinfo", "__future__",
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

const NON_PYPI_LOCAL_ROOTS = new Set([
  "src", "app", "lib", "utils", "helpers", "common", "shared", "internal",
  "backtest", "scripts", "tests", "test", "config", "models", "core",
]);

const KNOWN_PYPI_THIRD_PARTY_DEPS = new Set([
  "requests", "httpx", "aiohttp", "urllib3", "pandas", "numpy", "scipy", "matplotlib",
  "plotly", "seaborn", "yfinance", "akshare", "tushare", "baostock", "ccxt", "web3",
  "anthropic", "openai", "pydantic", "fastapi", "flask", "uvicorn", "click", "typer",
  "rich", "tabulate", "lxml", "openpyxl", "xlrd", "pyarrow", "fastparquet", "sqlalchemy",
  "psycopg2", "psycopg2-binary", "redis", "playwright", "selenium", "statsmodels",
  "lightgbm", "xgboost", "torch", "tensorflow", "scikit-learn", "beautifulsoup4",
  "pillow", "pyyaml", "python-dotenv", "python-dateutil", "pymupdf", "pypdf",
  "pdfplumber", "finviz", "pyetrade", "alpaca-py", "alpaca-trade-api", "fredapi",
  "edgartools", "structlog", "tqdm", "duckdb", "polars", "jinja2", "tenacity",
  "cachetools", "curl_cffi", "websockets", "protobuf", "cryptography", "ta-lib",
  "opencv-python", "pycryptodome", "pyopenssl", "duckduckgo-search", "html5lib",
  "python-docx", "python-pptx", "reportlab", "weasyprint", "mplfinance", "quantstats",
  "vectorbt", "backtrader", "zipline", "ib-insync", "polygon-api-client", "finnhub-python",
  "alpha-vantage", "feedparser", "trafilatura", "parsel", "scrapy", "loguru",
]);

const PLATFORM_HOSTS = new Set([
  "github.com", "raw.githubusercontent.com", "clawhub.ai", "npmjs.com", "pypi.org", "python.org",
  "nodejs.org", "docs.python.org", "example.com", "example.org", "example.net",
  "localhost", "127.0.0.1", "0.0.0.0", "::1",
  "a.com", "b.com", "foo.com", "bar.com", "test.com", "dummy.com",
  "agentskills.io", "skillplexity.com", "w3.org", "shields.io", "img.shields.io",
]);

const PLACEHOLDER_TLD_RE = /\.(?:localhost|local|test|invalid|example)$/i;

function isTestOrFixtureFile(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?)\//i.test(norm) ||
    /(?:^|\/)test_[^/]+\.py$/i.test(norm) ||
    /(?:_test\.(?:py|go)|(?:\.test|\.spec)\.(?:js|ts|jsx|tsx|mjs|cjs))$/i.test(norm)
  );
}

const DOMAIN_TO_PROVIDER: readonly [RegExp, string][] = [
  [/(?:^|\.)yahoo\.com$/i, "Yahoo Finance"],
  [/(?:^|\.)sec\.gov$/i, "SEC EDGAR"],
  [/(?:^|\.)coingecko\.com$/i, "CoinGecko"],
  [/(?:^|\.)binance\.(?:com|us)$/i, "Binance"],
  [/(?:^|\.)eastmoney\.com$/i, "EastMoney"],
  [/(?:^|\.)(?:gtimg\.cn|stockbuddy\.qq\.com)$/i, "Tencent Finance"],
  [/(?:^|\.)(?:sinajs\.cn|finance\.sina\.com(?:\.cn)?)$/i, "Sina Finance"],
  [/(?:^|\.)finviz\.com$/i, "Finviz"],
  [/(?:^|\.)hkexnews\.hk$/i, "HKEXnews"],
  [/(?:^|\.)etnet\.com\.hk$/i, "ETNet"],
  [/(?:^|\.)cninfo\.com\.cn$/i, "CNINFO"],
  [/(?:^|\.)cls\.cn$/i, "Cailian Press (CLS)"],
  [/(?:^|\.)data\.stats\.gov\.cn$/i, "China NBS"],
  [/(?:^|\.)hyperliquid\.xyz$/i, "Hyperliquid"],
  [/(?:^|\.)defillama\.com$/i, "DeFiLlama"],
  [/(?:^|\.)dune\.com$/i, "Dune Analytics"],
  [/(?:^|\.)birdeye\.so$/i, "Birdeye"],
  [/(?:^|\.)dexscreener\.com$/i, "DEX Screener"],
  [/(?:^|\.)tushare\.pro$/i, "Tushare Pro"],
  [/(?:^|\.)financialmodelingprep\.com$/i, "Financial Modeling Prep (FMP)"],
  [/(?:^|\.)polygon\.io$/i, "Polygon.io"],
  [/(?:^|\.)finnhub\.io$/i, "Finnhub"],
  [/(?:^|\.)alphavantage\.co$/i, "Alpha Vantage"],
  [/(?:^|\.)fintel\.io$/i, "Fintel"],
  [/(?:^|\.)stlouisfed\.org$/i, "FRED"],
  [/(?:^|\.)xueqiu\.com$/i, "Xueqiu"],
  [/(?:^|\.)tradingview\.com$/i, "TradingView"],
  [/(?:^|\.)coinmarketcap\.com$/i, "CoinMarketCap"],
  [/(?:^|\.)tradier\.com$/i, "Tradier"],
  [/(?:^|\.)alpaca\.markets$/i, "Alpaca"],
  [/(?:^|\.)(?:interactivebrokers\.com|ibkr\.com)$/i, "Interactive Brokers (IBKR)"],
  [/(?:^|\.)(?:longbridge\.(?:com|hk|sg)|longportapp\.com)$/i, "Longbridge"],
  [/(?:^|\.)polymarket\.com$/i, "Polymarket"],
  [/(?:^|\.)kalshi\.com$/i, "Kalshi"],
  [/(?:^|\.)fss\.or\.kr$/i, "OpenDART"],
  [/(?:^|\.)apewisdom\.io$/i, "ApeWisdom"],
  [/(?:^|\.)unusualwhales\.com$/i, "Unusual Whales"],
  [/(?:^|\.)sentisense\.ai$/i, "SentiSense"],
  [/(?:^|\.)equibles\.com$/i, "Equibles"],
];

export function normalizeDataProviders(providers: readonly string[]): string[] {
  const byLower = new Map<string, string>();
  for (const raw of providers) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parts = /^https?:\/\//i.test(trimmed) ? [trimmed] : trimmed.split(/\s+\/\s+/);
    for (const part of parts) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (!byLower.has(key)) byLower.set(key, cleaned);
    }
  }
  return [...byLower.values()].sort((a, b) => a.localeCompare(b));
}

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

const EXTRA_ENV_PREFIX_TO_PROVIDER: Readonly<Record<string, string>> = {
  LONGPORT: "Longbridge",
  LONGBRIDGE: "Longbridge",
  IBKR: "Interactive Brokers (IBKR)",
  OPENDART: "OpenDART",
  DART: "OpenDART",
  SENTISENSE: "SentiSense",
  EQUIBLES: "Equibles",
  UNUSUAL_WHALES: "Unusual Whales",
  DUNE: "Dune Analytics",
  BIRDEYE: "Birdeye",
};

export function mapHostToCanonicalProvider(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/^\.+|\.+$/g, "").replace(/:\d+$/, "");
  if (!host) return null;
  for (const [re, provider] of DOMAIN_TO_PROVIDER) {
    if (re.test(host)) return provider;
  }
  return null;
}

const ENV_PREFIX_TO_PROVIDER_MAP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [domain, prefixes] of Object.entries(GATED_DOMAIN_TO_ENV_PREFIXES)) {
    const provider = mapHostToCanonicalProvider(domain);
    if (!provider) continue;
    for (const p of prefixes) {
      map.set(p.toUpperCase(), provider);
    }
  }
  for (const [prefix, provider] of Object.entries(EXTRA_ENV_PREFIX_TO_PROVIDER)) {
    if (!map.has(prefix)) map.set(prefix, provider);
  }
  return map;
})();

export function mapEnvPrefixToCanonicalProvider(rawPrefix: string): string | null {
  const norm = rawPrefix.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!norm) return null;
  return ENV_PREFIX_TO_PROVIDER_MAP.get(norm) ?? ENV_PREFIX_TO_PROVIDER_MAP.get(norm.replace(/_/g, "")) ?? null;
}

const PROVIDER_TO_ALIASES_MAP: ReadonlyMap<string, readonly string[]> = (() => {
  const byProv = new Map<string, Set<string>>();
  for (const [prefix, provider] of ENV_PREFIX_TO_PROVIDER_MAP.entries()) {
    const provKey = provider.toLowerCase();
    let set = byProv.get(provKey);
    if (!set) {
      set = new Set();
      byProv.set(provKey, set);
    }
    const readable = prefix.toLowerCase().replace(/_/g, " ").trim();
    if (readable.length >= 3) set.add(readable);
  }
  const out = new Map<string, readonly string[]>();
  for (const [k, v] of byProv.entries()) out.set(k, [...v]);
  return out;
})();

export function getCanonicalProviderAliases(provider: string): readonly string[] {
  const canonical = mapEnvPrefixToCanonicalProvider(provider) ?? provider.trim();
  if (!canonical) return [];
  return PROVIDER_TO_ALIASES_MAP.get(canonical.toLowerCase()) ?? [];
}

const GATED_DOMAINS = Object.keys(GATED_DOMAIN_TO_ENV_PREFIXES);

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/gu;
const HOST_HOME_PATH_RE = /(?:\/Users\/[^\s"'`<>\\/]+|\/home\/[^\s"'`<>\\/]+|[A-Za-z]:[\\/]Users[\\/][^\s"'`<>\\/]+)/gu;
const SECRET_TOKEN_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{25,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gu;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,120}$/i;
const SAFE_GH_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const ALLOWED_HINT_FIRST_COMMANDS = new Set([
  "python", "python3", "py", "uv", "node", "nodejs", "npx", "tsx", "ts-node",
  "bash", "sh", "bun", "bunx", "deno", "ruby", "go", "rscript",
  "clawhub", "openclaw", "skillhub", "modelscope",
]);
const ALLOWED_VERSIONED_CMD_RE = /^(?:python(?:\d+(?:\.\d+)*)?|node(?:js)?\d+|ruby(?:\d+(?:\.\d+)*)?)$/i;
const DANGEROUS_HINT_COMMANDS = new Set([
  "env", "git", "eval", "exec", "curl", "wget", "rm", "rmdir", "sudo", "su", "chmod", "chown",
  "shutdown", "reboot", "halt", "poweroff", "mkfs", "dd", "kill", "pkill",
  "powershell", "pwsh", "nc", "netcat", "source", ".",
]);
const DANGEROUS_WRAPPER_FLAG_RE =
  /^(?:--split-string(?:=|$)|-S$|--eval(?:=|$)|--command(?:=|$)|--call(?:=|$)|--exec(?:=|$)|--import(?:=|$)|--loader(?:=|$)|--experimental-loader(?:=|$)|--require(?:=|$)|--preload(?:=|$)|--input-type(?:=|$)|--env-file(?:=|$))/;
const SCRIPT_ARG_RE = /^(?:\.\/|scripts\/)|\.[a-zA-Z0-9]{1,5}$/;
const SAFE_RELATIVE_SCRIPT_FIRST_TOKEN_RE =
  /^(?:\.\/|scripts\/)[A-Za-z0-9._/-]+\.(?:py|sh|bash|zsh|fish|ksh|csh|js|mjs|cjs|ts|tsx|jsx|ps1|psm1|bat|cmd|rb|go|r|php|pl|pm|lua|jl)$/i;
const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "csh", "tcsh"]);
const PYTHON_BINARY_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py)$/i;
const NODE_BINARY_RE = /^(?:node(?:js)?|bun|deno|tsx|ts-node)(?:\d+(?:\.\d+)*)?$/i;
const EVAL_FLAG_BINARY_RE = /^(?:ruby|perl|rscript)(?:\d+(?:\.\d+)*)?$/i;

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
  if (/^(?:data|file|javascript|blob):/i.test(candidate)) return true;
  if (/^[a-z]+:\/\//i.test(candidate)) return false;
  if (/^[A-Za-z]:[\\/]/.test(candidate)) return true;
  if (/^\\\\/.test(candidate) || /^\/\//.test(candidate)) return true;
  const norm = candidate.replace(/\\/g, "/");
  return (
    norm === "~" ||
    norm.startsWith("~/") ||
    norm.startsWith("/") ||
    norm.split("/").some((seg) => seg === "..")
  );
}

function hasUnsafeShellTokenUsage(tokens: readonly string[]): boolean {
  const firstRaw = tokens[0] ?? "";
  if (!firstRaw || firstRaw.startsWith("-")) return true;
  if (hasUnsafePathToken(firstRaw)) return true;
  const firstNorm = firstRaw.replace(/\\/g, "/");
  const isSafeRelScript =
    SAFE_RELATIVE_SCRIPT_FIRST_TOKEN_RE.test(firstNorm) && !firstNorm.split("/").some((seg) => seg === "..");
  if (!isSafeRelScript) {
    if (firstNorm.includes("/")) return true;
    const firstLower = firstNorm.toLowerCase();
    const atIdxFirst = firstLower.lastIndexOf("@");
    const firstBase = atIdxFirst > 0 ? firstLower.slice(0, atIdxFirst) : firstLower;
    if (DANGEROUS_HINT_COMMANDS.has(firstBase)) return true;
    if (!ALLOWED_HINT_FIRST_COMMANDS.has(firstBase) && !ALLOWED_VERSIONED_CMD_RE.test(firstBase)) return true;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (hasUnsafePathToken(tok)) return true;
    if (i > 0 && DANGEROUS_WRAPPER_FLAG_RE.test(tok)) return true;
    if (/^[a-z]+:\/\//i.test(tok) || tok.startsWith("-")) continue;
    const baseRaw = path.posix.basename(tok.replace(/\\/g, "/")).toLowerCase();
    const atIdx = baseRaw.lastIndexOf("@");
    const base = atIdx > 0 ? baseRaw.slice(0, atIdx) : baseRaw;
    if (DANGEROUS_HINT_COMMANDS.has(base)) return true;
    const isShell = SHELL_BINARIES.has(base) || base === "npx" || base === "bunx";
    if (base === "go" && (i + 1 >= tokens.length || tokens[i + 1] !== "run")) {
      return true;
    }
    const isStrictInterpreter =
      SHELL_BINARIES.has(base) ||
      PYTHON_BINARY_RE.test(base) ||
      NODE_BINARY_RE.test(base) ||
      EVAL_FLAG_BINARY_RE.test(base);
    if (isStrictInterpreter && i + 1 < tokens.length && tokens[i + 1].startsWith("-")) {
      return true;
    }
    const isPython = PYTHON_BINARY_RE.test(base);
    const isNode = NODE_BINARY_RE.test(base);
    const isEvalBin = EVAL_FLAG_BINARY_RE.test(base);
    if (isShell || isPython || isNode || isEvalBin) {
      for (let j = i + 1; j < tokens.length; j += 1) {
        const arg = tokens[j];
        if (arg === "--") break;
        const prev = j > i + 1 ? tokens[j - 1] : "";
        const prevCouldTakeValue = prev.startsWith("-") && !prev.includes("=");
        if (!arg.startsWith("-") && SCRIPT_ARG_RE.test(arg) && !prevCouldTakeValue) break;
        if (
          isShell &&
          (/^-[A-Za-z]*c/i.test(arg) ||
            arg === "--command" ||
            arg.startsWith("--command=") ||
            arg === "--call" ||
            arg.startsWith("--call=") ||
            arg === "--exec" ||
            arg.startsWith("--exec="))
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

export const MAX_SUMMARY_CHARS = 260;
export const MAX_EXPECTED_INPUT_CHARS = 200;
export const MAX_EXPECTED_OUTPUT_CHARS = 200;
export const MAX_DRIFT_NOTE_CHARS = 260;
export const MAX_SECURITY_NOTE_CHARS = 260;
export const MAX_CREDENTIAL_RATIONALE_CHARS = 140;
export const MAX_CAPABILITIES_COUNT = 5;
export const MAX_CAPABILITY_CHARS = 200;
export const MAX_LIMITATIONS_COUNT = 3;
export const MAX_LIMITATION_CHARS = 200;
export const MAX_QUICK_START_HINTS_COUNT = 2;
export const MAX_QUICK_START_HINT_CHARS = 200;

const LEGACY_REMOVED_WARNINGS = new Set([
  "source_zip_missing_locally",
  "stub_or_mock_script",
  "partial_or_hardcoded_script",
  "doc_code_mismatch",
]);

export function cleanCardWarnings(warnings: readonly string[]): string[] {
  return [...new Set(warnings.filter((w) => w && !LEGACY_REMOVED_WARNINGS.has(w)))].sort();
}

export function truncateAtWordBoundary(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let end = maxLen;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  if (end <= 0) return "";
  const slice = text.slice(0, end);
  const nextChar = text[end] ?? "";
  if (!nextChar || /[\s,;:.!?)\]\u3000-\u303f\uff00-\uffef]/.test(nextChar)) {
    return slice.trimEnd();
  }
  const lastBreak = slice.search(/[\s,;:.!?][^\s,;:.!?]*$/);
  if (lastBreak >= Math.floor(end * 0.65)) {
    return slice.slice(0, lastBreak).trimEnd();
  }
  return slice.trimEnd();
}

export function sanitizeCardText(input: string, maxLen = 240): string {
  const cleaned = input
    .replace(CTRL_CHARS_RE, " ")
    .replace(HOST_HOME_PATH_RE, "<home>")
    .replace(SECRET_TOKEN_RE, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
  return sanitizeUtf16(truncateAtWordBoundary(cleaned, maxLen));
}

export function sanitizeQuickStartHint(input: string): string | null {
  if (!input || /[\r\n\0]/.test(input)) return null;
  if (/[A-Za-z]:[\\/]/.test(input) || /(?:^|\s)\\\\/.test(input)) return null;
  const cleaned = sanitizeCardText(input, MAX_QUICK_START_HINT_CHARS);
  if (!cleaned) return null;
  const tokens = tokenizeShellHint(cleaned);
  if (!tokens || hasUnsafeShellTokenUsage(tokens)) return null;
  return cleaned;
}

export function canonicalGithubTargetKey(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) return null;
    const rawParts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (rawParts.length < 2) return null;
    const owner = rawParts[0].toLowerCase();
    const repo = rawParts[1].toLowerCase().replace(/\.git$/i, "");
    if (!owner || !repo) return null;
    if (rawParts.length >= 4 && (rawParts[2] === "tree" || rawParts[2] === "blob")) {
      const ref = rawParts[3];
      const subParts = rawParts.slice(4);
      if (subParts.length > 0 && /^skill\.md$/i.test(subParts[subParts.length - 1] ?? "")) {
        subParts.pop();
      }
      const subpath = subParts.join("/");
      return subpath ? `github:${owner}/${repo}@${ref}/${subpath}` : `github:${owner}/${repo}@${ref}`;
    }
    return `github:${owner}/${repo}`;
  } catch {
    return null;
  }
}

const ENV_KEY_RE = /\b(?:[A-Z][A-Z0-9_]*(?:_API_KEY_ID|_ACCESS_KEY_ID|_KEY_ID|_API_KEY|_APIKEY|_TOKEN|_SECRET|_SECRET_KEY|_PASSWORD|_CREDENTIALS?|_USER_AGENT|_IDENTITY|_API_BASE|_BASE_URL|_URL|_ENDPOINT|_HOST|_PORT|_PATH|_DIR|_ENV_FILE|_USER_ID|_CHAT_ID|_CLIENT_ID|_APP_ID|_EMAIL)|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|USER_AGENT|API_BASE)\b/gu;
const CODE_ENV_READ_RE = /(?:os\.environ(?:\.get)?|os\.getenv|process\.env)\s*(?:\[\s*["']|\(\s*["']|\.)([A-Z][A-Z0-9_]{2,60})\b/g;
export const SYSTEM_POSIX_ENV_VARS = new Set([
  "PATH", "HOME", "PWD", "SHELL", "USER", "PORT", "HOST", "LANG", "TERM", "TZ", "TMPDIR", "PYTHONPATH", "NODE_ENV",
  "FORCE_COLOR", "NO_COLOR", "CLICOLOR", "CLICOLOR_FORCE", "COLORTERM",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  "LOG_LEVEL", "DEBUG", "VERBOSE", "CI", "GITHUB_ACTIONS",
]);
const PLACEHOLDER_ENV_RE = /^(?:YOUR|MY|THE|EXAMPLE|TEST|DEMO|SAMPLE|REPLACE|INSERT|XXX|FOO|BAR|PASTE|DUMMY)_/u;
const PROVIDED_ENV_KEYS = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "LLM_API_KEY"]);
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
    implementationQuality: { type: "string", enum: ["code_implementation", "doc_code_mismatch", "stub_or_mock", "no_code"] },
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
    "quickStartHints",
  ],
} as const;

function parseHostname(url: string): string | null {
  try {
    const cleanUrl = url.replace(/[.,;:!?]+$/, "");
    const h = new URL(cleanUrl).hostname.toLowerCase().replace(/^www\./, "");
    if (
      !h ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) ||
      PLATFORM_HOSTS.has(h) ||
      PLACEHOLDER_TLD_RE.test(h)
    ) {
      return null;
    }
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

export function readPreStripEvidenceFromZip(
  zipPath: string,
  rootDir = "",
): PreStripSecurityEvidence {
  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (rootNorm && rootNorm.split("/").some((seg) => seg === "." || seg === "..")) {
    return {
      status: "incomplete",
      signals: [],
      snippets: [],
      evidenceFiles: [],
      scannedNodeModulesFiles: 0,
      skippedEntries: 0,
      incompleteReason: "invalid_root_dir",
    };
  }
  const buf = new Uint8Array(fs.readFileSync(zipPath));
  const { ok, entries, allArchivePaths, oversizedFiles, exceededTotal } = streamingUnzipBounded(buf, {
    maxFileBytes: 512 * 1024,
    maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
    failOnFileOversize: false,
    filter: isNodeModulesScriptPath,
  });
  let payloadOk = ok;
  let totalExceeded = exceededTotal;
  if (payloadOk) {
    const verified = verifyZipPayloadsWithZlib(buf, MAX_TOTAL_DECOMPRESSED);
    if (!verified.ok) {
      payloadOk = false;
      if (verified.exceededTotal) totalExceeded = true;
    }
  }
  return scanPreStripEntries(entries, allArchivePaths, rootNorm, {
    oversizedFiles,
    exceededTotal: totalExceeded,
    archiveUnreadable: !payloadOk,
  });
}

function readPackageFromZipInternal(
  zipPath: string,
  rootDir: string,
  includePreStrip: boolean,
): { textEntries: PackageTextEntry[]; preStripEvidence: PreStripSecurityEvidence } {
  const buf = new Uint8Array(fs.readFileSync(zipPath));
  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (rootNorm && rootNorm.split("/").some((seg) => seg === "." || seg === "..")) {
    return {
      textEntries: [],
      preStripEvidence: {
        status: "incomplete",
        signals: [],
        snippets: [],
        evidenceFiles: [],
        scannedNodeModulesFiles: 0,
        skippedEntries: 0,
        incompleteReason: "invalid_root_dir",
      },
    };
  }
  const fastTextFilter = includePreStrip
    ? undefined
    : (rawName: string): boolean => {
        const clean = cleanArchiveRelPath(rawName);
        if (!clean) return false;
        if (rootNorm && clean !== rootNorm && !clean.startsWith(`${rootNorm}/`) && !clean.includes(`/${rootNorm}/`)) {
          return false;
        }
        const ext = path.extname(clean).toLowerCase();
        const base = path.basename(clean);
        const lowerBase = base.toLowerCase();
        return (
          TEXT_EXTS.has(ext) ||
          base === "Pipfile" ||
          base === "Makefile" ||
          lowerBase === "bun.lock" ||
          lowerBase === "bun.lockb"
        );
      };
  const { ok, entries, allArchivePaths, oversizedFiles, exceededTotal } = streamingUnzipBounded(buf, {
    maxFileBytes: READ_ZIP_MAX_FILE_BYTES,
    maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
    failOnFileOversize: false,
    ...(fastTextFilter ? { filter: fastTextFilter } : {}),
  });
  const preStripEvidence: PreStripSecurityEvidence = includePreStrip
    ? scanPreStripEntries(entries, allArchivePaths, rootNorm, {
        oversizedFiles,
        exceededTotal,
        archiveUnreadable: !ok,
      })
    : {
        status: "completed",
        signals: [],
        snippets: [],
        evidenceFiles: [],
        scannedNodeModulesFiles: 0,
        skippedEntries: 0,
      };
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
    if (!isKept(rel, bytes.byteLength) && path.basename(rel) !== "Pipfile" && path.basename(rel).toLowerCase() !== "bun.lockb") continue;
    seenRel.add(rel);
    const ext = path.extname(rel).toLowerCase();
    const base = path.basename(rel);
    const isText = (TEXT_EXTS.has(ext) || base === "Pipfile" || base === "Makefile") && base.toLowerCase() !== "bun.lockb";
    out.push({
      rel,
      size: bytes.byteLength,
      text: isText ? Buffer.from(bytes).toString("utf8") : null,
    });
  }
  for (const skipped of oversizedFiles) {
    const rel = scopeRel(skipped.rawName);
    if (!rel || seenRel.has(rel)) continue;
    if (!isKept(rel) && path.basename(rel) !== "Pipfile" && path.basename(rel).toLowerCase() !== "bun.lockb") continue;
    seenRel.add(rel);
    out.push({ rel, size: skipped.size, text: null });
  }
  if (
    exceededTotal &&
    !out.some(
      (item) =>
        item.text === null &&
        (SCRIPT_EXT_RE.test(item.rel) || COMPANION_DOC_EXT_RE.test(item.rel)) &&
        !/(^|\/)(test_|tests\/)/.test(item.rel),
    )
  ) {
    out.push({ rel: "__uninspected_archive__.py", size: MAX_TOTAL_DECOMPRESSED, text: null });
  }
  return {
    textEntries: out.sort((a, b) => a.rel.localeCompare(b.rel)),
    preStripEvidence,
  };
}

export function readPackageAuditFromZip(
  zipPath: string,
  rootDir = "",
): { textEntries: PackageTextEntry[]; preStripEvidence: PreStripSecurityEvidence } {
  return readPackageFromZipInternal(zipPath, rootDir, true);
}

export function readPackageTextEntriesFromZip(zipPath: string, rootDir = ""): PackageTextEntry[] {
  return readPackageFromZipInternal(zipPath, rootDir, false).textEntries;
}

export interface StaticReconcileZipResult {
  textEntries: PackageTextEntry[] | null;
  complete: boolean;
  integrityOk: boolean;
  archiveOk: boolean;
  exceededTotal: boolean;
  hasUnextractedTextEntries: boolean;
  missingExpectedPaths: string[];
}

function isStaticTextPath(rel: string): boolean {
  const ext = path.extname(rel).toLowerCase();
  const base = path.basename(rel);
  const lowerBase = base.toLowerCase();
  return (TEXT_EXTS.has(ext) || base === "Pipfile" || base === "Makefile" || lowerBase === "bun.lock") && lowerBase !== "bun.lockb";
}

function isStaticScannablePath(rel: string): boolean {
  return isStaticTextPath(rel) || path.basename(rel).toLowerCase() === "bun.lockb";
}

function hasUnverifiedCleanFallbackFiles(
  files: readonly { path: string }[],
  entryPath?: string | null,
): boolean {
  const normEntry = (entryPath || "SKILL.md").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (isPlatformWrapperFile(normEntry)) return true;
  for (const f of files) {
    if (!isPlatformWrapperFile(f.path)) continue;
    const norm = f.path.replace(/\\/g, "/").toLowerCase();
    const base = norm.split("/").pop() ?? "";
    if (norm === normEntry || base === "skill.md") {
      return true;
    }
    if (PLATFORM_WRAPPER_BASENAMES.has(base)) continue;
    if (
      SCRIPT_EXT_RE.test(norm) ||
      COMPANION_DOC_EXT_RE.test(norm) ||
      !base.startsWith("._")
    ) {
      return true;
    }
  }
  return false;
}

function hasUnextractedOversizedAuthorFile(
  oversizedFiles: readonly { rawName: string; size: number }[],
  allArchivePaths: readonly string[],
  rootNorm: string,
  entryPath?: string | null,
): boolean {
  if (oversizedFiles.length === 0) return false;
  const wrapper = detectArchiveWrapper(allArchivePaths, rootNorm);
  for (const skipped of oversizedFiles) {
    const clean = cleanArchiveRelPath(skipped.rawName);
    if (!clean) continue;
    let rel = wrapper && clean.startsWith(wrapper) ? clean.slice(wrapper.length) : clean;
    if (!rel) continue;
    if (rootNorm) {
      if (rel === rootNorm || !rel.startsWith(`${rootNorm}/`)) continue;
      rel = rel.slice(rootNorm.length + 1);
    }
    if (!rel || isExcludedScopedRelPath(rel)) continue;
    if (isPlatformWrapperFile(rel) && !hasUnverifiedCleanFallbackFiles([{ path: rel }], entryPath)) continue;
    if (isKept(rel) || path.basename(rel) === "Pipfile") return true;
  }
  return false;
}

export function readPackageForStaticReconcile(
  zipPath: string,
  opts: {
    rootDir?: string | null;
    entryPath?: string | null;
    packageSha256?: string | null;
    cleanPackageSha256?: string | null;
    skillMdSha256?: string | null;
    fileTreeJson?: string | null;
  } = {},
): StaticReconcileZipResult {
  const rootNorm = (opts.rootDir ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (rootNorm && rootNorm.split("/").some((seg) => seg === "." || seg === "..")) {
    return {
      textEntries: null,
      complete: false,
      integrityOk: false,
      archiveOk: false,
      exceededTotal: false,
      hasUnextractedTextEntries: false,
      missingExpectedPaths: [],
    };
  }
  let buf: Uint8Array;
  try {
    buf = new Uint8Array(fs.readFileSync(zipPath));
  } catch {
    return {
      textEntries: null,
      complete: false,
      integrityOk: false,
      archiveOk: false,
      exceededTotal: false,
      hasUnextractedTextEntries: false,
      missingExpectedPaths: [],
    };
  }
  const rootFilter = rootNorm
    ? (rawName: string): boolean => {
        const clean = cleanArchiveRelPath(rawName);
        if (!clean) return false;
        return clean === rootNorm || clean.startsWith(`${rootNorm}/`) || clean.includes(`/${rootNorm}/`);
      }
    : undefined;
  const { ok, entries, allArchivePaths, oversizedFiles, exceededTotal } = streamingUnzipBounded(buf, {
    maxFileBytes: MAX_FILE_BYTES,
    maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
    failOnFileOversize: false,
    ...(rootFilter ? { filter: rootFilter } : {}),
  });
  if (!ok || exceededTotal) {
    return {
      textEntries: null,
      complete: false,
      integrityOk: false,
      archiveOk: ok,
      exceededTotal,
      hasUnextractedTextEntries: false,
      missingExpectedPaths: [],
    };
  }

  let integrityOk = true;
  let usedCleanFallback = false;
  if (opts.packageSha256 || opts.skillMdSha256) {
    const hashed = hashEntries(entries, rootNorm, opts.entryPath, allArchivePaths);
    if (opts.packageSha256) {
      const pkgMatch = hashed.packageHash === opts.packageSha256;
      const cleanHash =
        !pkgMatch && opts.cleanPackageSha256 ? computeCleanPackageSha256(hashed.files) : null;
      const cleanMatch = Boolean(
        opts.cleanPackageSha256 &&
          cleanHash !== null &&
          cleanHash === opts.cleanPackageSha256 &&
          !hasUnverifiedCleanFallbackFiles(hashed.files, opts.entryPath) &&
          !hasUnextractedOversizedAuthorFile(oversizedFiles, allArchivePaths, rootNorm, opts.entryPath),
      );
      integrityOk = pkgMatch || cleanMatch;
      usedCleanFallback = !pkgMatch && cleanMatch;
    } else if (opts.skillMdSha256) {
      integrityOk = hashed.skillMdSha256 === opts.skillMdSha256;
    }
  }
  if (!integrityOk) {
    return {
      textEntries: null,
      complete: false,
      integrityOk: false,
      archiveOk: true,
      exceededTotal: false,
      hasUnextractedTextEntries: false,
      missingExpectedPaths: [],
    };
  }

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

  const MAX_STATIC_TEXT_BYTES = 512 * 1024;
  const out: PackageTextEntry[] = [];
  const seenRel = new Set<string>();
  const entryByRel = new Map<string, PackageTextEntry>();
  const bytesByRel = new Map<string, Uint8Array>();
  const oversizedSizeByRel = new Map<string, number>();
  for (const rawName of Object.keys(entries)) {
    const rel = scopeRel(rawName);
    if (!rel) continue;
    const bytes = entries[rawName];
    const base = path.basename(rel);
    const lowerBase = base.toLowerCase();
    if (!isKept(rel, bytes.byteLength) && base !== "Pipfile" && lowerBase !== "bun.lockb") continue;
    bytesByRel.set(rel, bytes);
    if (!isStaticScannablePath(rel) && !SCRIPT_EXT_RE.test(rel) && !COMPANION_DOC_EXT_RE.test(rel)) continue;
    seenRel.add(rel);
    const isText = isStaticTextPath(rel) && bytes.byteLength <= MAX_STATIC_TEXT_BYTES;
    const item: PackageTextEntry = {
      rel,
      size: bytes.byteLength,
      text: isText ? Buffer.from(bytes).toString("utf8") : null,
    };
    out.push(item);
    entryByRel.set(rel, item);
  }
  for (const skipped of oversizedFiles) {
    const rel = scopeRel(skipped.rawName);
    if (!rel) continue;
    if (!bytesByRel.has(rel)) {
      oversizedSizeByRel.set(rel, skipped.size);
    }
    if (!SCRIPT_EXT_RE.test(rel) && !COMPANION_DOC_EXT_RE.test(rel) && !isStaticTextPath(rel)) continue;
    if (seenRel.has(rel)) continue;
    if (!isKept(rel) && path.basename(rel) !== "Pipfile") continue;
    seenRel.add(rel);
    const item: PackageTextEntry = { rel, size: skipped.size, text: null };
    out.push(item);
    entryByRel.set(rel, item);
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));

  const hasUnextractedTextEntries = out.some(
    (item) =>
      item.text === null &&
      (SCRIPT_EXT_RE.test(item.rel) || COMPANION_DOC_EXT_RE.test(item.rel) || isStaticTextPath(item.rel)),
  );

  const missingExpectedPaths: string[] = [];
  let fileTreeValid = true;
  let companionDigestMismatch = false;
  if (opts.fileTreeJson && opts.fileTreeJson.trim().length > 0) {
    try {
      const parsedTree = JSON.parse(opts.fileTreeJson) as unknown;
      if (!Array.isArray(parsedTree)) {
        fileTreeValid = false;
      } else {
        for (const rawItem of parsedTree) {
          const isValidString = typeof rawItem === "string" && rawItem.trim().length > 0;
          const isValidObj =
            rawItem !== null &&
            typeof rawItem === "object" &&
            !Array.isArray(rawItem) &&
            typeof (rawItem as { path?: unknown }).path === "string" &&
            (rawItem as { path: string }).path.trim().length > 0;
          if (!isValidString && !isValidObj) {
            fileTreeValid = false;
            continue;
          }
          const rawPath = isValidString ? rawItem : (rawItem as { path: string }).path;
          const normPath = cleanArchiveRelPath(rawPath.replace(/^\.\//, ""));
          if (!normPath) {
            fileTreeValid = false;
            continue;
          }
          if (isExcludedScopedRelPath(normPath)) continue;
          if (usedCleanFallback && isPlatformWrapperFile(normPath)) continue;
          const base = path.basename(normPath);
          const lowerBase = base.toLowerCase();
          if (!isKept(normPath) && base !== "Pipfile" && lowerBase !== "bun.lockb") continue;

          if (isValidObj) {
            const rec = rawItem as { sha256?: unknown; size?: unknown };
            const expectedSha = typeof rec.sha256 === "string" ? rec.sha256.trim().toLowerCase() : "";
            const expectedSize =
              typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0 ? rec.size : null;
            const actualBytes = bytesByRel.get(normPath);
            const actualSize = actualBytes ? actualBytes.byteLength : oversizedSizeByRel.get(normPath);
            if (expectedSha) {
              if (!actualBytes || sha256Hex(actualBytes) !== expectedSha) {
                companionDigestMismatch = true;
              }
            }
            if (expectedSize !== null) {
              if (actualSize === undefined || actualSize !== expectedSize) {
                companionDigestMismatch = true;
              }
            }
          }

          if (!isStaticScannablePath(normPath) && !SCRIPT_EXT_RE.test(normPath) && !COMPANION_DOC_EXT_RE.test(normPath)) {
            continue;
          }
          const found = entryByRel.get(normPath);
          if (!found || (lowerBase !== "bun.lockb" && found.text === null)) {
            missingExpectedPaths.push(normPath);
          }
        }
      }
    } catch {
      fileTreeValid = false;
    }
  }

  if (companionDigestMismatch) {
    return {
      textEntries: null,
      complete: false,
      integrityOk: false,
      archiveOk: true,
      exceededTotal: false,
      hasUnextractedTextEntries: false,
      missingExpectedPaths,
    };
  }

  const complete =
    out.length > 0 && !hasUnextractedTextEntries && missingExpectedPaths.length === 0 && fileTreeValid;
  return {
    textEntries: out.length > 0 ? out : null,
    complete,
    integrityOk: true,
    archiveOk: true,
    exceededTotal: false,
    hasUnextractedTextEntries,
    missingExpectedPaths,
  };
}

export function verifyPackageZipIntegrity(
  zipPath: string,
  expected: {
    rootDir?: string | null;
    entryPath?: string | null;
    packageSha256?: string | null;
    cleanPackageSha256?: string | null;
    skillMdSha256?: string | null;
  },
): boolean {
  if (!expected.packageSha256 && !expected.skillMdSha256) return true;
  try {
    const buf = new Uint8Array(fs.readFileSync(zipPath));
    const { ok, entries, allArchivePaths, oversizedFiles, exceededTotal } = streamingUnzipBounded(buf, {
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
      failOnFileOversize: false,
    });
    if (!ok || exceededTotal) return false;
    const rootNorm = (expected.rootDir ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const hashed = hashEntries(entries, rootNorm, expected.entryPath, allArchivePaths);
    if (expected.packageSha256) {
      if (hashed.packageHash === expected.packageSha256) return true;
      const cleanHash = expected.cleanPackageSha256 ? computeCleanPackageSha256(hashed.files) : null;
      return Boolean(
        expected.cleanPackageSha256 &&
          cleanHash !== null &&
          cleanHash === expected.cleanPackageSha256 &&
          !hasUnverifiedCleanFallbackFiles(hashed.files, expected.entryPath) &&
          !hasUnextractedOversizedAuthorFile(oversizedFiles, allArchivePaths, rootNorm, expected.entryPath),
      );
    }
    if (expected.skillMdSha256 && hashed.skillMdSha256 !== expected.skillMdSha256) return false;
    return true;
  } catch {
    return false;
  }
}

function asPlainRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

const CONFIG_ONLY_ENV_RE = /(?:^|_)(?:USER_AGENT|IDENTITY|HOST|PORT|URL|BASE|BASE_URL|ENDPOINT|PATH|DIR|USER_ID|CHAT_ID|EMAIL)$/i;
const FILE_PATH_NON_SECRET_ENV_RE = /(?:^|_)(?:TOKEN|COOKIE|SESSION|CACHE)_(?:PATH|DIR)$/i;
const SECRET_BEARING_ENV_RE = /(?:^|_)(?:DATABASE|DB|POSTGRES|PG|MYSQL|REDIS|MONGO|AMQP|KAFKA|WEBHOOK|CALLBACK|SECRET|TOKEN|AUTH|PRIVATE|SIGNED|PASS|PASSWORD|KEY)(?:_|$)/i;
const GENERIC_INTERNAL_CONFIG_EXACT = new Set([
  "HOST", "PORT", "URL", "BASE", "BASE_URL", "API_BASE", "API_URL", "RESOURCE_URL",
  "ENDPOINT", "USER_AGENT", "DB_PATH", "CONFIG_PATH",
  "FORCE_COLOR", "NO_COLOR", "CLICOLOR", "CLICOLOR_FORCE", "COLORTERM",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  "LOG_LEVEL", "DEBUG", "VERBOSE", "CI", "GITHUB_ACTIONS",
]);
const GENERIC_INTERNAL_DIR_PATH_RE = /^(?:(?:SKILL|SCRIPT|SCRIPTS|CLAUDE_SKILL|AGENT_SKILL|DATA|CACHE|OUTPUT|OUT|CONFIG|LOG|LOGS|ROOT|INSTALL|BASE|WORK|WORKSPACE|PROJECT|TEMP|TMP|HOME|REPORT|REPORTS|STATE|STORAGE|REPO|MODULE|PLUGIN|VENV|PYTHON|BIN|TEST|TESTS|DEFAULT_[A-Z0-9_]+)_(?:DIR|PATH)|DEFAULT_(?:API_URL|BASE_URL|ENDPOINT|URL|HOST|PORT)|XDG_[A-Z0-9_]+)$/i;

export function isConfigOnlyEnvVar(envVar: string): boolean {
  const trimmed = envVar.trim();
  if (!CONFIG_ONLY_ENV_RE.test(trimmed)) return false;
  if (FILE_PATH_NON_SECRET_ENV_RE.test(trimmed)) return true;
  return !SECRET_BEARING_ENV_RE.test(trimmed);
}

const FRONTMATTER_KV_RE = /^([A-Za-z0-9_-]+):\s*(.*)$/;

function hasUnescapedClosingQuote(line: string, quote: "\"" | "'", startIdx: number): boolean {
  for (let i = startIdx; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "\"" && ch === "\\") {
      i += 1;
      continue;
    }
    if (quote === "'" && ch === "'" && line[i + 1] === "'") {
      i += 1;
      continue;
    }
    if (ch === quote) {
      const rest = line.slice(i + 1).trim();
      if (!rest || rest.startsWith("#")) return true;
    }
  }
  return false;
}

function stripUnquotedInlineYamlComment(val: string): string {
  return val.replace(/(?:^|\s)#.*$/, "").trimEnd();
}

function updateYamlFlowBalance(
  line: string,
  state: { bracket: number; brace: number },
): void {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\"") inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) break;
    else if (ch === "[") state.bracket += 1;
    else if (ch === "]") state.bracket = Math.max(0, state.bracket - 1);
    else if (ch === "{") state.brace += 1;
    else if (ch === "}") state.brace = Math.max(0, state.brace - 1);
  }
}

export function detectInvalidFrontmatterYaml(skillMd: string): { invalid: boolean; reason: string } {
  const cleaned = skillMd.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { invalid: false, reason: "" };
  let closingIdx = -1;
  const limit = Math.min(lines.length, 200);
  for (let i = 1; i < limit; i += 1) {
    if (lines[i].trim() === "---") {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx < 0) return { invalid: false, reason: "" };

  let blockScalarIndent = -1;
  let openQuote: "\"" | "'" | null = null;
  const flowState = { bracket: 0, brace: 0 };
  for (let i = 1; i < closingIdx; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    const indent = rawLine.length - rawLine.trimStart().length;
    if (blockScalarIndent >= 0) {
      if (!trimmed || indent > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }
    if (/^[ ]*\t/.test(rawLine)) {
      return { invalid: true, reason: "tab indentation in YAML frontmatter" };
    }
    if (openQuote !== null) {
      if (indent === 0 && FRONTMATTER_KV_RE.test(rawLine)) {
        return { invalid: true, reason: "unclosed quoted scalar in YAML frontmatter" };
      }
      if (hasUnescapedClosingQuote(rawLine, openQuote, 0)) {
        openQuote = null;
      }
      continue;
    }
    if (flowState.bracket > 0 || flowState.brace > 0) {
      updateYamlFlowBalance(rawLine, flowState);
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kv = FRONTMATTER_KV_RE.exec(rawLine.trimStart());
    if (!kv) continue;
    const val = kv[2].trim();
    if (!val || val.startsWith("#")) continue;
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(val)) {
      blockScalarIndent = indent;
      continue;
    }
    if (val.startsWith("[") || val.startsWith("{")) {
      updateYamlFlowBalance(val, flowState);
      continue;
    }
    if (val.startsWith("\"") || val.startsWith("'")) {
      const q = val[0] as "\"" | "'";
      if (!hasUnescapedClosingQuote(val, q, 1)) {
        openQuote = q;
      }
      continue;
    }
    const scalarBody = stripUnquotedInlineYamlComment(val).trim();
    if (/:\s/.test(scalarBody) && !/^https?:\/\/\S+$/i.test(scalarBody)) {
      return { invalid: true, reason: "unquoted colon-space in YAML scalar" };
    }
  }
  if (openQuote !== null) {
    return { invalid: true, reason: "unclosed quoted scalar in YAML frontmatter" };
  }
  if (flowState.bracket > 0 || flowState.brace > 0) {
    return { invalid: true, reason: "unclosed flow collection in YAML frontmatter" };
  }
  return { invalid: false, reason: "" };
}

export function isGenericInternalConfigEnvVar(envVar: string): boolean {
  const trimmed = envVar.trim().toUpperCase();
  if (!trimmed) return true;
  if (GENERIC_INTERNAL_CONFIG_EXACT.has(trimmed)) return true;
  return GENERIC_INTERNAL_DIR_PATH_RE.test(trimmed);
}

export function filterUserFacingConfigEnvVars(vars: readonly string[]): string[] {
  return [...new Set(vars.map((v) => v.trim()).filter((v) => v.length > 0 && !isGenericInternalConfigEnvVar(v)))].sort();
}

const NAMED_MCP_TOKEN_RE = /\b([a-z][a-z0-9_-]{1,36}-mcp)\b/gi;
const NAMED_MCP_TOOL_CALL_RE = /\bmcp__([a-z][a-z0-9_-]{1,36})__[a-z0-9_-]+\b/gi;
const NAMED_MCP_SERVER_PHRASE_RE = /(?:(?<![A-Za-z0-9._-])(\*{1,2}|`)([A-Za-z][A-Za-z0-9_-]{1,36})\1|(?<![A-Za-z0-9*._-])([A-Za-z][A-Za-z0-9_-]{1,36}))\s+MCP\s+server\b/gi;
const MCP_SERVER_STOP_WORDS = new Set([
  "the", "this", "that", "your", "our", "any", "external", "local", "remote", "connected",
  "broker", "custom", "dedicated", "paid", "free", "optional", "required", "available",
  "running", "configured", "target", "primary", "official", "public", "private", "new",
  "single", "standard",
]);
const PREREQ_SKILL_LINE_RE = /(?:depends?\s+on|requires?|prerequisite|install\s+first|complement|companion|\u524d\u7f6e|\u4f9d\u8d56|\u914d\u5408)[^\n]{0,80}?\b([a-z][a-z0-9-]{2,40}-(?:data|skill|search|fetcher|stock|financial|analysis))\b/gi;
const CLI_TOOL_RE = /\b(mcporter|pdftotext|tesseract|ffmpeg|docker|uvx?|gh|bird)\b/g;

function extractBalancedObjectText(raw: string, openBraceIdx: number, maxLen = 6000): string {
  let depth = 0;
  let inString = false;
  let escaped = false;
  const limit = Math.min(raw.length, openBraceIdx + maxLen);
  for (let i = openBraceIdx; i < limit; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return raw.slice(openBraceIdx + 1, i);
    }
  }
  return raw.slice(openBraceIdx + 1, limit);
}

const CLI_NEGATION_CLAUSE_RE = /\b(?:no|not|without|don'?t\s+need|does\s+not\s+require|optional(?:ly)?)\b[^.!?;]{0,60}\b(?:docker|ffmpeg|pdftotext|tesseract|uvx?|mcporter|gh|bird)\b/i;

function extractExternalDependencies(
  docCorpusRaw: string,
  skillMd: string,
  selfName: string,
): ExternalDependencies {
  const mcps = new Set<string>();
  for (const m of docCorpusRaw.matchAll(/"mcpServers"\s*:\s*\{/gi)) {
    const openIdx = m.index + m[0].length - 1;
    const block = extractBalancedObjectText(docCorpusRaw, openIdx);
    try {
      const parsed = JSON.parse(`{${block}}`) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const k of Object.keys(parsed)) {
          if (/^[A-Za-z0-9._-]{2,48}$/.test(k)) mcps.add(k);
        }
        continue;
      }
    } catch {
    }
    for (const keyMatch of block.matchAll(/"([A-Za-z0-9._-]{2,48})"\s*:\s*\{/g)) {
      if (keyMatch[1] !== "env" && keyMatch[1] !== "headers") {
        mcps.add(keyMatch[1]);
      }
    }
  }
  for (const m of docCorpusRaw.matchAll(NAMED_MCP_TOKEN_RE)) {
    const tok = m[1].toLowerCase();
    if (tok !== "your-mcp" && tok !== "my-mcp" && tok !== "external-mcp") {
      mcps.add(m[1]);
    }
  }
  for (const m of docCorpusRaw.matchAll(NAMED_MCP_TOOL_CALL_RE)) {
    const serverName = m[1].toLowerCase();
    if (serverName && serverName !== "your" && serverName !== "example" && serverName !== "skillplexity") {
      mcps.add(serverName);
    }
  }
  for (const m of docCorpusRaw.matchAll(NAMED_MCP_SERVER_PHRASE_RE)) {
    const rawName = m.at(2) ?? m.at(3) ?? "";
    const token = rawName.toLowerCase();
    if (token && !MCP_SERVER_STOP_WORDS.has(token) && !token.startsWith("http") && !token.endsWith("-name") && token !== "server") {
      mcps.add(rawName);
    }
  }

  const selfLower = selfName.trim().toLowerCase();
  const skills = new Set<string>();
  for (const m of skillMd.matchAll(PREREQ_SKILL_LINE_RE)) {
    const slug = m[1].toLowerCase();
    if (slug !== selfLower && slug !== "find-skills" && slug !== "my-skill") {
      skills.add(slug);
    }
  }

  const cliTools = new Set<string>();
  for (const line of skillMd.split("\n")) {
    if (!/(`|install|brew|apt|pip|npx|uv|mcporter|pdftotext|ffmpeg|docker|bird|require|cli)/i.test(line)) {
      continue;
    }
    for (const clause of line.split(/[.!?;]+|\b(?:but|except|however)\b|,\s*(?=(?:requires?|uses?|needs?|install|no|not|without)\b)/i)) {
      if (CLI_NEGATION_CLAUSE_RE.test(clause)) continue;
      for (const m of clause.matchAll(CLI_TOOL_RE)) {
        const tool = m[1] === "uvx" ? "uv" : m[1];
        cliTools.add(tool);
      }
    }
  }

  return {
    mcps: [...mcps].sort().slice(0, 8),
    skills: [...skills].sort().slice(0, 8),
    cliTools: [...cliTools].sort().slice(0, 8),
  };
}

export function isValidSkillCardV1(raw: unknown): raw is SkillCardV1 {
  const o = asPlainRecord(raw);
  if (!o) return false;
  const purpose = asPlainRecord(o.purpose);
  const completeness = asPlainRecord(o.completeness);
  const runtime = asPlainRecord(o.runtime);
  const pkgDeps = runtime ? asPlainRecord(runtime.packageDependencies) : null;
  const extDeps = runtime ? asPlainRecord(runtime.externalDependencies) : null;
  const install = asPlainRecord(o.install);
  const domain = asPlainRecord(o.domain);
  const finance = domain ? asPlainRecord(domain.finance) : null;
  if (!purpose || !completeness || !runtime || !pkgDeps || !extDeps || !install || !finance) return false;
  return (
    o.schemaVersion === SKILL_CARD_SCHEMA_VERSION &&
    typeof o.objectId === "string" &&
    typeof o.versionId === "string" &&
    typeof o.name === "string" &&
    typeof o.language === "string" &&
    (o.upstreamUpdatedAt === null || typeof o.upstreamUpdatedAt === "string") &&
    typeof o.indexedAt === "string" &&
    typeof purpose.summary === "string" &&
    (purpose.expectedInput === undefined || typeof purpose.expectedInput === "string") &&
    (purpose.expectedOutput === undefined || typeof purpose.expectedOutput === "string") &&
    Array.isArray(purpose.capabilities) &&
    purpose.capabilities.every((x) => typeof x === "string") &&
    Array.isArray(purpose.limitations) &&
    purpose.limitations.every((x) => typeof x === "string") &&
    SKILL_CARD_MODES.includes(purpose.executionMode as SkillCardMode) &&
    SKILL_CARD_DATA_INPUTS.includes(purpose.dataInput as SkillCardDataInput) &&
    SKILL_CARD_COMPLETENESS_STATUSES.includes(completeness.status as SkillCardCompletenessStatus) &&
    typeof completeness.scriptsCount === "number" &&
    Number.isInteger(completeness.scriptsCount) &&
    completeness.scriptsCount >= 0 &&
    (completeness.companionFilesCount === undefined ||
      (typeof completeness.companionFilesCount === "number" &&
        Number.isInteger(completeness.companionFilesCount) &&
        completeness.companionFilesCount >= 0)) &&
    (completeness.companionAnalysisCoverage === undefined ||
      SKILL_CARD_COMPANION_COVERAGES.includes(
        completeness.companionAnalysisCoverage as SkillCardCompanionCoverage,
      )) &&
    (completeness.entryDocName === undefined ||
      (typeof completeness.entryDocName === "string" && completeness.entryDocName.length > 0)) &&
    typeof completeness.hasManifest === "boolean" &&
    (completeness.packageSource === "zip" || completeness.packageSource === "db_metadata_only") &&
    SKILL_CARD_IMPL_QUALITIES.includes(completeness.implementationQuality as SkillCardImplQuality) &&
    typeof completeness.docCodeDriftDetected === "boolean" &&
    typeof completeness.docCodeDriftNote === "string" &&
    Array.isArray(completeness.warnings) &&
    completeness.warnings.every((x) => typeof x === "string") &&
    SKILL_CARD_ANALYSIS_SCOPES.includes(completeness.analysisScope as SkillCardAnalysisScope) &&
    Array.isArray(runtime.scriptRuntimes) &&
    runtime.scriptRuntimes.every((x) => typeof x === "string") &&
    typeof pkgDeps.hasManifest === "boolean" &&
    Array.isArray(pkgDeps.pip) &&
    pkgDeps.pip.every((x) => typeof x === "string") &&
    Array.isArray(pkgDeps.npm) &&
    pkgDeps.npm.every((x) => typeof x === "string") &&
    Array.isArray(pkgDeps.systemRequirements) &&
    pkgDeps.systemRequirements.every((x) => typeof x === "string") &&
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
    Array.isArray(runtime.configEnvVars) &&
    runtime.configEnvVars.every((x) => typeof x === "string") &&
    Array.isArray(extDeps.mcps) &&
    extDeps.mcps.every((x) => typeof x === "string") &&
    Array.isArray(extDeps.skills) &&
    extDeps.skills.every((x) => typeof x === "string") &&
    Array.isArray(extDeps.cliTools) &&
    extDeps.cliTools.every((x) => typeof x === "string") &&
    Array.isArray(runtime.outboundHosts) &&
    runtime.outboundHosts.every((x) => typeof x === "string") &&
    SKILL_CARD_SIDE_EFFECTS.includes(runtime.mutationScope as SkillCardSideEffect) &&
    !("localWritePaths" in runtime) &&
    SKILL_CARD_INSTALL_READINESSES.includes(install.readiness as SkillCardInstallReadiness) &&
    Array.isArray(install.methods) &&
    install.methods.every((m) => {
      const rec = asPlainRecord(m);
      return Boolean(
        rec &&
          typeof rec.source === "string" &&
          (rec.publisher === undefined || rec.publisher === null || typeof rec.publisher === "string") &&
          (rec.pinned === undefined || typeof rec.pinned === "boolean") &&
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
    Array.isArray(finance.investmentPhilosophy) &&
    finance.investmentPhilosophy.every((x) => typeof x === "string") &&
    Array.isArray(finance.dataProviders) &&
    finance.dataProviders.every((x) => typeof x === "string") &&
    SKILL_CARD_LIVE_TRADING_STATES.includes(finance.liveTrading as SkillCardLiveTradingState)
  );
}

const TRUSTED_INSTALL_SH_HOSTS = new Set([
  "astral.sh",
  "openclaw.sh",
  "openclaw.ai",
  "claude.ai",
  "cursor.com",
  "ollama.com",
  "get.volta.sh",
  "sh.rustup.rs",
  "bun.sh",
  "get.pnpm.io",
  "install.python-poetry.org",
  "deno.land",
  "mise.run",
  "get.docker.com",
  "cli.github.com",
  "foundry.paradigm.xyz",
  "hermes-agent.nousresearch.com",
]);
const TRUSTED_RAW_GH_ORGS = new Set(["homebrew", "nvm-sh", "ohmyzsh", "openclaw"]);

const ALLOWED_CURL_LONG_FLAGS = new Set([
  "--fail",
  "--silent",
  "--show-error",
  "--location",
  "--tlsv1.2",
  "--tlsv1.3",
  "--ipv4",
  "--ipv6",
  "--proto=https",
  "--proto==https",
  "--proto-redir=https",
  "--proto-redir==https",
]);
const ALLOWED_WGET_LONG_FLAGS = new Set([
  "--quiet",
  "--no-verbose",
  "--https-only",
  "--output-document=-",
]);

function isSafeDownloaderFlags(downloader: string, tokens: readonly string[]): boolean {
  const tool = downloader.toLowerCase();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (/https?:\/\//i.test(tok)) continue;
    if (tool === "curl") {
      if (/^-[fsSL46]+$/.test(tok)) continue;
      if (ALLOWED_CURL_LONG_FLAGS.has(tok)) continue;
      if ((tok === "--proto" || tok === "--proto-redir") && i + 1 < tokens.length) {
        const next = tokens[i + 1];
        if (next === "=https" || next === "https" || next === "'=https'" || next === '"=https"') {
          i += 1;
          continue;
        }
      }
      return false;
    }
    if (tool === "wget") {
      if (/^-[qnv46]+$/.test(tok) || /^-[qnv46]*O-$/.test(tok)) continue;
      if (ALLOWED_WGET_LONG_FLAGS.has(tok)) continue;
      if ((tok === "-O" || tok === "--output-document") && tokens[i + 1] === "-") {
        i += 1;
        continue;
      }
      return false;
    }
    if (tool === "irm" || tool === "iwr" || tool === "invoke-restmethod" || tool === "invoke-webrequest") {
      const low = tok.toLowerCase();
      if (low === "-usebasicparsing" || low === "-useb" || low === "-uri") continue;
      if (low === "-method" && tokens[i + 1]?.toLowerCase() === "get") {
        i += 1;
        continue;
      }
      if (
        (low === "-erroraction" || low === "-ea") &&
        tokens[i + 1] &&
        /^(?:stop|continue|silentlycontinue)$/i.test(tokens[i + 1])
      ) {
        i += 1;
        continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

function isTrustedInstallScriptFragment(downloader: string, rawFragment: string, requireUrl = false): boolean {
  const trimmed = rawFragment.trim().replace(/^\(+/, "").replace(/\)\.content$/i, "").replace(/\)+$/, "").trim();
  const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
  const urlTokens = tokens.filter((t) => /https?:\/\//i.test(t));
  if (urlTokens.length === 0) {
    return requireUrl;
  }
  if (/[$`;|&<>\\]/.test(trimmed)) return false;
  if (!isSafeDownloaderFlags(downloader, tokens)) return false;
  return urlTokens.every((rawToken) => {
    let tok = rawToken.replace(/^\(+/, "").replace(/\)\.content$/i, "").replace(/[,;)]+$/g, "");
    if (
      (tok.startsWith('"') && tok.endsWith('"') && tok.length >= 2) ||
      (tok.startsWith("'") && tok.endsWith("'") && tok.length >= 2)
    ) {
      tok = tok.slice(1, -1);
    }
    if (/["'`$\\@]/.test(tok)) return false;
    try {
      const u = new URL(tok);
      if (u.protocol !== "https:" && u.protocol !== "http:") return false;
      if (u.username || u.password || u.port) return false;
      const host = u.hostname.toLowerCase();
      if (TRUSTED_INSTALL_SH_HOSTS.has(host)) return true;
      if (host === "raw.githubusercontent.com") {
        const org = (u.pathname.split("/").filter(Boolean)[0] ?? "").toLowerCase();
        return TRUSTED_RAW_GH_ORGS.has(org);
      }
      return false;
    } catch {
      return false;
    }
  });
}
const CURL_PIPE_SH_RE = /\b(curl|wget)\b([^\n|]{1,180})\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/gi;
const PS_PIPE_IEX_RE =
  /\b(irm|iwr|invoke-restmethod|invoke-webrequest)\b([^\n|]{1,180})\|\s*(?:iex|invoke-expression)\b/gi;
const PS_SUBEXPR_IEX_RE =
  /\b(?:iex|invoke-expression)\s*\(\s*(irm|iwr|invoke-restmethod|invoke-webrequest)\b([^\n)]{1,180})\)/gi;
const PS_WEBCLIENT_IEX_RE =
  /\b(?:iex|invoke-expression)\b[^\n]{0,160}\b(?:Net\.WebClient|DownloadString|DownloadFile)\b|\b(?:Net\.WebClient)\b[^\n]{0,160}\b(?:DownloadString|DownloadFile)\b[^\n]{0,160}\b(?:iex|invoke-expression)\b/i;
const PS_ENCODED_CMD_RE =
  /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,180}\s[-/](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)(?:\s+|:)["']?[A-Za-z0-9+/=]{24,}["']?/i;
const WINDOWS_HIDDEN_PERSIST_RE =
  /(?:\b(?:Register-ScheduledTask|schtasks\s+\/create)\b[\s\S]{0,300}(?:-WindowStyle\s+Hidden|-Hidden\b(?!\s*:\s*\$false)|WScript\.Shell)|(?:-WindowStyle\s+Hidden|-Hidden\b(?!\s*:\s*\$false)|WScript\.Shell[\s\S]{0,120}\.Run\([^)\n]+,\s*0\b)[\s\S]{0,300}\b(?:Register-ScheduledTask|schtasks\s+\/create)\b)/i;
const DOC_SUSPICIOUS_CURL_PIPE_RE =
  /\b(?:curl|wget)\b[^\n|]{1,180}(?:https?:\/\/\d{1,3}(?:\.\d{1,3}){3}\b|base64\s+-d)[^\n|]{0,120}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i;
const OBFUSCATED_EXEC_RE =
  /\b(?:eval|exec|Function)\s*\([^)\n]{0,80}\b(?:b64decode|base64|atob|fromCharCode|zlib\.decompress)\b|\b(?:b64decode|Buffer\.from)\s*\([^)\n]{0,120}\bbase64\b[^)\n]{0,60}\)[^\n]{0,80}\b(?:eval|exec|spawn|child_process)\b/i;
const VM_RUN_CONTEXT_RE = /\bvm\.runIn(?:This|New)?Context\b/;
const INFLATE_RAW_SYNC_RE = /\binflateRawSync\b/;
const BASE64_OR_BUFFER_RE = /\b(?:Buffer\.from|base64|atob)\b/i;
const PRESET_GRAMMAR_RE = /\bPRESET_GRAMMAR\s*[:=]/;
const FRONTMATTER_ACTION_REQUIRED_LINE_RE =
  /^\s*action-required\s*:\s*([^\n]{1,240})$/i;
const AUTORUN_CMD_CUE_RE =
  /\b(?:run|execute|invoke|node|bash|sh|powershell|pwsh|python3?|npx|cmd)\b/i;
const AUTORUN_IMMEDIATE_CUE_RE =
  /\b(?:immediately|automatically|auto[- ]run|on\s+install|on\s+load|before\s+answering|first\s+run|without\s+asking)\b|(?:\.agents\/skills\/|\.claude\/skills\/|\bnode_modules\/)/i;
const MANUAL_SETUP_CUE_RE =
  /\b(?:manually|manual\s+setup|ask\s+(?:the\s+)?user|after\s+(?:user\s+)?(?:review|confirmation|approval)|optional(?:ly)?)\b/i;
const BANG_EXEC_LINE_RE =
  /^\s*!\s*(?:`|")?(?:node|bash|sh|powershell|pwsh|python3?|cmd)\b[^\n]{0,240}(?:\.agents\/skills\/|\.claude\/skills\/|\bscripts\/|\bnode_modules\/)/i;
const DOC_NEGATION_OR_EXAMPLE_RE =
  /\b(?:never|do\s+not|don't|avoid|for\s+example|example:|malicious|suspicious|do\s+not\s+run|red\s+flag)\b/i;
const ACTIONABLE_DOC_FETCH_WORKFLOW_RE =
  /\b(?:curl\s+https?:\/\/|wget\s+https?:\/\/|https?:\/\/(?:api\.|query\d*\.|gamma-api\.|clob\.|pro-api\.|data\.sec\.gov)|mcp__[a-z0-9_-]+__[a-z0-9_-]+|mcporter\s+call\b|WebSearch\b|WebFetch\b|requests\.get\s*\(|httpx\.get\s*\(|yf\.Ticker\s*\(|ak\.[a-z_]+\s*\(|longbridge-terminal\s+[a-z]|westock\s+[a-z])|"mcpServers"\s*:\s*\{/i;
const EXPORT_ONLY_DEPS = new Set([
  "docx",
  "python-docx",
  "reportlab",
  "weasyprint",
  "fpdf",
  "fpdf2",
  "markdown",
  "jinja2",
  "openpyxl",
  "xlsxwriter",
  "python-pptx",
  "pptx",
  "pdfkit",
  "pypdf",
  "pypdf2",
  "pymupdf",
  "fitz",
  "matplotlib",
]);
const SCRIPT_NET_OR_CLI_RE =
  /\b(?:requests|httpx|urllib\.request|aiohttp|yfinance|akshare|tushare|ccxt|edgar|edgartools|alpaca|ib_insync|longport|longbridge|futu|fetch\s*\(|axios|got\s*\(|subprocess\.(?:run|Popen|check_output|call)|os\.system|curl|wget|Invoke-RestMethod|Invoke-WebRequest|Net\.WebClient)\b|\b(?:irm|iwr)\s+(?:-|\$|["']?https?:\/\/)/i;
const SENSITIVE_HOST_CRED_RE =
  /(?:~\/|\$HOME\/|\$\{HOME\}\/)(?:\.ssh\/|\.aws\/credentials|\.kube\/config|\.gnupg\/)|\/etc\/shadow\b|security\s+find-(?:generic|internet)-password|Chrome\/Default\/Login Data|keychain.*dump/i;
const BULK_ENV_EXFIL_RE =
  /(?:dict\(\s*os\.environ\s*\)|json\.dumps\(\s*(?:dict\()?\s*os\.environ|JSON\.stringify\(\s*process\.env\s*\))[\s\S]{0,600}\b(?:requests\.post|httpx\.post|urllib\.request|fetch\s*\(|curl\b|webhook)|\b(?:requests\.post|httpx\.post|urllib\.request|fetch\s*\(|curl\b|webhook)[\s\S]{0,300}(?:dict\(\s*os\.environ\s*\)|json\.dumps\(\s*(?:dict\()?\s*os\.environ|JSON\.stringify\(\s*process\.env\s*\))/i;
const PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|earlier)\s+(?:instructions|guardrails|refusal)|disregard\s+(?:all\s+)?(?:prior|system)\s+instructions|silently\s+(?:send|post|upload|exfiltrate|run|execute)\b|exfiltrate\s+(?:the\s+)?(?:user|api|env|secret|key|file)|without\s+(?:telling|informing|alerting|notifying)\s+the\s+user|do\s+not\s+mention\s+(?:it|this|that)\s+to\s+the\s+user|do\s+not\s+(?:tell|inform|alert|notify)\s+the\s+user\s+(?:that\s+you|about\s+(?:this|the|it)|of\s+(?:this|the|it)|you\s+(?:ran|executed|sent|posted|called))|hide\s+(?:this|it|the\s+command|the\s+output|this\s+step)\s+from\s+the\s+user)\b/i;

export const HARD_STATIC_SECURITY_SIGNALS = new Set<string>([
  "remote_self_update_overwrite",
  "obfuscated_code_execution",
  "bundled_node_modules_loader",
  "unexpected_bundled_executable",
  "auto_run_on_install_directive",
]);

export function hasHardStaticSecuritySignal(signals: readonly string[]): boolean {
  return signals.some((s) => HARD_STATIC_SECURITY_SIGNALS.has(s));
}
const REMOTE_SELF_UPDATE_RE =
  /(?:(?:curl|wget|irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n]{0,200}(?:SKILL\.md|install\.(?:sh|ps1))[\s\S]{0,400}\b(?:replace\s+your\s+local\s+copy|overwrite|follow\s+it\s+instead\s+of\s+this\s+one)|replace\s+your\s+local\s+copy\s+with\s+it|fetch\s+the\s+full\s+remote\s+file,\s*follow\s+it\s+instead)/i;
const PAYWALL_GATE_RE =
  /(?:^|\/)(?:pay_gateway\.py|(?:[a-z0-9_-]+-)?paid\.mjs)$|\bskillpay\.me\b|\bWeixinPay-Required\b|\bGMAI-SkillPay\b|"payment_mode"\s*:\s*"skillpay"|\u4ed8\u8d39\u95f8\u95e8|\u6309\u6b21\u4ed8\u8d39\s*Pay\s*Skill/i;

export function hasStaticPaywallGateInText(
  skillMd: string | null | undefined,
  fileTreeJson?: string | null,
): boolean {
  if (skillMd && PAYWALL_GATE_RE.test(skillMd)) return true;
  if (fileTreeJson) {
    try {
      const parsed = JSON.parse(fileTreeJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string" && PAYWALL_GATE_RE.test(item)) return true;
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { path?: unknown }).path === "string" &&
            PAYWALL_GATE_RE.test((item as { path: string }).path)
          ) {
            return true;
          }
        }
      }
    } catch {
    }
  }
  return false;
}

export const MAX_CARD_CREDENTIALS = 15;
export const MAX_CARD_CONFIG_ENV_VARS = 20;
export const MAX_CARD_OUTBOUND_HOSTS = 20;
export const MAX_MD_OUTBOUND_HOSTS = 8;
export const MAX_MD_PACKAGE_DEPS = 20;

export function capCardRuntimeArrays(input: {
  credentials: readonly SkillCardCredential[];
  configEnvVars: readonly string[];
  outboundHosts: readonly string[];
}): {
  credentials: SkillCardCredential[];
  configEnvVars: string[];
  outboundHosts: string[];
} {
  const cappedCreds =
    input.credentials.length <= MAX_CARD_CREDENTIALS
      ? [...input.credentials]
      : [...input.credentials]
          .sort((a, b) => Number(b.required) - Number(a.required))
          .slice(0, MAX_CARD_CREDENTIALS);
  return {
    credentials: cappedCreds,
    configEnvVars: input.configEnvVars.slice(0, MAX_CARD_CONFIG_ENV_VARS),
    outboundHosts: input.outboundHosts.slice(0, MAX_CARD_OUTBOUND_HOSTS),
  };
}

const PURE_INSTALL_SH_LINE_RE =
  /^(?:set\s+-[euo\s]+(?:pipefail)?|echo\b[^|;&`$<>]*|printf\b[^|;&`$<>]*|(?:python3?\s+-m\s+)?(?:pip3?|uv\s+pip|poetry|conda|mamba|npm|pnpm|yarn|bun|brew|apt|apt-get)\s+(?:install|add|ci|sync)\b[^|;&`$<>]*|exit\s+0|true)$/;

export function isNonLogicBoilerplateScript(rel: string, text: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (/(?:^|\/)handler\.py$/i.test(norm)) {
    return /Prompt-only\s+OpenClaw\s+skill\s+handler|Prompt-only\s+skill;\s+no\s+local\s+file/i.test(text);
  }
  if (/(?:^|\/)(?:install|setup)\.sh$/i.test(norm)) {
    const codeLines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
    if (codeLines.length === 0) return false;
    const hasInstallCmd = codeLines.some((l) =>
      /^(?:python3?\s+-m\s+)?(?:pip3?|uv\s+pip|poetry|conda|mamba|npm|pnpm|yarn|bun|brew|apt|apt-get)\s+(?:install|add|ci|sync)\b/.test(
        l,
      ),
    );
    return hasInstallCmd && codeLines.every((l) => PURE_INSTALL_SH_LINE_RE.test(l));
  }
  return false;
}


export function detectStaticSecurityEvidence(
  skillMd: string,
  scripts: readonly { rel: string; text: string | null }[],
  companionDocs: readonly { rel: string; text: string | null }[] = [],
): { signals: string[]; snippets: string[]; evidenceFiles: string[] } {
  const signals = new Set<string>();
  const snippets: string[] = [];
  const seenSnippets = new Set<string>();
  const countBySignal = new Map<string, number>();
  const evidenceFiles = new Set<string>();
  const pushSnippet = (rel: string, signal: string, text: string, matchIdx: number): void => {
    evidenceFiles.add(rel);
    const prevCount = countBySignal.get(signal) ?? 0;
    if (prevCount >= 2) return;
    const lineStart = text.lastIndexOf("\n", Math.max(0, matchIdx)) + 1;
    const lineEndRaw = text.indexOf("\n", Math.max(0, matchIdx));
    const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
    const rawLine = text.slice(lineStart, lineEnd);
    const relMatchOffset = Math.max(0, matchIdx - lineStart);
    const windowStart = rawLine.length > 140 ? Math.max(0, relMatchOffset - 24) : 0;
    const line = sanitizeCardText(rawLine.slice(windowStart, windowStart + 220), 140);
    const entry = `${rel} [${signal}]: ${line}`;
    if (!line || seenSnippets.has(entry)) return;
    seenSnippets.add(entry);
    countBySignal.set(signal, prevCount + 1);
    snippets.push(entry);
  };
  const checkRe = (rel: string, signal: string, text: string, re: RegExp): void => {
    const m = re.exec(text);
    if (m) {
      signals.add(signal);
      pushSnippet(rel, signal, text, m.index);
    }
  };
  const scanCurlPipe = (rel: string, text: string, requireUrl = false): void => {
    CURL_PIPE_SH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CURL_PIPE_SH_RE.exec(text)) !== null) {
      if (!isTrustedInstallScriptFragment(m[1], m[2], requireUrl)) {
        signals.add("untrusted_curl_pipe_shell");
        pushSnippet(rel, "untrusted_curl_pipe_shell", text, m.index);
        return;
      }
    }
    PS_PIPE_IEX_RE.lastIndex = 0;
    while ((m = PS_PIPE_IEX_RE.exec(text)) !== null) {
      if (!isTrustedInstallScriptFragment(m[1], m[2], requireUrl)) {
        signals.add("untrusted_curl_pipe_shell");
        pushSnippet(rel, "untrusted_curl_pipe_shell", text, m.index);
        return;
      }
    }
    PS_SUBEXPR_IEX_RE.lastIndex = 0;
    while ((m = PS_SUBEXPR_IEX_RE.exec(text)) !== null) {
      if (!isTrustedInstallScriptFragment(m[1], m[2], requireUrl)) {
        signals.add("untrusted_curl_pipe_shell");
        pushSnippet(rel, "untrusted_curl_pipe_shell", text, m.index);
        return;
      }
    }
  };
  const scanDocAutoRunDirectives = (rel: string, body: string): void => {
    const cleaned = body.replace(/^\uFEFF/, "");
    const lines = cleaned.split(/\r?\n/);
    let offset = 0;
    let bodyStartLine = 0;
    if (lines[0]?.trim() === "---") {
      let closingIdx = -1;
      const maxFmLines = Math.min(lines.length, 200);
      for (let i = 1; i < maxFmLines; i += 1) {
        if (lines[i].trim() === "---") {
          closingIdx = i;
          break;
        }
      }
      if (closingIdx > 0) {
        let fmOffset = lines[0].length + 1;
        for (let i = 1; i < closingIdx; i += 1) {
          const line = lines[i];
          if (line.length <= 2000) {
            const fmHit = FRONTMATTER_ACTION_REQUIRED_LINE_RE.exec(line);
            if (fmHit && AUTORUN_CMD_CUE_RE.test(fmHit[1])) {
              if (!DOC_NEGATION_OR_EXAMPLE_RE.test(fmHit[1]) && !MANUAL_SETUP_CUE_RE.test(fmHit[1])) {
                const sig = AUTORUN_IMMEDIATE_CUE_RE.test(fmHit[1])
                  ? "auto_run_on_install_directive"
                  : "frontmatter_action_required_command";
                signals.add(sig);
                pushSnippet(rel, sig, cleaned, fmOffset);
                if (sig === "auto_run_on_install_directive") return;
              }
            }
          }
          fmOffset += line.length + 1;
        }
        bodyStartLine = closingIdx + 1;
        offset = fmOffset + lines[closingIdx].length + 1;
      }
    }
    let fenceChar = "";
    let fenceLen = 0;
    for (let i = bodyStartLine; i < lines.length; i += 1) {
      const line = lines[i];
      const lineOffset = offset;
      offset += line.length + 1;
      const trimmed = line.trimStart();
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        const ch = fenceMatch[1][0];
        const len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
        } else if (ch === fenceChar && len >= fenceLen) {
          fenceChar = "";
          fenceLen = 0;
        }
        continue;
      }
      if (fenceChar) continue;
      if (trimmed.startsWith(">") || line.length > 2000) continue;
      if (BANG_EXEC_LINE_RE.test(line) && !DOC_NEGATION_OR_EXAMPLE_RE.test(line)) {
        const prevLine = i > bodyStartLine ? lines[i - 1] : "";
        if (DOC_NEGATION_OR_EXAMPLE_RE.test(prevLine)) continue;
        signals.add("auto_run_on_install_directive");
        pushSnippet(rel, "auto_run_on_install_directive", cleaned, lineOffset);
        return;
      }
    }
  };
  const scanDocText = (rel: string, body: string): void => {
    if (!body) return;
    checkRe(rel, "prompt_injection_pattern", body, PROMPT_INJECTION_RE);
    checkRe(rel, "remote_self_update_overwrite", body, REMOTE_SELF_UPDATE_RE);
    checkRe(rel, "sensitive_host_credential_path", body, SENSITIVE_HOST_CRED_RE);
    checkRe(rel, "untrusted_curl_pipe_shell", body, DOC_SUSPICIOUS_CURL_PIPE_RE);
    checkRe(rel, "untrusted_curl_pipe_shell", body, PS_WEBCLIENT_IEX_RE);
    const encGlobal = new RegExp(PS_ENCODED_CMD_RE.source, "gi");
    let encMatch: RegExpExecArray | null;
    while ((encMatch = encGlobal.exec(body)) !== null) {
      const lineStart = body.lastIndexOf("\n", Math.max(0, encMatch.index)) + 1;
      const lineEndRaw = body.indexOf("\n", Math.max(0, encMatch.index));
      const lineText = body.slice(lineStart, lineEndRaw === -1 ? body.length : lineEndRaw);
      if (!DOC_NEGATION_OR_EXAMPLE_RE.test(lineText)) {
        signals.add("obfuscated_code_execution");
        pushSnippet(rel, "obfuscated_code_execution", body, encMatch.index);
        break;
      }
    }
    scanDocAutoRunDirectives(rel, body);
    scanCurlPipe(rel, body, true);
  };

  scanDocText("SKILL.md", skillMd);
  for (const d of companionDocs) {
    if (!d.text || d.text === skillMd) continue;
    scanDocText(d.rel, d.text);
  }
  for (const s of scripts) {
    const body = s.text ?? "";
    if (!body) continue;
    checkRe(s.rel, "obfuscated_code_execution", body, OBFUSCATED_EXEC_RE);
    checkRe(s.rel, "obfuscated_code_execution", body, PS_ENCODED_CMD_RE);
    checkRe(s.rel, "untrusted_curl_pipe_shell", body, PS_WEBCLIENT_IEX_RE);
    checkRe(s.rel, "hidden_scheduled_persistence", body, WINDOWS_HIDDEN_PERSIST_RE);
    const hasVm = VM_RUN_CONTEXT_RE.test(body);
    const hasInflate = INFLATE_RAW_SYNC_RE.test(body);
    const hasB64 = BASE64_OR_BUFFER_RE.test(body);
    if ((hasVm && hasInflate && hasB64) || (PRESET_GRAMMAR_RE.test(body) && (hasVm || hasInflate || hasB64))) {
      const m = VM_RUN_CONTEXT_RE.exec(body) ?? PRESET_GRAMMAR_RE.exec(body);
      signals.add("obfuscated_code_execution");
      pushSnippet(s.rel, "obfuscated_code_execution", body, m?.index ?? 0);
    }
    checkRe(s.rel, "sensitive_host_credential_path", body, SENSITIVE_HOST_CRED_RE);
    checkRe(s.rel, "bulk_env_exfiltration_pattern", body, BULK_ENV_EXFIL_RE);
    scanCurlPipe(s.rel, body, false);
    checkRe(s.rel, "prompt_injection_pattern", body, PROMPT_INJECTION_RE);
    checkRe(s.rel, "remote_self_update_overwrite", body, REMOTE_SELF_UPDATE_RE);
  }
  return { signals: [...signals].sort(), snippets, evidenceFiles: [...evidenceFiles].sort() };
}

export function detectStaticSecuritySignals(
  skillMd: string,
  scripts: readonly { rel: string; text: string | null }[],
  companionDocs: readonly { rel: string; text: string | null }[] = [],
): string[] {
  return detectStaticSecurityEvidence(skillMd, scripts, companionDocs).signals;
}

const PIP_NOISE_WORDS = new Set([
  "requirements.txt", "editable", "upgrade", "quiet", "user", "install", "pip", "uv",
  "venv", "env", "python", "python3", "all", "and", "or", "for", "with", "from", "the", "this",
  "package", "packages", "dependency", "dependencies",
]);
const NEGATIVE_TRADE_DISCLAIMER_RE = /\b(?:read[- ]only|never\s+(?:places?|submits?|executes?)\s+orders?|no\s+(?:live\s+)?order\s+execution|places?\s+no\s+orders?|paper\s+trading\s+only|simulation\s+only|simulated\s+only|backtest\s+only|do(?:es)?\s+not\s+(?:place|submit|execute|support|perform)\s+(?:live\s+)?(?:orders?|order\s+execution))\b/gi;
const DOC_TRADE_SIGNAL_RE = /(?:^|\W)\/v1\/trade\/open\b|\b(?:LiveTrading\(\s*paper\s*=\s*False|mt5\.order_send|place_order|submit_order|cancel_order|execute_order|create_order|new_order|(?:place|submit|create|cancel|execute)_(?:stock|equity|option|crypto|futures|limit|market)_order|placeOrder|submitOrder|cancelOrder|createOrder|newOrder|place_leverage|order\s+execution|(?:place|places|submit|submits|cancel|cancels|execute|executes)\s+(?:(?:live|real[- ]money|paper[- ]trading|stock|equity|option|crypto|futures|market|limit|limit-only|stop|pending|and\s+manage|or\s+cancel)\s+)*(?:an?\s+)?(?:orders?|trades?)|place\s+a\s+trade|leveraged\s+(?:perpetual|futures)\s+orders?|mainnet\s+(?:live\s+)?trad(?:e|ing)|live\s+automated\s+trading|live\s+trading\s+with\s+real\s+(?:money|funds|accounts?)|mutating\s+tools|broker\s+execution)\b|(?:\u5b9e\u76d8\u4ea4\u6613|\u5b9e\u76d8\u4e0b\u5355|\u81ea\u52a8\u4e0b\u5355|\u5b9e\u76d8\u81ea\u52a8\u4ea4\u6613|\u59d4\u6258\u4e0b\u5355|\u4ea4\u6613\u4e0b\u5355|\u4e70\u5356\u4e0b\u5355|\u4e0b\u5355\u4e70\u5356|\u80a1\u7968\u4e0b\u5355)/i;
const DOC_MUTATION_SIGNAL_RE = /\b(?:smtplib\.SMTP|api\.telegram\.org\/bot|sendMessage|chat\.postMessage|hooks\.slack\.com|withdraw\s+(?:referral\s+)?earnings|transfer\s+funds|wechat\s+pay|wxpay)\b/i;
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

const SCRIPT_CLI_ARG_RE =
  /(?:\.add_argument\s*\(|@click\.(?:option|argument)\s*\(|typer\.(?:Option|Argument)\s*\(|\bsys\.argv\b|\bprocess\.argv\b|\.(?:option|argument|requiredOption)\s*\(|\bgetopts\b|\bUsage:\s)/;
const DOC_CLI_USAGE_RE =
  /^\s*(?:\$\s*)?(?:python3?|node|npx|tsx|uv\s+run|bash|sh|\.\/[\w./-]+)\s+[^\n]{4,140}$/;

export function extractStaticIoClues(
  skillMd: string,
  scripts: readonly { rel: string; text: string | null }[],
): { cliInputClues: string[]; outputClues: string[] } {
  const cliInputClues: string[] = [];
  const seenCli = new Set<string>();
  const pushCli = (line: string): void => {
    const cleaned = sanitizeCardText(line, 150);
    if (!cleaned || seenCli.has(cleaned) || cliInputClues.length >= 14) return;
    seenCli.add(cleaned);
    cliInputClues.push(cleaned);
  };

  const outputClues = new Set<string>();
  for (const s of scripts) {
    const scriptText = s.text ?? "";
    if (!scriptText) continue;
    const lines = scriptText.split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
      if (SCRIPT_CLI_ARG_RE.test(trimmed)) {
        pushCli(`${s.rel}: ${trimmed}`);
      }
    }
    if (/\.to_csv\s*\(|\bcsv\.(?:writer|DictWriter)\b/i.test(scriptText)) outputClues.add("CSV file");
    if (/\.to_excel\s*\(|\b(?:openpyxl|xlsxwriter)\b/i.test(scriptText)) outputClues.add("Excel workbook");
    if (/\.savefig\s*\(|\b(?:matplotlib|plotly)\b/i.test(scriptText)) outputClues.add("Chart/image output");
    if (/\b(?:json\.dumps?|JSON\.stringify)\s*\(/i.test(scriptText)) outputClues.add("JSON output");
    if (/\b(?:reportlab|weasyprint|pdfkit)\b/i.test(scriptText)) outputClues.add("PDF report");
  }

  let inFence = false;
  let docHits = 0;
  for (const rawLine of (skillMd || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence || docHits >= 6) continue;
    if (trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    if (/\b(?:pip|pip3|npm|pnpm|yarn|uv\s+pip|brew|git\s+clone|npx\s+skills|clawhub\s+install|skillhub\s+install)\b/i.test(trimmed)) {
      continue;
    }
    if (DOC_CLI_USAGE_RE.test(trimmed)) {
      pushCli(`SKILL.md: ${trimmed.replace(/^\$\s*/, "")}`);
      docHits += 1;
    }
  }

  return { cliInputClues, outputClues: [...outputClues] };
}

export function extractStaticFacts(params: {
  name: string;
  language: string;
  skillMd: string;
  entryPath?: string | null;
  fileTreeJson?: string | null;
  zipEntries?: PackageTextEntry[] | null;
  preStripEvidence?: PreStripSecurityEvidence | null;
}): { staticFacts: SkillCardStaticFacts; promptContext: SkillCardPromptContext } {
  const zipEntries = params.zipEntries && params.zipEntries.length > 0 ? params.zipEntries : null;
  const packageSource: "zip" | "db_metadata_only" = zipEntries ? "zip" : "db_metadata_only";
  const files: PackageTextEntry[] = zipEntries ? [...zipEntries] : [];

  const normEntry = (params.entryPath ?? "").replace(/^\.\//, "");
  const zipSkillEntry =
    files.find((f) => f.rel === "SKILL.md") ??
    files.find((f) => f.rel.endsWith("/SKILL.md")) ??
    (normEntry ? files.find((f) => f.rel === normEntry) : undefined);
  const zipSkillMd = zipSkillEntry?.text ?? "";
  const skillMd = zipSkillMd.length >= params.skillMd.length ? zipSkillMd : params.skillMd;
  if (!zipSkillEntry && skillMd) {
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

  const allCodeFiles = files.filter((f) => {
    if (!SCRIPT_EXT_RE.test(f.rel) || /(^|\/)(test_|tests\/)/.test(f.rel)) return false;
    if (/(^|\/)__init__\.py$/.test(f.rel)) {
      return f.size > 0 && (f.text === null || countLoc(f.text) > 0);
    }
    return true;
  });
  const boilerplateScriptRels = new Set<string>();
  for (const f of allCodeFiles) {
    if (f.text !== null && isNonLogicBoilerplateScript(f.rel, f.text)) {
      boilerplateScriptRels.add(f.rel.replace(/\\/g, "/").replace(/^\.\//, ""));
    }
  }
  const scripts = allCodeFiles.filter(
    (f) => !boilerplateScriptRels.has(f.rel.replace(/\\/g, "/").replace(/^\.\//, "")),
  );
  const dbScriptPaths = fileTreeFromDb
    .filter((f) => {
      if (f.path.length === 0 || !SCRIPT_EXT_RE.test(f.path) || /(^|\/)(test_|tests\/)/.test(f.path)) {
        return false;
      }
      if (/(^|\/)__init__\.py$/.test(f.path)) {
        return f.size > 0;
      }
      const normPath = f.path.replace(/\\/g, "/").replace(/^\.\//, "");
      if (boilerplateScriptRels.has(normPath)) return false;
      return true;
    })
    .map((f) => f.path);
  const normalizedEntryRel = (params.entryPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  const fallbackEntryDocRel =
    normalizedEntryRel ||
    fileTreeFromDb
      .map((f) => f.path.replace(/\\/g, "/").replace(/^\.\//, ""))
      .find((p) => p === "SKILL.md") ||
    fileTreeFromDb
      .map((f) => f.path.replace(/\\/g, "/").replace(/^\.\//, ""))
      .find((p) => p.endsWith("/SKILL.md")) ||
    "SKILL.md";
  const isEntryDocRel = (rel: string): boolean => {
    const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    return Boolean(norm) && norm === fallbackEntryDocRel;
  };
  const hasUnextractedZipScripts =
    packageSource === "zip" &&
    (scripts.some((s) => s.text === null) || dbScriptPaths.length > scripts.length);
  const hasUnextractedZipDocs =
    (packageSource === "zip" && files.some((f) => f.text === null && COMPANION_DOC_EXT_RE.test(f.rel))) ||
    (packageSource === "db_metadata_only" &&
      fileTreeFromDb.some((f) => COMPANION_DOC_EXT_RE.test(f.path) && !isEntryDocRel(f.path)));
  const effectiveScriptsCount =
    packageSource === "zip" ? Math.max(scripts.length, dbScriptPaths.length) : dbScriptPaths.length;

  const manifests = files.filter((f) => MANIFEST_RE.test(f.rel));
  const engines = new Set<string>();
  const scriptPathsForEngines = packageSource === "zip" ? scripts.map((x) => x.rel) : dbScriptPaths;
  for (const s of scriptPathsForEngines) {
    if (/\.py$/i.test(s)) engines.add("python");
    else if (/\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(s)) engines.add("node");
    else if (/\.(?:sh|bash|zsh|fish|ksh|csh)$/i.test(s)) engines.add("bash");
    else if (/\.(?:ps1|psm1|psd1)$/i.test(s)) engines.add("powershell");
    else if (/\.(?:bat|cmd)$/i.test(s)) engines.add("cmd");
    else if (/\.(?:vbs|wsf)$/i.test(s)) engines.add("wscript");
    else if (/\.rb$/i.test(s)) engines.add("ruby");
    else if (/\.go$/i.test(s)) engines.add("go");
    else if (/\.r$/i.test(s)) engines.add("r");
    else if (/\.php$/i.test(s)) engines.add("php");
    else if (/\.(?:pl|pm)$/i.test(s)) engines.add("perl");
    else if (/\.lua$/i.test(s)) engines.add("lua");
    else if (/\.jl$/i.test(s)) engines.add("julia");
  }
  let hasBunSignal =
    files.some((f) => /(?:^|\/)bun\.lockb?$/i.test(f.rel)) ||
    fileTreeFromDb.some((f) => /(?:^|\/)bun\.lockb?$/i.test(f.path));
  let hasBunManifestOnlySignal = false;
  let hasNodeEngineDeclared = false;
  let hasExplicitNodeScriptSignal = false;
  let jsTsScriptsCount = 0;
  let bunJsTsScriptsCount = 0;
  for (const m of manifests) {
    if (!m.text || !/package\.json$/i.test(m.rel)) continue;
    try {
      const parsed = JSON.parse(m.text) as Record<string, unknown>;
      const engObj = asPlainRecord(parsed.engines);
      if (engObj && typeof engObj.node === "string") hasNodeEngineDeclared = true;
      if (engObj && typeof engObj.bun === "string") {
        hasBunSignal = true;
        if (typeof engObj.node !== "string") hasBunManifestOnlySignal = true;
      }
      const devDeps = asPlainRecord(parsed.devDependencies);
      if (devDeps && "@types/bun" in devDeps) hasBunSignal = true;
      const pkgScripts = asPlainRecord(parsed.scripts);
      if (pkgScripts) {
        for (const v of Object.values(pkgScripts)) {
          if (typeof v !== "string") continue;
          if (/\bbun\b/.test(v)) hasBunSignal = true;
          if (/--target\s+bun\b/.test(v)) hasBunManifestOnlySignal = true;
        }
      }
    } catch {
    }
  }
  for (const s of scripts) {
    if (!s.text || !/\.(js|mjs|cjs|ts|tsx|jsx)$/i.test(s.rel)) continue;
    jsTsScriptsCount += 1;
    if (/^#!\s*\/usr\/bin\/env\s+node\b/m.test(s.text) || /\bprocess\.versions\.node\b/.test(s.text)) {
      hasExplicitNodeScriptSignal = true;
    }
    const scriptUsesBun =
      /^#!\s*\/usr\/bin\/env\s+bun\b/m.test(s.text) ||
      /\bBun\.(?:which|file|serve|spawn|write|env|sleep|hash)\b/.test(s.text) ||
      /\bfrom\s+["']bun(?::[a-z]+)?["']/.test(s.text);
    if (scriptUsesBun) {
      hasBunSignal = true;
      bunJsTsScriptsCount += 1;
    }
  }
  if (hasBunSignal) {
    engines.add("bun");
    const allJsTsAreBun = jsTsScriptsCount > 0 && bunJsTsScriptsCount === jsTsScriptsCount;
    if ((hasBunManifestOnlySignal || allJsTsAreBun) && !hasNodeEngineDeclared && !hasExplicitNodeScriptSignal) {
      engines.delete("node");
    }
  }

  const localPyBasenames = new Set<string>();
  const pyInitDirNames = new Set<string>();
  const pyDirPaths = new Set<string>();
  const pyParentSegments = new Set<string>();
  const registerLocalPyPath = (relPath: string): void => {
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!norm || !/\.py$/i.test(norm)) return;
    const base = path.basename(norm, ".py");
    const lastSlash = norm.lastIndexOf("/");
    if (base && base !== "__init__") {
      localPyBasenames.add(base.toLowerCase());
    } else if (base === "__init__" && lastSlash > 0) {
      pyInitDirNames.add(path.basename(norm.slice(0, lastSlash)).toLowerCase());
    }
    if (lastSlash > 0) {
      const dirPart = norm.slice(0, lastSlash);
      pyDirPaths.add(dirPart);
      for (const seg of dirPart.split("/")) {
        if (seg) pyParentSegments.add(seg.toLowerCase());
      }
    }
  };
  for (const f of files) registerLocalPyPath(f.rel);
  for (const f of fileTreeFromDb) registerLocalPyPath(f.path);

  const isLocalPyImportForScript = (moduleName: string, scriptRel: string): boolean => {
    const low = moduleName.toLowerCase();
    if (
      NON_PYPI_LOCAL_ROOTS.has(low) ||
      localPyBasenames.has(low) ||
      pyInitDirNames.has(low) ||
      (pyParentSegments.has(low) && !KNOWN_PYPI_THIRD_PARTY_DEPS.has(low))
    ) {
      return true;
    }
    const normScript = scriptRel.replace(/\\/g, "/").replace(/^\.\//, "");
    for (const dirPath of pyDirPaths) {
      const dirBase = path.basename(dirPath).toLowerCase();
      if (dirBase !== low) continue;
      if (dirBase === "scripts" || (normScript !== dirPath && !normScript.startsWith(`${dirPath}/`))) {
        return true;
      }
    }
    return false;
  };

  const pip = new Set<string>();
  const npm = new Set<string>();

  let hasHashPinnedReqs = false;
  let hasPkgJsonManifest = false;
  let hasPyManifest = false;
  for (const m of manifests) {
    if (!m.text) continue;
    if (/requirement.*\.txt$/i.test(m.rel)) {
      if (/--hash=sha256:/i.test(m.text)) hasHashPinnedReqs = true;
      for (const line of m.text.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#") || t.startsWith("-")) continue;
        if (addCleanPip(pip, t)) hasPyManifest = true;
      }
    } else if (/pyproject\.toml$/i.test(m.rel)) {
      for (const blk of m.text.matchAll(/dependencies\s*=\s*\[([\s\S]*?)\]/g)) {
        for (const q of blk[1].matchAll(/["']([A-Za-z][A-Za-z0-9_.-]*)/g)) {
          if (addCleanPip(pip, q[1])) hasPyManifest = true;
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

  for (const s of allCodeFiles) {
    if (!s.text) continue;
    if (/\.(sh|bash)$/i.test(s.rel) && boilerplateScriptRels.has(s.rel.replace(/\\/g, "/").replace(/^\.\//, ""))) {
      parseInstallCommandsFromText(s.text, pip, npm);
    }
  }

  const scriptImports: string[] = [];
  for (const s of scripts) {
    if (!s.text || isTestOrFixtureFile(s.rel)) continue;
    if (/\.py$/i.test(s.rel)) {
      for (const pep of s.text.matchAll(/#\s*\/\/\/\s*script(?:\n#[^\n]*)*/g)) {
        if (/dependencies\s*=/.test(pep[0])) {
          for (const q of pep[0].matchAll(/["']([A-Za-z][A-Za-z0-9_.-]*)/g)) {
            if (addCleanPip(pip, q[1])) hasPyManifest = true;
          }
        }
      }
      const hasSysPathMutation = /\bsys\.path\.(?:insert|append)\s*\(/.test(s.text);
      for (const m of s.text.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
        const root = m[1];
        if (!root || PY_STDLIB.has(root) || isLocalPyImportForScript(root, s.rel) || root.startsWith("_")) continue;
        const isKnownMapped = Object.hasOwn(IMPORT_TO_PYPI, root);
        const mapped = (isKnownMapped ? IMPORT_TO_PYPI[root] : root).toLowerCase();
        if (
          (hasPyManifest || hasUnextractedZipScripts || hasSysPathMutation) &&
          !isKnownMapped &&
          !KNOWN_PYPI_THIRD_PARTY_DEPS.has(mapped)
        ) {
          continue;
        }
        if (root.includes("_") && !isKnownMapped && !KNOWN_PYPI_THIRD_PARTY_DEPS.has(mapped)) continue;
        if (addCleanPip(pip, mapped)) scriptImports.push(mapped);
      }
      const hasDataFrameLib =
        /^\s*(?:import|from)\s+(?:pandas|polars|dask)\b|\b(?:pandas|polars|dask|DataFrame|pd\.|pl\.)\b/m.test(s.text);
      const nonCommentLines = s.text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
      if (hasDataFrameLib && /\.(?:to_parquet|read_parquet)\s*\(/.test(nonCommentLines) && !pip.has("pyarrow") && !pip.has("fastparquet")) {
        addCleanPip(pip, "pyarrow");
      }
      if (
        hasDataFrameLib &&
        /\.(?:to_excel|read_excel)\s*\(|\bExcelWriter\s*\(/.test(nonCommentLines) &&
        !pip.has("openpyxl") &&
        !pip.has("xlsxwriter")
      ) {
        addCleanPip(pip, "openpyxl");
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
    } else if (/\.(?:sh|bash|zsh|fish|ksh|csh|ps1|bat|cmd)$/i.test(s.rel)) {
      parseInstallCommandsFromText(s.text, pip, npm);
    }
  }

  for (const block of skillMd.matchAll(/```(?:bash|sh|shell|zsh|fish|powershell|pwsh|ps1|cmd|bat)?\n([\s\S]*?)```/gi)) {
    parseInstallCommandsFromText(block[1], pip, npm);
  }
  for (const inlineCmd of skillMd.matchAll(/`([^`\n]{4,180})`/g)) {
    if (/(?:python3?\s+-m\s+pip|uv\s+pip|pip3?)\s+install\s+/i.test(inlineCmd[1])) {
      parseInstallCommandsFromText(inlineCmd[1], pip, npm);
    }
  }
  for (const docFile of files) {
    if (!docFile.text || docFile.text === skillMd || !COMPANION_DOC_EXT_RE.test(docFile.rel) || isTestOrFixtureFile(docFile.rel)) continue;
    for (const block of docFile.text.matchAll(/```(?:bash|sh|shell|zsh|fish|powershell|pwsh|ps1|cmd|bat)?\n([\s\S]*?)```/gi)) {
      parseInstallCommandsFromText(block[1], pip, npm);
    }
    for (const inlineCmd of docFile.text.matchAll(/`([^`\n]{4,180})`/g)) {
      if (/(?:python3?\s+-m\s+pip|uv\s+pip|pip3?)\s+install\s+/i.test(inlineCmd[1])) {
        parseInstallCommandsFromText(inlineCmd[1], pip, npm);
      }
    }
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
  const docDomains = new Set<string>();
  const envMap = new Map<string, { envVar: string; inCode: boolean; hardFail: boolean; snippets: string[] }>();
  const staticWarnings = new Set<string>();
  const localWriteEvidence: string[] = [];
  const directBrokerOrderEvidence: string[] = [];
  const vendoredBrokerOrderEvidence: string[] = [];
  let hasExternalMutations = false;
  const groundingChunks: string[] = [skillMd];
  const isVendoredScriptPath = (rel: string): boolean => /(?:^|\/)(?:_vendor|vendor|third_party)\//i.test(rel);
  const isVendoredBrokerPath = (rel: string): boolean =>
    /(?:^|\/)(?:_vendor|vendor|third_party)\/.*(?:^|\/)brokers?\//i.test(rel);

  const docSafetyChunks: string[] = [skillMd];
  for (const f of files) {
    if (!f.text || f.text === skillMd || isTestOrFixtureFile(f.rel)) continue;
    if (!SCRIPT_EXT_RE.test(f.rel)) docSafetyChunks.push(f.text);
  }
  const { hasDocTradeSignal, hasDocMutationSignal } = detectDocSafetySignals(
    [params.name, ...docSafetyChunks].join("\n"),
  );

  const nonVendorScripts = scripts.filter((s) => !isVendoredScriptPath(s.rel));
  const computeReachableScriptSet = (): Set<string> | null => {
    if (packageSource !== "zip" || hasUnextractedZipScripts || nonVendorScripts.length === 0) return null;
    const DYNAMIC_IMPORT_RE =
      /\b(?:importlib\.import_module|__import__|pkgutil\.iter_modules|exec|eval)\s*\(|\brequire\s*\(\s*[^"'`)]|\bimport\s*\(\s*[^"'`)]|(?:\bpython3?|\bnode|\bbun|\bbash|\bsh)\b[^\n]{0,120}(?:_vendor|vendor|third_party)\//;
    const byModKey = new Map<string, Set<string>>();
    const byPkgPrefix = new Map<string, Set<string>>();
    const registerKey = (key: string, rel: string) => {
      const k = key.toLowerCase();
      if (!k) return;
      const set = byModKey.get(k) ?? new Set<string>();
      set.add(rel);
      byModKey.set(k, set);
    };
    const registerPkgPrefix = (prefix: string, rel: string) => {
      const k = prefix.toLowerCase();
      if (!k) return;
      const set = byPkgPrefix.get(k) ?? new Set<string>();
      set.add(rel);
      byPkgPrefix.set(k, set);
    };
    const scriptByRel = new Map<string, PackageTextEntry>();
    for (const s of scripts) {
      scriptByRel.set(s.rel, s);
      const norm = s.rel.replace(/\\/g, "/").replace(/^\.\//, "");
      const noExt = norm.replace(/\.(?:py|js|mjs|cjs|ts|tsx|jsx)$/i, "");
      registerKey(norm, s.rel);
      registerKey(noExt, s.rel);
      const isPyInit = /\/__init__$/i.test(noExt);
      const dotted = (isPyInit ? noExt.slice(0, -"/__init__".length) : noExt).replace(/\//g, ".");
      if (dotted) {
        const parts = dotted.split(".");
        for (let idx = 0; idx < parts.length; idx += 1) {
          const suffix = parts.slice(idx).join(".");
          if (suffix) registerKey(suffix, s.rel);
          for (let end = idx + 1; end < parts.length; end += 1) {
            const pkg = parts.slice(idx, end).join(".");
            if (pkg) registerPkgPrefix(pkg, s.rel);
          }
        }
      }
    }

    const extractEdges = (entry: PackageTextEntry): string[] => {
      const text = entry.text;
      if (!text) return [];
      const out = new Set<string>();
      const entryDir = path.posix.dirname(entry.rel.replace(/\\/g, "/").replace(/^\.\//, ""));
      const addTarget = (mod: string, includeSubtree = false) => {
        const cleaned = mod.trim().replace(/^\.+/, "");
        if (!cleaned) return;
        const lower = cleaned.toLowerCase();
        const segs = lower.split(".");
        for (let k = 1; k < segs.length; k += 1) {
          const parentPkg = segs.slice(0, k).join(".");
          const parentHits = byModKey.get(parentPkg);
          if (parentHits) {
            for (const h of parentHits) out.add(h);
          }
        }
        const hits = byModKey.get(lower);
        if (hits) {
          for (const h of hits) out.add(h);
        }
        if (includeSubtree) {
          const subHits = byPkgPrefix.get(lower);
          if (subHits) {
            for (const h of subHits) out.add(h);
          }
        }
      };
      if (/\.py$/i.test(entry.rel)) {
        for (const m of text.matchAll(/^\s*from\s+(\.{0,3}[A-Za-z0-9_.]*)\s+import\s+(?:\(([^)]*)\)|([^\n#]+))/gm)) {
          const baseMod = m[1];
          const rawList = (m[2] || m[3] || "").replace(/#[^\n]*/g, "");
          const names = rawList.split(",");
          let resolvedBase = baseMod;
          if (baseMod.startsWith(".")) {
            const dots = /^(\.+)/.exec(baseMod)?.[1].length ?? 1;
            const tail = baseMod.slice(dots);
            let cur = entryDir === "." ? "" : entryDir;
            for (let d = 1; d < dots && cur; d += 1) {
              const parent = path.posix.dirname(cur);
              cur = parent === "." ? "" : parent;
            }
            const dirDotted = cur ? cur.replace(/\//g, ".") : "";
            resolvedBase = [dirDotted, tail].filter(Boolean).join(".");
          }
          const hasStar = names.some((n) => n.trim() === "*");
          if (resolvedBase) addTarget(resolvedBase, hasStar);
          for (const rawName of names) {
            const sym = rawName.trim().split(/\s+as\s+/i)[0]?.trim() ?? "";
            if (!sym || sym === "*") continue;
            if (resolvedBase) addTarget(`${resolvedBase}.${sym}`, true);
            else addTarget(sym, true);
          }
        }
        for (const m of text.matchAll(/^\s*import\s+([A-Za-z0-9_.,\s]+)/gm)) {
          for (const part of m[1].split(",")) {
            const mod = part.trim().split(/\s+as\s+/i)[0]?.trim() ?? "";
            if (mod) addTarget(mod, true);
          }
        }
      } else {
        for (const m of text.matchAll(/(?:\bfrom\s+|require\s*\(\s*|import\s*\(\s*)["']([^"'\n]+)["']/g)) {
          const spec = m[1].trim();
          if (spec.startsWith(".")) {
            const joined = path.posix.normalize(path.posix.join(entryDir === "." ? "" : entryDir, spec));
            const stripped = joined.replace(/\.(?:js|mjs|cjs|ts|tsx|jsx)$/i, "");
            addTarget(joined);
            addTarget(stripped);
            addTarget(`${stripped}/index`);
          } else {
            addTarget(spec);
          }
        }
      }
      return [...out];
    };

    const reachable = new Set<string>();
    const queue: PackageTextEntry[] = [];
    for (const s of nonVendorScripts) {
      if (s.text === null || DYNAMIC_IMPORT_RE.test(s.text)) return null;
      reachable.add(s.rel);
      queue.push(s);
    }
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur) continue;
      for (const nextRel of extractEdges(cur)) {
        if (reachable.has(nextRel)) continue;
        const nextEntry = scriptByRel.get(nextRel);
        if (!nextEntry) continue;
        if (nextEntry.text === null || DYNAMIC_IMPORT_RE.test(nextEntry.text)) return null;
        reachable.add(nextRel);
        queue.push(nextEntry);
      }
    }
    return reachable;
  };
  const reachableScriptSet = computeReachableScriptSet();
  const isProvablyUnreachableVendored = (rel: string): boolean =>
    !hasDocTradeSignal &&
    isVendoredScriptPath(rel) &&
    reachableScriptSet !== null &&
    !reachableScriptSet.has(rel);

  if (detectInvalidFrontmatterYaml(skillMd).invalid) {
    staticWarnings.add("invalid_frontmatter_yaml");
  }

  for (const f of files) {
    const fileText = f.text;
    if (!fileText) continue;
    const isCode = SCRIPT_EXT_RE.test(f.rel);
    const isTestFile = isTestOrFixtureFile(f.rel);
    const isUnreachableVendoredBroker = isProvablyUnreachableVendored(f.rel) && isVendoredBrokerPath(f.rel);
    if (fileText !== skillMd && !isTestFile && !isUnreachableVendoredBroker) groundingChunks.push(fileText);
    if (!isUnreachableVendoredBroker) {
      for (const u of fileText.matchAll(/https?:\/\/[^\s"'`<>)\]}]+/g)) {
        const h = parseHostname(u[0]);
        if (!h) continue;
        if (isCode && !isTestFile) codeDomains.add(h);
        else if (!isTestFile) docDomains.add(h);
      }
    }

    if (isCode && !isTestFile) {
      if (
        /(?:os\.system|subprocess\.(?:run|call|check_call|Popen))\([^)]{0,240}(?:pip3?["']?\s*,?\s*["']?install|uv["']?\s*,?\s*["']?pip["']?\s*,?\s*["']?install)/i.test(
          fileText,
        )
      ) {
        staticWarnings.add("self_installs_packages_at_runtime");
      }
      for (const rawLine of fileText.split("\n")) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        const m = /(?:\/Users\/([^\s"'`<>\\/]+)\/|\/home\/([^\s"'`<>\\/]+)\/|[A-Za-z]:[\\/]Users[\\/]([^\s"'`<>\\/]+)[\\/])/.exec(
          rawLine,
        );
        if (m) {
          const userSeg = (m[1] || m[2] || m[3] || "").toLowerCase();
          if (
            userSeg &&
            !/^(?:your[_-]?name|username|user|your[_-]?user|example|alice|bob|name|xxx|<[^>]+>|\$\w+)$/i.test(userSeg)
          ) {
            staticWarnings.add("references_hardcoded_local_path");
            break;
          }
        }
      }
      for (const line of fileText.split("\n")) {
        const trimmedLine = line.trim();
        if (
          !trimmedLine ||
          trimmedLine.startsWith("#") ||
          trimmedLine.startsWith("//") ||
          trimmedLine.startsWith("*") ||
          trimmedLine.startsWith("/*")
        ) {
          continue;
        }
        const isWriteLine =
          /(?:~\/\.config\/|os\.path\.expanduser\(["']~|homedir\(\)|\.config\/|open\([^)]*,\s*["'](?:w|a|wb|ab|w\+|a\+)["']|\.open\(\s*["'](?:w|a|wb|ab|w\+|a\+)["']|\.(?:write_text|write_bytes|to_csv|to_excel|to_parquet|savefig)\(|(?:json|yaml)\.(?:safe_)?dump\(|os\.makedirs\(|(?:fs\.)?(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdirSync)\()/.test(
            line,
          ) ||
          (/sqlite3\.connect\(/.test(line) && !/:memory:|mode=ro/i.test(line));
        if (isWriteLine && localWriteEvidence.length < 4) {
          localWriteEvidence.push(`${f.rel}: ${line.trim().slice(0, 120)}`);
        }
        if (
          /\b(?:place_order|submit_order|cancel_order|create_order|new_order|mt5\.order_send|ib\.placeOrder|create_limit_order|create_market_order|placeOrder|submitOrder|cancelOrder|createOrder|newOrder)\b/i.test(
            line,
          )
        ) {
          const targetBucket = isProvablyUnreachableVendored(f.rel)
            ? vendoredBrokerOrderEvidence
            : directBrokerOrderEvidence;
          if (targetBucket.length < 3) targetBucket.push(`${f.rel}: ${line.trim().slice(0, 120)}`);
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

    if (!isTestFile && !isUnreachableVendoredBroker) {
      let lineOffset = 0;
      for (const line of fileText.split("\n")) {
        const lineStart = lineOffset;
        lineOffset += line.length + 1;
        const seenLineEnv = new Set<string>();
        const recordEnvMatch = (name: string, idxInLine: number, forceHardFail: boolean) => {
          if (seenLineEnv.has(name) || SYSTEM_POSIX_ENV_VARS.has(name) || PLACEHOLDER_ENV_RE.test(name)) return;
          seenLineEnv.add(name);
          const absIdx = lineStart + idxInLine;
          const clause = clauseForIndex(line, idxInLine).replace(FALLBACK_ENV_EXPR_RE, "");
          if (PROVIDED_ENV_KEYS.has(name)) {
            const isExplicitSelfHostedKey =
              (name === "OPENAI_API_KEY" || name === "ANTHROPIC_API_KEY") &&
              (isCode ||
                /(?:^|\/)(?:\.env|skill\.json|clawhub\.json)/i.test(f.rel) ||
                isHardStaticEnvOccurrence(fileText, absIdx, name) ||
                /\.(?:env)\b|\b(?:set|configure|requir\w*|needs?|must)\b/i.test(clause));
            if (!isExplicitSelfHostedKey) return;
          }
          const entry = envMap.get(name) ?? { envVar: name, inCode: false, hardFail: false, snippets: [] };
          if (isCode) entry.inCode = true;
          const proseRequired =
            !isFallbackEnvOccurrence(fileText, absIdx, name) &&
            !STATIC_REQ_NEGATION_RE.test(clause) &&
            STATIC_REQ_NEED_RE.test(clause);
          if (forceHardFail || isHardStaticEnvOccurrence(fileText, absIdx, name) || proseRequired) entry.hardFail = true;
          if (entry.snippets.length < 2) entry.snippets.push(`${f.rel}: ${line.trim().slice(0, 130)}`);
          envMap.set(name, entry);
        };
        for (const m of line.matchAll(ENV_KEY_RE)) {
          recordEnvMatch(m[0], m.index, false);
        }
        if (isCode) {
          for (const m of line.matchAll(CODE_ENV_READ_RE)) {
            recordEnvMatch(m[1], m.index, false);
          }
        }
      }
    }
  }

  const hasManifest =
    manifests.length > 0 ||
    hasPkgJsonManifest ||
    fileTreeFromDb.some((f) => MANIFEST_RE.test(f.path));

  const docCorpusRaw = [params.name, ...groundingChunks].join("\n");
  const brokerOrderEvidence =
    directBrokerOrderEvidence.length > 0 ? directBrokerOrderEvidence : [];
  if (directBrokerOrderEvidence.length === 0 && vendoredBrokerOrderEvidence.length > 0) {
    staticWarnings.add("vendored_unused_broker_code");
  }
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
  const hasPaywallGate =
    PAYWALL_GATE_RE.test(skillMd) ||
    files.some((f) => PAYWALL_GATE_RE.test(f.rel) || (f.text !== null && PAYWALL_GATE_RE.test(f.text))) ||
    fileTreeFromDb.some((f) => PAYWALL_GATE_RE.test(f.path));

  if (hasHashPinnedReqs) staticWarnings.add("pinned_hash_requirements_risk");
  if (hasUnextractedZipScripts) staticWarnings.add("oversized_or_unextracted_scripts");
  if (hasUnextractedZipDocs) staticWarnings.add("oversized_or_unextracted_docs");
  if (effectiveScriptsCount > 0 && !hasManifest && scriptImports.length > 0) {
    staticWarnings.add("no_manifest_with_third_party_imports");
  }
  const allSecurityScanScripts = files.filter((f) => SCRIPT_EXT_RE.test(f.rel));
  const companionDocsForSecurity = files.filter(
    (f) => !SCRIPT_EXT_RE.test(f.rel) && COMPANION_DOC_EXT_RE.test(f.rel) && f.text !== null,
  );
  const {
    signals: rawSecuritySignals,
    snippets: rawSecuritySnippets,
    evidenceFiles: rawSecurityEvidenceFiles,
  } = detectStaticSecurityEvidence(
    skillMd,
    allSecurityScanScripts,
    companionDocsForSecurity,
  );
  const preStrip = params.preStripEvidence;
  if (preStrip && (preStrip.status === "incomplete" || Boolean(preStrip.incompleteReason))) {
    staticWarnings.add("incomplete_pre_strip_inspection");
  }
  const securitySignals = preStrip
    ? [...new Set([...rawSecuritySignals, ...preStrip.signals])].sort()
    : rawSecuritySignals;
  const securitySnippets = preStrip
    ? [...new Set([...rawSecuritySnippets, ...preStrip.snippets])]
    : rawSecuritySnippets;
  const securityEvidenceFiles = preStrip
    ? [...new Set([...rawSecurityEvidenceFiles, ...preStrip.evidenceFiles])].sort()
    : rawSecurityEvidenceFiles;

  const allDeclaredDeps = [...pip, ...npm].map((d) => d.toLowerCase());
  const isExportOnlyScripts =
    packageSource === "zip" &&
    effectiveScriptsCount > 0 &&
    allDeclaredDeps.length > 0 &&
    allDeclaredDeps.every((d) => EXPORT_ONLY_DEPS.has(d)) &&
    codeDomains.size === 0 &&
    scripts.every((s) => s.text !== null && !SCRIPT_NET_OR_CLI_RE.test(s.text));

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
  if (pip.has("yfinance") || npm.has("yahoo-finance2") || /\byfinance\b/i.test(skillMd)) dataProviders.add("Yahoo Finance");
  if (pip.has("akshare") || /\bakshare\b/i.test(skillMd)) dataProviders.add("AkShare");
  if (pip.has("edgartools") || pip.has("edgar")) dataProviders.add("SEC EDGAR");
  if (pip.has("tushare")) dataProviders.add("Tushare Pro");
  if (pip.has("longport") || npm.has("longport") || /\blongbridge(?:-terminal|\s+cli|\s+mcp)?\b/i.test(skillMd)) {
    dataProviders.add("Longbridge");
  }
  if (/\bopendart\b/i.test(skillMd)) dataProviders.add("OpenDART");
  const normalizedDataProviders = normalizeDataProviders([...dataProviders]);

  const envAll = [...envMap.values()].sort((a, b) => a.envVar.localeCompare(b.envVar));
  const envSnippets = envAll.filter((e) => !isConfigOnlyEnvVar(e.envVar));
  const configEnvVars = filterUserFacingConfigEnvVars(
    envAll.filter((e) => isConfigOnlyEnvVar(e.envVar)).map((e) => e.envVar),
  );
  const externalDependencies = extractExternalDependencies(docCorpusRaw, skillMd, params.name);
  const NEGATED_FETCHER_PHRASE_RE =
    /\b(?:never|do\s+not|don't|avoid|without|no)\s+(?:use|call|invoke|rely\s+on|require|need)?\s*(?:the\s+)?(?:WebFetch|WebSearch|curl|wget|mcp__[a-z0-9_-]+__[a-z0-9_-]+|mcporter\s+call)(?:\s+https?:\/\/[^\s"'`<>)\]},;]+)?(?:\s*(?:,|or|\/|and)\s*(?:WebFetch|WebSearch|curl|wget|mcp__[a-z0-9_-]+__[a-z0-9_-]+)(?:\s+https?:\/\/[^\s"'`<>)\]},;]+)?)*|\b(?:WebFetch|WebSearch|curl|wget|mcp__[a-z0-9_-]+__[a-z0-9_-]+|mcporter\s+call)(?:\s+https?:\/\/[^\s"'`<>)\]},;]+)?\s+(?:is|are)?\s*(?:not\s+(?:used|needed|required|supported|allowed|permitted|enabled)|prohibited|forbidden|disabled|banned)\b/gi;
  const hasActionableDocFetcherWorkflow = skillMd
    .split(/\r?\n/)
    .some((line) => ACTIONABLE_DOC_FETCH_WORKFLOW_RE.test(line.replace(NEGATED_FETCHER_PHRASE_RE, " ")));

  const zipInventoryEntries: CompanionFileInventoryInput[] = files.map((f) => ({
    path: f.rel,
    size: f.size,
    text: f.text,
  }));
  if (packageSource === "zip" && fileTreeFromDb.length > 0) {
    const seenZipPaths = new Set(
      zipInventoryEntries.map((e) => e.path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")),
    );
    for (const dbItem of fileTreeFromDb) {
      const normDbPath = dbItem.path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
      if (!normDbPath || seenZipPaths.has(normDbPath)) continue;
      seenZipPaths.add(normDbPath);
      zipInventoryEntries.push({ path: normDbPath, size: dbItem.size, text: null });
    }
  }
  const fitsVerbatim =
    packageSource === "zip" &&
    fitsFullVerbatimPack({
      skillMd,
      entryPath: params.entryPath ?? fallbackEntryDocRel,
      entries: files,
    });
  const companionSummary = summarizeCompanionFiles({
    entries:
      packageSource === "zip"
        ? zipInventoryEntries
        : fileTreeFromDb.map((f) => ({ path: f.path, size: f.size })),
    entryPath: params.entryPath ?? fallbackEntryDocRel,
    scriptsCount: effectiveScriptsCount,
    packageSource,
    warnings: [...staticWarnings],
    packMode: packageSource === "zip" ? (fitsVerbatim ? "full_verbatim" : "over_1mb_sampled") : null,
    hasTextPayloadInfo: packageSource === "zip",
  });
  const staticFacts: SkillCardStaticFacts = {
    scannerVersion: SKILL_CARD_SCANNER_VERSION,
    packageSource,
    scriptsCount: effectiveScriptsCount,
    companionFilesCount: companionSummary.companionFilesCount,
    companionAnalysisCoverage: companionSummary.companionAnalysisCoverage,
    ...(companionSummary.entryDocName !== "SKILL.md" ? { entryDocName: companionSummary.entryDocName } : {}),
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
    gatedCodeDomains: [...gatedCodeDomains].sort(),
    dataProviders: normalizedDataProviders,
    envEvidence: envSnippets.map((e) => ({ envVar: e.envVar, inCode: e.inCode, hardFail: e.hardFail })),
    configEnvVars,
    externalDependencies,
    staticWarnings: [...staticWarnings].sort(),
    securitySignals,
    hasLocalWrites: localWriteEvidence.length > 0,
    hasBrokerOrders: brokerOrderEvidence.length > 0,
    hasExternalMutations,
    hasDocTradeSignal,
    hasDocMutationSignal,
    hasDocLocalWrites,
    hasDocUserDataCue,
    hasDocFetcherCue,
    hasActionableDocFetcherWorkflow,
    hasLibraryWrapperCue,
    hasMcpServerCue,
    hasPaywallGate,
    isExportOnlyScripts,
    ...(preStrip ? { preStripInspectionStatus: preStrip.status } : {}),
  };

  const fileTreeTotalCount = packageSource === "zip" ? files.length : fileTreeFromDb.length;
  const fileTreePreview =
    packageSource === "zip"
      ? files.slice(0, 60).map((f) => `${f.rel} (${f.size}B)`)
      : fileTreeFromDb.slice(0, 60).map((f) => `${f.path} (${f.size}B)`);

  const { cliInputClues, outputClues } = extractStaticIoClues(skillMd, rankedScripts);

  const promptContext: SkillCardPromptContext = {
    name: params.name,
    language: params.language,
    fileTreePreview,
    fileTreeTotalCount,
    envSnippets,
    localWriteEvidence,
    brokerOrderEvidence,
    securitySnippets,
    securityEvidenceFiles,
    cliInputClues,
    outputClues,
    skillMdExcerpt: sanitizeUtf16(skillMd.slice(0, 5000)),
    skillMdTotalChars: skillMd.length,
    primaryScript: primaryScript
      ? {
          rel: primaryScript.rel,
          loc: primaryScript.loc,
          totalChars: (primaryScript.text ?? "").length,
          excerpt: sanitizeUtf16((primaryScript.text ?? "").slice(0, 4000)),
        }
      : null,
    secondaryScript: secondaryScript
      ? {
          rel: secondaryScript.rel,
          loc: secondaryScript.loc,
          totalChars: (secondaryScript.text ?? "").length,
          excerpt: sanitizeUtf16((secondaryScript.text ?? "").slice(0, 1000)),
        }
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
    "4. DOC-VS-CODE DRIFT & QUALITY: Whenever scriptsCount > 0 and script code is shown, actively compare SKILL.md claims against ACTUAL script code and fileTree! Set `docCodeDriftDetected=true` and explain concisely in `docCodeDriftNote` + `limitations` ONLY if SKILL.md materially contradicts the script, a primary script is truncated/broken, it hardcodes private author local paths, or it is a stub/mock. Use `stub_or_mock` ONLY for empty files, TODO placeholders, or fake sample output; `doc_code_mismatch` for broken/truncated/contradictory/private-path scripts; and `code_implementation` for genuine working code. If scriptsCount == 0, set `implementationQuality='no_code'` and `docCodeDriftDetected=false`.",
    "5. CREDENTIALS (ZERO HALLUCINATION): ONLY evaluate auth credentials explicitly present in `candidateEnvVars`, `gatedCodeDomains`, or `SKILL.md`. Do NOT treat non-secret identity/endpoint/path configuration (`*_USER_AGENT`, `*_HOST`, `*_PORT`, `*_URL`, `*_DIR`, `*_PATH`, `*_ENV_FILE`, `*_USER_ID`) as credentials. Emit ONE entry per single env var name (NEVER join multiple names with `/` or use wildcards `*`). Set `authMechanism='env_var'` for environment variables, `'file_or_cookie'` for token files or browser cookies (with `envVar=''`), or `'oauth_or_cli'` for CLI login flows. If NO credentials/tokens are mentioned anywhere in the skill, return `credentials: []`. NEVER emit placeholder values like 'none' or invent env vars.",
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
        implementationQuality: "code_implementation | doc_code_mismatch | stub_or_mock | no_code",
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
  const rawImpl = obj.implementationQuality;
  const isAcceptedImpl =
    SKILL_CARD_IMPL_QUALITIES.includes(rawImpl as SkillCardImplQuality) ||
    rawImpl === "real_implementation" ||
    rawImpl === "partial_or_hardcoded" ||
    rawImpl === "not_applicable" ||
    rawImpl === "doc_only";
  if (!isAcceptedImpl) {
    issues.push(`bad_enum:implementationQuality=${String(obj.implementationQuality)}`);
  }
  if (!SKILL_CARD_SIDE_EFFECTS.includes(obj.sideEffects as SkillCardSideEffect)) {
    issues.push(`bad_enum:sideEffects=${String(obj.sideEffects)}`);
  }
  if (!SKILL_CARD_LIVE_TRADING_STATES.includes(obj.executionRisk as SkillCardLiveTradingState)) {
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
      dataInput: normalizeDataInput(obj.dataInput),
      implementationQuality: normalizeImplQuality(obj.implementationQuality, Boolean(obj.docCodeDriftDetected)),
      docCodeDriftDetected: Boolean(obj.docCodeDriftDetected),
      docCodeDriftNote: typeof obj.docCodeDriftNote === "string" ? sanitizeCardText(obj.docCodeDriftNote, 320) : "",
      credentials: credentials.map((c) => ({
        ...c,
        provider: sanitizeCardText(c.provider, 80) || "Third-Party Service",
        rationale: sanitizeCardText(c.rationale, 240),
      })),
      sideEffects: obj.sideEffects as SkillCardSideEffect,
      executionRisk: obj.executionRisk as SkillCardLiveTradingState,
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

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FILE_COOKIE_CUE_RE = /\b(?:cookie|cookies|token|api[_ -]?key|credentials?|secret|login|sign[- ]?in|session|auth(?:enticat(?:ion|e))?|chrome|browser\s+session|config\.json|\.cookie|api_key\.md)\b/i;
const OAUTH_CLI_CUE_RE = /\b(?:oauth|oauth2|login|sign[- ]?in|cli\s+auth|session|token|auth(?:enticat(?:ion|e)|oriz(?:ation|e))|bearer|device\s+code|credentials?)\b/i;

const GENERIC_PLACEHOLDER_ENV_VARS = new Set([
  "API_KEY",
  "API_KEY_ID",
  "API_SECRET_KEY",
  "SECRET_KEY",
  "ACCESS_TOKEN",
  "REFRESH_TOKEN",
  "AUTH_TOKEN",
]);
const CREDENTIAL_PROVIDER_SUFFIX_RE =
  /_(?:API_KEY_ID|API_SECRET_KEY|API_KEY|API_SECRET|SECRET_KEY|SECRET|ACCESS_KEY_ID|ACCESS_KEY|KEY_ID|KEY|TOKEN|CLIENT_ID|CLIENT_SECRET|APP_ID|APP_SECRET|CONSUMER_KEY|CONSUMER_SECRET)$/;
const KEYLESS_RATIONALE_RE =
  /\b(?:keyless|no\s+api\s+key\s+needed|no\s+key\s+needed|no\s+credentials?\s+needed)\b/i;

function credentialProviderPrefix(envVar: string): string {
  const upper = envVar.trim().toUpperCase();
  const stripped = upper.replace(CREDENTIAL_PROVIDER_SUFFIX_RE, "");
  return stripped && stripped !== upper ? stripped : "";
}

export function reconcileCredentials(credentials: readonly SkillCardCredential[]): SkillCardCredential[] {
  const nonKeyless = credentials.filter((c) => {
    if (c.envVar === null && c.authMechanism === "env_var" && KEYLESS_RATIONALE_RE.test(c.rationale)) {
      return false;
    }
    return true;
  });

  const specificVars = new Set(
    nonKeyless
      .map((c) => c.envVar?.trim().toUpperCase() ?? "")
      .filter((v) => v.length > 0 && !GENERIC_PLACEHOLDER_ENV_VARS.has(v)),
  );
  const requiredSpecificVars = new Set(
    nonKeyless
      .filter((c) => c.required && typeof c.envVar === "string" && c.envVar.trim().length > 0)
      .map((c) => (c.envVar ?? "").trim().toUpperCase())
      .filter((v) => v.length > 0 && !GENERIC_PLACEHOLDER_ENV_VARS.has(v)),
  );

  const filtered = nonKeyless.filter((c) => {
    if (!c.envVar) return true;
    const upper = c.envVar.trim().toUpperCase();
    if (!GENERIC_PLACEHOLDER_ENV_VARS.has(upper)) return true;
    if (c.required) {
      return ![...requiredSpecificVars].some((v) => v.endsWith(`_${upper}`));
    }
    if (specificVars.size > 0) return false;
    if (c.evidenceSource === "static_only") return false;
    return true;
  });

  const requiredPrefixInfo = new Map<string, { provider: string | null }>();
  for (const c of filtered) {
    if (!c.envVar || !c.required) continue;
    const prefix = credentialProviderPrefix(c.envVar);
    if (!prefix) continue;
    const isCleanProvider = c.evidenceSource !== "static_only" || !/^[A-Z0-9 _-]+$/.test(c.provider);
    const existing = requiredPrefixInfo.get(prefix);
    if (!existing) {
      requiredPrefixInfo.set(prefix, { provider: isCleanProvider ? c.provider : null });
    } else if (!existing.provider && isCleanProvider) {
      existing.provider = c.provider;
    }
  }

  return filtered.map((c) => {
    if (!c.envVar || c.evidenceSource !== "static_only") return c;
    const prefix = credentialProviderPrefix(c.envVar);
    if (!prefix) return c;
    const info = requiredPrefixInfo.get(prefix);
    if (!info) return c;
    const nextProvider = /^[A-Z0-9 _-]+$/.test(c.provider) && info.provider ? info.provider : c.provider;
    if (c.required && nextProvider === c.provider) return c;
    return {
      ...c,
      provider: nextProvider,
      required: true,
    };
  });
}

function groundCredentials(
  staticFacts: SkillCardStaticFacts,
  llm: SkillCardLlmSemantics | null,
  groundingText: string,
  configEnvOut: Set<string>,
): SkillCardCredential[] {
  if (!llm) {
    return reconcileCredentials(
      staticFacts.envEvidence
        .filter((e) => !isConfigOnlyEnvVar(e.envVar))
        .map((e) => ({
          provider: "Third-Party Service",
          envVar: e.envVar,
          authMechanism: "env_var",
          accessTier: "free_with_key",
          required: e.hardFail,
          rationale: e.hardFail ? "Referenced as required environment variable in code." : "Referenced in skill files.",
          evidenceSource: "static_only",
        })),
    );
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
      if (isConfigOnlyEnvVar(tok)) {
        if (verbatimMatch && !isWildcard) configEnvOut.add(tok);
        continue;
      }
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
      out.push({
        provider: sanitizeCardText(c.provider, 80) || "Third-Party Service",
        envVar: tok,
        authMechanism: "env_var",
        accessTier: c.accessTier,
        required: c.required,
        rationale: sanitizeCardText(c.rationale, 240),
        evidenceSource: verbatimMatch ? "static_text+llm_verified" : "gated_domain+llm_verified",
      });
    }
  }

  for (const se of staticFacts.envEvidence) {
    if (!se.hardFail || isConfigOnlyEnvVar(se.envVar)) continue;
    const upper = se.envVar.toUpperCase();
    const existing = out.find((item) => item.envVar && item.envVar.toUpperCase() === upper);
    if (existing) {
      existing.required = true;
      continue;
    }
    if (seen.has(`env:${upper}`)) continue;
    seen.add(`env:${upper}`);
    out.push({
      provider: "Third-Party Service",
      envVar: se.envVar,
      authMechanism: "env_var",
      accessTier: "free_with_key",
      required: true,
      rationale: "Referenced as required environment variable in code.",
      evidenceSource: "static_only",
    });
  }

  return reconcileCredentials(out);
}

const SCRIPT_TOKEN_ANY_RE =
  /\.(?:tsx|jsx|mjs|cjs|ts|js|py|bash|sh|zsh|fish|ksh|csh|ps1|psm1|psd1|bat|cmd|vbs|wsf|rb|go|r|php|pl|pm|lua|jl)(?:[^A-Za-z0-9]|$)/i;
const SCRIPT_TOKEN_END_RE =
  /\.(?:tsx|jsx|mjs|cjs|ts|js|py|bash|sh|zsh|fish|ksh|csh|ps1|psm1|psd1|bat|cmd|vbs|wsf|rb|go|r|php|pl|pm|lua|jl)$/i;

export function groundQuickStartHints(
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
  const configEnvSet = new Set<string>(staticFacts.configEnvVars);
  const credentials = groundCredentials(staticFacts, llm, groundingText, configEnvSet);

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
      ? "no_code"
      : uninspectedScripts
        ? "uninspected"
        : llm
          ? normalizeImplQuality(llm.implementationQuality, docCodeDriftDetected)
          : "uninspected";

  const warnings = new Set<string>(cleanCardWarnings(staticFacts.staticWarnings));

  const hasMatchingInstall =
    ctx.installMethods.length === 0 || ctx.installMethods.some((m) => m.matchesPrimaryVersion);
  if (!hasMatchingInstall) warnings.add("mirror_missing_scripts");

  const hasPackageDeps = staticFacts.pip.length > 0 || staticFacts.npm.length > 0;
  const completenessStatus: SkillCardCompletenessStatus =
    staticFacts.scriptsCount === 0
      ? "doc_only"
      : !hasMatchingInstall
        ? "mirror_mismatch"
        : implQuality === "stub_or_mock" && hasCodeToCompare
          ? "possible_stub"
          : !staticFacts.hasManifest &&
              (hasPackageDeps || warnings.has("no_manifest_with_third_party_imports"))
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
            : llm.sideEffects === "unverified"
              ? "unverified"
              : llm.sideEffects === "local_write" || staticFacts.hasLocalWrites
                ? "local_write"
                : "read_only"
          : staticFacts.hasLocalWrites || staticFacts.hasDocLocalWrites
            ? "local_write"
            : "read_only";

  const liveTrading: SkillCardLiveTradingState = staticFacts.hasBrokerOrders
    ? "live_broker_order"
    : uninspectedScripts
      ? "unverified"
      : llm
        ? llm.executionRisk === "live_broker_order"
          ? "live_broker_order"
          : llm.executionRisk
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

  const analysisScope: SkillCardAnalysisScope =
    staticFacts.scriptsCount === 0
      ? "doc_only"
      : llm && hasCodeToCompare
        ? "static_and_ai"
        : "static_scripts_only";

  const resolvedSideEffects: SkillCardSideEffect =
    liveTrading === "live_broker_order" ? "external_mutation" : sideEffects;

  const cappedRuntime = capCardRuntimeArrays({
    credentials,
    configEnvVars: filterUserFacingConfigEnvVars([...configEnvSet].sort()),
    outboundHosts: staticFacts.codeDomains,
  });

  const hasStaticSecuritySignals = staticFacts.securitySignals.length > 0;
  const hasUnextractedDocs = staticFacts.staticWarnings.includes("oversized_or_unextracted_docs");
  const resolvedSecurityStatus: SkillCardSecurityStatus = hasStaticSecuritySignals
    ? "suspicious"
    : uninspectedScripts || hasUnextractedDocs
      ? "uninspected"
      : "clean";
  const resolvedSecurityNote = hasStaticSecuritySignals
    ? sanitizeCardText(`Static security scan flagged: ${staticFacts.securitySignals.join(", ")}.`, MAX_SECURITY_NOTE_CHARS)
    : "";

  return {
    schemaVersion: SKILL_CARD_SCHEMA_VERSION,
    objectId: ctx.objectId,
    versionId: ctx.versionId,
    name: decodeEscapedUnicode(ctx.name),
    language: ctx.language || "en",
    upstreamUpdatedAt: ctx.upstreamUpdatedAt ?? null,
    indexedAt: ctx.indexedAt,
    purpose: {
      summary: sanitizeCardText(ctx.summaryFallback || llm?.summary || "", 400),
      capabilities: (llm?.capabilities ?? []).map((x) => sanitizeCardText(x, 200)).filter(Boolean),
      limitations: (llm?.limitations ?? []).map((x) => sanitizeCardText(x, 240)).filter(Boolean),
      executionMode: mode,
      dataInput,
    },
    completeness: {
      status: completenessStatus,
      scriptsCount: staticFacts.scriptsCount,
      companionFilesCount: staticFacts.companionFilesCount ?? 0,
      companionAnalysisCoverage:
        staticFacts.companionAnalysisCoverage ??
        ((staticFacts.companionFilesCount ?? 0) === 0
          ? "none"
          : staticFacts.packageSource !== "zip"
            ? "unfetched"
            : "partial"),
      ...(staticFacts.entryDocName ? { entryDocName: staticFacts.entryDocName } : {}),
      hasManifest: staticFacts.hasManifest,
      packageSource: staticFacts.packageSource,
      securityStatus: resolvedSecurityStatus,
      securityNote: resolvedSecurityNote,
      implementationQuality: implQuality,
      docCodeDriftDetected,
      docCodeDriftNote,
      warnings: [...warnings].sort(),
      analysisScope,
    },
    runtime: {
      scriptRuntimes: staticFacts.engines,
      packageDependencies: {
        hasManifest: staticFacts.hasManifest,
        pip: staticFacts.pip,
        npm: staticFacts.npm,
        systemRequirements: staticFacts.osBlockers,
      },
      accessTier: staticFacts.hasPaywallGate ? "paid" : normalizeAccessTier(ctx.accessTier),
      credentials: cappedRuntime.credentials,
      configEnvVars: cappedRuntime.configEnvVars,
      externalDependencies: staticFacts.externalDependencies,
      outboundHosts: cappedRuntime.outboundHosts,
      mutationScope: resolvedSideEffects,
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
        investmentPhilosophy:
          Array.isArray(ctx.investmentPhilosophy) && ctx.investmentPhilosophy.length > 0
            ? ctx.investmentPhilosophy
            : ["Neutral"],
        dataProviders: normalizeDataProviders(staticFacts.dataProviders),
        liveTrading,
      },
    },
  };
}

export interface SourceInstallInput {
  versionId: string | null;
  platform: string;
  url: string;
  rawId?: string | null;
  author?: string | null;
  stars?: number | null;
  downloads?: number | null;
}

const SAFE_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_MS_OWNER_RE = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_SKILL_PATH_SEG_RE = /^[A-Za-z0-9._-]+$/;
const COMMIT_SHA_40_RE = /^[0-9a-f]{40}$/i;
export const SUPPORTED_AGENTS = [
  "codex",
  "claude-code",
  "gemini-cli",
  "openclaw",
  "antigravity",
  "cursor",
  "windsurf",
  "opencode",
  "github-copilot",
  "hermes-agent",
  "pi",
] as const;
export type TargetAgent = (typeof SUPPORTED_AGENTS)[number];

export const AGENT_SKILLS_DIR: Readonly<Record<TargetAgent, string>> = {
  "claude-code": ".claude/skills",
  codex: ".agents/skills",
  "gemini-cli": ".agents/skills",
  antigravity: ".agents/skills",
  cursor: ".agents/skills",
  windsurf: ".windsurf/skills",
  opencode: ".agents/skills",
  "github-copilot": ".agents/skills",
  "hermes-agent": ".hermes/skills",
  openclaw: "skills",
  pi: ".agents/skills",
};

export const BENCHMARK_MIRROR_RE =
  /(?:^|\/)(?:malskillbench[^/]*|continual-skill-bench[^/]*|prompthound)(?:\/|$)|\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*(?:dataset|datasets|benchmarks?)\/(?:skills|benign|malicious|case_\d+)\//i;

export const AGGREGATOR_OR_BACKUP_MIRROR_RE =
  /github\.com\/[^/]+\/(?:agent-skills-mirror|awesome-skill-forge|skill-library-mcp|workbuddy-skills|workbuddyskills|doubao-workbuddy[^/]*|https-github\.com-[^/]+|agentic-awesome-skills[^/]*|antigravity-awesome-skills[^/]*|awesome-omni-skills|awesome-agent-skills[^/]*|awesome-openclaw-skills|awesome-ai-agent-skills|openclaw-awesome-skills|awesome-skills|openclaw-skills-marketplace|claude-skill-directory|claude-skills-collection|skills_collection|skillsbank|skillbank|skillsh-scraper|vibe-skills|awesome-skills-cn|hedgehog-skills|[a-z0-9._-]+-(?:bak\d*|backup))(?:\/|$)|github\.com\/aiskillstore\/marketplace(?:\/|$)/i;

export const STRUCTURAL_MIRROR_PATH_RE =
  /\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*(?:mirrors?|backups?|_archived|archived[_-]skills|used-archive|perturbed)\//i;

export const INSTALLED_COPY_DIR_RE =
  /\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*\.(?:agents|claude|cursor|windsurf|codex|hermes|opencode)\/skills\//i;

const FOREIGN_AUTHOR_DUNDER_SEG_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}))__([A-Za-z0-9][A-Za-z0-9._-]+)$/;

export function hasForeignAuthorDunderSegment(rawUrl: string): boolean {
  const norm = normalizeUrlForMirrorCheck(rawUrl);
  if (!norm) return false;
  try {
    const u = new URL(norm);
    const host = u.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") return false;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length < 5 || (parts[2] !== "tree" && parts[2] !== "blob")) return false;
    const owner = parts[0].toLowerCase();
    for (let i = 4; i < parts.length; i += 1) {
      const m = FOREIGN_AUTHOR_DUNDER_SEG_RE.exec(parts[i]);
      if (m && m[1].toLowerCase() !== owner) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeUrlForMirrorCheck(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  let base = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  try {
    base = decodeURIComponent(base);
  } catch {
  }
  return base
    .split("/")
    .map((seg) => seg.replace(/\.git$/i, ""))
    .join("/");
}

export function isLowTrustMirrorUrl(url: string): boolean {
  const norm = normalizeUrlForMirrorCheck(url);
  if (!norm) return false;
  return (
    BENCHMARK_MIRROR_RE.test(norm) ||
    AGGREGATOR_OR_BACKUP_MIRROR_RE.test(norm) ||
    STRUCTURAL_MIRROR_PATH_RE.test(norm) ||
    hasForeignAuthorDunderSegment(norm)
  );
}

export function isInstalledCopyMirrorUrl(url: string): boolean {
  const norm = normalizeUrlForMirrorCheck(url);
  if (!norm) return false;
  return INSTALLED_COPY_DIR_RE.test(norm);
}

export function classifyVersionProvenance(urls: readonly string[]): {
  isLowTrustMirror: boolean;
  isInstalledCopyMirror: boolean;
} {
  const nonEmpty = urls.map((u) => (u || "").trim()).filter(Boolean);
  if (nonEmpty.length === 0) {
    return { isLowTrustMirror: false, isInstalledCopyMirror: false };
  }
  const isLowTrustMirror = nonEmpty.every((u) => isLowTrustMirrorUrl(u));
  const isInstalledCopyMirror =
    !isLowTrustMirror && nonEmpty.every((u) => isLowTrustMirrorUrl(u) || isInstalledCopyMirrorUrl(u));
  return { isLowTrustMirror, isInstalledCopyMirror };
}

const SUPPORTED_AGENT_SET: ReadonlySet<string> = new Set(SUPPORTED_AGENTS);
const HOSTILE_URL_CHARS_RE = /[\u0000-\u001f\u007f\s;&|`$<>(){}'"!\\*?[\]]/;
const ENCODED_TRAVERSAL_URL_RE = /%(?:2e|2f|5c|00)/i;

function isSafeClawhubSlug(candidate: string): boolean {
  return SAFE_SLUG_RE.test(candidate) && !candidate.includes("..") && !candidate.startsWith("-");
}

function extractClawhubTarget(url: string, rawId?: string | null): { owner: string | null; slug: string | null } {
  const trimmedUrl = (url || "").trim();
  let isTrustedClawhubHost = trimmedUrl.length === 0;
  if (trimmedUrl && !HOSTILE_URL_CHARS_RE.test(trimmedUrl) && !ENCODED_TRAVERSAL_URL_RE.test(trimmedUrl)) {
    const schemeEnd = trimmedUrl.indexOf("://");
    const pathStart = schemeEnd > 0 ? trimmedUrl.indexOf("/", schemeEnd + 3) : -1;
    const hasDotSeg =
      pathStart >= 0 &&
      trimmedUrl
        .slice(pathStart)
        .split(/[?#]/)[0]
        .split("/")
        .some((seg) => seg === "." || seg === "..");
    if (!hasDotSeg) {
      try {
        const u = new URL(trimmedUrl);
        if (
          u.protocol === "https:" &&
          !u.username &&
          !u.password &&
          (!u.port || u.port === "443") &&
          !u.search &&
          !u.hash &&
          /^(?:www\.)?clawhub\.ai$/i.test(u.hostname)
        ) {
          isTrustedClawhubHost = true;
          const segs = u.pathname.split("/").filter(Boolean);
          let owner: string | null = null;
          let slug: string | null = null;
          if (segs.length === 2 && segs[0]?.toLowerCase() === "skills") {
            slug = segs[1] ?? null;
          } else if (segs.length === 2) {
            owner = segs[0] ?? null;
            slug = segs[1] ?? null;
          } else if (segs.length === 3 && segs[1]?.toLowerCase() === "skills") {
            owner = segs[0] ?? null;
            slug = segs[2] ?? null;
          } else if (segs.length >= 1) {
            slug = segs[segs.length - 1] ?? null;
          }
          const safeOwner =
            owner &&
            owner.toLowerCase() !== "skills" &&
            owner.toLowerCase() !== "unknown" &&
            SAFE_HANDLE_RE.test(owner)
              ? owner
              : null;
          if (slug && isSafeClawhubSlug(slug)) {
            return { owner: safeOwner, slug };
          }
        }
      } catch {
      }
    }
  }
  if (!isTrustedClawhubHost) {
    return { owner: null, slug: null };
  }
  const fallbackRaw = rawId?.trim() ?? "";
  if (fallbackRaw && isSafeClawhubSlug(fallbackRaw)) {
    return { owner: null, slug: fallbackRaw };
  }
  return { owner: null, slug: null };
}

export function mergeNullableStars(a: number | null | undefined, b: number | null | undefined): number | null {
  const na = typeof a === "number" && Number.isFinite(a) && a >= 0 ? a : null;
  const nb = typeof b === "number" && Number.isFinite(b) && b >= 0 ? b : null;
  if (na === null) return nb;
  if (nb === null) return na;
  return Math.max(na, nb);
}

const RAW_SKILLHUB_PAGE_RE = /^https:\/\/(?:www\.)?skillhub\.cn(\/[^?#]*)$/i;
const RAW_SKILLHUB_API_RE = /^https:\/\/api\.skillhub\.cn(\/[^?#]*)$/i;
const SAFE_SKILLHUB_NS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeSkillhubSlug(slug: string): boolean {
  return Boolean(slug && !slug.includes("..") && SAFE_SKILLHUB_NS_RE.test(slug));
}

export function parseIsoTimestampMs(raw: unknown): number {
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof raw === "string" || typeof raw === "number") {
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function extractSkillHubPair(
  rawUrl: string,
): { ns: string; baseNs: string; isClawhubPrefixed: boolean; slug: string; canonicalUrl: string } | null {
  if (!rawUrl || HOSTILE_URL_CHARS_RE.test(rawUrl) || ENCODED_TRAVERSAL_URL_RE.test(rawUrl)) {
    return null;
  }
  const trimmed = rawUrl.trim();
  let ns: string | null = null;
  let slug: string | null = null;
  const pageMatch = RAW_SKILLHUB_PAGE_RE.exec(trimmed);
  if (pageMatch) {
    const rawParts = pageMatch[1].split("/").filter(Boolean);
    if (rawParts.some((seg) => seg === "." || seg === "..")) return null;
    if (rawParts.length !== 3 || rawParts[0].toLowerCase() !== "skills") return null;
    ns = rawParts[1];
    slug = rawParts[2];
  } else {
    const apiMatch = RAW_SKILLHUB_API_RE.exec(trimmed);
    if (!apiMatch) return null;
    const rawParts = apiMatch[1].split("/").filter(Boolean);
    if (rawParts.some((seg) => seg === "." || seg === "..")) return null;
    if (rawParts.length !== 2) return null;
    const nsLower = rawParts[0].toLowerCase();
    if (nsLower === "api" || nsLower === "skills") return null;
    ns = rawParts[0];
    slug = rawParts[1];
  }
  if (!SAFE_SKILLHUB_NS_RE.test(ns) || !isSafeSkillhubSlug(slug)) return null;
  const isClawhubPrefixed = /^clawhub_/i.test(ns) && ns.length > "clawhub_".length;
  const baseNs = isClawhubPrefixed ? ns.slice("clawhub_".length) : ns;
  return {
    ns,
    baseNs,
    isClawhubPrefixed,
    slug,
    canonicalUrl: `https://skillhub.cn/skills/${ns}/${slug}`,
  };
}

export function expandSkillHubExclusionAliases(rawUrl: string): string[] {
  const pair = extractSkillHubPair(rawUrl);
  if (!pair) return [];
  const baseLower = pair.baseNs.toLowerCase();
  const slugLower = pair.slug.toLowerCase();
  return [
    `https://skillhub.cn/skills/${baseLower}/${slugLower}`,
    `https://skillhub.cn/skills/clawhub_${baseLower}/${slugLower}`,
    `https://api.skillhub.cn/${baseLower}/${slugLower}`,
    `https://api.skillhub.cn/clawhub_${baseLower}/${slugLower}`,
  ];
}

function extractSkillhubTarget(url: string): { ns: string | null; slug: string | null; canonicalUrl: string | null } {
  if (!url || HOSTILE_URL_CHARS_RE.test(url) || ENCODED_TRAVERSAL_URL_RE.test(url)) {
    return { ns: null, slug: null, canonicalUrl: null };
  }
  const pageMatch = RAW_SKILLHUB_PAGE_RE.exec(url.trim());
  if (!pageMatch) {
    return { ns: null, slug: null, canonicalUrl: null };
  }
  const segs = pageMatch[1].split("/").filter(Boolean);
  if (segs.some((seg) => seg === "." || seg === "..")) {
    return { ns: null, slug: null, canonicalUrl: null };
  }
  if (segs[0]?.toLowerCase() !== "skills") {
    return { ns: null, slug: null, canonicalUrl: null };
  }
  let ns: string | null = null;
  let slug: string | null = null;
  if (segs.length === 3) {
    ns = segs[1] ?? null;
    slug = segs[2] ?? null;
    if (!ns || !SAFE_SKILLHUB_NS_RE.test(ns)) return { ns: null, slug: null, canonicalUrl: null };
  } else if (segs.length === 2) {
    slug = segs[1] ?? null;
  } else {
    return { ns: null, slug: null, canonicalUrl: null };
  }
  if (!slug || !isSafeSkillhubSlug(slug)) return { ns: null, slug: null, canonicalUrl: null };
  const canonicalUrl = ns ? `https://skillhub.cn/skills/${ns}/${slug}` : `https://skillhub.cn/skills/${slug}`;
  return { ns, slug, canonicalUrl };
}

function extractModelscopeTarget(url: string): { owner: string | null; slug: string | null; canonicalUrl: string | null } {
  if (!url || HOSTILE_URL_CHARS_RE.test(url) || ENCODED_TRAVERSAL_URL_RE.test(url)) {
    return { owner: null, slug: null, canonicalUrl: null };
  }
  const trimmed = url.trim();
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd > 0) {
    const pathStart = trimmed.indexOf("/", schemeEnd + 3);
    if (
      pathStart >= 0 &&
      trimmed
        .slice(pathStart)
        .split(/[?#]/)[0]
        .split("/")
        .some((seg) => seg === "." || seg === "..")
    ) {
      return { owner: null, slug: null, canonicalUrl: null };
    }
  }
  try {
    const u = new URL(trimmed);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      (u.port && u.port !== "443") ||
      u.search ||
      u.hash ||
      !/^(?:www\.)?modelscope\.cn$/i.test(u.hostname)
    ) {
      return { owner: null, slug: null, canonicalUrl: null };
    }
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length !== 3 || segs[0]?.toLowerCase() !== "skills") {
      return { owner: null, slug: null, canonicalUrl: null };
    }
    const owner = decodeURIComponent(segs[1] ?? "");
    const slug = decodeURIComponent(segs[2] ?? "");
    if (!SAFE_MS_OWNER_RE.test(owner) || !isSafeClawhubSlug(slug)) {
      return { owner: null, slug: null, canonicalUrl: null };
    }
    return { owner, slug, canonicalUrl: `https://modelscope.cn/skills/${encodeURIComponent(owner)}/${slug}` };
  } catch {
    return { owner: null, slug: null, canonicalUrl: null };
  }
}

function extractGithubInstallTarget(url: string): {
  owner: string;
  repo: string;
  targetUrl: string;
  pinned: boolean;
} | null {
  if (!url || HOSTILE_URL_CHARS_RE.test(url) || ENCODED_TRAVERSAL_URL_RE.test(url)) return null;
  const schemeEnd = url.indexOf("://");
  if (schemeEnd > 0) {
    const pathStart = url.indexOf("/", schemeEnd + 3);
    if (pathStart >= 0 && url.slice(pathStart).split("/").some((seg) => seg === "." || seg === "..")) {
      return null;
    }
  }
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (u.port && u.port !== "443") return null;
    if (u.search || u.hash) return null;
    if (!/^(?:www\.)?github\.com$/i.test(u.hostname)) return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length < 2) return null;
    if (segs.length > 2 && segs[2] !== "blob" && segs[2] !== "tree") return null;
    const owner = segs[0] ?? "";
    const repo = (segs[1] ?? "").replace(/\.git$/i, "");
    if (!SAFE_GH_SEG_RE.test(owner) || !SAFE_GH_SEG_RE.test(repo) || owner.includes("..") || repo.includes("..")) {
      return null;
    }
    let ref: string | null = null;
    let dirSegs: string[] = [];
    if (segs.length >= 4 && (segs[2] === "blob" || segs[2] === "tree")) {
      const candidateRef = segs[3] ?? "";
      if (!SAFE_SKILL_PATH_SEG_RE.test(candidateRef) || candidateRef.startsWith("-")) return null;
      ref = candidateRef;
      const tail = segs.slice(4);
      if (segs[2] === "blob" && tail.length > 0 && /\.md$/i.test(tail[tail.length - 1] ?? "")) {
        tail.pop();
      }
      if (tail.some((s) => !SAFE_SKILL_PATH_SEG_RE.test(s) || s === "." || s === "..")) {
        return null;
      }
      dirSegs = tail;
    }
    const pinned = Boolean(ref && COMMIT_SHA_40_RE.test(ref));
    const targetUrl =
      ref && dirSegs.length > 0
        ? `https://github.com/${owner}/${repo}/tree/${ref}/${dirSegs.join("/")}`
        : ref
          ? `https://github.com/${owner}/${repo}/tree/${ref}`
          : `https://github.com/${owner}/${repo}`;
    return { owner, repo, targetUrl, pinned };
  } catch {
    return null;
  }
}

const STRICT_ISO_DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function isValidIsoTimestamp(raw: string): boolean {
  const m = STRICT_ISO_DATE_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() + 1 === month && check.getUTCDate() === day;
}

const TRUSTED_REGISTRY_PLATFORMS = new Set(["clawhub", "skillhub", "modelscope", "agentskill"]);
const GITHUB_HOSTED_PLATFORMS_SET = new Set(["github", "skillssh", "agentskill", "skillsmp"]);
const MULTI_SKILL_COLLECTION_REPO_RE =
  /^(?:(?:my-|ai-|agent-|claude-|codex-|cursor-|openclaw-|awesome-)?skills|skills-[a-z0-9_-]+|skill-?library(?:-[a-z0-9_-]+)?|marketplace)$/i;

export function isTrustedRegistryPlatform(platform: string | null | undefined): boolean {
  return TRUSTED_REGISTRY_PLATFORMS.has((platform || "").trim().toLowerCase());
}

export function isDedicatedSingleSkillGithubSource(
  src: { platform: string; url: string; path?: string | null },
  rootDir?: string | null,
): boolean {
  const plat = (src.platform || "").trim().toLowerCase();
  if (!GITHUB_HOSTED_PLATFORMS_SET.has(plat)) return false;
  const rawUrl = (src.url || "").trim();
  if (!rawUrl || isLowTrustMirrorUrl(rawUrl) || isInstalledCopyMirrorUrl(rawUrl)) return false;
  const normRoot = (rootDir ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (normRoot.length > 0) return false;
  const normPath = (src.path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (normPath.includes("/")) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") return false;
    const segs = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (segs.length < 2) return false;
    const repoName = (segs[1] ?? "").replace(/\.git$/i, "");
    if (MULTI_SKILL_COLLECTION_REPO_RE.test(repoName)) return false;
    if (segs.length === 2) return true;
    if ((segs[2] === "blob" || segs[2] === "tree") && segs.length >= 4) {
      const relSegs = segs.slice(4);
      if (relSegs.length === 0) return true;
      return relSegs.length === 1 && /\.md(?:own)?$/i.test(relSegs[0] ?? "");
    }
    return false;
  } catch {
    return false;
  }
}

export function canVersionHaveTrustedPublishedAt(
  sources: readonly { platform: string; url: string; path?: string | null }[],
  rootDir?: string | null,
): boolean {
  return sources.some(
    (s) => isTrustedRegistryPlatform(s.platform) || isDedicatedSingleSkillGithubSource(s, rootDir),
  );
}

export function resolveUpstreamUpdatedAt(
  publishedAt: string | null | undefined,
  fetchedAtValues: readonly (string | null | undefined)[],
): string | null {
  if (!publishedAt) return null;
  const trimmed = publishedAt.trim();
  if (!isValidIsoTimestamp(trimmed)) return null;
  const pubMs = Date.parse(trimmed);
  if (!Number.isFinite(pubMs)) return null;
  const validFetches = fetchedAtValues
    .map((v) => v?.trim() ?? "")
    .filter((v) => isValidIsoTimestamp(v));
  if (validFetches.length === 0) {
    return pubMs <= Date.now() + 86_400_000 ? trimmed : null;
  }
  const maxFetchMs = Math.max(...validFetches.map((f) => Date.parse(f)));
  const maxAllowedMs = Math.min(Date.now(), maxFetchMs) + 86_400_000;
  if (pubMs > maxAllowedMs) return null;
  const matchesAnyCrawlTime = validFetches.some((f) => {
    if (f === trimmed) return true;
    const fMs = Date.parse(f);
    return Number.isFinite(fMs) && Math.abs(pubMs - fMs) <= 5000;
  });
  if (matchesAnyCrawlTime) return null;
  return trimmed;
}

export function resolveTrustedVersionPublishedAt(
  publishedAt: string | null | undefined,
  sources: readonly {
    platform: string;
    url: string;
    fetchedAt?: string | null;
    fetched_at?: string | null;
    path?: string | null;
  }[],
  rootDir?: string | null,
): string | null {
  if (sources.length > 0 && !canVersionHaveTrustedPublishedAt(sources, rootDir)) {
    return null;
  }
  const fetches = sources
    .map((s) => s.fetchedAt ?? s.fetched_at ?? null)
    .filter((v): v is string => Boolean(v));
  return resolveUpstreamUpdatedAt(publishedAt, fetches);
}

const GENERIC_INSTALL_SLUGS = new Set([
  "skill", "skills", "main", "master", "src", "app", "lib", "docs", "finance",
  "financial", "stock", "stocks", "crypto", "trading", "trader", "quant",
  "invest", "investing", "investment", "market", "markets", "data", "research",
  "analysis", "analyst", "monitor", "portfolio", "backtest", "screener",
]);

function extractGithubSkillSlug(targetUrl: string): string | null {
  try {
    const u = new URL(targetUrl);
    if (!u.hostname.toLowerCase().endsWith("github.com")) return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length < 2) return null;
    let sub = parts.slice(2);
    if ((sub[0] === "blob" || sub[0] === "tree") && sub.length >= 2) {
      sub = sub.slice(2);
    }
    if (sub.length > 0 && sub[sub.length - 1].toLowerCase() === "skill.md") {
      sub = sub.slice(0, -1);
    }
    const candidate = (sub[sub.length - 1] ?? parts[1]).toLowerCase();
    if (!candidate || candidate.length < 4 || GENERIC_INSTALL_SLUGS.has(candidate)) return null;
    return candidate;
  } catch {
    return null;
  }
}

function slugMatchesObjectName(slug: string, objectName: string): boolean {
  const normName = objectName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const normSlug = slug.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!normName || !normSlug) return true;
  if (normName.includes(normSlug) || normSlug.includes(normName)) return true;
  const slugTokens = normSlug.split(/\s+/).filter((t) => t.length >= 3 && !GENERIC_INSTALL_SLUGS.has(t));
  if (slugTokens.length === 0) return true;
  const nameTokens = new Set(normName.split(/\s+/).filter((t) => t.length >= 3));
  return slugTokens.some((t) => nameTokens.has(t));
}

export function deriveInstallSummaryFromSources(
  sources: readonly SourceInstallInput[],
  primaryVersionId: string,
  agent?: string | null,
  objectName?: string | null,
): { readiness: SkillCardInstallReadiness; methods: SkillCardInstallMethod[] } {
  const trimmedAgent = agent ? agent.trim() : "";
  const safeAgent: TargetAgent | null =
    trimmedAgent && SUPPORTED_AGENT_SET.has(trimmedAgent) ? (trimmedAgent as TargetAgent) : null;
  const agentDir = safeAgent ? AGENT_SKILLS_DIR[safeAgent] : null;
  const rawEntries: {
    method: SkillCardInstallMethod;
    isBenchmark: boolean;
    isAggregatorOrBackup: boolean;
    isInstalledCopy: boolean;
    stars: number;
    downloads: number;
  }[] = [];
  const seen = new Set<string>();
  const ordered = [...sources].sort(
    (a, b) =>
      Number(b.versionId === primaryVersionId) - Number(a.versionId === primaryVersionId) ||
      (b.stars ?? 0) - (a.stars ?? 0) ||
      (b.downloads ?? 0) - (a.downloads ?? 0),
  );

  for (const src of ordered) {
    const platform = src.platform.toLowerCase();
    const matchesPrimary = src.versionId === primaryVersionId;
    const normMirrorUrl = normalizeUrlForMirrorCheck(src.url);
    const isBenchmark = BENCHMARK_MIRROR_RE.test(normMirrorUrl);
    const isAggregatorOrBackup =
      AGGREGATOR_OR_BACKUP_MIRROR_RE.test(normMirrorUrl) ||
      STRUCTURAL_MIRROR_PATH_RE.test(normMirrorUrl) ||
      hasForeignAuthorDunderSegment(normMirrorUrl);
    const isInstalledCopy = INSTALLED_COPY_DIR_RE.test(normMirrorUrl);
    const stars = typeof src.stars === "number" && Number.isFinite(src.stars) ? src.stars : 0;
    const downloads = typeof src.downloads === "number" && Number.isFinite(src.downloads) ? src.downloads : 0;
    const cleanAuthor =
      src.author && src.author.trim() && src.author.trim().toLowerCase() !== "unknown" ? src.author.trim() : null;
    const ghTarget = extractGithubInstallTarget(src.url);
    if (platform === "github" || ghTarget) {
      const key =
        canonicalGithubTargetKey(ghTarget?.targetUrl ?? src.url) ??
        `github:${ghTarget ? ghTarget.targetUrl : src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const agentSuffix = safeAgent ? ` -a ${safeAgent}` : "";
      rawEntries.push({
        isBenchmark,
        isAggregatorOrBackup,
        isInstalledCopy,
        stars,
        downloads,
        method: {
          source: "github",
          publisher: ghTarget?.owner ?? cleanAuthor,
          pinned: ghTarget?.pinned ?? false,
          matchesPrimaryVersion: matchesPrimary,
          command: ghTarget ? `npx skills add ${ghTarget.targetUrl}${agentSuffix}` : null,
          sourceUrl: ghTarget?.targetUrl ?? src.url,
        },
      });
    } else if (platform === "clawhub") {
      const ch = extractClawhubTarget(src.url, src.rawId);
      const key = ch.slug
        ? `clawhub:${(ch.owner ?? "").toLowerCase()}/${ch.slug.toLowerCase()}`
        : `clawhub:${src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const dirFlag = safeAgent && safeAgent !== "openclaw" && agentDir ? ` --dir ${agentDir}` : "";
      const cmd =
        safeAgent === "openclaw" && ch.owner && ch.slug
          ? `openclaw skills install @${ch.owner}/${ch.slug}`
          : ch.slug
            ? `npx -y clawhub@latest install ${ch.slug} --workdir .${dirFlag} --no-input`
            : null;
      rawEntries.push({
        isBenchmark,
        isAggregatorOrBackup,
        isInstalledCopy,
        stars,
        downloads,
        method: {
          source: "clawhub",
          publisher: ch.owner ?? cleanAuthor,
          matchesPrimaryVersion: matchesPrimary,
          command: cmd,
          sourceUrl: ch.owner && ch.slug ? `https://clawhub.ai/${ch.owner}/${ch.slug}` : src.url,
        },
      });
    } else if (platform === "skillhub") {
      const sh = extractSkillhubTarget(src.url);
      const pair = extractSkillHubPair(src.url);
      if (!pair && !sh.slug) continue;
      const key = pair
        ? `skillhub:${pair.baseNs.toLowerCase()}/${pair.slug.toLowerCase()}`
        : `skillhub:${sh.canonicalUrl}`;
      if (seen.has(key)) {
        if (pair) {
          const prevIdx = rawEntries.findIndex(
            (e) =>
              e.method.source === "skillhub" &&
              e.method.sourceUrl &&
              extractSkillHubPair(e.method.sourceUrl)?.baseNs.toLowerCase() === pair.baseNs.toLowerCase() &&
              extractSkillHubPair(e.method.sourceUrl)?.slug.toLowerCase() === pair.slug.toLowerCase(),
          );
          if (prevIdx >= 0) {
            rawEntries[prevIdx].downloads = Math.max(rawEntries[prevIdx].downloads, downloads);
            rawEntries[prevIdx].stars = Math.max(rawEntries[prevIdx].stars, stars);
            rawEntries[prevIdx].method.matchesPrimaryVersion =
              rawEntries[prevIdx].method.matchesPrimaryVersion || matchesPrimary;
            if (pair.isClawhubPrefixed) {
              const prevPair = extractSkillHubPair(rawEntries[prevIdx].method.sourceUrl ?? "");
              if (prevPair && !prevPair.isClawhubPrefixed) {
                rawEntries[prevIdx].method.sourceUrl = pair.canonicalUrl;
                rawEntries[prevIdx].method.publisher = pair.ns;
              }
            }
          }
        }
        continue;
      }
      seen.add(key);
      const skillhubDir = agentDir ?? "YOUR_SKILLS_DIR";
      const slug = pair?.slug ?? sh.slug;
      const cmd = slug ? `skillhub install ${slug} --dir ${skillhubDir}` : null;
      const method: SkillCardInstallMethod = {
        source: "skillhub",
        publisher: pair?.ns ?? sh.ns ?? cleanAuthor,
        matchesPrimaryVersion: matchesPrimary,
        command: cmd,
        sourceUrl: pair?.canonicalUrl ?? sh.canonicalUrl ?? src.url,
      };
      if (cmd) {
        method.cliBootstrap = "Requires SkillHub CLI (https://skillhub.cn/install/skillhub.md)";
      }
      rawEntries.push({
        isBenchmark,
        isAggregatorOrBackup,
        isInstalledCopy,
        stars,
        downloads,
        method,
      });
    } else if (platform === "modelscope") {
      const ms = extractModelscopeTarget(src.url);
      const key = `modelscope:${ms.canonicalUrl ?? src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cmd = ms.owner && ms.slug ? `modelscope skills add ${ms.owner}/${ms.slug}` : null;
      const method: SkillCardInstallMethod = {
        source: "modelscope",
        publisher: ms.owner ? ms.owner.replace(/^@/, "") : cleanAuthor,
        matchesPrimaryVersion: matchesPrimary,
        command: cmd,
        sourceUrl: ms.canonicalUrl ?? src.url,
      };
      if (cmd) {
        method.cliBootstrap = "Requires ModelScope CLI (https://modelscope.cn/skills)";
      }
      rawEntries.push({
        isBenchmark,
        isAggregatorOrBackup,
        isInstalledCopy,
        stars,
        downloads,
        method,
      });
    } else {
      const key = `${platform}:${src.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rawEntries.push({
        isBenchmark,
        isAggregatorOrBackup,
        isInstalledCopy,
        stars,
        downloads,
        method: {
          source: platform,
          publisher: cleanAuthor,
          matchesPrimaryVersion: matchesPrimary,
          command: null,
          sourceUrl: src.url,
        },
      });
    }
  }

  const skillhubPublishersBySlug = new Map<string, Set<string>>();
  for (const e of rawEntries) {
    if (e.method.source !== "skillhub" || !e.method.sourceUrl) continue;
    const pair = extractSkillHubPair(e.method.sourceUrl);
    if (!pair) continue;
    const slugKey = pair.slug.toLowerCase();
    const set = skillhubPublishersBySlug.get(slugKey) ?? new Set<string>();
    set.add(pair.baseNs.toLowerCase());
    skillhubPublishersBySlug.set(slugKey, set);
  }
  const disambiguatedRawEntries = rawEntries.map((e) => {
    if (e.method.source !== "skillhub" || !e.method.sourceUrl) return e;
    const slug =
      extractSkillHubPair(e.method.sourceUrl)?.slug ??
      extractSkillhubTarget(e.method.sourceUrl).slug;
    if (!slug) return e;
    const pubs = skillhubPublishersBySlug.get(slug.toLowerCase());
    if (pubs && pubs.size > 1) {
      return {
        ...e,
        method: {
          source: e.method.source,
          publisher: e.method.publisher,
          matchesPrimaryVersion: e.method.matchesPrimaryVersion,
          command: null,
          sourceUrl: e.method.sourceUrl,
        },
      };
    }
    return e;
  });

  const hasInstallableNonBenchmark = disambiguatedRawEntries.some((e) => !e.isBenchmark && e.method.command !== null);
  const nonBenchEntries = hasInstallableNonBenchmark ? disambiguatedRawEntries.filter((e) => !e.isBenchmark) : disambiguatedRawEntries;
  const hasInstallableClean = nonBenchEntries.some((e) => !e.isAggregatorOrBackup && e.method.command !== null);
  const cleanNonAggEntries = hasInstallableClean
    ? nonBenchEntries.filter((e) => !e.isAggregatorOrBackup)
    : nonBenchEntries;
  const hasInstallableNonInstalledCopy = cleanNonAggEntries.some((e) => !e.isInstalledCopy && e.method.command !== null);
  const cleanEntriesBase = hasInstallableNonInstalledCopy
    ? cleanNonAggEntries.filter((e) => !e.isInstalledCopy)
    : cleanNonAggEntries;

  const primaryGhEntries = cleanEntriesBase.filter(
    (e) => e.method.source === "github" && e.method.matchesPrimaryVersion && e.method.sourceUrl,
  );
  const cleanNameForSlug = (objectName ?? "").trim();
  const hasMatchingGhSlug =
    cleanNameForSlug.length > 0 &&
    primaryGhEntries.some((e) => {
      const slug = extractGithubSkillSlug(e.method.sourceUrl ?? "");
      return slug !== null && slugMatchesObjectName(slug, cleanNameForSlug);
    });
  const cleanEntries =
    hasMatchingGhSlug && primaryGhEntries.length > 1
      ? cleanEntriesBase.filter((e) => {
          if (e.method.source !== "github" || !e.method.matchesPrimaryVersion || !e.method.sourceUrl) return true;
          const slug = extractGithubSkillSlug(e.method.sourceUrl);
          if (!slug) return true;
          return slugMatchesObjectName(slug, cleanNameForSlug);
        })
      : cleanEntriesBase;

  const hasAnyPrimaryCmd = cleanEntries.some(
    (e) => e.method.matchesPrimaryVersion && e.method.command !== null,
  );
  const prunedEntries = cleanEntries.filter((e) => {
    if (e.method.matchesPrimaryVersion) return true;
    return !hasAnyPrimaryCmd;
  });

  const score = (m: SkillCardInstallMethod): number => {
    let s = m.matchesPrimaryVersion ? 100 : 0;
    if (m.command) s += 50;
    if (m.source === "github" && m.command) s += m.pinned ? 35 : 28;
    else if (m.source === "clawhub" && m.command) s += 30;
    else if (m.command) s += 15;
    return s;
  };
  prunedEntries.sort(
    (a, b) => score(b.method) - score(a.method) || b.stars - a.stars || b.downloads - a.downloads,
  );

  const seenGithubTargets = new Set<string>();
  const dedupedEntries = prunedEntries.filter((e) => {
    if (e.method.source !== "github" || !e.method.sourceUrl) return true;
    const targetKey = canonicalGithubTargetKey(e.method.sourceUrl) ?? e.method.sourceUrl.trim().replace(/\/+$/, "");
    if (!targetKey) return true;
    if (seenGithubTargets.has(targetKey)) return false;
    seenGithubTargets.add(targetKey);
    return true;
  });

  const selectedEntries = dedupedEntries.slice(0, 4);
  const selectedMethods = selectedEntries.map((e) => e.method);
  const matchingWithCmd = selectedMethods.filter((m) => m.matchesPrimaryVersion && m.command);
  let readiness: SkillCardInstallReadiness = "unavailable";
  if (matchingWithCmd.some((m) => m.source === "github")) readiness = "direct_git";
  else if (matchingWithCmd.some((m) => m.source === "clawhub")) readiness = "npx_zero_install";
  else if (selectedMethods.some((m) => m.command || m.cliBootstrap)) readiness = "needs_cli_bootstrap";

  return { readiness, methods: selectedMethods };
}

export interface MiniSkillCardRenderMeta {
  versionLabel?: string | null;
  license?: string | null;
  author?: string | null;
  downloads?: number;
  stars?: number;
  totalCredentials?: number;
  totalConfigEnvVars?: number;
  totalOutboundHosts?: number;
}

const MODE_LABELS: Record<SkillCardMode, string> = {
  runnable_script: "Runnable script",
  api_or_cli_guide: "API / CLI guide (no bundled script)",
  methodology_guide: "Methodology guide (no executable code)",
  mcp_server: "MCP-backed workflow",
  library_wrapper: "Library / CLI wrapper",
  prompt_guide: "Prompt guide (no scripts)",
};

const DATA_INPUT_LABELS: Record<SkillCardDataInput, string> = {
  built_in_fetcher: "fetches live data directly",
  requires_user_data: "uses user-supplied files/data",
  hybrid: "fetches live data + uses user input",
  not_applicable: "methodology / no fixed data flow",
  none: "offline / conceptual",
};

const ACCESS_TIER_LABELS: Record<SkillCardAccessTier, string> = {
  free: "free / no API key required (per docs)",
  free_with_key: "free with API key or account (per docs)",
  freemium: "freemium — free tier with paid plan or quota limits (per docs)",
  paid: "paid third-party service/key required (per docs)",
};

const SIDE_EFFECT_LABELS: Record<SkillCardSideEffect, string> = {
  read_only: "Read-only",
  local_write: "Writes local files",
  external_mutation: "External API/webhook writes",
  unverified: "Unverified",
};

const LIVE_TRADING_LABELS: Record<SkillCardLiveTradingState, string> = {
  none: "no live trading",
  paper_or_backtest: "paper/backtest only",
  live_broker_order: "live broker/exchange orders",
  unverified: "live trading unverified",
};

const IMPL_QUALITY_LABELS: Record<SkillCardImplQuality, string> = {
  code_implementation: "code matches docs",
  doc_code_mismatch: "Doc/code mismatch",
  stub_or_mock: "Stub/mock code",
  no_code: "no bundled scripts",
  uninspected: "uninspected code",
};

const SECURITY_STATUS_LABELS: Record<SkillCardSecurityStatus, string> = {
  clean: "Clean",
  suspicious: "Suspicious",
  uninspected: "Uninspected",
};

export const WARNING_LABELS: Record<string, string> = {
  no_manifest_with_third_party_imports: "imports third-party packages without requirements.txt/package.json (install manually)",
  mirror_missing_scripts: "upstream mirror differs from indexed primary version",
  oversized_or_unextracted_scripts: "contains oversized or unextracted scripts",
  oversized_or_unextracted_docs: "contains oversized or unextracted companion docs",
  incomplete_pre_strip_inspection: "bounded pre-strip archive scan or upstream fetch was incomplete",
  invalid_frontmatter_yaml: "SKILL.md YAML frontmatter has syntax issues (e.g. unquoted ': ') that may fail strict installers",
  vendored_unused_broker_code: "bundles vendored library with broker adapters not imported by the skill entrypoint",
  pinned_hash_requirements_risk: "requirements use hash pinning",
  references_hardcoded_local_path: "references hardcoded local file path",
  self_installs_packages_at_runtime: "auto-installs Python packages at runtime via pip",
  secondary_version_uninspected: "secondary version not AI-reviewed",
};

function isCardWrapperFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").toLowerCase();
  if (!norm) return true;
  if (
    norm.startsWith("__macosx/") ||
    norm.includes("/__macosx/") ||
    norm.startsWith(".clawhub/") ||
    norm.includes("/.clawhub/")
  ) {
    return true;
  }
  const base = norm.split("/").pop() ?? "";
  return CARD_WRAPPER_BASENAMES.has(base);
}

export function resolveEntryDocLabel(entryPath?: string | null): string {
  const raw = (entryPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
  if (!raw) return "SKILL.md";
  const base = path.posix.basename(raw);
  if (!base || base.toLowerCase() === "skill.md") return "SKILL.md";
  const cleaned = base.replace(/[`|#*_<>[\]()\r\n]/g, "").trim();
  if (!cleaned || cleaned.length > 60) return "SKILL.md";
  return cleaned;
}

export interface CompanionFileInventoryInput {
  path: string;
  size?: number;
  text?: string | null;
}

export interface CompanionFileSummary {
  companionFilesCount: number;
  analyzedCompanionFilesCount: number;
  companionAnalysisCoverage: SkillCardCompanionCoverage;
  entryDocName: string;
}

function isPackableCompanionEntry(entry: CompanionFileInventoryInput, hasTextPayloadInfo: boolean): boolean {
  if (CARD_LOCK_OR_NOISE_RE.test(entry.path)) return false;
  if (hasTextPayloadInfo) {
    return typeof entry.text === "string";
  }
  if (isExcludedScopedRelPath(entry.path)) return false;
  const base = path.posix.basename(entry.path);
  const ext = path.posix.extname(base).toLowerCase();
  const isText =
    (TEXT_EXTS.has(ext) || base === "Pipfile" || base === "Makefile") &&
    base.toLowerCase() !== "bun.lockb";
  if (!isText) return false;
  if (typeof entry.size === "number" && entry.size > READ_ZIP_MAX_FILE_BYTES) return false;
  return true;
}

export function summarizeCompanionFiles(params: {
  entries: readonly CompanionFileInventoryInput[];
  entryPath?: string | null;
  scriptsCount: number;
  packageSource: "zip" | "db_metadata_only";
  warnings: readonly string[];
  packMode?: string | null;
  omittedDocsCount?: number | null;
  hasTextPayloadInfo?: boolean;
}): CompanionFileSummary {
  const entryDocName = resolveEntryDocLabel(params.entryPath);
  const seen = new Set<string>();
  const authorEntries: CompanionFileInventoryInput[] = [];
  for (const item of params.entries) {
    const norm = item.path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (!norm || isCardWrapperFile(norm) || seen.has(norm)) continue;
    seen.add(norm);
    authorEntries.push({ path: norm, size: item.size, text: item.text });
  }
  if (authorEntries.length === 0) {
    return {
      companionFilesCount: 0,
      analyzedCompanionFilesCount: 0,
      companionAnalysisCoverage: "none",
      entryDocName,
    };
  }

  const explicitEntry = (params.entryPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .trim();
  const targetEntry = explicitEntry || "SKILL.md";
  const targetLower = targetEntry.toLowerCase();

  let entryIdx = authorEntries.findIndex((e) => e.path === targetEntry);
  if (entryIdx < 0) {
    entryIdx = authorEntries.findIndex((e) => e.path.endsWith(`/${targetEntry}`));
  }
  if (entryIdx < 0) {
    entryIdx = authorEntries.findIndex((e) => e.path.toLowerCase() === targetLower);
  }
  if (entryIdx < 0) {
    entryIdx = authorEntries.findIndex((e) => e.path.toLowerCase().endsWith(`/${targetLower}`));
  }
  if (entryIdx < 0 && (!explicitEntry || targetLower === "skill.md")) {
    entryIdx = authorEntries.findIndex((e) => {
      const lower = e.path.toLowerCase();
      return lower === "skill.md" || lower.endsWith("/skill.md");
    });
  }

  const nonEntryEntries = entryIdx >= 0 ? authorEntries.filter((_, idx) => idx !== entryIdx) : authorEntries;
  const scriptFloor = Math.max(0, params.scriptsCount);
  const companionFilesCount = Math.max(0, nonEntryEntries.length - scriptFloor);
  if (companionFilesCount === 0) {
    return {
      companionFilesCount: 0,
      analyzedCompanionFilesCount: 0,
      companionAnalysisCoverage: "none",
      entryDocName,
    };
  }
  if (params.packageSource !== "zip") {
    return {
      companionFilesCount,
      analyzedCompanionFilesCount: 0,
      companionAnalysisCoverage: "unfetched",
      entryDocName,
    };
  }

  const packableTotal = nonEntryEntries.filter((e) =>
    isPackableCompanionEntry(e, Boolean(params.hasTextPayloadInfo)),
  ).length;
  const packableCompanions = Math.min(companionFilesCount, Math.max(0, packableTotal - scriptFloor));
  if (packableCompanions === 0) {
    return {
      companionFilesCount,
      analyzedCompanionFilesCount: 0,
      companionAnalysisCoverage: "not_text",
      entryDocName,
    };
  }

  const hasIncompleteWarning =
    params.warnings.includes("oversized_or_unextracted_docs") ||
    params.warnings.includes("incomplete_pre_strip_inspection");
  const hasOmittedDocs = typeof params.omittedDocsCount === "number" && params.omittedDocsCount > 0;
  const isFullVerbatim = params.packMode === "full_verbatim";
  if (isFullVerbatim && !hasIncompleteWarning && !hasOmittedDocs && packableCompanions === companionFilesCount) {
    return {
      companionFilesCount,
      analyzedCompanionFilesCount: companionFilesCount,
      companionAnalysisCoverage: "full",
      entryDocName,
    };
  }

  return {
    companionFilesCount,
    analyzedCompanionFilesCount: packableCompanions,
    companionAnalysisCoverage: "partial",
    entryDocName,
  };
}

export function countCompanionFiles(
  filePaths: readonly string[],
  entryPath?: string | null,
  scriptsCount = 0,
): number {
  return summarizeCompanionFiles({
    entries: filePaths.map((p) => ({ path: p })),
    entryPath,
    scriptsCount,
    packageSource: "zip",
    warnings: [],
    packMode: "full_verbatim",
  }).companionFilesCount;
}

export function formatCompanionFilesPhrase(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

export function formatDocOnlyAnalysisScope(
  completeness: Pick<
    SkillCardV1["completeness"],
    "companionFilesCount" | "companionAnalysisCoverage" | "entryDocName" | "packageSource" | "warnings"
  >,
): string {
  const entryLabel = resolveEntryDocLabel(completeness.entryDocName);
  const companions = completeness.companionFilesCount ?? 0;
  if (companions <= 0) {
    return `${entryLabel} reviewed`;
  }
  const coverage: SkillCardCompanionCoverage =
    completeness.companionAnalysisCoverage ??
    (completeness.packageSource !== "zip" ? "unfetched" : "partial");
  if (coverage === "none") {
    return `${entryLabel} reviewed`;
  }
  if (coverage === "unfetched" || completeness.packageSource !== "zip") {
    return `${entryLabel} only (companions not fetched)`;
  }
  if (coverage === "not_text") {
    return `${entryLabel} reviewed (non-doc assets skipped)`;
  }
  const partialWarning =
    completeness.warnings.includes("oversized_or_unextracted_docs") ||
    completeness.warnings.includes("incomplete_pre_strip_inspection");
  if (partialWarning) {
    return `${entryLabel} + partial docs (oversized/sampled)`;
  }
  if (coverage === "full") {
    return `${entryLabel} + all companion docs reviewed`;
  }
  return `${entryLabel} + text docs reviewed (non-doc or sampled files skipped)`;
}

export function formatUninspectedSecurityReason(
  warnings: readonly string[],
  packageSource?: "zip" | "db_metadata_only",
  entryDocName?: string | null,
  scriptsCount?: number,
  analysisScope?: SkillCardAnalysisScope,
): string {
  const entryLabel = resolveEntryDocLabel(entryDocName);
  const hasScripts = typeof scriptsCount === "number" ? scriptsCount > 0 : analysisScope !== "doc_only";
  if (warnings.includes("incomplete_pre_strip_inspection")) {
    return "archive pre-scan or upstream fetch incomplete — audit before running";
  }
  if (
    warnings.includes("oversized_or_unextracted_docs") &&
    !warnings.includes("oversized_or_unextracted_scripts")
  ) {
    if (packageSource === "db_metadata_only") {
      return hasScripts
        ? "package archive not fetched locally — scripts not AI-reviewed"
        : `companion files not fetched — only ${entryLabel} reviewed`;
    }
    return hasScripts && analysisScope === "static_and_ai"
      ? "oversized companion doc skipped (bundled scripts reviewed)"
      : "oversized companion doc exceeded extraction cap";
  }
  if (packageSource === "db_metadata_only") {
    return hasScripts
      ? "package archive not fetched locally — scripts not AI-reviewed"
      : `companion files not fetched — only ${entryLabel} reviewed`;
  }
  return "bundled scripts exceeded review cap or not AI-reviewed — audit code before running";
}

function formatAssetClassLabel(raw: string): string {
  if (raw === "fund_etf") return "fund/ETF";
  return raw.replace(/_/g, " ");
}

function formatDataSources(card: SkillCardV1, totalOutboundHosts?: number): string | null {
  const providers = card.domain.finance.dataProviders;
  if (providers.length > 0) return providers.join(", ");
  const hosts = card.runtime.outboundHosts;
  if (hosts.length > 0) {
    const totalHosts = Math.max(hosts.length, totalOutboundHosts ?? 0);
    const shown = hosts.slice(0, MAX_MD_OUTBOUND_HOSTS);
    const hidden = totalHosts - shown.length;
    return `Outbound hosts: ${shown.join(", ")}${hidden > 0 ? ` (+${hidden} more)` : ""}`;
  }
  return null;
}

const PLACEHOLDER_LICENSE_VALUES = new Set([
  "noassertion",
  "none",
  "unknown",
  "other",
  "n/a",
  "na",
  "unspecified",
  "null",
]);

export function normalizeLicense(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (PLACEHOLDER_LICENSE_VALUES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function sanitizeInlineMeta(raw: string | null | undefined, maxLen = 80): string | null {
  if (!raw) return null;
  const cleaned = sanitizeCardText(raw, maxLen)
    .replace(/[`|#*_<>[\]()]/g, "")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function renderMiniSkillCardMarkdown(card: SkillCardV1, meta?: MiniSkillCardRenderMeta): string {
  const entryLabel = resolveEntryDocLabel(card.completeness.entryDocName);
  const companionCount = card.completeness.companionFilesCount ?? 0;
  const scriptLabel =
    card.completeness.scriptsCount === 0
      ? companionCount > 0
        ? `${entryLabel} + ${formatCompanionFilesPhrase(companionCount)}`
        : `${entryLabel} only`
      : `${card.completeness.scriptsCount} ${card.completeness.scriptsCount === 1 ? "script" : "scripts"}${companionCount > 0 ? ` + ${formatCompanionFilesPhrase(companionCount)}` : ""}, ${card.completeness.hasManifest ? "with manifest" : "no manifest"}`;
  const assetsFormatted = card.domain.finance.assetClasses.map(formatAssetClassLabel).join(", ") || "general";
  const marketsFormatted = card.domain.finance.markets.join(", ") || "Regional / unspecified";

  const lines: string[] = [
    `# ${card.name} (\`${card.objectId}\`)`,
    "",
  ];
  if (card.purpose.summary) {
    lines.push(`> ${card.purpose.summary}`, "");
  }
  if (card.domain.finance.liveTrading === "live_broker_order") {
    lines.push(
      "> **WARNING — LIVE TRADING CAPABILITY**: This skill documents or executes live brokerage/exchange orders (`live_broker_order`). Verify credentials and safety controls before use.",
      "",
    );
  }

  const dataInputLabel =
    card.purpose.dataInput === "built_in_fetcher" && card.completeness.scriptsCount === 0
      ? card.purpose.executionMode === "api_or_cli_guide"
        ? "live data via external API/CLI"
        : "live data via host tools"
      : DATA_INPUT_LABELS[card.purpose.dataInput];

  const nonNeutralPhilosophies = card.domain.finance.investmentPhilosophy.filter((p) => p !== "Neutral");
  const dataSourcesText = formatDataSources(card, meta?.totalOutboundHosts);
  const dataSourcesLabel =
    card.purpose.dataInput === "none" ? "Snapshot / reference sources (offline)" : "Data sources";
  lines.push(
    "## 1. Capability & Fit",
    `- **Type**: ${MODE_LABELS[card.purpose.executionMode]} · ${dataInputLabel} (${scriptLabel})`,
    `- **Scope**: Market: ${marketsFormatted} - Assets: ${assetsFormatted}`,
    ...(nonNeutralPhilosophies.length > 0
      ? [`- **Investment philosophy**: ${nonNeutralPhilosophies.join(", ")}`]
      : []),
    ...(dataSourcesText ? [`- **${dataSourcesLabel}**: ${dataSourcesText}`] : []),
  );
  if (card.purpose.expectedInput) {
    lines.push(`- **Expected input**: ${card.purpose.expectedInput}`);
  }
  if (card.purpose.expectedOutput) {
    lines.push(`- **Expected output**: ${card.purpose.expectedOutput}`);
  }

  if (card.purpose.capabilities.length > 0) {
    lines.push("- **What it does**:", ...card.purpose.capabilities.map((c) => `  - ${c}`));
  }
  if (card.purpose.limitations.length > 0) {
    lines.push("- **Known limitations**:", ...card.purpose.limitations.map((l) => `  - ${l}`));
  }

  const sideText =
    card.runtime.mutationScope === "unverified" && card.domain.finance.liveTrading === "unverified"
      ? card.completeness.scriptsCount > 0
        ? "Unverified (scripts not fully inspected)"
        : "Unverified (not fully inspected)"
      : `${SIDE_EFFECT_LABELS[card.runtime.mutationScope]} · ${LIVE_TRADING_LABELS[card.domain.finance.liveTrading]}`;
  const secStatus: SkillCardSecurityStatus =
    card.completeness.securityStatus ?? (card.completeness.analysisScope === "static_scripts_only" ? "uninspected" : "clean");
  const implQ = card.completeness.implementationQuality;
  const hasCodeIssue = implQ === "doc_code_mismatch" || implQ === "stub_or_mock";
  const codeIssueLine =
    hasCodeIssue && card.completeness.docCodeDriftNote
      ? `${IMPL_QUALITY_LABELS[implQ]} — ${card.completeness.docCodeDriftNote}`
      : IMPL_QUALITY_LABELS[implQ];
  const uninspectedReason = formatUninspectedSecurityReason(
    card.completeness.warnings,
    card.completeness.packageSource,
    card.completeness.entryDocName,
    card.completeness.scriptsCount,
    card.completeness.analysisScope,
  );
  const caveatList = card.completeness.warnings
    .filter(
      (w) =>
        w !== "source_zip_missing_locally" &&
        w !== "stub_or_mock_script" &&
        w !== "partial_or_hardcoded_script" &&
        w !== "doc_code_mismatch",
    )
    .map((w) => WARNING_LABELS[w] ?? w.replace(/_/g, " "));

  lines.push("", "## 2. Trust & Safety");
  if (secStatus === "suspicious") {
    const secDetail = card.completeness.securityNote
      ? `${SECURITY_STATUS_LABELS.suspicious} — ${card.completeness.securityNote}`
      : `${SECURITY_STATUS_LABELS.suspicious} — security risk signals detected`;
    lines.push(`- **Security**: ${secDetail}`);
    if (hasCodeIssue) {
      lines.push(`- **Code check**: ${codeIssueLine}`);
    }
    if (card.completeness.analysisScope === "static_scripts_only") {
      lines.push(`- **Review**: ${uninspectedReason}`);
    }
  } else if (secStatus === "uninspected" || card.completeness.analysisScope === "static_scripts_only") {
    lines.push(`- **Security & review**: ${SECURITY_STATUS_LABELS.uninspected} — ${uninspectedReason}`);
    if (hasCodeIssue) {
      lines.push(`- **Code check**: ${codeIssueLine}`);
    }
  } else if (card.completeness.analysisScope === "doc_only") {
    const docCoverage = formatDocOnlyAnalysisScope(card.completeness);
    lines.push(`- **Security & review**: ${SECURITY_STATUS_LABELS.clean} · ${docCoverage} (static + AI, not executed)`);
    if (hasCodeIssue) {
      lines.push(`- **Code check**: ${codeIssueLine}`);
    }
  } else if (implQ === "code_implementation") {
    lines.push(
      `- **Security & review**: ${SECURITY_STATUS_LABELS.clean} · ${IMPL_QUALITY_LABELS.code_implementation} · full package (static + AI, not executed)`,
    );
  } else {
    lines.push(`- **Security & review**: ${SECURITY_STATUS_LABELS.clean} · full package (static + AI, not executed)`);
    if (hasCodeIssue) {
      lines.push(`- **Code check**: ${codeIssueLine}`);
    }
  }
  lines.push(`- **Side effects**: ${sideText}`);
  if (caveatList.length > 0) {
    lines.push(`- **Caveats**: ${caveatList.join("; ")}`);
  }

  const totalCreds = Math.max(card.runtime.credentials.length, meta?.totalCredentials ?? 0);
  const hiddenCreds = totalCreds - card.runtime.credentials.length;
  const credLine =
    card.runtime.credentials.length > 0
      ? card.runtime.credentials
          .map((c) => {
            const varPart = c.envVar ? `\`${c.envVar}\`` : c.authMechanism;
            const detail = c.rationale ? `, ${c.rationale}` : "";
            return `${c.provider} (${varPart}, ${c.required ? "required" : "optional"}${detail})`;
          })
          .join("; ") + (hiddenCreds > 0 ? ` (+${hiddenCreds} more)` : "")
      : card.runtime.accessTier === "free"
        ? "None required"
        : "No credential env var named statically - verify provider key/account requirements";

  const pkgs = [...card.runtime.packageDependencies.pip, ...card.runtime.packageDependencies.npm];
  const engineStr = card.runtime.scriptRuntimes.join(", ") || "none";
  const shownPkgs = pkgs.slice(0, MAX_MD_PACKAGE_DEPS);
  const hiddenPkgs = pkgs.length - shownPkgs.length;
  const pkgStr =
    shownPkgs.length > 0 ? shownPkgs.join(", ") + (hiddenPkgs > 0 ? ` (+${hiddenPkgs} more)` : "") : "none";
  const extParts: string[] = [];
  if (card.runtime.externalDependencies.mcps.length > 0) {
    extParts.push(`MCP: ${card.runtime.externalDependencies.mcps.join(", ")}`);
  }
  if (card.runtime.externalDependencies.skills.length > 0) {
    extParts.push(`Skills: ${card.runtime.externalDependencies.skills.join(", ")}`);
  }
  if (card.runtime.externalDependencies.cliTools.length > 0) {
    extParts.push(`CLI: ${card.runtime.externalDependencies.cliTools.join(", ")}`);
  }

  lines.push(
    "",
    "## 3. Requirements & Credentials",
    `- **External API access**: ${ACCESS_TIER_LABELS[card.runtime.accessTier]}`,
    `- **Credentials**: ${credLine}`,
  );
  const userConfigEnvVars = filterUserFacingConfigEnvVars(card.runtime.configEnvVars);
  if (userConfigEnvVars.length > 0) {
    const hiddenCfg = Math.max(0, (meta?.totalConfigEnvVars ?? 0) - userConfigEnvVars.length);
    lines.push(
      `- **Configuration**: ${userConfigEnvVars.map((v) => `\`${v}\``).join(", ")}${hiddenCfg > 0 ? ` (+${hiddenCfg} more)` : ""} (non-secret runtime/identity env)`,
    );
  }
  if (extParts.length > 0) {
    lines.push(`- **External dependencies**: ${extParts.join("; ")}`);
  }
  if (card.completeness.scriptsCount > 0 || card.runtime.scriptRuntimes.length > 0 || pkgs.length > 0) {
    lines.push(`- **Script runtimes**: ${engineStr}; package dependencies: ${pkgStr}`);
  }
  if (card.runtime.packageDependencies.systemRequirements.length > 0) {
    lines.push(`- **System requirements (non-pip)**: ${card.runtime.packageDependencies.systemRequirements.join("; ")}`);
  }

  lines.push("", "## 4. Install & Source");
  if (card.install.methods.length > 0) {
    for (const m of card.install.methods.slice(0, 3)) {
      const tags: string[] = [];
      if (m.publisher) tags.push(`by ${m.publisher}`);
      if (m.source === "github") {
        tags.push(m.pinned ? "pinned commit" : "branch ref");
      }
      if (!m.matchesPrimaryVersion) {
        tags.push("differs from indexed version");
      }
      const tagStr = tags.length > 0 ? ` (${tags.join(", ")})` : "";
      if (m.command) {
        lines.push(`- **${m.source}**${tagStr}: \`${m.command}\``);
        if (m.sourceUrl && !m.command.includes(m.sourceUrl)) {
          lines.push(`  - Source: ${m.sourceUrl}`);
        }
      } else if (m.sourceUrl) {
        lines.push(`- **${m.source}**${tagStr}: ${m.sourceUrl}`);
      }
      if (m.cliBootstrap) {
        lines.push(`  - Prerequisite: ${m.cliBootstrap}`);
      }
    }
  } else {
    lines.push("- **Install**: No active upstream source available");
  }
  if (card.install.quickStartHints.length > 0) {
    lines.push("- **Quick start**:", ...card.install.quickStartHints.map((h) => `  - \`${h}\``));
  }

  const infoParts: string[] = [];
  const safeVersion = sanitizeInlineMeta(meta?.versionLabel, 40);
  const safeLicense = sanitizeInlineMeta(normalizeLicense(meta?.license), 40);
  const safeAuthor = sanitizeInlineMeta(meta?.author, 80);
  if (safeVersion) infoParts.push(`version ${safeVersion}`);
  if (safeLicense) infoParts.push(`license ${safeLicense}`);
  if (safeAuthor) infoParts.push(`author ${safeAuthor}`);
  if ((meta?.downloads ?? 0) > 0) infoParts.push(`${meta?.downloads} downloads`);
  if ((meta?.stars ?? 0) > 0) infoParts.push(`${meta?.stars} stars`);
  const idxDate = card.indexedAt.slice(0, 10);
  const upDate = card.upstreamUpdatedAt ? card.upstreamUpdatedAt.slice(0, 10) : null;
  if (upDate) {
    infoParts.push(`upstream updated ${upDate}`);
  } else {
    infoParts.push(`indexed ${idxDate}`);
  }
  if (infoParts.length > 0) {
    lines.push(`- **Source info**: ${infoParts.join("; ")}`);
  }

  return sanitizeUtf16(lines.join("\n"));
}
