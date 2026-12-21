import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  tokenizeForFts,
  updatedSinceCutoffIso,
  type SearchDocumentSummary,
  type SearchFilters,
} from "./search-engine.js";
import {
  filterUserFacingConfigEnvVars,
  normalizeDataInput,
  normalizeDataProviders,
  normalizeImplQuality,
  SKILL_CARD_ACCESS_TIERS,
  SKILL_CARD_DATA_INPUTS,
  SKILL_CARD_MODES,
  SKILL_CARD_SECURITY_STATUSES,
} from "./skill-card.js";
import {
  computeObjectStars,
  deriveLegacyAuthTier,
  deriveLegacyContentType,
  getV4TableColumns,
  isV4CleanDb,
  loadV4SearchDocuments,
  normalizeV4Markets,
  parseStringArray,
  parseV4Credentials,
} from "./schema-v4.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_V3_DB_PATH = path.join(MODULE_ROOT, "data/corpus/skills-v3.db");
export const DEMO_DB_PATH = path.join(MODULE_ROOT, "data/demo/skills-demo.db");

export function resolveV3DbPath(): string {
  const override = process.env.SKILLS_DB_PATH?.trim() || process.env.SKILLS_V3_DB_PATH?.trim();
  if (override) return path.resolve(override);
  if (fs.existsSync(DEFAULT_V3_DB_PATH)) return DEFAULT_V3_DB_PATH;
  if (fs.existsSync(DEMO_DB_PATH)) return DEMO_DB_PATH;
  return DEFAULT_V3_DB_PATH;
}

