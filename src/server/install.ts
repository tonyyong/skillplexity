import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { SlidingWindowRateLimiter } from "./rate-limit.js";
import { deriveLegacyAuthTier, isV4CleanDb, parseV4Credentials } from "../core/schema-v4.js";
import {
  BENCHMARK_MIRROR_RE,
  expandSkillHubExclusionAliases,
  SUPPORTED_AGENTS,
  type TargetAgent,
} from "../core/skill-card.js";
import { extractFrontmatterSignals } from "../core/version-resolver.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_OPT_OUT_PATH = path.join(MODULE_ROOT, "data/opt-out-sources.json");

export { SUPPORTED_AGENTS, type TargetAgent };

export type InstallStatus = "verified" | "link_only" | "unavailable";
export type InstallReason =
  | "agent_required"
  | "unsupported_agent"
  | "ambiguous_source"
  | "unpinned_version"
  | "check_failed"
  | "no_source"
  | "version_missing"
  | "provider_removed"
  | null;

export interface InstallRecommendation {
  status: InstallStatus;
  reason: InstallReason;
  provider: string | null;
  publisher: string | null;
  sourceUrl: string | null;
  license: string | null;
  checkedAt: string | null;
  argv: string[] | null;
}

export interface InstallResolutionResponse {
  objectId: string;
  versionId: string;
  versionLabel: string | null;
  agent: TargetAgent | null;
  installation: InstallRecommendation;
}

export interface CanonicalObjectRow {
  object_id: string;
  name: string;
  author: string;
  summary: string;
  primary_version_id: string;
  auth_tier: string;
  access_pricing: string;
  language: string;
}

export interface CanonicalVersionRow {
  version_id: string;
  object_id: string;
  skill_id: string;
  version_label: string;
  entry_path: string | null;
  root_dir: string;
  file_tree_json: string;
  frontmatter_name: string | null;
  access_profile_json: string | null;
  skill_card_json: string | null;
}

export interface VersionSourceRow {
  id: number;
  object_id: string;
  version_id: string | null;
  platform: string;
  url: string;
  raw_id: string;
  author: string;
  license: string | null;
}

export type CanonicalLookupResult =
  | {
      ok: true;
      obj: CanonicalObjectRow;
      version: CanonicalVersionRow;
      sources: VersionSourceRow[];
    }
  | {
      ok: false;
      status: 400 | 404;
      code: "invalid_parameter" | "unknown_object" | "unknown_version";
      message: string;
    };

export type InstallResolutionOutcome =
  | {
      ok: true;
      response: InstallResolutionResponse;
      obj: CanonicalObjectRow;
      version: CanonicalVersionRow;
    }
  | {
      ok: false;
      status: 400 | 404 | 429 | 503;
      code:
        | "invalid_parameter"
        | "unknown_object"
        | "unknown_version"
        | "rate_limited"
        | "service_unavailable";
      message: string;
      retryAfterSeconds?: number;
    };

export interface ProviderProbeRequest {
  provider: "github" | "clawhub";
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface ProviderProbeHttpResponse {
  status: number;
  bodyText: string;
}

export type ProviderProbeFetcher = (
  req: ProviderProbeRequest,
) => Promise<ProviderProbeHttpResponse>;

export interface InstallResolverOptions {
  fetchProvider?: ProviderProbeFetcher;
  probeLimiter?: SlidingWindowRateLimiter;
  optOutPath?: string;
  now?: () => number;
  maxProbesPerRequest?: number;
  deadlineMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

interface OptOutFileEntry {
  objectId?: string;
  sourceUrl?: string;
}

interface ExclusionSet {
  objectIds: Set<string>;
  urls: Set<string>;
}

interface PositiveCacheEntry {
  cachedAt: number;
  checkedAt: string;
  publisher: string | null;
  canonicalSlug?: string;
  sourceUrl: string;
  license: string | null;
}

interface EvaluatedCandidate {
  rank: number;
  status: InstallStatus;
  reason: InstallReason;
  provider: string;
  publisher: string | null;
  sourceUrl: string | null;
  license: string | null;
  checkedAt: string | null;
  argv: string[] | null;
  sortKey: string;
}

const MAX_PROBE_BODY_BYTES = 64 * 1024;
const DEFAULT_MAX_PROBES = 2;
const DEFAULT_DEADLINE_MS = 3_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 512;

const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/;
const HOSTILE_CLI_RE = /[;&|`$<>(){}'"!\\*?[\]]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const GH_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GH_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GH_COMMIT_RE = /^[0-9a-f]{40}$/i;
const GH_SEGMENT_RE = /^[A-Za-z0-9._@+-]{1,128}$/;
const CLAWHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,63})$/;
const CLAWHUB_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,127})$/;
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isSupportedAgent(value: string): value is TargetAgent {
  return (SUPPORTED_AGENTS as readonly string[]).includes(value);
}

function normalizeUrlForExclusion(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

function isDisallowedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (!h || h.endsWith(".") || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) {
    return true;
  }
  if (h.startsWith("[") || h.includes(":")) return true;
  if (IPV4_RE.test(h)) return true;
  return !h.includes(".");
}

export function validatePublicHttpsUrl(raw: string): URL | null {
  if (!raw || CONTROL_OR_SPACE_RE.test(raw) || HOSTILE_CLI_RE.test(raw)) return null;
  if (ENCODED_TRAVERSAL_RE.test(raw)) return null;
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd > 0) {
    const pathStart = raw.indexOf("/", schemeEnd + 3);
    if (pathStart >= 0) {
      const rawPath = raw.slice(pathStart);
      if (rawPath.split("/").some((seg) => seg === "." || seg === "..")) {
        return null;
      }
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;
  if (isDisallowedHost(parsed.hostname)) return null;
  if (parsed.search || parsed.hash) return null;
  const segments = parsed.pathname.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
  }
  return parsed;
}

function isSafeCliToken(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  if (CONTROL_OR_SPACE_RE.test(token) || HOSTILE_CLI_RE.test(token)) return false;
  if (token.includes("..") || token.includes("/") || token.includes("\\")) return false;
  return true;
}

function isSafePathSegment(seg: string): boolean {
  if (!seg || seg === "." || seg === ".." || seg.startsWith("-")) return false;
  if (!GH_SEGMENT_RE.test(seg)) return false;
  if (CONTROL_OR_SPACE_RE.test(seg) || HOSTILE_CLI_RE.test(seg)) return false;
  return true;
}

function normalizeRelativeDir(raw: string): string | null {
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (ENCODED_TRAVERSAL_RE.test(trimmed)) return null;
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (!isSafePathSegment(part)) return null;
  }
  return parts.join("/");
}

interface ParsedGitHubSource {
  owner: string;
  repo: string;
  commit: string | null;
  dir: string | null;
  canonicalPageUrl: string;
}

function parseGitHubSource(rawUrl: string): ParsedGitHubSource | null {
  const parsed = validatePublicHttpsUrl(rawUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;

  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (!GH_OWNER_RE.test(owner) || !GH_REPO_RE.test(repo) || repo.startsWith("-") || repo === "." || repo === "..") {
    return null;
  }

  if (parts.length === 2) {
    return {
      owner,
      repo,
      commit: null,
      dir: null,
      canonicalPageUrl: `https://github.com/${owner}/${repo}`,
    };
  }

