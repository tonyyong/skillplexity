import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { needsSkillMdNameRepair, repairCorruptedSkillName } from "../parser/formats/generic.js";
import { formatEmbeddingDocument } from "./gemini-client.js";
import {
  distillSkillMd,
  MAX_DISTILL_RAW_INPUT_CHARS,
  MAX_EMBEDDING_SKILL_MD_CHARS,
  MAX_STAGE2_SKILL_MD_CHARS,
} from "./markdown-distill.js";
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
  summarizeCompanionFiles,
  SYSTEM_POSIX_ENV_VARS,
  type CompanionFileInventoryInput,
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

export const V4_MARKETS = ["CN_A", "HK", "US", "JP", "EU", "UK", "CA", "GLOBAL", "OTHER"] as const;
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

export function getV4TableColumns(
  db: DatabaseSync,
  tableName: "objects" | "object_versions" | "object_sources" | "interfaces",
): Set<string> {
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

    CREATE TABLE IF NOT EXISTS interfaces (
      interface_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '[]',
      kind TEXT NOT NULL,
      official_status TEXT NOT NULL,
      side_effect_class TEXT NOT NULL,
      access_tier TEXT NOT NULL,
      auth_type TEXT NOT NULL,
      purpose TEXT NOT NULL,
      datasets_by_tier TEXT NOT NULL DEFAULT '{}',
      scope TEXT NOT NULL DEFAULT '{}',
      base_hosts TEXT NOT NULL DEFAULT '[]',
      env_var_patterns TEXT NOT NULL DEFAULT '[]',
      package_names TEXT NOT NULL DEFAULT '{}',
      mcp_names TEXT NOT NULL DEFAULT '[]',
      api_versions TEXT NOT NULL DEFAULT '[]',
      wraps_interface_ids TEXT NOT NULL DEFAULT '[]',
      free_tier_limits TEXT NOT NULL DEFAULT '',
      docs_url TEXT NOT NULL DEFAULT '',
      discovered_from TEXT NOT NULL DEFAULT '',
      linked_skill_count INTEGER NOT NULL DEFAULT 0,
      verification_status TEXT NOT NULL DEFAULT 'l1_docs_reachable',
      last_verified_at TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      embedding_hash TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_interfaces_linked_cnt ON interfaces(linked_skill_count DESC);
    CREATE INDEX IF NOT EXISTS idx_interfaces_tier ON interfaces(access_tier, verification_status);

    CREATE TABLE IF NOT EXISTS object_version_interfaces (
      version_id TEXT NOT NULL,
      interface_id TEXT NOT NULL,
      requirement TEXT NOT NULL DEFAULT 'required',
      observed_version TEXT,
      PRIMARY KEY (version_id, interface_id),
      FOREIGN KEY (version_id) REFERENCES object_versions(version_id) ON DELETE CASCADE,
      FOREIGN KEY (interface_id) REFERENCES interfaces(interface_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ovi_iface ON object_version_interfaces(interface_id, version_id);
  `);

  invalidateTableColumnsCache(db);
  const objCols = getV4TableColumns(db, "objects");
  if (!objCols.has("stars")) {
    db.exec("ALTER TABLE objects ADD COLUMN stars INTEGER NOT NULL DEFAULT 0;");
  }
  const ifaceCols = getV4TableColumns(db, "interfaces");
  if (!ifaceCols.has("embedding")) {
    db.exec("ALTER TABLE interfaces ADD COLUMN embedding BLOB;");
  }
  if (!ifaceCols.has("embedding_hash")) {
    db.exec("ALTER TABLE interfaces ADD COLUMN embedding_hash TEXT NOT NULL DEFAULT '';");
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
          `SELECT o.object_id, o.name, o.summary, v.capabilities, v.expected_input, v.credentials, v.config_env_vars, v.data_providers, v.skill_md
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
        data_providers: string;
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
          dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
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
  ensureV4BrowseCoveringIndexes(db);
  v4DbCache.delete(db);
}

export function ensureV4BrowseCoveringIndexes(
  db: DatabaseSync,
  opts: { forceAnalyze?: boolean } = {},
): void {
  const objCols = getV4TableColumns(db, "objects");
  const verCols = getV4TableColumns(db, "object_versions");
  if (
    objCols.has("downloads") &&
    objCols.has("stars") &&
    objCols.has("installs") &&
    objCols.has("object_id") &&
    objCols.has("primary_version_id") &&
    objCols.has("language")
  ) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_v4_objects_browse_dl ON objects(downloads DESC, stars DESC, installs DESC, object_id ASC, primary_version_id, language);",
    );
  }
  const searchLeanCols = [
    "version_id",
    "security_status",
    "implementation_quality",
    "published_at",
    "root_dir",
    "execution_mode",
    "data_input",
    "scripts_count",
    "live_trading",
    "access_tier",
    "markets",
    "asset_classes",
    "investment_philosophy",
    "data_providers",
    "outbound_hosts",
    "credentials",
    "config_env_vars",
    "entry_path",
  ];
  const hasSearchLeanCols = searchLeanCols.every((col) => verCols.has(col));
  if (hasSearchLeanCols) {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_v4_versions_search_lean ON object_versions(${searchLeanCols.join(", ")});`,
    );
  }
  const hasBrowseCoverCols =
    verCols.has("version_id") &&
    verCols.has("security_status") &&
    verCols.has("implementation_quality") &&
    verCols.has("execution_mode") &&
    verCols.has("access_tier") &&
    verCols.has("markets") &&
    verCols.has("investment_philosophy") &&
    verCols.has("asset_classes");
  if (hasBrowseCoverCols) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_v4_versions_browse_cover ON object_versions(version_id, security_status, implementation_quality, execution_mode, access_tier, markets, investment_philosophy, asset_classes);",
    );
  }
  let recreatedBrowseCover = false;
  if (hasSearchLeanCols && hasBrowseCoverCols) {
    const idxRows = db
      .prepare(
        "SELECT name, rowid FROM sqlite_master WHERE type = 'index' AND name IN ('idx_v4_versions_search_lean', 'idx_v4_versions_browse_cover')",
      )
      .all() as { name: string; rowid: number }[];
    const leanRowId = idxRows.find((r) => r.name === "idx_v4_versions_search_lean")?.rowid ?? -1;
    const browseRowId = idxRows.find((r) => r.name === "idx_v4_versions_browse_cover")?.rowid ?? -1;
    if (leanRowId > 0 && browseRowId > 0 && browseRowId < leanRowId) {
      db.exec("DROP INDEX idx_v4_versions_browse_cover;");
      db.exec(
        "CREATE INDEX idx_v4_versions_browse_cover ON object_versions(version_id, security_status, implementation_quality, execution_mode, access_tier, markets, investment_philosophy, asset_classes);",
      );
      recreatedBrowseCover = true;
    }
  }
  if (opts.forceAnalyze) {
    db.exec("ANALYZE");
    return;
  }
  const hasObjects = Boolean(db.prepare("SELECT 1 FROM objects LIMIT 1").get());
  if (!hasObjects) return;
  let hasBrowseStats = !hasBrowseCoverCols;
  let hasSearchLeanStats = !hasSearchLeanCols;
  if (hasTable(db, "sqlite_stat1")) {
    if (hasBrowseCoverCols) {
      hasBrowseStats = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_stat1 WHERE idx = 'idx_v4_versions_browse_cover' LIMIT 1")
          .get(),
      );
    }
    if (hasSearchLeanCols) {
      hasSearchLeanStats = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_stat1 WHERE idx = 'idx_v4_versions_search_lean' LIMIT 1")
          .get(),
      );
    }
  }
  if (recreatedBrowseCover || !hasBrowseStats || !hasSearchLeanStats) {
    db.exec("ANALYZE");
  }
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
  const fileTreeEntries: CompanionFileInventoryInput[] = [];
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
        const rawSize =
          item && typeof item === "object" && typeof (item as { size?: unknown }).size === "number"
            ? (item as { size: number }).size
            : undefined;
        const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
        if (!norm) continue;
        fileTreePaths.add(norm);
        fileTreeEntries.push({ path: norm, size: rawSize });
        const base = path.posix.basename(norm);
        if (base) fileTreeBasenames.add(base);
      }
    }
  } catch {
  }
  const SCRIPT_PATH_TOKEN_RE = /(?:^|[\s"'=])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:py|sh|bash|zsh|fish|ksh|csh|js|mjs|cjs|ts|tsx|jsx|rb|r|go|pl|pm|php|lua|jl|ps1|psm1|psd1|cmd|bat|vbs|wsf))(?=$|[\s"'])/gi;
  const SCRIPT_RUNNER_FIRST_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py|node(?:js)?|tsx|ts-node|bun|bunx|deno|bash|sh|zsh|fish|ksh|csh|ruby|perl|php|lua|julia|rscript|go|uv|\.{1,2}\/|scripts\/)/i;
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

  const parsedPipelineMeta = (() => {
    try {
      const parsed = JSON.parse(ver.pipeline_meta || "{}") as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  })();
  const packageSource: "zip" | "db_metadata_only" = ver.package_source === "zip" ? "zip" : "db_metadata_only";
  const companionSummary = summarizeCompanionFiles({
    entries: fileTreeEntries,
    entryPath: ver.entry_path,
    scriptsCount: ver.scripts_count,
    packageSource,
    warnings,
    packMode: typeof parsedPipelineMeta.packMode === "string" ? parsedPipelineMeta.packMode : null,
    omittedDocsCount:
      typeof parsedPipelineMeta.omittedDocsCount === "number" ? parsedPipelineMeta.omittedDocsCount : null,
  });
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
      companionFilesCount: companionSummary.companionFilesCount,
      companionAnalysisCoverage: companionSummary.companionAnalysisCoverage,
      ...(companionSummary.entryDocName !== "SKILL.md" ? { entryDocName: companionSummary.entryDocName } : {}),
      hasManifest,
      packageSource,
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

export const MAX_V4_FTS_SKILL_MD_CHARS = 24_000;

export function upsertV4FtsRow(
  db: DatabaseSync,
  doc: {
    objectId: string;
    name: string;
    summary: string;
    capabilities: readonly string[];
    expectedInput: string;
    envVars: readonly string[];
    dataProviders?: readonly string[];
    skillMd: string;
  },
): void {
  const providerTokens = (doc.dataProviders ?? []).map((p) => tokenizeForFts(p)).filter(Boolean);
  const envAndProviders = [...doc.envVars, ...providerTokens].join(" ").trim();
  db.prepare("DELETE FROM objects_fts WHERE object_id = ?").run(doc.objectId);
  db.prepare("INSERT INTO objects_fts (object_id, name, summary, capabilities, expected_input, env_vars, skill_md) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    doc.objectId,
    tokenizeForFts(doc.name),
    tokenizeForFts(doc.summary),
    tokenizeForFts(doc.capabilities.join(" ")),
    tokenizeForFts(doc.expectedInput),
    envAndProviders,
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
  OTHER: "Other regional market (OTHER)",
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

export {
  distillSkillMd,
  MAX_DISTILL_RAW_INPUT_CHARS,
  MAX_EMBEDDING_SKILL_MD_CHARS,
  MAX_STAGE2_SKILL_MD_CHARS,
};

export function visibleV4ObjectWhere(db: DatabaseSync): string {
  const verCols = getV4TableColumns(db, "object_versions");
  const secClause = verCols.has("security_status")
    ? "COALESCE(v.security_status, 'clean') != 'suspicious' AND "
    : "";
  return `${secClause}COALESCE(v.implementation_quality, '') != 'stub_or_mock'`;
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

interface V4SearchDocRow {
  row_id?: number;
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
  outbound_hosts: string;
  expected_input?: string;
  capabilities?: string;
  limitations?: string;
  credentials: string;
  config_env_vars: string;
  skill_md?: string;
  entry_path: string;
}

interface V4SearchSourceLite {
  versionId: string | null;
  platform: string;
  url: string;
  rawId?: string;
  author?: string;
  stars: number | null;
  downloads?: number;
  fetchedAt: string | null;
}

function loadV4SearchSources(
  db: DatabaseSync,
  lean: boolean,
): Map<string, V4SearchSourceLite[]> {
  const srcCols = getV4TableColumns(db, "object_sources");
  const srcStarsExpr = srcCols.has("stars") ? "stars" : "NULL AS stars";
  const sourcesByObj = new Map<string, V4SearchSourceLite[]>();
  if (lean) {
    const srcRows = db
      .prepare(`SELECT object_id, version_id, platform, url, ${srcStarsExpr}, fetched_at FROM object_sources`)
      .all() as {
        object_id: string;
        version_id: string | null;
        platform: string;
        url: string;
        stars: number | null;
        fetched_at: string | null;
      }[];
    for (const s of srcRows) {
      const arr = sourcesByObj.get(s.object_id) ?? [];
      arr.push({
        versionId: s.version_id,
        platform: s.platform,
        url: s.url,
        stars: s.stars,
        fetchedAt: s.fetched_at,
      });
      sourcesByObj.set(s.object_id, arr);
    }
  } else {
    const srcRows = db
      .prepare(
        `SELECT object_id, version_id, platform, url, raw_id, author, ${srcStarsExpr}, downloads, fetched_at FROM object_sources`,
      )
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
  }
  return sourcesByObj;
}

export function buildV4SearchSelectSql(
  db: DatabaseSync,
  lean: boolean,
  keyset: "none" | "first" | "next",
): string {
  const objCols = getV4TableColumns(db, "objects");
  const verCols = getV4TableColumns(db, "object_versions");
  const starsExpr = objCols.has("stars") ? "o.stars" : "0 AS stars";
  const philExpr = verCols.has("investment_philosophy") ? "v.investment_philosophy" : `'["Neutral"]'`;
  const expectedInputExpr = verCols.has("expected_input") ? "v.expected_input" : "''";
  const outboundHostsExpr = verCols.has("outbound_hosts") ? "v.outbound_hosts" : "'[]'";
  const liveTradingExpr = verCols.has("live_trading") ? "v.live_trading" : "'none'";
  const secStatusExpr = verCols.has("security_status") ? "v.security_status" : "'clean'";
  const rowidCol = keyset !== "none" ? "o.rowid AS row_id, " : "";
  const whereParts: string[] = [];
  if (keyset === "next") whereParts.push("o.rowid > ?");
  if (lean) whereParts.push(visibleV4ObjectWhere(db));
  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
  const tail = keyset !== "none" ? "ORDER BY o.rowid ASC LIMIT ?" : "";

  if (lean) {
    return `SELECT ${rowidCol}o.object_id, o.primary_version_id, o.name, o.summary, o.language, o.downloads, ${starsExpr}, o.last_updated, o.embedding,
                v.published_at, v.root_dir, v.execution_mode, v.data_input, v.scripts_count, ${secStatusExpr} AS security_status, v.implementation_quality,
                ${liveTradingExpr} AS live_trading, v.access_tier, v.markets, v.asset_classes,
                ${philExpr} AS investment_philosophy,
                v.data_providers, ${outboundHostsExpr} AS outbound_hosts, v.credentials, v.config_env_vars, v.entry_path
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         ${whereClause}
         ${tail}`;
  }

  return `SELECT ${rowidCol}o.object_id, o.primary_version_id, o.name, o.summary, o.language, o.downloads, ${starsExpr}, o.last_updated, o.embedding,
              v.published_at, v.root_dir, v.execution_mode, v.data_input, v.scripts_count, ${secStatusExpr} AS security_status, v.implementation_quality,
              ${liveTradingExpr} AS live_trading, v.access_tier, v.markets, v.asset_classes,
              ${philExpr} AS investment_philosophy,
              v.data_providers, ${outboundHostsExpr} AS outbound_hosts, ${expectedInputExpr} AS expected_input, v.capabilities, v.limitations, v.credentials, v.config_env_vars,
              v.skill_md, v.entry_path
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id
       ${whereClause}
       ${tail}`;
}

function loadSuspectSkillMdHeads(
  db: DatabaseSync,
  rows: readonly V4SearchDocRow[],
): Map<string, string> {
  const out = new Map<string, string>();
  const suspectIds: string[] = [];
  for (const r of rows) {
    if (needsSkillMdNameRepair(r.name)) {
      suspectIds.push(r.object_id);
    }
  }
  if (suspectIds.length === 0) return out;
  const unique = [...new Set(suspectIds)];
  const CHUNK = 200;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const mdRows = db
      .prepare(
        `SELECT o.object_id, substr(v.skill_md, 1, 2500) AS skill_md
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE o.object_id IN (${placeholders})`,
      )
      .all(...slice) as { object_id: string; skill_md: string | null }[];
    for (const mr of mdRows) {
      if (mr.skill_md) out.set(mr.object_id, mr.skill_md);
    }
  }
  return out;
}

function mapV4SearchDocumentRow(
  r: V4SearchDocRow,
  sourcesByObj: ReadonlyMap<string, V4SearchSourceLite[]>,
  lean: boolean,
  suspectSkillMdById?: ReadonlyMap<string, string>,
): SearchDocumentSummary {
  const creds = parseV4Credentials(r.credentials);
  const objSources = sourcesByObj.get(r.object_id) ?? [];
  const primarySourceUrl =
    objSources.find((s) => s.versionId === r.primary_version_id)?.url ?? objSources.at(0)?.url ?? null;
  const skillMd = lean ? (suspectSkillMdById?.get(r.object_id) ?? "") : (r.skill_md ?? "");
  const resolvedName = repairCorruptedSkillName(r.name, skillMd, null, r.entry_path, primarySourceUrl);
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
  const lastUpdated =
    resolveTrustedVersionPublishedAt(
      (r.published_at && r.published_at.trim()) || r.last_updated,
      effectiveDateSrcs,
      r.root_dir,
    ) ?? "";

  if (lean) {
    return {
      objectId: r.object_id,
      primaryVersionId: r.primary_version_id,
      entryPath: r.entry_path,
      isLean: true,
      name: resolvedName,
      summary: r.summary,
      executionMode: r.execution_mode,
      accessTier: r.access_tier,
      language: r.language,
      lastUpdated,
      cardMode: r.execution_mode,
      cardDataInput: normalizeDataInput(r.data_input),
      scriptsCount: typeof r.scripts_count === "number" && Number.isFinite(r.scripts_count) ? r.scripts_count : 0,
      securityStatus: r.security_status || "clean",
      implementationQuality: normalizeImplQuality(r.implementation_quality),
      liveTrading: r.live_trading || "none",
      markets: normalizeV4Markets(parseStringArray(r.markets)),
      assetClasses: parseStringArray(r.asset_classes),
      investmentPhilosophy: parseStringArray(r.investment_philosophy),
      dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
      outboundHosts: parseStringArray(r.outbound_hosts).slice(0, 8),
      tags: [],
      envVars,
      downloads: r.downloads,
      stars: resolvedStars,
      skillMdHead: "",
      embedding: r.embedding,
    };
  }

  const fullSources = objSources.map((s) => ({
    versionId: s.versionId,
    platform: s.platform,
    url: s.url,
    rawId: s.rawId ?? "",
    author: s.author ?? "",
    downloads: s.downloads ?? 0,
  }));
  const installSummary = deriveInstallSummaryFromSources(
    fullSources,
    r.primary_version_id,
    null,
    resolvedName,
  );
  return {
    objectId: r.object_id,
    primaryVersionId: r.primary_version_id,
    entryPath: r.entry_path,
    name: resolvedName,
    summary: r.summary,
    executionMode: r.execution_mode,
    accessTier: r.access_tier,
    language: r.language,
    lastUpdated,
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
    cardDistilledMd: distillSkillMd(skillMd, MAX_STAGE2_SKILL_MD_CHARS) || undefined,
    markets: normalizeV4Markets(parseStringArray(r.markets)),
    assetClasses: parseStringArray(r.asset_classes),
    investmentPhilosophy: parseStringArray(r.investment_philosophy),
    dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
    outboundHosts: parseStringArray(r.outbound_hosts).slice(0, 8),
    tags: [],
    envVars,
    downloads: r.downloads,
    stars: resolvedStars,
    skillMdHead: skillMd.slice(0, 500),
    embedding: r.embedding,
  };
}

export function loadV4SearchDocuments(
  db: DatabaseSync,
  opts?: { lean?: boolean },
): SearchDocumentSummary[] {
  const lean = Boolean(opts?.lean);
  const sourcesByObj = loadV4SearchSources(db, lean);
  if (!lean) {
    const rows = db.prepare(buildV4SearchSelectSql(db, false, "none")).all() as unknown as V4SearchDocRow[];
    return rows.map((r) => mapV4SearchDocumentRow(r, sourcesByObj, false));
  }
  const firstStmt = db.prepare(buildV4SearchSelectSql(db, true, "first"));
  const nextStmt = db.prepare(buildV4SearchSelectSql(db, true, "next"));
  const out: SearchDocumentSummary[] = [];
  let hasCursor = false;
  let lastRowId = 0;
  const BATCH_SIZE = 500;
  for (;;) {
    const chunk = (
      hasCursor ? nextStmt.all(lastRowId, BATCH_SIZE) : firstStmt.all(BATCH_SIZE)
    ) as unknown as V4SearchDocRow[];
    if (chunk.length === 0) break;
    const suspectMd = loadSuspectSkillMdHeads(db, chunk);
    for (const r of chunk) {
      out.push(mapV4SearchDocumentRow(r, sourcesByObj, true, suspectMd));
    }
    hasCursor = true;
    lastRowId = chunk[chunk.length - 1].row_id ?? lastRowId;
    if (chunk.length < BATCH_SIZE) break;
  }
  return out;
}

export interface V4SearchLoadStats {
  dbReadMs: number;
  mapMs: number;
  docsCount: number;
}

export async function loadV4SearchDocumentsChunked(
  db: DatabaseSync,
  opts?: { lean?: boolean; chunkSize?: number; onStats?: (stats: V4SearchLoadStats) => void },
): Promise<SearchDocumentSummary[]> {
  const lean = opts?.lean ?? true;
  const step = Math.max(100, opts?.chunkSize ?? 500);
  const tSrcStart = Date.now();
  const sourcesByObj = loadV4SearchSources(db, lean);
  const firstStmt = db.prepare(buildV4SearchSelectSql(db, lean, "first"));
  const nextStmt = db.prepare(buildV4SearchSelectSql(db, lean, "next"));
  let dbReadMs = Date.now() - tSrcStart;
  let mapMs = 0;
  const out: SearchDocumentSummary[] = [];
  let hasCursor = false;
  let lastRowId = 0;
  for (;;) {
    const tQueryStart = Date.now();
    const chunk = (
      hasCursor ? nextStmt.all(lastRowId, step) : firstStmt.all(step)
    ) as unknown as V4SearchDocRow[];
    if (chunk.length === 0) {
      dbReadMs += Date.now() - tQueryStart;
      break;
    }
    const suspectMd = lean ? loadSuspectSkillMdHeads(db, chunk) : undefined;
    dbReadMs += Date.now() - tQueryStart;
    const tMapStart = Date.now();
    for (const r of chunk) {
      out.push(mapV4SearchDocumentRow(r, sourcesByObj, lean, suspectMd));
    }
    mapMs += Date.now() - tMapStart;
    hasCursor = true;
    lastRowId = chunk[chunk.length - 1].row_id ?? lastRowId;
    if (chunk.length < step) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  opts?.onStats?.({ dbReadMs, mapMs, docsCount: out.length });
  return out;
}
