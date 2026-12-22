import { epochMsToIso } from "./corpus.js";
import { extractSkillHubPair, parseIsoTimestampMs } from "../core/skill-card.js";
import type {
  CanonicalSkill,
  GitHubMeta,
  ProvenanceSource,
  SafetyReport,
  SkillSafety,
  SourceEvaluation,
  SourceEvaluationDimension,
} from "../identity/types.js";

const SH_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Skillplexity/1.0",
  Origin: "https://skillhub.cn",
  Referer: "https://skillhub.cn/",
};

const CLAW_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Skillplexity/1.0",
};

type JsonRecord = Record<string, unknown>;

async function getJSON(url: string, headers: Record<string, string>): Promise<unknown> {
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function fetchSkillHubDetail(slug: string): Promise<unknown> {
  return getJSON(`https://api.skillhub.cn/api/v1/skills/${encodeURIComponent(slug)}`, SH_HEADERS);
}

export function fetchSkillHubEvaluation(slug: string): Promise<unknown> {
  return getJSON(
    `https://api.skillhub.cn/api/v1/skills/${encodeURIComponent(slug)}/evaluation`,
    SH_HEADERS,
  );
}

export function fetchClawHubDetail(slug: string, ownerHandle?: string | null): Promise<unknown> {
  const qs = ownerHandle?.trim()
    ? `slug=${encodeURIComponent(slug)}&ownerHandle=${encodeURIComponent(ownerHandle.trim())}`
    : `slug=${encodeURIComponent(slug)}`;
  return getJSON(`https://clawhub.ai/api/skill?${qs}`, CLAW_HEADERS);
}

function shDetailUsable(
  d: unknown,
): d is {
  skill: JsonRecord;
  owner?: JsonRecord;
  namespace?: JsonRecord;
  latestVersion?: JsonRecord;
  securityReports?: JsonRecord;
} {
  return Boolean(d && typeof d === "object" && "skill" in d && d.skill && typeof d.skill === "object");
}

function parseGithubUpstream(url: string | null | undefined): { repo: string; url: string } | null {
  if (!url || typeof url !== "string") return null;
  const m = url.match(/github\.com\/([^/]+\/[^/]+?)(?:\/|$)(.*)/);
  if (!m) return null;
  const repo = m[1].replace(/\.git$/, "");

  return { repo, url: url.replace(/\/$/, "") };
}

function buildSafety(detail: { securityReports?: JsonRecord }): SkillSafety {
  const reports: SafetyReport[] = [];
  const sr = (detail.securityReports ?? {}) as Record<string, { status?: string; statusText?: string; reportUrl?: string } | undefined>;
  for (const lab of ["keen", "sanbu"] as const) {
    const r = sr[lab];
    if (!r) continue;
    reports.push({
      lab,
      status: r.status ?? null,
      statusText: r.statusText ?? null,
      url: r.reportUrl ?? null,
    });
  }

  const present = reports.filter((r) => r.status || r.statusText);
  let rating: string | null = "unknown";
  if (present.length > 0 && present.every((r) => (r.status ?? "").toLowerCase() === "benign")) {
    rating = "benign";
  }
  return { rating, reports, capturedAt: new Date().toISOString() };
}

function buildSourceEvaluation(evalResp: unknown): SourceEvaluation | null {
  if (!evalResp || typeof evalResp !== "object" || !("dimensions" in evalResp) || !evalResp.dimensions) return null;
  const dims: Record<string, SourceEvaluationDimension> = {};
  for (const [name, rawDim] of Object.entries(evalResp.dimensions as Record<string, JsonRecord>)) {
    if (!rawDim || typeof rawDim !== "object") continue;
    const dim: SourceEvaluationDimension = { reason: (rawDim.reason as string | undefined) ?? null };
    if (typeof rawDim.score === "number") dim.score = rawDim.score;
    if (rawDim.items && typeof rawDim.items === "object") {
      const items: SourceEvaluationDimension["items"] = {};
      for (const [k, rawItem] of Object.entries(rawDim.items as Record<string, JsonRecord>)) {
        if (!rawItem || typeof rawItem !== "object") continue;
        items[k] = {
          reason: (rawItem.reason as string | undefined) ?? null,
          score: typeof rawItem.score === "number" ? rawItem.score : null,
        };
      }
      dim.items = items;
    }
    dims[name] = dim;
  }
  return {
    source: "skillhub",
    overallScore: null,
    dimensions: dims,
    capturedAt: new Date().toISOString(),
  };
}

export interface SkillHubEnrichResult {
  author: string | null;
  tags: string[];
  githubMeta: Partial<GitHubMeta>;
  safety: SkillSafety;
  sourceEvaluation: SourceEvaluation | null;
  versionChanges: string | null;
  canonicalPageUrl: string | null;
  canonicalNamespace: string | null;
  canonicalSlug: string | null;
  ownerHandle: string | null;

  upstreamUrl: string | null;

  upstreamOwner: string | null;

  githubProvenance: { platform: "github"; repo: string; path: string; url: string; crawledAt: Date; githubMeta: null } | null;
}

const SAFE_SH_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function buildCanonicalSkillHubInfo(
  ns: JsonRecord | undefined,
  fallbackSlug: string,
): { url: string; namespace: string; slug: string } | null {
  const handle = typeof ns?.handle === "string" ? ns.handle.trim() : "";
  const publicSlug = typeof ns?.publicSlug === "string" && ns.publicSlug.trim() ? ns.publicSlug.trim() : fallbackSlug.trim();
  if (!handle || !publicSlug) return null;
  if (!SAFE_SH_SEG_RE.test(handle) || !SAFE_SH_SEG_RE.test(publicSlug)) return null;
  const hl = handle.toLowerCase();
  if (hl === "api" || hl === "skills") return null;
  return {
    url: `https://skillhub.cn/skills/${encodeURIComponent(handle)}/${encodeURIComponent(publicSlug)}`,
    namespace: handle,
    slug: publicSlug,
  };
}

function canUpgradeSkillHubUrl(
  existingUrl: string,
  targetNamespace: string,
  targetSlug: string,
  ownerHandle: string | null,
): boolean {
  try {
    const u = new URL(existingUrl);
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (host === "api.skillhub.cn" && parts.length === 2) {
      const [curNs, curSlug] = parts.map((p) => decodeURIComponent(p).toLowerCase());
      if (curSlug !== targetSlug.toLowerCase()) return false;
      const targetNs = targetNamespace.toLowerCase();
      return (
        curNs === targetNs ||
        targetNs === `clawhub_${curNs}` ||
        Boolean(ownerHandle && ownerHandle.toLowerCase() === curNs)
      );
    }
    if ((host === "skillhub.cn" || host === "www.skillhub.cn") && parts[0]?.toLowerCase() === "skills") {
      if (parts.length === 2) {
        return decodeURIComponent(parts[1]).toLowerCase() === targetSlug.toLowerCase();
      }
      if (parts.length === 3) {
        const curNs = decodeURIComponent(parts[1]).toLowerCase();
        const curSlug = decodeURIComponent(parts[2]).toLowerCase();
        if (curSlug !== targetSlug.toLowerCase()) return false;
        const targetNs = targetNamespace.toLowerCase();
        return (
          targetNs === `clawhub_${curNs}` ||
          Boolean(ownerHandle && ownerHandle.toLowerCase() === curNs)
        );
      }
    }
  } catch {
  }
  return false;
}

export async function enrichSkillHub(slug: string): Promise<SkillHubEnrichResult | null> {
  const [detail, evalResp] = await Promise.all([
    fetchSkillHubDetail(slug),
    fetchSkillHubEvaluation(slug),
  ]);
  if (!shDetailUsable(detail)) return null;

  const sk = detail.skill;
  const owner = detail.owner ?? {};
  const latest = detail.latestVersion ?? {};
  const stats = (sk.stats ?? {}) as JsonRecord;

  const author = (owner.displayName as string | undefined) || (owner.handle as string | undefined) || null;

  const tags: string[] = [];
  for (const t of [ ...(Array.isArray(sk.tags) ? sk.tags : []) ]) {
    if (typeof t === "string" && t.trim() && !tags.includes(t)) tags.push(t);
  }
  for (const t of [ ...(Array.isArray(sk.subCategories) ? sk.subCategories : []) ]) {
    if (typeof t === "string" && t.trim() && !tags.includes(t)) tags.push(t);
  }

  const releaseAt = epochMsToIso(latest.createdAt) ?? epochMsToIso(sk.updatedAt);
  const githubMeta: Partial<GitHubMeta> = {
    downloads: typeof stats.downloads === "number" ? stats.downloads : null,
    installs: typeof stats.installs === "number" ? stats.installs : null,
    stars: typeof stats.stars === "number" ? stats.stars : undefined,
    pushedAt: releaseAt,
    updatedAt: releaseAt,
    createdAt: epochMsToIso(sk.createdAt),
    latestReleaseTag: typeof latest.version === "string" ? latest.version : null,
    latestReleaseAt: releaseAt,
  };

  const safety = buildSafety(detail);
  const sourceEvaluation = buildSourceEvaluation(evalResp);
  const versionChanges = typeof latest.changelog === "string" && latest.changelog.trim() ? latest.changelog : null;

  const upstreamUrl = typeof sk.upstream_url === "string" && sk.upstream_url.trim() ? sk.upstream_url.trim() : null;
  const upstreamOwner = typeof sk.upstream_owner_login === "string" && sk.upstream_owner_login.trim() ? sk.upstream_owner_login.trim() : null;
  const gh = parseGithubUpstream(upstreamUrl) ?? parseGithubUpstream(sk.sourceUrl as string | undefined);
  const githubProvenance = gh
    ? {
        platform: "github" as const,
        repo: gh.repo,
        path: gh.url.split("github.com/")[1] ?? gh.repo,
        url: gh.url,
        crawledAt: new Date(),
        githubMeta: null as null,
      }
    : null;

  const canonicalInfo = buildCanonicalSkillHubInfo(detail.namespace, slug);
  const ownerHandle = typeof owner.handle === "string" && owner.handle.trim() ? owner.handle.trim() : null;

  return {
    author,
    tags,
    githubMeta,
    safety,
    sourceEvaluation,
    versionChanges,
    canonicalPageUrl: canonicalInfo?.url ?? null,
    canonicalNamespace: canonicalInfo?.namespace ?? null,
    canonicalSlug: canonicalInfo?.slug ?? null,
    ownerHandle,
    upstreamUrl,
    upstreamOwner,
    githubProvenance,
  };
}

export interface ClawHubEnrichResult {
  tags: string[];
  comments: number | null;
  versionChanges: string | null;
}

function clawDetailUsable(
  d: unknown,
): d is { skill: JsonRecord; owner?: JsonRecord; latestVersion?: JsonRecord } {
  return Boolean(d && typeof d === "object" && "skill" in d && d.skill && typeof d.skill === "object");
}

export async function enrichClawHub(slug: string, ownerHandle?: string | null): Promise<ClawHubEnrichResult | null> {
  const detail = await fetchClawHubDetail(slug, ownerHandle);
  if (!clawDetailUsable(detail)) return null;

  const sk = detail.skill;
  const latest = detail.latestVersion ?? {};
  const stats = (sk.stats ?? {}) as JsonRecord;

  const tags: string[] = [];
  for (const t of Array.isArray(sk.tags) ? sk.tags : []) {
    if (typeof t === "string" && t.trim() && !tags.includes(t)) tags.push(t);
  }
  const comments = typeof stats.comments === "number" ? stats.comments : null;
  const versionChanges =
    typeof latest.changelog === "string" && latest.changelog.trim() ? latest.changelog : null;

  return { tags, comments, versionChanges };
}

export function deriveSkillHubSlug(src: ProvenanceSource | undefined): string | null {
  if (!src) return null;

  if (src.path && src.path.startsWith("skillhub:")) {
    const s = src.path.slice("skillhub:".length);
    if (s) return s;
  }

  if (src.url) {
    const u = src.url.split("?")[0].split("#")[0].replace(/\/$/, "");
    const seg = u.split("/").pop();
    if (seg) return decodeURIComponent(seg);
  }
  return null;
}

export function deriveClawHubSlug(src: ProvenanceSource | undefined): string | null {
  if (!src?.url) return null;
  const u = src.url.split("?")[0].split("#")[0].replace(/\/$/, "");
  const seg = u.split("/").pop();
  return seg ? decodeURIComponent(seg) : null;
}

const SAFE_CLAWHUB_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function deriveClawHubOwner(src: ProvenanceSource | undefined): string | null {
  if (!src?.url) return null;
  try {
    const u = new URL(src.url.trim());
    const host = u.hostname.toLowerCase();
    if (host !== "clawhub.ai" && host !== "www.clawhub.ai") return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    const owner = parts.length === 2 ? decodeURIComponent(parts[0]) : parts.length === 3 && parts[1].toLowerCase() === "skills" ? decodeURIComponent(parts[0]) : null;
    if (!owner) return null;
    const low = owner.toLowerCase();
    if (low === "skills" || low === "unknown" || !SAFE_CLAWHUB_HANDLE_RE.test(owner)) return null;
    return owner;
  } catch {
    return null;
  }
}

const MONOTONIC_META_KEYS = new Set(["downloads", "stars", "installs", "favorites", "comments", "forks", "watchers"]);
const CHRONO_META_KEYS = new Set(["updatedAt", "pushedAt", "latestReleaseAt"]);

export function mergeGithubMeta(src: ProvenanceSource | undefined, patch: Partial<GitHubMeta>): void {
  if (!src) return;
  const base: GitHubMeta = (src.githubMeta as GitHubMeta) ?? {
    stars: 0, forks: 0, watchers: 0, openIssues: 0,
    createdAt: null, pushedAt: null, updatedAt: null,
    license: null, language: null, sizeKb: 0, defaultBranch: null,
    releaseCount: 0, latestReleaseTag: null, latestReleaseAt: null,
    fetchedAt: new Date().toISOString(),
  };
  const incomingReleaseOlder = Boolean(
    patch.latestReleaseAt &&
      base.latestReleaseAt &&
      parseIsoTimestampMs(patch.latestReleaseAt) < parseIsoTimestampMs(base.latestReleaseAt),
  );
  const mutableBase = base as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v == null) continue;
    if (k === "latestReleaseTag" && incomingReleaseOlder && base.latestReleaseTag) {
      continue;
    }
    if (MONOTONIC_META_KEYS.has(k) && typeof v === "number" && typeof mutableBase[k] === "number") {
      mutableBase[k] = Math.max(mutableBase[k], v);
    } else if (CHRONO_META_KEYS.has(k) && mutableBase[k] != null) {
      if (parseIsoTimestampMs(v) > parseIsoTimestampMs(mutableBase[k])) {
        mutableBase[k] = v;
      }
    } else {
      mutableBase[k] = v;
    }
  }
  base.fetchedAt = new Date().toISOString();
  src.githubMeta = base;
}

