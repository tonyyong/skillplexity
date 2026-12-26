import { DatabaseSync } from "node:sqlite";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import type { CanonicalSkill } from "../identity/types.js";
import {
  extractSkillHubPair,
  isTrustedRegistryPlatform,
  mergeNullableStars,
  normalizeLicense,
  parseIsoTimestampMs,
  resolveUpstreamUpdatedAt,
} from "../core/skill-card.js";

const DB_PATH = process.env.CRAWL_STAGING_DB_PATH || path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), "../../data/corpus/crawl-staging.db");

export function corpusDbPath(): string {
  return DB_PATH;
}

let _db: DatabaseSync | null = null;

function db(): DatabaseSync {
  if (_db) return _db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const d = new DatabaseSync(DB_PATH);
  d.exec("PRAGMA busy_timeout = 15000");
  d.exec("PRAGMA journal_mode = WAL");
  d.exec("PRAGMA synchronous = NORMAL");
  d.exec(`CREATE TABLE IF NOT EXISTS skills (
    id               TEXT PRIMARY KEY,
    skill_md_sha256  TEXT,
    name             TEXT,
    domain           TEXT,
    source_count     INTEGER DEFAULT 0,
    total_downloads  INTEGER DEFAULT 0,
    first_seen       TEXT,
    data             TEXT NOT NULL
  )`);
  d.exec("CREATE INDEX IF NOT EXISTS idx_skills_sha  ON skills(skill_md_sha256)");
  d.exec("CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name)");

  d.exec(`CREATE TABLE IF NOT EXISTS skill_objects (
    object_id    TEXT PRIMARY KEY,
    group_kind   TEXT,
    downloads    INTEGER DEFAULT 0,
    data         TEXT NOT NULL
  )`);
  d.exec(`CREATE TABLE IF NOT EXISTS skill_legacy_ids (
    skill_id     TEXT PRIMARY KEY,
    object_id    TEXT NOT NULL,
    version_id   TEXT,
    current      INTEGER DEFAULT 0,
    origin       TEXT
  )`);
  d.exec("CREATE INDEX IF NOT EXISTS idx_legacy_object ON skill_legacy_ids(object_id)");
  d.exec(`CREATE TABLE IF NOT EXISTS skill_identity_meta (
    key          TEXT PRIMARY KEY,
    value        TEXT NOT NULL
  )`);
  _db = d;
  return d;
}

export function dbHandle(): DatabaseSync {
  return db();
}

function isoFirstSeen(skill: CanonicalSkill): string | null {
  const t = skill.stats?.firstSeen;
  if (!t) return null;
  return t instanceof Date ? t.toISOString() : String(t);
}

export function loadCorpus(): CanonicalSkill[] {
  const rows = db().prepare("SELECT data FROM skills").all() as { data: string }[];
  const out: CanonicalSkill[] = [];
  for (const r of rows) {
    try {
      out.push(JSON.parse(r.data) as CanonicalSkill);
    } catch {
    }
  }
  return out;
}

export function withTransaction<T>(body: () => T): T {
  const d = db();
  if (d.isTransaction) return body();
  d.exec("BEGIN IMMEDIATE");
  try {
    const out = body();
    d.exec("COMMIT");
    return out;
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch { }
    throw e;
  }
}

