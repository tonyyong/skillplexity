import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import {
  dotInt8,
  formatEmbeddingDocument,
  formatEmbeddingQuery,
  quantizeInt8,
  type GeminiV3Client,
} from "./gemini-client.js";
import {
  EMBEDDING_BYTE_LENGTH,
  hasTable,
  normalizeV4Markets,
  parseStringArray,
  parseV4Credentials,
  upsertV4FtsRow,
  V4_MARKETS,
} from "./schema-v4.js";
import { clearSearchWarmupStamp } from "./search-warmup.js";
import {
  filterUserFacingConfigEnvVars,
  hasStaticPaywallGateInText,
  normalizeDataProviders,
} from "./skill-card.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_INTERFACES_CONFIG_PATH = path.join(MODULE_ROOT, "data/corpus/interfaces.jsonl");

export const INTERFACE_KINDS = [
  "rest_api",
  "graphql_api",
  "websocket",
  "bulk_download",
  "web_portal",
  "sdk_wrapper",
  "mcp_server",
  "search_api",
] as const;
export type InterfaceKind = (typeof INTERFACE_KINDS)[number];

export const INTERFACE_OFFICIAL_STATUSES = ["official", "unofficial", "unknown"] as const;
export type InterfaceOfficialStatus = (typeof INTERFACE_OFFICIAL_STATUSES)[number];

export const INTERFACE_SIDE_EFFECT_CLASSES = [
  "read_only_data",
  "order_execution",
  "account_mutation",
] as const;
export type InterfaceSideEffectClass = (typeof INTERFACE_SIDE_EFFECT_CLASSES)[number];

export const INTERFACE_ACCESS_TIERS = ["free", "free_with_key", "freemium", "paid"] as const;
export type InterfaceAccessTier = (typeof INTERFACE_ACCESS_TIERS)[number];

export const INTERFACE_AUTH_TYPES = [
  "none",
  "user_agent_header",
  "api_key",
  "oauth_or_wallet",
  "web_session",
  "points_token",
] as const;
export type InterfaceAuthType = (typeof INTERFACE_AUTH_TYPES)[number];

export const INTERFACE_VERIFICATION_STATUSES = [
  "l3_live_verified",
  "l2_endpoint_reachable",
  "l1_docs_reachable",
  "l0_unreachable",
  "deprecated",
] as const;
export type InterfaceVerificationStatus = (typeof INTERFACE_VERIFICATION_STATUSES)[number];

export const INTERFACE_DATASET_TAGS = [
  "equities_eod",
  "intraday_ohlcv",
  "financial_statements",
  "sec_filings",
  "cn_hk_filings",
  "kr_filings",
  "institutional_13f",
  "congressional_trades",
  "earnings_transcripts",
  "options_derivatives",
  "futures_commodities",
  "energy_commodities",
  "maritime_ais",
  "macro_indicators",
  "fx_rates",
  "fixed_income_bonds",
  "indices_eod",
  "crypto_spot_ohlcv",
  "defi_tvl_yields",
  "token_unlocks_flows",
  "prediction_markets",
  "trading_execution",
  "web_search_news",
] as const;
export type InterfaceDatasetTag = (typeof INTERFACE_DATASET_TAGS)[number];

export const INTERFACE_ASSET_CLASSES = [
  "stock",
  "fund_etf",
  "bond",
  "futures",
  "options",
  "fx",
  "commodity",
  "crypto",
  "index",
  "macro",
  "prediction_market",
] as const;
export type InterfaceAssetClass = (typeof INTERFACE_ASSET_CLASSES)[number];

export const INTERFACE_TIER_RANK: Record<InterfaceAccessTier, number> = {
  free: 0,
  free_with_key: 1,
  freemium: 2,
  paid: 3,
};

const VERIFICATION_RANK: Record<string, number> = {
  l3_live_verified: 4,
  l2_endpoint_reachable: 3,
  l1_docs_reachable: 2,
  l0_unreachable: 1,
  deprecated: 0,
};

const ALLOWED_KINDS_SET = new Set<string>(INTERFACE_KINDS);
const ALLOWED_OFFICIAL_SET = new Set<string>(INTERFACE_OFFICIAL_STATUSES);
const ALLOWED_SIDE_EFFECT_SET = new Set<string>(INTERFACE_SIDE_EFFECT_CLASSES);
const ALLOWED_TIERS_SET = new Set<string>(INTERFACE_ACCESS_TIERS);
const ALLOWED_AUTH_SET = new Set<string>(INTERFACE_AUTH_TYPES);
const ALLOWED_VERIFICATION_SET = new Set<string>(INTERFACE_VERIFICATION_STATUSES);
const ALLOWED_DATASETS_SET = new Set<string>(INTERFACE_DATASET_TAGS);
const ALLOWED_ASSETS_SET = new Set<string>(INTERFACE_ASSET_CLASSES);
const ALLOWED_MARKETS_SET = new Set<string>(V4_MARKETS);

const NOISY_MCP_WORDS = new Set([
  "search",
  "configuring",
  "parallel",
  "wraps",
  "mcp",
  "server",
  "api",
  "data",
  "client",
  "tool",
  "tools",
  "query",
  "run",
  "exec",
  "default",
  "local",
  "remote",
  "test",
  "build",
  "dev",
  "app",
  "main",
  "index",
  "core",
  "sdk",
  "cli",
  "http",
  "rest",
  "ws",
  "web",
  "bot",
  "agent",
  "build-custom-mcp",
  "its",
  "using",
  "checking",
  "verify",
  "native",
  "corrected",
  "real",
  "confirm",
  "clawd",
  "bundled",
  "comprehensive",
]);

const GENERIC_PLACEHOLDER_DOCS_RE =
  /^https?:\/\/(?:www\.)?(?:modelcontextprotocol\.io|github\.com|pypi\.org|npmjs\.com|example\.com)\/?$/i;

export const CANONICAL_INTERFACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DISALLOWED_ID_PATTERN_RE = /^(sdk|mcp):|-v\d+(-api)?$|-api$/;

export function isCanonicalInterfaceId(id: string): boolean {
  return CANONICAL_INTERFACE_ID_RE.test(id) && !DISALLOWED_ID_PATTERN_RE.test(id);
}

export function canonicalizeInterfaceId(raw: string): string {
  let id = (raw || "").trim().toLowerCase();
  id = id.replace(/^(?:sdk|mcp):/i, "");
  id = id.replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  let prev = "";
  while (id !== prev) {
    prev = id;
    id = id.replace(/(?:-v\d+(?:-api)?|-api)$/i, "").replace(/-+$/g, "");
  }
  return id;
}

function isValidHttpDocsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || GENERIC_PLACEHOLDER_DOCS_RE.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return (u.protocol === "https:" || u.protocol === "http:") && Boolean(u.hostname);
  } catch {
    return false;
  }
}

const TRAILING_LABEL_CONNECTORS = new Set([
  "via",
  "from",
  "using",
  "with",
  "for",
  "on",
  "in",
  "by",
  "to",
  "of",
  "and",
  "or",
]);

export function sanitizeUnmatchedInterfaceLabel(raw: string): string {
  const trimmed = raw.trim().slice(0, 180);
  if (!trimmed) return "";
  const withHosts = trimmed.replace(/https?:\/\/[^\s)"']+/gi, (match) => {
    try {
      const u = new URL(match);
      return u.hostname.toLowerCase();
    } catch {
      return "";
    }
  });
  const strippedAssignments = withHosts
    .replace(
      /[A-Za-z0-9_.-]*(?:key|token|secret|pass(?:word|wd)?|auth|bearer|cred|sig(?:nature)?|cookie|session)["']?\s*[:=]\s*["']?[^\s"',;{}[\]()]+["']?/gi,
      " ",
    )
    .replace(/\b(?:sk|pk|rk|ak|ghp|gho|ghu|github_pat|AIza|xox[baprs])[-_A-Za-z0-9]{6,}\b/g, " ")
    .replace(/[?&][^\s)]+/g, " ");

  const safeTokens: string[] = [];
  for (const rawTok of strippedAssignments.split(/\s+/)) {
    if (!rawTok) continue;
    if (/[=:{}"'[\];/\\<>|]/.test(rawTok)) continue;
    const tok = rawTok.replace(/^[^A-Za-z0-9(]+|[^A-Za-z0-9)]+$/g, "");
    if (!tok || tok.length > 48) continue;
    if (/^\([a-z0-9.-]+\.[a-z]{2,}\)$/i.test(tok)) {
      const normHostTok = tok.toLowerCase();
      if (safeTokens.length === 0 || safeTokens[safeTokens.length - 1].toLowerCase() !== normHostTok) {
        safeTokens.push(normHostTok);
      }
      continue;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tok)) continue;
    if (tok.length >= 20 && /[a-z]/.test(tok) && /[A-Z]/.test(tok) && /\d/.test(tok)) continue;
    if (safeTokens.length > 0 && safeTokens[safeTokens.length - 1].toLowerCase() === tok.toLowerCase()) {
      continue;
    }
    safeTokens.push(tok);
    if (safeTokens.length >= 5) break;
  }

  const hostIdx = safeTokens.findIndex((t) => /^\([a-z0-9.-]+\.[a-z]{2,}\)$/i.test(t));
  const head = hostIdx >= 0 ? safeTokens.slice(0, hostIdx) : [...safeTokens];
  const tail = hostIdx >= 0 ? safeTokens.slice(hostIdx) : [];
  while (head.length > 0 && TRAILING_LABEL_CONNECTORS.has(head[head.length - 1].toLowerCase())) {
    head.pop();
  }
  while (tail.length > 0 && TRAILING_LABEL_CONNECTORS.has(tail[tail.length - 1].toLowerCase())) {
    tail.pop();
  }
  const cleaned = [...head, ...tail].join(" ").trim();
  if (cleaned.length < 2) return "";
  return cleaned.slice(0, 64);
}

const RANK_TO_TIER: readonly InterfaceAccessTier[] = ["free", "free_with_key", "freemium", "paid"];

const NON_DATA_SKILL_CRED_RE =
  /^(?:OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_API|GOOGLE_APPLICATION|DEEPSEEK|OPENROUTER|DASHSCOPE|ZHIPU|GLM_|MINIMAX|MOONSHOT|GROQ|MISTRAL|COHERE|SILICONFLOW|TELEGRAM|DISCORD|SLACK|FEISHU|DINGTALK|WECHAT|WECOM|SMTP|EMAIL|MAIL|NOTION|GITHUB|GH_TOKEN|GITLAB|AWS_|GCP_|AZURE_|CRON_|JWT_|INVALID_|UNKNOWN_|RADAR__|POSTGRES|MYSQL|REDIS|MONGO|DB_|DATABASE_|SESSION_SECRET|WEBHOOK|SENTRY|DATADOG|VERCEL|CLOUDFLARE|STRIPE)/;

const INTERFACE_QUERY_SYNONYMS: readonly {
  re: RegExp;
  markets?: readonly string[];
  datasets?: readonly string[];
  freeIntent?: boolean;
}[] = [
  { re: /(?:(?<![a-z])a\u80a1|\ba[\s-]?shares?\b|\u4e2d\u56fd\u80a1\u5e02|\u6caa\u6df1|\bcn_a\b|\b(?:china|chinese)\s+(?:stock|equit|market|financial))/i, markets: ["CN_A"] },
  { re: /(?:\u6e2f\u80a1|\u9999\u6e2f|\bhk\s+(?:stock|equit|market|financial|filing)|\bhkex\b|\bhong\s*kong\b)/i, markets: ["HK"] },
  { re: /(?<![A-Za-z])US(?![A-Za-z])/, markets: ["US"] },
  { re: /(?:\u7f8e\u80a1|\u7f8e\u56fd|(?<![a-z])u\.s\.(?![a-z0-9])|\bunited\s+states\b|(?<!\b(?:give|find|show|tell|help|let|send|get|fetch|bring|ask)\s+)\bus\s+(?:stock|equit|market|compan|financial|filing|earnings|fundamental|ipo|etf|bond|treasur|option|future|macro|dividend|insider|reit)|\bsec(?=\s+(?:filings?|edgar|10-?k|10-?q|8-?k|13f|forms?|xbrl|cik)\b)|(?<!(?<!\d)\d{1,3}[\s-]+)\bsec\b|\bedgar\b|\b13f\b)/i, markets: ["US"] },
  { re: /(?<![\d\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07\u4eca\u6628\u660e\u6bcf\u5f53\u6b21\u8be5\u5404\u5355\u67d0\u9996\u672b\u524d\u540c\u7fcc\u5468\u6708\u5e74\u591a\u8fde\u9694\u5168\u6613\u5e02\u6743\u606f\u7b97\u671f\u51c6\u4f5c\u5047\u544a\u5e03\u6b62\u884c])\u65e5\u80a1|\u65e5\u80a1(?![\u4ef7\u7968\u5e02\u6307\u606f\u6743\u4e1c\u672c\u6c11])|\u65e5\u672c|\bjapan\b|\bnikkei\b|\btdnet\b|\bedinet\b/i, markets: ["JP"] },
  { re: /(?:\u6b27\u80a1|\u6b27\u6d32|\beurope(?:an)?\b|\beurozone\b)/i, markets: ["EU"] },
  { re: /(?:\u82f1\u80a1|\u82f1\u56fd|\buk\s+(?:stock|equit|market|financial|filing)|\blondon\b)/i, markets: ["UK"] },
  { re: /(?:\u52a0\u62ff\u5927|\bcanada\b|\btsx\b)/i, markets: ["CA"] },
  { re: /(?:\u97e9\u56fd|\u5370\u5ea6|\u8d8a\u5357|\u4f0a\u6717|\u5df4\u897f|\u53f0\u6e7e|korea|india|vietnam|brazil|taiwan)/i, markets: ["OTHER"] },
  { re: /(?:\u5168\u7403|global|worldwide)/i, markets: ["GLOBAL"] },
  { re: /(?:\u8d22\u62a5|\u8d22\u52a1\u62a5\u8868|\u5229\u6da6\u8868|\u8d44\u4ea7\u8d1f\u503a|\u73b0\u91d1\u6d41|financial\s*statement|fundamental|balance\s*sheet|income\s*statement)/i, datasets: ["financial_statements"] },
  { re: /(?:\b13f\b|\u673a\u6784\u6301\u4ed3|institutional\s*holding)/i, datasets: ["institutional_13f"] },
  { re: /(?:sec\s*filing|\bedgar\b|10-?k|10-?q|8-?k|\u7f8e\u80a1\u516c\u544a)/i, datasets: ["sec_filings"] },
  { re: /(?:\u516c\u544a|\u5de8\u6f6e|cninfo|\u6e2f\u80a1\u516c\u544a|a\u80a1\u516c\u544a|\bhkex\b)/i, datasets: ["cn_hk_filings"] },
  { re: /(?:\bdart\b|\u97e9\u56fd\u516c\u544a|kr_filings)/i, datasets: ["kr_filings"] },
  { re: /(?:\u884c\u60c5|k\u7ebf|\u65e5\u7ebf|\u80a1\u4ef7|equities|stock\s*price|\bohlcv\b|\beod\b)/i, datasets: ["equities_eod", "intraday_ohlcv"] },
  { re: /(?:\u5206\u949f|\u5b9e\u65f6|\u76d8\u53e3|intraday|\btick\b|realtime|real-time|websocket)/i, datasets: ["intraday_ohlcv"] },
  { re: /(?:\u5b8f\u89c2|\u7ecf\u6d4e|\bgdp\b|\bcpi\b|\u5229\u7387|\u901a\u80c0|\bmacro\b|\bfred\b|central\s*bank)/i, datasets: ["macro_indicators"] },
  { re: /(?:\u671f\u6743|\u884d\u751f\u54c1|option|greeks|\biv\b)/i, datasets: ["options_derivatives"] },
  { re: /(?:\u671f\u8d27|\u5927\u5b97\u5546\u54c1|futures|commodit)/i, datasets: ["futures_commodities"] },
  { re: /(?:\u80fd\u6e90|\u539f\u6cb9|\u7535\u529b|energy|\boil\b|\bgas\b|\beia\b)/i, datasets: ["energy_commodities"] },
  { re: /(?:\u822a\u8fd0|\u8239\u8236|\u6d77\u8fd0|\bais\b|maritime|shipping|vessel)/i, datasets: ["maritime_ais"] },
  { re: /(?:\u503a\u5238|\u56fd\u503a|\u53ef\u8f6c\u503a|\bbond\b|\byield\b|fixed\s*income)/i, datasets: ["fixed_income_bonds"] },
  { re: /(?:\u6c47\u7387|\u5916\u6c47|\bfx\b|forex|currency|exchange\s*rate)/i, datasets: ["fx_rates"] },
  { re: /(?:\u94fe\u4e0a|\btvl\b|\bdefi\b|\byield\b|\u8d28\u62bc|\u6d41\u52a8\u6027)/i, datasets: ["defi_tvl_yields"] },
  { re: /(?:\u52a0\u5bc6|\u6570\u5b57\u8d27\u5e01|\u6bd4\u7279\u5e01|\bbtc\b|\beth\b|solana|crypto|token)/i, datasets: ["crypto_spot_ohlcv"] },
  { re: /(?:\u9884\u6d4b\u5e02\u573a|polymarket|kalshi|prediction\s*market)/i, datasets: ["prediction_markets"] },
  { re: /(?:\u4e1a\u7ee9\u4f1a|\u7535\u8bdd\u4f1a|transcript|earnings\s*call)/i, datasets: ["earnings_transcripts"] },
  { re: /(?:\u8bae\u5458\u4ea4\u6613|\u56fd\u4f1a|congress)/i, datasets: ["congressional_trades"] },
  { re: /(?:\u4e0b\u5355|\u4ea4\u6613\u6267\u884c|\u5b9e\u76d8|swap|order\s*execution|broker|trading)/i, datasets: ["trading_execution"] },
  { re: /(?:\u65b0\u95fb|\u8206\u60c5|\u641c\u7d22|news|search|sentiment)/i, datasets: ["web_search_news"] },
  { re: /(?:\u514d\s*key|\u65e0\u9700\s*key|\u4e0d\u8981\s*key|\u514d\u8d39|no\s*(?:api\s*)?key|keyless|\bfree\b)/i, freeIntent: true },
];

export const EXCLUDED_ROOT_DOMAINS = new Set([
  "github.com",
  "githubusercontent.com",
  "pypi.org",
  "pythonhosted.org",
  "npmjs.org",
  "npmjs.com",
  "jsdelivr.net",
  "unpkg.com",
  "cdnjs.cloudflare.com",
  "cloudflare.com",
  "localhost",
  "example.com",
  "w3.org",
  "schema.org",
  "ietf.org",
  "mozilla.org",
  "clawhub.ai",
  "skillplexity.com",
  "skills.sh",
  "agentskills.io",
  "skillhub.cn",
  "python.org",
  "nodejs.org",
  "medium.com",
  "x.com",
  "twitter.com",
  "youtube.com",
  "youtu.be",
  "wikipedia.org",
  "google.com",
  "googleapis.com",
  "duckduckgo.com",
  "bing.com",
  "baidu.com",
  "reddit.com",
  "telegram.org",
  "discord.com",
  "slack.com",
  "notion.so",
  "notion.com",
  "yuque.com",
  "feishu.cn",
  "dingtalk.com",
  "openai.com",
  "anthropic.com",
  "openrouter.ai",
  "deepseek.com",
  "moonshot.cn",
  "bigmodel.cn",
  "zhipuai.cn",
  "siliconflow.cn",
  "siliconflow.com",
  "volces.com",
  "baichuan-ai.com",
  "stepfun.com",
  "aliyuncs.com",
  "groq.com",
  "together.ai",
  "mistral.ai",
  "cohere.com",
  "huggingface.co",
  "dify.ai",
  "fastgpt.cn",
  "qcloud.com",
  "amazonaws.com",
  "cloudfront.net",
  "microsoft.com",
  "apple.com",
  "linkedin.com",
  "facebook.com",
  "instagram.com",
  "substack.com",
  "zhihu.com",
  "qq.com",
  "weixin.qq.com",
  "tcloudbase.com",
  "bilibili.com",
  "alipay.com",
  "alipaydev.com",
  "skillpay.me",
  "aliyun.com",
  "coze.site",
  "astral.sh",
  "gitee.com",
  "arxiv.org",
  "workbuddy.host",
  "wallstreetcn.com",
  "awtmt.com",
]);

