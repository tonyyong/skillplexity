#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCorpus, upsertSkills, recomputeAggregatedStats, syncTrustedVersionPublishedAt } from "../corpus.js";
import { deriveClawHubOwner } from "../enrich.js";
import { isCanonicalSkillExcluded, loadExcludedCatalogLookup } from "../exclusions.js";
import { mapWithConcurrency } from "../../core/gemini-client.js";
import { normalizeLicense } from "../../core/skill-card.js";
import type { CanonicalSkill, GitHubMeta, ProvenanceSource } from "../../identity/types.js";
import { recordRun, loadCrawlState, saveCrawlState } from "../state.js";

const GITHUB_API = "https://api.github.com";
const TTL_MS = 20 * 3600 * 1000;
const CONCURRENCY = Math.max(1, parseInt(process.env.REFRESH_CONCURRENCY ?? "6", 10) || 6);

function ownerRepo(url: string): { owner: string; repo: string } | null {
  const m = url.match(/github\.com\/([^/]+)\/([^/]+?)(?:\/blob\/|\/tree\/|\.git|$|[?#])/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

type FetchResult<T> = { ok: true; data: T } | { ok: false; permanent: boolean };

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs > 0) return secs * 1000;
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now();
  return null;
}

async function ghJSON<T>(url: string, headers: Record<string, string>, attempt = 0): Promise<FetchResult<T>> {
  try {
    const res = await fetch(url, { headers });
    if (res.ok) return { ok: true, data: (await res.json()) as T };
    if (res.status === 404 || res.status === 410 || res.status === 451) {
      return { ok: false, permanent: true };
    }
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    let isRateLimited =
      res.status === 429 ||
      (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || retryAfterMs !== null));
    if (!isRateLimited && res.status === 403) {
      const bodyText = await res.text().catch(() => "");
      if (/rate limit|abuse detection/i.test(bodyText)) isRateLimited = true;
    }
    if (isRateLimited && attempt < 2) {
      const resetSec = Number(res.headers.get("x-ratelimit-reset") ?? "0");
      const rawWait =
        retryAfterMs !== null
          ? retryAfterMs
          : resetSec > 0
            ? resetSec * 1000 - Date.now() + 1000
            : 15_000 * (attempt + 1);
      const w = Math.max(1000, Math.min(rawWait, 65_000));
      console.log(`\n  GH rate limited ${Math.round(w / 1000)}s`);
      await new Promise((r) => setTimeout(r, w));
      return ghJSON<T>(url, headers, attempt + 1);
    }
    return { ok: false, permanent: false };
  } catch {
    return { ok: false, permanent: false };
  }
}

async function getJSON(url: string, headers: Record<string, string> = {}, attempt = 0): Promise<unknown> {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "Skillplexity/1.0", ...headers } });
    if (res.ok) return await res.json();
    if ((res.status === 429 || res.status === 502 || res.status === 503) && attempt < 2) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      const w = Math.max(1000, Math.min(retryAfterMs ?? 2000 * (attempt + 1), 15_000));
      await new Promise((r) => setTimeout(r, w));
      return getJSON(url, headers, attempt + 1);
    }
    return null;
  } catch {
    return null;
  }
}

interface GhRepoMeta {
  stargazers_count?: number;
  forks_count?: number;
  topics?: unknown;
  subscribers_count?: number;
  watchers_count?: number;
  open_issues_count?: number;
  created_at?: string;
  pushed_at?: string;
  updated_at?: string;
  license?: { spdx_id?: string } | null;
  language?: string;
  size?: number;
  default_branch?: string;
}

interface GhRelease {
  tag_name?: string;
  published_at?: string;
}

interface CachedRepoInfo {
  meta: GhRepoMeta;
  rels: GhRelease[] | null;
}

interface ClawhubResponse {
  skill?: {
    slug?: string;
    updatedAt?: number;
    stats?: {
      stars?: number;
      comments?: number;
      downloads?: number;
      installsAllTime?: number;
      installsCurrent?: number;
      versions?: number;
    };
  };
  owner?: { handle?: string; displayName?: string };
  latestVersion?: { version?: string; createdAt?: number };
}

async function fetchRepoCached(
  owner: string,
  repo: string,
  ghHeaders: Record<string, string>,
  cache: Map<string, Promise<CachedRepoInfo | null>>,
): Promise<CachedRepoInfo | null> {
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = (async (): Promise<CachedRepoInfo | null> => {
    const metaRes = await ghJSON<GhRepoMeta>(`${GITHUB_API}/repos/${owner}/${repo}`, ghHeaders);
    if (!metaRes.ok) {
      if (!metaRes.permanent) cache.delete(key);
      return null;
    }
    const relsRes = await ghJSON<GhRelease[]>(`${GITHUB_API}/repos/${owner}/${repo}/releases?per_page=100`, ghHeaders);
    if (!relsRes.ok && !relsRes.permanent) {
      cache.delete(key);
      return { meta: metaRes.data, rels: null };
    }
    return { meta: metaRes.data, rels: relsRes.ok ? relsRes.data : null };
  })();
  cache.set(key, pending);
  return pending;
}

