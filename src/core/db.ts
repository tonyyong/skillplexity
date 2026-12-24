import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  compareIsoTimestampsDesc,
  isAtOrAfterCutoff,
  updatedSinceCutoffMs,
  type SearchDocumentSummary,
  type SearchFilters,
} from "./search-engine.js";
import {
  filterUserFacingConfigEnvVars,
  normalizeDataInput,
  resolveTrustedVersionPublishedAt,
} from "./skill-card.js";
import {
  computeObjectStars,
  getV4TableColumns,
  isV4CleanDb,
  loadV4SearchDocuments,
  normalizeV4Markets,
  openV4Db,
  parseStringArray,
  parseV4Credentials,
} from "./schema-v4.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_V3_DB_PATH = path.join(MODULE_ROOT, "data/corpus/skills-v3.db");
export const DEMO_DB_PATH = path.join(MODULE_ROOT, "data/demo/skills-demo.db");

export function resolveV3DbPath(): string {
  const override = process.env.SKILLS_DB_PATH?.trim();
  if (override) return path.resolve(override);
  if (fs.existsSync(DEFAULT_V3_DB_PATH)) return DEFAULT_V3_DB_PATH;
  if (fs.existsSync(DEMO_DB_PATH)) return DEMO_DB_PATH;
  return DEFAULT_V3_DB_PATH;
}

export function openV3Db(dbPath = resolveV3DbPath(), readOnly = false): DatabaseSync {
  const db = openV4Db(dbPath, readOnly);
  if (!isV4CleanDb(db)) {
    db.close();
    throw new Error(`Database ${dbPath} is not in v4-clean schema.`);
  }
  return db;
}

export interface V3ObjectCard {
  objectId: string;
  primarySkillId: string;
  primaryVersionId: string;
  primaryVersionLabel: string;
  name: string;
  author: string;
  summary: string;
  executionMode: string;
  dataInput: string;
  accessTier: string;
  language: string;
  downloads: number;
  installs: number;
  stars: number;
  implementationQuality: string;
  securityStatus: string;
  liveTrading: string;
  sourceCount: number;
  versionCount: number;
  groupKind: string;
  lastUpdated: string;
  hasPackage: boolean;
  markets: string[];
  assetClasses: string[];
  investmentPhilosophy: string[];
  tags: string[];
  envVars: string[];
  primarySource: string;
}

export interface BrowseResult {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  items: V3ObjectCard[];
}

export interface FacetCounts {
  total: number;
  markets: { value: string; count: number }[];
  executionModes: { value: string; count: number }[];
  investmentPhilosophies: { value: string; count: number }[];
  accessTiers: { value: string; count: number }[];
  assetClasses: { value: string; count: number }[];
}

export function visibleV4ObjectWhere(db: DatabaseSync): string {
  const verCols = getV4TableColumns(db, "object_versions");
  const secClause = verCols.has("security_status")
    ? "COALESCE(v.security_status, 'clean') != 'suspicious' AND "
    : "";
  return `${secClause}COALESCE(v.implementation_quality, '') != 'stub_or_mock'`;
}