const EXPLICIT_ALLOW_HOSTS = new Set(["gu.qq.com", "api-one-wscn.awtmt.com"]);

const NON_DATA_ONLY_ENV_VARS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "DEEPSEEK_API_KEY",
  "DASHSCOPE_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPU_API_KEY",
  "OPENROUTER_API_KEY",
  "COHERE_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "TOGETHER_API_KEY",
  "HF_TOKEN",
  "HUGGINGFACE_TOKEN",
  "MCP_HOST",
  "MCP_PORT",
  "MCP_URL",
  "MCP_BEARER_TOKEN",
  "MCP_TRANSPORT",
  "BASE_URL",
  "API_URL",
  "API_BASE_URL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "NODE_ENV",
  "AGENT_ENV",
  "DEBUG",
  "PORT",
  "HOST",
  "LOG_LEVEL",
]);

const AMBIGUOUS_GENERIC_ENV_VARS = new Set([
  "API_KEY",
  "X_API_KEY",
  "API_SECRET",
  "SECRET_KEY",
  "ACCESS_TOKEN",
  "AUTH_TOKEN",
  "BEARER_TOKEN",
]);

const NON_DATA_OR_AMBIGUOUS_ENV_VARS = new Set([
  ...NON_DATA_ONLY_ENV_VARS,
  ...AMBIGUOUS_GENERIC_ENV_VARS,
]);

const NON_SPECIFIC_LINK_PACKAGES = new Set([
  "requests",
  "httpx",
  "aiohttp",
  "urllib3",
  "beautifulsoup4",
  "bs4",
  "lxml",
  "curl-cffi",
  "playwright",
  "selenium",
  "websockets",
  "websocket-client",
  "axios",
  "node-fetch",
  "undici",
  "got",
  "ky",
  "superagent",
  "cheerio",
  "ws",
  "pandas",
  "numpy",
  "scipy",
  "matplotlib",
  "seaborn",
  "plotly",
  "pillow",
  "openpyxl",
  "pyarrow",
  "pydantic",
  "python-dotenv",
  "dotenv",
  "pyyaml",
  "yaml",
  "toml",
  "click",
  "typer",
  "rich",
  "tqdm",
  "fastapi",
  "flask",
  "uvicorn",
  "starlette",
  "django",
  "sqlalchemy",
  "redis",
  "psycopg2",
  "psycopg2-binary",
  "pymongo",
  "zod",
  "typescript",
  "tsx",
  "express",
  "hono",
  "fastify",
  "next",
  "react",
  "vue",
  "lodash",
  "dayjs",
  "date-fns",
  "moment",
  "chalk",
  "commander",
  "yargs",
  "ora",
  "openai",
  "anthropic",
  "@anthropic-ai/sdk",
  "@google/genai",
  "@google/generative-ai",
  "google-genai",
  "langchain",
  "langchain-core",
  "langgraph",
  "llama-index",
  "@modelcontextprotocol/sdk",
  "mcp",
  "fastmcp",
  "ai",
  "@ai-sdk/mcp",
  "@ai-sdk/openai",
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
]);

const NON_SPECIFIC_LINK_MCPS = new Set([
  "mcp",
  "mcp-server",
  "server",
  "api",
  "client",
  "tools",
  "default",
  "finance",
  "data",
  "search",
  "web",
  "fetch",
  "http",
  "browser",
  "filesystem",
  "git",
  "github",
  "memory",
  "postgres",
  "sqlite",
]);

function isSpecificLinkPackage(raw: string): boolean {
  const pl = raw.trim().toLowerCase();
  if (pl.length < 2) return false;
  return !NON_SPECIFIC_LINK_PACKAGES.has(pl) && !NON_SPECIFIC_LINK_PACKAGES.has(pl.replace(/_/g, "-"));
}

function isSpecificLinkMcp(raw: string): boolean {
  const ml = raw.trim().toLowerCase();
  return ml.length >= 3 && !NON_SPECIFIC_LINK_MCPS.has(ml);
}

function toCleanStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export interface InterfaceApiVersion {
  version: string;
  status: "current" | "deprecated";
  path_prefix: string;
}

export interface InterfacePackageNames {
  pip: string[];
  npm: string[];
}

export interface InterfaceScope {
  markets: string[];
  asset_classes: string[];
}

export interface InterfaceCatalogEntry {
  interface_id: string;
  name: string;
  provider: string;
  aliases: string[];
  kind: InterfaceKind;
  official_status: InterfaceOfficialStatus;
  side_effect_class: InterfaceSideEffectClass;
  access_tier: InterfaceAccessTier;
  auth_type: InterfaceAuthType;
  purpose: string;
  datasets_by_tier: Record<string, string[]>;
  scope: InterfaceScope;
  base_hosts: string[];
  env_var_patterns: string[];
  package_names: InterfacePackageNames;
  mcp_names: string[];
  api_versions: InterfaceApiVersion[];
  wraps_interface_ids: string[];
  free_tier_limits: string;
  docs_url: string;
  discovered_from: string;
  verification_status: InterfaceVerificationStatus;
  last_verified_at?: string;
}

export interface InterfaceCatalogConfigFile {
  version: number;
  generated_at: string;
  interfaces: InterfaceCatalogEntry[];
}

export interface InterfaceDbRow {
  interface_id: string;
  name: string;
  provider: string;
  aliases: string;
  kind: string;
  official_status: string;
  side_effect_class: string;
  access_tier: string;
  auth_type: string;
  purpose: string;
  datasets_by_tier: string;
  scope: string;
  base_hosts: string;
  env_var_patterns: string;
  package_names: string;
  mcp_names: string;
  api_versions: string;
  wraps_interface_ids: string;
  free_tier_limits: string;
  docs_url: string;
  discovered_from: string;
  linked_skill_count: number;
  verification_status: string;
  last_verified_at: string;
  embedding?: Uint8Array | null;
  embedding_hash?: string | null;
}

export interface InterfaceTopSkill {
  objectId: string;
  name: string;
  accessTier: string;
  requirement?: string;
}

export interface InterfaceMcpItem {
  interfaceId: string;
  name: string;
  provider?: string;
  kind: string;
  accessTier: string;
  authType: string;
  officialStatus?: string;
  sideEffectClass?: string;
  verificationStatus: string;
  purpose: string;
  markets: string[];
  datasetsByTier: Record<string, string[]>;
  freeTierLimits?: string;
  docsUrl: string;
  baseHosts?: string[];
  envVars?: string[];
  packages?: { pip?: string[]; npm?: string[] };
  linkedSkillCount: number;
  topSkills?: { objectId: string; name: string; requirement: string }[];
}

export interface LinkedInterfaceSummary {
  interfaceId: string;
  name: string;
  kind: string;
  accessTier: string;
  authType: string;
  verificationStatus: string;
  sideEffectClass: string;
  docsUrl: string;
  requirement: "required" | "optional";
  observedVersion: string | null;
}

export interface RecalledInterfaceCandidate {
  interfaceId: string;
  name: string;
  accessTier: InterfaceAccessTier;
  sideEffectClass: InterfaceSideEffectClass;
  matchedBy: string[];
}

export interface InterfaceCandidateIndex {
  byId: Map<string, InterfaceCatalogEntry>;
  hostToId: Map<string, string>;
  rootToIds: Map<string, string[]>;
  envToId: Map<string, string>;
  pipToId: Map<string, string>;
  npmToId: Map<string, string>;
  mcpToId: Map<string, string>;
  aliasToId: Map<string, string>;
}

export interface SkillCredentialLike {
  provider: string;
  envVar: string | null;
  authMechanism: "env_var" | "file_or_cookie" | "oauth_or_cli";
  accessTier: InterfaceAccessTier;
  required: boolean;
  rationale: string;
  evidenceSource?: string;
}

export interface InterfaceDependencyRollupInput {
  executionMode: string;
  dataInput: string;
  accessTier: InterfaceAccessTier;
  markets: readonly string[];
  liveTrading: string;
  dataProviders: readonly string[];
  credentials: readonly SkillCredentialLike[];
  warnings: readonly string[];
  hasSkillPaywallGate?: boolean;
  links: readonly {
    interfaceId: string;
    requirement: "required" | "optional";
    observedVersion: string | null;
  }[];
  catalogById: ReadonlyMap<string, InterfaceCatalogEntry>;
}

export interface InterfaceDependencyRollupOutput {
  accessTier: InterfaceAccessTier;
  markets: string[];
  liveTrading: string;
  dataProviders: string[];
  credentials: SkillCredentialLike[];
  warnings: string[];
  liveTradingConflict: boolean;
  marketConflict: boolean;
}

export interface InterfaceSummaryItem {
  interfaceId: string;
  name: string;
  provider: string;
  aliases: string[];
  kind: string;
  officialStatus: string;
  sideEffectClass: string;
  accessTier: string;
  authType: string;
  purpose: string;
  datasetsByTier: Record<string, string[]>;
  markets: string[];
  assetClasses: string[];
  freeTierLimits: string;
  apiVersions: { version: string; status: string; pathPrefix: string }[];
  linkedSkillCount: number;
  verificationStatus: string;
  lastVerifiedAt: string;
  docsUrl: string;
  topSkills: InterfaceTopSkill[];
}

export interface InterfaceDetailResult extends InterfaceSummaryItem {
  baseHosts: string[];
  envVarPatterns: string[];
  packageNames: InterfacePackageNames;
  mcpNames: string[];
  wrapsInterfaceIds: string[];
  discoveredFrom: string;
  wrappers: { interfaceId: string; name: string; kind: string; accessTier: string; linkedSkillCount: number }[];
  wrappedUpstreams: { interfaceId: string; name: string; kind: string; accessTier: string }[];
  linkedSkills: {
    total: number;
    page: number;
    limit: number;
    hasMore: boolean;
    items: {
      objectId: string;
      versionId: string;
      name: string;
      summary: string;
      accessTier: string;
      requirement: string;
      observedVersion: string | null;
    }[];
  };
}

export interface SearchInterfacesParams {
  query?: string;
  accessTier?: string;
  authType?: string;
  market?: string;
  dataset?: string;
  kind?: string;
  verificationStatus?: string;
  page?: number;
  limit?: number;
}

export interface SearchInterfacesResult {
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
  facets: {
    accessTier: Record<string, number>;
    kind: Record<string, number>;
    market: Record<string, number>;
    verificationStatus: Record<string, number>;
  };
  searchEngine?: "hybrid" | "lexical";
  results: InterfaceSummaryItem[];
}

export interface SkillLinkSignals {
  outboundHosts: readonly string[];
  configEnvVars: readonly string[];
  credentialEnvVars: readonly string[];
  pipPackages: readonly string[];
  npmPackages: readonly string[];
  mcpNames: readonly string[];
  skillMd?: string;
}

export interface UnmatchedInterfaceSignalsSummary {
  totalUnmatchedHostMentions: number;
  unmatchedHostsTop: { domain: string; count: number }[];
  totalUnmatchedMcpMentions: number;
  unmatchedMcpsTop: { mcp: string; count: number }[];
}

export interface InterfaceAuditCheck {
  id: string;
  severity: "error" | "warn";
  count: number;
  samples: Record<string, unknown>[];
}

