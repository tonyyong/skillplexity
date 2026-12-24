import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";
import { formatEmbeddingDocument } from "./gemini-client.js";
import { tokenizeForFts, type SearchDocumentSummary } from "./search-engine.js";
import {
  capCardRuntimeArrays,
  cleanCardWarnings,
  deriveInstallSummaryFromSources,
  detectInvalidFrontmatterYaml,
  filterUserFacingConfigEnvVars,
  isConfigOnlyEnvVar,
  isLowTrustMirrorUrl,
  MAX_DRIFT_NOTE_CHARS,
  MAX_EXPECTED_INPUT_CHARS,
  MAX_EXPECTED_OUTPUT_CHARS,
  MAX_SECURITY_NOTE_CHARS,
  MAX_SUMMARY_CHARS,
  normalizeDataInput,
  normalizeDataProviders,
  normalizeImplQuality,
  reconcileCredentials,
  resolveTrustedVersionPublishedAt,
  sanitizeQuickStartHint,
  SKILL_CARD_SCHEMA_VERSION,
  SYSTEM_POSIX_ENV_VARS,
  truncateAtWordBoundary,
  type ExternalDependencies,
  type SkillCardAccessTier,
  type SkillCardAnalysisScope,
  type SkillCardCompletenessStatus,
  type SkillCardCredential,
  type SkillCardLiveTradingState,
  type SkillCardMode,
  type SkillCardSecurityStatus,
  type SkillCardSideEffect,
  type SkillCardV1,
} from "./skill-card.js";

export const SCHEMA_V4_VERSION = "v4-clean";

export const V4_MARKETS = ["CN_A", "HK", "US", "JP", "EU", "UK", "CA", "GLOBAL"] as const;
export type V4Market = (typeof V4_MARKETS)[number];

export const V4_ASSET_CLASSES = [
  "stock",
  "fund_etf",
  "reit",
  "bond",
  "option",
  "futures",
  "commodity",
  "crypto",
  "fx",
  "macro",
] as const;
export type V4AssetClass = (typeof V4_ASSET_CLASSES)[number];

export const INVESTMENT_PHILOSOPHY_TAXONOMY = [
  {
    id: "value",
    description: "value investing, intrinsic valuation, fundamentals, financial statements, DCF, quality/moat",
  },
  {
    id: "growth",
    description: "growth investing, earnings momentum, revenue growth, innovation",
  },
  {
    id: "indexing",
    description: "passive indexing, ETF allocation, portfolio construction, asset allocation, rebalancing",
  },
  {
    id: "quantitative",
    description:
      "quantitative investing, multi-factor models, statistical or algorithmic trading strategies, systematic backtesting, risk parity, mean-variance or mathematical portfolio optimization",
  },
  {
    id: "arbitrage",
    description: "arbitrage, market-neutral, pair trading, prediction-market or funding-rate spreads",
  },
  {
    id: "market-timing",
    description: "macro timing, trend following, regime switching, tactical allocation",
  },
  {
    id: "charting",
    description: "technical analysis, candlestick patterns, indicators (MACD/RSI/KDJ), price action",
  },
  {
    id: "information",
    description:
      "news intelligence, regulatory filings monitoring, earnings transcripts, sentiment analysis, whale/insider/social tracking (not raw market-quote or financial-statement data API wrappers)",
  },
  {
    id: "alternatives",
    description: "options/volatility strategies, crypto/DeFi, commodities, REITs, private/alternative assets",
  },
] as const;

export const V4_INVESTMENT_PHILOSOPHIES = [
  ...INVESTMENT_PHILOSOPHY_TAXONOMY.map((t) => t.id),
  "Neutral",
] as const;
export type V4InvestmentPhilosophy = (typeof V4_INVESTMENT_PHILOSOPHIES)[number];

export const V4_EXECUTION_MODES = ["runnable_script", "api_or_cli_guide", "methodology_guide"] as const;
export type V4ExecutionMode = (typeof V4_EXECUTION_MODES)[number];

export const V4_DATA_INPUTS = [
  "built_in_fetcher",
  "requires_user_data",
  "hybrid",
  "none",
] as const;
export type V4DataInput = (typeof V4_DATA_INPUTS)[number];

export const V4_IMPL_QUALITIES = [
  "code_implementation",
  "doc_code_mismatch",
  "stub_or_mock",
  "no_code",
  "uninspected",
] as const;
export type V4ImplQuality = (typeof V4_IMPL_QUALITIES)[number];

export const V4_SECURITY_STATUSES = ["clean", "suspicious", "uninspected"] as const;
export type V4SecurityStatus = (typeof V4_SECURITY_STATUSES)[number];

export const V4_LANGUAGES = ["en", "zh", "ja", "ko", "es", "fr", "other"] as const;
export type V4Language = (typeof V4_LANGUAGES)[number];

const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const HANGUL_RE = /[\uac00-\ud7af]/g;
const KANA_RE = /[\u3041-\u3096\u30a1-\u30fa]/g;
const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const PT_WORDS_RE =
  /\b(?:não|ção|ções|com|dos|das|uma|pelo|pela|mercado|carteira|investimento|estratégia|risco|financeiro|ações|múltiplos)\b/g;
const PT_ACCENTS_RE = /[ãõçê]/gi;
const FR_WORDS_RE =
  /\b(?:avec|pour|dans|les|des|une|sur|par|sont|être|données|marché|portefeuille|stratégie|risque|financier|action|actions)\b/g;
const FR_ACCENTS_RE = /[àâçéèêëîïôùûüœæ]/gi;
const ES_WORDS_RE =
  /\b(?:para|con|los|las|del|una|por|como|datos|mercado|cartera|inversión|estrategia|riesgo|financiero|acciones)\b/g;
