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
  accessPricing: string;
  language: string;
  qualityScore: number;
  downloads: number;
  installs: number;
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
  families: { value: string; count: number }[];
  authTiers: { value: string; count: number }[];
  accessPricings: { value: string; count: number }[];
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
      accessPricing: typeof r.access_pricing === "string" && r.access_pricing ? r.access_pricing : "free",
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

export function browseV3Objects(
  db: DatabaseSync,
  filters: SearchFilters & { nameQuery?: string; sort?: "downloads" | "quality" | "recent" },
  page = 1,
  pageSize = 24,
): BrowseResult {
  const safePage = Math.max(1, page);
  const safeSize = Math.max(1, Math.min(100, pageSize));
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (filters.contentType) {
    clauses.push("o.content_type = ?");
    params.push(filters.contentType);
  }
  if (filters.authTier) {
    clauses.push("o.auth_tier = ?");
    params.push(filters.authTier);
  }
  if (filters.accessPricing) {
    clauses.push("o.access_pricing = ?");
    params.push(filters.accessPricing);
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
  const placeholders = orderedIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT o.object_id, o.name, o.author, o.summary, o.primary_version_id, o.group_kind,
              o.content_type, o.auth_tier, o.cost_status, o.access_pricing, o.language, o.quality_score,
              o.downloads, o.installs, o.source_count, o.version_count, o.last_updated
       FROM objects o
       WHERE o.object_id IN (${placeholders})`,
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
  const totalRow = db.prepare("SELECT count(*) AS c FROM objects").get() as { c: number };
  const groupFacet = (facetType: string): { value: string; count: number }[] =>
    db
      .prepare(
        `SELECT value, count(*) AS count FROM object_facets WHERE facet_type = ? GROUP BY value ORDER BY count DESC`,
      )
      .all(facetType) as { value: string; count: number }[];
  const groupCol = (col: "content_type" | "auth_tier" | "access_pricing"): { value: string; count: number }[] =>
    db
      .prepare(`SELECT ${col} AS value, count(*) AS count FROM objects GROUP BY ${col} ORDER BY count DESC`)
      .all() as { value: string; count: number }[];

  return {
    total: totalRow.c,
    markets: groupFacet("market"),
    contentTypes: groupCol("content_type"),
    families: groupFacet("family"),
    authTiers: groupCol("auth_tier"),
    accessPricings: groupCol("access_pricing"),
    assetClasses: groupFacet("asset_class"),
  };
}

export function loadV3SearchDocuments(db: DatabaseSync): SearchDocumentSummary[] {
  const rows = db
    .prepare(
      `SELECT o.object_id, o.name, o.summary, o.content_type, o.auth_tier, o.downloads, o.embedding,
              COALESCE(v.skill_md, '') AS skill_md
       FROM objects o
       LEFT JOIN object_versions v ON v.version_id = o.primary_version_id`,
    )
    .all() as {
      object_id: string;
      name: string;
      summary: string;
      content_type: string;
      auth_tier: string;
      downloads: number;
      embedding: Uint8Array;
      skill_md: string;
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

  return rows.map((r) => ({
    objectId: r.object_id,
    name: r.name,
    summary: r.summary,
    contentType: r.content_type,
    authTier: r.auth_tier,
    markets: marketsByObj.get(r.object_id) ?? [],
    assetClasses: assetsByObj.get(r.object_id) ?? [],
    tags: tagsByObj.get(r.object_id) ?? [],
    envVars: envByObj.get(r.object_id) ?? [],
    downloads: r.downloads,
    skillMdHead: r.skill_md.slice(0, 500),
    embedding: r.embedding,
  }));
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