export function getRootDomain(host: string): string {
  const h = (host || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (!h || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  const parts = h.split(".");
  if (parts.length <= 2) return h;
  const sld = parts.slice(-2).join(".");
  const multiTlds = new Set([
    "com.cn",
    "co.uk",
    "co.jp",
    "co.kr",
    "com.hk",
    "gov.cn",
    "org.cn",
    "net.cn",
    "com.au",
    "co.in",
    "or.kr",
    "go.kr",
    "ac.uk",
    "com.tw",
    "gov.uk",
  ]);
  if (multiTlds.has(sld) && parts.length >= 3) return parts.slice(-3).join(".");
  return sld;
}

function parseJsonObject<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

let cachedCatalogConfig: {
  key: string;
  config: InterfaceCatalogConfigFile;
  normalized: InterfaceCatalogEntry[];
  index: InterfaceCandidateIndex;
} | null = null;

export function loadInterfacesCatalogConfig(
  configPath = DEFAULT_INTERFACES_CONFIG_PATH,
): InterfaceCatalogConfigFile {
  const resolved = path.resolve(configPath);
  const stat = fs.statSync(resolved);
  const key = `${resolved}:${stat.mtimeMs}:${stat.size}`;
  if (cachedCatalogConfig && cachedCatalogConfig.key === key) {
    return cachedCatalogConfig.config;
  }
  const raw = fs.readFileSync(resolved, "utf8").trim();
  let cfg: InterfaceCatalogConfigFile;
  if (resolved.toLowerCase().endsWith(".jsonl") || (!raw.startsWith("{") && !raw.startsWith("["))) {
    const entries: InterfaceCatalogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      entries.push(JSON.parse(trimmed) as InterfaceCatalogEntry);
    }
    cfg = { version: 1, generated_at: new Date(stat.mtimeMs).toISOString(), interfaces: entries };
  } else {
    const parsed = JSON.parse(raw) as Partial<InterfaceCatalogConfigFile> | InterfaceCatalogEntry[] | null;
    if (Array.isArray(parsed)) {
      cfg = { version: 1, generated_at: new Date(stat.mtimeMs).toISOString(), interfaces: parsed };
    } else if (parsed && Array.isArray(parsed.interfaces)) {
      cfg = {
        version: typeof parsed.version === "number" ? parsed.version : 1,
        generated_at: parsed.generated_at ?? new Date(stat.mtimeMs).toISOString(),
        interfaces: parsed.interfaces,
      };
    } else {
      throw new Error(`Invalid interfaces catalog config at ${configPath}`);
    }
  }
  const normalized = cfg.interfaces.map(normalizeInterfaceCatalogEntry);
  const index = buildInterfaceCandidateIndex(normalized);
  cachedCatalogConfig = { key, config: cfg, normalized, index };
  return cfg;
}

export function loadCachedInterfacesBundle(configPath = DEFAULT_INTERFACES_CONFIG_PATH): {
  stamp: string;
  config: InterfaceCatalogConfigFile;
  normalized: InterfaceCatalogEntry[];
  index: InterfaceCandidateIndex;
} {
  loadInterfacesCatalogConfig(configPath);
  const b = cachedCatalogConfig;
  if (!b) throw new Error(`Failed to load interfaces catalog at ${configPath}`);
  const stat = fs.statSync(path.resolve(configPath));
  return {
    stamp: `v1:${Math.trunc(stat.mtimeMs)}:${stat.size}:${b.normalized.length}`,
    config: b.config,
    normalized: b.normalized,
    index: b.index,
  };
}

export function recomputeLinkedSkillCounts(db: DatabaseSync): void {
  if (!hasTable(db, "interfaces") || !hasTable(db, "object_version_interfaces")) return;
  db.exec(`
    UPDATE interfaces
    SET linked_skill_count = (
      SELECT count(*)
      FROM object_version_interfaces l
      JOIN objects o ON o.primary_version_id = l.version_id
      JOIN object_versions v ON v.version_id = l.version_id
      WHERE l.interface_id = interfaces.interface_id
        AND COALESCE(v.security_status, 'clean') != 'suspicious'
        AND COALESCE(v.implementation_quality, 'no_code') != 'stub_or_mock'
    )
  `);
}

export function normalizeInterfaceCatalogEntry(raw: InterfaceCatalogEntry): InterfaceCatalogEntry {
  const kind: InterfaceKind = ALLOWED_KINDS_SET.has(raw.kind) ? raw.kind : "rest_api";
  const officialStatus: InterfaceOfficialStatus = ALLOWED_OFFICIAL_SET.has(raw.official_status)
    ? raw.official_status
    : "unknown";
  const sideEffectClass: InterfaceSideEffectClass = ALLOWED_SIDE_EFFECT_SET.has(raw.side_effect_class)
    ? raw.side_effect_class
    : "read_only_data";
  let accessTier: InterfaceAccessTier = ALLOWED_TIERS_SET.has(raw.access_tier)
    ? raw.access_tier
    : "free_with_key";
  let authType: InterfaceAuthType = ALLOWED_AUTH_SET.has(raw.auth_type) ? raw.auth_type : "api_key";

  if (accessTier === "free" && authType !== "none" && authType !== "user_agent_header") {
    accessTier = "free_with_key";
  }
  if (accessTier !== "free" && (authType === "none" || authType === "user_agent_header")) {
    authType = "api_key";
  }

  let verificationStatus: InterfaceVerificationStatus = ALLOWED_VERIFICATION_SET.has(raw.verification_status)
    ? raw.verification_status
    : "l1_docs_reachable";
  if (accessTier !== "free" && verificationStatus === "l3_live_verified") {
    verificationStatus = "l2_endpoint_reachable";
  }

  const rawMarkets = normalizeV4Markets(raw.scope.markets);
  const markets = rawMarkets.length > 0 ? rawMarkets : ["OTHER"];
  const assetClasses = [...new Set(raw.scope.asset_classes.filter((a) => ALLOWED_ASSETS_SET.has(a)))];

  const cleanTagList = (arr: unknown): string[] =>
    [...new Set((Array.isArray(arr) ? arr : []).filter((t): t is string => typeof t === "string" && ALLOWED_DATASETS_SET.has(t)))];
  let dtFree = cleanTagList(raw.datasets_by_tier.free);
  let dtKey = cleanTagList(raw.datasets_by_tier.free_with_key);
  let dtPaid = cleanTagList(raw.datasets_by_tier.paid);
  if (accessTier === "paid") {
    dtPaid = [...new Set([...dtPaid, ...dtFree, ...dtKey])];
    dtFree = [];
    dtKey = [];
  } else if (accessTier === "free") {
    dtFree = [...new Set([...dtFree, ...dtKey, ...dtPaid])];
    dtKey = [];
    dtPaid = [];
  } else if (accessTier === "free_with_key") {
    if (dtKey.length === 0 && dtFree.length === 0 && dtPaid.length > 0) {
      dtKey = [...dtPaid];
    }
    dtPaid = [];
  }
  const datasetsByTier: Record<string, string[]> = {};
  if (dtFree.length > 0) datasetsByTier.free = dtFree;
  if (dtKey.length > 0) datasetsByTier.free_with_key = dtKey;
  if (dtPaid.length > 0) datasetsByTier.paid = dtPaid;

  const cleanAscii = (val: string): string =>
    (val || "")
      .replace(/[^\x20-\x7E]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const mcpNames = [
    ...new Set(
      raw.mcp_names
        .map((m) => (m || "").trim())
        .filter((m) => m.length > 2 && !NOISY_MCP_WORDS.has(m.toLowerCase())),
    ),
  ];

  return {
    ...raw,
    interface_id: (raw.interface_id || "").trim().toLowerCase(),
    name: cleanAscii(raw.name),
    provider: cleanAscii(raw.provider),
    aliases: [...new Set(raw.aliases.map((a) => (a || "").trim()).filter(Boolean))],
    kind,
    official_status: officialStatus,
    side_effect_class: sideEffectClass,
    access_tier: accessTier,
    auth_type: authType,
    purpose: cleanAscii(raw.purpose),
    datasets_by_tier: datasetsByTier,
    scope: { markets, asset_classes: assetClasses },
    base_hosts: [
      ...new Set(
        raw.base_hosts
          .map((h) => (h || "").trim().toLowerCase())
          .filter((h) => Boolean(h) && (EXPLICIT_ALLOW_HOSTS.has(h) || !EXCLUDED_ROOT_DOMAINS.has(getRootDomain(h)))),
      ),
    ],
    env_var_patterns: [...new Set(raw.env_var_patterns.map((e) => (e || "").trim()).filter(Boolean))],
    package_names: {
      pip: [...new Set(raw.package_names.pip.map((p) => (p || "").trim()).filter(Boolean))],
      npm: [...new Set(raw.package_names.npm.map((p) => (p || "").trim()).filter(Boolean))],
    },
    mcp_names: mcpNames,
    api_versions: Array.isArray(raw.api_versions) ? raw.api_versions : [],
    wraps_interface_ids: [...new Set(raw.wraps_interface_ids.map((w) => (w || "").trim()).filter(Boolean))],
    free_tier_limits: cleanAscii(raw.free_tier_limits),
    docs_url: (raw.docs_url || "").trim(),
    discovered_from: (raw.discovered_from || "catalog").trim(),
    verification_status: verificationStatus,
  };
}

export function syncInterfacesCatalogToDb(
  db: DatabaseSync,
  entries: readonly InterfaceCatalogEntry[],
  opts: { generatedAt?: string; pruneRemoved?: boolean } = {},
): { upserted: number; removed: number } {
  if (!hasTable(db, "interfaces")) {
    throw new Error("interfaces table does not exist; call initV4Schema first");
  }
  const cols = new Set(
    (db.prepare("PRAGMA table_info(interfaces)").all() as { name: string }[]).map((c) => c.name),
  );
  const hasEmbedCols = cols.has("embedding") && cols.has("embedding_hash");
  const ts = opts.generatedAt ?? new Date().toISOString();
  const stmt = hasEmbedCols
    ? db.prepare(`
    INSERT INTO interfaces (
      interface_id, name, provider, aliases, kind, official_status, side_effect_class,
      access_tier, auth_type, purpose, datasets_by_tier, scope, base_hosts,
      env_var_patterns, package_names, mcp_names, api_versions, wraps_interface_ids,
      free_tier_limits, docs_url, discovered_from, linked_skill_count, verification_status, last_verified_at,
      embedding, embedding_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?)
    ON CONFLICT(interface_id) DO UPDATE SET
      name = excluded.name,
      provider = excluded.provider,
      aliases = excluded.aliases,
      kind = excluded.kind,
      official_status = excluded.official_status,
      side_effect_class = excluded.side_effect_class,
      access_tier = excluded.access_tier,
      auth_type = excluded.auth_type,
      purpose = excluded.purpose,
      datasets_by_tier = excluded.datasets_by_tier,
      scope = excluded.scope,
      base_hosts = excluded.base_hosts,
      env_var_patterns = excluded.env_var_patterns,
      package_names = excluded.package_names,
      mcp_names = excluded.mcp_names,
      api_versions = excluded.api_versions,
      wraps_interface_ids = excluded.wraps_interface_ids,
      free_tier_limits = excluded.free_tier_limits,
      docs_url = excluded.docs_url,
      discovered_from = excluded.discovered_from,
      verification_status = excluded.verification_status,
      last_verified_at = excluded.last_verified_at,
      embedding = CASE WHEN interfaces.embedding_hash = excluded.embedding_hash THEN interfaces.embedding ELSE NULL END,
      embedding_hash = CASE WHEN interfaces.embedding_hash = excluded.embedding_hash THEN interfaces.embedding_hash ELSE '' END
  `)
    : db.prepare(`
    INSERT INTO interfaces (
      interface_id, name, provider, aliases, kind, official_status, side_effect_class,
      access_tier, auth_type, purpose, datasets_by_tier, scope, base_hosts,
      env_var_patterns, package_names, mcp_names, api_versions, wraps_interface_ids,
      free_tier_limits, docs_url, discovered_from, linked_skill_count, verification_status, last_verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(interface_id) DO UPDATE SET
      name = excluded.name,
      provider = excluded.provider,
      aliases = excluded.aliases,
      kind = excluded.kind,
      official_status = excluded.official_status,
      side_effect_class = excluded.side_effect_class,
      access_tier = excluded.access_tier,
      auth_type = excluded.auth_type,
      purpose = excluded.purpose,
      datasets_by_tier = excluded.datasets_by_tier,
      scope = excluded.scope,
      base_hosts = excluded.base_hosts,
      env_var_patterns = excluded.env_var_patterns,
      package_names = excluded.package_names,
      mcp_names = excluded.mcp_names,
      api_versions = excluded.api_versions,
      wraps_interface_ids = excluded.wraps_interface_ids,
      free_tier_limits = excluded.free_tier_limits,
      docs_url = excluded.docs_url,
      discovered_from = excluded.discovered_from,
      verification_status = excluded.verification_status,
      last_verified_at = excluded.last_verified_at
  `);

  const normalizedEntries: InterfaceCatalogEntry[] = [];
  const keepIds = new Set<string>();
  for (const rawEntry of entries) {
    const i = normalizeInterfaceCatalogEntry(rawEntry);
    if (!i.interface_id || !CANONICAL_INTERFACE_ID_RE.test(i.interface_id)) {
      throw new Error(`Invalid canonical interface_id in catalog: "${i.interface_id}"`);
    }
    if (keepIds.has(i.interface_id)) {
      throw new Error(`Duplicate canonical interface_id in catalog: "${i.interface_id}"`);
    }
    keepIds.add(i.interface_id);
    normalizedEntries.push(i);
  }

  for (const i of normalizedEntries) {
    const aliasesJson = JSON.stringify(i.aliases);
    const dtJson = JSON.stringify(i.datasets_by_tier);
    const scopeJson = JSON.stringify(i.scope);
    const hostsJson = JSON.stringify(i.base_hosts);
    const envJson = JSON.stringify(i.env_var_patterns);
    const pkgJson = JSON.stringify(i.package_names);
    const mcpJson = JSON.stringify(i.mcp_names);
    const verJson = JSON.stringify(i.api_versions);
    const wrapsJson = JSON.stringify(i.wraps_interface_ids);
    const baseArgs = [
      i.interface_id,
      i.name,
      i.provider,
      aliasesJson,
      i.kind,
      i.official_status,
      i.side_effect_class,
      i.access_tier,
      i.auth_type,
      i.purpose,
      dtJson,
      scopeJson,
      hostsJson,
      envJson,
      pkgJson,
      mcpJson,
      verJson,
      wrapsJson,
      i.free_tier_limits,
      i.docs_url,
      i.discovered_from,
      i.verification_status,
      i.last_verified_at ?? ts,
    ];
    if (hasEmbedCols) {
      const nextHash = computeInterfaceEmbeddingHash(
        buildInterfaceEmbeddingDocument({
          interface_id: i.interface_id,
          name: i.name,
          provider: i.provider,
          aliases: aliasesJson,
          kind: i.kind,
          official_status: i.official_status,
          side_effect_class: i.side_effect_class,
          access_tier: i.access_tier,
          auth_type: i.auth_type,
          purpose: i.purpose,
          datasets_by_tier: dtJson,
          scope: scopeJson,
          base_hosts: hostsJson,
          package_names: pkgJson,
          mcp_names: mcpJson,
          free_tier_limits: i.free_tier_limits,
        }),
      );
      stmt.run(...baseArgs, nextHash);
    } else {
      stmt.run(...baseArgs);
    }
  }

  let removed = 0;
  if (opts.pruneRemoved) {
    const existing = (
      db.prepare("SELECT interface_id FROM interfaces").all() as { interface_id: string }[]
    ).map((r) => r.interface_id);
    const delStmt = db.prepare("DELETE FROM interfaces WHERE interface_id = ?");
    for (const id of existing) {
      if (!keepIds.has(id)) {
        delStmt.run(id);
        removed += 1;
      }
    }
  }

  recomputeLinkedSkillCounts(db);
  return { upserted: entries.length, removed };
}

export interface DeterministicLinkIndex {
  byId: Map<string, InterfaceDbRow>;
  hostToId: Map<string, string>;
  envToId: Map<string, string>;
  pipToId: Map<string, string>;
  npmToId: Map<string, string>;
  mcpToId: Map<string, string>;
}

export function buildDeterministicLinkIndex(db: DatabaseSync): DeterministicLinkIndex {
  const rows = hasTable(db, "interfaces")
    ? (db.prepare("SELECT * FROM interfaces").all() as unknown as InterfaceDbRow[])
    : [];
  const byId = new Map<string, InterfaceDbRow>(rows.map((r) => [r.interface_id, r]));
  const hostToId = new Map<string, string>();
  const envToId = new Map<string, string>();
  const pipToId = new Map<string, string>();
  const npmToId = new Map<string, string>();
  const mcpToId = new Map<string, string>();

  for (const r of rows) {
    for (const h of parseStringArray(r.base_hosts)) {
      const hl = h.toLowerCase();
      if (!hostToId.has(hl)) hostToId.set(hl, r.interface_id);
    }
    for (const e of parseStringArray(r.env_var_patterns)) {
      const eu = e.toUpperCase();
      if (!NON_DATA_OR_AMBIGUOUS_ENV_VARS.has(eu) && !envToId.has(eu)) {
        envToId.set(eu, r.interface_id);
      }
    }
    const pkgs = parseJsonObject<InterfacePackageNames>(r.package_names, { pip: [], npm: [] });
    for (const p of toCleanStringArray(pkgs.pip)) {
      if (!isSpecificLinkPackage(p)) continue;
      const pl = p.toLowerCase();
      if (!pipToId.has(pl)) pipToId.set(pl, r.interface_id);
    }
    for (const p of toCleanStringArray(pkgs.npm)) {
      if (!isSpecificLinkPackage(p)) continue;
      const pl = p.toLowerCase();
      if (!npmToId.has(pl)) npmToId.set(pl, r.interface_id);
    }
    for (const m of parseStringArray(r.mcp_names)) {
      if (!isSpecificLinkMcp(m)) continue;
      const ml = m.toLowerCase();
      if (!mcpToId.has(ml)) mcpToId.set(ml, r.interface_id);
    }
  }

  return { byId, hostToId, envToId, pipToId, npmToId, mcpToId };
}

function matchSkillInterfacesDeterministically(
  signals: SkillLinkSignals,
  index: DeterministicLinkIndex,
): { interfaceId: string; requirement: "required" | "optional"; observedVersion: string | null }[] {
  const { byId, hostToId, envToId, pipToId, npmToId, mcpToId } = index;

  const matched = new Map<string, "required" | "optional">();
  const rawHosts = new Set(toCleanStringArray(signals.outboundHosts).map((h) => h.toLowerCase()));
  for (const h of rawHosts) {
    const id = hostToId.get(h);
    if (id) matched.set(id, "required");
  }
  for (const e of [...toCleanStringArray(signals.credentialEnvVars), ...toCleanStringArray(signals.configEnvVars)]) {
    const id = envToId.get(e.toUpperCase());
    if (id) matched.set(id, "required");
  }
  for (const p of toCleanStringArray(signals.pipPackages)) {
    const id = pipToId.get(p.toLowerCase());
    if (id) matched.set(id, "required");
  }
  for (const p of toCleanStringArray(signals.npmPackages)) {
    const id = npmToId.get(p.toLowerCase());
    if (id) matched.set(id, "required");
  }
  for (const m of toCleanStringArray(signals.mcpNames)) {
    const id = mcpToId.get(m.toLowerCase());
    if (id) matched.set(id, "required");
  }

  for (const id of [...matched.keys()]) {
    const iface = byId.get(id);
    if (!iface) continue;
    for (const parentId of parseStringArray(iface.wraps_interface_ids)) {
      if (!matched.has(parentId)) continue;
      const parentIface = byId.get(parentId);
      const parentHosts = parseStringArray(parentIface?.base_hosts);
      const hasDirectParentHost = parentHosts.some((h) => rawHosts.has(h.toLowerCase()));
      if (!hasDirectParentHost) matched.delete(parentId);
    }
  }

  const skillText = signals.skillMd ?? "";
  const resolved: { interfaceId: string; requirement: "required" | "optional"; observedVersion: string | null }[] = [];
  for (const [interfaceId, requirement] of matched.entries()) {
    const iface = byId.get(interfaceId);
    let observedVersion: string | null = null;
    if (iface && skillText) {
      const apiVersions = parseJsonObject<InterfaceApiVersion[]>(iface.api_versions, []);
      const baseHosts = parseStringArray(iface.base_hosts);
      for (const v of apiVersions) {
        if (!v.path_prefix) continue;
        const hit =
          baseHosts.length === 0
            ? skillText.includes(v.path_prefix)
            : baseHosts.some((h) => {
                const escH = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const escP = v.path_prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                return new RegExp(`${escH}[^\\s"')]{0,60}${escP}`, "i").test(skillText);
              });
        if (hit) {
          observedVersion = v.version;
          break;
        }
      }
    }
    resolved.push({ interfaceId, requirement, observedVersion });
  }
  return resolved;
}

export function deterministicLinkSkillInterfaces(
  db: DatabaseSync,
  versionId: string,
  signals: SkillLinkSignals,
  preloadedIndex?: DeterministicLinkIndex,
): { interfaceId: string; requirement: "required" | "optional"; observedVersion: string | null }[] {
  if (!hasTable(db, "interfaces") || !hasTable(db, "object_version_interfaces")) return [];
  const index = preloadedIndex ?? buildDeterministicLinkIndex(db);
  const resolved = matchSkillInterfacesDeterministically(signals, index);

  db.prepare("DELETE FROM object_version_interfaces WHERE version_id = ?").run(versionId);
  const ins = db.prepare(
    "INSERT OR IGNORE INTO object_version_interfaces (version_id, interface_id, requirement, observed_version) VALUES (?, ?, ?, ?)",
  );
  for (const item of resolved) {
    ins.run(versionId, item.interfaceId, item.requirement, item.observedVersion);
  }
  return resolved;
}

export function linkNewInterfacesAcrossCorpus(
  db: DatabaseSync,
  interfaceIds: readonly string[],
  opts: { skipRollup?: boolean } = {},
): {
  linkedVersions: number;
  linksInserted: number;
  mutatedVersions: number;
  rollup: ReturnType<typeof recomputeSkillDependenciesInDb>;
} {
  const emptyRollup: ReturnType<typeof recomputeSkillDependenciesInDb> = {
    processedVersions: 0,
    tierUpdated: 0,
    providersUpdated: 0,
    marketsUpdated: 0,
    credentialsUpdated: 0,
    liveTradingUpdated: 0,
    warningsUpdated: 0,
    liveTradingConflicts: 0,
    marketConflicts: 0,
    mutatedVersionIds: [],
  };
  if (
    interfaceIds.length === 0 ||
    !hasTable(db, "interfaces") ||
    !hasTable(db, "object_version_interfaces") ||
    !hasTable(db, "object_versions")
  ) {
    return { linkedVersions: 0, linksInserted: 0, mutatedVersions: 0, rollup: emptyRollup };
  }

  const fullIndex = buildDeterministicLinkIndex(db);
  const targetIds = new Set(interfaceIds.map((id) => id.trim()).filter((id) => fullIndex.byId.has(id)));
  if (targetIds.size === 0) {
    return { linkedVersions: 0, linksInserted: 0, mutatedVersions: 0, rollup: emptyRollup };
  }

  const targetHosts = new Set<string>();
  const targetEnvs = new Set<string>();
  const targetPips = new Set<string>();
  const targetNpms = new Set<string>();
  const targetMcps = new Set<string>();
  for (const id of targetIds) {
    const row = fullIndex.byId.get(id);
    if (!row) continue;
    for (const h of parseStringArray(row.base_hosts)) targetHosts.add(h.toLowerCase());
    for (const e of parseStringArray(row.env_var_patterns)) {
      const eu = e.toUpperCase();
      if (!NON_DATA_OR_AMBIGUOUS_ENV_VARS.has(eu)) targetEnvs.add(eu);
    }
    const pkgs = parseJsonObject<InterfacePackageNames>(row.package_names, { pip: [], npm: [] });
    for (const p of toCleanStringArray(pkgs.pip)) {
      if (isSpecificLinkPackage(p)) targetPips.add(p.toLowerCase());
    }
    for (const p of toCleanStringArray(pkgs.npm)) {
      if (isSpecificLinkPackage(p)) targetNpms.add(p.toLowerCase());
    }
    for (const m of parseStringArray(row.mcp_names)) {
      if (isSpecificLinkMcp(m)) targetMcps.add(m.toLowerCase());
    }
  }

  if (
    targetHosts.size === 0 &&
    targetEnvs.size === 0 &&
    targetPips.size === 0 &&
    targetNpms.size === 0 &&
    targetMcps.size === 0
  ) {
    return { linkedVersions: 0, linksInserted: 0, mutatedVersions: 0, rollup: emptyRollup };
  }

  const rows = db
    .prepare(
      `SELECT version_id, outbound_hosts, config_env_vars, credentials,
              package_dependencies, external_dependencies
       FROM object_versions`,
    )
    .all() as {
    version_id: string;
    outbound_hosts: string;
    config_env_vars: string;
    credentials: string;
    package_dependencies: string;
    external_dependencies: string;
  }[];
  const skillMdStmt = db.prepare("SELECT skill_md FROM object_versions WHERE version_id = ?");

  const pendingInserts: {
    versionId: string;
    interfaceId: string;
    requirement: "required" | "optional";
    observedVersion: string | null;
  }[] = [];

  for (const row of rows) {
    const outboundHosts = toCleanStringArray(parseStringArray(row.outbound_hosts));
    const configEnvVars = toCleanStringArray(parseStringArray(row.config_env_vars));
    const credentialEnvVars = toCleanStringArray(
      parseV4Credentials(row.credentials).map((c) => c.envVar),
    );
    const pd = parseJsonObject<{ pip?: unknown; npm?: unknown }>(row.package_dependencies, {});
    const pipPackages = toCleanStringArray(pd.pip);
    const npmPackages = toCleanStringArray(pd.npm);
    const ed = parseJsonObject<{ mcps?: unknown }>(row.external_dependencies, {});
    const mcpNames = toCleanStringArray(ed.mcps);

    const hasCandidateSignal =
      outboundHosts.some((h) => targetHosts.has(h.toLowerCase())) ||
      configEnvVars.some((e) => targetEnvs.has(e.toUpperCase())) ||
      credentialEnvVars.some((e) => targetEnvs.has(e.toUpperCase())) ||
      pipPackages.some((p) => targetPips.has(p.toLowerCase())) ||
      npmPackages.some((p) => targetNpms.has(p.toLowerCase())) ||
      mcpNames.some((m) => targetMcps.has(m.toLowerCase()));
    if (!hasCandidateSignal) continue;

    const mdRow = skillMdStmt.get(row.version_id) as { skill_md?: string } | undefined;
    const matched = matchSkillInterfacesDeterministically(
      {
        outboundHosts,
        configEnvVars,
        credentialEnvVars,
        pipPackages,
        npmPackages,
        mcpNames,
        skillMd: mdRow?.skill_md ?? "",
      },
      fullIndex,
    );
    for (const item of matched) {
      if (!targetIds.has(item.interfaceId)) continue;
      pendingInserts.push({
        versionId: row.version_id,
        interfaceId: item.interfaceId,
        requirement: item.requirement,
        observedVersion: item.observedVersion,
      });
    }
  }

  if (pendingInserts.length === 0) {
    return { linkedVersions: 0, linksInserted: 0, mutatedVersions: 0, rollup: emptyRollup };
  }

  const manageTx = !db.isTransaction;
  if (manageTx) db.exec("BEGIN IMMEDIATE");
  try {
    const ins = db.prepare(
      "INSERT OR IGNORE INTO object_version_interfaces (version_id, interface_id, requirement, observed_version) VALUES (?, ?, ?, ?)",
    );
    const newlyLinkedVersions = new Set<string>();
    let linksInserted = 0;
    for (const item of pendingInserts) {
      const res = ins.run(item.versionId, item.interfaceId, item.requirement, item.observedVersion);
      if (Number(res.changes) > 0) {
        linksInserted += 1;
        newlyLinkedVersions.add(item.versionId);
      }
    }
    if (newlyLinkedVersions.size === 0) {
      if (manageTx) db.exec("COMMIT");
      return { linkedVersions: 0, linksInserted: 0, mutatedVersions: 0, rollup: emptyRollup };
    }

    if (opts.skipRollup) {
      if (manageTx) db.exec("COMMIT");
      return {
        linkedVersions: newlyLinkedVersions.size,
        linksInserted,
        mutatedVersions: 0,
        rollup: emptyRollup,
      };
    }

    const rollup = recomputeSkillDependenciesInDb(db, { onlyVersionIds: newlyLinkedVersions });

    if (rollup.mutatedVersionIds.length > 0 && hasTable(db, "objects_fts") && hasTable(db, "objects")) {
      const primStmt = db.prepare(
        `SELECT o.object_id, o.name, o.summary, v.capabilities, v.expected_input,
                v.credentials, v.config_env_vars, v.data_providers, v.skill_md
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE v.version_id = ?`,
      );
      for (const vid of rollup.mutatedVersionIds) {
        const r = primStmt.get(vid) as
          | {
              object_id: string;
              name: string;
              summary: string;
              capabilities: string;
              expected_input: string;
              credentials: string;
              config_env_vars: string;
              data_providers: string;
              skill_md: string;
            }
          | undefined;
        if (!r) continue;
        const envVars = [
          ...new Set([
            ...parseV4Credentials(r.credentials)
              .map((c) => c.envVar)
              .filter((x): x is string => Boolean(x)),
            ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
          ]),
        ];
        upsertV4FtsRow(db, {
          objectId: r.object_id,
          name: r.name,
          summary: r.summary,
          capabilities: parseStringArray(r.capabilities),
          expectedInput: r.expected_input,
          envVars,
          dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
          skillMd: r.skill_md,
        });
      }
    }

    if (rollup.mutatedVersionIds.length > 0) {
      clearSearchWarmupStamp(db);
    }

    if (manageTx) db.exec("COMMIT");
    return {
      linkedVersions: newlyLinkedVersions.size,
      linksInserted,
      mutatedVersions: rollup.mutatedVersionIds.length,
      rollup,
    };
  } catch (err) {
    if (manageTx) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
    }
    throw err;
  }
}

export const PENDING_INTERFACE_RELINK_META_KEY = "pending_interface_relink_ids";

export function readPendingInterfaceRelinkIds(db: DatabaseSync): string[] {
  if (!hasTable(db, "meta")) return [];
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(PENDING_INTERFACE_RELINK_META_KEY) as { value?: string } | undefined;
  if (!row?.value) return [];
  try {
    return [...new Set(toCleanStringArray(JSON.parse(row.value)))];
  } catch {
    return [];
  }
}

export function enqueuePendingInterfaceRelinkIds(
  db: DatabaseSync,
  interfaceIds: readonly string[],
): string[] {
  const incoming = toCleanStringArray(interfaceIds);
  if (incoming.length === 0 || !hasTable(db, "meta")) return readPendingInterfaceRelinkIds(db);
  const merged = [...new Set([...readPendingInterfaceRelinkIds(db), ...incoming])];
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    PENDING_INTERFACE_RELINK_META_KEY,
    JSON.stringify(merged),
  );
  return merged;
}

