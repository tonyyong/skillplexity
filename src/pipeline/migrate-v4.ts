#!/usr/bin/env tsx
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import "../core/env.js";
import {
  hasTable,
  isV4CleanDb,
  openV4Db,
  parseStringArray,
  parseV4Credentials,
  SCHEMA_V4_VERSION,
  upsertV4FtsRow,
} from "../core/schema-v4.js";
import { expandSkillHubExclusionAliases, filterUserFacingConfigEnvVars } from "../core/skill-card.js";
import {
  DEFAULT_GEMINI_SINGLE_PASS_MODEL,
  DEFAULT_GLM_MODEL,
  SINGLE_PASS_SEMANTICS_VERSION,
  type SinglePassProvider,
} from "../core/single-pass-extractor.js";
import { auditV3Db } from "./audit-db.js";
import { validateLegacyBaseDb } from "./process-v4.js";
import { repairV3Sources } from "./repair-sources.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_OPT_OUT_PATH = path.join(MODULE_ROOT, "data/opt-out-sources.json");
const PROTECTED_DB_BASENAMES = new Set(["skills-v3.db", "skills-demo.db"]);
const STRICT_INT_RE = /^\d+$/;

export interface MigrateV4Manifest {
  version: 1;
  snapshotPath: string;
  snapshotBytes: number;
  snapshotSha256: string;
  snapshotObjectCount: number;
  shards: number;
  provider: SinglePassProvider;
  model: string;
  filterAdmission: boolean;
  runSignatureBase: string;
  createdAt: string;
}

function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export interface MigrateV4CliArgs {
  srcPath: string;
  outPath: string;
  workDir: string;
  shards: number;
  concurrency: number;
  allowHighConcurrency: boolean;
  provider: SinglePassProvider;
  model: string;
  filterAdmission: boolean;
  mergeOnly: boolean;
  reset: boolean;
}

export interface MergeV4Result {
  outPath: string;
  objects: number;
  versions: number;
  sources: number;
  excludedFingerprints: number;
  updateReportsCopied: number;
  aliasesCopied: number;
  takedownsPurged: number;
  auditErrors: number;
  auditWarnings: number;
}

function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const dir = path.dirname(abs);
  try {
    return path.join(fs.realpathSync(dir), path.basename(abs));
  } catch {
    return abs;
  }
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

function resolveDefaultOfflineProvider(): SinglePassProvider {
  const envProvider = (process.env.OFFLINE_LLM_PROVIDER ?? "").trim().toLowerCase();
  if (envProvider === "gemini") return "gemini";
  if (envProvider === "glm") return "glm";
  const hasExplicitOfflineKey = Boolean(process.env.OFFLINE_LLM_API_KEY?.trim());
  const hasPairedAnthropicCompat = Boolean(
    process.env.ANTHROPIC_AUTH_TOKEN?.trim() && process.env.ANTHROPIC_BASE_URL?.trim(),
  );
  return hasExplicitOfflineKey || hasPairedAnthropicCompat ? "glm" : "gemini";
}

function resolveEffectiveModel(provider: SinglePassProvider, explicitModel: string): string {
  return (
    explicitModel ||
    process.env.OFFLINE_LLM_MODEL?.trim() ||
    (provider === "glm" ? DEFAULT_GLM_MODEL : DEFAULT_GEMINI_SINGLE_PASS_MODEL)
  );
}

function assertProtectedAndDisjointPaths(params: {
  srcPath?: string;
  snapshotPath: string;
  manifestPath?: string;
  shardPaths: readonly string[];
  outPath: string;
}): void {
  const targets: { label: string; raw: string; canon: string }[] = [
    ...(params.srcPath ? [{ label: "src", raw: params.srcPath, canon: canonicalPath(params.srcPath) }] : []),
    { label: "snapshot", raw: params.snapshotPath, canon: canonicalPath(params.snapshotPath) },
    ...(params.manifestPath ? [{ label: "manifest", raw: params.manifestPath, canon: canonicalPath(params.manifestPath) }] : []),
    ...params.shardPaths.map((sp, i) => ({ label: `shard-${i}`, raw: sp, canon: canonicalPath(sp) })),
    { label: "out", raw: params.outPath, canon: canonicalPath(params.outPath) },
  ];
  for (const t of targets) {
    if (t.label === "src") continue;
    const base = path.basename(t.canon);
    if (PROTECTED_DB_BASENAMES.has(base)) {
      throw new Error(`Refusing to write directly to protected database filename (${t.label}): ${base}`);
    }
  }
  const seen = new Map<string, string>();
  for (const t of targets) {
    const prev = seen.get(t.canon);
    if (prev) {
      throw new Error(`Path collision between ${prev} and ${t.label}: ${t.canon}`);
    }
    seen.set(t.canon, t.label);
  }
}

