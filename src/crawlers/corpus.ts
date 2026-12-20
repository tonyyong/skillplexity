import type { CanonicalSkill } from "../identity/types.js";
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

export function recomputeAggregatedStats(skill: CanonicalSkill): void {
  const srcs = skill.provenance?.sources ?? [];
  const num = (n: number | null | undefined) => (typeof n === "number" && n > 0 ? n : 0);
  const toMs = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v ?? "")));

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

      const isGithubHosted =
        s.platform === "github" ||
        s.platform === "skillssh" ||
        s.platform === "agentskill" ||
        s.platform === "skillsmp";
      const candidates = isGithubHosted
        ? [gm.pushedAt, gm.latestReleaseAt]
        : [gm.pushedAt, gm.latestReleaseAt, gm.updatedAt];
      for (const act of candidates) {
        const ms = toMs(act);
        if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
      }
    }

    const crawled = toMs(s.crawledAt);
    if (Number.isFinite(crawled) && (earliestCrawled === null || crawled < earliestCrawled)) {
      earliestCrawled = crawled;
    }
  }

  for (const v of skill.versions ?? []) {
    const ms = toMs(v.publishedAt);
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