export function clearPendingInterfaceRelinkIds(
  db: DatabaseSync,
  completedIds?: readonly string[],
): void {
  if (!hasTable(db, "meta")) return;
  if (!completedIds) {
    db.prepare("DELETE FROM meta WHERE key = ?").run(PENDING_INTERFACE_RELINK_META_KEY);
    return;
  }
  const done = new Set(toCleanStringArray(completedIds));
  if (done.size === 0) return;
  const remaining = readPendingInterfaceRelinkIds(db).filter((id) => !done.has(id));
  if (remaining.length === 0) {
    db.prepare("DELETE FROM meta WHERE key = ?").run(PENDING_INTERFACE_RELINK_META_KEY);
  } else {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      PENDING_INTERFACE_RELINK_META_KEY,
      JSON.stringify(remaining),
    );
  }
}

export function drainPendingInterfaceRelinks(
  db: DatabaseSync,
  extraInterfaceIds: readonly string[] = [],
): {
  attemptedIds: string[];
  linkedVersions: number;
  linksInserted: number;
  mutatedVersions: number;
  rollup: ReturnType<typeof recomputeSkillDependenciesInDb>;
} {
  const pendingIds =
    extraInterfaceIds.length > 0
      ? enqueuePendingInterfaceRelinkIds(db, extraInterfaceIds)
      : readPendingInterfaceRelinkIds(db);
  if (pendingIds.length === 0) {
    return {
      attemptedIds: [],
      linkedVersions: 0,
      linksInserted: 0,
      mutatedVersions: 0,
      rollup: {
        processedVersions: 0,
        tierUpdated: 0,
        providersUpdated: 0,
        marketsUpdated: 0,
        credentialsUpdated: 0,
        liveTradingUpdated: 0,
        warningsUpdated: 0,
        liveTradingConflicts: 0,
        marketConflicts: 0,
        mutatedVersionIds: [],
      },
    };
  }
  const res = linkNewInterfacesAcrossCorpus(db, pendingIds);
  clearPendingInterfaceRelinkIds(db, pendingIds);
  return { attemptedIds: pendingIds, ...res };
}

export function collectUnmatchedInterfaceSignals(
  skills: readonly { outboundHosts: readonly string[]; mcpNames: readonly string[] }[],
  catalogHosts: ReadonlySet<string>,
  catalogMcps: ReadonlySet<string>,
): UnmatchedInterfaceSignalsSummary {
  const catalogRoots = new Set<string>([...catalogHosts].map(getRootDomain));
  const hostCounts = new Map<string, number>();
  const mcpCounts = new Map<string, number>();
  let totalUnmatchedHostMentions = 0;
  let totalUnmatchedMcpMentions = 0;

  for (const s of skills) {
    for (const rawH of s.outboundHosts) {
      const h = rawH.trim().toLowerCase();
      if (!h || !h.includes(".")) continue;
      const rd = getRootDomain(h);
      if (!rd || (!EXPLICIT_ALLOW_HOSTS.has(h) && EXCLUDED_ROOT_DOMAINS.has(rd))) continue;
      if (catalogHosts.has(h) || catalogRoots.has(rd)) continue;
      totalUnmatchedHostMentions += 1;
      hostCounts.set(rd, (hostCounts.get(rd) ?? 0) + 1);
    }
    for (const rawM of s.mcpNames) {
      const m = rawM.trim().toLowerCase();
      if (!m || m.length < 3 || m === "mcp" || catalogMcps.has(m)) continue;
      totalUnmatchedMcpMentions += 1;
      mcpCounts.set(m, (mcpCounts.get(m) ?? 0) + 1);
    }
  }

  const unmatchedHostsTop = [...hostCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20)
    .map(([domain, count]) => ({ domain, count }));
  const unmatchedMcpsTop = [...mcpCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20)
    .map(([mcp, count]) => ({ mcp, count }));

  return {
    totalUnmatchedHostMentions,
    unmatchedHostsTop,
    totalUnmatchedMcpMentions,
    unmatchedMcpsTop,
  };
}

function hydrateTopSkillsByInterface(
  db: DatabaseSync,
  interfaceIds: readonly string[],
): Map<string, InterfaceTopSkill[]> {
  const out = new Map<string, InterfaceTopSkill[]>();
  if (interfaceIds.length === 0 || !hasTable(db, "object_version_interfaces")) return out;
  const placeholders = interfaceIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT interface_id, object_id, name, access_tier, requirement
       FROM (
         SELECT l.interface_id, o.object_id, o.name, v.access_tier, l.requirement,
                ROW_NUMBER() OVER (
                  PARTITION BY l.interface_id
                  ORDER BY o.stars DESC, o.downloads DESC, o.object_id ASC
                ) AS rn
         FROM object_version_interfaces l
         JOIN objects o ON o.primary_version_id = l.version_id
         JOIN object_versions v ON v.version_id = l.version_id
         WHERE l.interface_id IN (${placeholders})
           AND COALESCE(v.security_status, 'clean') != 'suspicious'
           AND COALESCE(v.implementation_quality, 'no_code') != 'stub_or_mock'
       )
       WHERE rn <= 3
       ORDER BY interface_id ASC, rn ASC`,
    )
    .all(...interfaceIds) as {
    interface_id: string;
    object_id: string;
    name: string;
    access_tier: string;
    requirement: string;
  }[];

  for (const r of rows) {
    const list = out.get(r.interface_id) ?? [];
    list.push({
      objectId: r.object_id,
      name: r.name,
      accessTier: r.access_tier,
      requirement: r.requirement,
    });
    out.set(r.interface_id, list);
  }
  return out;
}

function mapRowToSummary(row: InterfaceDbRow, topSkills: InterfaceTopSkill[]): InterfaceSummaryItem {
  const scope = parseJsonObject<InterfaceScope>(row.scope, { markets: ["OTHER"], asset_classes: [] });
  const datasetsByTier = parseJsonObject<Record<string, string[]>>(row.datasets_by_tier, {});
  const apiVersions = parseJsonObject<InterfaceApiVersion[]>(row.api_versions, []).map((v) => ({
    version: v.version,
    status: v.status,
    pathPrefix: v.path_prefix,
  }));
  return {
    interfaceId: row.interface_id,
    name: row.name,
    provider: row.provider,
    aliases: parseStringArray(row.aliases),
    kind: row.kind,
    officialStatus: row.official_status,
    sideEffectClass: row.side_effect_class,
    accessTier: row.access_tier,
    authType: row.auth_type,
    purpose: row.purpose,
    datasetsByTier,
    markets: normalizeV4Markets(scope.markets),
    assetClasses: Array.isArray(scope.asset_classes) ? scope.asset_classes : [],
    freeTierLimits: row.free_tier_limits,
    apiVersions,
    linkedSkillCount: row.linked_skill_count,
    verificationStatus: row.verification_status,
    lastVerifiedAt: row.last_verified_at,
    docsUrl: row.docs_url,
    topSkills,
  };
}

function extractQueryIntents(query: string): {
  markets: Set<string>;
  datasets: Set<string>;
  freeIntent: boolean;
} {
  const markets = new Set<string>();
  const datasets = new Set<string>();
  let freeIntent = false;
  for (const rule of INTERFACE_QUERY_SYNONYMS) {
    if (!rule.re.test(query)) continue;
    for (const m of rule.markets ?? []) markets.add(m);
    for (const d of rule.datasets ?? []) datasets.add(d);
    if (rule.freeIntent) freeIntent = true;
  }
  return { markets, datasets, freeIntent };
}

const LEXICAL_INTENT_STOP_TOKENS = new Set([
  "free",
  "keyless",
  "api",
  "apis",
  "data",
  "the",
  "and",
  "for",
  "with",
]);

const GENERIC_SUBSTRING_ENTITY_TERMS = new Set([
  "free",
  "paid",
  "freemium",
  "data",
  "news",
  "api",
  "apis",
  "mcp",
  "sdk",
  "stock",
  "stocks",
  "market",
  "markets",
  "price",
  "prices",
  "index",
  "indices",
  "bond",
  "bonds",
  "fund",
  "funds",
  "crypto",
  "defi",
  "finance",
  "financial",
  "trading",
  "global",
  "real",
  "realtime",
  "live",
  "open",
  "public",
  "search",
  "feed",
  "feeds",
  "india",
  "china",
  "hong",
  "kong",
  "japan",
  "korea",
  "europe",
]);

function normalizeEntityText(val: string): string {
  return (val || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim();
}

function escapeRegExp(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWordBoundaryMatch(text: string, token: string): boolean {
  if (!text || !token) return false;
  if (/[\u4e00-\u9fff]/.test(token)) return text.includes(token);
  if (/^[a-z0-9]/i.test(token) && /[a-z0-9]$/i.test(token)) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:$|[^a-z0-9])`, "i").test(text);
  }
  return text.includes(token);
}

function scoreExactInterfaceEntity(row: InterfaceDbRow, queryLower: string): number {
  const qNorm = normalizeEntityText(queryLower);
  if (!qNorm || qNorm.length < 2) return 0;
  const id = row.interface_id.toLowerCase();
  const idNorm = normalizeEntityText(id);
  const nameNorm = normalizeEntityText(row.name);
  const providerNorm = normalizeEntityText(row.provider);
  const aliases = parseStringArray(row.aliases).map((a) => normalizeEntityText(a)).filter(Boolean);
  const hosts = parseStringArray(row.base_hosts).map((h) => h.toLowerCase()).filter(Boolean);
  const pkgsRaw = parseJsonObject<InterfacePackageNames>(row.package_names, { pip: [], npm: [] });
  const pkgs = [...pkgsRaw.pip, ...pkgsRaw.npm].map((p) => normalizeEntityText(p)).filter(Boolean);
  const mcps = parseStringArray(row.mcp_names).map((m) => normalizeEntityText(m)).filter(Boolean);

  if (
    id === queryLower ||
    idNorm === qNorm ||
    nameNorm === qNorm ||
    providerNorm === qNorm ||
    aliases.includes(qNorm) ||
    hosts.includes(queryLower) ||
    pkgs.includes(qNorm) ||
    mcps.includes(qNorm)
  ) {
    return 40;
  }

  const qTokens = qNorm.split(" ").filter(Boolean);
  const hasSpecificToken = qTokens.some((t) => !GENERIC_SUBSTRING_ENTITY_TERMS.has(t));
  if (qNorm.length >= 4 && hasSpecificToken) {
    const isSingleToken = qTokens.length === 1;
    if (
      (isSingleToken &&
        (hasWordBoundaryMatch(idNorm, qNorm) ||
          aliases.some((a) => hasWordBoundaryMatch(a, qNorm)) ||
          pkgs.some((p) => hasWordBoundaryMatch(p, qNorm)))) ||
      (!isSingleToken && (hasWordBoundaryMatch(idNorm, qNorm) || hasWordBoundaryMatch(nameNorm, qNorm)))
    ) {
      return 22;
    }
  }
  return 0;
}

function scoreInterfaceQueryMatch(
  row: InterfaceDbRow,
  queryLower: string,
  tokens: readonly string[],
  intents: { markets: Set<string>; datasets: Set<string>; freeIntent: boolean },
): number {
  const id = row.interface_id.toLowerCase();
  const name = row.name.toLowerCase();
  const provider = row.provider.toLowerCase();
  const aliases = parseStringArray(row.aliases).map((a) => a.toLowerCase());
  const hosts = parseStringArray(row.base_hosts).map((h) => h.toLowerCase());
  const pkgs = parseJsonObject<InterfacePackageNames>(row.package_names, { pip: [], npm: [] });
  const allPkgs = [...pkgs.pip, ...pkgs.npm].map((p) => p.toLowerCase());
  const mcps = parseStringArray(row.mcp_names).map((m) => m.toLowerCase());
  const purpose = row.purpose.toLowerCase();
  const dtObj = parseJsonObject<Record<string, string[]>>(row.datasets_by_tier, {});
  const allDs = [...new Set(Object.values(dtObj).flat())];
  const datasetValuesText = allDs.join(" ").toLowerCase();
  const scopeObj = parseJsonObject<InterfaceScope>(row.scope, { markets: [], asset_classes: [] });
  const rowMarkets = normalizeV4Markets(scopeObj.markets);
  const assetValuesText = Array.isArray(scopeObj.asset_classes)
    ? scopeObj.asset_classes.join(" ").toLowerCase()
    : "";
  const scopeValuesText = `${rowMarkets.join(" ").toLowerCase()} ${assetValuesText}`;

  let score = 0;
  if (id === queryLower || name === queryLower || aliases.includes(queryLower) || allPkgs.includes(queryLower)) {
    score += 120;
  } else if (
    hasWordBoundaryMatch(id, queryLower) ||
    hasWordBoundaryMatch(name, queryLower) ||
    hasWordBoundaryMatch(provider, queryLower)
  ) {
    score += 65;
  } else if (
    aliases.some((a) => hasWordBoundaryMatch(a, queryLower)) ||
    hosts.some((h) => hasWordBoundaryMatch(h, queryLower)) ||
    allPkgs.some((p) => hasWordBoundaryMatch(p, queryLower)) ||
    mcps.some((m) => hasWordBoundaryMatch(m, queryLower))
  ) {
    score += 55;
  } else if (hasWordBoundaryMatch(purpose, queryLower) || hasWordBoundaryMatch(datasetValuesText, queryLower)) {
    score += 30;
  }

  let matchedTokens = 0;
  for (const t of tokens) {
    if (
      hasWordBoundaryMatch(id, t) ||
      hasWordBoundaryMatch(name, t) ||
      hasWordBoundaryMatch(provider, t) ||
      aliases.some((a) => hasWordBoundaryMatch(a, t)) ||
      hosts.some((h) => hasWordBoundaryMatch(h, t)) ||
      allPkgs.some((p) => hasWordBoundaryMatch(p, t)) ||
      mcps.some((m) => hasWordBoundaryMatch(m, t))
    ) {
      score += 18;
      matchedTokens += 1;
    } else if (
      hasWordBoundaryMatch(purpose, t) ||
      hasWordBoundaryMatch(datasetValuesText, t) ||
      hasWordBoundaryMatch(scopeValuesText, t)
    ) {
      score += 8;
      matchedTokens += 1;
    }
  }
  if (tokens.length > 1 && matchedTokens === tokens.length) score += 20;

  const directTextScore = score;

  let marketHits = 0;
  if (intents.markets.size > 0) {
    for (const m of intents.markets) {
      if (rowMarkets.includes(m)) marketHits += 1;
    }
    if (marketHits > 0 && !(intents.markets.has("OTHER") && directTextScore === 0 && intents.datasets.size === 0)) {
      score += 26;
    }
  }

  let datasetHits = 0;
  if (intents.datasets.size > 0) {
    for (const d of intents.datasets) {
      if (allDs.includes(d)) datasetHits += 1;
    }
    if (datasetHits > 0) score += 30 * Math.min(2, datasetHits);
  }

  if (
    intents.markets.size > 0 &&
    !intents.markets.has("OTHER") &&
    marketHits === 0 &&
    rowMarkets.includes("GLOBAL") &&
    intents.datasets.size > 0 &&
    datasetHits > 0
  ) {
    score += 8;
  }

  if (intents.markets.size > 0 && intents.datasets.size > 0) {
    const hasAllMarkets = marketHits > 0;
    const isOtherOnly = intents.markets.has("OTHER") && intents.markets.size === 1;
    const hasRequiredDatasets =
      intents.datasets.size >= 2 && !intents.datasets.has("equities_eod")
        ? datasetHits >= 2
        : datasetHits > 0;
    if (hasAllMarkets && hasRequiredDatasets) {
      score += 24;
    } else if (isOtherOnly && directTextScore < 18) {
      score = 0;
    } else if (directTextScore < 18 && !hasRequiredDatasets) {
      score = 0;
    } else if (directTextScore < 18 && !hasAllMarkets && !rowMarkets.includes("GLOBAL")) {
      score = 0;
    }
  } else if (intents.datasets.size >= 2 && !intents.datasets.has("equities_eod")) {
    if (datasetHits < 2 && directTextScore < 18) {
      score = 0;
    }
  }

  if (score > 0 && intents.freeIntent) {
    if (row.access_tier === "free") score += 22;
    else if (row.access_tier === "free_with_key") score += 8;
    else if (row.access_tier === "freemium" && Array.isArray(dtObj.free) && dtObj.free.length > 0) score += 6;
    else if (row.access_tier === "paid") score -= 12;
  }

  return score;
}