function hydrateV4CardsByIds(db: DatabaseSync, orderedIds: readonly string[]): V3ObjectCard[] {
  if (orderedIds.length === 0) return [];
  const verCols = getV4TableColumns(db, "object_versions");
  const objCols = getV4TableColumns(db, "objects");
  const hasStars = objCols.has("stars");
  const starsExpr = hasStars ? "o.stars" : "0 AS stars";
  const philExpr = verCols.has("investment_philosophy") ? "v.investment_philosophy" : `'["Neutral"]'`;
  const visibleWhere = visibleV4ObjectWhere(db);
  const secCol = verCols.has("security_status") ? "v.security_status" : "'clean' AS security_status";
  const liveCol = verCols.has("live_trading") ? "v.live_trading" : "'none' AS live_trading";
  const srcCols = new Set(
    (db.prepare("PRAGMA table_info(object_sources)").all() as { name: string }[]).map((c) => c.name),
  );
  const srcStarsExpr = srcCols.has("stars") ? "stars" : "NULL AS stars";
  const CHUNK_SIZE = 500;
  const rows: {
    object_id: string;
    name: string;
    author: string;
    summary: string;
    language: string;
    primary_version_id: string;
    downloads: number;
    installs: number;
    stars: number;
    source_count: number;
    version_count: number;
    last_updated: string;
    skill_id: string;
    version_label: string;
    published_at: string;
    root_dir: string;
    zip_key: string | null;
    markets: string;
    asset_classes: string;
    investment_philosophy: string;
    execution_mode: string;
    data_input: string;
    implementation_quality: string;
    security_status: string;
    live_trading: string;
    access_tier: string;
    credentials: string;
    config_env_vars: string;
  }[] = [];
  const srcByObj = new Map<string, string>();
  const sourcesForStarsByObj = new Map<string, { platform: string; url: string; stars: number | null }[]>();
  const sourcesByObjVer = new Map<
    string,
    { platform: string; url: string; fetched_at: string | null }[]
  >();
  const sourcesByObj = new Map<
    string,
    { platform: string; url: string; fetched_at: string | null }[]
  >();

  for (let i = 0; i < orderedIds.length; i += CHUNK_SIZE) {
    const chunk = orderedIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    const chunkRows = db
      .prepare(
        `SELECT o.object_id, o.name, o.author, o.summary, o.language, o.primary_version_id,
                o.downloads, o.installs, ${starsExpr}, o.source_count, o.version_count, o.last_updated,
                v.skill_id, v.version_label, v.published_at, v.root_dir, v.zip_key,
                v.markets, v.asset_classes, ${philExpr} AS investment_philosophy,
                v.execution_mode, v.data_input, v.implementation_quality, ${secCol}, ${liveCol},
                v.access_tier, v.credentials, v.config_env_vars
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE o.object_id IN (${placeholders})
           AND ${visibleWhere}`,
      )
      .all(...chunk) as typeof rows;
    rows.push(...chunkRows);

    const srcRows = db
      .prepare(
        `SELECT object_id, version_id, platform, url, fetched_at, ${srcStarsExpr} FROM object_sources WHERE object_id IN (${placeholders}) ORDER BY downloads DESC, id ASC`,
      )
      .all(...chunk) as {
        object_id: string;
        version_id: string | null;
        platform: string;
        url: string;
        fetched_at: string | null;
        stars: number | null;
      }[];
    for (const s of srcRows) {
      if (!srcByObj.has(s.object_id)) srcByObj.set(s.object_id, s.platform);
      const list = sourcesForStarsByObj.get(s.object_id) ?? [];
      list.push({ platform: s.platform, url: s.url, stars: s.stars });
      sourcesForStarsByObj.set(s.object_id, list);
      const objSrcs = sourcesByObj.get(s.object_id) ?? [];
      objSrcs.push({ platform: s.platform, url: s.url, fetched_at: s.fetched_at });
      sourcesByObj.set(s.object_id, objSrcs);
      if (s.version_id) {
        const vKey = `${s.object_id}|${s.version_id}`;
        const vSrcs = sourcesByObjVer.get(vKey) ?? [];
        vSrcs.push({ platform: s.platform, url: s.url, fetched_at: s.fetched_at });
        sourcesByObjVer.set(vKey, vSrcs);
      }
    }
  }

  const byId = new Map<string, V3ObjectCard>();
  for (const r of rows) {
    const creds = parseV4Credentials(r.credentials);
    const envVars = [
      ...new Set([
        ...creds.map((c) => c.envVar).filter((x): x is string => typeof x === "string" && x.length > 0),
        ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
      ]),
    ];
    byId.set(r.object_id, {
      objectId: r.object_id,
      primarySkillId: r.skill_id || r.object_id,
      primaryVersionId: r.primary_version_id,
      primaryVersionLabel: r.version_label.trim(),
      name: r.name,
      author: r.author,
      summary: r.summary,
      executionMode: r.execution_mode,
      dataInput: normalizeDataInput(r.data_input),
      accessTier: r.access_tier || "free",
      language: r.language || "en",
      downloads: r.downloads,
      installs: r.installs,
      stars:
        typeof r.stars === "number" && Number.isFinite(r.stars) && r.stars > 0
          ? Math.trunc(r.stars)
          : computeObjectStars(sourcesForStarsByObj.get(r.object_id) ?? []),
      implementationQuality: r.implementation_quality,
      securityStatus: r.security_status,
      liveTrading: r.live_trading,
      sourceCount: r.source_count,
      versionCount: r.version_count,
      groupKind: r.source_count > 1 ? "multi_source" : "single",
      lastUpdated:
        resolveTrustedVersionPublishedAt(
          (r.published_at && r.published_at.trim()) || r.last_updated,
          sourcesByObjVer.get(`${r.object_id}|${r.primary_version_id}`) ??
            sourcesByObj.get(r.object_id) ??
            [],
          r.root_dir,
        ) ?? "",
      hasPackage: Boolean(r.zip_key),
      markets: normalizeV4Markets(parseStringArray(r.markets)),
      assetClasses: parseStringArray(r.asset_classes),
      investmentPhilosophy: parseStringArray(r.investment_philosophy),
      tags: [],
      envVars,
      primarySource: srcByObj.get(r.object_id) ?? "unknown",
    });
  }

  const out: V3ObjectCard[] = [];
  for (const id of orderedIds) {
    const c = byId.get(id);
    if (c) out.push(c);
  }
  return out;
}

