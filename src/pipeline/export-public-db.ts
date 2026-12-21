import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { resolveV3DbPath, upsertFtsRow } from "../core/db.js";
import { isV4CleanDb, parseStringArray, parseV4Credentials, upsertV4FtsRow } from "../core/schema-v4.js";
import { filterUserFacingConfigEnvVars } from "../core/skill-card.js";
import { auditV3Db } from "./audit-db.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_OUT_PATH = path.join(MODULE_ROOT, "data/corpus/skills-public-index.db");

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

export function exportPublicIndexDb(
  srcPath = resolveV3DbPath(),
  outPath = DEFAULT_OUT_PATH,
  writeGzip = true,
  opts: { skipAudit?: boolean } = {},
): { outPath: string; gzPath: string | null; objects: number; dbBytes: number; gzBytes: number } {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedOut = path.resolve(outPath);
  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`Source database not found at ${srcPath}`);
  }
  const realSrc = fs.realpathSync(resolvedSrc);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const realOutDir = fs.realpathSync(path.dirname(resolvedOut));
  const canonicalOut = path.join(realOutDir, path.basename(resolvedOut));
  if (
    resolvedSrc === resolvedOut ||
    realSrc === canonicalOut ||
    (fs.existsSync(resolvedOut) && fs.realpathSync(resolvedOut) === realSrc)
  ) {
    throw new Error("Output path must not alias source database path");
  }
  const outBase = path.basename(canonicalOut);
  if (outBase === "skills-v3.db" || outBase === "skills-demo.db") {
    throw new Error(`Refusing to overwrite protected database filename: ${outBase}`);
  }
  const tmpSuffix = `.tmp-${process.pid}-${Date.now()}`;
  const tmpDbPath = `${canonicalOut}${tmpSuffix}`;
  const tmpGzPath = `${canonicalOut}.gz${tmpSuffix}`;
  const cleanupTemp = (): void => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = `${tmpDbPath}${suffix}`;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (fs.existsSync(tmpGzPath)) fs.unlinkSync(tmpGzPath);
  };
  cleanupTemp();

  const srcDb = new DatabaseSync(realSrc, { readOnly: true });
  try {
    srcDb.exec(`VACUUM INTO '${tmpDbPath.replace(/'/g, "''")}'`);
  } catch (err) {
    cleanupTemp();
    throw err;
  } finally {
    srcDb.close();
  }

  const db = new DatabaseSync(tmpDbPath);
  if (!opts.skipAudit) {
    const audit = auditV3Db(db);
    if (!audit.ok) {
      db.close();
      cleanupTemp();
      const failed = audit.checks
        .filter((c) => c.severity === "error" && c.count > 0)
        .map((c) => `${c.id}=${c.count}`)
        .join(", ");
      throw new Error(`Source DB failed pre-export integrity audit: ${failed}. Run repair-sources or pass --skip-audit.`);
    }
  }
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("BEGIN");
  try {
    const isV4 = isV4CleanDb(db);
    const verCols = new Set(
      (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
    );
    const stripAssignments = ["skill_md = ''", "zip_key = NULL"];
    if (verCols.has("static_facts_json")) stripAssignments.push("static_facts_json = NULL");
    if (verCols.has("llm_semantics_json")) stripAssignments.push("llm_semantics_json = NULL");
    if (verCols.has("pipeline_meta")) stripAssignments.push("pipeline_meta = '{}'");
    db.exec(`UPDATE object_versions SET ${stripAssignments.join(", ")}`);

    if (!isV4 && verCols.has("access_profile_json")) {
      const accessRows = db
        .prepare("SELECT version_id, access_profile_json FROM object_versions WHERE access_profile_json IS NOT NULL")
        .all() as { version_id: string; access_profile_json: string }[];
      const updAccess = db.prepare("UPDATE object_versions SET access_profile_json = ? WHERE version_id = ?");
      for (const row of accessRows) {
        try {
          const parsed = JSON.parse(row.access_profile_json) as Record<string, unknown>;
          if (
            parsed.external_api &&
            typeof parsed.external_api === "object" &&
            !Array.isArray(parsed.external_api)
          ) {
            const ext = parsed.external_api as Record<string, unknown>;
            parsed.external_api = { required: Boolean(ext.required), evidence: [] };
            updAccess.run(JSON.stringify(parsed), row.version_id);
          }
        } catch {
        }
      }
    }
    db.exec("DELETE FROM excluded_fingerprints");
    db.exec("DELETE FROM objects_fts");

    const objs = db
      .prepare("SELECT object_id, name, summary, primary_version_id FROM objects")
      .all() as { object_id: string; name: string; summary: string; primary_version_id: string }[];

    if (isV4) {
      const capCol = verCols.has("capabilities") ? "capabilities" : "'[]' AS capabilities";
      const inCol = verCols.has("expected_input") ? "expected_input" : "'' AS expected_input";
      const verStmt = db.prepare(
        `SELECT ${capCol}, ${inCol}, credentials, config_env_vars FROM object_versions WHERE version_id = ?`,
      );
      for (const obj of objs) {
        const ver = verStmt.get(obj.primary_version_id) as
          | {
              capabilities: string | null;
              expected_input: string | null;
              credentials: string | null;
              config_env_vars: string | null;
            }
          | undefined;
        const envVars = [
          ...new Set([
            ...parseV4Credentials(ver?.credentials).map((c) => c.envVar).filter((x): x is string => Boolean(x)),
            ...filterUserFacingConfigEnvVars(parseStringArray(ver?.config_env_vars)),
          ]),
        ];
        upsertV4FtsRow(db, {
          objectId: obj.object_id,
          name: obj.name,
          summary: obj.summary,
          capabilities: parseStringArray(ver?.capabilities),
          expectedInput: ver?.expected_input ?? "",
          envVars,
          skillMd: "",
        });
      }
    } else {
      const facetStmt = db.prepare(
        "SELECT facet_type, value FROM object_facets WHERE object_id = ? AND facet_type IN ('tag', 'env_var')",
      );
      for (const obj of objs) {
        const facets = facetStmt.all(obj.object_id) as { facet_type: string; value: string }[];
        const tags = facets.filter((f) => f.facet_type === "tag").map((f) => f.value);
        const envVars = facets.filter((f) => f.facet_type === "env_var").map((f) => f.value);
        upsertFtsRow(db, {
          objectId: obj.object_id,
          name: obj.name,
          summary: obj.summary,
          tags,
          envVars,
          skillMd: "",
        });
      }
    }

    db.exec("INSERT INTO objects_fts(objects_fts) VALUES('rebuild')");
    db.prepare("DELETE FROM meta WHERE key = 'gcs_bucket'").run();
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('distribution_mode', 'public-metadata-index')").run();
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('exported_at', ?)").run(new Date().toISOString());
    db.exec("COMMIT");
    db.exec("VACUUM");
    db.close();

    const dbBytes = fs.statSync(tmpDbPath).size;
    let gzPath: string | null = null;
    let gzBytes = 0;
    if (writeGzip) {
      gzPath = `${resolvedOut}.gz`;
      const gz = zlib.gzipSync(fs.readFileSync(tmpDbPath), { level: 9 });
      fs.writeFileSync(tmpGzPath, gz);
      gzBytes = gz.byteLength;
    }

    for (const suffix of ["-wal", "-shm"]) {
      const p = `${canonicalOut}${suffix}`;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    fs.renameSync(tmpDbPath, canonicalOut);
    if (gzPath) {
      fs.renameSync(tmpGzPath, `${canonicalOut}.gz`);
    }

    return { outPath: resolvedOut, gzPath, objects: objs.length, dbBytes, gzBytes };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
    }
    try {
      db.close();
    } catch {
    }
    cleanupTemp();
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const src = readArg("--src") ?? resolveV3DbPath();
  const out = readArg("--out") ?? DEFAULT_OUT_PATH;
  const noGzip = process.argv.includes("--no-gzip");
  const skipAudit = process.argv.includes("--skip-audit");
  const res = exportPublicIndexDb(src, out, !noGzip, { skipAudit });
  console.log(
    `Exported metadata-only index (${res.objects} objects): ${(res.dbBytes / (1024 * 1024)).toFixed(2)} MB` +
      (res.gzPath ? `, gzip ${(res.gzBytes / (1024 * 1024)).toFixed(2)} MB -> ${res.gzPath}` : ""),
  );
}