export function appendGithubProvenance(
  skill: CanonicalSkill,
  gp: NonNullable<SkillHubEnrichResult["githubProvenance"]>,
): void {
  const sources = skill.provenance.sources;
  if (sources.some((s) => s.platform === "github" && s.repo === gp.repo)) return;
  sources.push({ ...gp, crawledAt: new Date() });
}

export function applySkillHubEnrichment(skill: CanonicalSkill, r: SkillHubEnrichResult): void {
  const src = skill.provenance.sources[0];
  if (src?.platform === "skillhub") {
    const existingPair = extractSkillHubPair(src.url);
    if (existingPair) {
      if (r.canonicalSlug && r.canonicalSlug.toLowerCase() !== existingPair.slug.toLowerCase()) {
        return;
      }
      const stripClawhub = (v: string): string =>
        (/^clawhub_/i.test(v) && v.length > "clawhub_".length ? v.slice("clawhub_".length) : v).toLowerCase();
      if (r.canonicalNamespace || r.ownerHandle) {
        const nsMatches = Boolean(
          r.canonicalNamespace && stripClawhub(r.canonicalNamespace) === existingPair.baseNs.toLowerCase(),
        );
        const ownerMatches = Boolean(
          r.ownerHandle && stripClawhub(r.ownerHandle) === existingPair.baseNs.toLowerCase(),
        );
        if (!nsMatches && !ownerMatches) return;
      } else if (!r.author || stripClawhub(r.author) !== existingPair.baseNs.toLowerCase()) {
        return;
      }
    } else if (
      r.canonicalPageUrl &&
      r.canonicalNamespace &&
      r.canonicalSlug &&
      src.url !== r.canonicalPageUrl &&
      !canUpgradeSkillHubUrl(src.url, r.canonicalNamespace, r.canonicalSlug, r.ownerHandle)
    ) {
      return;
    }
  }
  if (r.author) skill.author = r.author;
  if (src) {
    if (
      r.canonicalPageUrl &&
      r.canonicalNamespace &&
      r.canonicalSlug &&
      src.platform === "skillhub" &&
      src.url !== r.canonicalPageUrl &&
      canUpgradeSkillHubUrl(src.url, r.canonicalNamespace, r.canonicalSlug, r.ownerHandle)
    ) {
      const prevUrl = src.url;
      src.url = r.canonicalPageUrl;
      if (skill.package?.source.url === prevUrl) {
        skill.package.source.url = r.canonicalPageUrl;
      }
    }
    if (r.tags.length) src.tags = r.tags;
    src.safety = r.safety;
    if (r.sourceEvaluation) src.sourceEvaluation = r.sourceEvaluation;
    if (r.upstreamUrl) src.upstreamUrl = r.upstreamUrl;
    if (r.upstreamOwner) src.upstreamOwner = r.upstreamOwner;
    mergeGithubMeta(src, r.githubMeta);
  }
  if (r.versionChanges && skill.versions[0]) {
    skill.versions[0].changes = r.versionChanges;
  }
  if (r.githubProvenance) appendGithubProvenance(skill, r.githubProvenance);
}

export function applyClawHubEnrichment(skill: CanonicalSkill, r: ClawHubEnrichResult): void {
  const src = skill.provenance.sources[0];
  if (src && r.tags.length) src.tags = r.tags;
  if (r.comments != null && src) {
    mergeGithubMeta(src, { comments: r.comments });
  }
  if (r.versionChanges && skill.versions[0]) {
    skill.versions[0].changes = r.versionChanges;
  }
}
