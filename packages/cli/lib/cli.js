import { readFileSync } from "node:fs";

const PKG = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

export const CLI_VERSION = String(PKG.version || "0.1.0");
export const DEFAULT_API_BASE = "https://skillplexity.com";
export const REQUEST_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

const VALID_MARKETS = new Set(["CN_A", "HK", "US", "JP", "EU", "UK", "CA", "GLOBAL", "OTHER"]);
const VALID_ASSETS = new Set([
  "stock",
  "fund_etf",
  "reit",
  "bond",
  "option",
  "futures",
  "commodity",
  "crypto",
  "fx",
  "macro",
]);
const VALID_EXECUTION_MODES = new Set(["runnable_script", "api_or_cli_guide", "methodology_guide"]);
const VALID_PHILOSOPHIES = new Set([
  "value",
  "growth",
  "indexing",
  "quantitative",
  "arbitrage",
  "market-timing",
  "charting",
  "information",
  "alternatives",
  "Neutral",
]);
const VALID_ACCESS_TIERS = new Set(["free", "free_with_key", "freemium", "paid"]);
const VALID_LANGUAGES = new Set(["en", "zh", "es", "fr", "ja", "ko", "other"]);
const VALID_UPDATED = new Set(["1d", "7d", "30d", "90d"]);
const VALID_SORTS = new Set(["downloads", "recent"]);

