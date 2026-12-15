import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { resolveV3DbPath, upsertFtsRow } from "../core/db.js";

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
): { outPath: string; gzPath: string | null; objects: number; dbBytes: number; gzBytes: number } {
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Source database not found at ${srcPath}`);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${outPath}${suffix}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  const srcDb = new DatabaseSync(srcPath, { readOnly: true });
  try {
    srcDb.exec(`VACUUM INTO '${outPath.replace(/'/g, "''")}'`);
  } finally {
    srcDb.close();
  }

  const db = new DatabaseSync(outPath);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("BEGIN");
  try {
    db.exec("UPDATE object_versions SET skill_md = '', zip_key = NULL");
    db.exec("DELETE FROM objects_fts");

    const objs = db
      .prepare("SELECT object_id, name, summary FROM objects")
      .all() as { object_id: string; name: string; summary: string }[];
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

    db.prepare("DELETE FROM meta WHERE key = 'gcs_bucket'").run();
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('distribution_mode', 'public-metadata-index')").run();
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('exported_at', ?)").run(new Date().toISOString());
    db.exec("COMMIT");
    db.exec("VACUUM");
    db.close();

    const dbBytes = fs.statSync(outPath).size;
    let gzPath: string | null = null;
    let gzBytes = 0;
    if (writeGzip) {
      gzPath = `${outPath}.gz`;
      const gz = zlib.gzipSync(fs.readFileSync(outPath), { level: 9 });
      fs.writeFileSync(gzPath, gz);
      gzBytes = gz.byteLength;
    }

    return { outPath, gzPath, objects: objs.length, dbBytes, gzBytes };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
    }
    db.close();
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const src = readArg("--src") ?? resolveV3DbPath();
  const out = readArg("--out") ?? DEFAULT_OUT_PATH;
  const noGzip = process.argv.includes("--no-gzip");
  const res = exportPublicIndexDb(src, out, !noGzip);
  console.log(
    `Exported metadata-only index (${res.objects} objects): ${(res.dbBytes / (1024 * 1024)).toFixed(2)} MB` +
      (res.gzPath ? `, gzip ${(res.gzBytes / (1024 * 1024)).toFixed(2)} MB -> ${res.gzPath}` : ""),
  );
}
