#!/usr/bin/env node
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import "../core/env.js";
import { GeminiV3Client, mapWithConcurrency, quantizeInt8 } from "../core/gemini-client.js";
import {
  buildV4EmbeddingDocument,
  computeObjectStars,
  hasTable,
  isV4CleanDb,
  MAX_OBJECT_AUTHOR_CHARS,
  MAX_OBJECT_NAME_CHARS,
  MAX_VERSION_LABEL_CHARS,
  openV4Db,
  resolveIndexedAt,
  upsertV4FtsRow,
  type V4ExecutionMode,
  type V4ImplQuality,
  type V4SecurityStatus,
} from "../core/schema-v4.js";
import {
  buildSinglePassUserPayload,
  callSinglePassAnthropicCompatible,
  callSinglePassGemini,
  DEFAULT_GEMINI_SINGLE_PASS_MODEL,
  DEFAULT_GLM_BASE_URL,
  DEFAULT_GLM_MODEL,
  isModeration1301Error,
  normalizeSinglePassResult,
  packFullPackageForLlm,
  SINGLE_PASS_SEMANTICS_VERSION,
  type SinglePassProvider,
} from "../core/single-pass-extractor.js";
import {
  expandSkillHubExclusionAliases,
  extractSkillHubPair,
  extractStaticFacts,
  filterUserFacingConfigEnvVars,
  isLowTrustMirrorUrl,
  MAX_SUMMARY_CHARS,
  mergeNullableStars,
  parseIsoTimestampMs,
  readPackageTextEntriesFromZip,
  resolvePackageZipFile,
  sanitizeCardText,
  SCRIPT_EXT_RE,
  SKILL_CARD_SCANNER_VERSION,
  verifyPackageZipIntegrity,
  type SkillCardAnalysisScope,
} from "../core/skill-card.js";
import { comparePrimaryVersion, isPlatformWrapperFile } from "../core/version-resolver.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";

interface LegacyObjRow {
  object_id: string;
  name: string;
  author: string;
  summary: string;
  language: string;
  primary_version_id: string;
  downloads: number;
  installs: number;
  source_count: number;
  version_count: number;
  first_seen: string;
  last_updated: string;
  embedding: Uint8Array;
}

interface LegacyVerRow {
  version_id: string;
  object_id: string;
  skill_id: string;
  version_label: string;
  published_at: string;
  is_primary: number;
  downloads: number;
  entry_path: string | null;
  root_dir: string;
  zip_key: string | null;
  package_sha256: string | null;
  clean_package_sha256: string | null;
  skill_md_sha256: string | null;
  frontmatter_name: string | null;
  skill_md: string;
  file_tree_json: string;
  access_profile_json: string | null;
}

interface LegacySourceRow {
  id: number;
  object_id: string;
  version_id: string | null;
  platform: string;
  url: string;
  raw_id: string;
  author: string;
  downloads: number;
  stars: number | null;
  license: string | null;
  fetched_at: string;
}

const DEFAULT_OPT_OUT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../data/opt-out-sources.json",
);
const RAW_CODE_EXT_RE = /\.(?:py|pyi|js|mjs|cjs|ts|tsx|jsx|sh|bash|rb|go|rs|java|c|cpp|h|r)$/i;

function parseFileTreePaths(fileTreeJson: string | null | undefined): string[] {
  if (!fileTreeJson) return [];
  try {
    const parsed = JSON.parse(fileTreeJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      const p =
        typeof item === "string"
          ? item
          : item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string"
            ? (item as { path: string }).path
            : "";
      if (p) out.push(p);
    }
    return out;
  } catch {
    return [];
  }
}

function countScriptsInFileTreeJson(fileTreeJson: string | null | undefined): number {
  let count = 0;
  for (const p of parseFileTreePaths(fileTreeJson)) {
    if (SCRIPT_EXT_RE.test(p)) count += 1;
  }
  return count;
}

function resolveExistingRealPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function validateLegacyBaseDb(src: DatabaseSync, basePath: string): void {
  try {
    src
      .prepare(
        `SELECT object_id, name, author, summary, language, primary_version_id,
                downloads, installs, source_count, version_count, first_seen, last_updated, embedding
         FROM objects LIMIT 1`,
      )
      .get();
    src
      .prepare(
        `SELECT version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
                entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md_sha256,
                frontmatter_name, skill_md, file_tree_json, access_profile_json
         FROM object_versions LIMIT 1`,
      )
      .get();
    src
      .prepare(
        `SELECT id, object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
         FROM object_sources LIMIT 1`,
      )
      .get();
    const hasExcluded = src
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'excluded_fingerprints'")
      .get() as { ok?: number } | undefined;
    if (hasExcluded?.ok) {
      src
        .prepare(
          `SELECT fingerprint, object_id, skill_id, name, source_url, reason,
                  is_investment_prob, is_substantive_prob, excluded_at
           FROM excluded_fingerprints LIMIT 1`,
        )
        .get();
    }
  } catch (err) {
    throw new Error(
      `Invalid legacy base database schema (${basePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function assertResumableRunState(params: {
  hasPriorProgress: boolean;
  filterAdmission: boolean;
  existingAdmissionMode?: string;
  existingRunSignature?: string;
  runSignature: string;
  existingBaseSha256?: string;
  baseSha256?: string;
}): void {
  if (!params.hasPriorProgress) return;
  if (params.filterAdmission && params.existingAdmissionMode !== "true") {
    throw new Error(
      "Refusing --filter-admission on an existing unfiltered output DB; pass --reset to re-audit cleanly",
    );
  }
  if (!params.filterAdmission && params.existingAdmissionMode === "true") {
    throw new Error(
      "Refusing unfiltered run on an existing --filter-admission output DB; pass --reset to rebuild cleanly",
    );
  }
  if (params.existingRunSignature !== params.runSignature) {
    throw new Error(
      `Refusing resume with mismatched run signature (existing=${params.existingRunSignature ?? "none"}, current=${params.runSignature}); pass --reset to re-process`,
    );
  }
  if (params.baseSha256 && params.existingBaseSha256 !== params.baseSha256) {
    throw new Error(
      `Refusing resume with missing or mismatched base_sha256 (existing=${params.existingBaseSha256 ?? "none"}, current=${params.baseSha256}); pass --reset to rebuild`,
    );
  }
}

function selectPrimaryLegacyVersion(
  versions: readonly LegacyVerRow[],
  sources: readonly LegacySourceRow[],
): LegacyVerRow | undefined {
  const sourcedVerIds = new Set(sources.map((s) => s.version_id).filter((x): x is string => Boolean(x)));
  const starsByVer = new Map<string, number>();
  for (const s of sources) {
    if (
      s.version_id &&
      typeof s.stars === "number" &&
      Number.isFinite(s.stars) &&
      s.stars > 0 &&
      !isLowTrustMirrorUrl(s.url)
    ) {
      const prev = starsByVer.get(s.version_id) ?? 0;
      if (s.stars > prev) starsByVer.set(s.version_id, s.stars);
    }
  }
  const authorFileCountOf = (v: LegacyVerRow): number => {
    try {
      const arr = JSON.parse(v.file_tree_json || "[]") as unknown;
      return Array.isArray(arr)
        ? arr.filter(
            (f) =>
              typeof f === "object" &&
              f !== null &&
              typeof (f as { path?: unknown }).path === "string" &&
              !isPlatformWrapperFile((f as { path: string }).path),
          ).length
        : 0;
    } catch {
      return 0;
    }
  };
  const primaryPool = versions.filter((v) => sourcedVerIds.has(v.version_id));
  const candidatesForPrimary = primaryPool.length > 0 ? [...primaryPool] : [...versions];
  candidatesForPrimary.sort((a, b) =>
    comparePrimaryVersion(
      {
        versionLabel: a.version_label,
        authorFileCount: authorFileCountOf(a),
        downloads: a.downloads,
        stars: starsByVer.get(a.version_id) ?? 0,
        publishedAt: a.published_at,
      },
      {
        versionLabel: b.version_label,
        authorFileCount: authorFileCountOf(b),
        downloads: b.downloads,
        stars: starsByVer.get(b.version_id) ?? 0,
        publishedAt: b.published_at,
      },
    ),
  );
  return candidatesForPrimary.at(0);
}

function assertSafeOutputTarget(basePath: string, outPath: string, isReset: boolean): void {
  const absBase = path.resolve(basePath);
  const absOut = path.resolve(outPath);
  if (!fs.existsSync(absBase)) {
    throw new Error(`Base database does not exist: ${absBase}`);
  }
  const realBase = resolveExistingRealPath(absBase);
  const realOut = resolveExistingRealPath(absOut);
  if (absBase === absOut || realBase === realOut) {
    throw new Error(`Refusing to write because --out matches --base (${absOut})`);
  }
  const baseName = path.basename(realOut);
  if (baseName === "skills-v3.db" || baseName === "skills-demo.db") {
    throw new Error(`Refusing to write to protected database filename: ${baseName}`);
  }
  if (fs.existsSync(absOut)) {
    const checkDb = new DatabaseSync(absOut, { readOnly: true });
    try {
      const isV4 = isV4CleanDb(checkDb);
      const devMeta = checkDb
        .prepare("SELECT value FROM meta WHERE key = 'dev_dataset'")
        .get() as { value?: string } | undefined;
      if (!isV4) {
        throw new Error(`Refusing to write to existing non-v4 database: ${absOut}`);
      }
      if (isReset && !devMeta?.value) {
        throw new Error(`Refusing --reset on existing non-dev database: ${absOut}`);
      }
    } finally {
      checkDb.close();
    }
  }
}

function copyExcludedFingerprints(src: DatabaseSync, dst: DatabaseSync): number {
  const hasTable = src
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'excluded_fingerprints'")
    .get() as { ok?: number } | undefined;
  if (!hasTable?.ok) return 0;
  const rows = src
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
  if (rows.length === 0) return 0;
  const insertEx = dst.prepare(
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
  dst.exec("BEGIN;");
  try {
    for (const r of rows) {
      insertEx.run(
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
    dst.exec("COMMIT;");
  } catch (err) {
    dst.exec("ROLLBACK;");
    throw err;
  }
  return rows.length;
}

function copyUpdateReports(src: DatabaseSync, dst: DatabaseSync): number {
  const hasTable = src
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'update_reports'")
    .get() as { ok?: number } | undefined;
  if (!hasTable?.ok) return 0;
  const rows = src
    .prepare("SELECT run_date, generated_at, report_json FROM update_reports ORDER BY generated_at ASC")
    .all() as { run_date: string; generated_at: string; report_json: string }[];
  if (rows.length === 0) return 0;
  const ins = dst.prepare(
    "INSERT OR REPLACE INTO update_reports (run_date, generated_at, report_json) VALUES (?, ?, ?)",
  );
  dst.exec("BEGIN;");
  try {
    for (const r of rows) ins.run(r.run_date, r.generated_at, r.report_json);
    dst.exec("COMMIT;");
  } catch (err) {
    dst.exec("ROLLBACK;");
    throw err;
  }
  return rows.length;
}

export function loadObjectIdsFile(filePath: string): Set<string> {
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    throw new Error("--object-ids-file requires a non-empty file path");
  }
  const abs = path.resolve(trimmedPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`--object-ids-file not found: ${abs}`);
  }
  const stat = fs.statSync(abs);
  if (!stat.isFile()) {
    throw new Error(`--object-ids-file must be a regular file: ${abs}`);
  }
  const raw = fs.readFileSync(abs, "utf8");
  const ids = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/#.*$/, "").trim();
    if (!trimmed) continue;
    for (const part of trimmed.split(/[\s,]+/)) {
      const id = part.trim();
      if (id) ids.add(id);
    }
  }
  if (ids.size === 0) {
    throw new Error(`--object-ids-file contains no object IDs: ${abs}`);
  }
  return ids;
}

export function parseProcessV4CliArgs(argv: string[]): {
  basePath: string;
  outPath: string;
  limit: number | null;
  concurrency: number;
  reset: boolean;
  filterAdmission: boolean;
  provider: SinglePassProvider;
  llmModel: string;
  shardIndex: number;
  shardTotal: number;
  objectIdsFile: string | null;
} {
  let basePath = "data/corpus/skills-v3-dev500-base.db";
  let outPath = "data/corpus/skills-v3-dev500.db";
  let limit: number | null = null;
  let concurrency = 5;
  let reset = false;
  let filterAdmission = false;
  let shardIndex = 0;
  let shardTotal = 1;
  let objectIdsFile: string | null = null;
  const envProvider = (process.env.OFFLINE_LLM_PROVIDER ?? "").trim().toLowerCase();
  const hasExplicitOfflineKey = Boolean(process.env.OFFLINE_LLM_API_KEY?.trim());
  const hasPairedAnthropicCompat = Boolean(
    process.env.ANTHROPIC_AUTH_TOKEN?.trim() && process.env.ANTHROPIC_BASE_URL?.trim(),
  );
  let provider: SinglePassProvider =
    envProvider === "gemini"
      ? "gemini"
      : envProvider === "glm" || hasExplicitOfflineKey || hasPairedAnthropicCompat
        ? "glm"
        : "gemini";
  let explicitModel = "";

  let i = 0;
  const takeValue = (flag: string, inlineVal: string | undefined): string => {
    if (inlineVal !== undefined) {
      if (!inlineVal.trim()) throw new Error(`Flag ${flag} requires a non-empty value`);
      return inlineVal;
    }
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    i += 1;
    return val;
  };
  for (; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.indexOf("=");
    const a = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    if (a === "--base") basePath = takeValue("--base", inlineVal);
    else if (a === "--out") outPath = takeValue("--out", inlineVal);
    else if (a === "--limit") {
      const parsedLimit = Number.parseInt(takeValue("--limit", inlineVal), 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
        throw new Error(`Invalid --limit value (expected integer >= 1)`);
      }
      limit = parsedLimit;
    } else if (a === "--concurrency") {
      const parsedConc = Number.parseInt(takeValue("--concurrency", inlineVal), 10);
      if (!Number.isFinite(parsedConc) || parsedConc < 1) {
        throw new Error(`Invalid --concurrency value (expected integer 1..12)`);
      }
      concurrency = Math.min(12, parsedConc);
    } else if (a === "--shard") {
      const shardRaw = takeValue("--shard", inlineVal).trim();
      const m = /^(\d+)\/(\d+)$/.exec(shardRaw);
      if (!m) {
        throw new Error(`Invalid --shard "${shardRaw}" (expected <index>/<total>, e.g. 0/3)`);
      }
      shardIndex = Number.parseInt(m[1], 10);
      shardTotal = Number.parseInt(m[2], 10);
      if (shardTotal < 1 || shardTotal > 64 || shardIndex < 0 || shardIndex >= shardTotal) {
        throw new Error(`Invalid --shard "${shardRaw}" (require 0 <= index < total and 1 <= total <= 64)`);
      }
    } else if (a === "--provider") {
      const p = takeValue("--provider", inlineVal).trim().toLowerCase();
      if (p !== "glm" && p !== "gemini") {
        throw new Error(`Unsupported --provider "${p}" (expected "glm" or "gemini")`);
      }
      provider = p;
    } else if (a === "--model") explicitModel = takeValue("--model", inlineVal).trim();
    else if (a === "--object-ids-file") {
      const val = takeValue("--object-ids-file", inlineVal).trim();
      if (!val) throw new Error("--object-ids-file requires a non-empty file path");
      objectIdsFile = val;
    } else if (a === "--reset" && inlineVal === undefined) reset = true;
    else if (a === "--filter-admission" && inlineVal === undefined) filterAdmission = true;
    else throw new Error(`Unknown CLI flag: ${raw}`);
  }

  if (reset && objectIdsFile !== null) {
    throw new Error("Refusing to combine --reset with --object-ids-file");
  }

  const llmModel =
    explicitModel ||
    process.env.OFFLINE_LLM_MODEL?.trim() ||
    (provider === "glm" ? DEFAULT_GLM_MODEL : DEFAULT_GEMINI_SINGLE_PASS_MODEL);

  return {
    basePath,
    outPath,
    limit,
    concurrency,
    reset,
    filterAdmission,
    provider,
    llmModel,
    shardIndex,
    shardTotal,
    objectIdsFile,
  };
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

export async function runProcessV4(): Promise<void> {
  const args = parseProcessV4CliArgs(process.argv.slice(2));
  const targetedIds = args.objectIdsFile ? loadObjectIdsFile(args.objectIdsFile) : null;
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  if (!geminiApiKey) throw new Error("GEMINI_API_KEY is required for gemini-embedding-2");

  const explicitOfflineKey = process.env.OFFLINE_LLM_API_KEY?.trim() ?? "";
  const explicitOfflineBase = process.env.OFFLINE_LLM_BASE_URL?.trim() ?? "";
  const anthropicCompatBase = process.env.ANTHROPIC_BASE_URL?.trim() ?? "";
  const anthropicCompatToken = process.env.ANTHROPIC_AUTH_TOKEN?.trim() ?? "";
  let glmBaseUrl = DEFAULT_GLM_BASE_URL;
  let glmApiKey = "";
  if (explicitOfflineKey) {
    glmApiKey = explicitOfflineKey;
    glmBaseUrl = explicitOfflineBase || DEFAULT_GLM_BASE_URL;
  } else if (anthropicCompatBase && anthropicCompatToken && !explicitOfflineBase) {
    glmApiKey = anthropicCompatToken;
    glmBaseUrl = anthropicCompatBase;
  }
  if (args.provider === "glm" && !glmApiKey) {
    throw new Error(
      "OFFLINE_LLM_API_KEY (or paired ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN without conflicting OFFLINE_LLM_BASE_URL) is required for --provider glm",
    );
  }

  assertSafeOutputTarget(args.basePath, args.outPath, args.reset);
  const src = new DatabaseSync(args.basePath, { readOnly: true });
  try {
    validateLegacyBaseDb(src, args.basePath);
  } catch (err) {
    src.close();
    throw err;
  }
  if (args.reset) {
    for (const p of [args.outPath, `${args.outPath}-wal`, `${args.outPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
  const dst = openV4Db(args.outPath, false);
  copyExcludedFingerprints(src, dst);
  if (!targetedIds && args.shardTotal === 1) {
    copyUpdateReports(src, dst);
  }
  const geminiClient = new GeminiV3Client({
    apiKey: geminiApiKey,
    summaryModel: args.provider === "gemini" ? args.llmModel : DEFAULT_GEMINI_SINGLE_PASS_MODEL,
    timeoutMs: 90_000,
  });

  const baseSha256 = computeFileSha256(args.basePath);
  const shardSuffix = args.shardTotal > 1 ? `:shard=${args.shardIndex}/${args.shardTotal}` : "";
  const runSignature = `${args.provider}:${args.llmModel}:${SINGLE_PASS_SEMANTICS_VERSION}:${args.filterAdmission ? "filtered" : "unfiltered"}${shardSuffix}`;
  const existingAdmissionMode = (
    dst.prepare("SELECT value FROM meta WHERE key = 'admission_filtered'").get() as { value?: string } | undefined
  )?.value;
  const existingRunSignature = (
    dst.prepare("SELECT value FROM meta WHERE key = 'run_signature'").get() as { value?: string } | undefined
  )?.value;
  const existingBaseSha256 = (
    dst.prepare("SELECT value FROM meta WHERE key = 'base_sha256'").get() as { value?: string } | undefined
  )?.value;
  const alreadyDone = new Set<string>(
    (dst.prepare("SELECT object_id FROM objects").all() as { object_id: string }[]).map((r) => r.object_id),
  );
  const existingExclusionRows = dst
    .prepare(
      `SELECT fingerprint, object_id, skill_id, source_url, reason FROM excluded_fingerprints
       WHERE reason LIKE '%_singlepass'
          OR reason = 'non_markdown_source_code_file'
          OR lower(reason) LIKE '%takedown%'
          OR lower(reason) LIKE '%opt-out%'`,
    )
    .all() as {
    fingerprint: string;
    object_id: string | null;
    skill_id: string | null;
    source_url: string;
    reason: string;
  }[];
  const takedownRows = existingExclusionRows.filter((r) => /takedown|opt-out/i.test(r.reason));
  const takedownFingerprints = new Set<string>(takedownRows.map((r) => r.fingerprint));
  const takedownObjectIds = new Set<string>(
    takedownRows.map((r) => r.object_id).filter((x): x is string => Boolean(x)),
  );
  const takedownSkillIds = new Set<string>();
  for (const r of takedownRows) {
    if (r.skill_id) takedownSkillIds.add(r.skill_id);
    if (r.fingerprint && r.fingerprint.startsWith("skill:")) {
      const sid = r.fingerprint.slice(6).trim();
      if (sid) takedownSkillIds.add(sid);
    }
  }
  const takedownSourceUrls = new Set<string>();
  for (const r of takedownRows) {
    const norm = r.source_url.trim().replace(/\/+$/, "").toLowerCase();
    if (!norm) continue;
    takedownSourceUrls.add(norm);
    for (const alias of expandSkillHubExclusionAliases(r.source_url)) takedownSourceUrls.add(alias);
  }
  if (fs.existsSync(DEFAULT_OPT_OUT_PATH)) {
    try {
      const optEntries = JSON.parse(fs.readFileSync(DEFAULT_OPT_OUT_PATH, "utf8")) as {
        fingerprint?: string;
        objectId?: string;
        skillId?: string;
        sourceUrl?: string;
      }[];
      if (Array.isArray(optEntries)) {
        for (const e of optEntries) {
          if (e.fingerprint) {
            takedownFingerprints.add(e.fingerprint);
            if (e.fingerprint.startsWith("skill:")) {
              const sid = e.fingerprint.slice(6).trim();
              if (sid) takedownSkillIds.add(sid);
            }
          }
          if (e.skillId) takedownSkillIds.add(e.skillId);
          if (e.objectId) takedownObjectIds.add(e.objectId);
          if (e.sourceUrl) {
            const norm = e.sourceUrl.trim().replace(/\/+$/, "").toLowerCase();
            if (norm) {
              takedownSourceUrls.add(norm);
              for (const alias of expandSkillHubExclusionAliases(e.sourceUrl)) takedownSourceUrls.add(alias);
            }
          }
        }
      }
    } catch {
    }
  }
  const takedownUrlList = [...takedownSourceUrls];
  const existingSinglepassExclusionRows = existingExclusionRows.filter((r) => r.reason.endsWith("_singlepass"));
  const hasPriorProgress = alreadyDone.size > 0 || existingSinglepassExclusionRows.length > 0;
  try {
    if (targetedIds) {
      if (hasPriorProgress) {
        if (args.filterAdmission && existingAdmissionMode !== "true") {
          throw new Error(
            "Refusing --filter-admission on an existing unfiltered output DB; pass --reset on a full rebuild",
          );
        }
        if (!args.filterAdmission && existingAdmissionMode === "true") {
          throw new Error(
            "Refusing unfiltered targeted run on an existing --filter-admission output DB",
          );
        }
      }
    } else {
      assertResumableRunState({
        hasPriorProgress,
        filterAdmission: args.filterAdmission,
        existingAdmissionMode,
        existingRunSignature,
        runSignature,
        existingBaseSha256,
        baseSha256,
      });
    }
  } catch (err) {
    dst.close();
    src.close();
    throw err;
  }
  const writeMeta = dst.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
  if (/(?:^|[-_])dev\d+/i.test(path.basename(args.outPath))) {
    writeMeta.run("dev_dataset", "v4-singlepass-clean");
  }
  if (!targetedIds || !hasPriorProgress) {
    writeMeta.run("admission_filtered", args.filterAdmission ? "true" : "false");
    writeMeta.run("run_signature", runSignature);
    writeMeta.run("base_sha256", baseSha256);
  }

  const alreadyExcludedFingerprints = new Set<string>([
    ...takedownFingerprints,
    ...(existingRunSignature === runSignature
      ? existingExclusionRows
          .filter((r) => r.reason === "non_markdown_source_code_file" || args.filterAdmission)
          .map((r) => r.fingerprint)
      : []),
  ]);

  const selVers = src.prepare(
    "SELECT * FROM object_versions WHERE object_id = ? ORDER BY is_primary DESC, downloads DESC",
  );
  const selSrcs = src.prepare("SELECT * FROM object_sources WHERE object_id = ? ORDER BY id ASC");

  const isTakedownObject = (
    objId: string,
    vers: readonly LegacyVerRow[],
    srcs: readonly LegacySourceRow[],
    aliasSkillIds: readonly string[],
  ): boolean => {
    if (takedownObjectIds.has(objId)) return true;
    for (const v of vers) {
      if (v.skill_id && (takedownSkillIds.has(v.skill_id) || takedownFingerprints.has(`skill:${v.skill_id}`))) {
        return true;
      }
      if (v.clean_package_sha256 && takedownFingerprints.has(v.clean_package_sha256)) return true;
      if (v.package_sha256 && takedownFingerprints.has(v.package_sha256)) return true;
      if (v.skill_md_sha256 && takedownFingerprints.has(v.skill_md_sha256)) return true;
      if (takedownFingerprints.has(v.version_id)) return true;
    }
    for (const sid of aliasSkillIds) {
      if (sid && (takedownSkillIds.has(sid) || takedownFingerprints.has(`skill:${sid}`))) return true;
    }
    for (const s of srcs) {
      const norm = (s.url || "").trim().replace(/\/+$/, "").toLowerCase();
      if (!norm) continue;
      if (takedownSourceUrls.has(norm)) return true;
      for (const alias of expandSkillHubExclusionAliases(s.url || "")) {
        if (takedownSourceUrls.has(alias)) return true;
      }
      if (takedownUrlList.some((ex) => norm.startsWith(`${ex}/`))) return true;
    }
    return false;
  };

  const allObjs = src
    .prepare("SELECT * FROM objects ORDER BY downloads DESC, object_id ASC")
    .all() as unknown as LegacyObjRow[];
  if (!targetedIds || !hasPriorProgress) {
    writeMeta.run("shard_index", String(args.shardIndex));
    writeMeta.run("shard_total", String(args.shardTotal));
    writeMeta.run("source_object_count", String(allObjs.length));
  }
  const srcHasLegacyIdMap = hasTable(src, "legacy_id_map");
  const srcHasSkillAliases = hasTable(src, "skill_aliases");
  const selLegacyAliases = srcHasLegacyIdMap
    ? src.prepare("SELECT skill_id, version_id FROM legacy_id_map WHERE object_id = ?")
    : srcHasSkillAliases
      ? src.prepare("SELECT skill_id, version_id FROM skill_aliases WHERE object_id = ?")
      : null;

  const delAliasesByObj = dst.prepare("DELETE FROM skill_aliases WHERE object_id = ?");
  const insertAlias = dst.prepare(
    "INSERT OR REPLACE INTO skill_aliases (skill_id, object_id, version_id) VALUES (?, ?, ?)",
  );
  const delFtsEarly = dst.prepare("DELETE FROM objects_fts WHERE object_id = ?");
  const delSrcsEarly = dst.prepare("DELETE FROM object_sources WHERE object_id = ?");
  const delVersEarly = dst.prepare("DELETE FROM object_versions WHERE object_id = ?");
  const delObjEarly = dst.prepare("DELETE FROM objects WHERE object_id = ?");

  const shardedObjs = targetedIds
    ? allObjs.filter((o) => targetedIds.has(o.object_id))
    : args.shardTotal > 1
      ? allObjs.filter((_, idx) => idx % args.shardTotal === args.shardIndex)
      : allObjs;
  const readAliasIds = (objId: string): string[] => {
    if (!selLegacyAliases) return [];
    const rows = selLegacyAliases.all(objId) as { skill_id: string | null }[];
    return rows.map((r) => r.skill_id ?? "").filter(Boolean);
  };
  const pendingObjs = targetedIds
    ? shardedObjs.filter((o) => {
        const vers = selVers.all(o.object_id) as unknown as LegacyVerRow[];
        const srcs = selSrcs.all(o.object_id) as unknown as LegacySourceRow[];
        if (isTakedownObject(o.object_id, vers, srcs, readAliasIds(o.object_id))) {
          if (alreadyDone.has(o.object_id)) {
            delFtsEarly.run(o.object_id);
            delAliasesByObj.run(o.object_id);
            delSrcsEarly.run(o.object_id);
            delVersEarly.run(o.object_id);
            delObjEarly.run(o.object_id);
            alreadyDone.delete(o.object_id);
          }
          return false;
        }
        return true;
      })
    : shardedObjs.filter((o) => {
        const vers = selVers.all(o.object_id) as unknown as LegacyVerRow[];
        const srcs = selSrcs.all(o.object_id) as unknown as LegacySourceRow[];
        if (isTakedownObject(o.object_id, vers, srcs, readAliasIds(o.object_id))) {
          if (alreadyDone.has(o.object_id)) {
            delFtsEarly.run(o.object_id);
            delAliasesByObj.run(o.object_id);
            delSrcsEarly.run(o.object_id);
            delVersEarly.run(o.object_id);
            delObjEarly.run(o.object_id);
            alreadyDone.delete(o.object_id);
          }
          return false;
        }
        if (alreadyDone.has(o.object_id)) return false;
        if (alreadyExcludedFingerprints.size > 0) {
          const pv = selectPrimaryLegacyVersion(vers, srcs);
          const fp = pv ? pv.clean_package_sha256 || pv.package_sha256 || pv.version_id : "";
          if (fp && alreadyExcludedFingerprints.has(fp)) return false;
        }
        return true;
      });
  const queue = args.limit ? pendingObjs.slice(0, args.limit) : pendingObjs;

  console.log(
    `[process-v4] base=${args.basePath} out=${args.outPath} total=${allObjs.length} shard=${args.shardIndex}/${args.shardTotal} shardTotal=${shardedObjs.length} alreadyDone=${alreadyDone.size} queue=${queue.length} concurrency=${args.concurrency} provider=${args.provider} llm=${args.llmModel} filterAdmission=${args.filterAdmission}`,
  );

  const insertObj = dst.prepare(
    `INSERT OR REPLACE INTO objects (
       object_id, name, author, summary, language, primary_version_id,
       downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertVer = dst.prepare(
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
  const delSrcs = dst.prepare("DELETE FROM object_sources WHERE object_id = ?");
  const insertSrc = dst.prepare(
    `INSERT INTO object_sources (
       object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertExcluded = dst.prepare(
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
  const delFtsByObj = dst.prepare("DELETE FROM objects_fts WHERE object_id = ?");
  const delVersByObj = dst.prepare("DELETE FROM object_versions WHERE object_id = ?");
  const delObjById = dst.prepare("DELETE FROM objects WHERE object_id = ?");
  const removeAndExclude = (
    objectId: string,
    fp: string,
    skillId: string,
    name: string,
    sourceUrl: string,
    reason: string,
    invProb: number,
    subProb: number,
  ): void => {
    dst.exec("BEGIN;");
    try {
      insertExcluded.run(
        fp,
        objectId,
        skillId,
        sanitizeCardText(name, MAX_OBJECT_NAME_CHARS),
        sourceUrl,
        reason,
        invProb,
        subProb,
        new Date().toISOString(),
      );
      delFtsByObj.run(objectId);
      delAliasesByObj.run(objectId);
      delSrcs.run(objectId);
      delVersByObj.run(objectId);
      delObjById.run(objectId);
      dst.exec("COMMIT;");
    } catch (exErr) {
      dst.exec("ROLLBACK;");
      throw exErr;
    }
  };

  const t0 = Date.now();
  let okCount = 0;
  let excludedCount = 0;
  let errCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  await mapWithConcurrency(queue, args.concurrency, async (obj) => {
    try {
      const versions = selVers.all(obj.object_id) as unknown as LegacyVerRow[];
      const sources = selSrcs.all(obj.object_id) as unknown as LegacySourceRow[];
      const primaryVer = selectPrimaryLegacyVersion(versions, sources);
      if (!primaryVer) throw new Error(`Missing primary version for ${obj.object_id}`);

      const currentFingerprint = primaryVer.clean_package_sha256 || primaryVer.package_sha256 || primaryVer.version_id;
      if (args.filterAdmission && alreadyExcludedFingerprints.has(currentFingerprint)) {
        excludedCount += 1;
        return;
      }

      const cleanName = repairCorruptedSkillName(obj.name, primaryVer.skill_md, primaryVer.frontmatter_name);

      const hasMdEntry = Boolean(primaryVer.entry_path && /\.md(?:own)?$/i.test(primaryVer.entry_path));
      const entryIsRawCode = Boolean(primaryVer.entry_path && RAW_CODE_EXT_RE.test(primaryVer.entry_path));
      const allSourcesRawCode =
        sources.length > 0 &&
        sources.every((s) => {
          try {
            return RAW_CODE_EXT_RE.test(new URL(s.url).pathname);
          } catch {
            return RAW_CODE_EXT_RE.test(s.url);
          }
        });
      if (entryIsRawCode || (!hasMdEntry && allSourcesRawCode)) {
        const fp = primaryVer.clean_package_sha256 || primaryVer.package_sha256 || primaryVer.version_id;
        removeAndExclude(
          obj.object_id,
          fp,
          primaryVer.skill_id,
          cleanName,
          sources[0]?.url ?? "",
          "non_markdown_source_code_file",
          0,
          0,
        );
        excludedCount += 1;
        return;
      }

      let zipEntries: ReturnType<typeof readPackageTextEntriesFromZip> | null = null;
      if (primaryVer.zip_key) {
        const zipPath = resolvePackageZipFile(primaryVer.zip_key);
        if (
          zipPath &&
          verifyPackageZipIntegrity(zipPath, {
            rootDir: primaryVer.root_dir,
            entryPath: primaryVer.entry_path,
            packageSha256: primaryVer.package_sha256,
            skillMdSha256: primaryVer.skill_md_sha256,
          })
        ) {
          zipEntries = readPackageTextEntriesFromZip(zipPath, primaryVer.root_dir);
        }
      }

      const { staticFacts, promptContext } = extractStaticFacts({
        name: cleanName,
        language: obj.language,
        skillMd: primaryVer.skill_md,
        entryPath: primaryVer.entry_path,
        zipEntries,
        fileTreeJson: primaryVer.file_tree_json,
        accessProfileJson: primaryVer.access_profile_json,
      });

      const packed = packFullPackageForLlm({
        skillMd: primaryVer.skill_md,
        entryPath: primaryVer.entry_path,
        zipEntries,
        securitySnippets: promptContext.securitySnippets ?? [],
        securityEvidenceFiles: promptContext.securityEvidenceFiles ?? [],
      });

      const userPayload = buildSinglePassUserPayload({
        name: cleanName,
        staticFacts,
        promptContext,
        packed,
      });

      let callRes;
      let effectiveProvider: string = args.provider;
      let effectiveModel: string = args.llmModel;
      if (args.provider === "glm") {
        try {
          callRes = await callSinglePassAnthropicCompatible({
            baseUrl: glmBaseUrl,
            apiKey: glmApiKey,
            model: args.llmModel,
            userPayload,
          });
        } catch (err) {
          if (isModeration1301Error(err) && geminiApiKey) {
            console.warn(
              `[process-v4] GLM code 1301 moderation block on ${obj.object_id} (${cleanName}); falling back to gemini`,
            );
            callRes = await callSinglePassGemini({
              client: geminiClient,
              userPayload,
            });
            effectiveProvider = "gemini-1301-fallback";
            effectiveModel = DEFAULT_GEMINI_SINGLE_PASS_MODEL;
          } else {
            throw err;
          }
        }
      } else {
        callRes = await callSinglePassGemini({
          client: geminiClient,
          userPayload,
        });
      }
      totalInputTokens += callRes.inputTokens;
      totalOutputTokens += callRes.outputTokens;

      const extracted = normalizeSinglePassResult({
        raw: callRes.raw,
        name: cleanName,
        skillMd: primaryVer.skill_md,
        fallbackSummary: obj.summary,
        staticFacts,
        promptContext,
        packed,
      });

      if (args.filterAdmission && (!extracted.isInvestment || !extracted.isSubstantive)) {
        const fp = primaryVer.clean_package_sha256 || primaryVer.package_sha256 || primaryVer.version_id;
        removeAndExclude(
          obj.object_id,
          fp,
          primaryVer.skill_id,
          cleanName,
          sources[0]?.url ?? "",
          !extracted.isInvestment ? "not_investment_singlepass" : "not_substantive_singlepass",
          extracted.isInvestment ? 1 : 0,
          extracted.isSubstantive ? 1 : 0,
        );
        excludedCount += 1;
        return;
      }

      const omittedScriptsCount = packed.omittedScriptsCount ?? 0;
      const omittedDocsCount = packed.omittedDocsCount ?? 0;
      const hasInspectedScripts =
        staticFacts.scriptsCount > 0 &&
        staticFacts.packageSource === "zip" &&
        !staticFacts.staticWarnings.includes("oversized_or_unextracted_scripts") &&
        omittedScriptsCount === 0;

      const finalImplQuality: V4ImplQuality =
        !extracted.isSubstantive && staticFacts.scriptsCount > 0 && hasInspectedScripts
          ? "stub_or_mock"
          : extracted.implementationQuality;

      const finalSecurityStatus: V4SecurityStatus =
        extracted.securityStatus === "suspicious"
          ? "suspicious"
          : omittedDocsCount > 0 || (staticFacts.scriptsCount > 0 && !hasInspectedScripts)
            ? "uninspected"
            : extracted.securityStatus;

      const cleanFirstSeen = resolveIndexedAt(
        obj.first_seen,
        sources.map((s) => s.fetched_at),
        obj.last_updated,
      );

      const mergedConfigEnvVars = filterUserFacingConfigEnvVars([
        ...staticFacts.configEnvVars,
        ...extracted.extraConfigEnvVars,
      ]);

      const analysisScope: SkillCardAnalysisScope =
        staticFacts.scriptsCount === 0
          ? "doc_only"
          : hasInspectedScripts
            ? "static_and_ai"
            : "static_scripts_only";

      const warnings = [
        ...new Set<string>([
          ...staticFacts.staticWarnings,
          ...(omittedScriptsCount > 0 ? ["oversized_or_unextracted_scripts"] : []),
          ...(omittedDocsCount > 0 ? ["oversized_or_unextracted_docs"] : []),
        ]),
      ].sort();

      const envVarsForSearch = [
        ...new Set([
          ...extracted.credentials.map((c) => c.envVar).filter((x): x is string => Boolean(x)),
          ...mergedConfigEnvVars,
        ]),
      ];

      const embedText = buildV4EmbeddingDocument({
        name: cleanName,
        summary: extracted.summary,
        expectedInput: extracted.expectedInput,
        capabilities: extracted.capabilities,
        markets: extracted.markets,
        assetClasses: extracted.assetClasses,
        investmentPhilosophy: extracted.investmentPhilosophy,
        dataProviders: staticFacts.dataProviders,
        envVars: envVarsForSearch,
        executionMode: extracted.executionMode,
        dataInput: extracted.dataInput,
        accessTier: extracted.accessTier,
        skillMd: primaryVer.skill_md,
      });
      const embedFloat = await geminiClient.embedText(embedText, 768);
      const embedInt8 = quantizeInt8(embedFloat);

      const dedupedSrcs: typeof sources = [];
      const shByPairKey = new Map<string, number>();
      for (const s of sources) {
        if (s.platform.trim().toLowerCase() === "skillhub") {
          const pair = extractSkillHubPair(s.url);
          if (pair) {
            const pairKey = `${s.version_id ?? ""}|${pair.baseNs.toLowerCase()}|${pair.slug.toLowerCase()}`;
            const existingIdx = shByPairKey.get(pairKey);
            if (existingIdx !== undefined) {
              const prev = dedupedSrcs[existingIdx];
              const prevPair = extractSkillHubPair(prev.url);
              const preferIncoming = Boolean(pair.isClawhubPrefixed && prevPair && !prevPair.isClawhubPrefixed);
              const mergedDownloads = Math.max(prev.downloads, s.downloads);
              const mergedStars = mergeNullableStars(prev.stars, s.stars);
              const mergedFetchedAt =
                parseIsoTimestampMs(s.fetched_at) > parseIsoTimestampMs(prev.fetched_at)
                  ? s.fetched_at
                  : prev.fetched_at;
              dedupedSrcs[existingIdx] = preferIncoming
                ? { ...s, url: pair.canonicalUrl, downloads: mergedDownloads, stars: mergedStars, fetched_at: mergedFetchedAt }
                : { ...prev, url: prevPair?.canonicalUrl ?? prev.url, downloads: mergedDownloads, stars: mergedStars, fetched_at: mergedFetchedAt };
              continue;
            }
            shByPairKey.set(pairKey, dedupedSrcs.length);
            dedupedSrcs.push({ ...s, url: pair.canonicalUrl });
            continue;
          }
        }
        dedupedSrcs.push(s);
      }
      const dedupedSourceCount = new Set(
        dedupedSrcs.map((s) => `${s.platform.trim().toLowerCase()}|${s.url}`),
      ).size;
      const objectStars = computeObjectStars(dedupedSrcs);

      const pipelineMeta = JSON.stringify({
        scannerVersion: SKILL_CARD_SCANNER_VERSION,
        provider: effectiveProvider,
        llmModel: effectiveModel,
        packMode: packed.mode,
        rawTextBytes: packed.rawTotalBytes,
        packedBytes: packed.packedBytes,
        omittedScriptsCount,
        omittedDocsCount,
        semanticsVersion: SINGLE_PASS_SEMANTICS_VERSION,
        processedAt: new Date().toISOString(),
      });

      dst.exec("BEGIN;");
      try {
        insertObj.run(
          obj.object_id,
          sanitizeCardText(cleanName, MAX_OBJECT_NAME_CHARS),
          sanitizeCardText(obj.author || "", MAX_OBJECT_AUTHOR_CHARS),
          sanitizeCardText(extracted.summary, MAX_SUMMARY_CHARS),
          extracted.language,
          primaryVer.version_id,
          obj.downloads,
          obj.installs,
          objectStars,
          dedupedSourceCount,
          obj.version_count,
          cleanFirstSeen,
          obj.last_updated,
          embedInt8,
        );

        for (const v of versions) {
          const isPrimary = v.version_id === primaryVer.version_id;
          const secondaryScriptsCount = isPrimary ? staticFacts.scriptsCount : countScriptsInFileTreeJson(v.file_tree_json);
          const versionExecutionMode: V4ExecutionMode = isPrimary
            ? extracted.executionMode
            : secondaryScriptsCount > 0
              ? "runnable_script"
              : extracted.executionMode === "runnable_script"
                ? "methodology_guide"
                : extracted.executionMode;
          const versionImplQuality: V4ImplQuality = isPrimary
            ? finalImplQuality
            : secondaryScriptsCount > 0
              ? "uninspected"
              : "no_code";
          const versionSecurityStatus: V4SecurityStatus = isPrimary ? finalSecurityStatus : "uninspected";
          insertVer.run(
            v.version_id,
            v.object_id,
            v.skill_id,
            sanitizeCardText(v.version_label || "", MAX_VERSION_LABEL_CHARS),
            v.published_at,
            isPrimary ? 1 : 0,
            v.downloads,
            v.entry_path,
            v.root_dir,
            v.zip_key,
            v.package_sha256,
            v.clean_package_sha256,
            v.skill_md,
            v.file_tree_json,
            JSON.stringify(extracted.markets),
            JSON.stringify(extracted.assetClasses),
            JSON.stringify(extracted.investmentPhilosophy),
            isPrimary ? extracted.expectedInput : "",
            isPrimary ? extracted.expectedOutput : "",
            JSON.stringify(isPrimary ? extracted.capabilities : []),
            JSON.stringify(isPrimary ? extracted.limitations : []),
            versionExecutionMode,
            extracted.dataInput,
            isPrimary ? analysisScope : secondaryScriptsCount > 0 ? "static_scripts_only" : "doc_only",
            isPrimary ? staticFacts.packageSource : "db_metadata_only",
            secondaryScriptsCount,
            isPrimary && staticFacts.hasManifest ? 1 : 0,
            versionSecurityStatus,
            isPrimary ? extracted.securityNote : "",
            versionImplQuality,
            isPrimary ? extracted.docCodeDriftNote : "",
            isPrimary ? extracted.mutationScope : "unverified",
            isPrimary ? extracted.liveTrading : "unverified",
            JSON.stringify(isPrimary ? warnings : ["secondary_version_uninspected"]),
            extracted.accessTier,
            JSON.stringify(isPrimary ? extracted.credentials : []),
            JSON.stringify(isPrimary ? mergedConfigEnvVars : []),
            JSON.stringify(isPrimary ? staticFacts.engines : []),
            JSON.stringify(
              isPrimary
                ? { pip: staticFacts.pip, npm: staticFacts.npm, systemRequirements: staticFacts.osBlockers }
                : { pip: [], npm: [], systemRequirements: [] },
            ),
            JSON.stringify(
              isPrimary ? staticFacts.externalDependencies : { mcps: [], skills: [], cliTools: [] },
            ),
            JSON.stringify(isPrimary ? staticFacts.dataProviders : []),
            JSON.stringify(isPrimary ? staticFacts.codeDomains : []),
            JSON.stringify(isPrimary ? extracted.quickStartHints : []),
            isPrimary ? pipelineMeta : "{}",
          );
        }

        delSrcs.run(obj.object_id);
        for (const s of dedupedSrcs) {
          insertSrc.run(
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

        delAliasesByObj.run(obj.object_id);
        for (const v of versions) {
          if (v.skill_id) insertAlias.run(v.skill_id, obj.object_id, v.version_id);
        }
        if (selLegacyAliases) {
          const aliasRows = selLegacyAliases.all(obj.object_id) as {
            skill_id: string;
            version_id: string | null;
          }[];
          for (const a of aliasRows) {
            if (a.skill_id) insertAlias.run(a.skill_id, obj.object_id, a.version_id);
          }
        }

        upsertV4FtsRow(dst, {
          objectId: obj.object_id,
          name: cleanName,
          summary: extracted.summary,
          capabilities: extracted.capabilities,
          expectedInput: extracted.expectedInput,
          envVars: envVarsForSearch,
          skillMd: primaryVer.skill_md,
        });
        dst.exec("COMMIT;");
      } catch (dbErr) {
        dst.exec("ROLLBACK;");
        throw dbErr;
      }

      okCount += 1;
      const doneTotal = okCount + excludedCount + errCount;
      if (doneTotal % 20 === 0 || doneTotal === queue.length) {
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(
          `[process-v4] Progress: ${doneTotal}/${queue.length} (ok=${okCount}, excluded=${excludedCount}, err=${errCount}, ${secs}s)`,
        );
      }
    } catch (err) {
      errCount += 1;
      console.error(
        `[process-v4] Failed ${obj.object_id} (${obj.name}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  });

  writeMeta.run("processed_at", new Date().toISOString());
  dst.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  dst.close();
  src.close();

  const totalSecs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `[process-v4] Done: ok=${okCount} excluded=${excludedCount} err=${errCount} elapsed=${totalSecs}s inTok=${totalInputTokens} outTok=${totalOutputTokens} embedCalls=${geminiClient.stats.embedCalls}`,
  );
  if (errCount > 0) {
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runProcessV4().catch((err: unknown) => {
    console.error("[process-v4] Fatal:", err);
    process.exit(1);
  });
}