function matchesQueryMarketIntent(
  markets: readonly string[],
  intentMarkets: ReadonlySet<string>,
): boolean {
  if (intentMarkets.size === 0) return true;
  return markets.some((m) => intentMarkets.has(m) || m === "GLOBAL");
}

export function searchInterfaces(db: DatabaseSync, params: SearchInterfacesParams): SearchInterfacesResult {
  const page = Math.max(1, Math.min(500, Math.trunc(params.page ?? 1)));
  const limit = Math.max(1, Math.min(50, Math.trunc(params.limit ?? 10)));
  const emptyFacets = { accessTier: {}, kind: {}, market: {}, verificationStatus: {} };

  if (!hasTable(db, "interfaces")) {
    return { total: 0, page, limit, hasMore: false, facets: emptyFacets, searchEngine: "lexical", results: [] };
  }

  const rows = db.prepare("SELECT * FROM interfaces").all() as unknown as InterfaceDbRow[];
  const queryTrim = (params.query ?? "").trim();
  const queryLower = queryTrim.toLowerCase();
  const tokens = queryLower
    .split(/[\s,;/]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !LEXICAL_INTENT_STOP_TOKENS.has(t));
  const intents = queryTrim ? extractQueryIntents(queryTrim) : { markets: new Set<string>(), datasets: new Set<string>(), freeIntent: false };

  const filterTier = params.accessTier?.trim().toLowerCase() || "";
  const filterAuth = params.authType?.trim().toLowerCase() || "";
  const filterMarket = params.market?.trim().toUpperCase() || "";
  const filterDataset = params.dataset?.trim().toLowerCase() || "";
  const filterKind = params.kind?.trim().toLowerCase() || "";
  const filterStatus = params.verificationStatus?.trim().toLowerCase() || "";

  const scored: { row: InterfaceDbRow; score: number }[] = [];
  const facets = {
    accessTier: {} as Record<string, number>,
    kind: {} as Record<string, number>,
    market: {} as Record<string, number>,
    verificationStatus: {} as Record<string, number>,
  };

  for (const row of rows) {
    if (filterTier && row.access_tier !== filterTier) continue;
    if (filterAuth && row.auth_type !== filterAuth) continue;
    if (filterKind && row.kind !== filterKind) continue;
    if (filterStatus && row.verification_status !== filterStatus) continue;

    const scope = parseJsonObject<InterfaceScope>(row.scope, { markets: ["OTHER"], asset_classes: [] });
    const markets = normalizeV4Markets(scope.markets);
    if (filterMarket && !markets.includes(filterMarket)) continue;

    if (filterDataset) {
      const dt = parseJsonObject<Record<string, string[]>>(row.datasets_by_tier, {});
      const allTags = Object.values(dt).flat();
      if (!allTags.includes(filterDataset)) continue;
    }

    let score = 0;
    if (queryLower) {
      const entityScore = scoreExactInterfaceEntity(row, queryLower);
      if (entityScore <= 0 && !matchesQueryMarketIntent(markets, intents.markets)) continue;
      score = Math.max(entityScore, scoreInterfaceQueryMatch(row, queryLower, tokens, intents));
      if (score <= 0) continue;
    }

    facets.accessTier[row.access_tier] = (facets.accessTier[row.access_tier] ?? 0) + 1;
    facets.kind[row.kind] = (facets.kind[row.kind] ?? 0) + 1;
    facets.verificationStatus[row.verification_status] =
      (facets.verificationStatus[row.verification_status] ?? 0) + 1;
    for (const m of markets) {
      facets.market[m] = (facets.market[m] ?? 0) + 1;
    }

    scored.push({ row, score });
  }

  scored.sort((a, b) => {
    const rankA = a.score + Math.log1p(Math.max(0, a.row.linked_skill_count)) * 3 + (VERIFICATION_RANK[a.row.verification_status] ?? 0) * 1.5;
    const rankB = b.score + Math.log1p(Math.max(0, b.row.linked_skill_count)) * 3 + (VERIFICATION_RANK[b.row.verification_status] ?? 0) * 1.5;
    if (queryLower && Math.abs(rankB - rankA) > 0.001) return rankB - rankA;
    if (b.score !== a.score) return b.score - a.score;
    if (a.row.linked_skill_count !== b.row.linked_skill_count) {
      return b.row.linked_skill_count - a.row.linked_skill_count;
    }
    const va = VERIFICATION_RANK[a.row.verification_status] ?? 0;
    const vb = VERIFICATION_RANK[b.row.verification_status] ?? 0;
    if (vb !== va) return vb - va;
    return a.row.interface_id.localeCompare(b.row.interface_id);
  });

  const total = scored.length;
  const offset = (page - 1) * limit;
  const slice = scored.slice(offset, offset + limit);
  const topSkillsMap = hydrateTopSkillsByInterface(
    db,
    slice.map((s) => s.row.interface_id),
  );
  const results = slice.map((s) => mapRowToSummary(s.row, topSkillsMap.get(s.row.interface_id) ?? []));

  return {
    total,
    page,
    limit,
    hasMore: offset + slice.length < total && page < 500,
    facets,
    searchEngine: "lexical",
    results,
  };
}

export const HYBRID_INTERFACE_SEMANTIC_MIN_COSINE = 0.56;
const QUERY_EMBED_CACHE_MAX = 256;
const QUERY_EMBED_CACHE_TTL_MS = 5 * 60_000;
const interfaceQueryEmbedCache = new Map<string, { vec: Float32Array; at: number }>();
const inFlightInterfaceQueryEmbeds = new Map<string, Promise<Float32Array>>();

const EMBED_IFACE_MARKET_LABELS: Record<string, string> = {
  CN_A: "China A-shares",
  HK: "Hong Kong",
  US: "United States",
  JP: "Japan",
  EU: "Europe",
  UK: "United Kingdom",
  CA: "Canada",
  GLOBAL: "Global",
};

const EMBED_IFACE_ASSET_LABELS: Record<string, string> = {
  stock: "equities and stocks",
  fund_etf: "ETFs and mutual funds",
  bond: "bonds and fixed income",
  futures: "futures",
  options: "options and derivatives",
  fx: "foreign exchange and currencies",
  commodity: "commodities",
  crypto: "cryptocurrencies and digital assets",
  index: "market indices",
  macro: "macroeconomics",
  prediction_market: "prediction markets and event contracts",
};

const EMBED_IFACE_DATASET_LABELS: Record<string, string> = {
  equities_eod: "end-of-day stock quotes and historical OHLCV prices",
  intraday_ohlcv: "real-time and intraday market quotes, tick and candlestick data",
  financial_statements: "corporate financial statements, fundamentals, balance sheet, income statement, cash flow",
  sec_filings: "US SEC EDGAR corporate filings (10-K, 10-Q, 8-K, Form 4 insider filings)",
  cn_hk_filings: "China A-share and Hong Kong exchange corporate announcements and filings",
  kr_filings: "Korea DART corporate filings and disclosures",
  institutional_13f: "institutional 13F hedge fund holdings and ownership",
  congressional_trades: "US congressional and politician stock trades",
  earnings_transcripts: "earnings call transcripts and management guidance",
  options_derivatives: "options chains, implied volatility, Greeks, derivatives",
  futures_commodities: "futures contracts and commodities market data",
  energy_commodities: "energy, crude oil, natural gas, power and electricity commodities",
  maritime_ais: "maritime shipping, vessel AIS tracking, freight and port flows",
  macro_indicators: "macroeconomic indicators, GDP, CPI, interest rates, central bank series",
  fx_rates: "foreign exchange rates and currency pairs",
  fixed_income_bonds: "fixed income, sovereign and corporate bond yields, treasury curves",
  indices_eod: "market index levels and benchmarks",
  crypto_spot_ohlcv: "cryptocurrency spot prices, orderbooks, and exchange OHLCV",
  defi_tvl_yields: "DeFi TVL, on-chain yields, liquidity pools, protocol analytics",
  token_unlocks_flows: "token unlocks, whale wallet flows, on-chain transfers",
  prediction_markets: "prediction markets, event probabilities, Polymarket, Kalshi",
  trading_execution: "live brokerage order execution, trade routing, swaps",
  web_search_news: "financial news, web search, press releases, market sentiment",
};

const EMBED_IFACE_KIND_LABELS: Record<string, string> = {
  rest_api: "REST HTTP API",
  graphql_api: "GraphQL API",
  websocket: "WebSocket real-time stream",
  bulk_download: "bulk dataset download",
  web_portal: "web data portal",
  sdk_wrapper: "SDK library wrapper",
  mcp_server: "MCP server",
  search_api: "web and news search API",
};

const EMBED_IFACE_ACCESS_LABELS: Record<string, string> = {
  free: "free public access, no API key required",
  free_with_key: "free tier with API key or account registration",
  freemium: "freemium API with free and paid tiers",
  paid: "paid commercial API or subscription",
};

export function buildInterfaceEmbeddingDocument(row: {
  interface_id: string;
  name: string;
  provider: string;
  aliases: string;
  kind: string;
  official_status: string;
  side_effect_class: string;
  access_tier: string;
  auth_type: string;
  purpose: string;
  datasets_by_tier: string;
  scope: string;
  base_hosts: string;
  package_names: string;
  mcp_names: string;
  free_tier_limits: string;
}): string {
  const scope = parseJsonObject<InterfaceScope>(row.scope, { markets: ["OTHER"], asset_classes: [] });
  const markets = normalizeV4Markets(scope.markets)
    .filter((m) => m !== "OTHER")
    .map((m) => EMBED_IFACE_MARKET_LABELS[m] ?? m);
  const assets = scope.asset_classes.map((a) => EMBED_IFACE_ASSET_LABELS[a] ?? a);
  const dt = parseJsonObject<Record<string, string[] | undefined>>(row.datasets_by_tier, {});
  const freeOrKeyTags = [...new Set([...(dt.free ?? []), ...(dt.free_with_key ?? [])])];
  const paidTags = (dt.paid ?? []).filter((t) => !freeOrKeyTags.includes(t));
  const primaryTags = freeOrKeyTags.length > 0 ? freeOrKeyTags : (dt.paid ?? []);
  const datasetLabels = primaryTags.map((t) => EMBED_IFACE_DATASET_LABELS[t] ?? t);
  const paidExtraLabels =
    freeOrKeyTags.length > 0 ? paidTags.map((t) => EMBED_IFACE_DATASET_LABELS[t] ?? t) : [];

  const pkgs = parseJsonObject<InterfacePackageNames>(row.package_names, { pip: [], npm: [] });
  const nameLower = row.name.trim().toLowerCase();
  const entityNames = [
    ...new Set(
      [
        ...parseStringArray(row.aliases).slice(0, 8),
        ...pkgs.pip.slice(0, 4),
        ...pkgs.npm.slice(0, 4),
        ...parseStringArray(row.mcp_names).slice(0, 4),
      ].filter((x) => x.trim().toLowerCase() !== nameLower),
    ),
  ];

  const accessParts = [
    EMBED_IFACE_KIND_LABELS[row.kind] ?? row.kind,
    EMBED_IFACE_ACCESS_LABELS[row.access_tier] ?? row.access_tier,
    row.side_effect_class === "order_execution"
      ? "supports live trading order execution"
      : row.side_effect_class === "account_mutation"
        ? "supports account or on-chain wallet writes"
        : "",
  ].filter(Boolean);

  const provTrim = row.provider.trim();
  const title =
    provTrim && provTrim.toLowerCase() !== nameLower && !nameLower.includes(provTrim.toLowerCase())
      ? `${row.name.trim()} (${provTrim})`
      : row.name.trim();

  const lines = [
    row.purpose.trim(),
    datasetLabels.length > 0 ? `Datasets: ${datasetLabels.join("; ")}` : "",
    paidExtraLabels.length > 0 ? `Paid-tier datasets: ${paidExtraLabels.join("; ")}` : "",
    markets.length > 0 ? `Markets: ${markets.join(", ")}` : "",
    assets.length > 0 ? `Asset classes: ${assets.join(", ")}` : "",
    accessParts.length > 0 ? `Access: ${accessParts.join("; ")}` : "",
    entityNames.length > 0 ? `Also known as: ${entityNames.join(", ")}` : "",
  ].filter(Boolean);

  return formatEmbeddingDocument(title, lines.join("\n"));
}

export function computeInterfaceEmbeddingHash(doc: string): string {
  return crypto.createHash("sha256").update(doc).digest("hex").slice(0, 24);
}