export function browseV3Objects(
  db: DatabaseSync,
  filters: SearchFilters & { nameQuery?: string; sort?: "downloads" | "recent" },
  page = 1,
  pageSize = 24,
): BrowseResult {
  const safePage = Math.max(1, page);
  const safeSize = Math.max(1, Math.min(100, pageSize));
  const cutoffMs = updatedSinceCutoffMs(filters.updatedWithin);
  const objCols = getV4TableColumns(db, "objects");
  const hasStars = objCols.has("stars");
  const visibleWhere = visibleV4ObjectWhere(db);
  const popularityOrder = hasStars
    ? "ORDER BY o.downloads DESC, o.stars DESC, o.installs DESC, o.object_id ASC"
    : "ORDER BY o.downloads DESC, o.installs DESC, o.object_id ASC";
  const idRows = db
    .prepare(
      `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE ${visibleWhere} ${popularityOrder}`,
    )
    .all() as { object_id: string }[];
  const allCards = hydrateV4CardsByIds(
    db,
    idRows.map((r) => r.object_id),
  );
  const nameQ = filters.nameQuery?.toLowerCase() ?? "";
  const filtered = allCards.filter((c) => {
    if (cutoffMs !== null && !isAtOrAfterCutoff(c.lastUpdated, cutoffMs)) return false;
    if (filters.executionMode && c.executionMode !== filters.executionMode) return false;
    if (filters.accessTier && c.accessTier !== filters.accessTier) return false;
    if (filters.language && c.language !== filters.language) return false;
    if (nameQ && !c.name.toLowerCase().includes(nameQ) && !c.summary.toLowerCase().includes(nameQ)) return false;
    if (filters.market && !c.markets.includes(filters.market)) return false;
    if (filters.investmentPhilosophy && !c.investmentPhilosophy.includes(filters.investmentPhilosophy)) return false;
    if (filters.assetClass && !c.assetClasses.includes(filters.assetClass)) return false;
    return true;
  });
  if (filters.sort === "recent") {
    filtered.sort((a, b) => {
      const tsCmp = compareIsoTimestampsDesc(a.lastUpdated, b.lastUpdated);
      if (tsCmp !== 0) return tsCmp;
      if (a.downloads !== b.downloads) return b.downloads - a.downloads;
      if (a.stars !== b.stars) return b.stars - a.stars;
      if (a.installs !== b.installs) return b.installs - a.installs;
      return a.objectId.localeCompare(b.objectId);
    });
  }
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const offset = (safePage - 1) * safeSize;
  return {
    total,
    page: safePage,
    pageSize: safeSize,
    totalPages,
    items: filtered.slice(offset, offset + safeSize),
  };
}

export function countVisibleV4Objects(db: DatabaseSync): number {
  const visibleWhere = visibleV4ObjectWhere(db);
  return (
    db
      .prepare(
        `SELECT count(*) AS c
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE ${visibleWhere}`,
      )
      .get() as { c: number }
  ).c;
}

export function hydrateV3CardsByIds(db: DatabaseSync, orderedIds: readonly string[]): V3ObjectCard[] {
  return hydrateV4CardsByIds(db, orderedIds);
}

export function getV3Facets(db: DatabaseSync): FacetCounts {
  const visibleWhere = visibleV4ObjectWhere(db);
  const allIds = (
    db
      .prepare(
        `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE ${visibleWhere}`,
      )
      .all() as { object_id: string }[]
  ).map((r) => r.object_id);
  const cards = hydrateV4CardsByIds(db, allIds);
  const countMap = (values: Iterable<string>): { value: string; count: number }[] => {
    const m = new Map<string, number>();
    for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
    return [...m.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  return {
    total: cards.length,
    markets: countMap(cards.flatMap((c) => c.markets)),
    executionModes: countMap(cards.map((c) => c.executionMode).filter(Boolean)),
    investmentPhilosophies: countMap(cards.flatMap((c) => c.investmentPhilosophy)),
    accessTiers: countMap(cards.map((c) => c.accessTier)),
    assetClasses: countMap(cards.flatMap((c) => c.assetClasses)),
  };
}

export function loadV3SearchDocuments(db: DatabaseSync): SearchDocumentSummary[] {
  return loadV4SearchDocuments(db);
}