const SAFE_OBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{1,159}$/;
const SAFE_VERSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{1,159}$/;
const SAFE_VERSION_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SAFE_SKILL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_SKILLHUB_NS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RAW_SKILLHUB_PAGE_RE = /^https:\/\/(?:www\.)?skillhub\.cn(\/[^?#]*)$/i;
const RAW_SKILLHUB_API_RE = /^https:\/\/api\.skillhub\.cn(\/[^?#]*)$/i;
const SAFE_GH_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_HANDLE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_MS_OWNER_RE = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GH_SHA_RE = /^[0-9a-f]{40}$/i;
const HOSTILE_URL_RE = /[\u0000-\u001f\u007f\s;&|`$<>(){}'"!\\*?[\]]|%(?:2e|2f|5c|00)/i;
const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;
const CTRL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

export class CliRuntimeError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliRuntimeError";
  }
}

export function sanitizeTerminalText(value, maxLen = 0) {
  const raw = String(value ?? "");
  const clean = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r?\n|\t/g, " ")
    .replace(CTRL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (maxLen > 3 && clean.length > maxLen) {
    return `${clean.slice(0, maxLen - 3)}...`;
  }
  return clean;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function validateApiBaseUrl(rawBase) {
  const input = String(rawBase || DEFAULT_API_BASE).trim();
  if (!input) {
    throw new CliUsageError("API base URL must not be empty.");
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new CliUsageError(`Invalid API base URL: ${sanitizeTerminalText(input, 120)}`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new CliUsageError("API base URL must use https:// (or http://localhost / http://127.0.0.1 for local testing).");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CliUsageError("API base URL must not contain credentials, query parameters, or fragments.");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

function validateRedirectTarget(currentUrl, locationHeader) {
  let target;
  try {
    target = new URL(locationHeader, currentUrl);
  } catch {
    throw new CliRuntimeError("API returned an invalid redirect Location header.");
  }
  if (target.protocol !== "https:" && !(target.protocol === "http:" && isLoopbackHost(target.hostname))) {
    throw new CliRuntimeError("Blocked insecure redirect to non-HTTPS destination.");
  }
  if (target.username || target.password) {
    throw new CliRuntimeError("Blocked redirect containing embedded credentials.");
  }
  const current = new URL(currentUrl);
  if (current.protocol === "https:" && target.protocol !== "https:") {
    throw new CliRuntimeError("Blocked HTTPS-to-HTTP redirect downgrade.");
  }
  return target.toString();
}

export function quoteShellArg(token) {
  const s = String(token ?? "");
  if (/^[A-Za-z0-9_./:@+=-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function formatArgv(argv) {
  return (argv || []).map(quoteShellArg).join(" ");
}

function safeDecodeSeg(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function selectSourcesForVersion(sources, activeVersionId, explicitVersion = false) {
  const all = Array.isArray(sources) ? sources : [];
  if (!activeVersionId) return all;
  const exact = all.filter((s) => s?.versionId === activeVersionId);
  if (explicitVersion) return exact;
  if (exact.length > 0) return exact;
  return all.filter((s) => !s?.versionId);
}

function readSafeRawUrl(value) {
  if (typeof value !== "string" || value.length === 0 || HOSTILE_URL_RE.test(value)) {
    return null;
  }
  const schemeEnd = value.indexOf("://");
  if (schemeEnd > 0) {
    const pathStart = value.indexOf("/", schemeEnd + 3);
    if (
      pathStart >= 0 &&
      value
        .slice(pathStart)
        .split(/[?#]/)[0]
        .split("/")
        .some((seg) => seg === "." || seg === "..")
    ) {
      return null;
    }
  }
  return value;
}

function extractSkillHubPair(value) {
  const rawUrl = readSafeRawUrl(value);
  if (!rawUrl) return null;
  let ns = null;
  let slug = null;
  const pageMatch = RAW_SKILLHUB_PAGE_RE.exec(rawUrl);
  if (pageMatch) {
    const rawParts = pageMatch[1].split("/").filter(Boolean);
    if (rawParts.length !== 3 || rawParts[0].toLowerCase() !== "skills") return null;
    ns = rawParts[1];
    slug = rawParts[2];
  } else {
    const apiMatch = RAW_SKILLHUB_API_RE.exec(rawUrl);
    if (!apiMatch) return null;
    const rawParts = apiMatch[1].split("/").filter(Boolean);
    if (rawParts.length !== 2) return null;
    const nsLower = rawParts[0].toLowerCase();
    if (nsLower === "api" || nsLower === "skills") return null;
    ns = rawParts[0];
    slug = rawParts[1];
  }
  if (!SAFE_SKILLHUB_NS_RE.test(ns) || !SAFE_SKILL_TOKEN_RE.test(slug) || slug.includes("..")) {
    return null;
  }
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

export function buildSourceInstallOptions(sources, frontmatterName, versionOpts = {}) {
  const explicitVersion = Boolean(versionOpts?.explicitVersion);
  const rawVersionLabel = String(versionOpts?.versionLabel || "").trim();
  const safeVersionLabel =
    rawVersionLabel && SAFE_VERSION_LABEL_RE.test(rawVersionLabel) ? rawVersionLabel : null;
  const safeSkillName =
    frontmatterName && SAFE_SKILL_TOKEN_RE.test(String(frontmatterName).trim())
      ? String(frontmatterName).trim()
      : null;
  const ambiguitySources = Array.isArray(versionOpts?.allSources) ? versionOpts.allSources : (sources || []);
  const skillhubPublishersBySlug = new Map();
  for (const item of ambiguitySources) {
    const pair = extractSkillHubPair(item?.url);
    if (!pair) continue;
    const slugKey = pair.slug.toLowerCase();
    const set = skillhubPublishersBySlug.get(slugKey) || new Set();
    set.add(pair.baseNs.toLowerCase());
    skillhubPublishersBySlug.set(slugKey, set);
  }
  const activeNamespacedSlugs = new Set();
  for (const item of sources || []) {
    const pair = extractSkillHubPair(item?.url);
    if (pair) activeNamespacedSlugs.add(pair.slug.toLowerCase());
  }
  const options = [];
  const seenCmd = new Set();
  const skillhubByKey = new Map();

  for (const item of sources || []) {
    const rawUrl = readSafeRawUrl(item?.url);
    if (!rawUrl) continue;
    let u;
    try {
      u = new URL(rawUrl);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || (u.port && u.port !== "443") || u.username || u.password || u.search || u.hash) {
      continue;
    }
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.some((p) => p === "." || p === "..")) continue;

    if (host === "github.com" || host === "www.github.com") {
      if (parts.length < 2) continue;
      const owner = parts[0];
      const repo = parts[1];
      if (!SAFE_HANDLE_TOKEN_RE.test(owner) || !SAFE_GH_REPO_RE.test(repo) || repo === "." || repo === "..") continue;
      let ref = null;
      let dirParts = [];
      if (parts[2] === "blob" && parts.length >= 5) {
        ref = parts[3];
        if (!SAFE_SKILL_TOKEN_RE.test(ref)) continue;
        dirParts = parts.slice(4, -1);
      } else if (parts[2] === "tree" && parts.length >= 4) {
        ref = parts[3];
        if (!SAFE_SKILL_TOKEN_RE.test(ref)) continue;
        dirParts = parts.slice(4);
      } else if (parts.length > 2) {
        continue;
      }
      const pinned = Boolean(ref && GH_SHA_RE.test(ref));
      if (explicitVersion && !pinned) continue;
      const cleanDir = dirParts.map((seg) =>
        encodeURIComponent(safeDecodeSeg(seg)).replace(/[()[\]]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`),
      );
      const treeUrl = ref
        ? `https://github.com/${owner}/${repo}/tree/${ref}${cleanDir.length ? `/${cleanDir.join("/")}` : ""}`
        : `https://github.com/${owner}/${repo}`;
      const argv = ["npx", "skills", "add", treeUrl];
      if (safeSkillName) argv.push("--skill", safeSkillName);
      const command = formatArgv(argv);
      if (seenCmd.has(command)) continue;
      seenCmd.add(command);
      options.push({
        rank: pinned ? 0 : 4,
        platform: String(item.platform || "github").toLowerCase(),
        isGitHub: true,
        label: `GitHub @${owner}/${repo}`,
        publisher: owner,
        pinned,
        command,
        sourceUrl: rawUrl,
      });
      continue;
    }

    if (host === "clawhub.ai" || host === "www.clawhub.ai") {
      let owner = null;
      let slug = null;
      if (parts.length === 2) {
        [owner, slug] = parts.map(safeDecodeSeg);
      } else if (parts.length === 3 && parts[1].toLowerCase() === "skills") {
        owner = safeDecodeSeg(parts[0]);
        slug = safeDecodeSeg(parts[2]);
      }
      if (!owner || !slug) continue;
      const ownerLow = owner.toLowerCase();
      if (ownerLow === "skills" || ownerLow === "unknown") continue;
      if (!SAFE_HANDLE_TOKEN_RE.test(owner) || !SAFE_SKILL_TOKEN_RE.test(slug)) continue;
      if (explicitVersion && !safeVersionLabel) continue;
      const argv = ["openclaw", "skills", "install", `@${owner}/${slug}`];
      const pinned = Boolean(explicitVersion && safeVersionLabel);
      if (pinned) argv.push("--version", safeVersionLabel);
      const command = formatArgv(argv);
      if (seenCmd.has(command)) continue;
      seenCmd.add(command);
      options.push({
        rank: 1,
        platform: "clawhub",
        label: `ClawHub @${owner}/${slug}`,
        publisher: owner,
        pinned,
        command,
        sourceUrl: `https://clawhub.ai/${owner}/${slug}`,
      });
      continue;
    }

    if (explicitVersion) continue;

    if (host === "skillhub.cn" || host === "www.skillhub.cn" || host === "api.skillhub.cn") {
      const pair = extractSkillHubPair(rawUrl);
      let ns = pair ? pair.ns : null;
      let slug = pair ? pair.slug : null;
      if (!pair) {
        const pageMatch = RAW_SKILLHUB_PAGE_RE.exec(rawUrl);
        if (!pageMatch) continue;
        const rawParts = pageMatch[1].split("/").filter(Boolean);
        if (rawParts.some((seg) => seg === "." || seg === "..")) continue;
        if (rawParts.length !== 2 || rawParts[0].toLowerCase() !== "skills") continue;
        slug = rawParts[1];
        if (!slug || !SAFE_SKILL_TOKEN_RE.test(slug) || slug.includes("..")) continue;
      }
      const slugKey = slug.toLowerCase();
      const isAmbiguous = (skillhubPublishersBySlug.get(slugKey)?.size || 0) > 1;
      if (!pair && !isAmbiguous && activeNamespacedSlugs.has(slugKey)) continue;
      const shKey = pair ? `pair:${pair.baseNs.toLowerCase()}/${slugKey}` : `legacy:${slugKey}`;
      const existingIdx = skillhubByKey.get(shKey);
      if (existingIdx !== undefined) {
        if (pair && pair.isClawhubPrefixed) {
          const prevPair = extractSkillHubPair(options[existingIdx].sourceUrl || "");
          if (prevPair && !prevPair.isClawhubPrefixed) {
            options[existingIdx].label = `SkillHub @${pair.ns}/${pair.slug}`;
            options[existingIdx].publisher = pair.ns;
            options[existingIdx].sourceUrl = pair.canonicalUrl;
          }
        }
        continue;
      }
      skillhubByKey.set(shKey, options.length);
      options.push({
        rank: isAmbiguous ? 5 : 2,
        platform: "skillhub",
        label: ns ? `SkillHub @${ns}/${slug}` : `SkillHub ${slug}`,
        publisher: ns || item.publisher || null,
        pinned: false,
        command: isAmbiguous ? null : formatArgv(["skillhub", "install", slug, "--dir", "YOUR_SKILLS_DIR"]),
        sourceUrl: pair ? pair.canonicalUrl : `https://skillhub.cn/skills/${slug}`,
      });
      continue;
    }

    if (host === "modelscope.cn" || host === "www.modelscope.cn") {
      if (parts.length !== 3 || parts[0].toLowerCase() !== "skills") continue;
      const owner = safeDecodeSeg(parts[1]);
      const slug = safeDecodeSeg(parts[2]);
      if (!SAFE_MS_OWNER_RE.test(owner) || !SAFE_SKILL_TOKEN_RE.test(slug)) continue;
      const command = formatArgv(["modelscope", "skills", "add", `${owner}/${slug}`]);
      if (seenCmd.has(command)) continue;
      seenCmd.add(command);
      options.push({
        rank: 3,
        platform: "modelscope",
        label: `ModelScope ${owner}/${slug}`,
        publisher: owner.replace(/^@/, ""),
        pinned: false,
        command,
        sourceUrl: rawUrl,
      });
    }
  }

  const BENCHMARK_MIRROR_RE =
    /(?:^|\/)(?:malskillbench[^/]*|continual-skill-bench[^/]*|prompthound)(?:\/|$)|\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*(?:dataset|datasets|benchmarks?)\/(?:skills|benign|malicious|case_\d+)\//i;
  const AGGREGATOR_OR_BACKUP_MIRROR_RE =
    /github\.com\/[^/]+\/(?:agent-skills-mirror|awesome-skill-forge|skill-library-mcp|workbuddy-skills|workbuddyskills|doubao-workbuddy[^/]*|https-github\.com-[^/]+|agentic-awesome-skills[^/]*|antigravity-awesome-skills[^/]*|awesome-omni-skills|awesome-agent-skills[^/]*|awesome-openclaw-skills|awesome-ai-agent-skills|openclaw-awesome-skills|awesome-skills|openclaw-skills-marketplace|claude-skill-directory|claude-skills-collection|skills_collection|skillsbank|skillbank|skillsh-scraper|vibe-skills|awesome-skills-cn|hedgehog-skills|[a-z0-9._-]+-(?:bak\d*|backup))(?:\/|$)|github\.com\/aiskillstore\/marketplace(?:\/|$)/i;
  const STRUCTURAL_MIRROR_PATH_RE =
    /\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*(?:mirrors?|backups?|_archived|archived[_-]skills|used-archive|perturbed)\//i;
  const INSTALLED_COPY_DIR_RE =
    /\/(?:tree|blob)\/[^/]+\/(?:[^/]+\/)*\.(?:agents|claude|cursor|windsurf|codex|hermes|opencode)\/skills\//i;
  const FOREIGN_AUTHOR_DUNDER_SEG_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}))__([A-Za-z0-9][A-Za-z0-9._-]+)$/;
  const normalizeMirrorUrl = (raw) => {
    const trimmed = String(raw || "").trim();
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
  };
  const isStructuralMirrorUrl = (raw) => {
    const norm = normalizeMirrorUrl(raw);
    if (!norm) return false;
    if (AGGREGATOR_OR_BACKUP_MIRROR_RE.test(norm) || STRUCTURAL_MIRROR_PATH_RE.test(norm)) return true;
    try {
      const parsed = new URL(norm);
      const host = parsed.hostname.toLowerCase();
      if (host !== "github.com" && host !== "www.github.com") return false;
      const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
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
  };
  const hasNonBenchmarkOption = options.some((opt) => !BENCHMARK_MIRROR_RE.test(normalizeMirrorUrl(opt.sourceUrl)));
  const nonBenchmarkOptions = hasNonBenchmarkOption
    ? options.filter((opt) => !BENCHMARK_MIRROR_RE.test(normalizeMirrorUrl(opt.sourceUrl)))
    : options;
  const hasNonAggregatorOption = nonBenchmarkOptions.some(
    (opt) => !isStructuralMirrorUrl(opt.sourceUrl),
  );
  const nonAggregatorOptions = hasNonAggregatorOption
    ? nonBenchmarkOptions.filter((opt) => !isStructuralMirrorUrl(opt.sourceUrl))
    : nonBenchmarkOptions;
  const hasNonInstalledCopyOption = nonAggregatorOptions.some(
    (opt) => !INSTALLED_COPY_DIR_RE.test(normalizeMirrorUrl(opt.sourceUrl)),
  );
  const preferredOptions = hasNonInstalledCopyOption
    ? nonAggregatorOptions.filter((opt) => !INSTALLED_COPY_DIR_RE.test(normalizeMirrorUrl(opt.sourceUrl)))
    : nonAggregatorOptions;

  const deduped = [];
  const bestGhByRepo = new Map();
  for (const opt of preferredOptions) {
    if (opt.isGitHub) {
      const repoKey = opt.label.toLowerCase();
      const prev = bestGhByRepo.get(repoKey);
      if (!prev || opt.rank < prev.rank) {
        bestGhByRepo.set(repoKey, opt);
      }
    } else {
      deduped.push(opt);
    }
  }
  for (const opt of bestGhByRepo.values()) {
    deduped.push(opt);
  }

  deduped.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  return deduped.map(({ rank: _rank, isGitHub: _isGitHub, ...rest }) => rest);
}