async function refreshGithub(
  src: ProvenanceSource,
  ghHeaders: Record<string, string>,
  repoCache: Map<string, Promise<CachedRepoInfo | null>>,
): Promise<boolean> {
  const or = ownerRepo(src.url);
  if (!or) return false;
  const info = await fetchRepoCached(or.owner, or.repo, ghHeaders, repoCache);
  if (!info) return false;
  const { meta, rels } = info;
  const prev = (src.githubMeta || {}) as GitHubMeta;
  src.githubMeta = {
    ...prev,
    stars: meta.stargazers_count ?? prev.stars ?? 0,
    forks: meta.forks_count ?? prev.forks ?? 0,
    topics: Array.isArray(meta.topics) ? meta.topics : prev.topics ?? null,
    watchers: meta.subscribers_count ?? meta.watchers_count ?? prev.watchers ?? 0,
    openIssues: meta.open_issues_count ?? prev.openIssues ?? 0,
    createdAt: meta.created_at ?? prev.createdAt ?? null,
    pushedAt: meta.pushed_at ?? prev.pushedAt ?? null,
    updatedAt: meta.updated_at ?? prev.updatedAt ?? null,
    license: normalizeLicense(meta.license?.spdx_id) ?? normalizeLicense(prev.license),
    language: meta.language ?? prev.language ?? null,
    sizeKb: meta.size ?? prev.sizeKb ?? 0,
    defaultBranch: meta.default_branch ?? prev.defaultBranch ?? null,
    releaseCount: Array.isArray(rels) ? rels.length : prev.releaseCount ?? 0,
    latestReleaseTag: Array.isArray(rels) && rels[0]?.tag_name ? rels[0].tag_name : prev.latestReleaseTag ?? null,
    latestReleaseAt: Array.isArray(rels) && rels[0]?.published_at ? rels[0].published_at : prev.latestReleaseAt ?? null,
    fetchedAt: new Date().toISOString(),
  } as GitHubMeta;
  return true;
}