export function countInterfacesNeedingEmbedding(db: DatabaseSync): number {
  if (!hasTable(db, "interfaces")) return 0;
  const cols = new Set(
    (db.prepare("PRAGMA table_info(interfaces)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("embedding") || !cols.has("embedding_hash")) return 0;
  const rows = db.prepare("SELECT * FROM interfaces").all() as unknown as InterfaceDbRow[];
  let need = 0;
  for (const row of rows) {
    const doc = buildInterfaceEmbeddingDocument(row);
    const hash = computeInterfaceEmbeddingHash(doc);
    const hasValidBlob = row.embedding instanceof Uint8Array && row.embedding.byteLength === EMBEDDING_BYTE_LENGTH;
    if (!hasValidBlob || (row.embedding_hash ?? "") !== hash) {
      need += 1;
    }
  }
  return need;
}

export async function embedInterfacesInDb(
  db: DatabaseSync,
  client: Pick<GeminiV3Client, "batchEmbedTexts">,
  opts: { force?: boolean; chunkSize?: number } = {},
): Promise<{ total: number; embedded: number; skipped: number }> {
  if (!hasTable(db, "interfaces")) return { total: 0, embedded: 0, skipped: 0 };
  const cols = new Set(
    (db.prepare("PRAGMA table_info(interfaces)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("embedding")) db.exec("ALTER TABLE interfaces ADD COLUMN embedding BLOB;");
  if (!cols.has("embedding_hash")) db.exec("ALTER TABLE interfaces ADD COLUMN embedding_hash TEXT NOT NULL DEFAULT '';");

  const rows = db.prepare("SELECT * FROM interfaces ORDER BY interface_id ASC").all() as unknown as InterfaceDbRow[];
  const pending: { interfaceId: string; doc: string; hash: string }[] = [];
  for (const row of rows) {
    const doc = buildInterfaceEmbeddingDocument(row);
    const hash = computeInterfaceEmbeddingHash(doc);
    const hasValidBlob = row.embedding instanceof Uint8Array && row.embedding.byteLength === EMBEDDING_BYTE_LENGTH;
    if (opts.force || !hasValidBlob || (row.embedding_hash ?? "") !== hash) {
      pending.push({ interfaceId: row.interface_id, doc, hash });
    }
  }

  if (pending.length === 0) {
    return { total: rows.length, embedded: 0, skipped: rows.length };
  }

  const vecs = await client.batchEmbedTexts(
    pending.map((p) => p.doc),
    768,
    Math.max(1, Math.min(100, opts.chunkSize ?? 40)),
  );
  const selCur = db.prepare("SELECT * FROM interfaces WHERE interface_id = ?");
  const upd = db.prepare("UPDATE interfaces SET embedding = ?, embedding_hash = ? WHERE interface_id = ?");
  let actuallyEmbedded = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let i = 0; i < pending.length; i += 1) {
      const p = pending[i];
      const vec = vecs.at(i);
      if (!vec || vec.length !== 768) continue;
      const curRow = selCur.get(p.interfaceId) as unknown as InterfaceDbRow | undefined;
      if (!curRow) continue;
      const curHash = computeInterfaceEmbeddingHash(buildInterfaceEmbeddingDocument(curRow));
      if (curHash !== p.hash) continue;
      upd.run(quantizeInt8(vec), p.hash, p.interfaceId);
      actuallyEmbedded += 1;
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
    }
    throw err;
  }

  return {
    total: rows.length,
    embedded: actuallyEmbedded,
    skipped: rows.length - actuallyEmbedded,
  };
}

export interface HybridInterfaceSearchOptions {
  gemini?: Pick<GeminiV3Client, "embedText"> | null;
  checkBudget?: () => boolean;
  signal?: AbortSignal;
  minSemanticCosine?: number;
}

async function getOrEmbedInterfaceQuery(
  queryTrim: string,
  opts: HybridInterfaceSearchOptions,
): Promise<Float32Array | null> {
  if (!opts.gemini || opts.signal?.aborted) return null;
  const cacheKey = queryTrim.toLowerCase();
  const now = Date.now();
  const hit = interfaceQueryEmbedCache.get(cacheKey);
  if (hit && now - hit.at < QUERY_EMBED_CACHE_TTL_MS) {
    interfaceQueryEmbedCache.delete(cacheKey);
    interfaceQueryEmbedCache.set(cacheKey, hit);
    return hit.vec;
  }
  if (hit) interfaceQueryEmbedCache.delete(cacheKey);

  if (opts.checkBudget && !opts.checkBudget()) {
    return null;
  }

  let promise = inFlightInterfaceQueryEmbeds.get(cacheKey);
  if (!promise) {
    const started = opts.gemini.embedText(formatEmbeddingQuery(queryTrim), 768);
    started.catch(() => undefined);
    const tracked = started.finally(() => {
      if (inFlightInterfaceQueryEmbeds.get(cacheKey) === tracked) {
        inFlightInterfaceQueryEmbeds.delete(cacheKey);
      }
    });
    tracked.catch(() => undefined);
    inFlightInterfaceQueryEmbeds.set(cacheKey, tracked);
    promise = tracked;
  }

  try {
    let vec: Float32Array;
    if (opts.signal) {
      if (opts.signal.aborted) return null;
      vec = await new Promise<Float32Array>((resolve, reject) => {
        const onAbort = () => {
          reject(new Error("aborted"));
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (v) => {
            opts.signal?.removeEventListener("abort", onAbort);
            resolve(v);
          },
          (e: unknown) => {
            opts.signal?.removeEventListener("abort", onAbort);
            reject(e instanceof Error ? e : new Error(String(e)));
          },
        );
      });
    } else {
      vec = await promise;
    }
    if (vec.length !== 768) return null;
    if (interfaceQueryEmbedCache.size >= QUERY_EMBED_CACHE_MAX) {
      const oldest = interfaceQueryEmbedCache.keys().next().value;
      if (oldest) interfaceQueryEmbedCache.delete(oldest);
    }
    interfaceQueryEmbedCache.set(cacheKey, { vec, at: Date.now() });
    return vec;
  } catch {
    return null;
  }
}

export async function searchInterfacesHybrid(
  db: DatabaseSync,
  params: SearchInterfacesParams,
  opts: HybridInterfaceSearchOptions = {},
): Promise<SearchInterfacesResult> {
  const page = Math.max(1, Math.min(500, Math.trunc(params.page ?? 1)));
  const limit = Math.max(1, Math.min(50, Math.trunc(params.limit ?? 10)));
  const emptyFacets = { accessTier: {}, kind: {}, market: {}, verificationStatus: {} };

  if (!hasTable(db, "interfaces")) {
    return { total: 0, page, limit, hasMore: false, facets: emptyFacets, searchEngine: "lexical", results: [] };
  }

  const queryTrim = (params.query ?? "").trim();
  if (!queryTrim || !opts.gemini) {
    return searchInterfaces(db, params);
  }

  const rows = db.prepare("SELECT * FROM interfaces").all() as unknown as InterfaceDbRow[];
  const hasEmbeddings = rows.some(
    (r) => r.embedding instanceof Uint8Array && r.embedding.byteLength === EMBEDDING_BYTE_LENGTH,
  );
  if (!hasEmbeddings) {
    return searchInterfaces(db, params);
  }

  const queryVec = await getOrEmbedInterfaceQuery(queryTrim, opts);
  if (!queryVec) {
    return searchInterfaces(db, params);
  }

  const queryLower = queryTrim.toLowerCase();
  const intents = extractQueryIntents(queryTrim);
  const minCosine = opts.minSemanticCosine ?? HYBRID_INTERFACE_SEMANTIC_MIN_COSINE;
  const allCosines: number[] = [];
  const cosByRow = new Map<string, number>();
  for (const row of rows) {
    if (row.embedding instanceof Uint8Array && row.embedding.byteLength === EMBEDDING_BYTE_LENGTH) {
      const c = dotInt8(queryVec, row.embedding);
      cosByRow.set(row.interface_id, c);
      allCosines.push(c);
    }
  }
  const sortedCos = [...allCosines].sort((a, b) => a - b);
  const useAdaptiveGate = sortedCos.length >= 20;
  const medianCos = useAdaptiveGate ? (sortedCos[Math.floor(sortedCos.length * 0.5)] ?? 0) : 0.45;

  const filterTier = params.accessTier?.trim().toLowerCase() || "";
  const filterAuth = params.authType?.trim().toLowerCase() || "";
  const filterMarket = params.market?.trim().toUpperCase() || "";
  const filterDataset = params.dataset?.trim().toLowerCase() || "";
  const filterKind = params.kind?.trim().toLowerCase() || "";
  const filterStatus = params.verificationStatus?.trim().toLowerCase() || "";

  const candidateRows: {
    row: InterfaceDbRow;
    markets: string[];
    entityScore: number;
    semCos: number;
    intentMatch: boolean;
  }[] = [];
  let filteredTopCos = 0;

  for (const row of rows) {
    if (filterTier && row.access_tier !== filterTier) continue;
    if (filterAuth && row.auth_type !== filterAuth) continue;
    if (filterKind && row.kind !== filterKind) continue;
    if (filterStatus && row.verification_status !== filterStatus) continue;

    const scope = parseJsonObject<InterfaceScope>(row.scope, { markets: ["OTHER"], asset_classes: [] });
    const markets = normalizeV4Markets(scope.markets);
    if (filterMarket && !markets.includes(filterMarket)) continue;

    if (filterDataset) {
      const dt = parseJsonObject<Record<string, string[]>>(row.datasets_by_tier, {});
      const allTags = Object.values(dt).flat();
      if (!allTags.includes(filterDataset)) continue;
    }

    const entityScore = scoreExactInterfaceEntity(row, queryLower);
    const intentMatch = matchesQueryMarketIntent(markets, intents.markets);
    const semCos = cosByRow.get(row.interface_id) ?? 0;
    if (intentMatch && semCos > filteredTopCos) filteredTopCos = semCos;
    candidateRows.push({ row, markets, entityScore, semCos, intentMatch });
  }

  const hasSemanticSignal = useAdaptiveGate
    ? filteredTopCos - medianCos >= 0.08 && filteredTopCos >= 0.58
    : filteredTopCos >= minCosine;
  const semanticAdmitFloor = useAdaptiveGate
    ? Math.max(medianCos + 0.07, filteredTopCos - 0.075)
    : minCosine;

  const scored: { row: InterfaceDbRow; score: number }[] = [];
  const facets = {
    accessTier: {} as Record<string, number>,
    kind: {} as Record<string, number>,
    market: {} as Record<string, number>,
    verificationStatus: {} as Record<string, number>,
  };

  for (const cand of candidateRows) {
    const { row, markets, entityScore, semCos, intentMatch } = cand;
    const semanticMatch = hasSemanticSignal && intentMatch && semCos >= semanticAdmitFloor;
    if (entityScore <= 0 && !semanticMatch) continue;

    let combined = entityScore;
    if (useAdaptiveGate) {
      if (semCos > medianCos) {
        combined += (semCos - medianCos) * 260;
      }
    } else if (semCos > 0.45) {
      combined += (semCos - 0.45) * 95;
    }

    facets.accessTier[row.access_tier] = (facets.accessTier[row.access_tier] ?? 0) + 1;
    facets.kind[row.kind] = (facets.kind[row.kind] ?? 0) + 1;
    facets.verificationStatus[row.verification_status] =
      (facets.verificationStatus[row.verification_status] ?? 0) + 1;
    for (const m of markets) {
      facets.market[m] = (facets.market[m] ?? 0) + 1;
    }

    scored.push({ row, score: combined });
  }

  scored.sort((a, b) => {
    const rankA =
      a.score +
      Math.log1p(Math.max(0, a.row.linked_skill_count)) +
      (VERIFICATION_RANK[a.row.verification_status] ?? 0) * 0.75;
    const rankB =
      b.score +
      Math.log1p(Math.max(0, b.row.linked_skill_count)) +
      (VERIFICATION_RANK[b.row.verification_status] ?? 0) * 0.75;
    if (Math.abs(rankB - rankA) > 0.001) return rankB - rankA;
    if (a.row.linked_skill_count !== b.row.linked_skill_count) {
      return b.row.linked_skill_count - a.row.linked_skill_count;
    }
    return a.row.interface_id.localeCompare(b.row.interface_id);
  });

  const total = scored.length;
  const offset = (page - 1) * limit;
  const slice = scored.slice(offset, offset + limit);
  const topSkillsMap = hydrateTopSkillsByInterface(
    db,
    slice.map((s) => s.row.interface_id),
  );
  const results = slice.map((s) => mapRowToSummary(s.row, topSkillsMap.get(s.row.interface_id) ?? []));

  return {
    total,
    page,
    limit,
    hasMore: offset + slice.length < total && page < 500,
    facets,
    searchEngine: "hybrid",
    results,
  };
}

export async function searchInterfacesForMcpHybrid(
  db: DatabaseSync,
  params: { query: string; accessTier?: string; page?: number; limit?: number },
  opts: HybridInterfaceSearchOptions = {},
): Promise<{
  total: number;
  page: number;
  hasMore: boolean;
  searchEngine: "hybrid" | "lexical";
  results: InterfaceMcpItem[];
}> {
  const page = Math.max(1, Math.min(10, Math.trunc(params.page ?? 1)));
  const limit = Math.max(1, Math.min(20, Math.trunc(params.limit ?? 8)));
  const search = await searchInterfacesHybrid(
    db,
    {
      query: params.query,
      accessTier: params.accessTier,
      page,
      limit,
    },
    opts,
  );
  if (search.results.length === 0) {
    return { total: search.total, page: search.page, hasMore: false, searchEngine: search.searchEngine ?? "lexical", results: [] };
  }
  const ids = search.results.map((r) => r.interfaceId);
  const placeholders = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT * FROM interfaces WHERE interface_id IN (${placeholders})`)
    .all(...ids) as unknown as InterfaceDbRow[];
  const byId = new Map(rows.map((r) => [r.interface_id, r]));
  const topSkillsById = new Map(search.results.map((r) => [r.interfaceId, r.topSkills]));
  const items: InterfaceMcpItem[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    items.push(formatInterfaceForMcp(row, topSkillsById.get(id) ?? []));
  }
  return {
    total: search.total,
    page: search.page,
    hasMore: search.hasMore && search.page < 10,
    searchEngine: search.searchEngine ?? "lexical",
    results: items,
  };
}

export function formatInterfaceForMcp(row: InterfaceDbRow, topSkills: readonly InterfaceTopSkill[]): InterfaceMcpItem {
  const scope = parseJsonObject<InterfaceScope>(row.scope, { markets: ["OTHER"], asset_classes: [] });
  const datasetsByTier = parseJsonObject<Record<string, string[]>>(row.datasets_by_tier, {});
  const baseHosts = parseStringArray(row.base_hosts).slice(0, 3);
  const envVars = row.access_tier === "free" ? [] : parseStringArray(row.env_var_patterns).slice(0, 3);
  const pkgRaw = parseJsonObject<InterfacePackageNames>(row.package_names, { pip: [], npm: [] });
  const pip = pkgRaw.pip.slice(0, 3);
  const npm = pkgRaw.npm.slice(0, 3);
  const hasPackages = pip.length > 0 || npm.length > 0;
  const cleanTopSkills = topSkills.slice(0, 3).map((s) => ({
    objectId: s.objectId,
    name: s.name,
    requirement: s.requirement ?? "required",
  }));

  return {
    interfaceId: row.interface_id,
    name: row.name,
    ...(row.provider && row.provider.toLowerCase() !== row.name.toLowerCase() ? { provider: row.provider } : {}),
    kind: row.kind,
    accessTier: row.access_tier,
    authType: row.auth_type,
    ...(row.official_status !== "official" ? { officialStatus: row.official_status } : {}),
    ...(row.side_effect_class !== "read_only_data" ? { sideEffectClass: row.side_effect_class } : {}),
    verificationStatus: row.verification_status,
    purpose: row.purpose,
    markets: normalizeV4Markets(scope.markets),
    datasetsByTier,
    ...(row.free_tier_limits ? { freeTierLimits: row.free_tier_limits } : {}),
    docsUrl: row.docs_url,
    ...(baseHosts.length > 0 ? { baseHosts } : {}),
    ...(envVars.length > 0 ? { envVars } : {}),
    ...(hasPackages ? { packages: { ...(pip.length > 0 ? { pip } : {}), ...(npm.length > 0 ? { npm } : {}) } } : {}),
    linkedSkillCount: row.linked_skill_count,
    ...(cleanTopSkills.length > 0 ? { topSkills: cleanTopSkills } : {}),
  };
}

export function searchInterfacesForMcp(
  db: DatabaseSync,
  params: { query: string; accessTier?: string; page?: number; limit?: number },
): { total: number; page: number; hasMore: boolean; results: InterfaceMcpItem[] } {
  const page = Math.max(1, Math.min(10, Math.trunc(params.page ?? 1)));
  const limit = Math.max(1, Math.min(20, Math.trunc(params.limit ?? 8)));
  const base = searchInterfaces(db, {
    query: params.query,
    accessTier: params.accessTier,
    page,
    limit,
  });
  if (base.results.length === 0) {
    return { total: base.total, page: base.page, hasMore: base.hasMore, results: [] };
  }
  const ids = base.results.map((r) => r.interfaceId);
  const placeholders = ids.map(() => "?").join(",");
  const rowMap = new Map(
    (
      db
        .prepare(`SELECT * FROM interfaces WHERE interface_id IN (${placeholders})`)
        .all(...ids) as unknown as InterfaceDbRow[]
    ).map((r) => [r.interface_id, r]),
  );
  const items: InterfaceMcpItem[] = [];
  for (const res of base.results) {
    const row = rowMap.get(res.interfaceId);
    if (!row) continue;
    items.push(formatInterfaceForMcp(row, res.topSkills));
  }
  return { total: base.total, page: base.page, hasMore: base.hasMore, results: items };
}

export function getLinkedInterfacesForVersion(db: DatabaseSync, versionId: string): LinkedInterfaceSummary[] {
  if (!hasTable(db, "interfaces") || !hasTable(db, "object_version_interfaces")) return [];
  const rows = db
    .prepare(
      `SELECT i.interface_id, i.name, i.kind, i.access_tier, i.auth_type, i.verification_status,
              i.side_effect_class, i.docs_url, l.requirement, l.observed_version
       FROM object_version_interfaces l
       JOIN interfaces i ON i.interface_id = l.interface_id
       WHERE l.version_id = ?
       ORDER BY CASE WHEN l.requirement = 'required' THEN 0 ELSE 1 END, i.linked_skill_count DESC, i.interface_id ASC`,
    )
    .all(versionId) as {
    interface_id: string;
    name: string;
    kind: string;
    access_tier: string;
    auth_type: string;
    verification_status: string;
    side_effect_class: string;
    docs_url: string;
    requirement: string;
    observed_version: string | null;
  }[];
  return rows.map((r) => ({
    interfaceId: r.interface_id,
    name: r.name,
    kind: r.kind,
    accessTier: r.access_tier,
    authType: r.auth_type,
    verificationStatus: r.verification_status,
    sideEffectClass: r.side_effect_class,
    docsUrl: r.docs_url,
    requirement: r.requirement === "optional" ? "optional" : "required",
    observedVersion: r.observed_version ?? null,
  }));
}

export function buildInterfaceCandidateIndex(entries: readonly InterfaceCatalogEntry[]): InterfaceCandidateIndex {
  const byId = new Map<string, InterfaceCatalogEntry>();
  const hostToId = new Map<string, string>();
  const rootToIds = new Map<string, string[]>();
  const envToId = new Map<string, string>();
  const pipToId = new Map<string, string>();
  const npmToId = new Map<string, string>();
  const mcpToId = new Map<string, string>();
  const aliasToId = new Map<string, string>();

  for (const raw of entries) {
    const e = normalizeInterfaceCatalogEntry(raw);
    byId.set(e.interface_id, e);
    for (const h of e.base_hosts) {
      const hl = h.toLowerCase();
      if (!hostToId.has(hl)) hostToId.set(hl, e.interface_id);
      const rd = getRootDomain(hl);
      if (rd && (EXPLICIT_ALLOW_HOSTS.has(hl) || !EXCLUDED_ROOT_DOMAINS.has(rd))) {
        const list = rootToIds.get(rd) ?? [];
        if (!list.includes(e.interface_id)) {
          list.push(e.interface_id);
          rootToIds.set(rd, list);
        }
      }
    }
    for (const ev of e.env_var_patterns) {
      const eu = ev.toUpperCase();
      if (!NON_DATA_OR_AMBIGUOUS_ENV_VARS.has(eu) && !envToId.has(eu)) {
        envToId.set(eu, e.interface_id);
      }
    }
    for (const p of e.package_names.pip) {
      if (!isSpecificLinkPackage(p)) continue;
      const pl = p.toLowerCase();
      if (!pipToId.has(pl)) pipToId.set(pl, e.interface_id);
    }
    for (const p of e.package_names.npm) {
      if (!isSpecificLinkPackage(p)) continue;
      const pl = p.toLowerCase();
      if (!npmToId.has(pl)) npmToId.set(pl, e.interface_id);
    }
    for (const m of e.mcp_names) {
      if (!isSpecificLinkMcp(m)) continue;
      const ml = m.toLowerCase();
      if (!mcpToId.has(ml)) mcpToId.set(ml, e.interface_id);
    }
    for (const alias of [e.interface_id, e.name, ...e.aliases]) {
      const al = alias.trim().toLowerCase();
      if (al.length >= 4 && !aliasToId.has(al)) {
        aliasToId.set(al, e.interface_id);
      }
    }
  }
  return { byId, hostToId, rootToIds, envToId, pipToId, npmToId, mcpToId, aliasToId };
}

export function loadInterfaceCatalogEntriesFromDb(db: DatabaseSync): InterfaceCatalogEntry[] {
  if (!hasTable(db, "interfaces")) return [];
  const rows = db.prepare("SELECT * FROM interfaces").all() as unknown as InterfaceDbRow[];
  return rows.map((r) => ({
    interface_id: r.interface_id,
    name: r.name,
    provider: r.provider,
    aliases: parseStringArray(r.aliases),
    kind: r.kind as InterfaceKind,
    official_status: r.official_status as InterfaceOfficialStatus,
    side_effect_class: r.side_effect_class as InterfaceSideEffectClass,
    access_tier: r.access_tier as InterfaceAccessTier,
    auth_type: r.auth_type as InterfaceAuthType,
    purpose: r.purpose,
    datasets_by_tier: parseJsonObject<Record<string, string[]>>(r.datasets_by_tier, {}),
    scope: parseJsonObject<InterfaceScope>(r.scope, { markets: ["OTHER"], asset_classes: [] }),
    base_hosts: parseStringArray(r.base_hosts),
    env_var_patterns: parseStringArray(r.env_var_patterns),
    package_names: parseJsonObject<InterfacePackageNames>(r.package_names, { pip: [], npm: [] }),
    mcp_names: parseStringArray(r.mcp_names),
    api_versions: parseJsonObject<InterfaceApiVersion[]>(r.api_versions, []),
    wraps_interface_ids: parseStringArray(r.wraps_interface_ids),
    free_tier_limits: r.free_tier_limits,
    docs_url: r.docs_url,
    discovered_from: r.discovered_from,
    verification_status: r.verification_status as InterfaceVerificationStatus,
    last_verified_at: r.last_verified_at,
  }));
}

export function recallInterfaceCandidates(
  index: InterfaceCandidateIndex,
  signals: SkillLinkSignals,
  maxCandidates = 12,
): RecalledInterfaceCandidate[] {
  const hits = new Map<string, { score: number; matchedBy: Set<string> }>();
  const addHit = (id: string, weight: number, reason: string): void => {
    if (!index.byId.has(id)) return;
    let rec = hits.get(id);
    if (!rec) {
      rec = { score: 0, matchedBy: new Set<string>() };
      hits.set(id, rec);
    }
    rec.score += weight;
    rec.matchedBy.add(reason);
  };

  for (const h of signals.outboundHosts) {
    const hl = h.trim().toLowerCase();
    if (!hl) continue;
    const exact = index.hostToId.get(hl);
    if (exact) {
      addHit(exact, 40, `host:${hl}`);
    } else {
      const rd = getRootDomain(hl);
      for (const rid of index.rootToIds.get(rd) ?? []) {
        addHit(rid, 20, `domain:${rd}`);
      }
    }
  }
  for (const e of [...signals.credentialEnvVars, ...signals.configEnvVars]) {
    const eu = e.trim().toUpperCase();
    const id = index.envToId.get(eu);
    if (id) addHit(id, 35, `env:${eu}`);
  }
  for (const p of signals.pipPackages) {
    const pl = p.trim().toLowerCase();
    const id = index.pipToId.get(pl);
    if (id) addHit(id, 38, `pip:${pl}`);
  }
  for (const p of signals.npmPackages) {
    const pl = p.trim().toLowerCase();
    const id = index.npmToId.get(pl);
    if (id) addHit(id, 38, `npm:${pl}`);
  }
  for (const m of signals.mcpNames) {
    const ml = m.trim().toLowerCase();
    const id = index.mcpToId.get(ml);
    if (id) addHit(id, 35, `mcp:${ml}`);
  }

  const lowerMd = (signals.skillMd ?? "").slice(0, 12000).toLowerCase();
  if (lowerMd && hits.size < maxCandidates) {
    for (const [alias, id] of index.aliasToId.entries()) {
      if (hits.has(id)) continue;
      const isAscii = /^[\x00-\x7F]+$/.test(alias);
      if (isAscii && alias.length < 5) continue;
      if (!lowerMd.includes(alias)) continue;
      if (isAscii) {
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, "i").test(lowerMd)) continue;
      }
      addHit(id, 12, `text:${alias}`);
      if (hits.size >= maxCandidates * 2) break;
    }
  }

  return [...hits.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
    .slice(0, maxCandidates)
    .flatMap(([id, rec]) => {
      const e = index.byId.get(id);
      if (!e) return [];
      return [
        {
          interfaceId: id,
          name: e.name,
          accessTier: e.access_tier,
          sideEffectClass: e.side_effect_class,
          matchedBy: [...rec.matchedBy].slice(0, 3),
        },
      ];
    });
}

function isSkillOwnDataCredential(
  cred: SkillCredentialLike,
  linkedEnvSet: ReadonlySet<string>,
  linkedNameTokens: ReadonlySet<string>,
  linkedProviderLabels: ReadonlySet<string>,
): boolean {
  if (!cred.required) return false;
  if (cred.evidenceSource === "static_only") return false;
  const ev = (cred.envVar ?? "").trim().toUpperCase();
  const provLower = (cred.provider || "").trim().toLowerCase();
  if (ev) {
    if (NON_DATA_SKILL_CRED_RE.test(ev) || NON_DATA_ONLY_ENV_VARS.has(ev)) return false;
    if (linkedEnvSet.has(ev)) return false;
    if (AMBIGUOUS_GENERIC_ENV_VARS.has(ev) && !provLower) return false;
  }
  if (
    provLower &&
    (linkedProviderLabels.has(provLower) || [...linkedNameTokens].some((t) => provLower.includes(t)))
  ) {
    return false;
  }
  if (ev && !AMBIGUOUS_GENERIC_ENV_VARS.has(ev) && [...linkedNameTokens].some((t) => ev.toLowerCase().includes(t))) {
    return false;
  }
  return Boolean(ev || provLower);
}

export function applyInterfaceDependencyRollup(
  input: InterfaceDependencyRollupInput,
): InterfaceDependencyRollupOutput {
  const resolved = input.links
    .map((l) => ({ ...l, iface: input.catalogById.get(l.interfaceId) }))
    .filter((l): l is { interfaceId: string; requirement: "required" | "optional"; observedVersion: string | null; iface: InterfaceCatalogEntry } =>
      Boolean(l.iface),
    );

  if (resolved.length === 0) {
    return {
      accessTier: input.accessTier,
      markets: normalizeV4Markets(input.markets),
      liveTrading: input.liveTrading,
      dataProviders: [...input.dataProviders],
      credentials: [...input.credentials],
      warnings: [...input.warnings],
      liveTradingConflict: false,
      marketConflict: false,
    };
  }

  const requiredLinks = resolved.filter((l) => l.requirement === "required");
  const optionalLinks = resolved.filter((l) => l.requirement !== "required");

  let interfaceTier: InterfaceAccessTier;
  if (input.executionMode === "methodology_guide" && input.dataInput === "none") {
    interfaceTier = "free";
  } else if (requiredLinks.length > 0) {
    const maxRank = Math.max(...requiredLinks.map((l) => INTERFACE_TIER_RANK[l.iface.access_tier]));
    interfaceTier = RANK_TO_TIER[maxRank] ?? "free";
  } else if (input.dataInput === "built_in_fetcher" || input.dataInput === "hybrid") {
    const minRank = Math.min(...optionalLinks.map((l) => INTERFACE_TIER_RANK[l.iface.access_tier]));
    interfaceTier = RANK_TO_TIER[minRank] ?? "free";
  } else {
    interfaceTier = "free";
  }

  const linkedEnvToIface = new Map<string, InterfaceCatalogEntry>();
  const linkedNameTokens = new Set<string>();
  const linkedProviderLabels = new Set<string>();
  const orderedLinks = [...requiredLinks, ...optionalLinks];
  for (const l of orderedLinks) {
    for (const ev of l.iface.env_var_patterns) {
      const eu = ev.toUpperCase();
      if (NON_DATA_OR_AMBIGUOUS_ENV_VARS.has(eu)) continue;
      const prev = linkedEnvToIface.get(eu);
      if (
        !prev ||
        INTERFACE_TIER_RANK[l.iface.access_tier] > INTERFACE_TIER_RANK[prev.access_tier]
      ) {
        linkedEnvToIface.set(eu, l.iface);
      }
    }
    linkedProviderLabels.add(l.iface.name.toLowerCase());
    linkedProviderLabels.add(l.iface.provider.toLowerCase());
    for (const a of l.iface.aliases) linkedProviderLabels.add(a.toLowerCase());
    const idStem = l.iface.interface_id.replace(/(?:-mcp|-api|-sdk|-open|-pro|-trade|-info)$/, "");
    if (idStem.length >= 4) linkedNameTokens.add(idStem.toLowerCase());
  }

  const linkedEnvSet = new Set(linkedEnvToIface.keys());
  let skillOwnPaywallRank = input.hasSkillPaywallGate ? INTERFACE_TIER_RANK.paid : 0;
  for (const c of input.credentials) {
    if (!isSkillOwnDataCredential(c, linkedEnvSet, linkedNameTokens, linkedProviderLabels)) continue;
    const r = Math.max(INTERFACE_TIER_RANK.free_with_key, INTERFACE_TIER_RANK[c.accessTier]);
    if (r > skillOwnPaywallRank) skillOwnPaywallRank = r;
  }
  const finalTierRank = Math.max(INTERFACE_TIER_RANK[interfaceTier], skillOwnPaywallRank);
  const accessTier: InterfaceAccessTier = RANK_TO_TIER[finalTierRank] ?? interfaceTier;

  const dataProviders: string[] = [];
  const seenProv = new Set<string>();
  for (const l of orderedLinks) {
    const key = l.iface.name.toLowerCase();
    if (!seenProv.has(key)) {
      seenProv.add(key);
      dataProviders.push(l.iface.name);
    }
  }
  const unlinkedExtraProviders: string[] = [];
  for (const rawProv of input.dataProviders) {
    const trimmed = rawProv.trim();
    if (!trimmed) continue;
    const pl = trimmed.toLowerCase();
    const isCovered =
      seenProv.has(pl) ||
      linkedProviderLabels.has(pl) ||
      [...linkedNameTokens].some((t) => pl.includes(t));
    if (!isCovered) {
      seenProv.add(pl);
      unlinkedExtraProviders.push(trimmed);
      dataProviders.push(trimmed);
    }
  }

  const allLinkedFree = resolved.every((l) => l.iface.access_tier === "free");
  const credentials: SkillCredentialLike[] = [];
  for (const c of input.credentials) {
    const ev = (c.envVar ?? "").trim().toUpperCase();
    const provLower = (c.provider || "").trim().toLowerCase();
    const isCoveredFreeNoise =
      allLinkedFree &&
      c.evidenceSource === "static_only" &&
      (linkedEnvSet.has(ev) ||
        linkedProviderLabels.has(provLower) ||
        [...linkedNameTokens].some((t) => ev.toLowerCase().includes(t) || provLower.includes(t)) ||
        /(?:UNKNOWN|INVALID|DUMMY|EXAMPLE|TEST|MOCK|PLACEHOLDER|FROM_TOKEN|TO_TOKEN)/.test(ev));
    if (isCoveredFreeNoise) {
      continue;
    }
    const matchedIface = ev ? linkedEnvToIface.get(ev) : undefined;
    if (matchedIface) {
      credentials.push({
        ...c,
        accessTier: matchedIface.access_tier,
      });
    } else {
      credentials.push(c);
    }
  }

  const reqMarketsUnion = normalizeV4Markets(
    (requiredLinks.length > 0 ? requiredLinks : optionalLinks).flatMap((l) => l.iface.scope.markets),
  );
  const rawUnionSet = new Set<string>();
  for (const l of resolved) {
    for (const m of l.iface.scope.markets) {
      if (ALLOWED_MARKETS_SET.has(m)) rawUnionSet.add(m);
    }
  }
  const normalizedAllUnion = normalizeV4Markets([...rawUnionSet]);
  let markets = normalizeV4Markets(input.markets);
  let marketConflict = false;

  if (markets.length === 0 && reqMarketsUnion.length > 0) {
    markets = reqMarketsUnion;
  } else if (markets.length > 0 && rawUnionSet.size > 0 && !rawUnionSet.has("GLOBAL")) {
    const hasOutside = markets.some((m) => !rawUnionSet.has(m));
    if (hasOutside) {
      if (input.dataInput === "built_in_fetcher" && unlinkedExtraProviders.length === 0) {
        const intersect = markets.filter((m) => rawUnionSet.has(m));
        markets = intersect.length > 0 ? intersect : normalizedAllUnion;
      } else {
        marketConflict = true;
      }
    }
  }

  const hasExecOrMutIface = resolved.some(
    (l) => l.iface.side_effect_class === "order_execution" || l.iface.side_effect_class === "account_mutation",
  );
  let liveTrading = input.liveTrading;
  let liveTradingConflict = false;
  if (liveTrading === "live_broker_order" && !hasExecOrMutIface) {
    if (input.executionMode === "methodology_guide" && input.dataInput === "none") {
      liveTrading = "none";
    } else {
      liveTradingConflict = true;
    }
  }

  const ifaceWarnings: string[] = [];
  const ifaceWarnSeen = new Set<string>();
  for (const l of resolved) {
    if (l.iface.verification_status === "l0_unreachable") {
      const code = `upstream_unreachable:${l.interfaceId}`;
      if (!ifaceWarnSeen.has(code)) {
        ifaceWarnSeen.add(code);
        ifaceWarnings.push(code);
      }
    }
    if (l.observedVersion) {
      const verMeta = l.iface.api_versions.find(
        (v) => v.version.toLowerCase() === l.observedVersion?.toLowerCase(),
      );
      if (verMeta && verMeta.status === "deprecated") {
        const code = `deprecated_api_version:${l.interfaceId}@${l.observedVersion}`;
        if (!ifaceWarnSeen.has(code)) {
          ifaceWarnSeen.add(code);
          ifaceWarnings.push(code);
        }
      }
    }
  }
  const baseWarnings = input.warnings.filter(
    (w) => !w.startsWith("upstream_unreachable:") && !w.startsWith("deprecated_api_version:"),
  );
  const warnings = [...new Set([...ifaceWarnings, ...baseWarnings])].slice(0, 8);

  return {
    accessTier,
    markets,
    liveTrading,
    dataProviders: dataProviders.slice(0, 12),
    credentials,
    warnings,
    liveTradingConflict,
    marketConflict,
  };
}

export function recomputeSkillDependenciesInDb(
  db: DatabaseSync,
  opts: { onlyVersionIds?: ReadonlySet<string> } = {},
): {
  processedVersions: number;
  tierUpdated: number;
  providersUpdated: number;
  marketsUpdated: number;
  credentialsUpdated: number;
  liveTradingUpdated: number;
  warningsUpdated: number;
  liveTradingConflicts: number;
  marketConflicts: number;
  mutatedVersionIds: string[];
} {
  if (!hasTable(db, "interfaces") || !hasTable(db, "object_version_interfaces")) {
    return {
      processedVersions: 0,
      tierUpdated: 0,
      providersUpdated: 0,
      marketsUpdated: 0,
      credentialsUpdated: 0,
      liveTradingUpdated: 0,
      warningsUpdated: 0,
      liveTradingConflicts: 0,
      marketConflicts: 0,
      mutatedVersionIds: [],
    };
  }
  const catalogEntries = loadInterfaceCatalogEntriesFromDb(db);
  const catalogById = new Map(catalogEntries.map((e) => [e.interface_id, e]));
  const onlySet = opts.onlyVersionIds;
  const linksByVer = new Map<
    string,
    { interfaceId: string; requirement: "required" | "optional"; observedVersion: string | null }[]
  >();
  for (const row of db
    .prepare("SELECT version_id, interface_id, requirement, observed_version FROM object_version_interfaces")
    .all() as { version_id: string; interface_id: string; requirement: string; observed_version: string | null }[]) {
    if (onlySet && !onlySet.has(row.version_id)) continue;
    const arr = linksByVer.get(row.version_id) ?? [];
    arr.push({
      interfaceId: row.interface_id,
      requirement: row.requirement === "optional" ? "optional" : "required",
      observedVersion: row.observed_version ?? null,
    });
    linksByVer.set(row.version_id, arr);
  }

  const verStmt = db.prepare(
    `SELECT version_id, execution_mode, data_input, access_tier, markets, live_trading,
            data_providers, credentials, warnings, skill_md, file_tree
     FROM object_versions
     WHERE version_id = ?`,
  );
  const updStmt = db.prepare(
    `UPDATE object_versions
     SET access_tier = ?, markets = ?, live_trading = ?, data_providers = ?, credentials = ?, warnings = ?
     WHERE version_id = ?`,
  );

  let processedVersions = 0;
  let tierUpdated = 0;
  let providersUpdated = 0;
  let marketsUpdated = 0;
  let credentialsUpdated = 0;
  let liveTradingUpdated = 0;
  let warningsUpdated = 0;
  let liveTradingConflicts = 0;
  let marketConflicts = 0;
  const mutatedVersionIds: string[] = [];

  for (const [versionId, links] of linksByVer.entries()) {
    const v = verStmt.get(versionId) as
      | {
          version_id: string;
          execution_mode: string;
          data_input: string;
          access_tier: string;
          markets: string;
          live_trading: string;
          data_providers: string;
          credentials: string;
          warnings: string;
          skill_md: string;
          file_tree: string;
        }
      | undefined;
    if (!v) continue;
    processedVersions += 1;

    const curMarkets = parseStringArray(v.markets);
    const curProviders = parseStringArray(v.data_providers);
    const curCreds = parseJsonObject<SkillCredentialLike[]>(v.credentials, []);
    const curWarnings = parseStringArray(v.warnings);
    const curTier: InterfaceAccessTier = ALLOWED_TIERS_SET.has(v.access_tier)
      ? (v.access_tier as InterfaceAccessTier)
      : "free";
    const hasSkillPaywallGate = hasStaticPaywallGateInText(v.skill_md, v.file_tree);

    const rolled = applyInterfaceDependencyRollup({
      executionMode: v.execution_mode,
      dataInput: v.data_input,
      accessTier: curTier,
      hasSkillPaywallGate,
      markets: curMarkets,
      liveTrading: v.live_trading,
      dataProviders: curProviders,
      credentials: curCreds,
      warnings: curWarnings,
      links,
      catalogById,
    });

    if (rolled.liveTradingConflict) liveTradingConflicts += 1;
    if (rolled.marketConflict) marketConflicts += 1;

    const nextMarketsJson = JSON.stringify(rolled.markets);
    const nextProvidersJson = JSON.stringify(rolled.dataProviders);
    const nextCredsJson = JSON.stringify(rolled.credentials);
    const nextWarningsJson = JSON.stringify(rolled.warnings);

    const changed =
      rolled.accessTier !== v.access_tier ||
      nextMarketsJson !== v.markets ||
      rolled.liveTrading !== v.live_trading ||
      nextProvidersJson !== v.data_providers ||
      nextCredsJson !== v.credentials ||
      nextWarningsJson !== v.warnings;

    if (changed) {
      if (rolled.accessTier !== v.access_tier) tierUpdated += 1;
      if (nextProvidersJson !== v.data_providers) providersUpdated += 1;
      if (nextMarketsJson !== v.markets) marketsUpdated += 1;
      if (nextCredsJson !== v.credentials) credentialsUpdated += 1;
      if (rolled.liveTrading !== v.live_trading) liveTradingUpdated += 1;
      if (nextWarningsJson !== v.warnings) warningsUpdated += 1;
      updStmt.run(
        rolled.accessTier,
        nextMarketsJson,
        rolled.liveTrading,
        nextProvidersJson,
        nextCredsJson,
        nextWarningsJson,
        versionId,
      );
      mutatedVersionIds.push(versionId);
    }
  }

  if (!onlySet) {
    const staleWarnRows = db
      .prepare(
        `SELECT version_id, warnings
         FROM object_versions
         WHERE (warnings LIKE '%upstream_unreachable:%' OR warnings LIKE '%deprecated_api_version:%')
           AND NOT EXISTS (
             SELECT 1 FROM object_version_interfaces l WHERE l.version_id = object_versions.version_id
           )`,
      )
      .all() as { version_id: string; warnings: string }[];
    if (staleWarnRows.length > 0) {
      const clearWarnStmt = db.prepare("UPDATE object_versions SET warnings = ? WHERE version_id = ?");
      for (const row of staleWarnRows) {
        const cur = parseStringArray(row.warnings);
        const next = cur.filter(
          (w) => !w.startsWith("upstream_unreachable:") && !w.startsWith("deprecated_api_version:"),
        );
        const nextJson = JSON.stringify(next);
        if (nextJson !== row.warnings) {
          clearWarnStmt.run(nextJson, row.version_id);
          warningsUpdated += 1;
          mutatedVersionIds.push(row.version_id);
        }
      }
    }
  }

  recomputeLinkedSkillCounts(db);
  return {
    processedVersions,
    tierUpdated,
    providersUpdated,
    marketsUpdated,
    credentialsUpdated,
    liveTradingUpdated,
    warningsUpdated,
    liveTradingConflicts,
    marketConflicts,
    mutatedVersionIds,
  };
}

export function inspectInterface(
  db: DatabaseSync,
  interfaceId: string,
  opts: { page?: number; limit?: number } = {},
): InterfaceDetailResult | null {
  if (!hasTable(db, "interfaces")) return null;
  const cleanId = interfaceId.trim().toLowerCase();
  if (!cleanId) return null;

  const row = db
    .prepare("SELECT * FROM interfaces WHERE interface_id = ?")
    .get(cleanId) as unknown as InterfaceDbRow | undefined;
  if (!row) return null;

  const page = Math.max(1, Math.min(500, Math.trunc(opts.page ?? 1)));
  const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));
  const offset = (page - 1) * limit;

  const totalLinked = hasTable(db, "object_version_interfaces")
    ? (db
        .prepare(
          `SELECT count(*) AS c
           FROM object_version_interfaces l
           JOIN objects o ON o.primary_version_id = l.version_id
           JOIN object_versions v ON v.version_id = l.version_id
           WHERE l.interface_id = ?
             AND COALESCE(v.security_status, 'clean') != 'suspicious'
             AND COALESCE(v.implementation_quality, 'no_code') != 'stub_or_mock'`,
        )
        .get(cleanId) as { c: number }).c
    : 0;

  const linkedRows = hasTable(db, "object_version_interfaces")
    ? (db
        .prepare(
          `SELECT o.object_id, l.version_id, o.name, o.summary, v.access_tier, l.requirement, l.observed_version
           FROM object_version_interfaces l
           JOIN objects o ON o.primary_version_id = l.version_id
           JOIN object_versions v ON v.version_id = l.version_id
           WHERE l.interface_id = ?
             AND COALESCE(v.security_status, 'clean') != 'suspicious'
             AND COALESCE(v.implementation_quality, 'no_code') != 'stub_or_mock'
           ORDER BY o.stars DESC, o.downloads DESC, o.object_id ASC
           LIMIT ? OFFSET ?`,
        )
        .all(cleanId, limit, offset) as {
        object_id: string;
        version_id: string;
        name: string;
        summary: string;
        access_tier: string;
        requirement: string;
        observed_version: string | null;
      }[])
    : [];

  const allIfaces = db
    .prepare("SELECT interface_id, name, kind, access_tier, linked_skill_count, wraps_interface_ids FROM interfaces")
    .all() as {
    interface_id: string;
    name: string;
    kind: string;
    access_tier: string;
    linked_skill_count: number;
    wraps_interface_ids: string;
  }[];
  const ifaceMap = new Map(allIfaces.map((x) => [x.interface_id, x]));
  const wrapsIds = parseStringArray(row.wraps_interface_ids);
  const wrappedUpstreams = wrapsIds
    .map((id) => ifaceMap.get(id))
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .map((x) => ({
      interfaceId: x.interface_id,
      name: x.name,
      kind: x.kind,
      accessTier: x.access_tier,
    }));
  const wrappers = allIfaces
    .filter((x) => parseStringArray(x.wraps_interface_ids).includes(cleanId))
    .sort((a, b) => b.linked_skill_count - a.linked_skill_count)
    .map((x) => ({
      interfaceId: x.interface_id,
      name: x.name,
      kind: x.kind,
      accessTier: x.access_tier,
      linkedSkillCount: x.linked_skill_count,
    }));

  const topSkills = linkedRows.slice(0, 3).map((r) => ({
    objectId: r.object_id,
    name: r.name,
    accessTier: r.access_tier,
  }));
  const summary = mapRowToSummary(row, topSkills);
  return {
    ...summary,
    baseHosts: parseStringArray(row.base_hosts),
    envVarPatterns: parseStringArray(row.env_var_patterns),
    packageNames: parseJsonObject<InterfacePackageNames>(row.package_names, { pip: [], npm: [] }),
    mcpNames: parseStringArray(row.mcp_names),
    wrapsInterfaceIds: wrapsIds,
    discoveredFrom: row.discovered_from,
    wrappers,
    wrappedUpstreams,
    linkedSkills: {
      total: totalLinked,
      page,
      limit,
      hasMore: offset + linkedRows.length < totalLinked,
      items: linkedRows.map((r) => ({
        objectId: r.object_id,
        versionId: r.version_id,
        name: r.name,
        summary: r.summary,
        accessTier: r.access_tier,
        requirement: r.requirement,
        observedVersion: r.observed_version,
      })),
    },
  };
}

export function renderInterfaceDetailMarkdown(detail: InterfaceDetailResult): string {
  const lines: string[] = [
    `# ${detail.name} (\`${detail.interfaceId}\`)`,
    `- **Provider**: ${detail.provider} | **Kind**: \`${detail.kind}\` | **Official**: \`${detail.officialStatus}\` | **Side Effects**: \`${detail.sideEffectClass}\``,
    `- **Access Tier**: \`${detail.accessTier}\` | **Auth**: \`${detail.authType}\` | **Verification**: \`${detail.verificationStatus}\` | **Linked Skills**: ${detail.linkedSkillCount}`,
    `- **Markets**: ${detail.markets.join(", ") || "OTHER"} | **Asset Classes**: ${detail.assetClasses.join(", ") || "none"}`,
    `- **Purpose**: ${detail.purpose}`,
  ];
  if (detail.freeTierLimits) lines.push(`- **Access & Limits**: ${detail.freeTierLimits}`);
  if (detail.docsUrl) lines.push(`- **Docs**: ${detail.docsUrl}`);
  if (detail.aliases.length > 0) lines.push(`- **Aliases**: ${detail.aliases.join(", ")}`);
  if (detail.baseHosts.length > 0) lines.push(`- **Hosts**: ${detail.baseHosts.map((h) => `\`${h}\``).join(", ")}`);
  if (detail.envVarPatterns.length > 0) {
    lines.push(`- **Env Vars**: ${detail.envVarPatterns.map((e) => `\`${e}\``).join(", ")}`);
  }
  if (detail.packageNames.pip.length > 0 || detail.packageNames.npm.length > 0) {
    const pkgs = [
      ...detail.packageNames.pip.map((p) => `pip:${p}`),
      ...detail.packageNames.npm.map((p) => `npm:${p}`),
    ];
    lines.push(`- **Packages**: ${pkgs.map((p) => `\`${p}\``).join(", ")}`);
  }
  if (detail.mcpNames.length > 0) {
    lines.push(`- **MCP Names**: ${detail.mcpNames.map((m) => `\`${m}\``).join(", ")}`);
  }
  const tierEntries = Object.entries(detail.datasetsByTier);
  if (tierEntries.length > 0) {
    lines.push(
      `- **Datasets by Tier**: ${tierEntries.map(([t, tags]) => `${t}=[${tags.join(", ")}]`).join("; ")}`,
    );
  }
  if (detail.apiVersions.length > 0) {
    lines.push(
      `- **API Versions**: ${detail.apiVersions.map((v) => `${v.version} (${v.status}, \`${v.pathPrefix}\`)`).join("; ")}`,
    );
  }
  if (detail.wrappers.length > 0) {
    lines.push(
      `- **Compatible Wrappers**: ${detail.wrappers.map((w) => `\`${w.interfaceId}\` (${w.kind}, ${w.accessTier}, ${w.linkedSkillCount} skills)`).join(", ")}`,
    );
  }
  if (detail.wrappedUpstreams.length > 0) {
    lines.push(
      `- **Wraps Upstreams**: ${detail.wrappedUpstreams.map((u) => `\`${u.interfaceId}\` (${u.kind}, ${u.accessTier})`).join(", ")}`,
    );
  }
  if (detail.linkedSkills.items.length > 0) {
    lines.push("");
    lines.push(
      `## Linked Skills (page ${detail.linkedSkills.page}, showing ${detail.linkedSkills.items.length} of ${detail.linkedSkills.total})`,
    );
    for (const s of detail.linkedSkills.items) {
      const verTag = s.observedVersion ? `, api@${s.observedVersion}` : "";
      lines.push(
        `- \`${s.objectId}\` **${s.name}** (${s.accessTier}, ${s.requirement}${verTag}) — ${s.summary}`,
      );
    }
  }
  return lines.join("\n");
}