export function helpText(subcommand) {
  if (subcommand === "search") {
    return [
      "Usage: skillplexity search [query...] [options]",
      "",
      "Search or browse verified investment AI agent skills on Skillplexity.",
      "",
      "Options:",
      "  --market <value>      CN_A | HK | US | JP | EU | UK | CA | GLOBAL | OTHER",
      "  --asset <value>       stock | fund_etf | reit | bond | option | futures | commodity | crypto | fx | macro",
      "  --execution-mode <v>  runnable_script | api_or_cli_guide | methodology_guide",
      "  --philosophy <value>  value | growth | indexing | quantitative | arbitrage | market-timing | charting | information | alternatives | Neutral (alias: --investment-philosophy)",
      "  --access-tier <value> free | free_with_key | freemium | paid",
      "  --lang <value>        en | zh | es | fr | ja | ko | other",
      "  --updated <value>     1d | 7d | 30d | 90d",
      "  --sort <value>        downloads | recent (browse mode)",
      "  --limit <1..50>       Number of results per page (default: 10)",
      "  --page <n>            1-based page number (1..10 in search mode, 1..500 in browse mode)",
      "  --json                Output raw JSON response",
      "  --base-url <url>      Override API base URL (or set SKILLPLEXITY_API_BASE)",
      "  -h, --help            Show this help message",
      "",
      "Examples:",
      "  skillplexity search \"US options volatility\" --access-tier free",
      "  skillplexity search --market US --asset stock --sort downloads --limit 5",
      "  skillplexity search \"SEC 10-K earnings\" --json",
    ].join("\n");
  }
  if (subcommand === "info") {
    return [
      "Usage: skillplexity info <objectId> [options]",
      "",
      "Inspect metadata, required API keys, upstream sources, and native install commands for a skill.",
      "",
      "Options:",
      "  --version <versionId> Inspect a specific tracked version (pinned install commands only)",
      "  --json                Output structured JSON ({ object, wiki, installOptions })",
      "  --base-url <url>      Override API base URL (or set SKILLPLEXITY_API_BASE)",
      "  -h, --help            Show this help message",
      "",
      "Examples:",
      "  skillplexity info obj:02647b4accaf8859",
      "  skillplexity info obj:3cbeeba64e7c1800 --json",
    ].join("\n");
  }
  return [
    `skillplexity v${CLI_VERSION} - Search and inspect investment AI agent skills`,
    "",
    "Usage:",
    "  skillplexity search [query...] [options]   Search or browse the catalog",
    "  skillplexity info <objectId> [options]     Inspect a skill and its upstream install commands",
    "  skillplexity help [command]                Show help for a command",
    "",
    "Global options:",
    "  -h, --help            Show help",
    "  -v, --version         Print CLI version",
    "",
    "Environment:",
    `  SKILLPLEXITY_API_BASE Default API base URL (${DEFAULT_API_BASE})`,
    "",
    "Examples:",
    "  npx skillplexity search \"DCF valuation\" --access-tier free",
    "  npx skillplexity info obj:02647b4accaf8859",
  ].join("\n");
}

