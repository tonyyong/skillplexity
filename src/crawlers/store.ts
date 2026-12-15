import { DatabaseSync } from "node:sqlite";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import type { CanonicalSkill } from "../identity/types.js";
import { isSoftHidden } from "./audit.js";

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
  const mergedSources = [...(existing.provenance?.sources ?? [])];
  const seenSrc = new Set(mergedSources.map((s) => `${s.platform}|${s.url}`));
  for (const s of incoming.provenance?.sources ?? []) {
    const key = `${s.platform}|${s.url}`;
    if (!seenSrc.has(key)) {
      seenSrc.add(key);
      mergedSources.push(s);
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
  return {
    ...existing,
    aliases: mergedAliases,
    package: existing.package ?? incoming.package,
    provenance: {
      ...existing.provenance,
      sources: mergedSources,
    },
    stats: {
      ...existing.stats,
      sourceCount: mergedSources.length,
      totalDownloads: Math.max(existing.stats?.totalDownloads ?? 0, incoming.stats?.totalDownloads ?? 0),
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
          finalSkill = incoming;
        }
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

export function loadVisibleCorpus(): CanonicalSkill[] {
  return loadCorpus().filter((s) => !isSoftHidden(s));
}