export function auditInterfaceCatalogDb(db: DatabaseSync): InterfaceAuditCheck[] {
  if (!hasTable(db, "interfaces")) return [];
  const rows = db.prepare("SELECT * FROM interfaces").all() as unknown as InterfaceDbRow[];
  const idSet = new Set(rows.map((r) => r.interface_id));

  const badId: Record<string, unknown>[] = [];
  const invalidEnums: Record<string, unknown>[] = [];
  const horizConflicts: Record<string, unknown>[] = [];
  const statusTierConflicts: Record<string, unknown>[] = [];
  const hostOverlaps: Record<string, unknown>[] = [];
  const noisyHosts: Record<string, unknown>[] = [];
  const cjkCoreFields: Record<string, unknown>[] = [];
  const badDocsUrl: Record<string, unknown>[] = [];
  const noisyMcpNames: Record<string, unknown>[] = [];
  const badPathPrefix: Record<string, unknown>[] = [];
  const datasetsTierMismatch: Record<string, unknown>[] = [];
  const zombieRows: Record<string, unknown>[] = [];
  const linkedCountDrift: Record<string, unknown>[] = [];

  const claimedHosts = new Map<string, string>();
  const actualCounts = new Map<string, number>();
  if (hasTable(db, "object_version_interfaces")) {
    const cntRows = db
      .prepare(
        `SELECT l.interface_id, count(*) AS cnt
         FROM object_version_interfaces l
         JOIN objects o ON o.primary_version_id = l.version_id
         JOIN object_versions v ON v.version_id = l.version_id
         WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
           AND COALESCE(v.implementation_quality, 'no_code') != 'stub_or_mock'
         GROUP BY l.interface_id`,
      )
      .all() as { interface_id: string; cnt: number }[];
    for (const c of cntRows) actualCounts.set(c.interface_id, c.cnt);
  }

  for (const r of rows) {
    if (!isCanonicalInterfaceId(r.interface_id)) {
      badId.push({ interface_id: r.interface_id });
    }
    let scopeValidJson = true;
    let dtValidJson = true;
    let scope: InterfaceScope = { markets: [], asset_classes: [] };
    let dt: Record<string, string[]> = {};
    try {
      const parsedScope = JSON.parse(r.scope) as unknown;
      if (!parsedScope || typeof parsedScope !== "object" || Array.isArray(parsedScope)) scopeValidJson = false;
      else scope = parsedScope as InterfaceScope;
    } catch {
      scopeValidJson = false;
    }
    try {
      const parsedDt = JSON.parse(r.datasets_by_tier) as unknown;
      if (!parsedDt || typeof parsedDt !== "object" || Array.isArray(parsedDt)) dtValidJson = false;
      else dt = parsedDt as Record<string, string[]>;
    } catch {
      dtValidJson = false;
    }
    const validTopEnums =
      ALLOWED_KINDS_SET.has(r.kind) &&
      ALLOWED_OFFICIAL_SET.has(r.official_status) &&
      ALLOWED_SIDE_EFFECT_SET.has(r.side_effect_class) &&
      ALLOWED_TIERS_SET.has(r.access_tier) &&
      ALLOWED_AUTH_SET.has(r.auth_type) &&
      ALLOWED_VERIFICATION_SET.has(r.verification_status);
    const validMarkets =
      scopeValidJson &&
      Array.isArray(scope.markets) &&
      scope.markets.length > 0 &&
      !(scope.markets.includes("GLOBAL") && scope.markets.length > 1) &&
      scope.markets.every((m) => ALLOWED_MARKETS_SET.has(m));
    const validAssets =
      scopeValidJson &&
      Array.isArray(scope.asset_classes) &&
      scope.asset_classes.every((a) => ALLOWED_ASSETS_SET.has(a));
    const validDatasets =
      dtValidJson &&
      Object.entries(dt).every(
        ([tier, tags]) =>
          ALLOWED_TIERS_SET.has(tier) &&
          Array.isArray(tags) &&
          tags.every((t) => ALLOWED_DATASETS_SET.has(t)),
      );
    if (!validTopEnums || !validMarkets || !validAssets || !validDatasets) {
      invalidEnums.push({ interface_id: r.interface_id, kind: r.kind, access_tier: r.access_tier, scope: r.scope });
    }

    if (
      (r.access_tier === "free" && r.auth_type !== "none" && r.auth_type !== "user_agent_header") ||
      (r.access_tier !== "free" && (r.auth_type === "none" || r.auth_type === "user_agent_header"))
    ) {
      horizConflicts.push({ interface_id: r.interface_id, access_tier: r.access_tier, auth_type: r.auth_type });
    }

    if (r.verification_status === "l3_live_verified" && r.access_tier !== "free") {
      statusTierConflicts.push({
        interface_id: r.interface_id,
        access_tier: r.access_tier,
        verification_status: r.verification_status,
      });
    }

    const dtKeys = Object.keys(dt);
    if (
      (r.access_tier === "paid" && dtKeys.some((k) => k !== "paid")) ||
      (r.access_tier === "free" && dtKeys.some((k) => k !== "free")) ||
      (r.access_tier === "free_with_key" && dtKeys.includes("paid"))
    ) {
      datasetsTierMismatch.push({ interface_id: r.interface_id, access_tier: r.access_tier, dtKeys });
    }

    if (/[^\x00-\x7F]/.test(`${r.name}${r.provider}${r.purpose}${r.free_tier_limits}`)) {
      cjkCoreFields.push({ interface_id: r.interface_id, name: r.name });
    }

    const docsTrim = r.docs_url.trim();
    if (!isValidHttpDocsUrl(docsTrim)) {
      badDocsUrl.push({ interface_id: r.interface_id, docs_url: docsTrim });
    }

    const badMcps = parseStringArray(r.mcp_names).filter(
      (m) => m.length <= 2 || NOISY_MCP_WORDS.has(m.toLowerCase()),
    );
    if (badMcps.length > 0) {
      noisyMcpNames.push({ interface_id: r.interface_id, mcp_names: badMcps });
    }

    const hosts = parseStringArray(r.base_hosts);
    const pkgs = parseJsonObject<InterfacePackageNames>(r.package_names, { pip: [], npm: [] });
    if (
      ((r.kind === "rest_api" || r.kind === "web_portal") && hosts.length === 0) ||
      (r.kind === "sdk_wrapper" && pkgs.pip.length === 0 && pkgs.npm.length === 0)
    ) {
      zombieRows.push({ interface_id: r.interface_id, kind: r.kind });
    }

    for (const h of hosts) {
      const hl = h.toLowerCase();
      const rd = getRootDomain(hl);
      if (EXCLUDED_ROOT_DOMAINS.has(rd) && !EXPLICIT_ALLOW_HOSTS.has(hl)) {
        noisyHosts.push({ interface_id: r.interface_id, host: hl });
      }
      const owner = claimedHosts.get(hl);
      if (owner && owner !== r.interface_id) {
        hostOverlaps.push({ host: hl, a: owner, b: r.interface_id });
      } else {
        claimedHosts.set(hl, r.interface_id);
      }
    }

    for (const v of parseJsonObject<InterfaceApiVersion[]>(r.api_versions, [])) {
      if (!v.path_prefix || v.path_prefix.startsWith("^")) {
        badPathPrefix.push({ interface_id: r.interface_id, version: v.version, path_prefix: v.path_prefix });
      }
    }

    const actual = actualCounts.get(r.interface_id) ?? 0;
    if (r.linked_skill_count !== actual) {
      linkedCountDrift.push({ interface_id: r.interface_id, stored: r.linked_skill_count, actual });
    }
  }

  const danglingLinks: Record<string, unknown>[] = [];
  if (hasTable(db, "object_version_interfaces")) {
    const linkRows = db
      .prepare("SELECT version_id, interface_id FROM object_version_interfaces")
      .all() as { version_id: string; interface_id: string }[];
    const validVersions = new Set(
      (db.prepare("SELECT version_id FROM object_versions").all() as { version_id: string }[]).map(
        (v) => v.version_id,
      ),
    );
    for (const l of linkRows) {
      if (!idSet.has(l.interface_id) || !validVersions.has(l.version_id)) {
        danglingLinks.push(l);
      }
    }
  }

  return [
    { id: "interface_bad_id", severity: "error", count: badId.length, samples: badId.slice(0, 5) },
    { id: "interface_invalid_enum", severity: "error", count: invalidEnums.length, samples: invalidEnums.slice(0, 5) },
    { id: "interface_tier_auth_conflict", severity: "error", count: horizConflicts.length, samples: horizConflicts.slice(0, 5) },
    { id: "interface_status_tier_conflict", severity: "error", count: statusTierConflicts.length, samples: statusTierConflicts.slice(0, 5) },
    { id: "interface_host_overlap", severity: "error", count: hostOverlaps.length, samples: hostOverlaps.slice(0, 5) },
    { id: "interface_noisy_host", severity: "error", count: noisyHosts.length, samples: noisyHosts.slice(0, 5) },
    { id: "interface_cjk_core_fields", severity: "error", count: cjkCoreFields.length, samples: cjkCoreFields.slice(0, 5) },
    { id: "interface_bad_docs_url", severity: "error", count: badDocsUrl.length, samples: badDocsUrl.slice(0, 5) },
    { id: "interface_noisy_mcp_names", severity: "error", count: noisyMcpNames.length, samples: noisyMcpNames.slice(0, 5) },
    { id: "interface_bad_path_prefix", severity: "error", count: badPathPrefix.length, samples: badPathPrefix.slice(0, 5) },
    { id: "interface_datasets_tier_mismatch", severity: "error", count: datasetsTierMismatch.length, samples: datasetsTierMismatch.slice(0, 5) },
    { id: "interface_zombie_rows", severity: "error", count: zombieRows.length, samples: zombieRows.slice(0, 5) },
    { id: "interface_dangling_links", severity: "error", count: danglingLinks.length, samples: danglingLinks.slice(0, 5) },
    { id: "interface_linked_count_drift", severity: "error", count: linkedCountDrift.length, samples: linkedCountDrift.slice(0, 5) },
  ];
}