const ES_ACCENTS_RE = /[áéíóúñ¿¡]/gi;
const OTHER_SCRIPTS_RE = /[\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/g;

export function detectSkillLanguage(name: string, skillMd: string): V4Language {
  const safeName = name || "";
  const body = (skillMd || "").replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
  const nHangul = (safeName.match(HANGUL_RE) ?? []).length;
  const nKana = (safeName.match(KANA_RE) ?? []).length;
  const nHan = (safeName.match(HAN_RE) ?? []).length;
  const bHangul = (body.match(HANGUL_RE) ?? []).length;
  const bKana = (body.match(KANA_RE) ?? []).length;
  const bHan = (body.match(HAN_RE) ?? []).length;

  if (nHangul >= 2 || (bHangul >= 12 && bHangul >= bKana && bHangul >= bHan)) return "ko";
  if (nKana >= 2) return "ja";
  if (bKana >= 12 && (bHan < 40 || bKana >= bHan * 0.15)) return "ja";
  if (nHan >= 2 || bHan >= 12) return "zh";

  const combined = `${safeName}\n${body}`;
  const lower = combined.toLowerCase();
  const ptHits = (lower.match(PT_WORDS_RE) ?? []).length;
  const ptAcc = (combined.match(PT_ACCENTS_RE) ?? []).length;
  const frHits = (lower.match(FR_WORDS_RE) ?? []).length;
  const frAcc = (combined.match(FR_ACCENTS_RE) ?? []).length;
  const esHits = (lower.match(ES_WORDS_RE) ?? []).length;
  const esAcc = (combined.match(ES_ACCENTS_RE) ?? []).length;
  if (ptHits >= 5 && ptAcc >= 2 && ptHits >= esHits) return "other";
  if (frHits >= 8 && frAcc >= 3 && frHits > esHits) return "fr";
  if (esHits >= 8 && esAcc >= 2 && esHits > frHits) return "es";
  if ((combined.match(OTHER_SCRIPTS_RE) ?? []).length >= 15) return "other";
  return "en";
}

export const V4_MUTATION_SCOPES = ["read_only", "local_write", "external_mutation", "unverified"] as const;
export type V4MutationScope = (typeof V4_MUTATION_SCOPES)[number];

export const V4_LIVE_TRADING_STATES = ["none", "paper_or_backtest", "live_broker_order", "unverified"] as const;
export type V4LiveTradingState = (typeof V4_LIVE_TRADING_STATES)[number];

export const V4_ACCESS_TIERS = ["free", "free_with_key", "freemium", "paid"] as const;
export type V4AccessTier = (typeof V4_ACCESS_TIERS)[number];

export interface V4ObjectRow {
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
  first_seen: string;
  last_updated: string;
  embedding: Uint8Array;
}

export interface V4VersionRow {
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
  skill_md: string;
  file_tree: string;
  markets: string;
  asset_classes: string;
  investment_philosophy: string;
  expected_input: string;
  expected_output: string;
  capabilities: string;
  limitations: string;
  execution_mode: string;
  data_input: string;
  analysis_scope: string;
  package_source: string;
  scripts_count: number;
  has_manifest: number;
  security_status: string;
  security_note: string;
  implementation_quality: string;
  doc_code_drift_note: string;
  mutation_scope: string;
  live_trading: string;
  warnings: string;
  access_tier: string;
  credentials: string;
  config_env_vars: string;
  script_runtimes: string;
  package_dependencies: string;
  external_dependencies: string;
  data_providers: string;
  outbound_hosts: string;
  quick_start_hints: string;
  pipeline_meta: string;
}

export interface V4SourceRow {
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

export const MAX_OBJECT_NAME_CHARS = 200;
export const MAX_OBJECT_AUTHOR_CHARS = 120;
export const MAX_OBJECT_LANGUAGE_CHARS = 16;
export const MAX_VERSION_LABEL_CHARS = 64;
export const EMBEDDING_BYTE_LENGTH = 772;

const tableColumnsCache = new WeakMap<DatabaseSync, Map<string, Set<string>>>();

export function getV4TableColumns(db: DatabaseSync, tableName: "objects" | "object_versions"): Set<string> {
  let dbMap = tableColumnsCache.get(db);
  if (!dbMap) {
    dbMap = new Map();
    tableColumnsCache.set(db, dbMap);
  }
  const cached = dbMap.get(tableName);
  if (cached) return cached;
  const cols = new Set<string>();
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[];
    for (const r of rows) cols.add(r.name);
  } catch {
  }
  dbMap.set(tableName, cols);
  return cols;
}

function invalidateTableColumnsCache(db: DatabaseSync): void {
  tableColumnsCache.delete(db);
}

const v4DbCache = new WeakMap<DatabaseSync, boolean>();

export function initV4Schema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS objects (
      object_id TEXT PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(name) <= ${MAX_OBJECT_NAME_CHARS}),
      author TEXT NOT NULL DEFAULT '' CHECK (length(author) <= ${MAX_OBJECT_AUTHOR_CHARS}),
      summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= ${MAX_SUMMARY_CHARS}),
      language TEXT NOT NULL DEFAULT 'en' CHECK (length(language) <= ${MAX_OBJECT_LANGUAGE_CHARS}),
      primary_version_id TEXT NOT NULL,
      downloads INTEGER NOT NULL DEFAULT 0,
      installs INTEGER NOT NULL DEFAULT 0,
      stars INTEGER NOT NULL DEFAULT 0,
      source_count INTEGER NOT NULL DEFAULT 0,
      version_count INTEGER NOT NULL DEFAULT 1,
      first_seen TEXT NOT NULL DEFAULT '',
      last_updated TEXT NOT NULL DEFAULT '',
      embedding BLOB NOT NULL CHECK (length(embedding) = ${EMBEDDING_BYTE_LENGTH})
    );

    CREATE TABLE IF NOT EXISTS object_versions (
      version_id TEXT PRIMARY KEY,
      object_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      version_label TEXT NOT NULL DEFAULT '' CHECK (length(version_label) <= ${MAX_VERSION_LABEL_CHARS}),
      published_at TEXT NOT NULL DEFAULT '',
      is_primary INTEGER NOT NULL DEFAULT 0,
      downloads INTEGER NOT NULL DEFAULT 0,
      entry_path TEXT,
      root_dir TEXT NOT NULL DEFAULT '',
      zip_key TEXT,
      package_sha256 TEXT,
      clean_package_sha256 TEXT,
      skill_md TEXT NOT NULL DEFAULT '',
      file_tree TEXT NOT NULL DEFAULT '[]',
      markets TEXT NOT NULL DEFAULT '["GLOBAL"]',
      asset_classes TEXT NOT NULL DEFAULT '[]',
      investment_philosophy TEXT NOT NULL DEFAULT '["Neutral"]',
      expected_input TEXT NOT NULL DEFAULT '' CHECK (length(expected_input) <= ${MAX_EXPECTED_INPUT_CHARS}),
      expected_output TEXT NOT NULL DEFAULT '' CHECK (length(expected_output) <= ${MAX_EXPECTED_OUTPUT_CHARS}),
      capabilities TEXT NOT NULL DEFAULT '[]',
      limitations TEXT NOT NULL DEFAULT '[]',
      execution_mode TEXT NOT NULL DEFAULT 'methodology_guide',
      data_input TEXT NOT NULL DEFAULT 'none',
      analysis_scope TEXT NOT NULL DEFAULT 'doc_only',
      package_source TEXT NOT NULL DEFAULT 'db_metadata_only',
      scripts_count INTEGER NOT NULL DEFAULT 0,
      has_manifest INTEGER NOT NULL DEFAULT 0,
      security_status TEXT NOT NULL DEFAULT 'clean',
      security_note TEXT NOT NULL DEFAULT '' CHECK (length(security_note) <= ${MAX_SECURITY_NOTE_CHARS}),
      implementation_quality TEXT NOT NULL DEFAULT 'no_code',
      doc_code_drift_note TEXT NOT NULL DEFAULT '' CHECK (length(doc_code_drift_note) <= ${MAX_DRIFT_NOTE_CHARS}),
      mutation_scope TEXT NOT NULL DEFAULT 'read_only',
      live_trading TEXT NOT NULL DEFAULT 'none',
      warnings TEXT NOT NULL DEFAULT '[]',
      access_tier TEXT NOT NULL DEFAULT 'free',
      credentials TEXT NOT NULL DEFAULT '[]',
      config_env_vars TEXT NOT NULL DEFAULT '[]',
      script_runtimes TEXT NOT NULL DEFAULT '[]',
      package_dependencies TEXT NOT NULL DEFAULT '{"pip":[],"npm":[],"systemRequirements":[]}',
      external_dependencies TEXT NOT NULL DEFAULT '{"mcps":[],"skills":[],"cliTools":[]}',
      data_providers TEXT NOT NULL DEFAULT '[]',
      outbound_hosts TEXT NOT NULL DEFAULT '[]',
      quick_start_hints TEXT NOT NULL DEFAULT '[]',
      pipeline_meta TEXT NOT NULL DEFAULT '{}',
      FOREIGN KEY (object_id) REFERENCES objects(object_id) ON DELETE CASCADE
    );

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
      license TEXT,
      fetched_at TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (object_id) REFERENCES objects(object_id) ON DELETE CASCADE
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS objects_fts USING fts5(
      object_id UNINDEXED,
      name,
      summary,
      capabilities,
      expected_input,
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

    CREATE TABLE IF NOT EXISTS update_reports (
      run_date TEXT PRIMARY KEY,
      generated_at TEXT NOT NULL,
      report_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skill_aliases (
      skill_id TEXT PRIMARY KEY,
      object_id TEXT NOT NULL,
      version_id TEXT,
      FOREIGN KEY (object_id) REFERENCES objects(object_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  invalidateTableColumnsCache(db);
  const objCols = getV4TableColumns(db, "objects");
  if (!objCols.has("stars")) {
    db.exec("ALTER TABLE objects ADD COLUMN stars INTEGER NOT NULL DEFAULT 0;");
  }
  const objSchemaRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'objects'")
    .get() as { sql?: string } | undefined;
  if (objSchemaRow?.sql && /length\s*\(\s*embedding\s*\)\s*=\s*768\b/i.test(objSchemaRow.sql)) {
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN;");
    try {
      db.exec(`
        CREATE TABLE objects_migrated (
          object_id TEXT PRIMARY KEY,
          name TEXT NOT NULL CHECK (length(name) <= ${MAX_OBJECT_NAME_CHARS}),
          author TEXT NOT NULL DEFAULT '' CHECK (length(author) <= ${MAX_OBJECT_AUTHOR_CHARS}),
          summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= ${MAX_SUMMARY_CHARS}),
          language TEXT NOT NULL DEFAULT 'en' CHECK (length(language) <= ${MAX_OBJECT_LANGUAGE_CHARS}),
          primary_version_id TEXT NOT NULL,
          downloads INTEGER NOT NULL DEFAULT 0,
          installs INTEGER NOT NULL DEFAULT 0,
          stars INTEGER NOT NULL DEFAULT 0,
          source_count INTEGER NOT NULL DEFAULT 0,
          version_count INTEGER NOT NULL DEFAULT 1,
          first_seen TEXT NOT NULL DEFAULT '',
          last_updated TEXT NOT NULL DEFAULT '',
          embedding BLOB NOT NULL CHECK (length(embedding) = ${EMBEDDING_BYTE_LENGTH})
        );
        INSERT INTO objects_migrated (
          object_id, name, author, summary, language, primary_version_id,
          downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
        )
        SELECT
          object_id,
          substr(name, 1, ${MAX_OBJECT_NAME_CHARS}),
          substr(author, 1, ${MAX_OBJECT_AUTHOR_CHARS}),
          substr(summary, 1, ${MAX_SUMMARY_CHARS}),
          substr(language, 1, ${MAX_OBJECT_LANGUAGE_CHARS}),
          primary_version_id,
          downloads,
          installs,
          stars,
          source_count,
          version_count,
          first_seen,
          last_updated,
          CASE WHEN length(embedding) = ${EMBEDDING_BYTE_LENGTH} THEN embedding ELSE zeroblob(${EMBEDDING_BYTE_LENGTH}) END
        FROM objects;
        DROP TABLE objects;
        ALTER TABLE objects_migrated RENAME TO objects;
      `);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
  const verCols = getV4TableColumns(db, "object_versions");
  if (!verCols.has("investment_philosophy")) {
    db.exec("BEGIN;");
    try {
      db.exec(`ALTER TABLE object_versions ADD COLUMN investment_philosophy TEXT NOT NULL DEFAULT '["Neutral"]';`);
      if (verCols.has("invest_families")) {
        db.exec(
          `UPDATE object_versions
           SET investment_philosophy = invest_families
           WHERE invest_families IS NOT NULL AND trim(invest_families) != '';`,
        );
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
  if (!verCols.has("expected_input")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN expected_input TEXT NOT NULL DEFAULT '';");
  }
  if (!verCols.has("expected_output")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN expected_output TEXT NOT NULL DEFAULT '';");
  }
  if (!verCols.has("live_trading")) {
    db.exec("BEGIN;");
    try {
      db.exec("ALTER TABLE object_versions ADD COLUMN live_trading TEXT NOT NULL DEFAULT 'none';");
      if (verCols.has("trading_risk")) {
        db.exec(
          `UPDATE object_versions
           SET live_trading = trading_risk
           WHERE trading_risk IS NOT NULL AND trim(trading_risk) != '';`,
        );
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
  if (!verCols.has("security_status")) {
    db.exec("BEGIN;");
    try {
      db.exec("ALTER TABLE object_versions ADD COLUMN security_status TEXT NOT NULL DEFAULT 'clean';");
      db.exec(
        `UPDATE object_versions
         SET security_status = 'uninspected'
         WHERE scripts_count > 0
           AND (analysis_scope = 'static_scripts_only' OR implementation_quality = 'uninspected');`,
      );
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
  if (!verCols.has("security_note")) {
    db.exec("ALTER TABLE object_versions ADD COLUMN security_note TEXT NOT NULL DEFAULT '';");
  }
  if (verCols.has("sample_input")) {
    db.exec("BEGIN;");
    try {
      db.exec("ALTER TABLE object_versions DROP COLUMN sample_input;");
      db.exec("COMMIT;");
      invalidateTableColumnsCache(db);
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
  const ftsCols = new Set(
    (db.prepare("PRAGMA table_info(objects_fts)").all() as { name: string }[]).map((r) => r.name),
  );
  if (!ftsCols.has("expected_input")) {
    db.exec("BEGIN;");
    try {
      db.exec(`
        DROP TABLE IF EXISTS objects_fts;
        CREATE VIRTUAL TABLE objects_fts USING fts5(
          object_id UNINDEXED,
          name,
          summary,
          capabilities,
          expected_input,
          env_vars,
          skill_md,
          tokenize = 'unicode61 tokenchars ''_'''
        );
      `);
      const existingRows = db
        .prepare(
          `SELECT o.object_id, o.name, o.summary, v.capabilities, v.expected_input, v.credentials, v.config_env_vars, v.skill_md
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
      for (const r of existingRows) {
        const creds = parseV4Credentials(r.credentials);
        const envVars = [
          ...new Set([
            ...creds.map((c) => c.envVar).filter((x): x is string => typeof x === "string" && x.length > 0),
            ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
          ]),
        ];
        upsertV4FtsRow(db, {
          objectId: r.object_id,
          name: r.name,
          summary: r.summary,
          capabilities: parseStringArray(r.capabilities),
          expectedInput: r.expected_input || "",
          envVars,
          skillMd: r.skill_md || "",
        });
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
  invalidateTableColumnsCache(db);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_v4_objects_dl ON objects(downloads DESC, stars DESC, installs DESC);
    CREATE INDEX IF NOT EXISTS idx_v4_objects_lang ON objects(language, downloads DESC);
    CREATE INDEX IF NOT EXISTS idx_v4_objects_updated ON objects(last_updated DESC, downloads DESC);
    CREATE INDEX IF NOT EXISTS idx_v4_versions_obj ON object_versions(object_id, is_primary DESC, downloads DESC);
    CREATE INDEX IF NOT EXISTS idx_v4_versions_skill ON object_versions(skill_id);
    CREATE INDEX IF NOT EXISTS idx_v4_versions_exec_mode ON object_versions(execution_mode, access_tier);
    CREATE INDEX IF NOT EXISTS idx_v4_versions_clean_sha ON object_versions(clean_package_sha256);
    CREATE INDEX IF NOT EXISTS idx_v4_sources_obj ON object_sources(object_id);
    CREATE INDEX IF NOT EXISTS idx_v4_excluded_url ON excluded_fingerprints(source_url);
    CREATE INDEX IF NOT EXISTS idx_skill_aliases_object ON skill_aliases(object_id);
    INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', 'v4-clean');
  `);
  v4DbCache.delete(db);
}

export function openV4Db(dbPath: string, readOnly = false): DatabaseSync {
  if (!readOnly) {
    if (fs.existsSync(dbPath)) {
      const probe = new DatabaseSync(dbPath, { readOnly: true });
      let isLegacyV3 = false;
      try {
        const hasFacets = Boolean(
          probe.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'object_facets'").get(),
        );
        if (hasFacets && !isV4CleanDb(probe)) {
          isLegacyV3 = true;
        }
      } finally {
        probe.close();
      }
      if (isLegacyV3) {
        throw new Error(`Refusing to open legacy v3 database with openV4Db in write mode: ${dbPath}`);
      }
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { readOnly });
  if (!readOnly) {
    initV4Schema(db);
  }
  return db;
}

export function hasTable(db: DatabaseSync, tableName: string): boolean {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
    );
  } catch {
    return false;
  }
}

export function hasV4SchemaMeta(db: DatabaseSync): boolean {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
    return row?.value === SCHEMA_V4_VERSION;
  } catch {
    return false;
  }
}

export function isV4CleanDb(db: DatabaseSync): boolean {
  const cached = v4DbCache.get(db);
  if (cached !== undefined) return cached;
  let result = false;
  try {
    if (hasV4SchemaMeta(db)) {
      const verCols = getV4TableColumns(db, "object_versions");
      result = verCols.has("investment_philosophy") && verCols.has("live_trading");
    }
  } catch {
    result = false;
  }
  v4DbCache.set(db, result);
  return result;
}

export function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

export function parseV4Credentials(raw: string | null | undefined): SkillCardCredential[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: SkillCardCredential[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.provider !== "string" || !rec.provider.trim()) continue;
      const rationale = typeof rec.rationale === "string" ? rec.rationale : "";
      const rationaleImpliesOptional =
        /\b(?:optional|fail[- ]open|works?\s+(?:keyless|without)|skipped\s+automatically\s+without)\b/i.test(
          rationale,
        );
      const rationaleStartsOptional =
        /^\s*(?:optional|fail[- ]open|works?\s+(?:keyless|without)|skipped\s+automatically\s+without)\b/i.test(
          rationale,
        );
      const rationaleStatesRequired = /\b(?:required|mandatory|must)\b/i.test(rationale);
      const requiredByRationale =
        /^\s*(?:required|mandatory|must)\b/i.test(rationale) && !rationaleImpliesOptional;
      const envVar = typeof rec.envVar === "string" && rec.envVar.trim() ? rec.envVar.trim() : null;
      if (envVar && SYSTEM_POSIX_ENV_VARS.has(envVar.toUpperCase())) continue;
      if (envVar && isConfigOnlyEnvVar(envVar)) continue;
      out.push({
        provider: rec.provider.trim(),
        envVar,
        authMechanism:
          rec.authMechanism === "file_or_cookie" || rec.authMechanism === "oauth_or_cli"
            ? rec.authMechanism
            : "env_var",
        accessTier:
          rec.accessTier === "free" ||
          rec.accessTier === "free_with_key" ||
          rec.accessTier === "freemium" ||
          rec.accessTier === "paid"
            ? rec.accessTier
            : "free_with_key",
        required:
          rec.required === true
            ? !(rationaleStartsOptional && !rationaleStatesRequired)
            : rationaleImpliesOptional
              ? false
              : requiredByRationale,
        rationale,
        evidenceSource:
          rec.evidenceSource === "static_text+llm_verified" ||
          rec.evidenceSource === "gated_domain+llm_verified" ||
          rec.evidenceSource === "doc_auth+llm_verified"
            ? rec.evidenceSource
            : "static_only",
      });
    }
    return reconcileCredentials(out);
  } catch {
    return [];
  }
}

export function parseJsonArray<T = string>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function parseV4PackageDependencies(raw: string | null | undefined): {
  pip: string[];
  npm: string[];
  systemRequirements: string[];
} {
  if (!raw) return { pip: [], npm: [], systemRequirements: [] };
  try {
    const parsed = JSON.parse(raw) as {
      pip?: unknown;
      npm?: unknown;
      systemRequirements?: unknown;
      osBlockers?: unknown;
    };
    const rawSys = Array.isArray(parsed.systemRequirements) ? parsed.systemRequirements : parsed.osBlockers;
    return {
      pip: Array.isArray(parsed.pip) ? parsed.pip.filter((x): x is string => typeof x === "string") : [],
      npm: Array.isArray(parsed.npm) ? parsed.npm.filter((x): x is string => typeof x === "string") : [],
      systemRequirements: Array.isArray(rawSys)
        ? rawSys.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return { pip: [], npm: [], systemRequirements: [] };
  }
}

export function parseV4ExternalDependencies(raw: string | null | undefined): ExternalDependencies {
  if (!raw) return { mcps: [], skills: [], cliTools: [] };
  try {
    const parsed = JSON.parse(raw) as { mcps?: unknown; skills?: unknown; cliTools?: unknown };
    return {
      mcps: Array.isArray(parsed.mcps) ? parsed.mcps.filter((x): x is string => typeof x === "string") : [],
      skills: Array.isArray(parsed.skills) ? parsed.skills.filter((x): x is string => typeof x === "string") : [],
      cliTools: Array.isArray(parsed.cliTools)
        ? parsed.cliTools.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return { mcps: [], skills: [], cliTools: [] };
  }
}

export function deriveCompletenessStatus(params: {
  scriptsCount: number;
  hasManifest: boolean;
  implementationQuality: string;
  warnings: readonly string[];
}): SkillCardCompletenessStatus {
  if (params.scriptsCount === 0) return "doc_only";
  if (params.implementationQuality === "stub_or_mock") {
    return "possible_stub";
  }
  if (!params.hasManifest && params.warnings.includes("no_manifest_with_third_party_imports")) {
    return "no_manifest_deps_unverified";
  }
  return "complete";
}

export const MIN_VALID_INDEXED_AT_ISO = "2025-01-01T00:00:00.000Z";

export function normalizeV4Markets(markets: readonly string[]): string[] {
  const unique: string[] = [];
  for (const m of markets) {
    const clean = m.trim();
    if (clean && !unique.includes(clean)) unique.push(clean);
  }
  const specific = unique.filter((m) => m !== "GLOBAL");
  if (unique.length === 0) return [];
  if (specific.length === 0 || specific.length >= 4) {
    return ["GLOBAL"];
  }
  return specific;
}

export function resolveIndexedAt(
  firstSeen: string | null | undefined,
  sourceFetchedAt: readonly (string | null | undefined)[],
  fallbackIso?: string | null,
): string {
  const minMs = Date.parse(MIN_VALID_INDEXED_AT_ISO);
  const parseValid = (raw: string | null | undefined): { iso: string; ms: number } | null => {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms) || ms < minMs) return null;
    return { iso: trimmed, ms };
  };

  const fsCandidate = parseValid(firstSeen);
  if (fsCandidate) return fsCandidate.iso;

  let earliestFetch: { iso: string; ms: number } | null = null;
  for (const f of sourceFetchedAt) {
    const c = parseValid(f);
    if (c && (!earliestFetch || c.ms < earliestFetch.ms)) {
      earliestFetch = c;
    }
  }
  if (earliestFetch) return earliestFetch.iso;

  const fb = parseValid(fallbackIso);
  if (fb) return fb.iso;

  return new Date().toISOString();
}

export function projectSkillCardFromV4(
  obj: Pick<V4ObjectRow, "object_id" | "name" | "summary" | "language" | "first_seen"> & { last_updated?: string },
  ver: V4VersionRow,
  sources: readonly (Pick<V4SourceRow, "version_id" | "platform" | "url" | "raw_id" | "fetched_at"> & {
    author?: string | null;
    stars?: number | null;
    downloads?: number | null;
  })[],
  agent?: string | null,
): SkillCardV1 {
  const markets = normalizeV4Markets(parseStringArray(ver.markets));
  const assetClasses = parseStringArray(ver.asset_classes);
  const investmentPhilosophy = parseStringArray(ver.investment_philosophy);
  const capabilities = parseStringArray(ver.capabilities);
  const limitations = parseStringArray(ver.limitations);
  const warnings = parseStringArray(ver.warnings);
  const rawStoredCreds: unknown[] = (() => {
    try {
      const parsed = JSON.parse(ver.credentials || "[]") as unknown;
      return Array.isArray(parsed) ? (parsed as unknown[]) : [];
    } catch {
      return [];
    }
  })();
  const demotedConfigEnvVars = rawStoredCreds
    .map((item) =>
      item && typeof item === "object" && typeof (item as { envVar?: unknown }).envVar === "string"
        ? (item as { envVar: string }).envVar.trim()
        : "",
    )
    .filter((v) => v.length > 0 && isConfigOnlyEnvVar(v) && !SYSTEM_POSIX_ENV_VARS.has(v.toUpperCase()));
  const credentials = parseV4Credentials(ver.credentials);
  const configEnvVars = filterUserFacingConfigEnvVars([
    ...parseStringArray(ver.config_env_vars),
    ...demotedConfigEnvVars,
  ]);
  const scriptRuntimes = parseStringArray(ver.script_runtimes);
  const packageDependencies = parseV4PackageDependencies(ver.package_dependencies);
  const externalDependencies = parseV4ExternalDependencies(ver.external_dependencies);
  const dataProviders = normalizeDataProviders(parseStringArray(ver.data_providers));
  const outboundHosts = parseStringArray(ver.outbound_hosts);
  const fileTreePaths = new Set<string>();
  const fileTreeBasenames = new Set<string>();
  try {
    const parsedTree = JSON.parse(ver.file_tree || "[]") as unknown;
    if (Array.isArray(parsedTree)) {
      for (const item of parsedTree) {
        const rawPath =
          typeof item === "string"
            ? item
            : item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string"
              ? (item as { path: string }).path
              : "";
        const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
        if (!norm) continue;
        fileTreePaths.add(norm);
        const base = path.posix.basename(norm);
        if (base) fileTreeBasenames.add(base);
      }
    }
  } catch {
  }
  const SCRIPT_PATH_TOKEN_RE = /(?:^|[\s"'=])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:py|sh|bash|js|mjs|cjs|ts|tsx|jsx|rb|r|go|pl|php|lua|ps1|cmd|bat))(?=$|[\s"'])/gi;
  const SCRIPT_RUNNER_FIRST_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py|node(?:js)?|tsx|ts-node|bun|bunx|deno|bash|sh|ruby|perl|rscript|go|uv|\.{1,2}\/|scripts\/)/i;
  const quickStartHints =
    ver.scripts_count === 0
      ? []
      : parseStringArray(ver.quick_start_hints)
          .map((h) => sanitizeQuickStartHint(h))
          .filter((h): h is string => {
            if (!h) return false;
            if (fileTreePaths.size === 0) return true;
            const matches = [...h.matchAll(SCRIPT_PATH_TOKEN_RE)];
            const firstTok = h.trim().split(/\s+/)[0] ?? "";
            if (matches.length === 0) {
              return !SCRIPT_RUNNER_FIRST_RE.test(firstTok);
            }
            return matches.every((m) => {
              const norm = m[1].replace(/^\.\//, "");
              if (!norm) return true;
              if (fileTreePaths.has(norm)) return true;
              if (!norm.includes("/") && fileTreeBasenames.has(norm)) return true;
              return false;
            });
          })
          .slice(0, 2);

  const hasManifest = ver.has_manifest === 1;
  const completenessStatus = deriveCompletenessStatus({
    scriptsCount: ver.scripts_count,
    hasManifest,
    implementationQuality: ver.implementation_quality,
    warnings,
  });

  const primarySourceUrl =
    sources.find((s) => s.version_id === ver.version_id)?.url ?? sources.at(0)?.url ?? null;
  const resolvedName = repairCorruptedSkillName(obj.name, ver.skill_md, null, ver.entry_path, primarySourceUrl);
  const installSummary = deriveInstallSummaryFromSources(
    sources.map((s) => ({
      versionId: s.version_id,
      platform: s.platform,
      url: s.url,
      rawId: s.raw_id,
      author: s.author,
      stars: s.stars,
      downloads: s.downloads,
    })),
    ver.version_id,
    agent,
    resolvedName,
  );

  const verFetchedSources = sources.filter((s) => s.version_id === ver.version_id);
  const upstreamUpdatedAt = resolveTrustedVersionPublishedAt(
    ver.published_at || null,
    verFetchedSources.length > 0 ? verFetchedSources : sources,
    ver.root_dir,
  );
  const indexedAt = resolveIndexedAt(
    obj.first_seen,
    sources.map((s) => s.fetched_at),
    obj.last_updated,
  );

  const driftNote = ver.doc_code_drift_note.trim();
  const securityNote = (ver.security_note || "").trim();
  const normalizedImpl = normalizeImplQuality(ver.implementation_quality, driftNote.length > 0);
  const secStatus: SkillCardSecurityStatus =
    ver.security_status === "suspicious" || ver.security_status === "uninspected" || ver.security_status === "clean"
      ? ver.security_status
      : ver.scripts_count > 0 && ver.analysis_scope === "static_scripts_only"
        ? "uninspected"
        : "clean";
  const cleanedWarnings = cleanCardWarnings(warnings);
  if (ver.skill_md && detectInvalidFrontmatterYaml(ver.skill_md).invalid && !cleanedWarnings.includes("invalid_frontmatter_yaml")) {
    cleanedWarnings.push("invalid_frontmatter_yaml");
  }

  const cappedRuntime = capCardRuntimeArrays({
    credentials,
    configEnvVars,
    outboundHosts,
  });

  return {
    schemaVersion: SKILL_CARD_SCHEMA_VERSION,
    objectId: obj.object_id,
    versionId: ver.version_id,
    name: resolvedName,
    language: obj.language || "en",
    upstreamUpdatedAt,
    indexedAt,
    purpose: {
      summary: obj.summary,
      ...((ver.expected_input || "").trim() ? { expectedInput: ver.expected_input.trim() } : {}),
      ...((ver.expected_output || "").trim() ? { expectedOutput: ver.expected_output.trim() } : {}),
      capabilities,
      limitations,
      executionMode: (ver.execution_mode || "methodology_guide") as SkillCardMode,
      dataInput: normalizeDataInput(ver.data_input),
    },
    completeness: {
      status: completenessStatus,
      scriptsCount: ver.scripts_count,
      hasManifest,
      packageSource: ver.package_source === "zip" ? "zip" : "db_metadata_only",
      securityStatus: secStatus,
      securityNote,
      implementationQuality: normalizedImpl,
      docCodeDriftDetected: normalizedImpl === "doc_code_mismatch" || driftNote.length > 0,
      docCodeDriftNote: driftNote,
      warnings: cleanedWarnings,
      analysisScope: (ver.analysis_scope || "doc_only") as SkillCardAnalysisScope,
    },
    runtime: {
      scriptRuntimes,
      packageDependencies: {
        hasManifest,
        pip: packageDependencies.pip,
        npm: packageDependencies.npm,
        systemRequirements: packageDependencies.systemRequirements,
      },
      accessTier: (ver.access_tier || "free") as SkillCardAccessTier,
      credentials: cappedRuntime.credentials,
      configEnvVars: cappedRuntime.configEnvVars,
      externalDependencies,
      outboundHosts: cappedRuntime.outboundHosts,
      mutationScope: (ver.mutation_scope || "read_only") as SkillCardSideEffect,
    },
    install: {
      readiness: installSummary.readiness,
      methods: installSummary.methods,
      quickStartHints,
    },
    domain: {
      finance: {
        markets,
        assetClasses,
        investmentPhilosophy: investmentPhilosophy.length > 0 ? investmentPhilosophy : ["Neutral"],
        dataProviders,
        liveTrading: (ver.live_trading || "none") as SkillCardLiveTradingState,
      },
    },
  };
}

const MAX_V4_FTS_SKILL_MD_CHARS = 6_000;

export function upsertV4FtsRow(
  db: DatabaseSync,
  doc: {
    objectId: string;
    name: string;
    summary: string;
    capabilities: readonly string[];
    expectedInput: string;
    envVars: readonly string[];
    skillMd: string;
  },
): void {
  db.prepare("DELETE FROM objects_fts WHERE object_id = ?").run(doc.objectId);
  db.prepare("INSERT INTO objects_fts (object_id, name, summary, capabilities, expected_input, env_vars, skill_md) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    doc.objectId,
    tokenizeForFts(doc.name),
    tokenizeForFts(doc.summary),
    tokenizeForFts(doc.capabilities.join(" ")),
    tokenizeForFts(doc.expectedInput),
    doc.envVars.join(" "),
    tokenizeForFts(doc.skillMd.slice(0, MAX_V4_FTS_SKILL_MD_CHARS)),
  );
}

const EMBED_MARKET_LABELS: Record<string, string> = {
  CN_A: "China A-shares (CN_A)",
  HK: "Hong Kong (HK)",
  US: "US market (US)",
  JP: "Japan (JP)",
  EU: "Europe (EU)",
  UK: "United Kingdom (UK)",
  CA: "Canada (CA)",
  GLOBAL: "Global multi-market",
};

const EMBED_ASSET_LABELS: Record<string, string> = {
  stock: "stocks / equities",
  fund_etf: "ETF / mutual funds",
  reit: "REIT / real estate investment trusts",
  bond: "bonds / fixed income",
  option: "options / derivatives",
  futures: "futures",
  commodity: "commodities",
  crypto: "crypto / digital assets",
  fx: "forex / FX currencies",
  macro: "macroeconomics / interest rates",
};

const EMBED_MODE_LABELS: Record<string, string> = {
  runnable_script: "executable runnable script",
  api_or_cli_guide: "API or CLI integration guide",
  methodology_guide: "investment methodology and analysis guide",
};

const EMBED_DATA_LABELS: Record<string, string> = {
  built_in_fetcher: "fetches live market data directly",
  requires_user_data: "processes user-supplied files or data",
  hybrid: "fetches live market data and accepts user data",
  none: "methodology without fixed data ingestion",
  not_applicable: "methodology without fixed data ingestion",
};

const EMBED_ACCESS_LABELS: Record<string, string> = {
  free: "free no API key required",
  free_with_key: "free tier with API key or account",
  freemium: "freemium external API",
  paid: "paid external API or subscription",
};

const GITHUB_HOSTED_PLATFORMS = new Set(["github", "skillssh", "agentskill", "skillsmp"]);

export function computeObjectStars(
  sources: readonly { platform: string; url?: string | null; stars?: number | null }[],
): number {
  let maxGithubStars = 0;
  let maxFallbackStars = 0;
  for (const s of sources) {
    const st = typeof s.stars === "number" && Number.isFinite(s.stars) && s.stars > 0 ? Math.trunc(s.stars) : 0;
    if (st <= 0) continue;
    if (s.url && isLowTrustMirrorUrl(s.url)) continue;
    const plat = (s.platform || "").toLowerCase();
    if (GITHUB_HOSTED_PLATFORMS.has(plat)) {
      if (st > maxGithubStars) maxGithubStars = st;
    } else if (st > maxFallbackStars) {
      maxFallbackStars = st;
    }
  }
  return maxGithubStars > 0 ? maxGithubStars : maxFallbackStars;
}

const SKIP_DISTILL_HEADING_RE =
  /^(?:(?:install(?:ation|ing)?|setup|prerequisites?|requirements?|getting\s+started|quick\s*start|changelog|version\s+history|license|contributing|credits|acknowledgments?|disclaimer|macos|linux|windows|pip|npm|homebrew)\b|(?:\u5b89\u88c5|\u73af\u5883\u914d\u7f6e|\u4f9d\u8d56|\u524d\u7f6e\u6761\u4ef6|\u66f4\u65b0\u65e5\u5fd7|\u8bb8\u53ef\u8bc1|\u514d\u8d23\u58f0\u660e))/i;
const GENERIC_OUTLINE_HEADING_RE =
  /^(?:(?:overview|introduction|intro|about|usage|description|summary|purpose|process|notes?|examples?|faq|references?|when\s+to\s+use|how\s+it\s+works)\b|(?:\u7b80\u4ecb|\u6982\u8ff0|\u4f7f\u7528\u65b9\u6cd5|\u8bf4\u660e|\u6ce8\u610f\u4e8b\u9879|\u793a\u4f8b|\u53c2\u8003))/i;
const DISCLAIMER_LINE_RE = /^>?\s*\*{0,2}(?:disclaimer|legal\s+notice|not\s+financial\s+advice|\u514d\u8d23\u58f0\u660e)\*{0,2}\s*[:\uff1a]/i;

export const MAX_EMBEDDING_SKILL_MD_CHARS = 5000;
export const MAX_STAGE2_SKILL_MD_CHARS = 300;
export const MAX_DISTILL_RAW_INPUT_CHARS = 300_000;
const MAX_DISTILL_SECTIONS = 80;

interface DistilledSection {
  heading: string | null;
  level: number;
  body: string;
}

function stripMarkdownMediaAndLinks(input: string): string {
  const out: string[] = [];
  const stack: { outIndex: number; isImage: boolean }[] = [];
  let noCloseParenUntil = -1;
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];
    if (ch === "\n") {
      stack.length = 0;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "!" && i + 1 < n && input[i + 1] === "[") {
      stack.push({ outIndex: out.length, isImage: true });
      out.push("!", "[");
      i += 2;
      continue;
    }
    if (ch === "[") {
      stack.push({ outIndex: out.length, isImage: false });
      out.push("[");
      i += 1;
      continue;
    }
    if (ch === "]" && i + 1 < n && input[i + 1] === "(" && stack.length > 0) {
      if (i < noCloseParenUntil) {
        stack.pop();
        out.push("]");
        i += 1;
        continue;
      }
      let closeIdx = -1;
      let lineEnd = n;
      for (let j = i + 2; j < n; j += 1) {
        const cj = input[j];
        if (cj === ")") {
          closeIdx = j;
          break;
        }
        if (cj === "\n") {
          lineEnd = j;
          break;
        }
      }
      if (closeIdx === -1) {
        noCloseParenUntil = lineEnd;
        stack.pop();
        out.push("]");
        i += 1;
        continue;
      }
      const top = stack.pop();
      if (!top) {
        out.push("]");
        i += 1;
        continue;
      }
      const urlPart = input.slice(i + 2, closeIdx).trim();
      if (top.isImage) {
        out.length = top.outIndex;
      } else if (/^https?:\/\//i.test(urlPart)) {
        const label = out.slice(top.outIndex + 1).join("");
        out.length = top.outIndex;
        if (label) out.push(label);
      } else {
        out.push(input.slice(i, closeIdx + 1));
      }
      i = closeIdx + 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function splitCleanSections(skillMd: string): DistilledSection[] {
  const bounded =
    skillMd.length > MAX_DISTILL_RAW_INPUT_CHARS ? skillMd.slice(0, MAX_DISTILL_RAW_INPUT_CHARS) : skillMd;
  let text = bounded.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = stripMarkdownMediaAndLinks(text);
  text = text.replace(/https?:\/\/\S+/g, "");
  text = text.replace(/<[^>]{1,120}>/g, " ");

  const sections: DistilledSection[] = [];
  let current: DistilledSection = { heading: null, level: 0, body: "" };
  let skipLevel: number | null = null;
  const bodyLines: string[] = [];

  const flush = (): void => {
    const body = bodyLines.join(" ").replace(/\s+/g, " ").trim();
    bodyLines.length = 0;
    if (current.heading || body) {
      sections.push({ heading: current.heading, level: current.level, body });
    }
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const hm = /^(#{1,3})\s+(.+)$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].replace(/[*`#_]/g, "").replace(/\s+/g, " ").trim();
      if (skipLevel !== null && level > skipLevel) {
        continue;
      }
      flush();
      if (SKIP_DISTILL_HEADING_RE.test(title)) {
        skipLevel = level;
        current = { heading: null, level: 0, body: "" };
      } else {
        skipLevel = null;
        current = { heading: title, level, body: "" };
      }
      continue;
    }
    if (skipLevel !== null) continue;
    if (DISCLAIMER_LINE_RE.test(line)) continue;
    if (/^\|[\s:|-]+\|$/.test(line)) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    const cleanedLine = line.replace(/^>\s*/, "").replace(/^[-*+]\s+/, "").replace(/\|/g, " ").replace(/\s+/g, " ").trim();
    if (cleanedLine) bodyLines.push(cleanedLine);
  }
  flush();
  return sections;
}

function splitSentences(text: string): string[] {
  if (!text) return [];
  const raw = text.split(/(?<=[.!?\u3002\uff01\uff1f])\s+|(?<=[\u3002\uff01\uff1f])/);
  return raw.map((s) => s.trim()).filter((s) => s.length > 0);
}

function takeSentencesUpTo(text: string, budget: number): string {
  if (budget <= 0 || !text) return "";
  if (text.length <= budget) return text;
  const sentences = splitSentences(text);
  const kept: string[] = [];
  let used = 0;
  for (const s of sentences) {
    const addLen = kept.length > 0 ? s.length + 1 : s.length;
    if (used + addLen <= budget) {
      kept.push(s);
      used += addLen;
    } else if (kept.length === 0) {
      return truncateAtWordBoundary(s, budget);
    } else {
      break;
    }
  }
  return kept.join(" ");
}

export function distillSkillMd(skillMd: string, maxChars = MAX_EMBEDDING_SKILL_MD_CHARS): string {
  if (!skillMd || maxChars <= 0) return "";
  const sections = splitCleanSections(skillMd);
  if (sections.length === 0) return "";

  const fullFormatted = sections
    .map((s) => {
      if (s.heading && s.body) return `${"#".repeat(Math.max(1, s.level))} ${s.heading}\n${s.body}`;
      if (s.heading) return `${"#".repeat(Math.max(1, s.level))} ${s.heading}`;
      return s.body;
    })
    .join("\n\n")
    .trim();

  if (fullFormatted.length <= maxChars) {
    return fullFormatted;
  }

  if (maxChars <= 600) {
    const flatText = sections.map((s) => s.body).filter(Boolean).join(" ");
    if (maxChars < 24) {
      return truncateAtWordBoundary(flatText || fullFormatted, maxChars);
    }

    const collectHeadings = (skipGeneric: boolean): string[] => {
      const seenHeadings = new Set<string>();
      const out: string[] = [];
      for (const s of sections) {
        if (!s.heading) continue;
        if (skipGeneric && s.level === 1 && out.length === 0 && sections.length > 1) continue;
        if (skipGeneric && GENERIC_OUTLINE_HEADING_RE.test(s.heading)) continue;
        const norm = s.heading.toLowerCase();
        if (seenHeadings.has(norm)) continue;
        seenHeadings.add(norm);
        out.push(s.heading);
      }
      return out;
    };

    const outlineHeadings = collectHeadings(true);
    const effectiveHeadings = outlineHeadings.length > 0 ? outlineHeadings : collectHeadings(false);

    if (effectiveHeadings.length > 0) {
      const prefix = "Topics: ";
      const outlineBudget = Math.max(prefix.length + 1, Math.floor(maxChars * 0.58));
      const picked: string[] = [];
      let outlineUsed = prefix.length;
      for (const h of effectiveHeadings) {
        const piece = picked.length > 0 ? `; ${h}` : h;
        if (outlineUsed + piece.length <= outlineBudget) {
          picked.push(h);
          outlineUsed += piece.length;
        } else if (picked.length === 0) {
          const trunc = truncateAtWordBoundary(h, outlineBudget - prefix.length);
          if (trunc) picked.push(trunc);
          break;
        }
      }
      const outlinePart = picked.length > 0 ? `${prefix}${picked.join("; ")}` : "";
      const bodyBudget = maxChars - outlinePart.length - (outlinePart ? 3 : 0);
      const firstBody = sections.find((s) => s.body.length >= 20)?.body ?? sections.find((s) => s.body)?.body ?? "";
      const bodyPart = bodyBudget >= 30 && firstBody ? takeSentencesUpTo(firstBody, bodyBudget) : "";
      const combined = outlinePart && bodyPart ? `${outlinePart} | ${bodyPart}` : outlinePart || bodyPart;
      if (combined) {
        return combined.length <= maxChars ? combined : truncateAtWordBoundary(combined, maxChars);
      }
    }

    const fallback = flatText || fullFormatted;
    const taken = takeSentencesUpTo(fallback, maxChars);
    return taken.length <= maxChars ? taken : truncateAtWordBoundary(taken, maxChars);
  }

  const cappedSections = sections.slice(0, MAX_DISTILL_SECTIONS);
  const headingCap = Math.floor(maxChars * 0.35);
  let headingChars = 0;
  const keptHeadings: (string | null)[] = cappedSections.map((s) => {
    if (!s.heading) return null;
    const hLine = `${"#".repeat(Math.max(1, s.level))} ${s.heading}`;
    if (headingChars + hLine.length + 2 <= headingCap) {
      headingChars += hLine.length + 2;
      return hLine;
    }
    return null;
  });

  const MIN_BODY_CHARS_PER_SECTION = 40;
  const maxBodySections = Math.max(1, Math.floor((maxChars - headingChars) / MIN_BODY_CHARS_PER_SECTION));
  const nonEmptyBodyIndices = cappedSections
    .map((s, i) => (s.body.length > 0 ? i : -1))
    .filter((i) => i >= 0)
    .slice(0, maxBodySections);
  const bodySet = new Set<number>(nonEmptyBodyIndices);
  const bodyAlloc = new Array<number>(cappedSections.length).fill(0);
  const activeSectionCount = cappedSections.filter((_, i) => Boolean(keptHeadings[i]) || bodySet.has(i)).length;
  const separatorOverhead = Math.min(Math.floor(maxChars * 0.15), Math.max(0, activeSectionCount - 1) * 2);
  let remaining = Math.max(0, maxChars - headingChars - separatorOverhead);

  if (nonEmptyBodyIndices.length > 0 && remaining > 0) {
    const active = new Set<number>(nonEmptyBodyIndices);
    while (active.size > 0 && remaining > 0) {
      let totalWeight = 0;
      for (const idx of active) {
        totalWeight += idx === 0 ? 1.5 : 1;
      }
      let allocatedAny = false;
      for (const idx of [...active]) {
        const w = idx === 0 ? 1.5 : 1;
        const share = Math.max(1, Math.floor((remaining * w) / totalWeight));
        const need = cappedSections[idx].body.length - bodyAlloc[idx];
        const give = Math.min(need, share, remaining);
        if (give > 0) {
          bodyAlloc[idx] += give;
          remaining -= give;
          allocatedAny = true;
        }
        if (bodyAlloc[idx] >= cappedSections[idx].body.length) {
          active.delete(idx);
        }
      }
      if (!allocatedAny) break;
    }
  }

  const outParts: string[] = [];
  for (let i = 0; i < cappedSections.length; i += 1) {
    const h = keptHeadings[i];
    const b = bodyAlloc[i] > 0 ? takeSentencesUpTo(cappedSections[i].body, bodyAlloc[i]) : "";
    if (h && b) outParts.push(`${h}\n${b}`);
    else if (h) outParts.push(h);
    else if (b) outParts.push(b);
  }
  const assembled = outParts.join("\n\n").trim();
  if (!assembled) {
    return truncateAtWordBoundary(fullFormatted, maxChars);
  }
  return assembled.length <= maxChars ? assembled : truncateAtWordBoundary(assembled, maxChars);
}

export function buildV4EmbeddingDocument(input: {
  name: string;
  summary: string;
  expectedInput: string;
  capabilities: readonly string[];
  markets: readonly string[];
  assetClasses: readonly string[];
  investmentPhilosophy: readonly string[];
  dataProviders: readonly string[];
  envVars: readonly string[];
  executionMode: string;
  dataInput: string;
  accessTier: string;
  skillMd: string;
}): string {
  const mktText = input.markets.map((m) => EMBED_MARKET_LABELS[m] ?? m).join(", ");
  const assetText = input.assetClasses.map((a) => EMBED_ASSET_LABELS[a] ?? a).join(", ");
  const philText = input.investmentPhilosophy.filter((f) => f !== "Neutral").join(", ");
  const sourcesText = [...new Set([...input.dataProviders, ...input.envVars.slice(0, 6)])].join(", ");
  const execProfile = [
    EMBED_MODE_LABELS[input.executionMode] ?? input.executionMode,
    EMBED_DATA_LABELS[input.dataInput] ?? input.dataInput,
    EMBED_ACCESS_LABELS[input.accessTier] ?? input.accessTier,
  ]
    .filter(Boolean)
    .join("; ");
  const distilledBody = distillSkillMd(input.skillMd, MAX_EMBEDDING_SKILL_MD_CHARS);

  const lines = [
    input.summary.trim(),
    input.expectedInput.trim() ? `Expected input: ${input.expectedInput.trim()}` : "",
    input.capabilities.length > 0 ? `Capabilities: ${input.capabilities.join("; ")}` : "",
    mktText ? `Markets: ${mktText}` : "",
    assetText ? `Asset classes: ${assetText}` : "",
    philText ? `Investment philosophy: ${philText}` : "",
    sourcesText ? `Data sources: ${sourcesText}` : "",
    execProfile ? `Execution profile: ${execProfile}` : "",
    distilledBody ? `Details:\n${distilledBody}` : "",
  ].filter(Boolean);

  return formatEmbeddingDocument(input.name, lines.join("\n"));
}

export function loadV4SearchDocuments(db: DatabaseSync): SearchDocumentSummary[] {
  const objCols = getV4TableColumns(db, "objects");
  const verCols = getV4TableColumns(db, "object_versions");
  const starsExpr = objCols.has("stars") ? "o.stars" : "0 AS stars";
  const philExpr = verCols.has("investment_philosophy") ? "v.investment_philosophy" : `'["Neutral"]'`;
  const expectedInputExpr = verCols.has("expected_input") ? "v.expected_input" : "''";
  const liveTradingExpr = verCols.has("live_trading") ? "v.live_trading" : "'none'";
  const secStatusExpr = verCols.has("security_status") ? "v.security_status" : "'clean'";

  const rows = db
    .prepare(
      `SELECT o.object_id, o.primary_version_id, o.name, o.summary, o.language, o.downloads, ${starsExpr}, o.last_updated, o.embedding,
              v.published_at, v.root_dir, v.execution_mode, v.data_input, v.scripts_count, ${secStatusExpr} AS security_status, v.implementation_quality,
              ${liveTradingExpr} AS live_trading, v.access_tier, v.markets, v.asset_classes,
              ${philExpr} AS investment_philosophy,
              v.data_providers, ${expectedInputExpr} AS expected_input, v.capabilities, v.limitations, v.credentials, v.config_env_vars,
              v.skill_md, v.entry_path
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id`,
    )
    .all() as {
      object_id: string;
      primary_version_id: string;
      name: string;
      summary: string;
      language: string;
      downloads: number;
      stars: number;
      last_updated: string;
      published_at: string;
      root_dir: string;
      embedding: Uint8Array;
      execution_mode: string;
      data_input: string;
      scripts_count: number;
      security_status: string;
      implementation_quality: string;
      live_trading: string;
      access_tier: string;
      markets: string;
      asset_classes: string;
      investment_philosophy: string;
      data_providers: string;
      expected_input: string;
      capabilities: string;
      limitations: string;
      credentials: string;
      config_env_vars: string;
      skill_md: string;
      entry_path: string;
    }[];

  const srcRows = db
    .prepare("SELECT object_id, version_id, platform, url, raw_id, author, stars, downloads, fetched_at FROM object_sources")
    .all() as {
      object_id: string;
      version_id: string | null;
      platform: string;
      url: string;
      raw_id: string;
      author: string;
      stars: number | null;
      downloads: number;
      fetched_at: string | null;
    }[];
  const sourcesByObj = new Map<
    string,
    {
      versionId: string | null;
      platform: string;
      url: string;
      rawId: string;
      author: string;
      stars: number | null;
      downloads: number;
      fetchedAt: string | null;
    }[]
  >();
  for (const s of srcRows) {
    const arr = sourcesByObj.get(s.object_id) ?? [];
    arr.push({
      versionId: s.version_id,
      platform: s.platform,
      url: s.url,
      rawId: s.raw_id,
      author: s.author,
      stars: s.stars,
      downloads: s.downloads,
      fetchedAt: s.fetched_at,
    });
    sourcesByObj.set(s.object_id, arr);
  }

  return rows.map((r) => {
    const creds = parseV4Credentials(r.credentials);
    const objSources = sourcesByObj.get(r.object_id) ?? [];
    const primarySourceUrl =
      objSources.find((s) => s.versionId === r.primary_version_id)?.url ?? objSources.at(0)?.url ?? null;
    const resolvedName = repairCorruptedSkillName(r.name, r.skill_md, null, r.entry_path, primarySourceUrl);
    const installSummary = deriveInstallSummaryFromSources(
      objSources,
      r.primary_version_id,
      null,
      resolvedName,
    );
    const resolvedStars =
      typeof r.stars === "number" && Number.isFinite(r.stars) && r.stars > 0
        ? Math.trunc(r.stars)
        : computeObjectStars(objSources);
    const envVars = [
      ...new Set([
        ...creds.map((c) => c.envVar).filter((x): x is string => typeof x === "string" && x.length > 0),
        ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
      ]),
    ];
    const primaryVerSrcs = objSources.filter((s) => s.versionId === r.primary_version_id);
    const effectiveDateSrcs = primaryVerSrcs.length > 0 ? primaryVerSrcs : objSources;
    return {
      objectId: r.object_id,
      name: resolvedName,
      summary: r.summary,
      executionMode: r.execution_mode,
      accessTier: r.access_tier,
      language: r.language,
      lastUpdated:
        resolveTrustedVersionPublishedAt(
          (r.published_at && r.published_at.trim()) || r.last_updated,
          effectiveDateSrcs,
          r.root_dir,
        ) ?? "",
      cardMode: r.execution_mode,
      cardDataInput: normalizeDataInput(r.data_input),
      installReadiness: installSummary.readiness,
      scriptsCount: typeof r.scripts_count === "number" && Number.isFinite(r.scripts_count) ? r.scripts_count : 0,
      securityStatus: r.security_status || "clean",
      implementationQuality: normalizeImplQuality(r.implementation_quality),
      liveTrading: r.live_trading || "none",
      cardExpectedInput: r.expected_input || undefined,
      cardCapabilities: parseStringArray(r.capabilities).slice(0, 5),
      cardLimitations: parseStringArray(r.limitations).slice(0, 3),
      cardDistilledMd: distillSkillMd(r.skill_md, MAX_STAGE2_SKILL_MD_CHARS) || undefined,
      markets: normalizeV4Markets(parseStringArray(r.markets)),
      assetClasses: parseStringArray(r.asset_classes),
      investmentPhilosophy: parseStringArray(r.investment_philosophy),
      dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
      tags: [],
      envVars,
      downloads: r.downloads,
      stars: resolvedStars,
      skillMdHead: (r.skill_md || "").slice(0, 500),
      embedding: r.embedding,
    };
  });
}