function parseStrictEnum(flag, value, allowed) {
  if (!allowed.has(value)) {
    throw new CliUsageError(
      `Invalid value for ${flag}: "${sanitizeTerminalText(value, 60)}". Expected one of: ${[...allowed].join(", ")}.`,
    );
  }
  return value;
}

function parseStrictInt(flag, value, min, max) {
  if (!/^\d+$/.test(value)) {
    throw new CliUsageError(`Invalid integer for ${flag}: "${sanitizeTerminalText(value, 60)}".`);
  }
  const n = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new CliUsageError(`Value for ${flag} must be between ${min} and ${max}.`);
  }
  return n;
}

function readFlagValue(args, idx, flag) {
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new CliUsageError(`Missing value for ${flag}.`);
  }
  return next;
}

export function parseCliArgs(argv, env = process.env) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args.length === 0) {
    return { command: "help", subcommand: null };
  }

  const first = args[0];
  if (first === "-h" || first === "--help") {
    return { command: "help", subcommand: null };
  }
  if (first === "-v" || first === "--version") {
    return { command: "version" };
  }
  if (first === "help") {
    const sub = args[1] ?? null;
    if (sub && sub !== "search" && sub !== "info") {
      throw new CliUsageError(`Unknown command for help: "${sanitizeTerminalText(sub, 60)}".`);
    }
    return { command: "help", subcommand: sub };
  }

  const defaultBase = env?.SKILLPLEXITY_API_BASE || DEFAULT_API_BASE;

  if (first === "search") {
    const rest = args.slice(1);
    const positional = [];
    const opts = {
      query: "",
      market: undefined,
      assetClass: undefined,
      executionMode: undefined,
      investmentPhilosophy: undefined,
      accessTier: undefined,
      language: undefined,
      updatedWithin: undefined,
      sort: undefined,
      limit: 10,
      page: 1,
      json: false,
      baseUrl: defaultBase,
    };

    let endOfFlags = false;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (!endOfFlags && token === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && (token === "-h" || token === "--help")) {
        return { command: "help", subcommand: "search" };
      }
      if (!endOfFlags && token === "--json") {
        opts.json = true;
        continue;
      }
      if (!endOfFlags && token.startsWith("-")) {
        const eqIdx = token.indexOf("=");
        const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
        const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;
        const nextVal = () => {
          if (inlineVal !== null) {
            if (!inlineVal) throw new CliUsageError(`Missing value for ${flag}.`);
            return inlineVal;
          }
          const val = readFlagValue(rest, i, flag);
          i += 1;
          return val;
        };

        switch (flag) {
          case "--market":
            opts.market = parseStrictEnum(flag, nextVal(), VALID_MARKETS);
            break;
          case "--asset":
          case "--asset-class":
            opts.assetClass = parseStrictEnum(flag, nextVal(), VALID_ASSETS);
            break;
          case "--execution-mode":
            opts.executionMode = parseStrictEnum(flag, nextVal(), VALID_EXECUTION_MODES);
            break;
          case "--philosophy":
          case "--investment-philosophy":
            opts.investmentPhilosophy = parseStrictEnum(flag, nextVal(), VALID_PHILOSOPHIES);
            break;
          case "--access-tier":
            opts.accessTier = parseStrictEnum(flag, nextVal(), VALID_ACCESS_TIERS);
            break;
          case "--lang":
          case "--language":
            opts.language = parseStrictEnum(flag, nextVal(), VALID_LANGUAGES);
            break;
          case "--updated":
          case "--updated-within":
            opts.updatedWithin = parseStrictEnum(flag, nextVal(), VALID_UPDATED);
            break;
          case "--sort":
            opts.sort = parseStrictEnum(flag, nextVal(), VALID_SORTS);
            break;
          case "--limit":
            opts.limit = parseStrictInt(flag, nextVal(), 1, 50);
            break;
          case "--page":
            opts.page = parseStrictInt(flag, nextVal(), 1, 500);
            break;
          case "--base-url":
            opts.baseUrl = nextVal();
            break;
          default:
            throw new CliUsageError(`Unknown option for search: ${sanitizeTerminalText(flag, 60)}`);
        }
        continue;
      }
      positional.push(token);
    }

    opts.query = positional.join(" ").trim();
    if (opts.query.length > 300) {
      throw new CliUsageError("Search query must be 300 characters or fewer.");
    }
    if (opts.query && opts.page > 10) {
      throw new CliUsageError("Value for --page must be between 1 and 10 in search mode (1..500 in browse mode).");
    }
    opts.baseUrl = validateApiBaseUrl(opts.baseUrl);
    return { command: "search", opts };
  }

  if (first === "info") {
    const rest = args.slice(1);
    const positional = [];
    const opts = {
      objectId: "",
      versionId: undefined,
      json: false,
      baseUrl: defaultBase,
    };

    let endOfFlags = false;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (!endOfFlags && token === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && (token === "-h" || token === "--help")) {
        return { command: "help", subcommand: "info" };
      }
      if (!endOfFlags && token === "--json") {
        opts.json = true;
        continue;
      }
      if (!endOfFlags && token.startsWith("-")) {
        const eqIdx = token.indexOf("=");
        const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
        const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;
        const nextVal = () => {
          if (inlineVal !== null) {
            if (!inlineVal) throw new CliUsageError(`Missing value for ${flag}.`);
            return inlineVal;
          }
          const val = readFlagValue(rest, i, flag);
          i += 1;
          return val;
        };

        switch (flag) {
          case "--version":
          case "--version-id": {
            const v = nextVal().trim();
            if (!SAFE_VERSION_ID_RE.test(v)) {
              throw new CliUsageError(`Invalid versionId: "${sanitizeTerminalText(v, 80)}".`);
            }
            opts.versionId = v;
            break;
          }
          case "--base-url":
            opts.baseUrl = nextVal();
            break;
          default:
            throw new CliUsageError(`Unknown option for info: ${sanitizeTerminalText(flag, 60)}`);
        }
        continue;
      }
      positional.push(token);
    }

    if (positional.length === 0) {
      throw new CliUsageError("Missing required <objectId>. Usage: skillplexity info <objectId>");
    }
    if (positional.length > 1) {
      throw new CliUsageError(`Unexpected extra argument: "${sanitizeTerminalText(positional[1], 80)}".`);
    }
    const id = positional[0].trim();
    if (!SAFE_OBJECT_ID_RE.test(id)) {
      throw new CliUsageError(`Invalid objectId: "${sanitizeTerminalText(id, 80)}".`);
    }
    opts.objectId = id;
    opts.baseUrl = validateApiBaseUrl(opts.baseUrl);
    return { command: "info", opts };
  }

  throw new CliUsageError(`Unknown command: "${sanitizeTerminalText(first, 60)}". Run "skillplexity --help" for usage.`);
}