export interface InterfaceStateSnapshotEntry {
  verificationStatus: string;
  accessTier: string;
  officialStatus: string;
  linkedSkillCount: number;
}

export interface InterfaceStatusChangeEntry {
  interfaceId: string;
  field: "verificationStatus" | "accessTier" | "officialStatus";
  before: string;
  after: string;
}

export interface InterfaceLinkedSkillDeltaEntry {
  interfaceId: string;
  before: number;
  after: number;
  delta: number;
}

export interface InterfaceStateDelta {
  beforeCount: number;
  afterCount: number;
  addedCount: number;
  removedCount: number;
  addedIds: string[];
  removedIds: string[];
  statusChangedCount: number;
  statusChanges: InterfaceStatusChangeEntry[];
  linkedSkillChangesCount: number;
  netLinkedSkillDelta: number;
  topLinkedSkillDeltas: InterfaceLinkedSkillDeltaEntry[];
}

export function snapshotInterfacesState(db: DatabaseSync): Map<string, InterfaceStateSnapshotEntry> {
  const out = new Map<string, InterfaceStateSnapshotEntry>();
  if (!hasTable(db, "interfaces")) return out;
  const rows = db
    .prepare(
      "SELECT interface_id, verification_status, access_tier, official_status, linked_skill_count FROM interfaces",
    )
    .all() as {
    interface_id: string;
    verification_status: string;
    access_tier: string;
    official_status: string;
    linked_skill_count: number;
  }[];
  for (const r of rows) {
    out.set(r.interface_id, {
      verificationStatus: r.verification_status,
      accessTier: r.access_tier,
      officialStatus: r.official_status,
      linkedSkillCount: r.linked_skill_count,
    });
  }
  return out;
}

export function diffInterfacesState(
  before: ReadonlyMap<string, InterfaceStateSnapshotEntry>,
  after: ReadonlyMap<string, InterfaceStateSnapshotEntry>,
): InterfaceStateDelta {
  const addedIds: string[] = [];
  const removedIds: string[] = [];
  const statusChanges: InterfaceStatusChangeEntry[] = [];
  const linkedDeltas: InterfaceLinkedSkillDeltaEntry[] = [];
  let netLinkedSkillDelta = 0;

  for (const [id, cur] of after) {
    const prev = before.get(id);
    if (!prev) {
      addedIds.push(id);
      if (cur.linkedSkillCount !== 0) {
        netLinkedSkillDelta += cur.linkedSkillCount;
        linkedDeltas.push({ interfaceId: id, before: 0, after: cur.linkedSkillCount, delta: cur.linkedSkillCount });
      }
      continue;
    }
    if (prev.verificationStatus !== cur.verificationStatus) {
      statusChanges.push({
        interfaceId: id,
        field: "verificationStatus",
        before: prev.verificationStatus,
        after: cur.verificationStatus,
      });
    }
    if (prev.accessTier !== cur.accessTier) {
      statusChanges.push({
        interfaceId: id,
        field: "accessTier",
        before: prev.accessTier,
        after: cur.accessTier,
      });
    }
    if (prev.officialStatus !== cur.officialStatus) {
      statusChanges.push({
        interfaceId: id,
        field: "officialStatus",
        before: prev.officialStatus,
        after: cur.officialStatus,
      });
    }
    const d = cur.linkedSkillCount - prev.linkedSkillCount;
    if (d !== 0) {
      netLinkedSkillDelta += d;
      linkedDeltas.push({ interfaceId: id, before: prev.linkedSkillCount, after: cur.linkedSkillCount, delta: d });
    }
  }

  for (const [id, prev] of before) {
    if (!after.has(id)) {
      removedIds.push(id);
      if (prev.linkedSkillCount !== 0) {
        netLinkedSkillDelta -= prev.linkedSkillCount;
        linkedDeltas.push({ interfaceId: id, before: prev.linkedSkillCount, after: 0, delta: -prev.linkedSkillCount });
      }
    }
  }

  addedIds.sort();
  removedIds.sort();
  statusChanges.sort((a, b) => a.interfaceId.localeCompare(b.interfaceId) || a.field.localeCompare(b.field));
  linkedDeltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.interfaceId.localeCompare(b.interfaceId));

  return {
    beforeCount: before.size,
    afterCount: after.size,
    addedCount: addedIds.length,
    removedCount: removedIds.length,
    addedIds: addedIds.slice(0, 20),
    removedIds: removedIds.slice(0, 20),
    statusChangedCount: statusChanges.length,
    statusChanges: statusChanges.slice(0, 30),
    linkedSkillChangesCount: linkedDeltas.length,
    netLinkedSkillDelta,
    topLinkedSkillDeltas: linkedDeltas.slice(0, 15),
  };
}

export function formatInterfaceDeltaLogLine(delta: InterfaceStateDelta): string {
  const netSign = delta.netLinkedSkillDelta >= 0 ? "+" : "";
  const parts = [
    `[daily-v4] Interfaces delta: ${delta.beforeCount} -> ${delta.afterCount}`,
    `(+${delta.addedCount} added, -${delta.removedCount} removed, ${delta.statusChangedCount} status changes, ${delta.linkedSkillChangesCount} skill-link changes, ${netSign}${delta.netLinkedSkillDelta} net links)`,
  ];
  if (delta.addedIds.length > 0) parts.push(`added=[${delta.addedIds.join(",")}]`);
  if (delta.removedIds.length > 0) parts.push(`removed=[${delta.removedIds.join(",")}]`);
  if (delta.statusChanges.length > 0) {
    parts.push(
      `status=[${delta.statusChanges
        .slice(0, 10)
        .map((s) => `${s.interfaceId}:${s.field}:${s.before}->${s.after}`)
        .join(",")}]`,
    );
  }
  if (delta.topLinkedSkillDeltas.length > 0) {
    parts.push(
      `topLinks=[${delta.topLinkedSkillDeltas
        .slice(0, 8)
        .map((l) => `${l.interfaceId}:${l.delta >= 0 ? "+" : ""}${l.delta}`)
        .join(",")}]`,
    );
  }
  return parts.join(" ");
}