export function mergeCanonicalSkill(existing: CanonicalSkill, incoming: CanonicalSkill): CanonicalSkill {
  const existingSources = existing.provenance?.sources ?? [];
  const incomingSources = incoming.provenance?.sources ?? [];
  const existingCount = existingSources.length;
  const mergedSources: typeof existing.provenance.sources = [];
  const seenSrc = new Set<string>();
  const skillhubByPair = new Map<string, number>();
  let collapsedSkillhubCount = 0;
  let existingDoubleCountedDownloads = 0;
  const parseTs = (v: unknown): number => {
    if (v instanceof Date) {
      const t = v.getTime();
      return Number.isFinite(t) ? t : 0;
    }
    const parsed = Date.parse(String(v ?? ""));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const combinedSources = [...existingSources, ...incomingSources];
  for (let idx = 0; idx < combinedSources.length; idx += 1) {
    const s = combinedSources[idx];
    if (s.platform.toLowerCase() === "skillhub") {
      const pair = extractSkillHubPair(s.url);
      if (pair) {
        const pairKey = `${pair.baseNs.toLowerCase()}/${pair.slug.toLowerCase()}`;
        const existingIdx = skillhubByPair.get(pairKey);
        if (existingIdx !== undefined) {
          const prev = mergedSources[existingIdx];
          const prevPair = extractSkillHubPair(prev.url);
          const preferIncomingUrl = Boolean(pair.isClawhubPrefixed && prevPair && !prevPair.isClawhubPrefixed);
          const prevMeta = prev.githubMeta ?? null;
          const incMeta = s.githubMeta ?? null;
          const baseMeta = prevMeta ?? incMeta;
          const pickLaterTs = (a: string | null | undefined, b: string | null | undefined): string | null => {
            if (!a) return b ?? null;
            if (!b) return a;
            return parseIsoTimestampMs(b) > parseIsoTimestampMs(a) ? b : a;
          };
          const incReleaseOlder = Boolean(
            prevMeta?.latestReleaseAt &&
              incMeta?.latestReleaseAt &&
              parseIsoTimestampMs(incMeta.latestReleaseAt) < parseIsoTimestampMs(prevMeta.latestReleaseAt),
          );
          const prevReleaseOlder = Boolean(
            prevMeta?.latestReleaseAt &&
              incMeta?.latestReleaseAt &&
              parseIsoTimestampMs(prevMeta.latestReleaseAt) < parseIsoTimestampMs(incMeta.latestReleaseAt),
          );
          const mergedMeta =
            baseMeta
              ? {
                  ...baseMeta,
                  ...(incMeta ?? {}),
                  downloads: mergeNullableStars(prevMeta?.downloads, incMeta?.downloads),
                  installs: mergeNullableStars(prevMeta?.installs, incMeta?.installs),
                  favorites: mergeNullableStars(prevMeta?.favorites, incMeta?.favorites),
                  comments: mergeNullableStars(prevMeta?.comments, incMeta?.comments),
                  stars: mergeNullableStars(prevMeta?.stars, incMeta?.stars) ?? 0,
                  forks: Math.max(prevMeta?.forks ?? 0, incMeta?.forks ?? 0),
                  watchers: Math.max(prevMeta?.watchers ?? 0, incMeta?.watchers ?? 0),
                  openIssues: Math.max(prevMeta?.openIssues ?? 0, incMeta?.openIssues ?? 0),
                  sizeKb: Math.max(prevMeta?.sizeKb ?? 0, incMeta?.sizeKb ?? 0),
                  releaseCount: Math.max(prevMeta?.releaseCount ?? 0, incMeta?.releaseCount ?? 0),
                  createdAt: prevMeta?.createdAt ?? incMeta?.createdAt ?? null,
                  updatedAt: pickLaterTs(prevMeta?.updatedAt, incMeta?.updatedAt),
                  pushedAt: pickLaterTs(prevMeta?.pushedAt, incMeta?.pushedAt),
                  latestReleaseAt: pickLaterTs(prevMeta?.latestReleaseAt, incMeta?.latestReleaseAt),
                  latestReleaseTag: incReleaseOlder
                    ? (prevMeta?.latestReleaseTag ?? incMeta?.latestReleaseTag ?? null)
                    : prevReleaseOlder
                      ? (incMeta?.latestReleaseTag ?? prevMeta?.latestReleaseTag ?? null)
                      : (incMeta?.latestReleaseTag ?? prevMeta?.latestReleaseTag ?? null),
                  license: normalizeLicense(incMeta?.license) ?? normalizeLicense(prevMeta?.license),
                  language: incMeta?.language ?? prevMeta?.language ?? null,
                  defaultBranch: incMeta?.defaultBranch ?? prevMeta?.defaultBranch ?? null,
                }
              : null;
          if (idx < existingCount) {
            existingDoubleCountedDownloads += Math.min(
              Math.max(prevMeta?.downloads ?? 0, 0),
              Math.max(incMeta?.downloads ?? 0, 0),
            );
          }
          const chosenUrl = preferIncomingUrl ? pair.canonicalUrl : (prevPair?.canonicalUrl ?? prev.url);
          mergedSources[existingIdx] = {
            ...prev,
            url: chosenUrl,
            githubMeta: mergedMeta,
            crawledAt: parseTs(s.crawledAt) > parseTs(prev.crawledAt) ? s.crawledAt : prev.crawledAt,
          };
          seenSrc.add(`${prev.platform}|${chosenUrl}`);
          seenSrc.add(`${s.platform}|${s.url}`);
          collapsedSkillhubCount += 1;
          continue;
        }
        const normalizedUrl = pair.canonicalUrl;
        const rawLic = s.githubMeta?.license;
        const normLic = rawLic !== undefined ? normalizeLicense(rawLic) : undefined;
        const normalized =
          normalizedUrl !== s.url || (s.githubMeta && normLic !== rawLic)
            ? {
                ...s,
                url: normalizedUrl,
                ...(s.githubMeta && normLic !== rawLic
                  ? { githubMeta: { ...s.githubMeta, license: normLic ?? null } }
                  : {}),
              }
            : s;
        skillhubByPair.set(pairKey, mergedSources.length);
        mergedSources.push(normalized);
        seenSrc.add(`${s.platform}|${normalizedUrl}`);
        seenSrc.add(`${s.platform}|${s.url}`);
        continue;
      }
    }
    const key = `${s.platform}|${s.url}`;
    if (!seenSrc.has(key)) {
      seenSrc.add(key);
      const rawLic = s.githubMeta?.license;
      const normLic = rawLic !== undefined ? normalizeLicense(rawLic) : undefined;
      mergedSources.push(
        s.githubMeta && normLic !== rawLic
          ? { ...s, githubMeta: { ...s.githubMeta, license: normLic ?? null } }
          : s,
      );
    }
  }
  const mergedAliases = [...(existing.aliases ?? [])];
  const seenAlias = new Set(mergedAliases.map((a) => `${a.source}|${a.url}`));
  for (const a of incoming.aliases ?? []) {
    const key = `${a.source}|${a.url}`;
    if (!seenAlias.has(key)) {
      seenAlias.add(key);
      mergedAliases.push(a);
    }
  }
  const mergedCrawlIsos = [
    ...(existing.provenance?.sources ?? []),
    ...(incoming.provenance?.sources ?? []),
    ...mergedSources,
  ]
    .map((s) => {
      const ms = parseTs(s.crawledAt);
      return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
    })
    .filter((v): v is string => Boolean(v));
  const toValidIso = (d: Date | string | null | undefined): string | null => {
    if (!d) return null;
    const ms = parseTs(d);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
  };
  const mergedVersions = [...(existing.versions ?? [])];
  for (const iv of incoming.versions ?? []) {
    const ivIsTrustedReg = isTrustedRegistryPlatform(iv.source);
    const ivSafeIso = ivIsTrustedReg
      ? resolveUpstreamUpdatedAt(toValidIso(iv.publishedAt), mergedCrawlIsos)
      : null;
    const sameHashIdx = mergedVersions.findIndex((ev) => ev.contentHash === iv.contentHash);
    if (sameHashIdx >= 0) {
      const ev = mergedVersions[sameHashIdx];
      const evIsTrustedReg = isTrustedRegistryPlatform(ev.source);
      const evSafeIso = evIsTrustedReg
        ? resolveUpstreamUpdatedAt(toValidIso(ev.publishedAt), mergedCrawlIsos)
        : null;
      if (
        ivSafeIso &&
        (!evSafeIso || Date.parse(ivSafeIso) > Date.parse(evSafeIso))
      ) {
        mergedVersions[sameHashIdx] = {
          ...ev,
          source: iv.source,
          publishedAt: new Date(ivSafeIso),
          labelSource: iv.labelSource ?? ev.labelSource,
        };
      }
      continue;
    }
    const exactExists = mergedVersions.some(
      (ev) => ev.contentHash === iv.contentHash && ev.source === iv.source,
    );
    if (!exactExists) {
      mergedVersions.push(iv);
    }
  }
  return {
    ...existing,
    versions: mergedVersions,
    aliases: mergedAliases,
    package: existing.package ?? incoming.package,
    provenance: {
      ...existing.provenance,
      sources: mergedSources,
    },
    stats: {
      ...existing.stats,
      sourceCount: mergedSources.length,
      totalDownloads: (() => {
        const allHaveDownloads =
          mergedSources.length > 0 && mergedSources.every((s) => typeof s.githubMeta?.downloads === "number");
        const sumSourceDownloads = mergedSources.reduce(
          (acc, s) => acc + (typeof s.githubMeta?.downloads === "number" && s.githubMeta.downloads > 0 ? s.githubMeta.downloads : 0),
          0,
        );
        if (collapsedSkillhubCount > 0 && allHaveDownloads) return sumSourceDownloads;
        if (existingDoubleCountedDownloads > 0) {
          return Math.max(
            sumSourceDownloads,
            Math.max(0, (existing.stats?.totalDownloads ?? 0) - existingDoubleCountedDownloads),
            incoming.stats?.totalDownloads ?? 0,
          );
        }
        return Math.max(existing.stats?.totalDownloads ?? 0, incoming.stats?.totalDownloads ?? 0, sumSourceDownloads);
      })(),
      totalInstalls: Math.max(existing.stats?.totalInstalls ?? 0, incoming.stats?.totalInstalls ?? 0),
    },
  };
}

export function mergeUpsertSkills(skills: CanonicalSkill[]): void {
  if (skills.length === 0) return;
  const d = db();
  const sel = d.prepare("SELECT data FROM skills WHERE id = ?");
  const ins = d.prepare(
    "INSERT OR REPLACE INTO skills (id, skill_md_sha256, name, domain, source_count, total_downloads, first_seen, data) VALUES (?,?,?,?,?,?,?,?)",
  );
  const runBatch = () => {
    for (const incoming of skills) {
      const row = sel.get(incoming.id) as { data?: string } | undefined;
      let finalSkill = incoming;
      if (row?.data) {
        try {
          finalSkill = mergeCanonicalSkill(JSON.parse(row.data) as CanonicalSkill, incoming);
        } catch {
          finalSkill = mergeCanonicalSkill(incoming, { ...incoming, provenance: { ...incoming.provenance, sources: [] }, aliases: [] });
        }
      } else {
        finalSkill = mergeCanonicalSkill(incoming, { ...incoming, provenance: { ...incoming.provenance, sources: [] }, aliases: [] });
      }
      ins.run(
        finalSkill.id,
        finalSkill.provenance?.sources?.[0]?.skillMdSha256 ?? null,
        finalSkill.name,
        finalSkill.domain ?? null,
        finalSkill.provenance?.sources?.length ?? 0,
        finalSkill.stats?.totalDownloads ?? 0,
        isoFirstSeen(finalSkill),
        JSON.stringify(finalSkill),
      );
    }
  };
  if (d.isTransaction) {
    runBatch();
    return;
  }
  d.exec("BEGIN IMMEDIATE");
  try {
    runBatch();
    d.exec("COMMIT");
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch { }
    throw e;
  }
}

export function upsertSkills(skills: CanonicalSkill[]): void {
  if (skills.length === 0) return;
  const d = db();
  const ins = d.prepare(
    "INSERT OR REPLACE INTO skills (id, skill_md_sha256, name, domain, source_count, total_downloads, first_seen, data) VALUES (?,?,?,?,?,?,?,?)",
  );
  const runBatch = () => {
    for (const s of skills) {
      ins.run(
        s.id,
        s.provenance?.sources?.[0]?.skillMdSha256 ?? null,
        s.name,
        s.domain ?? null,
        s.provenance?.sources?.length ?? 0,
        s.stats?.totalDownloads ?? 0,
        isoFirstSeen(s),
        JSON.stringify(s),
      );
    }
  };
  if (d.isTransaction) {
    runBatch();
    return;
  }
  d.exec("BEGIN IMMEDIATE");
  try {
    runBatch();
    d.exec("COMMIT");
  } catch (e) {
    try { d.exec("ROLLBACK"); } catch { }
    throw e;
  }
}

export function saveCorpus(skills: CanonicalSkill[]): void {
  const d = db();
  const ins = d.prepare(
    "INSERT OR REPLACE INTO skills (id, skill_md_sha256, name, domain, source_count, total_downloads, first_seen, data) VALUES (?,?,?,?,?,?,?,?)",
  );
  withTransaction(() => {
    d.exec("DELETE FROM skills");
    for (const s of skills) {
      ins.run(
        s.id,
        s.provenance?.sources?.[0]?.skillMdSha256 ?? null,
        s.name,
        s.domain ?? null,
        s.provenance?.sources?.length ?? 0,
        s.stats?.totalDownloads ?? 0,
        isoFirstSeen(s),
        JSON.stringify(s),
      );
    }
  });
}

export function getSkillsBySha(sha: string): CanonicalSkill[] {
  const rows = db().prepare("SELECT data FROM skills WHERE skill_md_sha256 = ?").all(sha) as { data: string }[];
  return rows.map((r) => JSON.parse(r.data) as CanonicalSkill);
}

export function countSkills(): number {
  return (db().prepare("SELECT COUNT(*) AS n FROM skills").get() as { n: number }).n;
}