function formatRetryAfterNote(rawHeader) {
  const value = String(rawHeader || "").trim();
  if (!value) return "";
  if (/^\d+$/.test(value)) {
    return ` Retry after ${value}s.`;
  }
  return ` Retry after ${sanitizeTerminalText(value, 60)}.`;
}

function isTimeoutError(err) {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

async function fetchJson(initialUrl, fetchImpl) {
  let currentUrl = initialUrl;
  let res = null;
  const deadlineSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "application/json",
          "user-agent": `skillplexity-cli/${CLI_VERSION}`,
        },
        signal: deadlineSignal,
      });
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new CliRuntimeError(`Request timed out after ${REQUEST_TIMEOUT_MS}ms for ${sanitizeTerminalText(currentUrl, 180)}`);
      }
      const reason = sanitizeTerminalText(err instanceof Error ? err.message : String(err), 180);
      throw new CliRuntimeError(`Network error requesting ${sanitizeTerminalText(currentUrl, 180)}: ${reason}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new CliRuntimeError(`Skillplexity API returned HTTP ${res.status} without a Location header.`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new CliRuntimeError(`Too many redirects (>${MAX_REDIRECTS}) requesting ${sanitizeTerminalText(initialUrl, 180)}`);
      }
      currentUrl = validateRedirectTarget(currentUrl, location);
      continue;
    }
    break;
  }

  let text = "";
  try {
    text = await res.text();
  } catch (err) {
    if (isTimeoutError(err)) {
      throw new CliRuntimeError(
        `Timed out reading HTTP ${res.status} response body from ${sanitizeTerminalText(currentUrl, 180)}`,
      );
    }
    const reason = sanitizeTerminalText(err instanceof Error ? err.message : String(err), 180);
    throw new CliRuntimeError(
      `Failed reading HTTP ${res.status} response body from ${sanitizeTerminalText(currentUrl, 180)}: ${reason}`,
    );
  }

  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }

  if (!res.ok) {
    const apiErr =
      typeof body?.error === "string"
        ? body.error
        : typeof body?.error?.message === "string"
          ? body.error.message
          : null;
    const suffix = apiErr ? ` (${sanitizeTerminalText(apiErr, 160)})` : "";
    if (res.status === 429) {
      const retryNote = formatRetryAfterNote(res.headers.get("retry-after"));
      throw new CliRuntimeError(`Rate limited by Skillplexity API (HTTP 429).${retryNote}`);
    }
    throw new CliRuntimeError(`Skillplexity API returned HTTP ${res.status}${suffix}`);
  }

  if (!body || typeof body !== "object") {
    throw new CliRuntimeError(`Unexpected non-JSON response from ${sanitizeTerminalText(currentUrl, 180)}`);
  }
  return body;
}

function formatNumber(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "0";
  return num.toLocaleString("en-US");
}

export function formatSearchOutput(payload, opts) {
  const items = Array.isArray(payload.data) ? payload.data : [];
  const mode = payload.mode === "search" ? "search" : "browse";
  const page = Number(payload.page || opts.page || 1);
  const totalPages = Number(payload.totalPages || 1);
  const total = Number(payload.total ?? items.length);

  if (items.length === 0) {
    const reason = payload.reason
      ? sanitizeTerminalText(payload.reason, 200)
      : opts.query
        ? `No matching investment skills found for "${sanitizeTerminalText(opts.query, 120)}".`
        : "No skills matched the selected filters.";
    return reason;
  }

  const headerParts = [
    mode === "search"
      ? `Search "${sanitizeTerminalText(opts.query, 100)}"`
      : "Browse catalog",
    `page ${page}/${totalPages}`,
    `${items.length} shown (${formatNumber(total)} total)`,
  ];
  const lines = [headerParts.join(" | "), ""];

  items.forEach((item, idx) => {
    const rank = (page - 1) * Number(payload.limit || opts.limit || 10) + idx + 1;
    const name = sanitizeTerminalText(item.name || item.objectId, 90);
    const id = sanitizeTerminalText(item.objectId || "", 80);
    const accessTier = sanitizeTerminalText(
      item.taxonomy?.accessTier || "free",
      24,
    );
    const executionMode = sanitizeTerminalText(
      item.executionMode || item.taxonomy?.executionMode || "",
      24,
    );
    const markets = Array.isArray(item.taxonomy?.toolCoverageMarkets)
      ? item.taxonomy.toolCoverageMarkets.map((m) => sanitizeTerminalText(m, 16)).filter(Boolean)
      : [];
    const assets = Array.isArray(item.taxonomy?.assetClasses)
      ? item.taxonomy.assetClasses.map((a) => sanitizeTerminalText(a, 16)).filter(Boolean)
      : [];
    const downloads = formatNumber(item.downloads ?? 0);
    const score =
      typeof item.likelihood === "number"
        ? ` | match ${(item.likelihood * 100).toFixed(0)}%`
        : "";
    const meta = [
      accessTier,
      executionMode,
      markets.length ? markets.join(",") : null,
      assets.length ? assets.join(",") : null,
      `${downloads} downloads`,
    ]
      .filter(Boolean)
      .join(" | ");

    lines.push(`${rank}. ${name} (${id})${score}`);
    lines.push(`   ${meta}`);
    if (item.summary) {
      lines.push(`   ${sanitizeTerminalText(item.summary, 160)}`);
    }
    lines.push(`   ${opts.baseUrl}/#/object/${encodeURIComponent(item.objectId || "")}`);
    lines.push("");
  });

  lines.push("Tip: Run `skillplexity info <objectId>` to view sources and native install commands.");
  return lines.join("\n");
}

