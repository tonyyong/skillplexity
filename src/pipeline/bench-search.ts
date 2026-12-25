#!/usr/bin/env node
import "../core/env.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { DEMO_DB_PATH, resolveV3DbPath } from "../core/db.js";
import { GeminiV3Client } from "../core/gemini-client.js";
import { loadV4SearchDocuments } from "../core/schema-v4.js";
import {
  buildFtsMatchExpression,
  HybridSearchEngine,
  type SearchFilters,
} from "../core/search-engine.js";

export interface BenchmarkQuery {
  id: string;
  split?: string;
  q: string;
  kind?: string;
  needles?: string[];
  filters?: {
    market?: string;
    assetClass?: string;
    executionMode?: string;
    investmentPhilosophy?: string;
    accessTier?: string;
    language?: string;
  };
  unanswerable?: boolean;
}

export interface BenchmarkQueryResult {
  id: string;
  split: string;
  kind: string;
  q: string;
  unanswerable: boolean;
  returnedCount: number;
  relevantCount: number;
  knownPoolCount: number;
  precisionAtK: number | null;
  recallAtK: number | null;
  reciprocalRank: number | null;
  abstainedCorrectly: boolean | null;
  latencyMs: number;
  topIds: string[];
}

export interface BenchmarkSummary {
  dbPath: string;
  mode: "fts" | "hybrid";
  limit: number;
  split: string;
  totalQueries: number;
  answerableQueries: number;
  unanswerableQueries: number;
  meanPrecisionAtK: number;
  meanRecallAtK: number;
  mrr: number;
  abstentionAccuracy: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  byKind: Record<
    string,
    {
      count: number;
      meanPrecisionAtK: number | null;
      meanRecallAtK: number | null;
      abstentionAccuracy: number | null;
    }
  >;
  results: BenchmarkQueryResult[];
}

export const DEMO_BENCHMARK_QUERIES: readonly BenchmarkQuery[] = [
  {
    id: "demo-01",
    split: "eval",
    q: "SEC 10-K filings financial statement",
    kind: "natural-language",
    needles: ["SEC"],
  },
  {
    id: "demo-02",
    split: "eval",
    q: "options pricing Greeks",
    kind: "natural-language",
    needles: ["option"],
  },
  {
    id: "demo-03",
    split: "eval",
    q: "backtest portfolio quantitative strategy",
    kind: "natural-language",
    needles: ["backtest"],
  },
  {
    id: "demo-04",
    split: "eval",
    q: "quantum teleportation toaster recipe xyzzy99",
    kind: "unanswerable",
    unanswerable: true,
  },
];

