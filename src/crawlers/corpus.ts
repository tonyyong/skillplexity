import type { CanonicalSkill } from "../identity/types.js";
import {
  isDedicatedSingleSkillGithubSource,
  isInstalledCopyMirrorUrl,
  isLowTrustMirrorUrl,
  isTrustedRegistryPlatform,
  resolveUpstreamUpdatedAt,
} from "../core/skill-card.js";
export { isDedicatedSingleSkillGithubSource };
import {
  loadCorpus as storeLoad,
  saveCorpus as storeSave,
  upsertSkills as storeUpsert,
  mergeUpsertSkills as storeMergeUpsert,
} from "./store.js";

export function loadCorpus(): CanonicalSkill[] {
  return storeLoad();
}

export function saveCorpus(skills: CanonicalSkill[]): void {
  storeSave(skills);
}

export function upsertSkills(skills: CanonicalSkill[]): void {
  storeUpsert(skills);
}

export function mergeUpsertSkills(skills: CanonicalSkill[]): void {
  storeMergeUpsert(skills);
}

export function getExistingUrls(skills: CanonicalSkill[]): Set<string> {
  const urls = new Set<string>();
  for (const s of skills) {
    for (const a of s.aliases ?? []) if (a.url) urls.add(a.url);
    for (const src of s.provenance?.sources ?? []) if (src.url) urls.add(src.url);
  }
  return urls;
}

export function deriveAuthor(skill: CanonicalSkill): string | null {
  for (const src of skill.provenance?.sources ?? []) {
    const m = src.url.match(/github\.com\/([^/]+)\//);
    if (m) return m[1];
  }
  return null;
}

export function epochMsToIso(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") {
    const s = v.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s;
    if (/^\d{10}$/.test(s)) return new Date(Number(s) * 1000).toISOString();
    if (/^\d{13}$/.test(s)) return new Date(Number(s)).toISOString();
    const d = Date.parse(s);
    return Number.isFinite(d) ? new Date(d).toISOString() : null;
  }
  if (typeof v === "number") {
    return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  }
  return null;
}

export function syncDeclaredVersion(skill: CanonicalSkill, declared: string | null | undefined): boolean {
  const next = declared && declared.trim() ? declared.trim() : null;
  if (next === null || (skill.platformDeclaredVersion === next && skill.currentVersion === next)) return false;
  skill.platformDeclaredVersion = next;
  skill.currentVersion = next;
  return true;
}

const GITHUB_HOSTED_PLATFORMS = new Set(["github", "skillssh", "agentskill", "skillsmp"]);
const PLACEHOLDER_LABEL_SOURCES = new Set(["placeholder", "crawl-sequence"]);

function isGithubUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    return host === "github.com" || host === "www.github.com";
  } catch {
    return false;
  }
}

function toIsoString(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? v.toISOString() : null;
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const t = Date.parse(trimmed);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  return null;
}

export function resolveTrustedSkillPublishedAt(skill: CanonicalSkill): string | null {
  const srcs = skill.provenance?.sources ?? [];
  const crawlIsos = srcs
    .map((s) => toIsoString(s.crawledAt))
    .filter((v): v is string => Boolean(v));
  const pickLatestTrusted = (candidates: readonly unknown[]): string | null => {
    let bestMs = -Infinity;
    let bestIso: string | null = null;
    for (const c of candidates) {
      const iso = toIsoString(c);
      if (!iso) continue;
      const safe = resolveUpstreamUpdatedAt(iso, crawlIsos);
      if (!safe) continue;
      const ms = Date.parse(safe);
      if (Number.isFinite(ms) && ms > bestMs) {
        bestMs = ms;
        bestIso = safe;
      }
    }
    return bestIso;
  };

  const registryCandidates: unknown[] = [];
  for (const s of srcs) {
    if (!isTrustedRegistryPlatform(s.platform)) continue;
    if (isGithubUrl(s.url)) continue;
    const gm = s.githubMeta;
    if (!gm) continue;
    registryCandidates.push(gm.latestReleaseAt, gm.pushedAt, gm.updatedAt);
  }
  const fromRegistry = pickLatestTrusted(registryCandidates);
  if (fromRegistry) return fromRegistry;

  const verCandidates: unknown[] = [];
  for (const v of skill.versions ?? []) {
    const vFromRegistry = isTrustedRegistryPlatform(v.source);
    const vFromDedicatedGh =
      !vFromRegistry &&
      (!v.labelSource || !PLACEHOLDER_LABEL_SOURCES.has(v.labelSource)) &&
      srcs.some(
        (s) =>
          (s.platform || "").toLowerCase() === (v.source || "").toLowerCase() &&
          isDedicatedSingleSkillGithubSource(s, skill.package?.rootDir),
      );
    if (!vFromRegistry && !vFromDedicatedGh) continue;
    verCandidates.push(v.publishedAt);
  }
  const fromVersion = pickLatestTrusted(verCandidates);
  if (fromVersion) return fromVersion;

  const dedicatedGhCandidates: unknown[] = [];
  for (const s of srcs) {
    if (!isDedicatedSingleSkillGithubSource(s, skill.package?.rootDir)) continue;
    const gm = s.githubMeta;
    if (!gm) continue;
    dedicatedGhCandidates.push(gm.latestReleaseAt, gm.pushedAt);
  }
  return pickLatestTrusted(dedicatedGhCandidates);
}