  const kind = parts[2];
  if ((kind === "blob" || kind === "tree") && parts.length >= 4) {
    const ref = parts[3];
    if (!isSafePathSegment(ref)) return null;
    const rest = parts.slice(4);
    for (const seg of rest) {
      if (!isSafePathSegment(seg)) return null;
    }
    const isCommit = GH_COMMIT_RE.test(ref);
    if (!isCommit) {
      const suffix = rest.length > 0 ? `/${rest.join("/")}` : "";
      return {
        owner,
        repo,
        commit: null,
        dir: null,
        canonicalPageUrl: `https://github.com/${owner}/${repo}/${kind}/${ref}${suffix}`,
      };
    }

    const commit = ref.toLowerCase();
    let dirParts = rest;
    if (kind === "blob") {
      if (rest.length === 0) return null;
      const last = rest[rest.length - 1].toLowerCase();
      if (last !== "skill.md") return null;
      dirParts = rest.slice(0, -1);
    }
    const dir = dirParts.join("/");
    const canonicalPageUrl = dir
      ? `https://github.com/${owner}/${repo}/tree/${commit}/${dir}`
      : `https://github.com/${owner}/${repo}/tree/${commit}`;
    return { owner, repo, commit, dir, canonicalPageUrl };
  }

  return null;
}

interface ParsedClawHubSource {
  owner: string | null;
  slug: string;
  canonicalPageUrl: string;
}

function parseClawHubSource(rawUrl: string): ParsedClawHubSource | null {
  const parsed = validatePublicHttpsUrl(rawUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "clawhub.ai" && host !== "www.clawhub.ai") return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [first, slug] = parts;
  if (!CLAWHUB_SLUG_RE.test(slug) || !isSafeCliToken(slug)) return null;
  if (first.toLowerCase() === "skills") {
    return {
      owner: null,
      slug,
      canonicalPageUrl: `https://clawhub.ai/skills/${slug}`,
    };
  }
  if (!CLAWHUB_OWNER_RE.test(first) || !isSafeCliToken(first)) return null;
  return {
    owner: first,
    slug,
    canonicalPageUrl: `https://clawhub.ai/${first}/${slug}`,
  };
}

