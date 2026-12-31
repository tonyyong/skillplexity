import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { Hono, type Context } from "hono";
import { except } from "hono/combine";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import {
  browseV3Objects,
  countVisibleV4Objects,
  getV3Facets,
  hydrateV3CardsByIds,
  loadV3SearchDocumentsChunked,
  openV3Db,
  resolveV3DbPath,
  searchV3FtsPage,
  type V3ObjectCard,
} from "../core/db.js";
import { formatEmbeddingQuery, GeminiV3Client } from "../core/gemini-client.js";
import { loadSearchWarmupSnapshot, preTouchObjectsFts, type PreTouchFtsResult } from "../core/search-warmup.js";
import { extractFrontmatterSignals } from "../core/version-resolver.js";
import {
  getLinkedInterfacesForVersion,
  inspectInterface,
  INTERFACE_ACCESS_TIERS,
  INTERFACE_AUTH_TYPES,
  INTERFACE_DATASET_TAGS,
  INTERFACE_KINDS,
  INTERFACE_VERIFICATION_STATUSES,
  searchInterfacesForMcpHybrid,
  searchInterfacesHybrid,
} from "../core/interface-catalog.js";
import {
  computeObjectStars,
  getV4TableColumns,
  hasTable,
  normalizeV4Markets,
  parseStringArray,
  parseV4Credentials,
  parseV4PackageDependencies,
  projectSkillCardFromV4,
  V4_MARKETS,
  type V4ObjectRow,
  type V4VersionRow,
} from "../core/schema-v4.js";
import {
  deriveInstallSummaryFromSources,
  filterUserFacingConfigEnvVars,
  normalizeDataProviders,
  normalizeLicense,
  resolveTrustedVersionPublishedAt,
} from "../core/skill-card.js";
import {
  buildFtsMatchExpression,
  HybridSearchEngine,
  type SearchFilters,
} from "../core/search-engine.js";
import {
  InstallResolver,
  isSupportedAgent,
  type InstallResolverOptions,
  type TargetAgent,
} from "./install.js";
import {
  createSkillplexityMcpHandler,
  isAllowedMcpOrigin,
  type SearchExecutionResult,
} from "./mcp.js";
import {
  extractClientKey,
  SlidingWindowRateLimiter,
  type RateLimitConfig,
} from "./rate-limit.js";
import {
  compactFilters,
  parseClientEventPayload,
  sanitizeLogString,
  TelemetryLogger,
  type TelemetryRecord,
} from "./telemetry.js";
import {
  extractFileFromZipBytes,
  getGcsBucketName,
  PackageStorageUpstreamError,
  readPackageZipBytes,
} from "./package-storage.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WEBAPP_DIR = path.resolve(MODULE_ROOT, "web");