export function parseMigrateV4Args(argv: string[]): MigrateV4CliArgs {
  let srcPath = "data/corpus/skills-v3.db";
  let outPath = "";
  let workDir = "";
  let shards = 3;
  let concurrency = 2;
  let allowHighConcurrency = false;
  let provider: SinglePassProvider = resolveDefaultOfflineProvider();
  let model = "";
  let filterAdmission = false;
  let mergeOnly = false;
  let reset = false;

  let i = 0;
  const takeValue = (flag: string, inlineVal: string | undefined): string => {
    if (inlineVal !== undefined) {
      if (!inlineVal.trim()) throw new Error(`Flag ${flag} requires a non-empty value`);
      return inlineVal.trim();
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) throw new Error(`Flag ${flag} requires a value`);
    i += 1;
    return next.trim();
  };

  for (; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    if (flag === "--src") srcPath = takeValue("--src", inlineVal);
    else if (flag === "--out") outPath = takeValue("--out", inlineVal);
    else if (flag === "--work-dir") workDir = takeValue("--work-dir", inlineVal);
    else if (flag === "--shards") {
      const val = takeValue("--shards", inlineVal);
      if (!STRICT_INT_RE.test(val)) {
        throw new Error(`Invalid --shards value "${val}" (expected integer 1..12)`);
      }
      const n = Number.parseInt(val, 10);
      if (!Number.isFinite(n) || n < 1 || n > 12) {
        throw new Error("Invalid --shards value (expected integer 1..12)");
      }
      shards = n;
    } else if (flag === "--concurrency") {
      const val = takeValue("--concurrency", inlineVal);
      if (!STRICT_INT_RE.test(val)) {
        throw new Error(`Invalid --concurrency value "${val}" (expected integer 1..6)`);
      }
      const n = Number.parseInt(val, 10);
      if (!Number.isFinite(n) || n < 1 || n > 6) {
        throw new Error("Invalid --concurrency value (expected integer 1..6)");
      }
      concurrency = n;
    } else if (flag === "--provider") {
      const p = takeValue("--provider", inlineVal).toLowerCase();
      if (p !== "glm" && p !== "gemini") {
        throw new Error(`Unsupported --provider "${p}" (expected glm | gemini)`);
      }
      provider = p;
    } else if (flag === "--model") model = takeValue("--model", inlineVal);
    else if (flag === "--filter-admission" && inlineVal === undefined) filterAdmission = true;
    else if (flag === "--merge-only" && inlineVal === undefined) mergeOnly = true;
    else if (flag === "--reset" && inlineVal === undefined) reset = true;
    else if (flag === "--allow-high-concurrency" && inlineVal === undefined) allowHighConcurrency = true;
    else throw new Error(`Unknown CLI flag: ${raw}`);
  }

  if (!outPath) throw new Error("--out <path> is required");
  if (reset && mergeOnly) throw new Error("Refusing to combine --reset with --merge-only");
  if (!allowHighConcurrency && shards * concurrency > 6) {
    throw new Error(
      `Total concurrency (${shards} shards * ${concurrency} = ${shards * concurrency}) exceeds safe cap 6; lower --shards/--concurrency or pass --allow-high-concurrency`,
    );
  }

  const absSrc = path.resolve(srcPath);
  const absOut = path.resolve(outPath);
  const resolvedWorkDir = workDir
    ? path.resolve(workDir)
    : path.join(path.dirname(absOut), "migrate-v4-work");
  const snapshotPath = path.join(resolvedWorkDir, "snapshot.db");
  const manifestPath = path.join(resolvedWorkDir, "manifest.json");
  const shardPaths = Array.from({ length: shards }, (_, idx) => path.join(resolvedWorkDir, `shard-${idx}.db`));
  assertProtectedAndDisjointPaths({
    srcPath: absSrc,
    snapshotPath,
    manifestPath,
    shardPaths,
    outPath: absOut,
  });

  return {
    srcPath: absSrc,
    outPath: absOut,
    workDir: resolvedWorkDir,
    shards,
    concurrency,
    allowHighConcurrency,
    provider,
    model,
    filterAdmission,
    mergeOnly,
    reset,
  };
}