function parseValidatedLinkOnlyUrl(platform: string, rawUrl: string, rawId?: string | null): string | null {
  const parsed = validatePublicHttpsUrl(rawUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (platform === "github") {
    const gh = parseGitHubSource(rawUrl);
    return gh?.canonicalPageUrl ?? null;
  }
  if (platform === "clawhub") {
    const ch = parseClawHubSource(rawUrl);
    return ch?.canonicalPageUrl ?? null;
  }
  if (platform === "skillhub") {
    const parseApiPair = (candidate: string): { ns: string; slug: string } | null => {
      const apiParsed = validatePublicHttpsUrl(candidate);
      if (!apiParsed || apiParsed.hostname.toLowerCase() !== "api.skillhub.cn") return null;
      const parts = apiParsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (parts.length !== 2) return null;
      const [ns, slug] = parts;
      if (
        !SAFE_SKILL_NAME_RE.test(ns) ||
        !isSafeCliToken(ns) ||
        !SAFE_SKILL_NAME_RE.test(slug) ||
        !isSafeCliToken(slug)
      ) {
        return null;
      }
      const nsLower = ns.toLowerCase();
      if (nsLower === "api" || nsLower === "skills") return null;
      return { ns, slug };
    };
    if (host === "skillhub.cn" || host === "www.skillhub.cn") {
      const parts = cleanPath.replace(/^\/+/, "").split("/").filter(Boolean);
      if (parts.length === 2 && parts[0].toLowerCase() === "skills" && rawId) {
        const pair = parseApiPair(rawId);
        if (pair && pair.slug.toLowerCase() === parts[1].toLowerCase()) {
          return `https://skillhub.cn/skills/${pair.ns}/${parts[1]}`;
        }
      }
      return `https://skillhub.cn${cleanPath || "/"}`;
    }
    if (host === "api.skillhub.cn") {
      const pair = parseApiPair(rawUrl);
      if (!pair) return null;
      return `https://skillhub.cn/skills/${pair.ns}/${pair.slug}`;
    }
    return null;
  }
  if (platform === "skillsmp") {
    const gh = parseGitHubSource(rawUrl);
    if (gh) return gh.canonicalPageUrl;
    if (host === "skillsmp.com" || host === "www.skillsmp.com") {
      return `https://skillsmp.com${cleanPath || "/"}`;
    }
    return null;
  }
  if (platform === "skillssh" || platform === "agentskill") {
    const gh = parseGitHubSource(rawUrl);
    if (gh) return gh.canonicalPageUrl;
    if (
      host === "skills.sh" ||
      host === "www.skills.sh" ||
      host === "agentskill.sh" ||
      host === "www.agentskill.sh"
    ) {
      return `https://${host}${cleanPath || "/"}`;
    }
    return null;
  }
  return `https://${host}${cleanPath}`;
}

function countSkillMdEntries(fileTreeJson: string): number {
  try {
    const parsed = JSON.parse(fileTreeJson) as unknown;
    if (!Array.isArray(parsed)) return 0;
    let count = 0;
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const p = (item as { path?: unknown }).path;
      if (typeof p === "string" && /(^|\/)skill\.md$/i.test(p)) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const clHeader = res.headers.get("content-length");
  if (clHeader) {
    const declared = Number.parseInt(clHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function defaultProviderFetcher(req: ProviderProbeRequest): Promise<ProviderProbeHttpResponse> {
  const parsed = new URL(req.url);
  if (req.provider === "github" && parsed.origin !== "https://api.github.com") {
    throw new Error("Blocked non-GitHub probe origin");
  }
  if (req.provider === "clawhub" && parsed.origin !== "https://clawhub.ai") {
    throw new Error("Blocked non-ClawHub probe origin");
  }
  const res = await fetch(req.url, {
    method: "GET",
    headers: req.headers,
    redirect: "manual",
    signal: req.signal,
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    return { status: res.status, bodyText: "" };
  }
  const bodyText = await readBoundedText(res, MAX_PROBE_BODY_BYTES);
  if (bodyText === null) {
    return { status: 502, bodyText: "" };
  }
  return { status: res.status, bodyText };
}

function isUrlExcluded(url: string, excludedUrls: ReadonlySet<string>): boolean {
  const norm = normalizeUrlForExclusion(url);
  if (!norm) return false;
  if (excludedUrls.has(norm)) return true;
  for (const alias of expandSkillHubExclusionAliases(url)) {
    if (excludedUrls.has(alias)) return true;
  }
  for (const ex of excludedUrls) {
    if (ex && norm.startsWith(`${ex}/`)) return true;
  }
  return false;
}

function cleanPublisher(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return null;
  return trimmed;
}

function cleanVersionLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.startsWith("ver:")) return null;
  return trimmed;
}

function hasConflictingPublishers(sources: readonly VersionSourceRow[]): boolean {
  const byPlatform = new Map<string, Set<string>>();
  for (const src of sources) {
    const plat = src.platform.trim().toLowerCase();
    let bucket = plat;
    let owner: string | null = null;
    if (plat === "github" || plat === "skillsmp" || plat === "skillssh" || plat === "agentskill") {
      const gh = parseGitHubSource(src.url);
      if (gh) {
        bucket = "github";
        owner = gh.owner.toLowerCase();
      } else {
        owner = cleanPublisher(src.author)?.toLowerCase() ?? null;
      }
    } else if (plat === "clawhub") {
      owner = parseClawHubSource(src.url)?.owner?.toLowerCase() ?? cleanPublisher(src.author)?.toLowerCase() ?? null;
    } else {
      owner = cleanPublisher(src.author)?.toLowerCase() ?? null;
    }
    if (!owner) continue;
    const set = byPlatform.get(bucket) ?? new Set<string>();
    set.add(owner);
    byPlatform.set(bucket, set);
    if (set.size > 1) return true;
  }
  return false;
}

export class InstallResolver {
  private readonly fetchProvider: ProviderProbeFetcher;
  private readonly probeLimiter?: SlidingWindowRateLimiter;
  private readonly optOutPath: string;
  private readonly now: () => number;
  private readonly maxProbesPerRequest: number;
  private readonly deadlineMs: number;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly positiveCache = new Map<string, PositiveCacheEntry>();
  private optOutCache: { mtimeMs: number; objectIds: Set<string>; urls: Set<string> } | null = null;

  constructor(opts: InstallResolverOptions = {}) {
    this.fetchProvider = opts.fetchProvider ?? defaultProviderFetcher;
    this.probeLimiter = opts.probeLimiter;
    this.optOutPath = opts.optOutPath ?? DEFAULT_OPT_OUT_PATH;
    this.now = opts.now ?? (() => Date.now());
    this.maxProbesPerRequest = Math.max(1, opts.maxProbesPerRequest ?? DEFAULT_MAX_PROBES);
    this.deadlineMs = Math.max(200, opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
    this.cacheTtlMs = Math.max(1_000, opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.maxCacheEntries = Math.max(16, opts.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
  }

  clearCache(): void {
    this.positiveCache.clear();
    this.optOutCache = null;
  }

  private isObjectTakedownExcluded(db: DatabaseSync, objectId: string): boolean {
    const fileOptOuts = this.loadOptOutFile();
    if (fileOptOuts.objectIds.has(objectId)) return true;
    const hit = db
      .prepare(
        "SELECT 1 AS found FROM excluded_fingerprints WHERE object_id = ? AND reason LIKE 'takedown:%' LIMIT 1",
      )
      .get(objectId) as { found: number } | undefined;
    return Boolean(hit);
  }

  private loadTakedownExcludedUrls(db: DatabaseSync): Set<string> {
    const urls = new Set<string>();
    const dbRows = db
      .prepare(
        "SELECT source_url FROM excluded_fingerprints WHERE reason LIKE 'takedown:%' AND source_url != ''",
      )
      .all() as { source_url: string }[];
    for (const r of dbRows) {
      const norm = normalizeUrlForExclusion(r.source_url);
      if (norm) {
        urls.add(norm);
        for (const alias of expandSkillHubExclusionAliases(r.source_url)) urls.add(alias);
      }
    }
    const fileOptOuts = this.loadOptOutFile();
    for (const u of fileOptOuts.urls) urls.add(u);
    return urls;
  }

  public filterActiveSources<T extends { url: string }>(
    db: DatabaseSync,
    objectId: string,
    sources: T[],
  ): T[] {
    const fileOptOuts = this.loadOptOutFile();
    if (fileOptOuts.objectIds.has(objectId)) return [];
    const excludedUrls = this.loadTakedownExcludedUrls(db);
    return sources.filter((s) => !isUrlExcluded(s.url, excludedUrls));
  }

  private loadOptOutFile(): ExclusionSet {
    try {
      if (!fs.existsSync(this.optOutPath)) {
        return { objectIds: new Set(), urls: new Set() };
      }
      const stat = fs.statSync(this.optOutPath);
      if (this.optOutCache && this.optOutCache.mtimeMs === stat.mtimeMs) {
        return { objectIds: this.optOutCache.objectIds, urls: this.optOutCache.urls };
      }
      const parsed = JSON.parse(fs.readFileSync(this.optOutPath, "utf8")) as unknown;
      const objectIds = new Set<string>();
      const urls = new Set<string>();
      if (Array.isArray(parsed)) {
        for (const item of parsed as OptOutFileEntry[]) {
          if (item.objectId) objectIds.add(item.objectId);
          if (item.sourceUrl) {
            const norm = normalizeUrlForExclusion(item.sourceUrl);
            if (norm) {
              urls.add(norm);
              for (const alias of expandSkillHubExclusionAliases(item.sourceUrl)) urls.add(alias);
            }
          }
        }
      }
      this.optOutCache = { mtimeMs: stat.mtimeMs, objectIds, urls };
      return { objectIds, urls };
    } catch {
      return { objectIds: new Set(), urls: new Set() };
    }
  }

  lookupCanonical(
    db: DatabaseSync,
    objectId: string,
    requestedVersionId?: string,
  ): CanonicalLookupResult {
    const trimmedObjectId = objectId.trim();
    if (!trimmedObjectId || CONTROL_OR_SPACE_RE.test(trimmedObjectId)) {
      return {
        ok: false,
        status: 400,
        code: "invalid_parameter",
        message: "Canonical objectId is required.",
      };
    }

    if (this.isObjectTakedownExcluded(db, trimmedObjectId)) {
      return {
        ok: false,
        status: 404,
        code: "unknown_object",
        message: "Object not found.",
      };
    }

    let obj: CanonicalObjectRow | undefined;
    let version: CanonicalVersionRow | undefined;

    if (isV4CleanDb(db)) {
      const rawObj = db
        .prepare(
          `SELECT object_id, name, author, summary, primary_version_id, language
           FROM objects
           WHERE object_id = ?`,
        )
        .get(trimmedObjectId) as
        | {
            object_id: string;
            name: string;
            author: string;
            summary: string;
            primary_version_id: string;
            language: string;
          }
        | undefined;
      if (!rawObj) {
        return {
          ok: false,
          status: 404,
          code: "unknown_object",
          message: "Object not found.",
        };
      }
      const targetVersionId = requestedVersionId ? requestedVersionId.trim() : rawObj.primary_version_id;
      const rawVer = db
        .prepare(
          `SELECT version_id, object_id, skill_id, version_label, entry_path, root_dir,
                  skill_md, file_tree, access_tier, credentials
           FROM object_versions
           WHERE object_id = ? AND version_id = ?`,
        )
        .get(rawObj.object_id, targetVersionId) as
        | {
            version_id: string;
            object_id: string;
            skill_id: string;
            version_label: string;
            entry_path: string | null;
            root_dir: string;
            skill_md: string;
            file_tree: string;
            access_tier: string;
            credentials: string;
          }
        | undefined;
      if (!rawVer) {
        return {
          ok: false,
          status: 404,
          code: "unknown_version",
          message: "Version does not belong to this object.",
        };
      }
      const creds = parseV4Credentials(rawVer.credentials);
      const fm = extractFrontmatterSignals(rawVer.skill_md || "");
      obj = {
        object_id: rawObj.object_id,
        name: rawObj.name,
        author: rawObj.author,
        summary: rawObj.summary,
        primary_version_id: rawObj.primary_version_id,
        auth_tier: deriveLegacyAuthTier(rawVer.access_tier, creds),
        access_pricing: rawVer.access_tier || "free",
        language: rawObj.language || "en",
      };
      version = {
        version_id: rawVer.version_id,
        object_id: rawVer.object_id,
        skill_id: rawVer.skill_id,
        version_label: rawVer.version_label,
        entry_path: rawVer.entry_path,
        root_dir: rawVer.root_dir,
        file_tree_json: rawVer.file_tree,
        frontmatter_name: fm.name,
        access_profile_json: null,
        skill_card_json: null,
      };
    } else {
      obj = db
        .prepare(
          `SELECT object_id, name, author, summary, primary_version_id, auth_tier, access_pricing, language
           FROM objects
           WHERE object_id = ?`,
        )
        .get(trimmedObjectId) as CanonicalObjectRow | undefined;
      if (!obj) {
        return {
          ok: false,
          status: 404,
          code: "unknown_object",
          message: "Object not found.",
        };
      }

      const targetVersionId = requestedVersionId ? requestedVersionId.trim() : obj.primary_version_id;
      const versionCols = new Set(
        (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
      );
      const skillCardExpr = versionCols.has("skill_card_json") ? "skill_card_json" : "NULL AS skill_card_json";
      version = db
        .prepare(
          `SELECT version_id, object_id, skill_id, version_label, entry_path, root_dir,
                  file_tree_json, frontmatter_name, access_profile_json, ${skillCardExpr}
           FROM object_versions
           WHERE object_id = ? AND version_id = ?`,
        )
        .get(obj.object_id, targetVersionId) as CanonicalVersionRow | undefined;
      if (!version) {
        return {
          ok: false,
          status: 404,
          code: "unknown_version",
          message: "Version does not belong to this object.",
        };
      }
    }

    const rawSources = db
      .prepare(
        `SELECT id, object_id, version_id, platform, url, raw_id, author, license
         FROM object_sources
         WHERE object_id = ? AND version_id = ?
         ORDER BY id ASC`,
      )
      .all(obj.object_id, version.version_id) as unknown as VersionSourceRow[];

    const excludedUrls = this.loadTakedownExcludedUrls(db);
    const sources = rawSources.filter(
      (s) => s.version_id === version.version_id && !isUrlExcluded(s.url, excludedUrls),
    );

    return { ok: true, obj, version, sources };
  }

  private getPositiveCache(key: string): PositiveCacheEntry | null {
    const entry = this.positiveCache.get(key);
    if (!entry) return null;
    if (this.now() - entry.cachedAt >= this.cacheTtlMs) {
      this.positiveCache.delete(key);
      return null;
    }
    return entry;
  }

  private setPositiveCache(key: string, entry: PositiveCacheEntry): void {
    if (!this.positiveCache.has(key) && this.positiveCache.size >= this.maxCacheEntries) {
      const oldestKey = this.positiveCache.keys().next().value;
      if (oldestKey !== undefined) this.positiveCache.delete(oldestKey);
    }
    this.positiveCache.set(key, entry);
  }

  private createProbeSignal(deadlineAt: number, parentSignal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const remaining = Math.max(1, deadlineAt - this.now());
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      ctrl.abort(new Error("probe_timeout"));
    }, remaining);
    const onParentAbort = (): void => {
      ctrl.abort(parentSignal?.reason ?? new Error("client_aborted"));
    };
    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
      } else {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    return {
      signal: ctrl.signal,
      cleanup: () => {
        clearTimeout(timer);
        if (parentSignal) {
          parentSignal.removeEventListener("abort", onParentAbort);
        }
      },
    };
  }

  private async verifyGitHubCandidate(
    src: VersionSourceRow,
    version: CanonicalVersionRow,
    agent: TargetAgent,
    probeState: {
      used: number;
      deadlineAt: number;
      clientKey: string;
      excludedUrls: ReadonlySet<string>;
      parentSignal?: AbortSignal;
    },
  ): Promise<{ candidate: EvaluatedCandidate } | { rateLimited: number }> {
    const parsed = parseGitHubSource(src.url);
    if (!parsed) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "no_source",
          provider: src.platform.toLowerCase(),
          publisher: null,
          sourceUrl: null,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: src.url,
        },
      };
    }

    if (agent === "openclaw") {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "unsupported_agent",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    if (!parsed.commit || parsed.dir === null) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "unpinned_version",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const storedRoot = version.root_dir ? normalizeRelativeDir(version.root_dir) : "";
    if (storedRoot === null) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }
    if (storedRoot && parsed.dir && storedRoot.toLowerCase() !== parsed.dir.toLowerCase()) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }
    const effectiveDir = parsed.dir || storedRoot;

    const declaredName = version.frontmatter_name?.trim() ?? "";
    if (!declaredName || !SAFE_SKILL_NAME_RE.test(declaredName) || !isSafeCliToken(declaredName)) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    if (!effectiveDir && countSkillMdEntries(version.file_tree_json) > 1) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const targetUrl = effectiveDir
      ? `https://github.com/${parsed.owner}/${parsed.repo}/tree/${parsed.commit}/${effectiveDir}`
      : `https://github.com/${parsed.owner}/${parsed.repo}/tree/${parsed.commit}`;

    if (isUrlExcluded(targetUrl, probeState.excludedUrls)) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "provider_removed",
          provider: "github",
          publisher: null,
          sourceUrl: null,
          license: null,
          checkedAt: new Date(this.now()).toISOString(),
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    const cacheKey = `github|${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}@${parsed.commit}:${effectiveDir}|${declaredName.toLowerCase()}`;
    const cached = this.getPositiveCache(cacheKey);
    if (cached) {
      return {
        candidate: {
          rank: 1,
          status: "verified",
          reason: null,
          provider: "github",
          publisher: cached.publisher ?? parsed.owner,
          sourceUrl: cached.sourceUrl,
          license: cached.license ?? src.license ?? null,
          checkedAt: cached.checkedAt,
          argv: ["npx", "skills", "add", cached.sourceUrl, "-a", agent],
          sortKey: cached.sourceUrl,
        },
      };
    }

    if (probeState.used >= this.maxProbesPerRequest || this.now() >= probeState.deadlineAt) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: targetUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    if (this.probeLimiter) {
      const limitCheck = this.probeLimiter.check(probeState.clientKey);
      if (!limitCheck.allowed) {
        return { rateLimited: limitCheck.retryAfterSeconds };
      }
    }

    probeState.used += 1;
    const encodedPath = effectiveDir
      ? `/${effectiveDir.split("/").map((seg) => encodeURIComponent(seg)).join("/")}`
      : "";
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contents${encodedPath}?ref=${encodeURIComponent(parsed.commit)}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Skillplexity/1.0",
    };
    const token = process.env.GITHUB_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;

    const { signal, cleanup } = this.createProbeSignal(probeState.deadlineAt, probeState.parentSignal);
    let res: ProviderProbeHttpResponse;
    try {
      res = await this.fetchProvider({ provider: "github", url: apiUrl, headers, signal });
    } catch {
      cleanup();
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: targetUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: targetUrl,
        },
      };
    }
    cleanup();

    if (res.status === 404 || res.status === 410) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "provider_removed",
          provider: "github",
          publisher: null,
          sourceUrl: null,
          license: null,
          checkedAt: new Date(this.now()).toISOString(),
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    if (res.status !== 200) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: targetUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    let entries: unknown;
    try {
      entries = JSON.parse(res.bodyText) as unknown;
    } catch {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: targetUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    if (!Array.isArray(entries)) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: targetUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    const fileEntries = entries.filter(
      (e): e is { name: string; type?: string } =>
        typeof e === "object" && e !== null && typeof (e as { name?: unknown }).name === "string",
    );
    const skillFiles = fileEntries.filter(
      (e) => (e.type === undefined || e.type === "file") && e.name.toLowerCase() === "skill.md",
    );
    const hasSkillsSubdirAtRoot =
      !effectiveDir &&
      fileEntries.some((e) => e.type === "dir" && e.name.toLowerCase() === "skills");

    if (skillFiles.length !== 1 || hasSkillsSubdirAtRoot) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "github",
          publisher: parsed.owner,
          sourceUrl: targetUrl,
          license: src.license ?? null,
          checkedAt: new Date(this.now()).toISOString(),
          argv: null,
          sortKey: targetUrl,
        },
      };
    }

    const checkedAt = new Date(this.now()).toISOString();
    this.setPositiveCache(cacheKey, {
      cachedAt: this.now(),
      checkedAt,
      publisher: parsed.owner,
      sourceUrl: targetUrl,
      license: src.license ?? null,
    });

    return {
      candidate: {
        rank: 1,
        status: "verified",
        reason: null,
        provider: "github",
        publisher: parsed.owner,
        sourceUrl: targetUrl,
        license: src.license ?? null,
        checkedAt,
        argv: ["npx", "skills", "add", targetUrl, "-a", agent],
        sortKey: targetUrl,
      },
    };
  }

  private async verifyClawHubCandidate(
    src: VersionSourceRow,
    version: CanonicalVersionRow,
    agent: TargetAgent,
    probeState: {
      used: number;
      deadlineAt: number;
      clientKey: string;
      excludedUrls: ReadonlySet<string>;
      parentSignal?: AbortSignal;
    },
  ): Promise<{ candidate: EvaluatedCandidate } | { rateLimited: number }> {
    const parsed = parseClawHubSource(src.url);
    if (!parsed) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "no_source",
          provider: "clawhub",
          publisher: null,
          sourceUrl: null,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: src.url,
        },
      };
    }

    const indexedPublisher = cleanPublisher(src.author);
    const fallbackPublisher = parsed.owner ?? indexedPublisher;

    if (agent !== "openclaw") {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "unsupported_agent",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const verLabel = cleanVersionLabel(version.version_label);
    if (!verLabel || !SAFE_VERSION_RE.test(verLabel) || !isSafeCliToken(verLabel)) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "unpinned_version",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const cacheKey = `clawhub|${parsed.owner?.toLowerCase() ?? "skills"}/${parsed.slug.toLowerCase()}|${indexedPublisher?.toLowerCase() ?? ""}|${verLabel}`;
    const cached = this.getPositiveCache(cacheKey);
    if (cached && cached.publisher) {
      if (isUrlExcluded(cached.sourceUrl, probeState.excludedUrls)) {
        return {
          candidate: {
            rank: 4,
            status: "unavailable",
            reason: "provider_removed",
            provider: "clawhub",
            publisher: null,
            sourceUrl: null,
            license: null,
            checkedAt: new Date(this.now()).toISOString(),
            argv: null,
            sortKey: parsed.canonicalPageUrl,
          },
        };
      }
      const cachedOwner = cached.publisher;
      const cachedSlug = cached.canonicalSlug ?? parsed.slug;
      return {
        candidate: {
          rank: 1,
          status: "verified",
          reason: null,
          provider: "clawhub",
          publisher: cachedOwner,
          sourceUrl: cached.sourceUrl,
          license: cached.license ?? src.license ?? null,
          checkedAt: cached.checkedAt,
          argv: ["openclaw", "skills", "install", `@${cachedOwner}/${cachedSlug}`, "--version", verLabel],
          sortKey: cached.sourceUrl,
        },
      };
    }

    if (probeState.used >= this.maxProbesPerRequest || this.now() >= probeState.deadlineAt) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    if (this.probeLimiter) {
      const limitCheck = this.probeLimiter.check(probeState.clientKey);
      if (!limitCheck.allowed) {
        return { rateLimited: limitCheck.retryAfterSeconds };
      }
    }

    probeState.used += 1;
    const apiUrl = parsed.owner
      ? `https://clawhub.ai/api/skill?slug=${encodeURIComponent(parsed.slug)}&ownerHandle=${encodeURIComponent(parsed.owner)}`
      : `https://clawhub.ai/api/skill?slug=${encodeURIComponent(parsed.slug)}`;
    const { signal, cleanup } = this.createProbeSignal(probeState.deadlineAt, probeState.parentSignal);
    let res: ProviderProbeHttpResponse;
    try {
      res = await this.fetchProvider({
        provider: "clawhub",
        url: apiUrl,
        headers: { Accept: "application/json", "User-Agent": "Skillplexity/1.0" },
        signal,
      });
    } catch {
      cleanup();
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }
    cleanup();

    if (res.status === 404 || res.status === 410) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "provider_removed",
          provider: "clawhub",
          publisher: null,
          sourceUrl: null,
          license: null,
          checkedAt: new Date(this.now()).toISOString(),
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    if (res.status !== 200) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    let parsedDetail: unknown;
    try {
      parsedDetail = JSON.parse(res.bodyText) as unknown;
    } catch {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    if (typeof parsedDetail !== "object" || parsedDetail === null || Array.isArray(parsedDetail)) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "check_failed",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const detailObj = parsedDetail as Record<string, unknown>;
    const skillObj =
      typeof detailObj.skill === "object" && detailObj.skill !== null && !Array.isArray(detailObj.skill)
        ? (detailObj.skill as Record<string, unknown>)
        : null;
    const ownerObj =
      typeof detailObj.owner === "object" && detailObj.owner !== null && !Array.isArray(detailObj.owner)
        ? (detailObj.owner as Record<string, unknown>)
        : null;
    const latestObj =
      typeof detailObj.latestVersion === "object" &&
      detailObj.latestVersion !== null &&
      !Array.isArray(detailObj.latestVersion)
        ? (detailObj.latestVersion as Record<string, unknown>)
        : null;

    const remoteSlug = typeof skillObj?.slug === "string" ? skillObj.slug.trim() : "";
    const remoteOwner = typeof ownerObj?.handle === "string" ? ownerObj.handle.trim() : "";
    const remoteDisplayName = typeof ownerObj?.displayName === "string" ? ownerObj.displayName.trim() : "";
    const ownerMatchesParsed =
      parsed.owner === null || remoteOwner.toLowerCase() === parsed.owner.toLowerCase();
    const indexedLower = indexedPublisher?.toLowerCase() ?? null;
    const indexedMatchesRemote =
      indexedLower === null ||
      indexedLower === remoteOwner.toLowerCase() ||
      (remoteDisplayName.length > 0 && indexedLower === remoteDisplayName.toLowerCase()) ||
      (parsed.owner !== null && indexedLower === parsed.owner.toLowerCase());
    if (
      !remoteSlug ||
      remoteSlug.toLowerCase() !== parsed.slug.toLowerCase() ||
      !CLAWHUB_SLUG_RE.test(remoteSlug) ||
      !isSafeCliToken(remoteSlug) ||
      !remoteOwner ||
      !CLAWHUB_OWNER_RE.test(remoteOwner) ||
      !isSafeCliToken(remoteOwner) ||
      !ownerMatchesParsed ||
      !indexedMatchesRemote
    ) {
      return {
        candidate: {
          rank: 3,
          status: "link_only",
          reason: "ambiguous_source",
          provider: "clawhub",
          publisher: fallbackPublisher,
          sourceUrl: parsed.canonicalPageUrl,
          license: src.license ?? null,
          checkedAt: new Date(this.now()).toISOString(),
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const knownVersions = new Set<string>();
    if (typeof latestObj?.version === "string" && latestObj.version.trim()) {
      knownVersions.add(latestObj.version.trim());
    }
    if (Array.isArray(detailObj.versions)) {
      for (const entry of detailObj.versions) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
        const v = (entry as Record<string, unknown>).version;
        if (typeof v === "string" && v.trim()) {
          knownVersions.add(v.trim());
        }
      }
    }

    const checkedAt = new Date(this.now()).toISOString();
    if (!knownVersions.has(verLabel)) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "version_missing",
          provider: "clawhub",
          publisher: null,
          sourceUrl: null,
          license: null,
          checkedAt,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }

    const canonicalUrl = `https://clawhub.ai/${remoteOwner}/${remoteSlug}`;
    if (isUrlExcluded(canonicalUrl, probeState.excludedUrls)) {
      return {
        candidate: {
          rank: 4,
          status: "unavailable",
          reason: "provider_removed",
          provider: "clawhub",
          publisher: null,
          sourceUrl: null,
          license: null,
          checkedAt,
          argv: null,
          sortKey: parsed.canonicalPageUrl,
        },
      };
    }
    const remoteLicense = typeof skillObj?.license === "string" && skillObj.license.trim() ? skillObj.license.trim() : null;
    const resolvedLicense = remoteLicense ?? src.license ?? null;
    this.setPositiveCache(cacheKey, {
      cachedAt: this.now(),
      checkedAt,
      publisher: remoteOwner,
      canonicalSlug: remoteSlug,
      sourceUrl: canonicalUrl,
      license: resolvedLicense,
    });

    return {
      candidate: {
        rank: 1,
        status: "verified",
        reason: null,
        provider: "clawhub",
        publisher: remoteOwner,
        sourceUrl: canonicalUrl,
        license: resolvedLicense,
        checkedAt,
        argv: ["openclaw", "skills", "install", `@${remoteOwner}/${remoteSlug}`, "--version", verLabel],
        sortKey: canonicalUrl,
      },
    };
  }

  async resolve(
    db: DatabaseSync,
    params: {
      objectId: string;
      versionId?: string;
      agent?: TargetAgent | null;
      clientKey?: string;
      signal?: AbortSignal;
    },
  ): Promise<InstallResolutionOutcome> {
    const lookup = this.lookupCanonical(db, params.objectId, params.versionId);
    if (!lookup.ok) {
      return lookup;
    }

    const { obj, version, sources } = lookup;
    const versionLabel = cleanVersionLabel(version.version_label);
    const agent = params.agent ?? null;

    const buildOk = (installation: InstallRecommendation): InstallResolutionOutcome => ({
      ok: true,
      obj,
      version,
      response: {
        objectId: obj.object_id,
        versionId: version.version_id,
        versionLabel,
        agent,
        installation,
      },
    });

    if (sources.length === 0) {
      return buildOk({
        status: "unavailable",
        reason: "no_source",
        provider: null,
        publisher: null,
        sourceUrl: null,
        license: null,
        checkedAt: null,
        argv: null,
      });
    }

    const excludedUrls = this.loadTakedownExcludedUrls(db);
    const validLinks: { src: VersionSourceRow; url: string; provider: string; publisher: string | null }[] = [];
    for (const src of sources) {
      const plat = src.platform.trim().toLowerCase();
      const validated = parseValidatedLinkOnlyUrl(plat, src.url, src.raw_id);
      if (!validated || isUrlExcluded(validated, excludedUrls)) continue;
      let publisher = cleanPublisher(src.author);
      if (!publisher && (plat === "github" || plat === "skillsmp" || plat === "skillssh" || plat === "agentskill")) {
        publisher = parseGitHubSource(src.url)?.owner ?? null;
      } else if (!publisher && plat === "clawhub") {
        publisher = parseClawHubSource(src.url)?.owner ?? null;
      }
      validLinks.push({ src, url: validated, provider: plat, publisher });
    }
    validLinks.sort((a, b) => a.url.localeCompare(b.url));

    if (validLinks.length === 0) {
      return buildOk({
        status: "unavailable",
        reason: "no_source",
        provider: null,
        publisher: null,
        sourceUrl: null,
        license: null,
        checkedAt: null,
        argv: null,
      });
    }

    const hasNonBenchmarkValid = validLinks.some((item) => !BENCHMARK_MIRROR_RE.test(item.src.url));
    const preferredLinks = hasNonBenchmarkValid
      ? validLinks.filter((item) => !BENCHMARK_MIRROR_RE.test(item.src.url))
      : validLinks;

    if (hasConflictingPublishers(preferredLinks.map((item) => item.src))) {
      const first = preferredLinks[0];
      return buildOk({
        status: "link_only",
        reason: "ambiguous_source",
        provider: first.provider,
        publisher: first.publisher,
        sourceUrl: first.url,
        license: first.src.license ?? null,
        checkedAt: null,
        argv: null,
      });
    }

    if (!agent) {
      const first = preferredLinks[0];
      return buildOk({
        status: "link_only",
        reason: "agent_required",
        provider: first.provider,
        publisher: first.publisher,
        sourceUrl: first.url,
        license: first.src.license ?? null,
        checkedAt: null,
        argv: null,
      });
    }

    const isGitHubBacked = (plat: string, url: string): boolean =>
      plat === "github" ||
      ((plat === "skillsmp" || plat === "skillssh" || plat === "agentskill") && parseGitHubSource(url) !== null);

    const orderedSources = [...preferredLinks].sort((a, b) => {
      const priority = (item: typeof a): number => {
        const isGh = isGitHubBacked(item.provider, item.src.url);
        if (agent === "openclaw") {
          if (item.provider === "clawhub") return 0;
          if (isGh) return 1;
          return 2;
        }
        if (item.provider === "github") return 0;
        if (isGh) return 1;
        if (item.provider === "clawhub") return 2;
        return 3;
      };
      const diff = priority(a) - priority(b);
      return diff !== 0 ? diff : a.url.localeCompare(b.url);
    });

    const probeState = {
      used: 0,
      deadlineAt: this.now() + this.deadlineMs,
      clientKey: params.clientKey ?? "anonymous",
      excludedUrls,
      parentSignal: params.signal,
    };

    const evaluated: EvaluatedCandidate[] = [];
    for (const item of orderedSources) {
      const plat = item.provider;
      if (isGitHubBacked(plat, item.src.url)) {
        const res = await this.verifyGitHubCandidate(item.src, version, agent, probeState);
        if ("rateLimited" in res) {
          return {
            ok: false,
            status: 429,
            code: "rate_limited",
            message: "Provider verification quota exceeded.",
            retryAfterSeconds: res.rateLimited,
          };
        }
        evaluated.push(res.candidate);
        if (res.candidate.status === "verified") break;
      } else if (plat === "clawhub") {
        const res = await this.verifyClawHubCandidate(item.src, version, agent, probeState);
        if ("rateLimited" in res) {
          return {
            ok: false,
            status: 429,
            code: "rate_limited",
            message: "Provider verification quota exceeded.",
            retryAfterSeconds: res.rateLimited,
          };
        }
        evaluated.push(res.candidate);
        if (res.candidate.status === "verified") break;
      } else {
        evaluated.push({
          rank: 3,
          status: "link_only",
          reason: "unsupported_agent",
          provider: plat,
          publisher: item.publisher,
          sourceUrl: item.url,
          license: item.src.license ?? null,
          checkedAt: null,
          argv: null,
          sortKey: item.url,
        });
      }
    }

    evaluated.sort((a, b) => a.rank - b.rank || a.sortKey.localeCompare(b.sortKey));
    const best = evaluated[0];
    return buildOk({
      status: best.status,
      reason: best.reason,
      provider: best.provider,
      publisher: best.publisher,
      sourceUrl: best.sourceUrl,
      license: best.license,
      checkedAt: best.checkedAt,
      argv: best.status === "verified" ? best.argv : null,
    });
  }
}
