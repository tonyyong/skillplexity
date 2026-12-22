import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { computeCleanPackageSha256 } from "../core/version-resolver.js";
import { expandSkillHubExclusionAliases } from "../core/skill-card.js";
import type { CanonicalSkill } from "../identity/types.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_V3_DB_PATH = path.join(MODULE_ROOT, "data/corpus/skills-v3.db");
const DEFAULT_OPT_OUT_PATH = path.join(MODULE_ROOT, "data/opt-out-sources.json");

interface OptOutEntry {
  objectId?: string;
  skillId?: string;
  fingerprint?: string;
  sourceUrl?: string;
}

export interface ExcludedCatalogLookup {
  fingerprints: Set<string>;
  urls: Set<string>;
  objectIds: Set<string>;
  optedOutSkillIds: Set<string>;
}

export function normalizeExclusionUrl(raw: string | null | undefined): string {
  return String(raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

export function isUrlExcluded(rawUrl: string, excludedUrls: ReadonlySet<string>): boolean {
  const norm = normalizeExclusionUrl(rawUrl);
  if (!norm) return false;
  if (excludedUrls.has(norm)) return true;
  for (const alias of expandSkillHubExclusionAliases(rawUrl)) {
    if (excludedUrls.has(alias)) return true;
  }
  const schemeIdx = norm.indexOf("://");
  const hostStart = schemeIdx >= 0 ? schemeIdx + 3 : 0;
  const firstPathSlash = norm.indexOf("/", hostStart);
  if (firstPathSlash < 0) return false;
  let slashIdx = norm.lastIndexOf("/");
  while (slashIdx > firstPathSlash) {
    const prefix = norm.slice(0, slashIdx);
    if (excludedUrls.has(prefix)) return true;
    slashIdx = norm.lastIndexOf("/", slashIdx - 1);
  }
  return false;
}

export function loadExcludedCatalogLookup(
  opts: { v3DbPath?: string; optOutPath?: string } = {},
): ExcludedCatalogLookup {
  const fingerprints = new Set<string>();
  const urls = new Set<string>();
  const objectIds = new Set<string>();
  const optedOutSkillIds = new Set<string>();

  const optOutPath = opts.optOutPath ?? DEFAULT_OPT_OUT_PATH;
  if (fs.existsSync(optOutPath)) {
    try {
      const entries = JSON.parse(fs.readFileSync(optOutPath, "utf8")) as OptOutEntry[];
      if (Array.isArray(entries)) {
        for (const e of entries) {
          if (e.fingerprint) {
            fingerprints.add(e.fingerprint);
            if (e.fingerprint.startsWith("skill:")) {
              const sid = e.fingerprint.slice(6).trim();
              if (sid) optedOutSkillIds.add(sid);
            }
          }
          if (e.skillId) optedOutSkillIds.add(e.skillId);
          const u = normalizeExclusionUrl(e.sourceUrl);
          if (u && e.sourceUrl) {
            urls.add(u);
            for (const alias of expandSkillHubExclusionAliases(e.sourceUrl)) urls.add(alias);
          }
          if (e.objectId) objectIds.add(e.objectId);
        }
      }
    } catch {
    }
  }

  const envDbPath = process.env.SKILLS_DB_PATH?.trim() || process.env.SKILLS_V3_DB_PATH?.trim();
  const dbPath = opts.v3DbPath ?? (envDbPath ? path.resolve(envDbPath) : DEFAULT_V3_DB_PATH);
  if (fs.existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare("SELECT fingerprint, source_url, object_id, skill_id, reason FROM excluded_fingerprints")
        .all() as {
        fingerprint: string | null;
        source_url: string | null;
        object_id?: string | null;
        skill_id?: string | null;
        reason?: string | null;
      }[];
      for (const r of rows) {
        if (r.fingerprint) fingerprints.add(r.fingerprint);
        const u = normalizeExclusionUrl(r.source_url);
        if (u) {
          urls.add(u);
          if (r.source_url) {
            for (const alias of expandSkillHubExclusionAliases(r.source_url)) urls.add(alias);
          }
        }
        if (r.object_id && /takedown|opt-out/i.test(r.reason ?? "")) {
          objectIds.add(r.object_id);
        }
        if (r.skill_id && /takedown|opt-out/i.test(r.reason ?? "")) {
          optedOutSkillIds.add(r.skill_id);
        }
        if (r.fingerprint && r.fingerprint.startsWith("skill:") && /takedown|opt-out/i.test(r.reason ?? "")) {
          const sid = r.fingerprint.slice(6).trim();
          if (sid) optedOutSkillIds.add(sid);
        }
      }

      if (objectIds.size > 0) {
        const placeholders = [...objectIds].map(() => "?").join(",");
        const ids = [...objectIds];
        try {
          const verRows = db
            .prepare(`SELECT skill_id FROM object_versions WHERE object_id IN (${placeholders})`)
            .all(...ids) as { skill_id: string | null }[];
          for (const vr of verRows) {
            if (vr.skill_id) optedOutSkillIds.add(vr.skill_id);
          }
        } catch {
        }
        try {
          const aliasRows = db
            .prepare(`SELECT skill_id FROM skill_aliases WHERE object_id IN (${placeholders})`)
            .all(...ids) as { skill_id: string | null }[];
          for (const ar of aliasRows) {
            if (ar.skill_id) optedOutSkillIds.add(ar.skill_id);
          }
        } catch {
        }
        try {
          const legRows = db
            .prepare(`SELECT skill_id FROM legacy_id_map WHERE object_id IN (${placeholders})`)
            .all(...ids) as { skill_id: string | null }[];
          for (const lr of legRows) {
            if (lr.skill_id) optedOutSkillIds.add(lr.skill_id);
          }
        } catch {
        }
      }
    } catch {
    } finally {
      try {
        db?.close();
      } catch {
      }
    }
  }

  return { fingerprints, urls, objectIds, optedOutSkillIds };
}

export function isCanonicalSkillExcluded(
  skill: CanonicalSkill,
  lookup: ExcludedCatalogLookup,
): boolean {
  if (
    lookup.fingerprints.size === 0 &&
    lookup.urls.size === 0 &&
    lookup.optedOutSkillIds.size === 0
  ) {
    return false;
  }
  if (lookup.optedOutSkillIds.has(skill.id)) return true;

  const activeVer =
    skill.versions.find((v) => v.versionId === skill.currentVersion) ?? skill.versions[0];
  const primarySrc = skill.provenance.sources[0];
  const pkgFiles = skill.package?.files ?? primarySrc?.files ?? [];
  const cleanPkgSha = pkgFiles.length > 0 ? computeCleanPackageSha256(pkgFiles) : null;
  const activeFps = [
    cleanPkgSha,
    primarySrc?.packageSha,
    primarySrc?.skillMdSha256,
    activeVer?.contentHash,
  ].filter((v): v is string => Boolean(v));

  for (const fp of activeFps) {
    if (lookup.fingerprints.has(fp)) return true;
  }
  if (activeFps.length === 0 && lookup.fingerprints.has(skill.id)) {
    return true;
  }

  for (const src of skill.provenance.sources) {
    if (src.url && isUrlExcluded(src.url, lookup.urls)) return true;
    if (src.upstreamUrl && isUrlExcluded(src.upstreamUrl, lookup.urls)) return true;
  }
  return false;
}