const SAFE_CLAWHUB_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function refreshClawhub(src: ProvenanceSource, skill: CanonicalSkill): Promise<boolean> {
  const raw = (src.path || "").replace(/^clawhub:/, "") || src.url || "";
  const slug = raw.split(/[?#]/)[0].split("/").filter(Boolean).pop();
  if (!slug) return false;
  const urlOwner = deriveClawHubOwner(src);
  const fetchDetail = (owner: string | null): Promise<ClawhubResponse | null> => {
    const qs = owner
      ? `slug=${encodeURIComponent(slug)}&ownerHandle=${encodeURIComponent(owner)}`
      : `slug=${encodeURIComponent(slug)}`;
    return getJSON(`https://clawhub.ai/api/skill?${qs}`) as Promise<ClawhubResponse | null>;
  };
  let d = await fetchDetail(urlOwner);
  if (!d?.skill && !urlOwner) {
    const candidateAuthor = (skill.author || "").trim();
    const candLow = candidateAuthor.toLowerCase();
    if (
      candidateAuthor &&
      candLow !== "unknown" &&
      candLow !== "skills" &&
      SAFE_CLAWHUB_HANDLE_RE.test(candidateAuthor)
    ) {
      d = await fetchDetail(candidateAuthor);
    }
  }
  if (!d?.skill) return false;
  const handle = d.owner?.handle?.trim();
  const displayName = d.owner?.displayName?.trim() || "";
  const canonicalSlug = d.skill.slug?.trim() || slug;
  if (
    handle &&
    handle.toLowerCase() !== "unknown" &&
    handle.toLowerCase() !== "skills" &&
    canonicalSlug.toLowerCase() === slug.toLowerCase()
  ) {
    const curAuthor = (skill.author ?? "").trim().toLowerCase();
    const authorSafe =
      !curAuthor ||
      curAuthor === "unknown" ||
      curAuthor === handle.toLowerCase() ||
      (displayName.length > 0 && curAuthor === displayName.toLowerCase());
    if (authorSafe && /^https?:\/\/(?:www\.)?clawhub\.ai\/(?:skills|unknown)\//i.test(src.url)) {
      const oldUrl = src.url;
      src.url = `https://clawhub.ai/${handle}/${canonicalSlug}`;
      if (skill.package?.source.url === oldUrl) {
        skill.package.source.url = src.url;
      }
    }
    if (!curAuthor || curAuthor === "unknown") {
      skill.author = handle;
    }
  }
  const st = d.skill.stats || {};
  const lv = d.latestVersion || {};
  const prev = (src.githubMeta || {}) as GitHubMeta;
  const toIso = (n?: number) => (n ? new Date(n).toISOString() : prev.pushedAt ?? null);
  const releaseIso = lv.createdAt ? new Date(lv.createdAt).toISOString() : toIso(d.skill.updatedAt);
  src.githubMeta = {
    ...prev,
    stars: st.stars ?? prev.stars ?? 0,
    openIssues: st.comments ?? prev.openIssues ?? 0,
    downloads: st.downloads ?? prev.downloads ?? null,
    installs: st.installsAllTime ?? st.installsCurrent ?? prev.installs ?? null,
    pushedAt: releaseIso,
    updatedAt: releaseIso,
    releaseCount: st.versions ?? prev.releaseCount ?? 0,
    latestReleaseTag: lv.version ?? prev.latestReleaseTag ?? null,
    latestReleaseAt: releaseIso,
    fetchedAt: new Date().toISOString(),
  } as GitHubMeta;
  return true;
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error("GITHUB_TOKEN unset");
    process.exit(1);
  }
  const ghHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "Skillplexity/1.0",
  };
  const force = process.argv.includes("--force");
  const skills = loadCorpus();
  const excludedLookup = loadExcludedCatalogLookup();
  const counts = { github: 0, clawhub: 0, skillhub: 0, skillssh: 0, agentskill: 0, modelscope: 0, skipped: 0, excluded: 0, failed: 0 };
  const now = Date.now();
  const repoCache = new Map<string, Promise<CachedRepoInfo | null>>();
  const dirtyBuffer: CanonicalSkill[] = [];
  let done = 0;

  const flushDirty = (): void => {
    if (dirtyBuffer.length === 0) return;
    const batch = dirtyBuffer.splice(0, dirtyBuffer.length);
    upsertSkills(batch);
  };

  await mapWithConcurrency(skills, CONCURRENCY, async (s) => {
    if (!force && isCanonicalSkillExcluded(s, excludedLookup)) {
      counts.excluded++;
      counts.skipped++;
      done++;
      if (done % 25 === 0 || done === skills.length) {
        process.stdout.write(`\r   ${done}/${skills.length}  gh:${counts.github} claw:${counts.clawhub} ssh:${counts.skillssh} as:${counts.agentskill} skip:${counts.skipped} excl:${counts.excluded} fail:${counts.failed}   `);
      }
      return;
    }
    let skillDirty = false;
    for (const src of s.provenance?.sources ?? []) {
      const gm = src.githubMeta as (GitHubMeta & { fetchedAt?: string }) | null;
      if (!force && gm?.fetchedAt && now - new Date(gm.fetchedAt).getTime() < TTL_MS) {
        counts.skipped++;
        continue;
      }
      if (src.platform === "skillhub" || src.platform === "modelscope") {
        counts.skipped++;
        continue;
      }
      let ok = false;
      try {
        if (src.platform === "github" || src.platform === "skillssh" || src.platform === "agentskill" || ownerRepo(src.url)) {
          ok = await refreshGithub(src, ghHeaders, repoCache);
        } else if (src.platform === "clawhub") {
          ok = await refreshClawhub(src, s);
        }
      } catch {
        ok = false;
      }
      if (ok) {
        if (
          src.platform === "github" ||
          src.platform === "clawhub" ||
          src.platform === "skillssh" ||
          src.platform === "agentskill"
        ) {
          counts[src.platform] += 1;
        }
        syncTrustedVersionPublishedAt(s);
        recomputeAggregatedStats(s);
        skillDirty = true;
      } else {
        counts.failed++;
      }
    }
    if (skillDirty) {
      dirtyBuffer.push(s);
      if (dirtyBuffer.length >= 25) flushDirty();
    }
    done++;
    if (done % 25 === 0 || done === skills.length) {
      process.stdout.write(`\r   ${done}/${skills.length}  gh:${counts.github} claw:${counts.clawhub} ssh:${counts.skillssh} as:${counts.agentskill} skip:${counts.skipped} excl:${counts.excluded} fail:${counts.failed}   `);
    }
  });

  flushDirty();
  let state = loadCrawlState();
  for (const k of ["github", "clawhub", "skillssh", "agentskill"] as const) state = recordRun(state, k, "refresh", counts[k]);
  saveCrawlState(state);
  console.log(`\nrefresh-metadata: gh ${counts.github} | claw ${counts.clawhub} | ssh ${counts.skillssh} | as ${counts.agentskill} | skip ${counts.skipped} (excl ${counts.excluded}) | fail ${counts.failed} (repos cached: ${repoCache.size})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