export function syncTrustedVersionPublishedAt(skill: CanonicalSkill): void {
  const v0 = skill.versions?.[0];
  if (!v0) return;
  const resolved = resolveTrustedSkillPublishedAt(skill);
  if (resolved) {
    v0.publishedAt = new Date(resolved);
  } else if (v0.labelSource && PLACEHOLDER_LABEL_SOURCES.has(v0.labelSource)) {
    v0.publishedAt = null;
  }
}

export function recomputeAggregatedStats(skill: CanonicalSkill): void {
  const srcs = skill.provenance?.sources ?? [];
  const num = (n: number | null | undefined) => (typeof n === "number" && n > 0 ? n : 0);
  const toMs = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v ?? "")));
  const crawlIsos = srcs
    .map((s) => toIsoString(s.crawledAt))
    .filter((v): v is string => Boolean(v));

  let totalDownloads = 0;
  let totalInstalls = 0;
  let earliestCrawled: number | null = null;
  let earliestCreated: number | null = null;
  let latest: number | null = null;

  for (const s of srcs) {
    const gm = s.githubMeta;
    if (gm) {
      totalDownloads += num(gm.downloads);
      totalInstalls += num(gm.installs);

      const created = toMs(gm.createdAt);
      if (Number.isFinite(created) && (earliestCreated === null || created < earliestCreated)) {
        earliestCreated = created;
      }

      const plat = (s.platform || "").toLowerCase();
      const isGithubHosted = GITHUB_HOSTED_PLATFORMS.has(plat) && (plat !== "agentskill" || isGithubUrl(s.url));
      const skipMirrorGithubPush =
        isGithubHosted &&
        (isLowTrustMirrorUrl(s.url) ||
          isInstalledCopyMirrorUrl(s.url) ||
          !isDedicatedSingleSkillGithubSource(s, skill.package?.rootDir));
      const candidates = isGithubHosted
        ? skipMirrorGithubPush
          ? []
          : [gm.pushedAt, gm.latestReleaseAt]
        : [gm.pushedAt, gm.latestReleaseAt, gm.updatedAt];
      for (const act of candidates) {
        const iso = toIsoString(act);
        const safe = iso ? resolveUpstreamUpdatedAt(iso, crawlIsos) : null;
        const ms = safe ? Date.parse(safe) : NaN;
        if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
      }
    }

    const crawled = toMs(s.crawledAt);
    if (Number.isFinite(crawled) && (earliestCrawled === null || crawled < earliestCrawled)) {
      earliestCrawled = crawled;
    }
  }

  for (const v of skill.versions ?? []) {
    const vFromRegistry = isTrustedRegistryPlatform(v.source);
    const vFromDedicatedGh =
      !vFromRegistry &&
      (!v.labelSource || !PLACEHOLDER_LABEL_SOURCES.has(v.labelSource)) &&
      srcs.some(
        (s) =>
          (s.platform || "").toLowerCase() === (v.source || "").toLowerCase() &&
          isDedicatedSingleSkillGithubSource(s, skill.package?.rootDir),
      );
    if (!vFromRegistry && !vFromDedicatedGh) continue;
    const iso = toIsoString(v.publishedAt);
    const safe = iso ? resolveUpstreamUpdatedAt(iso, crawlIsos) : null;
    const ms = safe ? Date.parse(safe) : NaN;
    if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
  }

  skill.stats.sourceCount = srcs.length;
  skill.stats.totalDownloads = totalDownloads;
  skill.stats.totalInstalls = totalInstalls;
  if (earliestCrawled !== null) skill.stats.firstSeen = new Date(earliestCrawled) as unknown as Date;

  skill.stats.lastUpdated = new Date(
    latest ?? earliestCreated ?? earliestCrawled ?? skill.stats.firstSeen ?? Date.now(),
  ) as unknown as Date;
}

export function filterMissingSkillMd(
  skills: CanonicalSkill[],
): { kept: CanonicalSkill[]; dropped: { id: string; name: string; platform: string; url: string }[] } {
  const kept: CanonicalSkill[] = [];
  const dropped: { id: string; name: string; platform: string; url: string }[] = [];
  for (const s of skills) {
    const hasMd = (s.provenance?.sources ?? []).some((src) => src.skillMdSha256 != null);
    if (hasMd) kept.push(s);
    else {
      const src = s.provenance?.sources?.[0];
      dropped.push({ id: s.id, name: s.name, platform: src?.platform ?? "?", url: src?.url ?? "" });
    }
  }
  return { kept, dropped };
}
