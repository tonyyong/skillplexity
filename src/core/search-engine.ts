import type { DatabaseSync } from "node:sqlite";
import {
  dotInt8,
  formatEmbeddingQuery,
  type DecisionQuestion,
  type GeminiV3Client,
} from "./gemini-client.js";

export interface SearchFilters {
  market?: string;
  contentType?: string;
  family?: string;
  authTier?: string;
  accessPricing?: string;
  assetClass?: string;
  language?: string;
  updatedWithin?: string;
}

const UPDATED_WINDOW_DAYS: Readonly<Record<string, number>> = {
  "1d": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

export function updatedSinceCutoffIso(updatedWithin?: string, nowMs = Date.now()): string | null {
  if (!updatedWithin) return null;
  const days = UPDATED_WINDOW_DAYS[updatedWithin];
  if (!days) return null;
  return new Date(nowMs - days * 86_400_000).toISOString();
}

export interface SearchDocumentSummary {
  objectId: string;
  name: string;
  summary: string;
  contentType: string;
  authTier: string;
  markets: string[];
  assetClasses: string[];
  tags: string[];
  envVars: string[];
  downloads: number;
  skillMdHead: string;
  embedding: Uint8Array;
}

export interface SearchHit {
  objectId: string;
  name: string;
  likelihood: number;
  cosine: number;
  ftsRank: number | null;
  rrfScore: number;
}

export interface SearchPageResult {
  query: string;
  page: number;
  pageSize: number;
  items: SearchHit[];
  hasMore: boolean;
  abstained: boolean;
  poolSize: number;
  verifiedSoFar: number;
  stage1Ms: number;
  stage2Ms: number;
  decisionCalls: number;
  decisionInputTokens: number;
}

export interface HybridSearchConfig {
  maxPoolSize: number;
  windowSize: number;
  coarseCosineFloor: number;
  relevanceThreshold: number;
  rrfK: number;
  cacheTtlMs: number;
  maxCacheEntries: number;
  maxPage: number;
  maxDecisionCallsPerSearch: number;
  maxQueryChars: number;
}

export const DEFAULT_SEARCH_CONFIG: HybridSearchConfig = {
  maxPoolSize: 500,
  windowSize: 36,
  coarseCosineFloor: 0.42,
  relevanceThreshold: 0.72,
  rrfK: 60,
  cacheTtlMs: 5 * 60_000,
  maxCacheEntries: 128,
  maxPage: 10,
  maxDecisionCallsPerSearch: 3,
  maxQueryChars: 300,
};

const CJK_RUN_RE = /[\u4e00-\u9fff]+/gu;

export function tokenizeForFts(text: string): string {
  return text.replace(CJK_RUN_RE, (run) => {
    const chars = Array.from(run);
    if (chars.length <= 1) return ` ${run} `;
    const grams: string[] = [];
    for (let i = 0; i < chars.length - 1; i += 1) {
      grams.push(`${chars[i]}${chars[i + 1]}`);
    }
    return ` ${grams.join(" ")} `;
  });
}

const EXACT_IDENT_RE = /\b(?:[A-Z][A-Z0-9_]{3,}|[a-z]+_[a-z0-9_]{2,}|[A-Z][a-z]+[A-Z][A-Za-z0-9_]*)\b/g;

export function extractExactIdentifiers(query: string): string[] {
  const hits = query.match(EXACT_IDENT_RE) ?? [];
  return [...new Set(hits)];
}

function buildFtsMatchExpression(query: string): string {
  const tokenized = tokenizeForFts(query);
  const rawTerms = tokenized
    .split(/[^\p{L}\p{N}_]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 || /[\u4e00-\u9fff]/u.test(t));
  const unique = [...new Set(rawTerms)].slice(0, 16);
  if (unique.length === 0) return "";
  return unique.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

interface PoolCandidate {
  objectId: string;
  cosine: number;
  ftsRank: number | null;
  exactIdentHit: boolean;
  rrfScore: number;
}

interface CachedSearchSession {
  createdAt: number;
  pool: PoolCandidate[];
  nextWindowOffset: number;
  verified: SearchHit[];
  tailExhausted: boolean;
  lock: Promise<void>;
}

export class HybridSearchEngine {
  private readonly db: DatabaseSync;
  private readonly client: GeminiV3Client;
  private readonly config: HybridSearchConfig;
  private readonly docsById = new Map<string, SearchDocumentSummary>();
  private readonly allDocs: SearchDocumentSummary[] = [];
  private readonly sessionCache = new Map<string, CachedSearchSession>();
  private readonly inFlightBuilds = new Map<string, Promise<{ session: CachedSearchSession; stage1Ms: number }>>();
  private readonly queryEmbedCache = new Map<string, { vec: Float32Array; at: number }>();

  constructor(
    db: DatabaseSync,
    client: GeminiV3Client,
    docs: readonly SearchDocumentSummary[],
    config: Partial<HybridSearchConfig> = {},
  ) {
    this.db = db;
    this.client = client;
    this.config = { ...DEFAULT_SEARCH_CONFIG, ...config };
    for (const d of docs) {
      this.docsById.set(d.objectId, d);
      this.allDocs.push(d);
    }
  }

  private cacheKey(query: string, filters: SearchFilters): string {
    return JSON.stringify([
      query.trim().toLowerCase(),
      filters.market ?? "",
      filters.contentType ?? "",
      filters.family ?? "",
      filters.authTier ?? "",
      filters.accessPricing ?? "",
      filters.assetClass ?? "",
      filters.language ?? "",
      filters.updatedWithin ?? "",
    ]);
  }

  private async getQueryEmbedding(query: string): Promise<Float32Array> {
    const key = query.trim().toLowerCase();
    const cached = this.queryEmbedCache.get(key);
    if (cached && Date.now() - cached.at < this.config.cacheTtlMs) {
      return cached.vec;
    }
    const vec = await this.client.embedText(formatEmbeddingQuery(query), 768);
    if (this.queryEmbedCache.size >= this.config.maxCacheEntries) {
      const oldest = this.queryEmbedCache.keys().next().value;
      if (oldest !== undefined) this.queryEmbedCache.delete(oldest);
    }
    this.queryEmbedCache.set(key, { vec, at: Date.now() });
    return vec;
  }

  private getAllowedIds(filters: SearchFilters): Set<string> | null {
    const cutoffIso = updatedSinceCutoffIso(filters.updatedWithin);
    const hasFilter = Boolean(
      filters.market || filters.contentType || filters.family || filters.authTier || filters.accessPricing || filters.assetClass || filters.language || cutoffIso,
    );
    if (!hasFilter) return null;

    const clauses: string[] = [];
    const params: string[] = [];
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
    if (cutoffIso) {
      clauses.push("o.last_updated >= ?");
      params.push(cutoffIso);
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

    const sql = `SELECT o.object_id FROM objects o WHERE ${clauses.join(" AND ")}`;
    const rows = this.db.prepare(sql).all(...params) as { object_id: string }[];
    return new Set(rows.map((r) => r.object_id));
  }

  private runFts5(query: string, allowed: Set<string> | null): Map<string, number> {
    const expr = buildFtsMatchExpression(query);
    const ranks = new Map<string, number>();
    if (!expr) return ranks;

    try {
      const rows = this.db
        .prepare(
          `SELECT object_id, bm25(objects_fts, 8.0, 4.0, 3.0, 6.0, 1.0) AS score
           FROM objects_fts
           WHERE objects_fts MATCH ?
           ORDER BY score ASC
           LIMIT ?`,
        )
        .all(expr, this.config.maxPoolSize) as { object_id: string; score: number }[];
      let rank = 1;
      for (const r of rows) {
        if (allowed && !allowed.has(r.object_id)) continue;
        ranks.set(r.object_id, rank);
        rank += 1;
      }
    } catch {
    }
    return ranks;
  }

  private async buildPool(query: string, filters: SearchFilters): Promise<{ pool: PoolCandidate[]; stage1Ms: number }> {
    const t0 = Date.now();
    const allowed = this.getAllowedIds(filters);
    const ftsRanks = this.runFts5(query, allowed);
    const queryVec = await this.getQueryEmbedding(query);
    const exactIdents = extractExactIdentifiers(query).map((s) => s.toLowerCase());

    const vecScored: { objectId: string; cosine: number; exactIdentHit: boolean }[] = [];
    for (const doc of this.allDocs) {
      if (allowed && !allowed.has(doc.objectId)) continue;
      const cosine = dotInt8(queryVec, doc.embedding);
      let exactIdentHit = false;
      if (exactIdents.length > 0) {
        const hay = `${doc.name}\n${doc.envVars.join(" ")}\n${doc.summary}\n${doc.skillMdHead}`.toLowerCase();
        exactIdentHit = exactIdents.every((id) => hay.includes(id));
      }
      if (cosine >= this.config.coarseCosineFloor || ftsRanks.has(doc.objectId) || exactIdentHit) {
        vecScored.push({ objectId: doc.objectId, cosine, exactIdentHit });
      }
    }

    vecScored.sort((a, b) => b.cosine - a.cosine);
    const vecRanks = new Map<string, number>();
    for (let i = 0; i < vecScored.length; i += 1) {
      vecRanks.set(vecScored[i].objectId, i + 1);
    }

    const k = this.config.rrfK;
    const pool: PoolCandidate[] = vecScored.map((item) => {
      const fRank = ftsRanks.get(item.objectId) ?? null;
      const vRank = vecRanks.get(item.objectId) ?? vecScored.length;
      const rrf =
        1 / (k + vRank) +
        (fRank !== null ? 1 / (k + fRank) : 0) +
        (item.exactIdentHit ? 0.08 : 0);
      return {
        objectId: item.objectId,
        cosine: item.cosine,
        ftsRank: fRank,
        exactIdentHit: item.exactIdentHit,
        rrfScore: rrf,
      };
    });

    pool.sort((a, b) => b.rrfScore - a.rrfScore);
    const capped = pool.slice(0, this.config.maxPoolSize);
    return { pool: capped, stage1Ms: Date.now() - t0 };
  }

  private async verifyWindow(
    query: string,
    windowCandidates: readonly PoolCandidate[],
  ): Promise<{ survivors: SearchHit[]; latencyMs: number; inputTokens: number }> {
    if (windowCandidates.length === 0) {
      return { survivors: [], latencyMs: 0, inputTokens: 0 };
    }

    const lines: string[] = [
      "You are a strict precision relevance judge for an investment & financial-market AI skill search engine.",
      `User Search Query: "${query}"`,
      "A candidate is RELEVANT ONLY IF it specifically matches the core asset class, market, topic, or tool requested in the user's query (including bilingual CN/EN equivalents).",
      "STRICT EXCLUSIONS:",
      "- If the query specifies a particular asset class (e.g. crypto, futures, options, bonds, ETFs, forex), a skill that only covers stocks/equities, general industry research, or generic backtesting WITHOUT supporting that asset class is NOT relevant, even if it mentions generic words like 'global' or 'market'.",
      "- If the query specifies a particular market/region (e.g. US stocks, China A-shares, HK stocks), skills strictly restricted to a different market are NOT relevant.",
      "- If the query is outside finance/investing (e.g. cooking, DevOps, photo editing), NO candidate is relevant.",
      "",
      "Candidates:",
    ];

    const questions: Record<string, DecisionQuestion> = {};
    for (let i = 0; i < windowCandidates.length; i += 1) {
      const c = windowCandidates[i];
      const doc = this.docsById.get(c.objectId);
      if (!doc) continue;
      const envTag = doc.envVars.length > 0 ? ` | env=${doc.envVars.slice(0, 4).join(",")}` : "";
      const mktTag = doc.markets.length > 0 ? ` | mkt=${doc.markets.join(",")}` : "";
      const assetTag = doc.assetClasses.length > 0 ? ` | asset=${doc.assetClasses.join(",")}` : "";
      const head = doc.skillMdHead.replace(/\s+/g, " ").slice(0, 220);
      lines.push(
        `[#${i}] ${doc.name} (${doc.contentType}${mktTag}${assetTag}${envTag}) — ${doc.summary.slice(0, 140)} | excerpt: ${head}`,
      );
      questions[`c${i}`] = {
        type: "noul",
        instructions: `Does candidate [#${i}] specifically match the user's search query "${query}"?`,
        criteria: {
          true_description:
            "Directly addresses the specific asset class, market, topic, or tool requested by the query.",
          false_description:
            "Different asset class or unrelated sub-domain (e.g. equity/industry/generic backtest when query asks for crypto), only shares generic words like 'global' or 'market', or query is outside investing.",
        },
      };
    }

    const res = await this.client.decide(lines.join("\n"), questions);
    const survivors: SearchHit[] = [];

    for (let i = 0; i < windowCandidates.length; i += 1) {
      const c = windowCandidates[i];
      const doc = this.docsById.get(c.objectId);
      const ans = res.answers[`c${i}`];
      const likelihood = ans.type === "noul" ? ans.noul : 0;
      if (doc && likelihood >= this.config.relevanceThreshold) {
        survivors.push({
          objectId: c.objectId,
          name: doc.name,
          likelihood,
          cosine: c.cosine,
          ftsRank: c.ftsRank,
          rrfScore: c.rrfScore,
        });
      }
    }

    survivors.sort((a, b) => b.likelihood - a.likelihood || b.rrfScore - a.rrfScore);
    return {
      survivors,
      latencyMs: res.latencyMs,
      inputTokens: res.usage.total_input_tokens,
    };
  }

  hasCachedPage(query: string, filters: SearchFilters = {}, opts: { page?: number; pageSize?: number } = {}): boolean {
    const boundedQuery = query.trim().slice(0, this.config.maxQueryChars);
    const page = Math.max(1, Math.min(this.config.maxPage, opts.page ?? 1));
    const pageSize = Math.max(1, Math.min(50, opts.pageSize ?? 24));
    const key = this.cacheKey(boundedQuery, filters);
    const session = this.sessionCache.get(key);
    if (!session || Date.now() - session.createdAt >= this.config.cacheTtlMs) return false;
    return session.verified.length >= page * pageSize || session.tailExhausted;
  }

  async search(
    query: string,
    filters: SearchFilters = {},
    opts: { page?: number; pageSize?: number } = {},
  ): Promise<SearchPageResult> {
    const boundedQuery = query.trim().slice(0, this.config.maxQueryChars);
    const page = Math.max(1, Math.min(this.config.maxPage, opts.page ?? 1));
    const pageSize = Math.max(1, Math.min(50, opts.pageSize ?? 24));
    const key = this.cacheKey(boundedQuery, filters);

    let session = this.sessionCache.get(key);
    let stage1Ms = 0;
    if (!session || Date.now() - session.createdAt >= this.config.cacheTtlMs) {
      let pending = this.inFlightBuilds.get(key);
      if (!pending) {
        pending = (async () => {
          const built = await this.buildPool(boundedQuery, filters);
          const created: CachedSearchSession = {
            createdAt: Date.now(),
            pool: built.pool,
            nextWindowOffset: 0,
            verified: [],
            tailExhausted: built.pool.length === 0,
            lock: Promise.resolve(),
          };
          if (this.sessionCache.size >= this.config.maxCacheEntries) {
            const oldest = this.sessionCache.keys().next().value;
            if (oldest !== undefined) this.sessionCache.delete(oldest);
          }
          this.sessionCache.set(key, created);
          return { session: created, stage1Ms: built.stage1Ms };
        })().finally(() => {
          this.inFlightBuilds.delete(key);
        });
        this.inFlightBuilds.set(key, pending);
      }
      const builtResult = await pending;
      session = builtResult.session;
      stage1Ms = builtResult.stage1Ms;
    }

    const activeSession = session;
    const neededEnd = page * pageSize;
    let stage2Ms = 0;
    let decisionCalls = 0;
    let decisionInputTokens = 0;

    const runLocked = async (): Promise<void> => {
      while (
        activeSession.verified.length < neededEnd &&
        !activeSession.tailExhausted &&
        decisionCalls < this.config.maxDecisionCallsPerSearch
      ) {
        const slice = activeSession.pool.slice(
          activeSession.nextWindowOffset,
          activeSession.nextWindowOffset + this.config.windowSize,
        );
        if (slice.length === 0) {
          activeSession.tailExhausted = true;
          break;
        }
        const verifiedWin = await this.verifyWindow(boundedQuery, slice);
        activeSession.nextWindowOffset += slice.length;
        stage2Ms += verifiedWin.latencyMs;
        decisionCalls += 1;
        decisionInputTokens += verifiedWin.inputTokens;

        if (verifiedWin.survivors.length === 0) {
          activeSession.tailExhausted = true;
          break;
        }
        activeSession.verified.push(...verifiedWin.survivors);
        if (activeSession.nextWindowOffset >= activeSession.pool.length) {
          activeSession.tailExhausted = true;
        }
      }
      if (
        !activeSession.tailExhausted &&
        activeSession.verified.length < neededEnd &&
        decisionCalls >= this.config.maxDecisionCallsPerSearch
      ) {
        activeSession.tailExhausted = true;
      }
    };

    const nextLock = activeSession.lock.then(runLocked, runLocked);
    activeSession.lock = nextLock.catch(() => undefined);
    await nextLock;

    const start = (page - 1) * pageSize;
    const items = activeSession.verified.slice(start, neededEnd);
    const hasMore = page < this.config.maxPage && (activeSession.verified.length > neededEnd || !activeSession.tailExhausted);

    return {
      query: boundedQuery,
      page,
      pageSize,
      items,
      hasMore,
      abstained: page === 1 && items.length === 0,
      poolSize: activeSession.pool.length,
      verifiedSoFar: activeSession.verified.length,
      stage1Ms,
      stage2Ms,
      decisionCalls,
      decisionInputTokens,
    };
  }
}
