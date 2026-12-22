import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openV3Db, resolveV3DbPath } from "../core/db.js";
import { packagesDirPath } from "../crawlers/package-store.js";
import { hasTable, isV4CleanDb, openV4Db } from "../core/schema-v4.js";
import { expandSkillHubExclusionAliases } from "../core/skill-card.js";
import { getGcsBucketName, toGcsObjectKey } from "../server/package-storage.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_OPT_OUT_PATH = path.join(MODULE_ROOT, "data/opt-out-sources.json");

export interface OptOutRecord {
  objectId: string;
  skillId?: string;
  fingerprint: string;
  sourceUrl: string;
  reason: string;
  addedAt: string;
}

export interface TakedownResult {
  removedObjectIds: string[];
  recordedFingerprints: string[];
  recordedUrls: string[];
  deletedLocalZips: string[];
  deletedGcsZips: string[];
}

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

export function executeTakedown(opts: {
  idOrUrl: string;
  reason: string;
  dbPath?: string;
  optOutPath?: string;
  packagesDir?: string;
  deleteGcs?: boolean;
}): TakedownResult {
  const dbPath = opts.dbPath ?? resolveV3DbPath();
  const optOutPath = opts.optOutPath ?? DEFAULT_OPT_OUT_PATH;
  const packagesDir = opts.packagesDir ?? packagesDirPath();
  let detectV4 = false;
  if (fs.existsSync(dbPath)) {
    const probe = new DatabaseSync(dbPath, { readOnly: true });
    try {
      detectV4 = isV4CleanDb(probe);
    } finally {
      probe.close();
    }
  }
  const db = detectV4 ? openV4Db(dbPath, false) : openV3Db(dbPath, false);
  const hasLegacyIdMap = !detectV4 && hasTable(db, "legacy_id_map");
  const hasSkillAliases = detectV4 && hasTable(db, "skill_aliases");
  const verCols = new Set(
    (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
  );
  const hasSkillMdShaCol = verCols.has("skill_md_sha256");
  const nowIso = new Date().toISOString();
  const needle = opts.idOrUrl.trim();
  const isUrlNeedle = needle.startsWith("http://") || needle.startsWith("https://");
  const normNeedle = normalizeUrl(needle);

  const targetIds = new Set<string>();
  const direct = db
    .prepare("SELECT object_id FROM objects WHERE object_id = ?")
    .get(needle) as { object_id: string } | undefined;
  if (direct) targetIds.add(direct.object_id);

  const byVerSkill = db
    .prepare("SELECT object_id FROM object_versions WHERE skill_id = ?")
    .all(needle) as { object_id: string }[];
  for (const r of byVerSkill) targetIds.add(r.object_id);

  if (hasLegacyIdMap) {
    const byLegacy = db
      .prepare("SELECT object_id FROM legacy_id_map WHERE skill_id = ?")
      .all(needle) as { object_id: string }[];
    for (const r of byLegacy) targetIds.add(r.object_id);
  }

  if (hasSkillAliases) {
    const byAlias = db
      .prepare("SELECT object_id FROM skill_aliases WHERE skill_id = ?")
      .all(needle) as { object_id: string }[];
    for (const r of byAlias) targetIds.add(r.object_id);
  }

  if (isUrlNeedle) {
    const needleVariants = new Set<string>([normNeedle, ...expandSkillHubExclusionAliases(needle)]);
    const srcRows = db
      .prepare("SELECT object_id, url FROM object_sources")
      .all() as { object_id: string; url: string }[];
    for (const r of srcRows) {
      const normSrc = normalizeUrl(r.url);
      const srcAliases = expandSkillHubExclusionAliases(r.url);
      const matched =
        needleVariants.has(normSrc) ||
        srcAliases.some((a) => needleVariants.has(a)) ||
        normSrc.startsWith(`${normNeedle}/`);
      if (matched) {
        targetIds.add(r.object_id);
      }
    }
  }

  const recordedFingerprints: string[] = [];
  const recordedUrls: string[] = [];
  const candidateZips = new Set<string>();
  const newOptOuts: OptOutRecord[] = [];

  db.exec("BEGIN");
  try {
    const insExcluded = db.prepare(
      `INSERT OR REPLACE INTO excluded_fingerprints
       (fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    );

    for (const objectId of targetIds) {
      const obj = db
        .prepare("SELECT object_id, name FROM objects WHERE object_id = ?")
        .get(objectId) as { object_id: string; name: string } | undefined;
      if (!obj) continue;

      const versions = db
        .prepare(
          hasSkillMdShaCol
            ? "SELECT skill_id, clean_package_sha256, skill_md_sha256, '' AS skill_md, zip_key FROM object_versions WHERE object_id = ?"
            : "SELECT skill_id, clean_package_sha256, NULL AS skill_md_sha256, skill_md, zip_key FROM object_versions WHERE object_id = ?",
        )
        .all(objectId) as {
          skill_id: string;
          clean_package_sha256: string | null;
          skill_md_sha256: string | null;
          skill_md: string | null;
          zip_key: string | null;
        }[];

      const sources = db
        .prepare("SELECT url FROM object_sources WHERE object_id = ?")
        .all(objectId) as { url: string }[];

      const objUrls = [...new Set(sources.map((s) => normalizeUrl(s.url)).filter(Boolean))];
      const primaryUrl = objUrls[0] ?? (isUrlNeedle ? normNeedle : "");
      for (const u of objUrls) {
        recordedUrls.push(u);
      }

      const fps = new Set<string>();
      for (const v of versions) {
        if (v.clean_package_sha256) fps.add(v.clean_package_sha256);
        if (v.skill_md_sha256) fps.add(v.skill_md_sha256);
        else if (v.skill_md && v.skill_md.trim().length > 0) {
          fps.add(crypto.createHash("sha256").update(v.skill_md, "utf8").digest("hex"));
        }
        if (v.zip_key) candidateZips.add(path.basename(v.zip_key));
      }
      if (fps.size === 0) fps.add(objectId);

      for (const fp of fps) {
        insExcluded.run(
          fp,
          objectId,
          versions.at(0)?.skill_id ?? objectId,
          obj.name,
          primaryUrl,
          `takedown:${opts.reason}`,
          nowIso,
        );
        recordedFingerprints.push(fp);
        newOptOuts.push({
          objectId,
          fingerprint: fp,
          sourceUrl: primaryUrl,
          reason: opts.reason,
          addedAt: nowIso,
        });
      }

      for (const u of objUrls) {
        insExcluded.run(
          `url:${u}`,
          objectId,
          versions.at(0)?.skill_id ?? objectId,
          obj.name,
          u,
          `takedown:${opts.reason}`,
          nowIso,
        );
        newOptOuts.push({
          objectId,
          fingerprint: `url:${u}`,
          sourceUrl: u,
          reason: opts.reason,
          addedAt: nowIso,
        });
      }

      const objSkillIds = new Set<string>();
      for (const v of versions) {
        if (v.skill_id) objSkillIds.add(v.skill_id);
      }
      if (hasSkillAliases) {
        const aliasRows = db
          .prepare("SELECT skill_id FROM skill_aliases WHERE object_id = ?")
          .all(objectId) as { skill_id: string | null }[];
        for (const ar of aliasRows) {
          if (ar.skill_id) objSkillIds.add(ar.skill_id);
        }
      }
      if (hasLegacyIdMap) {
        const legRows = db
          .prepare("SELECT skill_id FROM legacy_id_map WHERE object_id = ?")
          .all(objectId) as { skill_id: string | null }[];
        for (const lr of legRows) {
          if (lr.skill_id) objSkillIds.add(lr.skill_id);
        }
      }

      for (const sid of objSkillIds) {
        insExcluded.run(
          `skill:${sid}`,
          objectId,
          sid,
          obj.name,
          primaryUrl,
          `takedown:${opts.reason}`,
          nowIso,
        );
        newOptOuts.push({
          objectId,
          skillId: sid,
          fingerprint: `skill:${sid}`,
          sourceUrl: primaryUrl,
          reason: opts.reason,
          addedAt: nowIso,
        });
      }

      db.prepare("DELETE FROM objects_fts WHERE object_id = ?").run(objectId);
      if (hasLegacyIdMap) {
        db.prepare("DELETE FROM legacy_id_map WHERE object_id = ?").run(objectId);
      }
      db.prepare("DELETE FROM objects WHERE object_id = ?").run(objectId);
    }

    if (isUrlNeedle) {
      insExcluded.run(`url:${normNeedle}`, null, null, "", normNeedle, `takedown:${opts.reason}`, nowIso);
      recordedUrls.push(normNeedle);
      newOptOuts.push({
        objectId: "",
        fingerprint: `url:${normNeedle}`,
        sourceUrl: normNeedle,
        reason: opts.reason,
        addedAt: nowIso,
      });
    }

    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
    }
    db.close();
    throw err;
  }

  const deletedLocalZips: string[] = [];
  const deletedGcsZips: string[] = [];
  const bucket = opts.deleteGcs !== false ? getGcsBucketName() : "";
  const checkZipRef = db.prepare("SELECT 1 FROM object_versions WHERE zip_key = ? LIMIT 1");
  for (const zipBase of candidateZips) {
    const gcsKey = toGcsObjectKey(zipBase);
    if (!checkZipRef.get(gcsKey)) {
      const zipPath = path.join(packagesDir, zipBase);
      if (fs.existsSync(zipPath)) {
        fs.unlinkSync(zipPath);
        deletedLocalZips.push(zipBase);
      }
      if (bucket) {
        try {
          execFileSync("gcloud", ["storage", "rm", `gs://${bucket}/${gcsKey}`], { stdio: "ignore" });
          deletedGcsZips.push(gcsKey);
        } catch {
        }
      }
    }
  }
  db.close();

  if (newOptOuts.length > 0) {
    let existing: OptOutRecord[] = [];
    if (fs.existsSync(optOutPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(optOutPath, "utf8")) as OptOutRecord[];
        if (Array.isArray(parsed)) existing = parsed;
      } catch {
      }
    }
    const existingKeys = new Set(existing.map((e) => `${e.objectId}|${e.fingerprint}|${e.sourceUrl}`));
    for (const rec of newOptOuts) {
      const k = `${rec.objectId}|${rec.fingerprint}|${rec.sourceUrl}`;
      if (!existingKeys.has(k)) {
        existing.push(rec);
        existingKeys.add(k);
      }
    }
    fs.mkdirSync(path.dirname(optOutPath), { recursive: true });
    fs.writeFileSync(optOutPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  }

  return {
    removedObjectIds: [...targetIds],
    recordedFingerprints: [...new Set(recordedFingerprints)],
    recordedUrls: [...new Set(recordedUrls)],
    deletedLocalZips,
    deletedGcsZips,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const idOrUrl = readArg("--id") ?? readArg("--url");
  const reason = readArg("--reason") ?? "author-opt-out";
  if (!idOrUrl) {
    console.error("Usage: npm run takedown -- --id <objectId-or-url> [--reason <reason>]");
    process.exit(1);
  }
  const result = executeTakedown({ idOrUrl, reason });
  console.log(JSON.stringify(result, null, 2));
}