interface CorpusSearchableRow {
  objectId: string;
  name: string;
  summary: string;
  language: string;
  executionMode: string;
  accessTier: string;
  markets: string[];
  assetClasses: string[];
  investmentPhilosophy: string[];
  haystackLower: string;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function matchesFilters(row: CorpusSearchableRow, filters?: BenchmarkQuery["filters"]): boolean {
  if (!filters) return true;
  if (filters.market && !row.markets.includes(filters.market)) return false;
  if (filters.assetClass && !row.assetClasses.includes(filters.assetClass)) return false;
  if (filters.executionMode && row.executionMode !== filters.executionMode) return false;
  if (filters.investmentPhilosophy && !row.investmentPhilosophy.includes(filters.investmentPhilosophy)) {
    return false;
  }
  if (filters.accessTier && row.accessTier !== filters.accessTier) return false;
  if (filters.language && row.language !== filters.language) return false;
  return true;
}

function loadVisibleBenchmarkRows(db: DatabaseSync): Map<string, CorpusSearchableRow> {
  const rows = db
    .prepare(
      `SELECT o.object_id, o.name, o.summary, o.language,
              v.execution_mode, v.access_tier, v.markets, v.asset_classes,
              v.investment_philosophy, v.capabilities, v.expected_input,
              v.data_providers, v.credentials, v.config_env_vars, v.skill_md
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id
       WHERE COALESCE(v.security_status, 'clean') != 'suspicious'
         AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
    )
    .all() as {
      object_id: string;
      name: string;
      summary: string;
      language: string;
      execution_mode: string;
      access_tier: string;
      markets: string;
      asset_classes: string;
      investment_philosophy: string;
      capabilities: string;
      expected_input: string;
      data_providers: string;
      credentials: string;
      config_env_vars: string;
      skill_md: string;
    }[];

  const byId = new Map<string, CorpusSearchableRow>();
  for (const r of rows) {
    const haystackLower = [
      r.name,
      r.summary,
      r.capabilities,
      r.expected_input,
      r.data_providers,
      r.credentials,
      r.config_env_vars,
      r.skill_md,
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    byId.set(r.object_id, {
      objectId: r.object_id,
      name: r.name,
      summary: r.summary,
      language: r.language || "en",
      executionMode: r.execution_mode || "methodology_guide",
      accessTier: r.access_tier || "free",
      markets: parseJsonStringArray(r.markets),
      assetClasses: parseJsonStringArray(r.asset_classes),
      investmentPhilosophy: parseJsonStringArray(r.investment_philosophy),
      haystackLower,
    });
  }
  return byId;
}

function searchFtsOnly(
  db: DatabaseSync,
  query: string,
  filters: BenchmarkQuery["filters"] | undefined,
  limit: number,
  rowsById: ReadonlyMap<string, CorpusSearchableRow>,
): string[] {
  const expr = buildFtsMatchExpression(query);
  if (!expr) return [];
  const stmt = db.prepare(
    `SELECT f.object_id
     FROM objects_fts f
     JOIN objects o ON o.object_id = f.object_id
     JOIN object_versions v ON v.version_id = o.primary_version_id
     WHERE objects_fts MATCH ?
       AND COALESCE(v.security_status, 'clean') != 'suspicious'
       AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'
     ORDER BY bm25(objects_fts) ASC`,
  );
  const out: string[] = [];
  for (const raw of stmt.iterate(expr)) {
    const objectId = (raw as { object_id?: unknown }).object_id;
    if (typeof objectId !== "string") continue;
    const meta = rowsById.get(objectId);
    if (!meta || !matchesFilters(meta, filters)) continue;
    out.push(objectId);
    if (out.length >= limit) break;
  }
  return out;
}

export async function evaluateBenchmarkQueries(params: {
  dbPath: string;
  queries: readonly BenchmarkQuery[];
  mode?: "fts" | "hybrid";
  limit?: number;
  split?: string;
}): Promise<BenchmarkSummary> {
  const mode = params.mode ?? "fts";
  const limit = Math.max(1, Math.min(50, params.limit ?? 10));
  const split = params.split ?? "all";
  const filteredQueries =
    split === "all" ? [...params.queries] : params.queries.filter((q) => (q.split ?? "eval") === split);

  const db = new DatabaseSync(params.dbPath, { open: true, readOnly: true });
  try {
    const rowsById = loadVisibleBenchmarkRows(db);
    let engine: HybridSearchEngine | null = null;
    if (mode === "hybrid") {
      const apiKey = (process.env.GEMINI_API_KEY ?? "").trim();
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY is required for --mode=hybrid.");
      }
      const client = new GeminiV3Client({ apiKey });
      const docs = loadV4SearchDocuments(db, { lean: true });
      engine = new HybridSearchEngine(db, client, docs);
    }

    const results: BenchmarkQueryResult[] = [];
    for (const q of filteredQueries) {
      const needles = (q.needles ?? []).map((n) => n.toLowerCase()).filter(Boolean);
      const isUnanswerable = Boolean(q.unanswerable);
      const knownRelevant = new Set<string>();
      if (!isUnanswerable && needles.length > 0) {
        for (const [objId, row] of rowsById) {
          if (!matchesFilters(row, q.filters)) continue;
          if (needles.every((n) => row.haystackLower.includes(n))) {
            knownRelevant.add(objId);
          }
        }
      }

      const t0 = performance.now();
      let returnedIds: string[] = [];
      if (engine) {
        const searchFilters: SearchFilters = {
          ...(q.filters?.market ? { market: q.filters.market } : {}),
          ...(q.filters?.assetClass ? { assetClass: q.filters.assetClass } : {}),
          ...(q.filters?.executionMode ? { executionMode: q.filters.executionMode } : {}),
          ...(q.filters?.investmentPhilosophy
            ? { investmentPhilosophy: q.filters.investmentPhilosophy }
            : {}),
          ...(q.filters?.accessTier ? { accessTier: q.filters.accessTier } : {}),
          ...(q.filters?.language ? { language: q.filters.language } : {}),
        };
        const out = await engine.search(q.q, searchFilters, { page: 1, pageSize: limit });
        returnedIds = out.items.map((x) => x.objectId);
      } else {
        returnedIds = searchFtsOnly(db, q.q, q.filters, limit, rowsById);
      }
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;

      let relevantCount = 0;
      let firstRelRank = 0;
      const hasNeedles = needles.length > 0;
      for (let i = 0; i < returnedIds.length; i += 1) {
        const id = returnedIds[i];
        const hit = isUnanswerable
          ? false
          : hasNeedles
            ? knownRelevant.has(id)
            : (() => {
                const row = rowsById.get(id);
                return Boolean(row && matchesFilters(row, q.filters));
              })();
        if (hit) {
          relevantCount += 1;
          if (firstRelRank === 0) firstRelRank = i + 1;
        }
      }

      const precisionAtK = isUnanswerable
        ? null
        : returnedIds.length > 0
          ? round4(relevantCount / returnedIds.length)
          : 0;
      const recallDenom = Math.min(limit, knownRelevant.size);
      const recallAtK = isUnanswerable
        ? null
        : hasNeedles
          ? recallDenom > 0
            ? round4(relevantCount / recallDenom)
            : 0
          : returnedIds.length > 0
            ? 1
            : 0;
      const reciprocalRank = isUnanswerable ? null : firstRelRank > 0 ? round4(1 / firstRelRank) : 0;
      const abstainedCorrectly = isUnanswerable ? returnedIds.length === 0 : null;

      results.push({
        id: q.id,
        split: q.split ?? "eval",
        kind: q.kind ?? (isUnanswerable ? "unanswerable" : "general"),
        q: q.q,
        unanswerable: isUnanswerable,
        returnedCount: returnedIds.length,
        relevantCount,
        knownPoolCount: knownRelevant.size,
        precisionAtK,
        recallAtK,
        reciprocalRank,
        abstainedCorrectly,
        latencyMs,
        topIds: returnedIds.slice(0, 5),
      });
    }

    const answerable = results.filter((r) => !r.unanswerable);
    const unanswerable = results.filter((r) => r.unanswerable);
    const avg = (nums: number[]): number =>
      nums.length > 0 ? round4(nums.reduce((a, b) => a + b, 0) / nums.length) : 0;

    const byKind: BenchmarkSummary["byKind"] = {};
    const kinds = [...new Set(results.map((r) => r.kind))].sort();
    for (const k of kinds) {
      const slice = results.filter((r) => r.kind === k);
      const ans = slice.filter((r) => !r.unanswerable);
      const unans = slice.filter((r) => r.unanswerable);
      byKind[k] = {
        count: slice.length,
        meanPrecisionAtK: ans.length > 0 ? avg(ans.map((r) => r.precisionAtK ?? 0)) : null,
        meanRecallAtK: ans.length > 0 ? avg(ans.map((r) => r.recallAtK ?? 0)) : null,
        abstentionAccuracy:
          unans.length > 0 ? avg(unans.map((r) => (r.abstainedCorrectly ? 1 : 0))) : null,
      };
    }

    const latencies = results.map((r) => r.latencyMs);
    return {
      dbPath: params.dbPath,
      mode,
      limit,
      split,
      totalQueries: results.length,
      answerableQueries: answerable.length,
      unanswerableQueries: unanswerable.length,
      meanPrecisionAtK: avg(answerable.map((r) => r.precisionAtK ?? 0)),
      meanRecallAtK: avg(answerable.map((r) => r.recallAtK ?? 0)),
      mrr: avg(answerable.map((r) => r.reciprocalRank ?? 0)),
      abstentionAccuracy: avg(unanswerable.map((r) => (r.abstainedCorrectly ? 1 : 0))),
      latencyP50Ms: percentile(latencies, 50),
      latencyP95Ms: percentile(latencies, 95),
      byKind,
      results,
    };
  } finally {
    db.close();
  }
}

export function loadBenchmarkQueryFile(filePath: string): BenchmarkQuery[] {
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  const rawList: unknown[] = Array.isArray(parsed)
    ? (parsed as unknown[])
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { queries?: unknown }).queries)
      ? (parsed as { queries: unknown[] }).queries
      : [];
  const queries: BenchmarkQuery[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.q !== "string" || !rec.q.trim()) continue;
    let filters: BenchmarkQuery["filters"];
    if (rec.filters && typeof rec.filters === "object" && !Array.isArray(rec.filters)) {
      const f = rec.filters as Record<string, unknown>;
      filters = {
        ...(typeof f.market === "string" ? { market: f.market } : {}),
        ...(typeof f.assetClass === "string" ? { assetClass: f.assetClass } : {}),
        ...(typeof f.executionMode === "string" ? { executionMode: f.executionMode } : {}),
        ...(typeof f.investmentPhilosophy === "string" ? { investmentPhilosophy: f.investmentPhilosophy } : {}),
        ...(typeof f.accessTier === "string" ? { accessTier: f.accessTier } : {}),
        ...(typeof f.language === "string" ? { language: f.language } : {}),
      };
    }
    queries.push({
      id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `q-${i + 1}`,
      split: typeof rec.split === "string" ? rec.split : "eval",
      q: rec.q.trim(),
      kind: typeof rec.kind === "string" ? rec.kind : undefined,
      needles: Array.isArray(rec.needles)
        ? rec.needles.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
        : undefined,
      filters,
      unanswerable: rec.unanswerable === true,
    });
  }
  return queries;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const readFlag = (prefix: string): string | undefined =>
    args.find((a) => a.startsWith(prefix))?.slice(prefix.length);

  const dbArg = readFlag("--db=");
  const queriesArg = readFlag("--queries=");
  const rawMode = readFlag("--mode=") ?? "fts";
  if (rawMode !== "fts" && rawMode !== "hybrid") {
    throw new Error(`Invalid --mode="${rawMode}". Expected "fts" or "hybrid".`);
  }
  const modeArg: "fts" | "hybrid" = rawMode;
  const splitArg = readFlag("--split=") ?? "all";
  const limitRaw = Number.parseInt(readFlag("--limit=") ?? "10", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(50, limitRaw) : 10;
  const jsonOutput = args.includes("--json");

  const dbPath = dbArg
    ? path.resolve(dbArg)
    : fs.existsSync(resolveV3DbPath())
      ? resolveV3DbPath()
      : DEMO_DB_PATH;
  const queries = queriesArg ? loadBenchmarkQueryFile(path.resolve(queriesArg)) : DEMO_BENCHMARK_QUERIES;

  const summary = await evaluateBenchmarkQueries({
    dbPath,
    queries,
    mode: modeArg,
    limit,
    split: splitArg,
  });

  if (jsonOutput) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(
    `Search Benchmark (${summary.mode}, k=${summary.limit}, split=${summary.split}, queries=${summary.totalQueries})`,
  );
  console.log(`  DB: ${summary.dbPath}`);
  console.log(
    `  Answerable (${summary.answerableQueries}): P@${summary.limit}=${(summary.meanPrecisionAtK * 100).toFixed(1)}%  R@${summary.limit}=${(summary.meanRecallAtK * 100).toFixed(1)}%  MRR=${(summary.mrr * 100).toFixed(1)}%`,
  );
  if (summary.unanswerableQueries > 0) {
    console.log(
      `  Unanswerable (${summary.unanswerableQueries}): Abstention=${(summary.abstentionAccuracy * 100).toFixed(1)}%`,
    );
  }
  console.log(`  Latency: p50=${summary.latencyP50Ms}ms  p95=${summary.latencyP95Ms}ms`);
  for (const [kind, stats] of Object.entries(summary.byKind)) {
    const parts: string[] = [`n=${stats.count}`];
    if (stats.meanPrecisionAtK !== null) parts.push(`P@${summary.limit}=${(stats.meanPrecisionAtK * 100).toFixed(1)}%`);
    if (stats.meanRecallAtK !== null) parts.push(`R@${summary.limit}=${(stats.meanRecallAtK * 100).toFixed(1)}%`);
    if (stats.abstentionAccuracy !== null) parts.push(`Abstain=${(stats.abstentionAccuracy * 100).toFixed(1)}%`);
    console.log(`  [${kind}] ${parts.join("  ")}`);
  }
}

const argvEntry = process.argv[1];
const isEntrypoint = Boolean(argvEntry && path.resolve(argvEntry) === fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error("[bench:search] Fatal:", err);
    process.exit(1);
  });
}