export function initV3Schema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS objects (
      object_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      primary_version_id TEXT NOT NULL,
      group_kind TEXT NOT NULL DEFAULT 'single',
      content_type TEXT NOT NULL,
      auth_tier TEXT NOT NULL,
      cost_status TEXT NOT NULL DEFAULT 'unknown',
      access_pricing TEXT NOT NULL DEFAULT 'free',
      verification_level TEXT NOT NULL DEFAULT 'code-inspected',
      language TEXT NOT NULL DEFAULT 'en',
      quality_score REAL NOT NULL DEFAULT 0,
      downloads INTEGER NOT NULL DEFAULT 0,
      installs INTEGER NOT NULL DEFAULT 0,
      source_count INTEGER NOT NULL DEFAULT 0,
      version_count INTEGER NOT NULL DEFAULT 1,
      first_seen TEXT NOT NULL DEFAULT '',
      last_updated TEXT NOT NULL DEFAULT '',
      links_json TEXT NOT NULL DEFAULT '[]',
      decision_meta_json TEXT NOT NULL DEFAULT '{}',
      embedding BLOB NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_objects_dl ON objects(downloads DESC, installs DESC);
    CREATE INDEX IF NOT EXISTS idx_objects_ct_dl ON objects(content_type, downloads DESC);
    CREATE INDEX IF NOT EXISTS idx_objects_auth_dl ON objects(auth_tier, downloads DESC);

    CREATE TABLE IF NOT EXISTS object_facets (
      object_id TEXT NOT NULL,
      facet_type TEXT NOT NULL,
      value TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      PRIMARY KEY (object_id, facet_type, value),
      FOREIGN KEY (object_id) REFERENCES objects(object_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_facets_lookup ON object_facets(facet_type, value, object_id);

    CREATE TABLE IF NOT EXISTS object_versions (
      version_id TEXT PRIMARY KEY,
      object_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      version_label TEXT NOT NULL DEFAULT '',
      label_source TEXT NOT NULL DEFAULT '',
      published_at TEXT NOT NULL DEFAULT '',
      selection_reason TEXT NOT NULL DEFAULT '',
      is_primary INTEGER NOT NULL DEFAULT 0,
      downloads INTEGER NOT NULL DEFAULT 0,
      skill_md TEXT NOT NULL DEFAULT '',
      entry_path TEXT,
      root_dir TEXT NOT NULL DEFAULT '',
      file_tree_json TEXT NOT NULL DEFAULT '[]',
      fingerprint_json TEXT NOT NULL DEFAULT '{}',
      zip_key TEXT,
      package_sha256 TEXT,
      clean_package_sha256 TEXT,
      skill_md_sha256 TEXT,
      frontmatter_name TEXT,
      access_profile_json TEXT,
      static_facts_json TEXT,
      llm_semantics_json TEXT,
      skill_card_json TEXT,
      FOREIGN KEY (object_id) REFERENCES objects(object_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_versions_object ON object_versions(object_id, is_primary DESC, downloads DESC);
    CREATE INDEX IF NOT EXISTS idx_versions_skill ON object_versions(skill_id);

    CREATE TABLE IF NOT EXISTS object_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      object_id TEXT NOT NULL,
      version_id TEXT,
      platform TEXT NOT NULL,
      url TEXT NOT NULL,
      raw_id TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      downloads INTEGER NOT NULL DEFAULT 0,
      stars INTEGER,
      forks INTEGER,
      license TEXT,
      safety_json TEXT,
      ai_eval_json TEXT,
      fetched_at TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (object_id) REFERENCES objects(object_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sources_object ON object_sources(object_id);

    CREATE TABLE IF NOT EXISTS legacy_id_map (
      skill_id TEXT PRIMARY KEY,
      object_id TEXT NOT NULL,
      version_id TEXT,
      origin TEXT NOT NULL DEFAULT 'canonical'
    );

    CREATE INDEX IF NOT EXISTS idx_legacy_obj ON legacy_id_map(object_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS objects_fts USING fts5(
      object_id UNINDEXED,
      name,
      summary,
      tags,
      env_vars,
      skill_md,
      tokenize = 'unicode61 tokenchars ''_'''
    );

    CREATE TABLE IF NOT EXISTS excluded_fingerprints (
      fingerprint TEXT PRIMARY KEY,
      object_id TEXT,
      skill_id TEXT,
      name TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      is_investment_prob REAL,
      is_substantive_prob REAL,
      excluded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_excluded_url ON excluded_fingerprints(source_url);

    CREATE TABLE IF NOT EXISTS update_reports (
      run_date TEXT PRIMARY KEY,
      generated_at TEXT NOT NULL,
      report_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const objCols = new Set(
    (db.prepare("PRAGMA table_info(objects)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!objCols.has("access_pricing")) {
    db.exec("ALTER TABLE objects ADD COLUMN access_pricing TEXT NOT NULL DEFAULT 'free'");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_objects_pricing_dl ON objects(access_pricing, downloads DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_objects_updated_dl ON objects(last_updated DESC, downloads DESC)");

  const cols = new Set(
    (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("clean_package_sha256")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN clean_package_sha256 TEXT");
  }
  if (!cols.has("frontmatter_name")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN frontmatter_name TEXT");
  }
  if (!cols.has("static_facts_json")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN static_facts_json TEXT");
  }
  if (!cols.has("llm_semantics_json")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN llm_semantics_json TEXT");
  }
  if (!cols.has("skill_card_json")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN skill_card_json TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_versions_clean_sha ON object_versions(clean_package_sha256)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_versions_fm_name ON object_versions(frontmatter_name)");
}

export function openV3Db(dbPath = resolveV3DbPath(), readOnly = false): DatabaseSync {
  if (!readOnly) {
    if (fs.existsSync(dbPath)) {
      const probe = new DatabaseSync(dbPath, { readOnly: true });
      let isV4 = false;
      try {
        const hasMeta = Boolean(
          probe.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get(),
        );
        if (hasMeta) {
          const row = probe
            .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
            .get() as { value?: string } | undefined;
          isV4 = row?.value === "v4-clean";
        }
      } finally {
        probe.close();
      }
      if (isV4) {
        throw new Error(`Refusing to open Clean-Slate v4 database with legacy openV3Db in write mode: ${dbPath}`);
      }
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { readOnly });
  if (!readOnly) {
    initV3Schema(db);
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
  contentType: string;
  authTier: string;
  costStatus: string;
  accessTier: string;
  language: string;
  qualityScore: number;
  downloads: number;
  installs: number;
  stars?: number;
  executionMode?: string;
  dataInput?: string;
  implementationQuality?: string;
  securityStatus?: string;
  liveTrading?: string;
  sourceCount: number;
  versionCount: number;
  groupKind: string;
  lastUpdated: string;
  hasPackage: boolean;
  markets: string[];
  assetClasses: string[];
  families: string[];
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
  contentTypes: { value: string; count: number }[];
  executionModes?: { value: string; count: number }[];
  families: { value: string; count: number }[];
  authTiers: { value: string; count: number }[];
  accessTiers: { value: string; count: number }[];
  assetClasses: { value: string; count: number }[];
}

function hydrateCards(db: DatabaseSync, rows: Record<string, unknown>[]): V3ObjectCard[] {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => String(r.object_id));
  const placeholders = ids.map(() => "?").join(",");

  const facetRows = db
    .prepare(
      `SELECT object_id, facet_type, value FROM object_facets WHERE object_id IN (${placeholders})`,
    )
    .all(...ids) as { object_id: string; facet_type: string; value: string }[];

  const facetsByObj = new Map<string, Map<string, string[]>>();
  for (const f of facetRows) {
    let byType = facetsByObj.get(f.object_id);
    if (!byType) {
      byType = new Map<string, string[]>();
      facetsByObj.set(f.object_id, byType);
    }
    const arr = byType.get(f.facet_type) ?? [];
    arr.push(f.value);
    byType.set(f.facet_type, arr);
  }

  const verRows = db
    .prepare(
      `SELECT object_id, skill_id, version_label, published_at, zip_key FROM object_versions WHERE is_primary = 1 AND object_id IN (${placeholders})`,
    )
    .all(...ids) as {
      object_id: string;
      skill_id: string;
      version_label: string | null;
      published_at: string | null;
      zip_key: string | null;
    }[];
  const verByObj = new Map(verRows.map((v) => [v.object_id, v]));

  const srcRows = db
    .prepare(
      `SELECT object_id, platform FROM object_sources WHERE object_id IN (${placeholders}) ORDER BY downloads DESC, id ASC`,
    )
    .all(...ids) as { object_id: string; platform: string }[];
  const srcByObj = new Map<string, string>();
  for (const s of srcRows) {
    if (!srcByObj.has(s.object_id)) srcByObj.set(s.object_id, s.platform);
  }

  return rows.map((r) => {
    const objectId = String(r.object_id);
    const byType = facetsByObj.get(objectId);
    const ver = verByObj.get(objectId);
    return {
      objectId,
      primarySkillId: ver?.skill_id ?? objectId,
      primaryVersionId: String(r.primary_version_id),
      primaryVersionLabel: ver?.version_label?.trim() ?? "",
      name: String(r.name),
      author: String(r.author),
      summary: String(r.summary),
      contentType: String(r.content_type),
      authTier: String(r.auth_tier),
      costStatus: String(r.cost_status),
      accessTier: typeof r.access_pricing === "string" && r.access_pricing ? r.access_pricing : "free",
      language: typeof r.language === "string" && r.language ? r.language : "en",
      qualityScore: Number(r.quality_score),
      downloads: Number(r.downloads),
      installs: Number(r.installs),
      sourceCount: Number(r.source_count),
      versionCount: Number(r.version_count),
      groupKind: String(r.group_kind),
      lastUpdated: (ver?.published_at && ver.published_at.trim()) || String(r.last_updated),
      hasPackage: Boolean(ver?.zip_key),
      markets: byType?.get("market") ?? [],
      assetClasses: byType?.get("asset_class") ?? [],
      families: byType?.get("family") ?? [],
      tags: byType?.get("tag") ?? [],
      envVars: byType?.get("env_var") ?? [],
      primarySource: srcByObj.get(objectId) ?? "unknown",
    };
  });
}

export const V3_PUBLIC_VISIBLE_SQL = `NOT EXISTS (
  SELECT 1 FROM object_versions pv
  WHERE pv.version_id = o.primary_version_id
    AND pv.skill_card_json IS NOT NULL
    AND json_valid(pv.skill_card_json) = 1
    AND (
      json_extract(pv.skill_card_json, '$.completeness.securityStatus') = 'suspicious'
      OR json_extract(pv.skill_card_json, '$.completeness.implementationQuality') = 'stub_or_mock'
    )
)`;

export function getV3PublicVisibleClause(db: DatabaseSync): string {
  const cols = getV4TableColumns(db, "object_versions");
  return cols.has("skill_card_json") ? V3_PUBLIC_VISIBLE_SQL : "1 = 1";
}

function hydrateV4CardsByIds(db: DatabaseSync, orderedIds: readonly string[]): V3ObjectCard[] {
  if (orderedIds.length === 0) return [];
  const verCols = getV4TableColumns(db, "object_versions");
  const objCols = getV4TableColumns(db, "objects");
  const hasStars = objCols.has("stars");
  const starsExpr = hasStars ? "o.stars" : "0 AS stars";
  const philExpr = verCols.has("investment_philosophy")
    ? "v.investment_philosophy"
    : verCols.has("invest_families")
      ? "v.invest_families"
      : `'["Neutral"]'`;
  const secGuard = verCols.has("security_status") ? "AND v.security_status != 'suspicious'" : "";
  const secCol = verCols.has("security_status") ? "v.security_status" : "'clean' AS security_status";
  const liveCol = verCols.has("live_trading") ? "v.live_trading" : "'unverified' AS live_trading";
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
  const hasSrcStars = (db.prepare("PRAGMA table_info(object_sources)").all() as { name: string }[]).some(
    (c) => c.name === "stars",
  );
  const srcStarsExpr = hasSrcStars ? "stars" : "NULL AS stars";

  for (let i = 0; i < orderedIds.length; i += CHUNK_SIZE) {
    const chunk = orderedIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(",");
    const chunkRows = db
      .prepare(
        `SELECT o.object_id, o.name, o.author, o.summary, o.language, o.primary_version_id,
                o.downloads, o.installs, ${starsExpr}, o.source_count, o.version_count, o.last_updated,
                v.skill_id, v.version_label, v.published_at, v.zip_key,
                v.markets, v.asset_classes, ${philExpr} AS investment_philosophy,
                v.execution_mode, v.data_input, v.implementation_quality, ${secCol}, ${liveCol},
                v.access_tier, v.credentials, v.config_env_vars
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE o.object_id IN (${placeholders})
           ${secGuard}
           AND v.implementation_quality != 'stub_or_mock'`,
      )
      .all(...chunk) as typeof rows;
    rows.push(...chunkRows);

    const srcRows = db
      .prepare(
        `SELECT object_id, platform, url, ${srcStarsExpr} FROM object_sources WHERE object_id IN (${placeholders}) ORDER BY downloads DESC, id ASC`,
      )
      .all(...chunk) as { object_id: string; platform: string; url: string; stars: number | null }[];
    for (const s of srcRows) {
      if (!srcByObj.has(s.object_id)) srcByObj.set(s.object_id, s.platform);
      const list = sourcesForStarsByObj.get(s.object_id) ?? [];
      list.push({ platform: s.platform, url: s.url, stars: s.stars });
      sourcesForStarsByObj.set(s.object_id, list);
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
      contentType: deriveLegacyContentType(r.execution_mode),
      authTier: deriveLegacyAuthTier(r.access_tier, creds),
      costStatus: "unknown",
      accessTier: r.access_tier || "free",
      language: r.language || "en",
      qualityScore: 0,
      downloads: r.downloads,
      installs: r.installs,
      stars:
        typeof r.stars === "number" && Number.isFinite(r.stars) && r.stars > 0
          ? Math.trunc(r.stars)
          : computeObjectStars(sourcesForStarsByObj.get(r.object_id) ?? []),
      executionMode: r.execution_mode,
      dataInput: normalizeDataInput(r.data_input),
      implementationQuality: r.implementation_quality,
      securityStatus: r.security_status,
      liveTrading: r.live_trading,
      sourceCount: r.source_count,
      versionCount: r.version_count,
      groupKind: r.source_count > 1 ? "multi_source" : "single",
      lastUpdated: (r.published_at && r.published_at.trim()) || r.last_updated,
      hasPackage: Boolean(r.zip_key),
      markets: normalizeV4Markets(parseStringArray(r.markets)),
      assetClasses: parseStringArray(r.asset_classes),
      families: parseStringArray(r.investment_philosophy),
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
  filters: SearchFilters & { nameQuery?: string; sort?: "downloads" | "quality" | "recent" },
  page = 1,
  pageSize = 24,
): BrowseResult {
  const safePage = Math.max(1, page);
  const safeSize = Math.max(1, Math.min(100, pageSize));
  if (isV4CleanDb(db)) {
    const cutoffIso = updatedSinceCutoffIso(filters.updatedWithin);
    const objCols = getV4TableColumns(db, "objects");
    const verCols = getV4TableColumns(db, "object_versions");
    const hasStars = objCols.has("stars");
    const secClause = verCols.has("security_status") ? "v.security_status != 'suspicious' AND " : "";
    const popularityOrder = hasStars
      ? "ORDER BY o.downloads DESC, o.stars DESC, o.installs DESC, o.object_id ASC"
      : "ORDER BY o.downloads DESC, o.installs DESC, o.object_id ASC";
    const idRows = (
      cutoffIso
        ? db
            .prepare(
              filters.sort === "recent"
                ? `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE o.last_updated >= ? AND ${secClause}v.implementation_quality != 'stub_or_mock' ORDER BY o.last_updated DESC, o.downloads DESC, o.object_id ASC`
                : `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE o.last_updated >= ? AND ${secClause}v.implementation_quality != 'stub_or_mock' ${popularityOrder}`,
            )
            .all(cutoffIso)
        : db
            .prepare(
              filters.sort === "recent"
                ? `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE ${secClause}v.implementation_quality != 'stub_or_mock' ORDER BY o.last_updated DESC, o.downloads DESC, o.object_id ASC`
                : `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE ${secClause}v.implementation_quality != 'stub_or_mock' ${popularityOrder}`,
            )
            .all()
    ) as { object_id: string }[];
    const allCards = hydrateV4CardsByIds(
      db,
      idRows.map((r) => r.object_id),
    );
    const nameQ = filters.nameQuery?.toLowerCase() ?? "";
    const filtered = allCards.filter((c) => {
      if (filters.executionMode && c.executionMode !== filters.executionMode) return false;
      if (filters.contentType && c.contentType !== filters.contentType) return false;
      if (filters.authTier && c.authTier !== filters.authTier) return false;
      if (filters.accessTier && c.accessTier !== filters.accessTier) return false;
      if (filters.language && c.language !== filters.language) return false;
      if (nameQ && !c.name.toLowerCase().includes(nameQ) && !c.summary.toLowerCase().includes(nameQ)) return false;
      if (filters.market && !c.markets.includes(filters.market)) return false;
      if (filters.family && !c.families.includes(filters.family)) return false;
      if (filters.assetClass && !c.assetClasses.includes(filters.assetClass)) return false;
      return true;
    });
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
  const clauses: string[] = [getV3PublicVisibleClause(db)];
  const params: (string | number)[] = [];

  if (filters.executionMode) {
    const mappedLegacy =
      filters.executionMode === "runnable_script"
        ? "tool"
        : filters.executionMode === "methodology_guide"
          ? "knowledge"
          : filters.executionMode === "api_or_cli_guide"
            ? "hybrid"
            : filters.executionMode;
    clauses.push("o.content_type = ?");
    params.push(mappedLegacy);
  } else if (filters.contentType) {
    clauses.push("o.content_type = ?");
    params.push(filters.contentType);
  }
  if (filters.authTier) {
    clauses.push("o.auth_tier = ?");
    params.push(filters.authTier);
  }
  if (filters.accessTier) {
    clauses.push("o.access_pricing = ?");
    params.push(filters.accessTier);
  }
  if (filters.language) {
    clauses.push("o.language = ?");
    params.push(filters.language);
  }
  const cutoffIso = updatedSinceCutoffIso(filters.updatedWithin);
  if (cutoffIso) {
    clauses.push("o.last_updated >= ?");
    params.push(cutoffIso);
  }
  if (filters.nameQuery) {
    clauses.push("(LOWER(o.name) LIKE ? OR LOWER(o.summary) LIKE ?)");
    const like = `%${filters.nameQuery.toLowerCase()}%`;
    params.push(like, like);
  }
  const addFacet = (facetType: string, value: string | undefined): void => {
    if (!value) return;
    clauses.push(
      `EXISTS (SELECT 1 FROM object_facets f WHERE f.object_id = o.object_id AND f.facet_type = ? AND f.value = ?)`,
    );
    params.push(facetType, value);
  };
  addFacet("market", filters.market);
  addFacet("family", filters.family);
  addFacet("asset_class", filters.assetClass);

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const orderSql =
    filters.sort === "quality"
      ? "ORDER BY o.quality_score DESC, o.downloads DESC"
      : filters.sort === "recent"
        ? "ORDER BY o.last_updated DESC, o.downloads DESC"
        : "ORDER BY o.downloads DESC, o.installs DESC, o.object_id ASC";

  const countRow = db
    .prepare(`SELECT count(*) AS total FROM objects o ${whereSql}`)
    .get(...params) as { total: number };
  const total = countRow.total;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const offset = (safePage - 1) * safeSize;

  const rows = db
    .prepare(
      `SELECT o.object_id, o.name, o.author, o.summary, o.primary_version_id, o.group_kind,
              o.content_type, o.auth_tier, o.cost_status, o.access_pricing, o.language, o.quality_score,
              o.downloads, o.installs, o.source_count, o.version_count, o.last_updated
       FROM objects o
       ${whereSql}
       ${orderSql}
       LIMIT ? OFFSET ?`,
    )
    .all(...params, safeSize, offset) as Record<string, unknown>[];

  return {
    total,
    page: safePage,
    pageSize: safeSize,
    totalPages,
    items: hydrateCards(db, rows),
  };
}

export function hydrateV3CardsByIds(db: DatabaseSync, orderedIds: readonly string[]): V3ObjectCard[] {
  if (orderedIds.length === 0) return [];
  if (isV4CleanDb(db)) return hydrateV4CardsByIds(db, orderedIds);
  const visibleSql = getV3PublicVisibleClause(db);
  const placeholders = orderedIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT o.object_id, o.name, o.author, o.summary, o.primary_version_id, o.group_kind,
              o.content_type, o.auth_tier, o.cost_status, o.access_pricing, o.language, o.quality_score,
              o.downloads, o.installs, o.source_count, o.version_count, o.last_updated
       FROM objects o
       WHERE o.object_id IN (${placeholders}) AND ${visibleSql}`,
    )
    .all(...orderedIds) as Record<string, unknown>[];
  const cards = hydrateCards(db, rows);
  const byId = new Map(cards.map((c) => [c.objectId, c]));
  const out: V3ObjectCard[] = [];
  for (const id of orderedIds) {
    const c = byId.get(id);
    if (c) out.push(c);
  }
  return out;
}

export function getV3Facets(db: DatabaseSync): FacetCounts {
  if (isV4CleanDb(db)) {
    const verCols = getV4TableColumns(db, "object_versions");
    const secClause = verCols.has("security_status") ? "v.security_status != 'suspicious' AND " : "";
    const allIds = (
      db
        .prepare(
          `SELECT o.object_id FROM objects o JOIN object_versions v ON v.version_id = o.primary_version_id WHERE ${secClause}v.implementation_quality != 'stub_or_mock'`,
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
      contentTypes: countMap(cards.map((c) => c.contentType)),
      executionModes: countMap(cards.map((c) => c.executionMode).filter((x): x is string => Boolean(x))),
      families: countMap(cards.flatMap((c) => c.families)),
      authTiers: countMap(cards.map((c) => c.authTier)),
      accessTiers: countMap(cards.map((c) => c.accessTier)),
      assetClasses: countMap(cards.flatMap((c) => c.assetClasses)),
    };
  }
  const visibleSql = getV3PublicVisibleClause(db);
  const totalRow = db.prepare(`SELECT count(*) AS c FROM objects o WHERE ${visibleSql}`).get() as { c: number };
  const groupFacet = (facetType: string): { value: string; count: number }[] =>
    db
      .prepare(
        `SELECT f.value, count(*) AS count
         FROM object_facets f
         JOIN objects o ON o.object_id = f.object_id
         WHERE f.facet_type = ? AND ${visibleSql}
         GROUP BY f.value
         ORDER BY count DESC`,
      )
      .all(facetType) as { value: string; count: number }[];
  const groupCol = (col: "content_type" | "auth_tier" | "access_pricing"): { value: string; count: number }[] =>
    db
      .prepare(`SELECT o.${col} AS value, count(*) AS count FROM objects o WHERE ${visibleSql} GROUP BY o.${col} ORDER BY count DESC`)
      .all() as { value: string; count: number }[];

  return {
    total: totalRow.c,
    markets: groupFacet("market"),
    contentTypes: groupCol("content_type"),
    families: groupFacet("family"),
    authTiers: groupCol("auth_tier"),
    accessTiers: groupCol("access_pricing"),
    assetClasses: groupFacet("asset_class"),
  };
}

const ALLOWED_CARD_MODES = new Set<string>(SKILL_CARD_MODES);
const ALLOWED_CARD_DATA_INPUTS = new Set<string>(SKILL_CARD_DATA_INPUTS);
const ALLOWED_CARD_ACCESS_TIERS = new Set<string>(SKILL_CARD_ACCESS_TIERS);
const ALLOWED_CARD_SECURITY_STATUSES = new Set<string>(SKILL_CARD_SECURITY_STATUSES);

function sanitizeCardSignalText(raw: string, maxLen: number): string {
  return raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function parseCardSearchSignals(raw: string | null | undefined): {
  cardMode?: string;
  cardDataInput?: string;
  scriptsCount?: number;
  securityStatus?: string;
  implementationQuality?: string;
  cardCapabilities?: string[];
  cardLimitations?: string[];
  dataProviders?: string[];
  accessTier?: string;
} {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as {
      purpose?: {
        executionMode?: unknown;
        mode?: unknown;
        dataInput?: unknown;
        capabilities?: unknown;
        limitations?: unknown;
      };
      completeness?: {
        scriptsCount?: unknown;
        securityStatus?: unknown;
        implementationQuality?: unknown;
        docCodeDriftDetected?: unknown;
      };
      domain?: {
        finance?: {
          dataProviders?: unknown;
        };
      };
      runtime?: {
        accessTier?: unknown;
      };
    };
    const out: {
      cardMode?: string;
      cardDataInput?: string;
      scriptsCount?: number;
      securityStatus?: string;
      implementationQuality?: string;
      cardCapabilities?: string[];
      cardLimitations?: string[];
      dataProviders?: string[];
      accessTier?: string;
    } = {};
    const rawMode = typeof parsed.purpose?.executionMode === "string"
      ? parsed.purpose.executionMode.trim()
      : typeof parsed.purpose?.mode === "string"
        ? parsed.purpose.mode.trim()
        : "";
    if (rawMode && ALLOWED_CARD_MODES.has(rawMode)) {
      out.cardMode = rawMode;
    }
    if (typeof parsed.purpose?.dataInput === "string") {
      const normInput = normalizeDataInput(parsed.purpose.dataInput.trim());
      if (ALLOWED_CARD_DATA_INPUTS.has(normInput)) {
        out.cardDataInput = normInput;
      }
    }
    if (typeof parsed.completeness?.scriptsCount === "number" && Number.isFinite(parsed.completeness.scriptsCount) && parsed.completeness.scriptsCount >= 0) {
      out.scriptsCount = Math.trunc(parsed.completeness.scriptsCount);
    }
    if (
      typeof parsed.completeness?.securityStatus === "string" &&
      ALLOWED_CARD_SECURITY_STATUSES.has(parsed.completeness.securityStatus.trim())
    ) {
      out.securityStatus = parsed.completeness.securityStatus.trim();
    }
    if (typeof parsed.completeness?.implementationQuality === "string") {
      out.implementationQuality = normalizeImplQuality(
        parsed.completeness.implementationQuality.trim(),
        parsed.completeness.docCodeDriftDetected === true,
      );
    }
    if (Array.isArray(parsed.purpose?.capabilities)) {
      const caps = parsed.purpose.capabilities
        .filter((item): item is string => typeof item === "string")
        .map((item) => sanitizeCardSignalText(item, 80))
        .filter((item) => item.length > 0)
        .slice(0, 3);
      if (caps.length > 0) out.cardCapabilities = caps;
    }
    if (Array.isArray(parsed.purpose?.limitations)) {
      const lims = parsed.purpose.limitations
        .filter((item): item is string => typeof item === "string")
        .map((item) => sanitizeCardSignalText(item, 80))
        .filter((item) => item.length > 0)
        .slice(0, 2);
      if (lims.length > 0) out.cardLimitations = lims;
    }
    if (Array.isArray(parsed.domain?.finance?.dataProviders)) {
      const providers = normalizeDataProviders(
        parsed.domain.finance.dataProviders
          .filter((item): item is string => typeof item === "string")
          .map((item) => sanitizeCardSignalText(item, 40))
          .filter((item) => item.length > 0),
      ).slice(0, 6);
      if (providers.length > 0) out.dataProviders = providers;
    }
    if (typeof parsed.runtime?.accessTier === "string" && ALLOWED_CARD_ACCESS_TIERS.has(parsed.runtime.accessTier.trim())) {
      out.accessTier = parsed.runtime.accessTier.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function loadV3SearchDocuments(db: DatabaseSync): SearchDocumentSummary[] {
  if (isV4CleanDb(db)) return loadV4SearchDocuments(db);
  const versionCols = (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name);
  const objectCols = (db.prepare("PRAGMA table_info(objects)").all() as { name: string }[]).map((c) => c.name);
  const cardColExpr = versionCols.includes("skill_card_json") ? "v.skill_card_json" : "NULL AS skill_card_json";
  const starsColExpr = objectCols.includes("stars") ? "o.stars" : "0 AS stars";

  const rows = db
    .prepare(
      `SELECT o.object_id, o.name, o.summary, o.content_type, o.auth_tier, o.access_pricing, o.language, o.downloads, ${starsColExpr}, o.embedding,
              COALESCE(v.skill_md, '') AS skill_md,
              ${cardColExpr}
       FROM objects o
       LEFT JOIN object_versions v ON v.version_id = o.primary_version_id`,
    )
    .all() as {
      object_id: string;
      name: string;
      summary: string;
      content_type: string;
      auth_tier: string;
      access_pricing: string;
      language: string;
      downloads: number;
      stars: number;
      embedding: Uint8Array;
      skill_md: string;
      skill_card_json: string | null;
    }[];

  const facetRows = db
    .prepare(
      `SELECT object_id, facet_type, value FROM object_facets WHERE facet_type IN ('market', 'asset_class', 'tag', 'env_var')`,
    )
    .all() as { object_id: string; facet_type: string; value: string }[];

  const marketsByObj = new Map<string, string[]>();
  const assetsByObj = new Map<string, string[]>();
  const tagsByObj = new Map<string, string[]>();
  const envByObj = new Map<string, string[]>();
  for (const f of facetRows) {
    const target =
      f.facet_type === "market"
        ? marketsByObj
        : f.facet_type === "asset_class"
          ? assetsByObj
          : f.facet_type === "tag"
            ? tagsByObj
            : envByObj;
    const arr = target.get(f.object_id) ?? [];
    arr.push(f.value);
    target.set(f.object_id, arr);
  }

  const legacySrcStarsByObj = new Map<string, { platform: string; url: string; stars: number | null }[]>();
  if (!objectCols.includes("stars")) {
    try {
      const sRows = db
        .prepare("SELECT object_id, platform, url, stars FROM object_sources")
        .all() as { object_id: string; platform: string; url: string; stars: number | null }[];
      for (const s of sRows) {
        const list = legacySrcStarsByObj.get(s.object_id) ?? [];
        list.push({ platform: s.platform, url: s.url, stars: s.stars });
        legacySrcStarsByObj.set(s.object_id, list);
      }
    } catch {
    }
  }
  return rows.map((r) => {
    const cardSignals = parseCardSearchSignals(r.skill_card_json);
    const resolvedStars =
      typeof r.stars === "number" && Number.isFinite(r.stars) && r.stars > 0
        ? Math.trunc(r.stars)
        : computeObjectStars(legacySrcStarsByObj.get(r.object_id) ?? []);
    return {
      objectId: r.object_id,
      name: r.name,
      summary: r.summary,
      contentType: r.content_type,
      authTier: r.auth_tier,
      accessTier: cardSignals.accessTier ?? r.access_pricing,
      language: r.language,
      cardMode: cardSignals.cardMode,
      cardDataInput: cardSignals.cardDataInput,
      scriptsCount: cardSignals.scriptsCount,
      securityStatus: cardSignals.securityStatus,
      implementationQuality: cardSignals.implementationQuality,
      cardCapabilities: cardSignals.cardCapabilities,
      cardLimitations: cardSignals.cardLimitations,
      markets: marketsByObj.get(r.object_id) ?? [],
      assetClasses: assetsByObj.get(r.object_id) ?? [],
      dataProviders: cardSignals.dataProviders,
      tags: tagsByObj.get(r.object_id) ?? [],
      envVars: envByObj.get(r.object_id) ?? [],
      downloads: r.downloads,
      stars: resolvedStars,
      skillMdHead: r.skill_md.slice(0, 500),
      embedding: r.embedding,
    };
  });
}

const MAX_FTS_SKILL_MD_CHARS = 6_000;

export function upsertFtsRow(
  db: DatabaseSync,
  doc: { objectId: string; name: string; summary: string; tags: readonly string[]; envVars: readonly string[]; skillMd: string },
): void {
  db.prepare("DELETE FROM objects_fts WHERE object_id = ?").run(doc.objectId);
  db.prepare("INSERT INTO objects_fts VALUES (?, ?, ?, ?, ?, ?)").run(
    doc.objectId,
    tokenizeForFts(doc.name),
    tokenizeForFts(doc.summary),
    tokenizeForFts(doc.tags.join(" ")),
    doc.envVars.join(" "),
    tokenizeForFts(doc.skillMd.slice(0, MAX_FTS_SKILL_MD_CHARS)),
  );
}