function createFrozenSnapshot(
  srcPath: string,
  snapshotPath: string,
): { snapshotBytes: number; snapshotSha256: string; snapshotObjectCount: number } {
  const tmpPath = `${snapshotPath}.tmp-${process.pid}-${Date.now()}`;
  for (const s of ["", "-wal", "-shm"]) {
    if (fs.existsSync(`${tmpPath}${s}`)) fs.unlinkSync(`${tmpPath}${s}`);
  }
  const srcDb = new DatabaseSync(srcPath, { readOnly: true });
  let snapshotObjectCount = 0;
  try {
    validateLegacyBaseDb(srcDb, srcPath);
    snapshotObjectCount = (srcDb.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
    srcDb.exec(`VACUUM INTO '${tmpPath.replace(/'/g, "''")}'`);
  } catch (err) {
    srcDb.close();
    for (const s of ["", "-wal", "-shm"]) {
      if (fs.existsSync(`${tmpPath}${s}`)) fs.unlinkSync(`${tmpPath}${s}`);
    }
    throw err;
  }
  srcDb.close();
  for (const s of ["-wal", "-shm"]) {
    if (fs.existsSync(`${snapshotPath}${s}`)) fs.unlinkSync(`${snapshotPath}${s}`);
  }
  fs.renameSync(tmpPath, snapshotPath);
  return {
    snapshotBytes: fs.statSync(snapshotPath).size,
    snapshotSha256: computeFileSha256(snapshotPath),
    snapshotObjectCount,
  };
}

function runShardProcess(
  args: MigrateV4CliArgs,
  snapshotPath: string,
  shardIndex: number,
  shardOutPath: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cliArgs = [
      "tsx",
      "src/pipeline/process-v4.ts",
      "--base",
      snapshotPath,
      "--out",
      shardOutPath,
      "--shard",
      `${shardIndex}/${args.shards}`,
      "--concurrency",
      String(args.concurrency),
      "--provider",
      args.provider,
    ];
    if (args.model) cliArgs.push("--model", args.model);
    if (args.filterAdmission) cliArgs.push("--filter-admission");

    const child = spawn("npx", cliArgs, {
      cwd: MODULE_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const prefix = `[shard ${shardIndex}/${args.shards}]`;
    const forward = (stream: NodeJS.ReadableStream, target: NodeJS.WriteStream): void => {
      let buf = "";
      stream.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.length > 0) target.write(`${prefix} ${line}\n`);
        }
      });
      stream.on("end", () => {
        if (buf.length > 0) target.write(`${prefix} ${buf}\n`);
      });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${prefix} exited with code ${code ?? "null"}`));
    });
  });
}

export function mergeV4ShardDbs(params: {
  snapshotPath: string;
  shardPaths: readonly string[];
  outPath: string;
  skipAudit?: boolean;
  manifest?: MigrateV4Manifest;
  optOutPath?: string;
  verifyCoverage?: boolean;
}): MergeV4Result {
  const { snapshotPath, shardPaths, outPath } = params;
  if (!fs.existsSync(snapshotPath)) {
    throw new Error(`Snapshot DB not found: ${snapshotPath}`);
  }
  if (shardPaths.length === 0) {
    throw new Error("At least one shard DB path is required for merge");
  }
  for (const sp of shardPaths) {
    if (!fs.existsSync(sp)) throw new Error(`Missing shard DB: ${sp}`);
  }
  assertProtectedAndDisjointPaths({ snapshotPath, shardPaths, outPath });

  if (params.manifest) {
    if (shardPaths.length !== params.manifest.shards) {
      throw new Error(
        `Shard count mismatch against manifest: expected ${params.manifest.shards}, got ${shardPaths.length}`,
      );
    }
    const snapSize = fs.statSync(snapshotPath).size;
    if (snapSize !== params.manifest.snapshotBytes) {
      throw new Error(
        `Snapshot size mismatch against manifest: expected ${params.manifest.snapshotBytes}, got ${snapSize}`,
      );
    }
    const actualSha = computeFileSha256(snapshotPath);
    if (!params.manifest.snapshotSha256 || actualSha !== params.manifest.snapshotSha256) {
      throw new Error(
        `Snapshot SHA-256 mismatch against manifest: expected ${params.manifest.snapshotSha256 || "(missing)"}, got ${actualSha}`,
      );
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpOut = `${outPath}.tmp-${process.pid}-${Date.now()}`;
  const cleanup = (): void => {
    for (const s of ["", "-wal", "-shm"]) {
      if (fs.existsSync(`${tmpOut}${s}`)) fs.unlinkSync(`${tmpOut}${s}`);
    }
  };
  cleanup();

  const dst = openV4Db(tmpOut, false);
  const srcSnap = new DatabaseSync(snapshotPath, { readOnly: true });
  let updateReportsCopied = 0;
  let aliasesCopied = 0;
  let takedownsPurged = 0;

  try {
    const insExcluded = dst.prepare(
      `INSERT INTO excluded_fingerprints (
         fingerprint, object_id, skill_id, name, source_url, reason,
         is_investment_prob, is_substantive_prob, excluded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
         object_id = excluded.object_id,
         skill_id = excluded.skill_id,
         name = excluded.name,
         source_url = excluded.source_url,
         reason = excluded.reason,
         is_investment_prob = excluded.is_investment_prob,
         is_substantive_prob = excluded.is_substantive_prob,
         excluded_at = excluded.excluded_at
       WHERE (lower(excluded.reason) LIKE '%takedown%'
         OR lower(excluded.reason) LIKE '%opt-out%')
         OR (lower(excluded_fingerprints.reason) NOT LIKE '%takedown%'
         AND lower(excluded_fingerprints.reason) NOT LIKE '%opt-out%')`,
    );
    const insReport = dst.prepare(
      `INSERT INTO update_reports (run_date, generated_at, report_json) VALUES (?, ?, ?)
       ON CONFLICT(run_date) DO UPDATE SET
         generated_at = excluded.generated_at,
         report_json = excluded.report_json
       WHERE excluded.generated_at >= update_reports.generated_at`,
    );
    const insMeta = dst.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    const insAlias = dst.prepare(
      "INSERT OR REPLACE INTO skill_aliases (skill_id, object_id, version_id) VALUES (?, ?, ?)",
    );
    const insObj = dst.prepare(
      `INSERT OR REPLACE INTO objects (
         object_id, name, author, summary, language, primary_version_id,
         downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insVer = dst.prepare(
      `INSERT OR REPLACE INTO object_versions (
         version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
         entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
         markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
         execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
         security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
         access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
         data_providers, outbound_hosts, quick_start_hints, pipeline_meta
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?
       )`,
    );
    const delSrcsByObj = dst.prepare("DELETE FROM object_sources WHERE object_id = ?");
    const insSrc = dst.prepare(
      `INSERT INTO object_sources (
         object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    dst.exec("BEGIN IMMEDIATE");

    const hasSnapExcluded = Boolean(
      srcSnap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'excluded_fingerprints'").get(),
    );
    if (hasSnapExcluded) {
      const exRows = srcSnap
        .prepare(
          `SELECT fingerprint, object_id, skill_id, name, source_url, reason,
                  is_investment_prob, is_substantive_prob, excluded_at
           FROM excluded_fingerprints`,
        )
        .all() as {
        fingerprint: string;
        object_id: string | null;
        skill_id: string | null;
        name: string;
        source_url: string;
        reason: string;
        is_investment_prob: number | null;
        is_substantive_prob: number | null;
        excluded_at: string;
      }[];
      for (const r of exRows) {
        insExcluded.run(
          r.fingerprint,
          r.object_id,
          r.skill_id,
          r.name,
          r.source_url,
          r.reason,
          r.is_investment_prob,
          r.is_substantive_prob,
          r.excluded_at,
        );
      }
    }

    const hasSnapReports = Boolean(
      srcSnap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'update_reports'").get(),
    );
    if (hasSnapReports) {
      const repRows = srcSnap
        .prepare("SELECT run_date, generated_at, report_json FROM update_reports ORDER BY generated_at ASC")
        .all() as { run_date: string; generated_at: string; report_json: string }[];
      for (const r of repRows) {
        insReport.run(r.run_date, r.generated_at, r.report_json);
        updateReportsCopied += 1;
      }
    }

    const hasSnapMeta = Boolean(
      srcSnap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get(),
    );
    if (hasSnapMeta) {
      const gcsRow = srcSnap.prepare("SELECT value FROM meta WHERE key = 'gcs_bucket'").get() as
        | { value?: string }
        | undefined;
      if (gcsRow?.value) {
        insMeta.run("gcs_bucket", gcsRow.value);
      }
    }

    let seenBaseSignature: string | null = params.manifest?.runSignatureBase ?? null;
    for (let shardIdx = 0; shardIdx < shardPaths.length; shardIdx += 1) {
      const sp = shardPaths[shardIdx];
      const shardDb = new DatabaseSync(sp, { readOnly: true });
      try {
        if (!isV4CleanDb(shardDb)) {
          throw new Error(`Shard DB is not v4-clean: ${sp}`);
        }
        const metaRows = shardDb
          .prepare("SELECT key, value FROM meta WHERE key IN ('admission_filtered', 'run_signature', 'base_sha256')")
          .all() as { key: string; value: string }[];
        let shardSig = "";
        let shardBaseSha = "";
        for (const m of metaRows) {
          if (m.key === "admission_filtered") insMeta.run(m.key, m.value);
          if (m.key === "run_signature") shardSig = m.value;
          if (m.key === "base_sha256") shardBaseSha = m.value;
        }
        if (params.manifest) {
          const expectedSig =
            shardPaths.length > 1
              ? `${params.manifest.runSignatureBase}:shard=${shardIdx}/${shardPaths.length}`
              : params.manifest.runSignatureBase;
          if (shardSig !== expectedSig) {
            throw new Error(
              `Shard ${shardIdx} run_signature mismatch: expected "${expectedSig}", got "${shardSig}"`,
            );
          }
          if (!shardBaseSha || shardBaseSha !== params.manifest.snapshotSha256) {
            throw new Error(
              `Shard ${shardIdx} base_sha256 mismatch: expected "${params.manifest.snapshotSha256}", got "${shardBaseSha || "(missing)"}"`,
            );
          }
        } else if (shardPaths.length > 1 && shardSig) {
          const expectedSuffix = `:shard=${shardIdx}/${shardPaths.length}`;
          if (!shardSig.endsWith(expectedSuffix)) {
            throw new Error(
              `Shard ${shardIdx} run_signature partition mismatch: expected suffix "${expectedSuffix}", got "${shardSig}"`,
            );
          }
          const baseSig = shardSig.slice(0, -expectedSuffix.length);
          if (seenBaseSignature !== null && seenBaseSignature !== baseSig) {
            throw new Error(
              `Shard ${shardIdx} base run_signature mismatch: expected "${seenBaseSignature}", got "${baseSig}"`,
            );
          }
          seenBaseSignature = baseSig;
        }

        if (hasTable(shardDb, "update_reports")) {
          const shardReps = shardDb
            .prepare("SELECT run_date, generated_at, report_json FROM update_reports ORDER BY generated_at ASC")
            .all() as { run_date: string; generated_at: string; report_json: string }[];
          for (const r of shardReps) {
            insReport.run(r.run_date, r.generated_at, r.report_json);
            updateReportsCopied += 1;
          }
        }

        const shardEx = shardDb
          .prepare(
            `SELECT fingerprint, object_id, skill_id, name, source_url, reason,
                    is_investment_prob, is_substantive_prob, excluded_at
             FROM excluded_fingerprints`,
          )
          .all() as {
          fingerprint: string;
          object_id: string | null;
          skill_id: string | null;
          name: string;
          source_url: string;
          reason: string;
          is_investment_prob: number | null;
          is_substantive_prob: number | null;
          excluded_at: string;
        }[];
        for (const r of shardEx) {
          insExcluded.run(
            r.fingerprint,
            r.object_id,
            r.skill_id,
            r.name,
            r.source_url,
            r.reason,
            r.is_investment_prob,
            r.is_substantive_prob,
            r.excluded_at,
          );
        }

        const objs = shardDb.prepare("SELECT * FROM objects ORDER BY object_id ASC").all() as Record<
          string,
          string | number | Uint8Array | null
        >[];
        for (const o of objs) {
          insObj.run(
            o.object_id,
            o.name,
            o.author,
            o.summary,
            o.language,
            o.primary_version_id,
            o.downloads,
            o.installs,
            o.stars,
            o.source_count,
            o.version_count,
            o.first_seen,
            o.last_updated,
            o.embedding,
          );
        }

        const vers = shardDb.prepare("SELECT * FROM object_versions ORDER BY object_id ASC, version_id ASC").all() as Record<
          string,
          string | number | null
        >[];
        for (const v of vers) {
          insVer.run(
            v.version_id,
            v.object_id,
            v.skill_id,
            v.version_label,
            v.published_at,
            v.is_primary,
            v.downloads,
            v.entry_path,
            v.root_dir,
            v.zip_key,
            v.package_sha256,
            v.clean_package_sha256,
            v.skill_md,
            v.file_tree,
            v.markets,
            v.asset_classes,
            v.investment_philosophy,
            v.expected_input,
            v.expected_output,
            v.capabilities,
            v.limitations,
            v.execution_mode,
            v.data_input,
            v.analysis_scope,
            v.package_source,
            v.scripts_count,
            v.has_manifest,
            v.security_status,
            v.security_note,
            v.implementation_quality,
            v.doc_code_drift_note,
            v.mutation_scope,
            v.live_trading,
            v.warnings,
            v.access_tier,
            v.credentials,
            v.config_env_vars,
            v.script_runtimes,
            v.package_dependencies,
            v.external_dependencies,
            v.data_providers,
            v.outbound_hosts,
            v.quick_start_hints,
            v.pipeline_meta,
          );
        }

        const seenObjIds = new Set<string>(objs.map((o) => String(o.object_id)));
        for (const oid of seenObjIds) {
          delSrcsByObj.run(oid);
        }
        const srcs = shardDb
          .prepare("SELECT object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at FROM object_sources ORDER BY id ASC")
          .all() as Record<string, string | number | null>[];
        for (const s of srcs) {
          insSrc.run(
            s.object_id,
            s.version_id,
            s.platform,
            s.url,
            s.raw_id,
            s.author,
            s.downloads,
            s.stars,
            s.license,
            s.fetched_at,
          );
        }

        if (hasTable(shardDb, "skill_aliases")) {
          const aliases = shardDb
            .prepare("SELECT skill_id, object_id, version_id FROM skill_aliases")
            .all() as { skill_id: string; object_id: string; version_id: string | null }[];
          for (const a of aliases) {
            if (seenObjIds.has(a.object_id)) {
              insAlias.run(a.skill_id, a.object_id, a.version_id);
            }
          }
        }
      } finally {
        shardDb.close();
      }
    }

    const optOutPath = params.optOutPath ?? DEFAULT_OPT_OUT_PATH;
    const allExRows = dst
      .prepare("SELECT fingerprint, object_id, skill_id, source_url, reason FROM excluded_fingerprints")
      .all() as {
      fingerprint: string;
      object_id: string | null;
      skill_id: string | null;
      source_url: string;
      reason: string;
    }[];
    const takedownFps = new Set<string>();
    const takedownObjIds = new Set<string>();
    const takedownSkillIds = new Set<string>();
    const takedownUrls = new Set<string>();
    const allExcludedFps = new Set<string>();
    const allExcludedObjIds = new Set<string>();
    const allExcludedUrls = new Set<string>();
    for (const r of allExRows) {
      if (r.fingerprint) allExcludedFps.add(r.fingerprint);
      if (r.object_id) allExcludedObjIds.add(r.object_id);
      const nu = r.source_url ? normalizeUrl(r.source_url) : "";
      if (nu) {
        allExcludedUrls.add(nu);
        for (const alias of expandSkillHubExclusionAliases(r.source_url)) allExcludedUrls.add(alias);
      }
      if (/takedown|opt-out/i.test(r.reason)) {
        if (r.fingerprint) {
          takedownFps.add(r.fingerprint);
          if (r.fingerprint.startsWith("skill:")) {
            const sid = r.fingerprint.slice(6).trim();
            if (sid) takedownSkillIds.add(sid);
          }
        }
        if (r.object_id) takedownObjIds.add(r.object_id);
        if (r.skill_id) takedownSkillIds.add(r.skill_id);
        if (nu) {
          takedownUrls.add(nu);
          for (const alias of expandSkillHubExclusionAliases(r.source_url)) takedownUrls.add(alias);
        }
      }
    }
    if (fs.existsSync(optOutPath)) {
      try {
        const entries = JSON.parse(fs.readFileSync(optOutPath, "utf8")) as {
          fingerprint?: string;
          objectId?: string;
          skillId?: string;
          sourceUrl?: string;
        }[];
        if (Array.isArray(entries)) {
          for (const e of entries) {
            if (e.fingerprint) {
              takedownFps.add(e.fingerprint);
              allExcludedFps.add(e.fingerprint);
              if (e.fingerprint.startsWith("skill:")) {
                const sid = e.fingerprint.slice(6).trim();
                if (sid) takedownSkillIds.add(sid);
              }
            }
            if (e.skillId) takedownSkillIds.add(e.skillId);
            if (e.objectId) {
              takedownObjIds.add(e.objectId);
              allExcludedObjIds.add(e.objectId);
            }
            const nu = e.sourceUrl ? normalizeUrl(e.sourceUrl) : "";
            if (nu) {
              takedownUrls.add(nu);
              allExcludedUrls.add(nu);
              for (const alias of expandSkillHubExclusionAliases(e.sourceUrl ?? "")) {
                takedownUrls.add(alias);
                allExcludedUrls.add(alias);
              }
            }
          }
        }
      } catch {
      }
    }
    const takedownUrlList = [...takedownUrls];
    const allExcludedUrlList = [...allExcludedUrls];
    const matchesUrlList = (raw: string, exactSet: Set<string>, list: string[]): boolean => {
      const n = normalizeUrl(raw);
      if (!n) return false;
      if (exactSet.has(n)) return true;
      for (const alias of expandSkillHubExclusionAliases(raw)) {
        if (exactSet.has(alias)) return true;
      }
      return list.some((ex) => n.startsWith(`${ex}/`));
    };

    const mergedObjs = dst.prepare("SELECT object_id FROM objects").all() as { object_id: string }[];
    const selMergedVers = dst.prepare(
      "SELECT version_id, skill_id, clean_package_sha256, package_sha256, skill_md FROM object_versions WHERE object_id = ?",
    );
    const selMergedAliases = dst.prepare("SELECT skill_id FROM skill_aliases WHERE object_id = ?");
    const selMergedSrcs = dst.prepare("SELECT url FROM object_sources WHERE object_id = ?");
    const delObj = dst.prepare("DELETE FROM objects WHERE object_id = ?");
    const delAliases = dst.prepare("DELETE FROM skill_aliases WHERE object_id = ?");
    const delFts = dst.prepare("DELETE FROM objects_fts WHERE object_id = ?");
    for (const row of mergedObjs) {
      let blocked = takedownObjIds.has(row.object_id);
      if (!blocked) {
        const vers = selMergedVers.all(row.object_id) as {
          version_id: string;
          skill_id: string | null;
          clean_package_sha256: string | null;
          package_sha256: string | null;
          skill_md: string | null;
        }[];
        for (const v of vers) {
          if (v.skill_id && (takedownSkillIds.has(v.skill_id) || takedownFps.has(`skill:${v.skill_id}`))) {
            blocked = true;
            break;
          }
          if (v.clean_package_sha256 && takedownFps.has(v.clean_package_sha256)) {
            blocked = true;
            break;
          }
          if (v.package_sha256 && takedownFps.has(v.package_sha256)) {
            blocked = true;
            break;
          }
          if (takedownFps.has(v.version_id)) {
            blocked = true;
            break;
          }
          if (v.skill_md && v.skill_md.trim().length > 0) {
            const mdSha = crypto.createHash("sha256").update(v.skill_md, "utf8").digest("hex");
            if (takedownFps.has(mdSha)) {
              blocked = true;
              break;
            }
          }
        }
      }
      if (!blocked) {
        const aliasRows = selMergedAliases.all(row.object_id) as { skill_id: string | null }[];
        if (
          aliasRows.some(
            (a) => a.skill_id && (takedownSkillIds.has(a.skill_id) || takedownFps.has(`skill:${a.skill_id}`)),
          )
        ) {
          blocked = true;
        }
      }
      if (!blocked) {
        const srcs = selMergedSrcs.all(row.object_id) as { url: string }[];
        if (srcs.some((s) => matchesUrlList(s.url, takedownUrls, takedownUrlList))) {
          blocked = true;
        }
      }
      if (blocked) {
        delFts.run(row.object_id);
        delAliases.run(row.object_id);
        delObj.run(row.object_id);
        takedownsPurged += 1;
      }
    }

    if (params.verifyCoverage) {
      const survivingIds = new Set(
        (dst.prepare("SELECT object_id FROM objects").all() as { object_id: string }[]).map((r) => r.object_id),
      );
      const snapObjs = srcSnap.prepare("SELECT object_id FROM objects").all() as { object_id: string }[];
      const snapVerCols = new Set(
        (srcSnap.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
      );
      const hasMdShaCol = snapVerCols.has("skill_md_sha256");
      const selSnapVers = srcSnap.prepare(
        hasMdShaCol
          ? "SELECT version_id, skill_id, clean_package_sha256, package_sha256, skill_md_sha256 FROM object_versions WHERE object_id = ?"
          : "SELECT version_id, skill_id, clean_package_sha256, package_sha256, NULL AS skill_md_sha256 FROM object_versions WHERE object_id = ?",
      );
      const snapHasLegacyIdMap = hasTable(srcSnap, "legacy_id_map");
      const snapHasSkillAliases = hasTable(srcSnap, "skill_aliases");
      const selSnapAliases = snapHasLegacyIdMap
        ? srcSnap.prepare("SELECT skill_id FROM legacy_id_map WHERE object_id = ?")
        : snapHasSkillAliases
          ? srcSnap.prepare("SELECT skill_id FROM skill_aliases WHERE object_id = ?")
          : null;
      const selSnapSrcs = srcSnap.prepare("SELECT url FROM object_sources WHERE object_id = ?");
      const missingIds: string[] = [];
      for (const so of snapObjs) {
        if (survivingIds.has(so.object_id)) continue;
        if (allExcludedObjIds.has(so.object_id)) continue;
        const vers = selSnapVers.all(so.object_id) as {
          version_id: string;
          skill_id: string | null;
          clean_package_sha256: string | null;
          package_sha256: string | null;
          skill_md_sha256: string | null;
        }[];
        const fpCovered = vers.some(
          (v) =>
            (v.skill_id && takedownSkillIds.has(v.skill_id)) ||
            (v.clean_package_sha256 && allExcludedFps.has(v.clean_package_sha256)) ||
            (v.package_sha256 && allExcludedFps.has(v.package_sha256)) ||
            (v.skill_md_sha256 && allExcludedFps.has(v.skill_md_sha256)) ||
            allExcludedFps.has(v.version_id),
        );
        if (fpCovered) continue;
        if (selSnapAliases) {
          const aliasRows = selSnapAliases.all(so.object_id) as { skill_id: string | null }[];
          if (aliasRows.some((a) => a.skill_id && takedownSkillIds.has(a.skill_id))) continue;
        }
        const srcs = selSnapSrcs.all(so.object_id) as { url: string }[];
        if (srcs.some((s) => matchesUrlList(s.url, allExcludedUrls, allExcludedUrlList))) continue;
        missingIds.push(so.object_id);
      }
      if (missingIds.length > 0) {
        throw new Error(
          `Incomplete shard coverage: ${missingIds.length} snapshot objects unaccounted for (samples: ${missingIds.slice(0, 5).join(", ")})`,
        );
      }
    }

    aliasesCopied = (dst.prepare("SELECT count(*) AS c FROM skill_aliases").get() as { c: number }).c;

    dst.exec("DELETE FROM objects_fts");
    const ftsRows = dst
      .prepare(
        `SELECT o.object_id, o.name, o.summary,
                v.capabilities, v.expected_input, v.credentials, v.config_env_vars, v.skill_md
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id`,
      )
      .all() as {
      object_id: string;
      name: string;
      summary: string;
      capabilities: string;
      expected_input: string;
      credentials: string;
      config_env_vars: string;
      skill_md: string;
    }[];
    for (const r of ftsRows) {
      const envVars = [
        ...new Set([
          ...parseV4Credentials(r.credentials)
            .map((c) => c.envVar)
            .filter((x): x is string => Boolean(x)),
          ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
        ]),
      ];
      upsertV4FtsRow(dst, {
        objectId: r.object_id,
        name: r.name,
        summary: r.summary,
        capabilities: parseStringArray(r.capabilities),
        expectedInput: r.expected_input,
        envVars,
        skillMd: r.skill_md,
      });
    }
    dst.exec("INSERT INTO objects_fts(objects_fts) VALUES('rebuild')");

    insMeta.run("schema_version", SCHEMA_V4_VERSION);
    insMeta.run("migrated_from", "v3");
    insMeta.run("migrated_at", new Date().toISOString());
    dst.exec("COMMIT");

    repairV3Sources(dst);
    const audit = auditV3Db(dst);
    if (!params.skipAudit && !audit.ok) {
      const failed = audit.checks
        .filter((c) => c.severity === "error" && c.count > 0)
        .map((c) => `${c.id}=${c.count}`)
        .join(", ");
      throw new Error(`Merged v4 DB failed audit-db: ${failed}`);
    }

    const objects = (dst.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
    const versions = (dst.prepare("SELECT count(*) AS c FROM object_versions").get() as { c: number }).c;
    const sources = (dst.prepare("SELECT count(*) AS c FROM object_sources").get() as { c: number }).c;
    const excludedFingerprints = (
      dst.prepare("SELECT count(*) AS c FROM excluded_fingerprints").get() as { c: number }
    ).c;

    dst.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    dst.exec("PRAGMA journal_mode = DELETE");
    dst.exec("VACUUM");
    dst.close();
    srcSnap.close();

    for (const s of ["-wal", "-shm"]) {
      if (fs.existsSync(`${outPath}${s}`)) fs.unlinkSync(`${outPath}${s}`);
    }
    fs.renameSync(tmpOut, outPath);

    return {
      outPath,
      objects,
      versions,
      sources,
      excludedFingerprints,
      updateReportsCopied,
      aliasesCopied,
      takedownsPurged,
      auditErrors: audit.errorCount,
      auditWarnings: audit.warnCount,
    };
  } catch (err) {
    try {
      dst.exec("ROLLBACK");
    } catch {
    }
    try {
      dst.close();
    } catch {
    }
    try {
      srcSnap.close();
    } catch {
    }
    cleanup();
    throw err;
  }
}

async function main(): Promise<void> {
  const args = parseMigrateV4Args(process.argv.slice(2));
  fs.mkdirSync(args.workDir, { recursive: true });
  const snapshotPath = path.join(args.workDir, "snapshot.db");
  const manifestPath = path.join(args.workDir, "manifest.json");
  const shardPaths = Array.from({ length: args.shards }, (_, i) => path.join(args.workDir, `shard-${i}.db`));
  const effectiveModel = resolveEffectiveModel(args.provider, args.model);
  const runSignatureBase = `${args.provider}:${effectiveModel}:${SINGLE_PASS_SEMANTICS_VERSION}:${args.filterAdmission ? "filtered" : "unfiltered"}`;

  if (args.reset) {
    for (const target of [snapshotPath, ...shardPaths]) {
      for (const s of ["", "-wal", "-shm"]) {
        if (fs.existsSync(`${target}${s}`)) fs.unlinkSync(`${target}${s}`);
      }
    }
    if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
  }

  let manifest: MigrateV4Manifest;
  if (!fs.existsSync(snapshotPath)) {
    if (args.mergeOnly) {
      throw new Error(`Snapshot DB not found for --merge-only: ${snapshotPath}`);
    }
    if (!fs.existsSync(args.srcPath)) {
      throw new Error(`Source DB not found: ${args.srcPath}`);
    }
    console.log(`[migrate-v4] Creating frozen snapshot: ${args.srcPath} -> ${snapshotPath}`);
    const snapMeta = createFrozenSnapshot(args.srcPath, snapshotPath);
    manifest = {
      version: 1,
      snapshotPath,
      snapshotBytes: snapMeta.snapshotBytes,
      snapshotSha256: snapMeta.snapshotSha256,
      snapshotObjectCount: snapMeta.snapshotObjectCount,
      shards: args.shards,
      provider: args.provider,
      model: effectiveModel,
      filterAdmission: args.filterAdmission,
      runSignatureBase,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  } else {
    console.log(`[migrate-v4] Reusing existing snapshot: ${snapshotPath}`);
    if (fs.existsSync(manifestPath)) {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as MigrateV4Manifest;
      if (manifest.shards !== args.shards || manifest.runSignatureBase !== runSignatureBase) {
        throw new Error(
          `Existing manifest mismatch (expected shards=${manifest.shards} sig=${manifest.runSignatureBase}; got shards=${args.shards} sig=${runSignatureBase}). Pass --reset to rebuild.`,
        );
      }
      if (!manifest.snapshotSha256) {
        throw new Error(`Existing manifest missing snapshotSha256: ${manifestPath}. Pass --reset to rebuild.`);
      }
    } else if (args.mergeOnly) {
      throw new Error(`Missing manifest.json for --merge-only: ${manifestPath}`);
    } else {
      const snapDb = new DatabaseSync(snapshotPath, { readOnly: true });
      const snapCount = (snapDb.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
      snapDb.close();
      manifest = {
        version: 1,
        snapshotPath,
        snapshotBytes: fs.statSync(snapshotPath).size,
        snapshotSha256: computeFileSha256(snapshotPath),
        snapshotObjectCount: snapCount,
        shards: args.shards,
        provider: args.provider,
        model: effectiveModel,
        filterAdmission: args.filterAdmission,
        runSignatureBase,
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    }
  }

  if (!args.mergeOnly) {
    console.log(
      `[migrate-v4] Launching ${args.shards} shards x concurrency ${args.concurrency} (provider=${args.provider}, model=${effectiveModel}, filterAdmission=${args.filterAdmission})`,
    );
    await Promise.all(
      shardPaths.map((sp, idx) => runShardProcess({ ...args, model: effectiveModel }, snapshotPath, idx, sp)),
    );
  }

  console.log(`[migrate-v4] Merging ${shardPaths.length} shards into ${args.outPath}`);
  const merged = mergeV4ShardDbs({
    snapshotPath,
    shardPaths,
    outPath: args.outPath,
    manifest,
    verifyCoverage: true,
  });
  console.log(`[migrate-v4] Done: ${JSON.stringify(merged)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error("[migrate-v4] Fatal:", err);
    process.exit(1);
  });
}