export function formatInfoOutput(obj, wiki, installOptions, opts, versionSources = null) {
  const activeVersionId = wiki?.versionId || obj?.primaryVersionId || null;
  const activeVersion =
    (obj?.versions || []).find((v) => v.versionId === activeVersionId) ||
    (obj?.versions || []).find((v) => v.isPrimary) ||
    (obj?.versions || [])[0] ||
    null;

  const taxonomy = wiki?.taxonomy || {};
  const markets = Array.isArray(taxonomy.toolCoverageMarkets) ? taxonomy.toolCoverageMarkets : [];
  const assets = Array.isArray(taxonomy.assetClasses) ? taxonomy.assetClasses : [];
  const investmentPhilosophy = Array.isArray(taxonomy.investmentPhilosophy)
    ? taxonomy.investmentPhilosophy
    : [];
  const envVars = Array.isArray(taxonomy.envVars) ? taxonomy.envVars : [];

  const lines = [
    `${sanitizeTerminalText(obj.name || wiki?.name || obj.objectId, 120)}`,
    `Object ID:  ${sanitizeTerminalText(obj.objectId, 80)}`,
    `URL:        ${opts.baseUrl}/#/object/${encodeURIComponent(obj.objectId)}`,
  ];
  if (obj.author || wiki?.author) {
    lines.push(`Author:     @${sanitizeTerminalText(obj.author || wiki.author, 80)}`);
  }
  if (activeVersion?.versionLabel || activeVersionId) {
    const verText = activeVersion?.versionLabel
      ? `${sanitizeTerminalText(activeVersion.versionLabel, 40)} (${sanitizeTerminalText(activeVersionId || "", 60)})`
      : sanitizeTerminalText(activeVersionId || "", 60);
    lines.push(`Version:    ${verText}`);
  }
  lines.push(`Downloads:  ${formatNumber(obj.downloads ?? 0)}`);
  const rawAccessTier = taxonomy.accessTier;
  const rawExecMode = taxonomy.executionMode;
  if (rawAccessTier || rawExecMode) {
    const access = [
      rawAccessTier ? sanitizeTerminalText(rawAccessTier, 24) : null,
      rawExecMode ? sanitizeTerminalText(rawExecMode, 24) : null,
    ]
      .filter(Boolean)
      .join(" | ");
    lines.push(`Access:     ${access}`);
  }
  if (markets.length) {
    lines.push(`Markets:    ${markets.map((m) => sanitizeTerminalText(m, 20)).join(", ")}`);
  }
  if (assets.length) {
    lines.push(`Assets:     ${assets.map((a) => sanitizeTerminalText(a, 20)).join(", ")}`);
  }
  if (investmentPhilosophy.length) {
    lines.push(`Philosophy: ${investmentPhilosophy.map((f) => sanitizeTerminalText(f, 24)).join(", ")}`);
  }
  if (envVars.length) {
    lines.push(`Env Vars:   ${envVars.map((e) => sanitizeTerminalText(e, 60)).join(", ")}`);
  }
  const summary = obj.summary || wiki?.description;
  if (summary) {
    lines.push("");
    lines.push(sanitizeTerminalText(summary, 500));
  }

  const scopedSources = Array.isArray(versionSources)
    ? versionSources
    : selectSourcesForVersion(obj?.sources, activeVersionId, Boolean(opts.versionId));

  lines.push("");
  if (installOptions.length > 0) {
    lines.push("Native install options (choose your preferred upstream source):");
    for (const opt of installOptions) {
      const tags = [
        opt.pinned ? "[pinned]" : "",
        !opt.command ? "[link-only]" : "",
      ].filter(Boolean).join(" ");
      const tagSuffix = tags ? ` ${tags}` : "";
      lines.push(`  - ${sanitizeTerminalText(opt.label, 80)}${tagSuffix}`);
      lines.push(`    ${opt.command ? opt.command : sanitizeTerminalText(opt.sourceUrl || "", 240)}`);
    }
  } else if (opts.versionId) {
    lines.push("Native install options: None pinned to this specific version; inspect upstream URLs below.");
  } else {
    lines.push("Native install options: None detected for this version; inspect upstream URLs below.");
  }

  if (scopedSources.length > 0) {
    lines.push("");
    lines.push(`Upstream sources (${scopedSources.length}):`);
    for (const src of scopedSources) {
      const platform = sanitizeTerminalText(src.platform || "source", 24);
      const url = sanitizeTerminalText(src.url || "", 240);
      lines.push(`  - [${platform}] ${url}`);
    }
  }

  return lines.join("\n");
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const env = io.env ?? process.env;

  let parsed;
  try {
    parsed = parseCliArgs(argv, env);
  } catch (err) {
    const msg = sanitizeTerminalText(err instanceof Error ? err.message : String(err), 400);
    stderr(`Error: ${msg}`);
    return 2;
  }

  if (parsed.command === "help") {
    stdout(helpText(parsed.subcommand));
    return 0;
  }
  if (parsed.command === "version") {
    stdout(CLI_VERSION);
    return 0;
  }

  try {
    if (parsed.command === "search") {
      const { opts } = parsed;
      const params = new URLSearchParams();
      if (opts.query) params.set("q", opts.query);
      if (opts.market) params.set("market", opts.market);
      if (opts.assetClass) params.set("assetClass", opts.assetClass);
      if (opts.executionMode) params.set("executionMode", opts.executionMode);
      if (opts.investmentPhilosophy) params.set("investmentPhilosophy", opts.investmentPhilosophy);
      if (opts.accessTier) params.set("accessTier", opts.accessTier);
      if (opts.language) params.set("language", opts.language);
      if (opts.updatedWithin) params.set("updatedWithin", opts.updatedWithin);
      if (opts.sort) params.set("sort", opts.sort);
      params.set("limit", String(opts.limit));
      params.set("page", String(opts.page));

      const url = `${opts.baseUrl}/api/objects/search?${params.toString()}`;
      const payload = await fetchJson(url, fetchImpl);
      if (opts.json) {
        stdout(JSON.stringify(payload, null, 2));
      } else {
        stdout(formatSearchOutput(payload, opts));
      }
      return 0;
    }

    if (parsed.command === "info") {
      const { opts } = parsed;
      const encodedId = encodeURIComponent(opts.objectId);
      const wikiParams = opts.versionId ? `?versionId=${encodeURIComponent(opts.versionId)}` : "";
      const objUrl = `${opts.baseUrl}/objects/${encodedId}${wikiParams}`;
      const wikiUrl = `${opts.baseUrl}/objects/${encodedId}/wiki${wikiParams}`;

      const [obj, wiki] = await Promise.all([
        fetchJson(objUrl, fetchImpl),
        fetchJson(wikiUrl, fetchImpl),
      ]);

      const activeVersionId = wiki?.versionId || obj?.primaryVersionId || null;
      const explicitVersion = Boolean(opts.versionId);
      const activeVersion = (obj?.versions || []).find((v) => v.versionId === activeVersionId) || null;
      const activeSources = selectSourcesForVersion(obj?.sources, activeVersionId, explicitVersion);
      const installOptions = buildSourceInstallOptions(activeSources, wiki?.frontmatterName || null, {
        explicitVersion,
        versionLabel: activeVersion?.versionLabel || null,
        allSources: obj?.sources,
      });

      if (opts.json) {
        stdout(JSON.stringify({ object: obj, wiki, installOptions }, null, 2));
      } else {
        stdout(formatInfoOutput(obj, wiki, installOptions, opts, activeSources));
      }
      return 0;
    }
  } catch (err) {
    const msg = sanitizeTerminalText(err instanceof Error ? err.message : String(err), 400);
    stderr(`Error: ${msg}`);
    return 1;
  }

  return 2;
}