const GATE_REJECTION_REASON_RE =
  /^(?:empty-or-tiny-skill-md$|non_markdown_source_code_file$|pure-mcp-server-wrapper$|gemini-prohibited-content$|non-investment(?:$|\s|\()|non-substantive(?:$|\s|\())/;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function asPlainObject(val: unknown): Record<string, unknown> {
  return isPlainObject(val) ? val : {};
}

function splitAddedCounts(raw: Record<string, unknown>): {
  addedCount: number | null;
  newCount: number | null;
  updatedCount: number;
} {
  const addedArr = Array.isArray(raw.added) ? (raw.added as unknown[]).filter(isPlainObject) : null;
  const rawAddedCount = typeof raw.addedCount === "number" ? raw.addedCount : null;
  const addedCount = addedArr && (rawAddedCount === null || addedArr.length === rawAddedCount)
    ? addedArr.length
    : (rawAddedCount ?? (addedArr ? addedArr.length : null));
  const canSplit = addedArr !== null && (rawAddedCount === null || addedArr.length === rawAddedCount);
  const newCount =
    typeof raw.newCount === "number"
      ? raw.newCount
      : canSplit
        ? addedArr.filter((x) => !Boolean(x.updated)).length
        : addedCount;
  const updatedCount =
    typeof raw.updatedCount === "number"
      ? raw.updatedCount
      : canSplit
        ? addedArr.filter((x) => Boolean(x.updated)).length
        : 0;
  return { addedCount, newCount, updatedCount };
}

function normalizeUpdateReport(input: unknown): Record<string, unknown> {
  const raw = asPlainObject(input);
  const { addedCount, newCount, updatedCount } = splitAddedCounts(raw);
  const isV3Incremental = raw.pipeline === "daily-refresh-v3" || raw.pipeline === "daily-refresh-v4";
  const rawDeleted = Array.isArray(raw.deleted) ? (raw.deleted as unknown[]).filter(isPlainObject) : null;
  const hasInvalidDeleted = Array.isArray(raw.deleted) && rawDeleted !== null && rawDeleted.length !== raw.deleted.length;
  if (!rawDeleted) {
    return {
      ...raw,
      ...(addedCount !== null ? { addedCount } : {}),
      ...(newCount !== null ? { newCount } : {}),
      updatedCount,
    };
  }
  if (!isV3Incremental) {
    return {
      ...raw,
      ...(addedCount !== null ? { addedCount } : {}),
      ...(newCount !== null ? { newCount } : {}),
      updatedCount,
      ...(hasInvalidDeleted ? { deleted: rawDeleted, deletedCount: rawDeleted.length } : {}),
    };
  }
  const realDeleted = rawDeleted.filter((entry) => {
    const reason = entry.reason;
    return typeof reason !== "string" || !GATE_REJECTION_REASON_RE.test(reason.trim());
  });
  if (realDeleted.length === rawDeleted.length && !hasInvalidDeleted) {
    return {
      ...raw,
      ...(addedCount !== null ? { addedCount } : {}),
      ...(newCount !== null ? { newCount } : {}),
      updatedCount,
    };
  }
  return {
    ...raw,
    ...(addedCount !== null ? { addedCount } : {}),
    ...(newCount !== null ? { newCount } : {}),
    updatedCount,
    deleted: realDeleted,
    deletedCount: realDeleted.length,
    removedRealCount: realDeleted.length,
    churnedCount: typeof raw.churnedCount === "number" ? raw.churnedCount : 0,
  };
}

function isPublicPackageDownloadEnabled(): boolean {
  return process.env.ENABLE_PACKAGE_DOWNLOAD?.trim().toLowerCase() === "true";
}

function isPublicFileInspectionEnabled(): boolean {
  return process.env.ENABLE_FILE_INSPECTION?.trim().toLowerCase() === "true";
}

function isValidDownloadBearer(authHeader: string | undefined): boolean {
  const token = process.env.PACKAGE_DOWNLOAD_TOKEN?.trim();
  if (!token || !authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const a = crypto.createHash("sha256").update(match[1]).digest();
  const b = crypto.createHash("sha256").update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

function isPackageDownloadAllowed(authHeader: string | undefined): boolean {
  return isPublicPackageDownloadEnabled() || isValidDownloadBearer(authHeader);
}

function isFileInspectionAllowed(authHeader: string | undefined): boolean {
  return isPublicFileInspectionEnabled() || isValidDownloadBearer(authHeader);
}

function normalizeEntryPath(entryPath: string | null | undefined): string {
  const cleaned = (entryPath ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  return cleaned || "SKILL.md";
}

function normalizeFilePath(filePath: string): string {
  return filePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

function hasTraversalSegment(filePath: string): boolean {
  return normalizeFilePath(filePath).split("/").some((seg) => seg === "..");
}

function resolvePrimaryEntryPath(
  version: Pick<VersionRow, "entry_path" | "skill_md_sha256" | "file_tree_json">,
  files?: PackageFileItem[],
): string {
  const rawEntry = normalizeEntryPath(version.entry_path);
  const rawLower = rawEntry.toLowerCase();
  const list = files ?? parseJsonSafe<PackageFileItem[]>(version.file_tree_json, []);
  if (list.length === 0) return rawEntry;

  const exact = list.find((f) => normalizeFilePath(f.path).toLowerCase() === rawLower);
  if (exact) return normalizeFilePath(exact.path);

  if (version.skill_md_sha256) {
    const shaMatches = list.filter((f) => f.sha256 && f.sha256 === version.skill_md_sha256);
    if (shaMatches.length === 1) return normalizeFilePath(shaMatches[0].path);
    const shaByName = shaMatches.find((f) => {
      const n = normalizeFilePath(f.path).toLowerCase();
      return n === rawLower || n.endsWith(`/${rawLower}`);
    });
    if (shaByName) return normalizeFilePath(shaByName.path);
  }

  const suffixMatches = list.filter((f) => normalizeFilePath(f.path).toLowerCase().endsWith(`/${rawLower}`));
  if (suffixMatches.length === 1) return normalizeFilePath(suffixMatches[0].path);

  return rawEntry;
}

function isPrimaryEntryRequest(
  reqPath: string,
  version: Pick<VersionRow, "entry_path" | "skill_md_sha256" | "file_tree_json">,
  files?: PackageFileItem[],
): boolean {
  const reqLower = normalizeFilePath(reqPath).toLowerCase();
  const rawLower = normalizeEntryPath(version.entry_path).toLowerCase();
  const resolvedLower = resolvePrimaryEntryPath(version, files).toLowerCase();
  return reqLower === resolvedLower || reqLower === rawLower || reqLower === "skill.md";
}

function fileInspectionHeaders(): Record<string, string> {
  const isPublic = isPublicFileInspectionEnabled();
  return {
    "Content-Type": "text/plain; charset=utf-8",
    ...(isPublic ? {} : { "Cache-Control": "private, no-store", Vary: "Authorization" }),
  };
}

function safeDownloadFilename(zipKey: string): string {
  return path.basename(zipKey).replace(/["\\\r\n]/g, "_");
}

function packageZipHeaders(zipKey: string): Record<string, string> {
  const isPublic = isPublicPackageDownloadEnabled();
  return {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${safeDownloadFilename(zipKey)}"`,
    "Cache-Control": isPublic ? "public, max-age=3600" : "private, no-store",
    ...(isPublic ? {} : { Vary: "Authorization" }),
  };
}

interface VersionRow {
  version_id: string;
  object_id: string;
  skill_id: string;
  version_label: string;
  label_source: string;
  published_at: string;
  selection_reason: string;
  is_primary: number;
  downloads: number;
  skill_md: string;
  entry_path: string | null;
  root_dir: string;
  frontmatter_name?: string | null;
  file_tree_json: string;
  fingerprint_json: string;
  zip_key: string | null;
  package_sha256: string | null;
  skill_md_sha256: string | null;
  access_profile: string | null;
}

interface ObjectRow {
  object_id: string;
  name: string;
  author: string;
  summary: string;
  primary_version_id: string;
  group_kind: string;
  execution_mode: string;
  access_tier: string;
  external_api_required: boolean;
  language: string;
  downloads: number;
  installs: number;
  source_count: number;
  version_count: number;
  first_seen: string;
  last_updated: string;
  links_json: string;
  decision_meta_json: string;
}

interface SourceRow {
  object_id: string;
  version_id: string | null;
  platform: string;
  url: string;
  raw_id: string;
  author: string;
  downloads: number;
  stars: number | null;
  forks: number | null;
  license: string | null;
  safety_json: string | null;
  ai_eval_json: string | null;
  fetched_at: string;
}

interface PackageFileItem {
  path: string;
  size: number;
  sha256?: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function cardToSearchResult(
  card: V3ObjectCard,
  likelihood?: number,
  rankScore?: number,
  demotedReason?: string[],
): Record<string, unknown> {
  return {
    objectId: card.objectId,
    primarySkillId: card.primarySkillId,
    name: card.name,
    author: card.author || null,
    versionLabel: card.primaryVersionLabel || null,
    lastUpdated: card.lastUpdated || null,
    summary: card.summary,
    downloads: card.downloads,
    installs: card.installs,
    stars: card.stars,
    language: card.language,
    ...(likelihood !== undefined ? { likelihood: Number(likelihood.toFixed(3)) } : {}),
    ...(rankScore !== undefined ? { rankScore: Number(rankScore.toFixed(3)) } : {}),
    ...(demotedReason && demotedReason.length > 0 ? { demotedReason } : {}),
    executionMode: card.executionMode,
    dataInput: card.dataInput,
    ...(card.investmentPhilosophy.length > 0 ? { investmentPhilosophy: card.investmentPhilosophy } : {}),
    implementationQuality: card.implementationQuality,
    ...(card.liveTrading === "live_broker_order" || card.liveTrading === "paper_or_backtest"
      ? { liveTrading: card.liveTrading }
      : {}),
    versions: Array.from({ length: card.versionCount }, (_, i) => ({
      versionId: i === 0 ? card.primaryVersionId : `v${i + 1}`,
    })),
    taxonomy: {
      executionMode: card.executionMode,
      accessTier: card.accessTier,
      toolCoverageMarkets: card.markets,
      methodMarkets: card.markets,
      assetClasses: card.assetClasses,
      investmentPhilosophy: card.investmentPhilosophy,
      envVars: card.envVars,
    },
  };
}

function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
  };
  return map[ext] ?? "application/octet-stream";
}

function mapV4VersionToLegacyRow(v: V4VersionRow): VersionRow {
  const pkgs = parseV4PackageDependencies(v.package_dependencies);
  const outboundHosts = parseStringArray(v.outbound_hosts);
  const providers = normalizeDataProviders(parseStringArray(v.data_providers));
  const creds = parseV4Credentials(v.credentials);
  const accessProfile = JSON.stringify({
    schema_version: "skill-access@1",
    external_api: {
      required:
        creds.some((c) => c.required) ||
        v.access_tier === "free_with_key" ||
        v.access_tier === "paid",
      evidence: [],
    },
    domains: outboundHosts,
    data_sources: providers,
    pip: pkgs.pip,
    npm: pkgs.npm,
  });
  return {
    version_id: v.version_id,
    object_id: v.object_id,
    skill_id: v.skill_id,
    version_label: v.version_label,
    label_source: "",
    published_at: v.published_at,
    selection_reason: "",
    is_primary: v.is_primary,
    downloads: v.downloads,
    skill_md: v.skill_md,
    entry_path: v.entry_path,
    root_dir: v.root_dir,
    file_tree_json: v.file_tree,
    fingerprint_json: "{}",
    zip_key: v.zip_key,
    package_sha256: v.package_sha256,
    skill_md_sha256: null,
    frontmatter_name: extractFrontmatterSignals(v.skill_md || "").name,
    access_profile: accessProfile,
  };
}

function resolveObjectAndVersion(
  db: DatabaseSync,
  idOrObjectId: string,
  requestedVersionId?: string,
): { obj: ObjectRow; version: VersionRow; allVersions: VersionRow[] } | null {
  let objectId = idOrObjectId;
  let mappedVersionId = requestedVersionId;

  let rawObj = db
    .prepare("SELECT * FROM objects WHERE object_id = ?")
    .get(idOrObjectId) as V4ObjectRow | undefined;
  if (!rawObj) {
    let verDirect = db
      .prepare("SELECT object_id, version_id FROM object_versions WHERE skill_id = ? LIMIT 1")
      .get(idOrObjectId) as { object_id: string; version_id: string | null } | undefined;
    if (!verDirect && hasTable(db, "skill_aliases")) {
      verDirect = db
        .prepare("SELECT object_id, version_id FROM skill_aliases WHERE skill_id = ? LIMIT 1")
        .get(idOrObjectId) as { object_id: string; version_id: string | null } | undefined;
    }
    if (!verDirect) return null;
    objectId = verDirect.object_id;
    if (!mappedVersionId && verDirect.version_id) mappedVersionId = verDirect.version_id;
    rawObj = db
      .prepare("SELECT * FROM objects WHERE object_id = ?")
      .get(objectId) as V4ObjectRow | undefined;
    if (!rawObj) return null;
  }

  const v4Versions = db
    .prepare("SELECT * FROM object_versions WHERE object_id = ? ORDER BY is_primary DESC, downloads DESC")
    .all(objectId) as unknown as V4VersionRow[];
  if (v4Versions.length === 0) return null;

  const explicitVersion = Boolean(requestedVersionId);
  let chosenV4: V4VersionRow | undefined;
  if (mappedVersionId) {
    chosenV4 = v4Versions.find((v) => v.version_id === mappedVersionId);
    if (!chosenV4 && explicitVersion) return null;
  }
  if (!chosenV4) {
    chosenV4 = v4Versions.find((v) => v.version_id === rawObj.primary_version_id) ?? v4Versions[0];
  }

  const chosenCreds = parseV4Credentials(chosenV4.credentials);
  const externalApiRequired =
    chosenCreds.some((c) => c.required) ||
    chosenV4.access_tier === "free_with_key" ||
    chosenV4.access_tier === "paid";
  const obj: ObjectRow = {
    object_id: rawObj.object_id,
    name: rawObj.name,
    author: rawObj.author,
    summary: rawObj.summary,
    primary_version_id: rawObj.primary_version_id,
    group_kind: rawObj.source_count > 1 ? "multi_source" : "single",
    execution_mode: chosenV4.execution_mode,
    access_tier: chosenV4.access_tier || "free",
    external_api_required: externalApiRequired,
    language: rawObj.language || "en",
    downloads: rawObj.downloads,
    installs: rawObj.installs,
    source_count: rawObj.source_count,
    version_count: rawObj.version_count,
    first_seen: rawObj.first_seen,
    last_updated: rawObj.last_updated,
    links_json: "[]",
    decision_meta_json: "{}",
  };

  return {
    obj,
    version: mapV4VersionToLegacyRow(chosenV4),
    allVersions: v4Versions.map(mapV4VersionToLegacyRow),
  };
}

function getFacetsForObject(db: DatabaseSync, objectId: string, versionId?: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const verCols = getV4TableColumns(db, "object_versions");
  const philExpr = verCols.has("investment_philosophy") ? "v.investment_philosophy" : `'["Neutral"]'`;
  const row = (
    versionId
      ? db
          .prepare(
            `SELECT v.markets, v.asset_classes, ${philExpr} AS investment_philosophy, v.credentials, v.config_env_vars
             FROM object_versions v
             WHERE v.object_id = ? AND v.version_id = ?`,
          )
          .get(objectId, versionId)
      : db
          .prepare(
            `SELECT v.markets, v.asset_classes, ${philExpr} AS investment_philosophy, v.credentials, v.config_env_vars
             FROM objects o
             JOIN object_versions v ON v.version_id = o.primary_version_id
             WHERE o.object_id = ?`,
          )
          .get(objectId)
  ) as
    | {
        markets: string;
        asset_classes: string;
        investment_philosophy: string;
        credentials: string;
        config_env_vars: string;
      }
    | undefined;
  if (!row) return map;
  map.set("market", normalizeV4Markets(parseStringArray(row.markets)));
  map.set("asset_class", parseStringArray(row.asset_classes));
  map.set("investmentPhilosophy", parseStringArray(row.investment_philosophy));
  const creds = parseV4Credentials(row.credentials);
  const envVars = [
    ...new Set([
      ...creds.map((c) => c.envVar).filter((x): x is string => typeof x === "string" && x.length > 0),
      ...filterUserFacingConfigEnvVars(parseStringArray(row.config_env_vars)),
    ]),
  ].sort();
  map.set("env_var", envVars);
  return map;
}

export interface V3AppOptions {
  dbPath?: string;
  geminiClient?: GeminiV3Client | null;
  enableLogger?: boolean;
  enableTelemetry?: boolean;
  telemetryLogPath?: string;
  telemetrySink?: (record: TelemetryRecord) => void;
  installResolver?: InstallResolver;
  installResolverOptions?: InstallResolverOptions;
  ingressRateLimit?: RateLimitConfig;
  probeRateLimit?: RateLimitConfig;
  catalogReadRateLimit?: RateLimitConfig;
  geminiSearchBudgetLimit?: RateLimitConfig;
  telemetryRateLimit?: RateLimitConfig;
  globalTelemetryRateLimit?: RateLimitConfig;
  extraAllowedMcpOrigins?: readonly string[];
}

const MAX_SEARCH_QUERY_CHARS = 300;
const MAX_SEARCH_PAGE = 10;
const MAX_BROWSE_PAGE = 500;
const MAX_EVENT_BODY_BYTES = 4096;
const FACETS_CACHE_TTL_MS = 60_000;
const SPA_CSP =
  "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

interface QuerySearchExecution {
  cards: V3ObjectCard[];
  likelihoodById: Map<string, number>;
  rankScoreById?: Map<string, number>;
  demotedReasonById?: Map<string, string[]>;
  nearMatchCards?: V3ObjectCard[];
  nearMatchLikelihoodById?: Map<string, number>;
  nearMatchRankScoreById?: Map<string, number>;
  nearMatchDemotedReasonById?: Map<string, string[]>;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
  abstained: boolean;
  searchEngine: "hybrid" | "fts5";
  cacheHit?: boolean;
  queryLang?: string | null;
  fallbackReason?: string;
  ftsEmptyTokens?: boolean;
  reason?: string;
  poolSize?: number;
  stage1Ms?: number;
  stage1EmbedMs?: number;
  stage1FtsMs?: number;
  stage2Ms?: number;
  decisionCalls?: number;
  decisionInputTokens?: number;
  warmupMs?: number;
  warmupDbMs?: number;
  warmupMapMs?: number;
  warmupEngineMs?: number;
  warmupSource?: "snapshot" | "sqlite";
}

const ALLOWED_INSTALL_QUERY_KEYS = new Set(["versionId", "agent"]);

function parseInstallQuery(
  rawUrl: string,
): { ok: true; versionId?: string; agent: TargetAgent | null } | { ok: false; message: string } {
  const url = new URL(rawUrl);
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (!ALLOWED_INSTALL_QUERY_KEYS.has(key)) {
      return { ok: false, message: `Unknown query parameter "${key}".` };
    }
    if (seen.has(key)) {
      return { ok: false, message: `Repeated query parameter "${key}".` };
    }
    seen.add(key);
    if (!value.trim()) {
      return { ok: false, message: `Query parameter "${key}" must not be empty.` };
    }
  }
  const versionId = url.searchParams.get("versionId")?.trim() || undefined;
  const rawAgent = url.searchParams.get("agent")?.trim();
  if (rawAgent !== undefined) {
    if (!isSupportedAgent(rawAgent)) {
      return { ok: false, message: `Unsupported agent "${rawAgent}".` };
    }
    return { ok: true, versionId, agent: rawAgent };
  }
  return { ok: true, versionId, agent: null };
}

async function readBoundedTextBody(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 400 | 413 }> {
  if (!req.body) {
    try {
      const text = await req.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        return { ok: false, status: 413 };
      }
      return { ok: true, text };
    } catch {
      return { ok: false, status: 400 };
    }
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

export function createV3App(opts: V3AppOptions = {}): {
  app: Hono;
  db: DatabaseSync;
  startupMs: number;
  installResolver: InstallResolver;
  preWarmSearch: () => Promise<PreTouchFtsResult>;
} {
  const tBoot = Date.now();
  const dbPath = opts.dbPath ?? resolveV3DbPath();
  const db = openV3Db(dbPath, true);

  const client: GeminiV3Client | null =
    opts.geminiClient !== undefined
      ? opts.geminiClient
      : process.env.GEMINI_API_KEY
        ? new GeminiV3Client()
        : null;
  type SearchWarmupStats = {
    warmupMs: number;
    warmupDbMs: number;
    warmupMapMs: number;
    warmupEngineMs: number;
    warmupSource: "snapshot" | "sqlite";
  };
  let engineState: { dataVersion: number; engine: HybridSearchEngine } | null = null;
  let engineBuildPromise: Promise<{ dataVersion: number; engine: HybridSearchEngine; warmupStats: SearchWarmupStats } | null> | null = null;
  let engineBuildDataVersion: number | null = null;
  const inFlightPreEmbeds = new Map<string, Promise<Float32Array>>();
  const getDbDataVersion = (): number =>
    (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  const getExistingEngineForCurrentVersion = (): HybridSearchEngine | null => {
    if (!engineState) return null;
    const dataVersion = getDbDataVersion();
    return engineState.dataVersion === dataVersion ? engineState.engine : null;
  };
  const awaitWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  };
  const getOrBuildSearchEngine = async (
    signal?: AbortSignal,
  ): Promise<{ engine: HybridSearchEngine; warmupStats?: SearchWarmupStats } | null> => {
    if (!client) return null;
    const MAX_BUILD_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_BUILD_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
      }
      const currentVersion = getDbDataVersion();
      if (engineState && engineState.dataVersion === currentVersion) {
        return { engine: engineState.engine };
      }
      let initiatedBuild = false;
      if (!engineBuildPromise || engineBuildDataVersion !== currentVersion) {
        initiatedBuild = true;
        const targetVersion = currentVersion;
        engineBuildDataVersion = targetVersion;
        const build = (async (): Promise<{
          dataVersion: number;
          engine: HybridSearchEngine;
          warmupStats: SearchWarmupStats;
        } | null> => {
          const tWarmStart = Date.now();
          let warmupDbMs = 0;
          let warmupMapMs = 0;
          let warmupSource: "snapshot" | "sqlite" = "sqlite";
          const snap = loadSearchWarmupSnapshot(db, dbPath);
          const docs = snap
            ? (() => {
                warmupSource = "snapshot";
                warmupDbMs = snap.readMs;
                warmupMapMs = snap.parseMs;
                return snap.docs;
              })()
            : await loadV3SearchDocumentsChunked(db, {
                lean: true,
                chunkSize: 500,
                onStats: (st) => {
                  warmupDbMs = st.dbReadMs;
                  warmupMapMs = st.mapMs;
                },
              });
          const tEngStart = Date.now();
          const built = await HybridSearchEngine.createAsync(db, client, docs, {}, 500);
          const warmupEngineMs = Date.now() - tEngStart;
          const warmupMs = Date.now() - tWarmStart;
          const versionAfter = getDbDataVersion();
          if (versionAfter !== targetVersion) {
            return null;
          }
          const warmupStats: SearchWarmupStats = {
            warmupMs,
            warmupDbMs,
            warmupMapMs,
            warmupEngineMs,
            warmupSource,
          };
          const published = { dataVersion: targetVersion, engine: built, warmupStats };
          engineState = { dataVersion: targetVersion, engine: built };
          return published;
        })().finally(() => {
          if (engineBuildPromise === build) {
            engineBuildPromise = null;
            engineBuildDataVersion = null;
          }
        });
        engineBuildPromise = build;
      }
      const result = await awaitWithAbort(engineBuildPromise, signal);
      if (result && getDbDataVersion() === result.dataVersion) {
        return initiatedBuild
          ? { engine: result.engine, warmupStats: result.warmupStats }
          : { engine: result.engine };
      }
    }
    throw new Error("search_index_superseded");
  };
  const ingressLimiter = new SlidingWindowRateLimiter(
    opts.ingressRateLimit ?? { maxRequests: 120, windowMs: 60_000 },
  );
  const probeLimiter = new SlidingWindowRateLimiter(
    opts.probeRateLimit ?? { maxRequests: 30, windowMs: 60_000 },
  );
  const catalogReadLimiter = new SlidingWindowRateLimiter(
    opts.catalogReadRateLimit ?? { maxRequests: 240, windowMs: 60_000 },
  );
  const geminiBudgetLimiter = new SlidingWindowRateLimiter(
    opts.geminiSearchBudgetLimit ?? { maxRequests: 60, windowMs: 60_000 },
  );
  const telemetryLimiter = new SlidingWindowRateLimiter(
    opts.telemetryRateLimit ?? { maxRequests: 120, windowMs: 60_000 },
  );
  const globalTelemetryLimiter = new SlidingWindowRateLimiter(
    opts.globalTelemetryRateLimit ?? { maxRequests: 600, windowMs: 60_000 },
  );
  const telemetryEnabled =
    opts.telemetrySink !== undefined
      ? true
      : opts.enableTelemetry !== undefined
        ? opts.enableTelemetry
        : opts.enableLogger === false
          ? false
          : undefined;
  const telemetry = new TelemetryLogger({
    enabled: telemetryEnabled,
    logPath: opts.telemetryLogPath,
    sink: opts.telemetrySink,
  });
  const installResolver =
    opts.installResolver ??
    new InstallResolver({
      probeLimiter,
      ...(opts.installResolverOptions ?? {}),
    });
  let cachedFacets: { total: number; dataVersion: number; at: number; value: ReturnType<typeof getV3Facets> } | null = null;
  let cachedVisibleCount: { total: number; dataVersion: number; count: number } | null = null;
  const getCachedVisibleCount = (): number => {
    const total = (db.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
    const dataVersion = getDbDataVersion();
    if (
      cachedVisibleCount &&
      cachedVisibleCount.total === total &&
      cachedVisibleCount.dataVersion === dataVersion
    ) {
      return cachedVisibleCount.count;
    }
    const count = countVisibleV4Objects(db);
    cachedVisibleCount = { total, dataVersion, count };
    return count;
  };
  const getCachedFacets = (): ReturnType<typeof getV3Facets> => {
    const count = (db.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
    const dataVersion = getDbDataVersion();
    const now = Date.now();
    if (
      cachedFacets &&
      cachedFacets.total === count &&
      cachedFacets.dataVersion === dataVersion &&
      now - cachedFacets.at < FACETS_CACHE_TTL_MS
    ) {
      return cachedFacets.value;
    }
    const fresh = getV3Facets(db);
    cachedFacets = { total: count, dataVersion, at: now, value: fresh };
    return fresh;
  };
  const checkCatalogReadLimit = (c: Context): Response | null => {
    const quota = catalogReadLimiter.check(extractClientKey(c.req.raw.headers));
    if (quota.allowed) return null;
    c.header("Retry-After", String(quota.retryAfterSeconds));
    return c.json({ error: { code: "rate_limited", message: "Catalog read quota exceeded." } }, 429);
  };
  const startupMs = Date.now() - tBoot;

  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    const ct = c.res.headers.get("content-type") ?? "";
    if (ct.includes("text/html")) {
      c.header("Content-Security-Policy", SPA_CSP);
    }
  });
  app.use("*", except(["/mcp", "/api/events"], cors()));
  if (opts.enableLogger !== false) {
    app.use(
      "*",
      logger((str, ...rest) => {
        const sanitized = str.replace(/(\s\/[^\s?]*)\?[^\s]*/g, "$1");
        console.log(sanitized, ...rest);
      }),
    );
  }
  app.onError((err, c) => {
    if (c.req.raw.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const reqPath = new URL(c.req.url).pathname;
    telemetry.emitFromHeaders(
      "catalog_meta",
      c.req.raw.headers,
      { route: reqPath, errorCode: "internal_error" },
      { status: 500 },
    );
    console.error("[api] unhandled error:", sanitizeLogString(err instanceof Error ? err.message : String(err), 300));
    return c.json({ error: { code: "internal_error", message: "Internal server error" } }, 500);
  });

  app.get("/health", (c) => {
    const count = getCachedVisibleCount();
    return c.json({
      ok: true,
      engine: "skill-library-v4",
      objects: count,
      hybridSearchReady: client !== null,
      hybridSearchWarmed: getExistingEngineForCurrentVersion() !== null,
      fileInspectionEnabled: isPublicFileInspectionEnabled(),
      packageStorageConfigured: Boolean(getGcsBucketName()),
      startupMs,
    });
  });

  app.get("/stats", (c) => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "stats", errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const facets = getCachedFacets();
    const metaRows = db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[];
    const privateMetaKeyRe = /bucket|token|secret|credential|private|internal/i;
    const meta = Object.fromEntries(
      metaRows.filter((r) => !privateMetaKeyRe.test(r.key)).map((r) => [r.key, r.value]),
    );
    const totalInterfaces = hasTable(db, "interfaces")
      ? (db.prepare("SELECT count(*) AS c FROM interfaces").get() as { c: number }).c
      : 0;
    telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "stats" }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json({
      engine: "skill-library-v4",
      totalSkills: facets.total,
      totalObjects: facets.total,
      totalInterfaces,
      facets,
      meta,
    });
  });

  app.post("/api/events", async (c) => {
    c.header("Cache-Control", "no-store");
    const rawOrigin = c.req.header("origin");
    if (rawOrigin) {
      const reqOrigin = new URL(c.req.url).origin;
      const allowed = rawOrigin === reqOrigin || isAllowedMcpOrigin(rawOrigin, opts.extraAllowedMcpOrigins);
      if (!allowed) {
        return c.json({ error: { code: "forbidden_origin", message: "Origin is not allowed." } }, 403);
      }
    }
    const quota = telemetryLimiter.check(extractClientKey(c.req.raw.headers));
    if (!quota.allowed) {
      c.header("Retry-After", String(quota.retryAfterSeconds));
      return c.json({ error: { code: "rate_limited", message: "Telemetry quota exceeded." } }, 429);
    }
    const globalQuota = globalTelemetryLimiter.check("global");
    if (!globalQuota.allowed) {
      c.header("Retry-After", String(globalQuota.retryAfterSeconds));
      return c.json({ error: { code: "rate_limited", message: "Telemetry quota exceeded." } }, 429);
    }
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    if (contentType && !contentType.includes("application/json") && !contentType.includes("text/plain")) {
      return c.json({ error: { code: "unsupported_media_type", message: "Expected JSON payload." } }, 415);
    }
    const declaredLen = Number.parseInt(c.req.header("content-length") ?? "", 10);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_EVENT_BODY_BYTES) {
      return c.json({ error: { code: "payload_too_large", message: "Event payload too large." } }, 413);
    }
    const rawBody = await readBoundedTextBody(c.req.raw, MAX_EVENT_BODY_BYTES);
    if (!rawBody.ok) {
      if (rawBody.status === 413) {
        return c.json({ error: { code: "payload_too_large", message: "Event payload too large." } }, 413);
      }
      return c.json({ error: { code: "invalid_json", message: "Invalid event body." } }, 400);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.text) as unknown;
    } catch {
      return c.json({ error: { code: "invalid_json", message: "Invalid JSON payload." } }, 400);
    }
    const parsed = parseClientEventPayload(parsedJson);
    if (!parsed.ok) {
      return c.json({ error: { code: "invalid_event", message: parsed.message } }, 400);
    }
    telemetry.emitFromHeaders(parsed.value.event, c.req.raw.headers, parsed.value.fields, {
      channel: "web",
      status: 204,
    });
    return c.body(null, 204);
  });

  const executeQuerySearch = async (
    rawQuery: string,
    filters: SearchFilters,
    rawPage: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<QuerySearchExecution> => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    }
    const q = rawQuery.trim().slice(0, MAX_SEARCH_QUERY_CHARS);
    const page = Math.max(1, Math.min(MAX_SEARCH_PAGE, rawPage));
    let fallbackReason: string | undefined;
    if (!client) {
      fallbackReason = "no_search_engine";
    } else {
      const existingEngine = getExistingEngineForCurrentVersion();
      const hasCached = existingEngine?.hasCachedPage(q, filters, { page, pageSize: limit }) ?? false;
      const budgetAllowed = hasCached || geminiBudgetLimiter.check("global").allowed;
      if (!budgetAllowed) {
        fallbackReason = "budget_limited";
      } else {
        try {
          let precomputedQueryVec: Float32Array | undefined;
          let builtOrExisting: { engine: HybridSearchEngine; warmupStats?: SearchWarmupStats } | null;
          if (existingEngine) {
            builtOrExisting = { engine: existingEngine };
          } else {
            const embedKey = q.toLowerCase();
            let preEmbedPromise = inFlightPreEmbeds.get(embedKey);
            if (!preEmbedPromise) {
              const started = client.embedText(formatEmbeddingQuery(q), 768);
              started.catch(() => undefined);
              const tracked = started.finally(() => {
                if (inFlightPreEmbeds.get(embedKey) === tracked) {
                  inFlightPreEmbeds.delete(embedKey);
                }
              });
              inFlightPreEmbeds.set(embedKey, tracked);
              preEmbedPromise = tracked;
            }
            builtOrExisting = await getOrBuildSearchEngine(signal);
            if (builtOrExisting?.engine) {
              precomputedQueryVec = await awaitWithAbort(preEmbedPromise, signal);
            }
          }
          const activeEngine = builtOrExisting?.engine ?? null;
          const warmupStats = builtOrExisting?.warmupStats;
          if (activeEngine) {
            const sr = await activeEngine.search(q, filters, {
              page,
              pageSize: limit,
              ...(precomputedQueryVec ? { precomputedQueryVec } : {}),
            });
            const cards = hydrateV3CardsByIds(
              db,
              sr.items.map((h) => h.objectId),
            );
            const likelihoodById = new Map(sr.items.map((h) => [h.objectId, h.likelihood]));
            const rankScoreById = new Map<string, number>();
            const demotedReasonById = new Map<string, string[]>();
            for (const h of sr.items) {
              if (h.rankScore !== undefined) rankScoreById.set(h.objectId, h.rankScore);
              if (h.demotedReason && h.demotedReason.length > 0) demotedReasonById.set(h.objectId, h.demotedReason);
            }
            const nearMatchCards =
              sr.abstained && sr.nearMatches && sr.nearMatches.length > 0
                ? hydrateV3CardsByIds(
                    db,
                    sr.nearMatches.map((h) => h.objectId),
                  )
                : undefined;
            const nearMatchLikelihoodById =
              sr.abstained && sr.nearMatches && sr.nearMatches.length > 0
                ? new Map(sr.nearMatches.map((h) => [h.objectId, h.likelihood]))
                : undefined;
            const nearMatchRankScoreById =
              sr.abstained && sr.nearMatches && sr.nearMatches.length > 0
                ? new Map(
                    sr.nearMatches
                      .filter((h): h is typeof h & { rankScore: number } => h.rankScore !== undefined)
                      .map((h) => [h.objectId, h.rankScore]),
                  )
                : undefined;
            const nearMatchDemotedReasonById =
              sr.abstained && sr.nearMatches && sr.nearMatches.length > 0
                ? new Map(
                    sr.nearMatches
                      .filter((h): h is typeof h & { demotedReason: string[] } => Boolean(h.demotedReason?.length))
                      .map((h) => [h.objectId, h.demotedReason]),
                  )
                : undefined;
            return {
              cards,
              likelihoodById,
              rankScoreById,
              demotedReasonById,
              ...(nearMatchCards && nearMatchCards.length > 0
                ? { nearMatchCards, nearMatchLikelihoodById, nearMatchRankScoreById, nearMatchDemotedReasonById }
                : {}),
              page: sr.page,
              limit: sr.pageSize,
              total: sr.verifiedSoFar,
              totalPages: sr.hasMore ? sr.page + 1 : sr.page,
              hasMore: sr.hasMore,
              abstained: sr.abstained,
              searchEngine: "hybrid",
              cacheHit: sr.cacheHit,
              queryLang: sr.queryLang,
              reason: sr.abstained ? `No highly relevant investment skills found for “${q}”.` : undefined,
              poolSize: sr.poolSize,
              stage1Ms: sr.stage1Ms,
              ...(sr.stage1EmbedMs !== undefined ? { stage1EmbedMs: sr.stage1EmbedMs } : {}),
              ...(sr.stage1FtsMs !== undefined ? { stage1FtsMs: sr.stage1FtsMs } : {}),
              stage2Ms: sr.stage2Ms,
              decisionCalls: sr.decisionCalls,
              decisionInputTokens: sr.decisionInputTokens,
              ...(warmupStats ?? {}),
            };
          }
        } catch (err) {
          if (signal?.aborted) {
            throw err;
          }
          fallbackReason = "hybrid_error";
          console.error(
            "[v3/search] Gemini hybrid search fallback to FTS5:",
            sanitizeLogString(err instanceof Error ? err.message : String(err), 300),
          );
        }
      }
    }

    const expr = buildFtsMatchExpression(q);
    if (!expr) {
      return {
        cards: [],
        likelihoodById: new Map(),
        page,
        limit,
        total: 0,
        totalPages: 1,
        hasMore: false,
        abstained: true,
        searchEngine: "fts5",
        ...(fallbackReason ? { fallbackReason } : {}),
        ftsEmptyTokens: true,
      };
    }
    const ftsPage = searchV3FtsPage(db, expr, filters, page, limit);
    const offset = (page - 1) * limit;
    const cards = ftsPage.items;
    const totalPages = Math.min(MAX_SEARCH_PAGE, Math.max(1, Math.ceil(ftsPage.total / limit)));
    return {
      cards,
      likelihoodById: new Map(),
      page,
      limit,
      total: ftsPage.total,
      totalPages,
      hasMore: offset + cards.length < ftsPage.total && page < MAX_SEARCH_PAGE,
      abstained: cards.length === 0 && ftsPage.total === 0,
      searchEngine: "fts5",
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  };

  const handleObjectsSearch = async (c: Context): Promise<Response> => {
    const t0 = Date.now();
    const q = (c.req.query("q") ?? "").trim().slice(0, MAX_SEARCH_QUERY_CHARS);
    const rawPage = Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);
    const page = q ? Math.min(MAX_SEARCH_PAGE, rawPage) : Math.min(MAX_BROWSE_PAGE, rawPage);
    const limit = Math.max(1, Math.min(50, Number.parseInt(c.req.query("limit") ?? "24", 10) || 24));
    const sortParam = c.req.query("sort");
    const sort: "downloads" | "recent" = sortParam === "recent" ? "recent" : "downloads";

    const filters: SearchFilters = {
      market: c.req.query("market") || undefined,
      executionMode: c.req.query("executionMode") || undefined,
      investmentPhilosophy: c.req.query("investmentPhilosophy") || undefined,
      accessTier: c.req.query("accessTier") || undefined,
      assetClass: c.req.query("assetClass") || undefined,
      language: c.req.query("language") || undefined,
      updatedWithin: c.req.query("updatedWithin") || undefined,
    };
    const activeFilters = compactFilters({
      market: filters.market,
      executionMode: filters.executionMode,
      investmentPhilosophy: filters.investmentPhilosophy,
      accessTier: filters.accessTier,
      assetClass: filters.assetClass,
      language: filters.language,
      updatedWithin: filters.updatedWithin,
    });

    if (!q) {
      const limited = checkCatalogReadLimit(c);
      if (limited) {
        telemetry.emitFromHeaders(
          "api_browse",
          c.req.raw.headers,
          { route: "objects_search", filters: activeFilters, sort, page, limit, errorCode: "rate_limited" },
          { status: 429, latencyMs: Date.now() - t0 },
        );
        return limited;
      }
      const res = browseV3Objects(db, { ...filters, sort }, page, limit);
      const cappedTotalPages = Math.min(MAX_BROWSE_PAGE, res.totalPages);
      telemetry.emitFromHeaders(
        "api_browse",
        c.req.raw.headers,
        {
          route: "objects_search",
          filters: activeFilters,
          sort,
          page: res.page,
          limit: res.pageSize,
          resultCount: res.items.length,
          total: res.total,
          zeroResults: res.total === 0,
          results: res.items.map((card, idx) => ({
            rank: idx + 1,
            objectId: card.objectId,
            name: card.name,
            executionMode: card.executionMode,
            accessTier: card.accessTier,
            language: card.language,
            downloads: card.downloads,
            stars: card.stars,
          })),
        },
        { status: 200, latencyMs: Date.now() - t0 },
      );
      return c.json({
        mode: "browse",
        total: res.total,
        page: res.page,
        limit: res.pageSize,
        totalPages: cappedTotalPages,
        hasMore: res.page < cappedTotalPages,
        abstained: false,
        data: res.items.map((card) => cardToSearchResult(card)),
      });
    }

    const quota = ingressLimiter.check(extractClientKey(c.req.raw.headers));
    if (!quota.allowed) {
      c.header("Retry-After", String(quota.retryAfterSeconds));
      telemetry.emitFromHeaders(
        "api_search",
        c.req.raw.headers,
        { query: q, filters: activeFilters, page, limit, errorCode: "rate_limited" },
        { status: 429, latencyMs: Date.now() - t0 },
      );
      return c.json(
        { error: { code: "rate_limited", message: "Ingress quota exceeded." } },
        429,
      );
    }

    const out = await executeQuerySearch(q, filters, page, limit, c.req.raw.signal);
    const responseData = out.cards.map((card) =>
      cardToSearchResult(
        card,
        out.likelihoodById.get(card.objectId),
        out.rankScoreById?.get(card.objectId),
        out.demotedReasonById?.get(card.objectId),
      ),
    );
    const responseNearMatches =
      out.nearMatchCards && out.nearMatchCards.length > 0
        ? out.nearMatchCards.map((card) =>
            cardToSearchResult(
              card,
              out.nearMatchLikelihoodById?.get(card.objectId),
              out.nearMatchRankScoreById?.get(card.objectId),
              out.nearMatchDemotedReasonById?.get(card.objectId),
            ),
          )
        : undefined;
    telemetry.emitFromHeaders(
      "api_search",
      c.req.raw.headers,
      {
        query: q,
        filters: activeFilters,
        page: out.page,
        limit: out.limit,
        resultCount: out.cards.length,
        total: out.total,
        hasMore: out.hasMore,
        abstained: out.abstained,
        zeroResults: out.cards.length === 0,
        searchEngine: out.searchEngine,
        ...(out.cacheHit !== undefined ? { cacheHit: out.cacheHit } : {}),
        ...(out.queryLang !== undefined && out.queryLang !== null ? { queryLang: out.queryLang } : {}),
        ...(out.poolSize !== undefined ? { poolSize: out.poolSize } : {}),
        stage1Ms: out.stage1Ms,
        ...(out.stage1EmbedMs !== undefined ? { stage1EmbedMs: out.stage1EmbedMs } : {}),
        ...(out.stage1FtsMs !== undefined ? { stage1FtsMs: out.stage1FtsMs } : {}),
        stage2Ms: out.stage2Ms,
        ...(out.decisionCalls !== undefined ? { decisionCalls: out.decisionCalls } : {}),
        ...(out.decisionInputTokens !== undefined ? { decisionInputTokens: out.decisionInputTokens } : {}),
        ...(out.warmupMs !== undefined ? { warmupMs: out.warmupMs } : {}),
        ...(out.warmupDbMs !== undefined ? { warmupDbMs: out.warmupDbMs } : {}),
        ...(out.warmupMapMs !== undefined ? { warmupMapMs: out.warmupMapMs } : {}),
        ...(out.warmupEngineMs !== undefined ? { warmupEngineMs: out.warmupEngineMs } : {}),
        ...(out.warmupSource !== undefined ? { warmupSource: out.warmupSource } : {}),
        ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
        ...(out.ftsEmptyTokens ? { ftsEmptyTokens: true } : {}),
        ...(out.reason ? { reason: out.reason } : {}),
        results: responseData,
        ...(responseNearMatches ? { nearMatches: responseNearMatches } : {}),
      },
      { status: 200, latencyMs: Date.now() - t0 },
    );
    return c.json({
      mode: "search",
      query: q,
      page: out.page,
      limit: out.limit,
      total: out.total,
      totalPages: out.totalPages,
      hasMore: out.hasMore,
      abstained: out.abstained,
      ...(out.reason !== undefined ? { reason: out.reason } : {}),
      ...(out.poolSize !== undefined ? { poolSize: out.poolSize } : {}),
      ...(out.stage1Ms !== undefined ? { stage1Ms: out.stage1Ms } : {}),
      ...(out.stage2Ms !== undefined ? { stage2Ms: out.stage2Ms } : {}),
      ...(responseNearMatches ? { nearMatches: responseNearMatches } : {}),
      data: responseData,
    });
  };

  app.get("/objects/search", handleObjectsSearch);
  app.get("/api/objects/search", handleObjectsSearch);

  app.get("/objects/resolve", (c) => {
    const t0 = Date.now();
    const skillId = (c.req.query("skillId") ?? "").trim();
    if (!skillId) {
      telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "objects_resolve", found: false }, { status: 400, latencyMs: Date.now() - t0 });
      return c.json({ error: "Missing skillId" }, 400);
    }
    let leg = db
      .prepare("SELECT object_id, version_id FROM object_versions WHERE skill_id = ? LIMIT 1")
      .get(skillId) as { object_id: string; version_id: string | null } | undefined;
    if (!leg && hasTable(db, "skill_aliases")) {
      leg = db
        .prepare("SELECT object_id, version_id FROM skill_aliases WHERE skill_id = ? LIMIT 1")
        .get(skillId) as { object_id: string; version_id: string | null } | undefined;
    }
    if (!leg) {
      telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "objects_resolve", skillId, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Not found" }, 404);
    }
    telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "objects_resolve", skillId, objectId: leg.object_id, found: true }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json({ skillId, objectId: leg.object_id, versionId: leg.version_id });
  });

  const handleGetObject = (c: Context): Response => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "object", objectId: c.req.param("objectId") ?? "", errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const objectId = c.req.param("objectId") ?? "";
    const versionIdParam = c.req.query("versionId") || undefined;
    const agentParam = c.req.query("agent") || undefined;
    const requestedAgent = agentParam && isSupportedAgent(agentParam) ? agentParam : undefined;
    const resolved = resolveObjectAndVersion(db, objectId, versionIdParam);
    if (!resolved) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "object", objectId, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Object not found" }, 404);
    }
    const { obj, version: primaryVersion, allVersions } = resolved;
    const sources = db
      .prepare("SELECT * FROM object_sources WHERE object_id = ? ORDER BY stars DESC, downloads DESC")
      .all(obj.object_id) as unknown as SourceRow[];
    const activeSources = installResolver.filterActiveSources(db, obj.object_id, sources);
    const platformsByVer = new Map<string, string[]>();
    const sourcesByVer = new Map<string, SourceRow[]>();
    for (const s of activeSources) {
      if (!s.version_id) continue;
      const arr = platformsByVer.get(s.version_id) ?? [];
      if (!arr.includes(s.platform)) arr.push(s.platform);
      platformsByVer.set(s.version_id, arr);
      const sArr = sourcesByVer.get(s.version_id) ?? [];
      sArr.push(s);
      sourcesByVer.set(s.version_id, sArr);
    }

    let skillCard: ReturnType<typeof projectSkillCardFromV4> | null = null;
    let objectStars = computeObjectStars(activeSources);
    const objRow = db
      .prepare("SELECT * FROM objects WHERE object_id = ?")
      .get(obj.object_id) as V4ObjectRow | undefined;
    const verRow = db
      .prepare("SELECT * FROM object_versions WHERE object_id = ? AND version_id = ?")
      .get(obj.object_id, primaryVersion.version_id) as V4VersionRow | undefined;
    if (objRow && verRow) {
      const storedStars = (objRow as V4ObjectRow & { stars?: number }).stars;
      if (typeof storedStars === "number" && storedStars > 0) objectStars = storedStars;
      skillCard = projectSkillCardFromV4(objRow, verRow, activeSources, requestedAgent ?? null);
    }
    const primaryFiles = parseJsonSafe<PackageFileItem[]>(primaryVersion.file_tree_json, []);
    const installMethods = skillCard
      ? skillCard.install.methods
      : deriveInstallSummaryFromSources(
          activeSources.map((s) => ({
            versionId: s.version_id,
            platform: s.platform,
            url: s.url,
            rawId: s.raw_id,
            author: s.author,
            stars: s.stars,
            downloads: s.downloads,
          })),
          primaryVersion.version_id,
          requestedAgent ?? null,
          obj.name,
        ).methods;

    telemetry.emitFromHeaders(
      "skill_view",
      c.req.raw.headers,
      {
        route: "object",
        objectId: obj.object_id,
        versionId: primaryVersion.version_id,
        skillName: obj.name,
        ...(requestedAgent ? { agent: requestedAgent } : {}),
        found: true,
        ...(skillCard
          ? {
              accessTier: skillCard.runtime.accessTier,
              executionMode: skillCard.purpose.executionMode,
              securityStatus: skillCard.completeness.securityStatus,
              implementationQuality: skillCard.completeness.implementationQuality,
              installReadiness: skillCard.install.readiness,
            }
          : {}),
        installMethods: installMethods.map((m) => ({
          source: m.source,
          matchesPrimaryVersion: m.matchesPrimaryVersion,
          ...(m.pinned !== undefined ? { pinned: m.pinned } : {}),
          command: m.command,
          sourceUrl: m.sourceUrl,
        })),
      },
      { status: 200, latencyMs: Date.now() - t0 },
    );

    return c.json({
      objectId: obj.object_id,
      name: obj.name,
      author: obj.author || null,
      language: obj.language || "en",
      firstSeen: obj.first_seen || null,
      primarySkillId: primaryVersion.skill_id,
      hasSkillMd: Boolean(primaryVersion.skill_md),
      groupKind: obj.group_kind,
      primaryVersionId: obj.primary_version_id,
      downloads: obj.downloads,
      installs: obj.installs,
      stars: objectStars,
      ...(skillCard ? { skillCard } : {}),
      linkedInterfaces: getLinkedInterfacesForVersion(db, primaryVersion.version_id),
      installMethods,
      files: primaryFiles,
      links: parseJsonSafe<unknown[]>(obj.links_json, []),
      decisionMeta: parseJsonSafe<Record<string, unknown>>(obj.decision_meta_json, {}),
      versions: allVersions.map((v) => ({
        versionId: v.version_id,
        skillId: v.skill_id,
        versionLabel: v.version_label || "",
        labelSource: v.label_source,
        publishedAt: resolveTrustedVersionPublishedAt(
          v.published_at || null,
          sourcesByVer.get(v.version_id) ?? activeSources,
          v.root_dir,
        ),
        selectionReason: v.selection_reason || null,
        isPrimary: v.is_primary === 1,
        downloads: v.downloads,
        platforms: platformsByVer.get(v.version_id) ?? [],
        entryPath: resolvePrimaryEntryPath(v),
        hasOwnFiles: Boolean(v.skill_md) || (isPublicFileInspectionEnabled() && Boolean(v.zip_key)),
      })),
      sources: activeSources.map((s) => ({
        versionId: s.version_id,
        platform: s.platform,
        url: s.url,
        publisher: s.author || null,
        listingId: s.raw_id || null,
        downloads: s.downloads,
        stars: s.stars,
        forks: s.forks,
        license: normalizeLicense(s.license),
        lastSeen: s.fetched_at || null,
      })),
    });
  };

  const handleInstallResolve = async (c: Context): Promise<Response> => {
    const t0 = Date.now();
    c.header("Cache-Control", "no-store");
    const objectId = c.req.param("objectId") ?? "";
    const parsedQuery = parseInstallQuery(c.req.url);
    if (!parsedQuery.ok) {
      telemetry.emitFromHeaders(
        "install_resolve",
        c.req.raw.headers,
        { objectId, installStatus: "error", errorCode: "invalid_parameter" },
        { status: 400, latencyMs: Date.now() - t0 },
      );
      return c.json(
        { error: { code: "invalid_parameter", message: parsedQuery.message } },
        400,
      );
    }

    const clientKey = extractClientKey(c.req.raw.headers);
    const quota = ingressLimiter.check(clientKey);
    if (!quota.allowed) {
      c.header("Retry-After", String(quota.retryAfterSeconds));
      telemetry.emitFromHeaders(
        "install_resolve",
        c.req.raw.headers,
        {
          objectId,
          versionId: parsedQuery.versionId,
          agent: parsedQuery.agent ?? undefined,
          installStatus: "error",
          errorCode: "rate_limited",
        },
        { status: 429, latencyMs: Date.now() - t0 },
      );
      return c.json(
        { error: { code: "rate_limited", message: "Ingress quota exceeded." } },
        429,
      );
    }

    try {
      const outcome = await installResolver.resolve(db, {
        objectId,
        versionId: parsedQuery.versionId,
        agent: parsedQuery.agent,
        clientKey,
        signal: c.req.raw.signal,
      });
      if (!outcome.ok) {
        if (outcome.retryAfterSeconds !== undefined) {
          c.header("Retry-After", String(outcome.retryAfterSeconds));
        }
        telemetry.emitFromHeaders(
          "install_resolve",
          c.req.raw.headers,
          {
            objectId,
            versionId: parsedQuery.versionId,
            agent: parsedQuery.agent ?? undefined,
            installStatus: "error",
            errorCode: outcome.code,
          },
          { status: outcome.status, latencyMs: Date.now() - t0 },
        );
        return c.json(
          { error: { code: outcome.code, message: outcome.message } },
          outcome.status,
        );
      }
      telemetry.emitFromHeaders(
        "install_resolve",
        c.req.raw.headers,
        {
          objectId: outcome.response.objectId,
          versionId: outcome.response.versionId,
          skillName: outcome.obj.name,
          agent: parsedQuery.agent ?? undefined,
          installStatus: outcome.response.installation.status,
          provider: outcome.response.installation.provider ?? undefined,
          reason: outcome.response.installation.reason ?? undefined,
          ...(outcome.response.installation.argv ? { argv: outcome.response.installation.argv } : {}),
          sourceUrl: outcome.response.installation.sourceUrl ?? undefined,
        },
        { status: 200, latencyMs: Date.now() - t0 },
      );
      return c.json(outcome.response, 200);
    } catch {
      telemetry.emitFromHeaders(
        "install_resolve",
        c.req.raw.headers,
        {
          objectId,
          versionId: parsedQuery.versionId,
          agent: parsedQuery.agent ?? undefined,
          installStatus: "error",
          errorCode: "service_unavailable",
        },
        { status: 503, latencyMs: Date.now() - t0 },
      );
      return c.json(
        { error: { code: "service_unavailable", message: "Install resolution temporarily unavailable." } },
        503,
      );
    }
  };

  app.get("/objects/:objectId/install", handleInstallResolve);
  app.get("/api/objects/:objectId/install", handleInstallResolve);
  app.get("/objects/:objectId", handleGetObject);
  app.get("/api/objects/:objectId", handleGetObject);

  app.get("/objects/:objectId/wiki", (c) => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "wiki", objectId: c.req.param("objectId"), errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const objectId = c.req.param("objectId");
    const versionId = c.req.query("versionId") || undefined;
    const resolved = resolveObjectAndVersion(db, objectId, versionId);
    if (!resolved) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "wiki", objectId, versionId, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Object not found" }, 404);
    }
    const { obj, version, allVersions } = resolved;
    const facets = getFacetsForObject(db, obj.object_id, version.version_id);
    const markets = facets.get("market") ?? [];
    const wikiSrcRows = db
      .prepare("SELECT version_id, platform, url, fetched_at FROM object_sources WHERE object_id = ?")
      .all(obj.object_id) as { version_id: string | null; platform: string; url: string; fetched_at: string | null }[];
    const wikiSourcesByVer = new Map<string, typeof wikiSrcRows>();
    for (const s of wikiSrcRows) {
      if (!s.version_id) continue;
      const arr = wikiSourcesByVer.get(s.version_id) ?? [];
      arr.push(s);
      wikiSourcesByVer.set(s.version_id, arr);
    }
    telemetry.emitFromHeaders(
      "skill_view",
      c.req.raw.headers,
      { route: "wiki", objectId: obj.object_id, versionId: version.version_id, skillName: obj.name, found: true },
      { status: 200, latencyMs: Date.now() - t0 },
    );

    return c.json({
      objectId: obj.object_id,
      versionId: version.version_id,
      primarySkillId: version.skill_id,
      name: obj.name,
      author: obj.author || null,
      description: obj.summary,
      entryPath: resolvePrimaryEntryPath(version),
      frontmatterName: version.frontmatter_name || null,
      hasOwnFiles: Boolean(version.skill_md) || (isPublicFileInspectionEnabled() && Boolean(version.zip_key)),
      versions: allVersions.map((v) => ({
        versionId: v.version_id,
        skillId: v.skill_id,
        versionLabel: v.version_label || "",
        publishedAt: resolveTrustedVersionPublishedAt(
          v.published_at || null,
          wikiSourcesByVer.get(v.version_id) ?? wikiSrcRows,
          v.root_dir,
        ),
        selectionReason: v.selection_reason || null,
        isPrimary: v.is_primary === 1,
        entryPath: resolvePrimaryEntryPath(v),
        hasOwnFiles: Boolean(v.skill_md) || (isPublicFileInspectionEnabled() && Boolean(v.zip_key)),
      })),
      taxonomy: {
        executionMode: obj.execution_mode,
        accessTier: obj.access_tier,
        toolCoverageMarkets: markets,
        methodMarkets: markets,
        assetClasses: facets.get("asset_class") ?? [],
        investmentPhilosophy: facets.get("investmentPhilosophy") ?? [],
        envVars: facets.get("env_var") ?? [],
      },
    });
  });

  app.get("/objects/:objectId/versions/:versionId/package.zip", async (c) => {
    if (!isPackageDownloadAllowed(c.req.header("authorization"))) {
      return c.json({ error: "Package zip downloads are disabled on public deployments" }, 403);
    }
    const objectId = c.req.param("objectId");
    const versionId = c.req.param("versionId");
    const resolved = resolveObjectAndVersion(db, objectId, versionId);
    if (!resolved?.version.zip_key) return c.json({ error: "Package zip not found" }, 404);
    try {
      const bytes = await readPackageZipBytes(resolved.version.zip_key);
      if (!bytes) return c.json({ error: "Package zip unavailable in storage" }, 404);
      return new Response(Buffer.from(bytes), {
        headers: packageZipHeaders(resolved.version.zip_key),
      });
    } catch (err) {
      if (err instanceof PackageStorageUpstreamError) {
        return c.json({ error: err.message }, err.status === 503 ? 503 : 502);
      }
      throw err;
    }
  });

  app.get("/browse", (c) => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("api_browse", c.req.raw.headers, { route: "browse", errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const q = (c.req.query("q") ?? "").trim().slice(0, MAX_SEARCH_QUERY_CHARS);
    const limit = Math.max(1, Math.min(100, Number.parseInt(c.req.query("limit") ?? "24", 10) || 24));
    const page = Math.max(1, Math.min(MAX_BROWSE_PAGE, Number.parseInt(c.req.query("page") ?? "1", 10) || 1));
    const market = c.req.query("market") || undefined;
    const executionMode = c.req.query("executionMode") || undefined;
    const investmentPhilosophy = c.req.query("investmentPhilosophy") || undefined;
    const assetClass = c.req.query("assetClass") || undefined;
    const accessTier = c.req.query("accessTier") || undefined;

    const res = browseV3Objects(
      db,
      { market, executionMode, investmentPhilosophy, assetClass, accessTier, nameQuery: q || undefined },
      page,
      limit,
    );

    const cappedTotalPages = Math.min(MAX_BROWSE_PAGE, res.totalPages);
    telemetry.emitFromHeaders(
      "api_browse",
      c.req.raw.headers,
      {
        route: "browse",
        ...(q ? { query: q } : {}),
        filters: compactFilters({ market, executionMode, investmentPhilosophy, assetClass, accessTier }),
        page: res.page,
        limit,
        resultCount: res.items.length,
        total: res.total,
        zeroResults: res.total === 0,
        results: res.items.map((item, idx) => ({
          rank: idx + 1,
          objectId: item.objectId,
          primarySkillId: item.primarySkillId,
          name: item.name,
          executionMode: item.executionMode,
          accessTier: item.accessTier,
          language: item.language,
          downloads: item.downloads,
          stars: item.stars,
        })),
      },
      { status: 200, latencyMs: Date.now() - t0 },
    );
    return c.json({
      total: res.total,
      page: res.page,
      totalPages: cappedTotalPages,
      data: res.items.map((item) => ({
        id: item.primarySkillId,
        objectId: item.objectId,
        name: item.name,
        author: item.author || undefined,
        description: item.summary,
        source: item.primarySource,
        downloads: item.downloads,
        isInvestment: true,
        hasPackage: item.hasPackage,
        updatedAt: item.lastUpdated || undefined,
      })),
    });
  });

  app.get("/browse/facets", (c) => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "browse_facets", errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const facets = getCachedFacets();
    telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "browse_facets" }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json({
      total: facets.total,
      markets: facets.markets,
      executionModes: facets.executionModes,
      investmentPhilosophies: facets.investmentPhilosophies,
      accessTiers: facets.accessTiers,
      assetClasses: facets.assetClasses,
    });
  });

  app.get("/skills/:id", (c) => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "legacy_skill", skillId: c.req.param("id"), errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const id = c.req.param("id");
    const resolved = resolveObjectAndVersion(db, id);
    if (!resolved) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "legacy_skill", skillId: id, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Skill not found" }, 404);
    }
    const { obj, version, allVersions } = resolved;
    telemetry.emitFromHeaders(
      "skill_view",
      c.req.raw.headers,
      { route: "legacy_skill", objectId: obj.object_id, versionId: version.version_id, skillId: version.skill_id, skillName: obj.name, found: true },
      { status: 200, latencyMs: Date.now() - t0 },
    );
    const facets = getFacetsForObject(db, obj.object_id, version.version_id);
    const files = parseJsonSafe<PackageFileItem[]>(version.file_tree_json, []);
    const fp = parseJsonSafe<Record<string, unknown>>(version.fingerprint_json, {});
    const allObjSources = installResolver.filterActiveSources(
      db,
      obj.object_id,
      db
        .prepare("SELECT * FROM object_sources WHERE object_id = ? ORDER BY stars DESC, downloads DESC")
        .all(obj.object_id) as unknown as SourceRow[],
    );
    const verSources = allObjSources.filter((s) => s.version_id === version.version_id);
    const sources = verSources.length > 0 ? verSources : allObjSources;
    const skillSourcesByVer = new Map<string, SourceRow[]>();
    for (const s of allObjSources) {
      if (!s.version_id) continue;
      const arr = skillSourcesByVer.get(s.version_id) ?? [];
      arr.push(s);
      skillSourcesByVer.set(s.version_id, arr);
    }
    const isPrimaryResolved = version.version_id === obj.primary_version_id;
    const safeSkillUpdatedAt = resolveTrustedVersionPublishedAt(
      isPrimaryResolved ? version.published_at || obj.last_updated || null : version.published_at || null,
      sources,
      version.root_dir,
    );

    return c.json({
      id: version.skill_id,
      objectId: obj.object_id,
      name: obj.name,
      author: obj.author || null,
      description: obj.summary,
      currentVersion: version.version_label || "1.0.0",
      classification: {
        isInvestment: true,
        language: obj.language,
        aiSummary: obj.summary,
        tags: facets.get("tag") ?? [],
        assetClass: (facets.get("asset_class") ?? [])[0] ?? "n/a",
      },
      audit: {
        executionMode: obj.execution_mode,
        accessTier: obj.access_tier,
        included: true,
        softHidden: false,
      },
      stats: {
        firstSeen: obj.first_seen || null,
        lastUpdated: safeSkillUpdatedAt,
        sourceCount: sources.length,
        totalDownloads: obj.downloads,
        totalInstalls: obj.installs,
      },
      versions: allVersions.map((v) => ({
        versionId: v.version_id,
        versionLabel: v.version_label,
        publishedAt: resolveTrustedVersionPublishedAt(
          v.published_at || null,
          skillSourcesByVer.get(v.version_id) ?? allObjSources,
          v.root_dir,
        ),
      })),
      linkedInterfaces: getLinkedInterfacesForVersion(db, version.version_id),
      package: version.zip_key || files.length > 0 || version.skill_md.length > 0
        ? {
            rootDir: version.root_dir,
            entryPath: resolvePrimaryEntryPath(version, files),
            zipPath: version.zip_key,
            fileCount: files.length,
            files,
          }
        : undefined,
      provenance: {
        sources: sources.map((s, idx) => ({
          platform: s.platform,
          url: s.url,
          repo: s.raw_id || null,
          path: "",
          crawledAt: s.fetched_at,
          upstreamOwner: s.author || null,
          files: idx === 0 ? files : undefined,
          skillMdSha256: version.skill_md_sha256 ?? (fp.skillMdSha256 as string | null) ?? null,
          packageSha: version.package_sha256 ?? (fp.packageSha256 as string | null) ?? null,
          fuzzyHash: (fp.fuzzyHash as string | null) ?? null,
          tokenCount: (fp.tokenCount as number | null) ?? null,
          githubMeta: {
            stars: s.stars ?? 0,
            forks: s.forks ?? 0,
            downloads: s.downloads,
            license: normalizeLicense(s.license),
          },
          safety: parseJsonSafe<unknown>(s.safety_json, undefined),
          sourceEvaluation: parseJsonSafe<unknown>(s.ai_eval_json, undefined),
        })),
        derivatives: [],
        descendants: [],
      },
    });
  });

  app.get("/skills/:id/access", (c) => {
    const t0 = Date.now();
    const id = c.req.param("id");
    const resolved = resolveObjectAndVersion(db, id);
    if (!resolved) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "legacy_access", skillId: id, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Skill not found" }, 404);
    }
    telemetry.emitFromHeaders(
      "skill_view",
      c.req.raw.headers,
      { route: "legacy_access", objectId: resolved.obj.object_id, versionId: resolved.version.version_id, skillId: resolved.version.skill_id, found: true },
      { status: 200, latencyMs: Date.now() - t0 },
    );
    const rawAccess = parseJsonSafe<Record<string, unknown> | null>(
      resolved.version.access_profile,
      null,
    );
    const required = resolved.obj.external_api_required;
    const envVars = (getFacetsForObject(db, resolved.obj.object_id, resolved.version.version_id).get("env_var") ?? []).slice().sort();

    const rawExt = (rawAccess?.external_api && typeof rawAccess.external_api === "object")
      ? (rawAccess.external_api as { evidence?: unknown })
      : null;
    const scannedEvidence = Array.isArray(rawExt?.evidence)
      ? rawExt.evidence.filter(
          (e): e is { kind: string; detail: string } =>
            typeof e === "object" && e !== null
            && typeof (e as Record<string, unknown>).kind === "string"
            && typeof (e as Record<string, unknown>).detail === "string",
        )
      : [];

    let evidence: { kind: string; detail: string }[] = [];
    if (required) {
      evidence = [...scannedEvidence];
      if (envVars.length > 0 && !evidence.some((e) => e.kind === "env-key")) {
        evidence.unshift({ kind: "env-key", detail: envVars.join(", ") });
      }
      if (evidence.length === 0) {
        evidence.push({ kind: "access-tier", detail: `Credential required (accessTier=${resolved.obj.access_tier})` });
      }
    }

    const domains = Array.isArray(rawAccess?.domains)
      ? rawAccess.domains.filter((d): d is string => typeof d === "string")
      : [];

    const access: Record<string, unknown> = {
      ...(rawAccess ?? {}),
      schema_version: "skill-access@1",
      external_api: { required, evidence },
      domains,
      ...(rawAccess ? {} : { data_sources: [], pip: [], npm: [], scanned_by: "v4-clean" }),
    };
    return c.json({ skillId: resolved.version.skill_id, access });
  });

  app.get("/skills/:id/package.zip", async (c) => {
    if (!isPackageDownloadAllowed(c.req.header("authorization"))) {
      return c.json({ error: "Package zip downloads are disabled on public deployments" }, 403);
    }
    const id = c.req.param("id");
    const resolved = resolveObjectAndVersion(db, id);
    if (!resolved?.version.zip_key) return c.json({ error: "No package for this skill" }, 404);
    try {
      const bytes = await readPackageZipBytes(resolved.version.zip_key);
      if (!bytes) return c.json({ error: "Package zip unavailable" }, 404);
      return new Response(Buffer.from(bytes), {
        headers: packageZipHeaders(resolved.version.zip_key),
      });
    } catch (err) {
      if (err instanceof PackageStorageUpstreamError) {
        return c.json({ error: err.message }, err.status === 503 ? 503 : 502);
      }
      throw err;
    }
  });

  app.get("/skills/:id/file", async (c) => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", skillId: c.req.param("id"), errorCode: "rate_limited" }, { status: 429, latencyMs: Date.now() - t0 });
      return limited;
    }
    const id = c.req.param("id");
    const rawPath = c.req.query("path");
    const resolved = resolveObjectAndVersion(db, id);
    if (!resolved) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", skillId: id, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Skill not found" }, 404);
    }
    const { obj, version } = resolved;
    const files = parseJsonSafe<PackageFileItem[]>(version.file_tree_json, []);

    const reqPath = normalizeFilePath(rawPath ?? resolvePrimaryEntryPath(version, files));
    if (!reqPath || hasTraversalSegment(reqPath)) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, filePath: rawPath, found: false }, { status: 400, latencyMs: Date.now() - t0 });
      return c.json({ error: "Invalid path" }, 400);
    }

    if (isPrimaryEntryRequest(reqPath, version, files)) {
      if (version.skill_md.length > 0) {
        telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: true, found: true }, { status: 200, latencyMs: Date.now() - t0 });
        return c.text(version.skill_md, 200, { "Content-Type": "text/plain; charset=utf-8" });
      }
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: true, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Primary skill document not stored in this snapshot" }, 404);
    }

    if (!isFileInspectionAllowed(c.req.header("authorization"))) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: false, found: false }, { status: 403, latencyMs: Date.now() - t0 });
      return c.json({ error: "Companion file inspection is disabled on public deployments" }, 403);
    }

    if (!version.zip_key) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: false, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "File not available (no package zip)" }, 404);
    }
    const reqLower = reqPath.toLowerCase();
    let zipBytes: Uint8Array | null;
    try {
      zipBytes = await readPackageZipBytes(version.zip_key);
    } catch (err) {
      if (err instanceof PackageStorageUpstreamError) {
        const st = err.status === 503 ? 503 : 502;
        telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: false, found: false }, { status: st, latencyMs: Date.now() - t0 });
        return c.json({ error: err.message }, st);
      }
      throw err;
    }
    if (!zipBytes) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: false, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Package zip unavailable in storage" }, 404);
    }
    const meta = files.find((f) => normalizeFilePath(f.path).toLowerCase() === reqLower);
    const extracted = extractFileFromZipBytes(zipBytes, reqPath, version.root_dir, meta?.sha256);
    if (!extracted) {
      telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: false, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: `File "${reqPath}" not found in package` }, 404);
    }
    telemetry.emitFromHeaders("skill_view", c.req.raw.headers, { route: "skill_file", objectId: obj.object_id, versionId: version.version_id, filePath: reqPath, isPrimaryEntry: false, found: true }, { status: 200, latencyMs: Date.now() - t0 });
    return c.text(Buffer.from(extracted.bytes).toString("utf8"), 200, fileInspectionHeaders());
  });

  const ALLOWED_IFACE_TIERS = new Set<string>(INTERFACE_ACCESS_TIERS);
  const ALLOWED_IFACE_AUTH = new Set<string>(INTERFACE_AUTH_TYPES);
  const ALLOWED_IFACE_MARKETS = new Set<string>(V4_MARKETS);
  const ALLOWED_IFACE_DATASETS = new Set<string>(INTERFACE_DATASET_TAGS);
  const ALLOWED_IFACE_KINDS = new Set<string>(INTERFACE_KINDS);
  const ALLOWED_IFACE_STATUS = new Set<string>(INTERFACE_VERIFICATION_STATUSES);

  const parseStrictPositiveInt = (
    raw: string | undefined,
    fallback: number,
    min: number,
    max: number,
    paramName: string,
  ): { ok: true; value: number } | { ok: false; message: string } => {
    if (raw === undefined || raw === "") return { ok: true, value: fallback };
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, message: `Invalid ${paramName}: expected integer between ${min} and ${max}.` };
    }
    const n = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      return { ok: false, message: `Invalid ${paramName}: expected integer between ${min} and ${max}.` };
    }
    return { ok: true, value: n };
  };

  const handleInterfacesSearch = async (c: Context): Promise<Response> => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders(
        "api_interfaces",
        c.req.raw.headers,
        { errorCode: "rate_limited" },
        { status: 429, latencyMs: Date.now() - t0 },
      );
      return limited;
    }
    const q = (c.req.query("q") ?? c.req.query("query") ?? "").trim().slice(0, 200);
    const accessTierRaw = c.req.query("accessTier")?.trim();
    const authTypeRaw = c.req.query("authType")?.trim();
    const marketRaw = c.req.query("market")?.trim();
    const datasetRaw = c.req.query("dataset")?.trim();
    const kindRaw = c.req.query("kind")?.trim();
    const verificationStatusRaw = c.req.query("verificationStatus")?.trim();

    const accessTier = accessTierRaw ? accessTierRaw.toLowerCase() : undefined;
    const authType = authTypeRaw ? authTypeRaw.toLowerCase() : undefined;
    const market = marketRaw ? marketRaw.toUpperCase() : undefined;
    const dataset = datasetRaw ? datasetRaw.toLowerCase() : undefined;
    const kind = kindRaw ? kindRaw.toLowerCase() : undefined;
    const verificationStatus = verificationStatusRaw ? verificationStatusRaw.toLowerCase() : undefined;

    const badParam = (message: string): Response => {
      telemetry.emitFromHeaders(
        "api_interfaces",
        c.req.raw.headers,
        { errorCode: "invalid_parameter" },
        { status: 400, latencyMs: Date.now() - t0 },
      );
      return c.json({ error: { code: "invalid_parameter", message } }, 400);
    };

    if (accessTier && !ALLOWED_IFACE_TIERS.has(accessTier)) {
      return badParam(`Invalid accessTier "${accessTierRaw}".`);
    }
    if (authType && !ALLOWED_IFACE_AUTH.has(authType)) {
      return badParam(`Invalid authType "${authTypeRaw}".`);
    }
    if (market && !ALLOWED_IFACE_MARKETS.has(market)) {
      return badParam(`Invalid market "${marketRaw}".`);
    }
    if (dataset && !ALLOWED_IFACE_DATASETS.has(dataset)) {
      return badParam(`Invalid dataset "${datasetRaw}".`);
    }
    if (kind && !ALLOWED_IFACE_KINDS.has(kind)) {
      return badParam(`Invalid kind "${kindRaw}".`);
    }
    if (verificationStatus && !ALLOWED_IFACE_STATUS.has(verificationStatus)) {
      return badParam(`Invalid verificationStatus "${verificationStatusRaw}".`);
    }

    const pageParsed = parseStrictPositiveInt(c.req.query("page"), 1, 1, 500, "page");
    if (!pageParsed.ok) return badParam(pageParsed.message);
    const limitParsed = parseStrictPositiveInt(c.req.query("limit"), 24, 1, 50, "limit");
    if (!limitParsed.ok) return badParam(limitParsed.message);
    const page = pageParsed.value;
    const limit = limitParsed.value;

    const out = await searchInterfacesHybrid(
      db,
      {
        query: q || undefined,
        accessTier,
        authType,
        market,
        dataset,
        kind,
        verificationStatus,
        page,
        limit,
      },
      {
        gemini: client,
        checkBudget: () => geminiBudgetLimiter.check("global").allowed,
        signal: c.req.raw.signal,
      },
    );
    telemetry.emitFromHeaders(
      "api_interfaces",
      c.req.raw.headers,
      {
        ...(q ? { query: q } : {}),
        ...(accessTier ? { accessTier } : {}),
        ...(market ? { market } : {}),
        ...(kind ? { kind } : {}),
        ...(verificationStatus ? { verificationStatus } : {}),
        ...(out.searchEngine ? { searchEngine: out.searchEngine } : {}),
        page: out.page,
        limit: out.limit,
        total: out.total,
        resultCount: out.results.length,
        results: out.results.slice(0, 10).map((r, idx) => ({
          rank: idx + 1,
          interfaceId: r.interfaceId,
          name: r.name,
          accessTier: r.accessTier,
          verificationStatus: r.verificationStatus,
          linkedSkillCount: r.linkedSkillCount,
        })),
      },
      { status: 200, latencyMs: Date.now() - t0 },
    );
    return c.json(out);
  };

  const handleGetInterface = (c: Context): Response => {
    const t0 = Date.now();
    const limited = checkCatalogReadLimit(c);
    if (limited) {
      telemetry.emitFromHeaders(
        "interface_view",
        c.req.raw.headers,
        { errorCode: "rate_limited" },
        { status: 429, latencyMs: Date.now() - t0 },
      );
      return limited;
    }
    const id = (c.req.param("id") ?? "").trim().toLowerCase();
    const pageParsed = parseStrictPositiveInt(c.req.query("page"), 1, 1, 500, "page");
    if (!pageParsed.ok) {
      telemetry.emitFromHeaders(
        "interface_view",
        c.req.raw.headers,
        { interfaceId: id.slice(0, 64), errorCode: "invalid_parameter" },
        { status: 400, latencyMs: Date.now() - t0 },
      );
      return c.json({ error: { code: "invalid_parameter", message: pageParsed.message } }, 400);
    }
    const limitParsed = parseStrictPositiveInt(c.req.query("limit"), 20, 1, 50, "limit");
    if (!limitParsed.ok) {
      telemetry.emitFromHeaders(
        "interface_view",
        c.req.raw.headers,
        { interfaceId: id.slice(0, 64), errorCode: "invalid_parameter" },
        { status: 400, latencyMs: Date.now() - t0 },
      );
      return c.json({ error: { code: "invalid_parameter", message: limitParsed.message } }, 400);
    }
    const detail = id.length > 0 && id.length <= 80
      ? inspectInterface(db, id, { page: pageParsed.value, limit: limitParsed.value })
      : null;
    if (!detail) {
      telemetry.emitFromHeaders(
        "interface_view",
        c.req.raw.headers,
        { interfaceId: id.slice(0, 64), errorCode: "not_found" },
        { status: 404, latencyMs: Date.now() - t0 },
      );
      return c.json({ error: { code: "not_found", message: "Interface not found." } }, 404);
    }
    telemetry.emitFromHeaders(
      "interface_view",
      c.req.raw.headers,
      { interfaceId: detail.interfaceId, linkedSkills: detail.linkedSkillCount },
      { status: 200, latencyMs: Date.now() - t0 },
    );
    return c.json(detail);
  };

  app.get("/interfaces", handleInterfacesSearch);
  app.get("/api/interfaces", handleInterfacesSearch);
  app.get("/interfaces/:id", handleGetInterface);
  app.get("/api/interfaces/:id", handleGetInterface);

  app.get("/update-reports", (c) => {
    const t0 = Date.now();
    const rows = db
      .prepare("SELECT run_date, generated_at, report_json FROM update_reports ORDER BY run_date DESC LIMIT 90")
      .all() as { run_date: string; generated_at: string; report_json: string }[];
    const data = rows.map((row) => {
      const r = normalizeUpdateReport(parseJsonSafe<unknown>(row.report_json, {}));
      const deletedCount = Array.isArray(r.deleted)
        ? r.deleted.length
        : (typeof r.deletedCount === "number" ? r.deletedCount : null);
      return {
        id: row.run_date,
        runAt: typeof r.runAt === "string" ? r.runAt : (typeof r.generatedAt === "string" ? r.generatedAt : row.generated_at),
        corpusBefore: typeof r.corpusBefore === "number" ? r.corpusBefore : null,
        corpusAfter: typeof r.corpusAfter === "number" ? r.corpusAfter : null,
        netDelta: typeof r.netDelta === "number" ? r.netDelta : null,
        newCount: typeof r.newCount === "number" ? r.newCount : null,
        updatedCount: typeof r.updatedCount === "number" ? r.updatedCount : 0,
        addedCount: typeof r.addedCount === "number" ? r.addedCount : null,
        deletedCount,
        removedRealCount: typeof r.removedRealCount === "number" ? r.removedRealCount : null,
        churnedCount: typeof r.churnedCount === "number" ? r.churnedCount : null,
        deploy: typeof r.deploy === "string" ? r.deploy : null,
        summaryOnly: r.summaryOnly === true,
      };
    });
    telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "update_reports" }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json({ total: data.length, data });
  });

  app.get("/update-report", (c) => {
    const t0 = Date.now();
    const row = db
      .prepare("SELECT report_json FROM update_reports ORDER BY run_date DESC LIMIT 1")
      .get() as { report_json: string } | undefined;
    if (!row) {
      telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "update_report_latest", found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "No update reports" }, 404);
    }
    telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "update_report_latest", found: true }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json(normalizeUpdateReport(parseJsonSafe<unknown>(row.report_json, {})));
  });

  app.get("/update-reports/:id", (c) => {
    const t0 = Date.now();
    const id = c.req.param("id");
    const row = db
      .prepare("SELECT report_json FROM update_reports WHERE run_date = ?")
      .get(id) as { report_json: string } | undefined;
    if (!row) {
      telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "update_report_detail", reportId: id, found: false }, { status: 404, latencyMs: Date.now() - t0 });
      return c.json({ error: "Report not found" }, 404);
    }
    telemetry.emitFromHeaders("catalog_meta", c.req.raw.headers, { route: "update_report_detail", reportId: id, found: true }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json(normalizeUpdateReport(parseJsonSafe<unknown>(row.report_json, {})));
  });

  const mcpHandler = createSkillplexityMcpHandler({
    db,
    installResolver,
    ingressLimiter,
    extraAllowedOrigins: opts.extraAllowedMcpOrigins,
    telemetry,
    executeInterfaceSearch: async (params, signal) =>
      searchInterfacesForMcpHybrid(db, params, {
        gemini: client,
        checkBudget: () => geminiBudgetLimiter.check("global").allowed,
        signal,
      }),
    executeSearch: async (query, filters, page, limit, signal): Promise<SearchExecutionResult> => {
      const out = await executeQuerySearch(query, filters, page, limit, signal);
      const mapCards = (
        cards: V3ObjectCard[],
        scoreMap: Map<string, number>,
        rankMap?: Map<string, number>,
        demotedMap?: Map<string, string[]>,
      ) =>
        cards.map((card) => {
          const likelihood = scoreMap.get(card.objectId);
          const rankScore = rankMap?.get(card.objectId);
          const demotedReason = demotedMap?.get(card.objectId);
          return {
            objectId: card.objectId,
            versionId: card.primaryVersionId,
            name: card.name,
            summary: card.summary,
            markets: card.markets,
            assetClasses: card.assetClasses,
            accessTier: card.accessTier,
            language: card.language,
            ...(likelihood !== undefined ? { likelihood: Number(likelihood.toFixed(3)) } : {}),
            ...(rankScore !== undefined ? { rankScore: Number(rankScore.toFixed(3)) } : {}),
            ...(demotedReason && demotedReason.length > 0 ? { demotedReason } : {}),
          };
        });
      const nearMatches =
        out.nearMatchCards && out.nearMatchCards.length > 0
          ? mapCards(
              out.nearMatchCards,
              out.nearMatchLikelihoodById ?? new Map<string, number>(),
              out.nearMatchRankScoreById,
              out.nearMatchDemotedReasonById,
            )
          : undefined;
      return {
        results: mapCards(out.cards, out.likelihoodById, out.rankScoreById, out.demotedReasonById),
        ...(nearMatches && nearMatches.length > 0 ? { nearMatches } : {}),
        page: out.page,
        hasMore: out.hasMore,
        abstained: out.abstained,
        searchEngine: out.searchEngine,
        ...(out.cacheHit !== undefined ? { cacheHit: out.cacheHit } : {}),
        ...(out.queryLang !== undefined ? { queryLang: out.queryLang } : {}),
        ...(out.poolSize !== undefined ? { poolSize: out.poolSize } : {}),
        ...(out.stage1Ms !== undefined ? { stage1Ms: out.stage1Ms } : {}),
        ...(out.stage1EmbedMs !== undefined ? { stage1EmbedMs: out.stage1EmbedMs } : {}),
        ...(out.stage1FtsMs !== undefined ? { stage1FtsMs: out.stage1FtsMs } : {}),
        ...(out.stage2Ms !== undefined ? { stage2Ms: out.stage2Ms } : {}),
        ...(out.decisionCalls !== undefined ? { decisionCalls: out.decisionCalls } : {}),
        ...(out.decisionInputTokens !== undefined ? { decisionInputTokens: out.decisionInputTokens } : {}),
        ...(out.warmupMs !== undefined ? { warmupMs: out.warmupMs } : {}),
        ...(out.warmupDbMs !== undefined ? { warmupDbMs: out.warmupDbMs } : {}),
        ...(out.warmupMapMs !== undefined ? { warmupMapMs: out.warmupMapMs } : {}),
        ...(out.warmupEngineMs !== undefined ? { warmupEngineMs: out.warmupEngineMs } : {}),
        ...(out.warmupSource !== undefined ? { warmupSource: out.warmupSource } : {}),
        ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
        ...(out.ftsEmptyTokens ? { ftsEmptyTokens: true } : {}),
      };
    },
  });

  app.all("/mcp", (c) => mcpHandler(c.req.raw));

  const serveStaticFile = (baseDir: string, rel: string): Response | null => {
    const clean = rel.replace(/^\/+/, "");
    if (!clean || clean.includes("..")) return null;
    const resolvedBase = path.resolve(baseDir);
    const full = path.resolve(resolvedBase, clean);
    const relCheck = path.relative(resolvedBase, full);
    if (relCheck === "" || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      return null;
    }
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return null;
    }
    return new Response(fs.readFileSync(full), {
      headers: { "Content-Type": mimeForPath(full) },
    });
  };

  app.get("/", (c) => {
    const t0 = Date.now();
    const html = serveStaticFile(WEBAPP_DIR, "index.html");
    if (html) {
      telemetry.emitFromHeaders("page_entry", c.req.raw.headers, { route: "home_html" }, { channel: "web", status: 200, latencyMs: Date.now() - t0 });
      return html;
    }
    telemetry.emitFromHeaders("page_entry", c.req.raw.headers, { route: "root_json" }, { status: 200, latencyMs: Date.now() - t0 });
    return c.json({ name: "Skillplexity API", status: "ok", startupMs });
  });

  app.get("*", (c) => {
    const reqPath = new URL(c.req.url).pathname;
    const webHit = serveStaticFile(WEBAPP_DIR, reqPath);
    if (webHit) return webHit;
    return c.json({ error: "Not found" }, 404);
  });

  let preWarmPromise: Promise<PreTouchFtsResult> | null = null;
  const preWarmSearch = (): Promise<PreTouchFtsResult> => {
    if (dbPath === ":memory:") {
      return Promise.resolve({ touchedPages: 0, totalBytes: 0, elapsedMs: 0, skipped: true });
    }
    if (!preWarmPromise) {
      preWarmPromise = preTouchObjectsFts(db).catch(() => ({
        touchedPages: 0,
        totalBytes: 0,
        elapsedMs: 0,
        skipped: true,
      }));
    }
    return preWarmPromise;
  };

  return { app, db, startupMs, installResolver, preWarmSearch };
}
