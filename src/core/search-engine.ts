import type { DatabaseSync } from "node:sqlite";
import {
  dotInt8,
  formatEmbeddingQuery,
  type DecisionQuestion,
  type GeminiV3Client,
} from "./gemini-client.js";

export interface SearchFilters {
  market?: string;
  executionMode?: string;
  investmentPhilosophy?: string;
  accessTier?: string;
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

export function updatedSinceCutoffMs(updatedWithin?: string, nowMs = Date.now()): number | null {
  if (!updatedWithin) return null;
  const days = UPDATED_WINDOW_DAYS[updatedWithin];
  if (!days) return null;
  return nowMs - days * 86_400_000;
}

export function isAtOrAfterCutoff(iso: string | null | undefined, cutoffMs: number): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= cutoffMs;
}

export function compareIsoTimestampsDesc(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const aMs = a ? Date.parse(a) : NaN;
  const bMs = b ? Date.parse(b) : NaN;
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (!aValid && !bValid) return 0;
  if (!aValid) return 1;
  if (!bValid) return -1;
  return bMs - aMs;
}

export interface SearchDocumentSummary {
  objectId: string;
  name: string;
  summary: string;
  executionMode: string;
  accessTier?: string;
  language?: string;
  lastUpdated?: string;
  cardMode?: string;
  cardDataInput?: string;
  installReadiness?: string;
  scriptsCount?: number;
  securityStatus?: string;
  implementationQuality?: string;
  liveTrading?: string;
  cardExpectedInput?: string;
  cardCapabilities?: string[];
  cardLimitations?: string[];
  cardDistilledMd?: string;
  markets: string[];
  assetClasses: string[];
  investmentPhilosophy?: string[];
  dataProviders?: string[];
  tags: string[];
  envVars: string[];
  downloads: number;
  stars?: number;
  skillMdHead: string;
  embedding: Uint8Array;
}

export function formatVerifyCandidateLine(index: number, doc: SearchDocumentSummary): string {
  const clean = (s: string, maxLen: number): string =>
    s
      .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);
  const tags: string[] = [];
  const mode = doc.cardMode || doc.executionMode;
  if (mode) {
    tags.push(`mode=${clean(mode, 24)}`);
    if (doc.cardDataInput) tags.push(`data=${clean(doc.cardDataInput, 24)}`);
  }
  if (typeof doc.scriptsCount === "number" && Number.isFinite(doc.scriptsCount) && doc.scriptsCount >= 0) {
    tags.push(`scripts=${Math.trunc(doc.scriptsCount)}`);
  }
  if (
    doc.implementationQuality === "doc_code_mismatch" ||
    doc.implementationQuality === "uninspected" ||
    doc.implementationQuality === "code_implementation"
  ) {
    tags.push(`impl=${clean(doc.implementationQuality, 24)}`);
  }
  if (doc.accessTier) tags.push(`access=${clean(doc.accessTier, 20)}`);
  if (doc.language) tags.push(`lang=${clean(doc.language, 12)}`);
  if (doc.markets.length > 0) {
    tags.push(`mkt=${doc.markets.slice(0, 5).map((m) => clean(m, 16)).join(",")}`);
  }
  if (doc.assetClasses.length > 0) {
    tags.push(`asset=${doc.assetClasses.slice(0, 5).map((a) => clean(a, 16)).join(",")}`);
  }
  const phil = (doc.investmentPhilosophy ?? []).map((f) => clean(f, 20)).filter((f) => f.length > 0 && f !== "Neutral").slice(0, 3);
  if (phil.length > 0) {
    tags.push(`phil=${phil.join(",")}`);
  }
  if (doc.liveTrading && doc.liveTrading !== "none") {
    tags.push(`trade=${clean(doc.liveTrading, 24)}`);
  }
  if (doc.dataProviders && doc.dataProviders.length > 0) {
    const cleanedProviders = doc.dataProviders
      .map((p) => clean(p, 28))
      .filter((p) => p.length > 0)
      .slice(0, 4);
    if (cleanedProviders.length > 0) {
      tags.push(`providers=${cleanedProviders.join(",")}`);
    }
  }
  if (doc.envVars.length > 0) {
    tags.push(`env=${doc.envVars.slice(0, 4).map((e) => clean(e, 32)).join(",")}`);
  }

  const parts: string[] = [clean(doc.summary, 240)];
  if (doc.cardExpectedInput) {
    parts.push(`in: ${clean(doc.cardExpectedInput, 140)}`);
  }
  const caps = (doc.cardCapabilities ?? []).map((c) => clean(c, 120)).filter(Boolean).slice(0, 5);
  const lims = (doc.cardLimitations ?? []).map((l) => clean(l, 120)).filter(Boolean).slice(0, 3);
  if (caps.length > 0) {
    parts.push(`cap: ${caps.join("; ").slice(0, 240)}`);
  }
  if (lims.length > 0) {
    parts.push(`lim: ${lims.join("; ").slice(0, 180)}`);
  }
  if (doc.cardDistilledMd) {
    parts.push(`md: ${clean(doc.cardDistilledMd, 300)}`);
  } else if (caps.length === 0) {
    const head = clean(doc.skillMdHead, 220);
    if (head) parts.push(`excerpt: ${head}`);
  }
  return `[#${index}] ${clean(doc.name, 80)} (${tags.join(" | ")}) — ${parts.join(" | ")}`;
}

export interface SearchHit {
  objectId: string;
  name: string;
  likelihood: number;
  rankScore?: number;
  demotedReason?: string[];
  cosine: number;
  ftsRank: number | null;
  rrfScore: number;
}

export interface SearchPageResult {
  query: string;
  queryLang: string | null;
  cacheHit: boolean;
  page: number;
  pageSize: number;
  items: SearchHit[];
  nearMatches?: SearchHit[];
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
  windowSize: 50,
  coarseCosineFloor: 0.42,
  relevanceThreshold: 0.68,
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

const ENTITY_MATCH_BOOST = 0.06;
export const QUERY_LANGUAGE_BOOST = 0.02;
export const MAX_STARS_BOOST = 0.02;
export const STARS_LOG_HALF_POINT = 2.5;
export const DUPLICATE_SEARCH_COSINE_FLOOR = 0.96;
export const EXACT_NAME_DUPLICATE_COSINE_FLOOR = 0.92;
export const MAX_SINGLE_PROVIDER_PER_PAGE = 3;

export function cosineInt8(a: Uint8Array, b: Uint8Array): number {
  if (a.byteLength <= 4 || a.byteLength !== b.byteLength) return 0;
  const va = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const vb = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 4; i < a.byteLength; i += 1) {
    const x = va.getInt8(i);
    const y = vb.getInt8(i);
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 0 ? dot / denom : 0;
}

export function foldSkillNameForDedup(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\-_./:+()[\]{}'"`]+/g, "")
    .trim();
}

function areDocsCompatibleForDedup(
  a: SearchDocumentSummary,
  b: SearchDocumentSummary,
): boolean {
  const modeA = (a.cardMode || a.executionMode || "").trim();
  const modeB = (b.cardMode || b.executionMode || "").trim();
  if (modeA && modeB && modeA !== modeB) return false;
  if (a.cardDataInput && b.cardDataInput && a.cardDataInput !== b.cardDataInput) return false;
  if (a.accessTier && b.accessTier && a.accessTier !== b.accessTier) return false;
  const ltA = (a.liveTrading || "none").trim();
  const ltB = (b.liveTrading || "none").trim();
  if (ltA !== ltB) return false;
  const iqA = (a.implementationQuality || "").trim();
  const iqB = (b.implementationQuality || "").trim();
  if (iqA && iqB && iqA !== iqB) return false;
  const mkA = a.markets;
  const mkB = b.markets;
  if (mkA.length > 0 && mkB.length > 0) {
    const setA = new Set(mkA);
    if (!mkB.some((m) => setA.has(m))) return false;
  }
  const acA = a.assetClasses;
  const acB = b.assetClasses;
  if (acA.length > 0 && acB.length > 0) {
    const setA = new Set(acA);
    if (!acB.some((c) => setA.has(c))) return false;
  }
  const dpA = a.dataProviders ?? [];
  const dpB = b.dataProviders ?? [];
  if (dpA.length > 0 && dpB.length > 0) {
    const setA = new Set(dpA);
    if (!dpB.some((p) => setA.has(p))) return false;
  }
  return true;
}

export function deduplicateSearchHits(
  hits: readonly SearchHit[],
  docsById: ReadonlyMap<string, SearchDocumentSummary>,
): SearchHit[] {
  const kept: SearchHit[] = [];
  for (const h of hits) {
    const docB = docsById.get(h.objectId);
    if (!docB) {
      kept.push(h);
      continue;
    }
    const nameB = foldSkillNameForDedup(docB.name);
    let isDup = false;
    for (const k of kept) {
      const docA = docsById.get(k.objectId);
      if (!docA) continue;
      if (!areDocsCompatibleForDedup(docA, docB)) continue;
      const nameA = foldSkillNameForDedup(docA.name);
      if (!nameA || !nameB) continue;
      const exactName = nameA === nameB;
      const minLen = Math.min(nameA.length, nameB.length);
      const subName = !exactName && minLen >= 6 && (nameA.includes(nameB) || nameB.includes(nameA));
      if (!exactName && !subName) continue;
      const floor = exactName ? EXACT_NAME_DUPLICATE_COSINE_FLOOR : DUPLICATE_SEARCH_COSINE_FLOOR;
      if (cosineInt8(docA.embedding, docB.embedding) >= floor) {
        isDup = true;
        break;
      }
    }
    if (!isDup) kept.push(h);
  }
  return kept;
}

export function diversifySearchHitsByProvider(
  hits: readonly SearchHit[],
  docsById: ReadonlyMap<string, SearchDocumentSummary>,
  maxPerProvider = MAX_SINGLE_PROVIDER_PER_PAGE,
  pageSize = 12,
): SearchHit[] {
  if (hits.length <= maxPerProvider || maxPerProvider < 1) return [...hits];
  const primaryProviderOf = (hit: SearchHit): string | null => {
    const dp = docsById.get(hit.objectId)?.dataProviders ?? [];
    if (dp.length !== 1) return null;
    const key = dp[0]?.trim().toLowerCase() ?? "";
    return key || null;
  };
  const distinctKeys = new Set<string>();
  let hasUncapped = false;
  for (const h of hits) {
    const p = primaryProviderOf(h);
    if (p) distinctKeys.add(p);
    else hasUncapped = true;
  }
  if (distinctKeys.size === 0 || (distinctKeys.size === 1 && !hasUncapped)) {
    return [...hits];
  }
  const chunkSize = Math.max(maxPerProvider, pageSize);
  let remaining = [...hits];
  const out: SearchHit[] = [];
  while (remaining.length > 0) {
    const counts = new Map<string, number>();
    const chunk: SearchHit[] = [];
    const nextRemaining: SearchHit[] = [];
    for (const h of remaining) {
      if (chunk.length >= chunkSize) {
        nextRemaining.push(h);
        continue;
      }
      const p = primaryProviderOf(h);
      if (!p) {
        chunk.push(h);
        continue;
      }
      const used = counts.get(p) ?? 0;
      if (used < maxPerProvider) {
        counts.set(p, used + 1);
        chunk.push(h);
      } else {
        nextRemaining.push(h);
      }
    }
    if (chunk.length < chunkSize && nextRemaining.length > 0) {
      const need = chunkSize - chunk.length;
      chunk.push(...nextRemaining.splice(0, need));
    }
    out.push(...chunk);
    remaining = nextRemaining;
  }
  return out;
}

const QUERY_HANGUL_RE = /[\uac00-\ud7af]/gu;
const QUERY_KANA_RE = /[\u3041-\u3096\u30a1-\u30fa]/gu;
const QUERY_HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/gu;
const QUERY_OTHER_SCRIPT_RE = /[\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/u;
const QUERY_PT_WORDS_RE = /\b(?:não|ção|ções|com|dos|das|uma|pelo|pela|mercado|carteira|investimento|estratégia|risco|financeiro|ações|múltiplos)\b/gi;
const QUERY_PT_ACCENTS_RE = /[ãõçê]/i;
const QUERY_DE_WORDS_RE = /\b(?:für|und|oder|mit|über|aktien|markt|portfolio|strategie|risiko|analyse|bewertung|rendite|daten)\b/gi;
const QUERY_DE_ACCENTS_RE = /[äöüß]/i;
const QUERY_FR_WORDS_RE = /\b(?:avec|pour|dans|les|des|une|sur|par|march[ée]|portefeuille|strat[ée]gie|risque|financier|actions?)\b/gi;
const QUERY_FR_ACCENTS_RE = /[àâçéèêëîïôùûüœæ]/i;
const QUERY_ES_WORDS_RE = /\b(?:para|con|los|las|del|una|por|como|datos|mercado|cartera|inversi[óo]n|estrategia|riesgo|financiero|acciones)\b/gi;
const QUERY_ES_ACCENTS_RE = /[áéíóúñ¿¡]/i;
const QUERY_ASCII_WORD_RE = /[A-Za-z]{3,}/;

export function detectQueryLanguage(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const hangulCount = (trimmed.match(QUERY_HANGUL_RE) ?? []).length;
  const kanaCount = (trimmed.match(QUERY_KANA_RE) ?? []).length;
  const hanCount = (trimmed.match(QUERY_HAN_RE) ?? []).length;
  const hasOtherScript = QUERY_OTHER_SCRIPT_RE.test(trimmed);
  if (hasOtherScript && hangulCount === 0 && kanaCount === 0 && hanCount === 0) return null;
  if (hangulCount >= 2 || (hangulCount >= 1 && hangulCount >= kanaCount && hangulCount >= hanCount && !QUERY_ASCII_WORD_RE.test(trimmed))) {
    return "ko";
  }
  if (kanaCount >= 2 || (kanaCount >= 1 && !QUERY_ASCII_WORD_RE.test(trimmed))) {
    return "ja";
  }
  if (hanCount >= 2 && hanCount > hangulCount && hanCount > kanaCount) return "zh";
  if (hanCount >= 1 && !QUERY_ASCII_WORD_RE.test(trimmed) && hangulCount === 0 && kanaCount === 0) return "zh";
  if (hasOtherScript || hangulCount > 0 || kanaCount > 0 || hanCount > 0) return null;
  const ptHits = (trimmed.match(QUERY_PT_WORDS_RE) ?? []).length;
  const deHits = (trimmed.match(QUERY_DE_WORDS_RE) ?? []).length;
  const frHits = (trimmed.match(QUERY_FR_WORDS_RE) ?? []).length;
  const esHits = (trimmed.match(QUERY_ES_WORDS_RE) ?? []).length;
  if (ptHits >= 2 && QUERY_PT_ACCENTS_RE.test(trimmed) && ptHits >= esHits) return null;
  if (deHits >= 2 && QUERY_DE_ACCENTS_RE.test(trimmed)) return null;
  if (frHits >= 2 && QUERY_FR_ACCENTS_RE.test(trimmed) && frHits > esHits) return "fr";
  if (esHits >= 2 && QUERY_ES_ACCENTS_RE.test(trimmed) && esHits > frHits) return "es";
  if (/[A-Za-z]{2,}/.test(trimmed) && !/[àâçéèêëîïôùûüœæáéíóúñ¿¡ãõäöß]/i.test(trimmed)) return "en";
  return null;
}

export function queryLanguageBoost(queryLang: string | null, docLang?: string): number {
  if (!queryLang || !docLang) return 0;
  return docLang === queryLang ? QUERY_LANGUAGE_BOOST : 0;
}

export function githubStarsBoost(stars?: number): number {
  if (typeof stars !== "number" || !Number.isFinite(stars) || stars <= 0) return 0;
  const logVal = Math.log10(1 + stars);
  return (MAX_STARS_BOOST * logVal) / (logVal + STARS_LOG_HALF_POINT);
}

export function implementationQualityPenalty(quality?: string): number {
  if (quality === "doc_code_mismatch") return 0.1;
  if (quality === "uninspected") return 0.03;
  return 0;
}

export function installReadinessPenalty(readiness?: string): number {
  if (readiness === "unavailable") return 0.08;
  return 0;
}

export function computeDemotedReasons(
  doc?: Pick<SearchDocumentSummary, "implementationQuality" | "installReadiness">,
): string[] {
  const reasons: string[] = [];
  if (doc?.implementationQuality === "doc_code_mismatch") reasons.push("doc_code_mismatch");
  else if (doc?.implementationQuality === "uninspected") reasons.push("uninspected");
  if (doc?.installReadiness === "unavailable") reasons.push("unavailable");
  return reasons;
}

export function computeHitRankScore(
  likelihood: number,
  doc: SearchDocumentSummary | undefined,
  queryLang: string | null,
): number {
  return (
    likelihood +
    queryLanguageBoost(queryLang, doc?.language) +
    githubStarsBoost(doc?.stars) -
    implementationQualityPenalty(doc?.implementationQuality) -
    installReadinessPenalty(doc?.installReadiness)
  );
}

const GENERIC_ENTITY_WORDS = new Set([
  "finance",
  "financial",
  "data",
  "market",
  "markets",
  "stock",
  "stocks",
  "equity",
  "equities",
  "crypto",
  "trading",
  "trade",
  "news",
  "research",
  "analysis",
  "report",
  "cloud",
  "open",
  "global",
  "china",
  "pro",
  "api",
  "sdk",
  "cli",
  "web",
  "free",
  "core",
  "hub",
  "lab",
  "bot",
  "agent",
  "skill",
  "skills",
  "sec",
  "fed",
  "etf",
  "nav",
  "eps",
  "dcf",
  "roi",
  "roe",
  "ipo",
  "ai",
  "cn",
  "us",
  "hk",
  "jp",
  "uk",
  "eu",
  "public",
  "official",
  "platform",
  "service",
  "services",
  "server",
  "client",
  "exchange",
  "broker",
  "wallet",
  "chain",
  "index",
  "macro",
  "price",
  "prices",
  "quote",
  "quotes",
  "feed",
  "direct",
  "live",
  "local",
  "online",
  "docs",
  "guide",
  "tool",
  "tools",
  "kit",
  "mcp",
  "python",
  "node",
  "script",
  "scripts",
]);

const GENERIC_ENV_VARS = new Set([
  "api_key",
  "auth_token",
  "access_token",
  "secret_key",
  "token",
  "skill_dir",
  "cache_dir",
  "output_dir",
  "work_dir",
  "data_dir",
  "base_url",
  "api_url",
  "endpoint",
  "log_level",
  "timeout",
  "proxy",
  "http_proxy",
  "https_proxy",
  "user_agent",
  "debug",
  "env",
  "home",
  "path",
  "port",
  "host",
]);

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

function hasAsciiWordMatch(haystack: string, needle: string): boolean {
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    const before = idx > 0 ? haystack.charCodeAt(idx - 1) : 0;
    const after = idx + needle.length < haystack.length ? haystack.charCodeAt(idx + needle.length) : 0;
    if (!isAsciiAlphaNum(before) && !isAsciiAlphaNum(after)) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

export function extractDocEntityTerms(doc: Pick<SearchDocumentSummary, "name" | "dataProviders" | "envVars">): string[] {
  const terms = new Set<string>();
  const addTerm = (raw: string): void => {
    const norm = raw.trim().toLowerCase().replace(/\s+/g, " ");
    if (!norm) return;
    if (/[\u4e00-\u9fff]/u.test(norm)) {
      if (norm.length >= 2 && norm.length <= 16) terms.add(norm);
      return;
    }
    if (norm.length >= 3 && !GENERIC_ENTITY_WORDS.has(norm)) {
      terms.add(norm);
    }
  };

  for (const prov of doc.dataProviders ?? []) {
    for (const seg of prov.split(/[/,|;()]+/)) {
      const cleaned = seg.trim().toLowerCase().replace(/\s+/g, " ");
      if (!cleaned) continue;
      addTerm(cleaned);
      const words = cleaned.split(/\s+/);
      if (words.length > 1) {
        for (const w of words) {
          if (/[\u4e00-\u9fff]/u.test(w)) {
            if (w.length >= 2) terms.add(w);
          } else if (w.length >= 4 && !GENERIC_ENTITY_WORDS.has(w)) {
            terms.add(w);
          }
        }
      }
    }
  }

  for (const ev of doc.envVars) {
    const cleaned = ev.trim().toLowerCase();
    if (cleaned.length >= 5 && !GENERIC_ENV_VARS.has(cleaned)) {
      terms.add(cleaned);
    }
  }

  const rawName = doc.name.trim().toLowerCase().replace(/\s+/g, " ");
  if (rawName) {
    if (/[\u4e00-\u9fff]/u.test(rawName)) {
      if (rawName.length >= 2 && rawName.length <= 16) terms.add(rawName);
    } else if (/^[a-z0-9][a-z0-9._\-\s]{2,32}$/.test(rawName) && rawName.length >= 4 && !GENERIC_ENTITY_WORDS.has(rawName)) {
      terms.add(rawName);
    }
    const prefix = rawName.split(/\s+[—–-]\s+/)[0]?.trim() ?? "";
    if (prefix && prefix !== rawName) {
      if (/[\u4e00-\u9fff]/u.test(prefix)) {
        if (prefix.length >= 2 && prefix.length <= 12) terms.add(prefix);
      } else if (/^[a-z0-9][a-z0-9._-]{3,28}$/.test(prefix) && !GENERIC_ENTITY_WORDS.has(prefix)) {
        terms.add(prefix);
      }
    }
  }

  return [...terms];
}

export function matchesDocEntity(queryLower: string, entityTerms: readonly string[]): boolean {
  for (const term of entityTerms) {
    if (/[\u4e00-\u9fff]/u.test(term)) {
      if (queryLower.includes(term)) return true;
    } else if (hasAsciiWordMatch(queryLower, term)) {
      return true;
    }
  }
  return false;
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
  queryLang: string | null;
  pool: PoolCandidate[];
  nextWindowOffset: number;
  verified: SearchHit[];
  servedCount: number;
  nearMatches: SearchHit[];
  tailExhausted: boolean;
  lock: Promise<void>;
}

export class HybridSearchEngine {
  private readonly db: DatabaseSync;
  private readonly client: GeminiV3Client;
  private readonly config: HybridSearchConfig;
  private readonly docsById = new Map<string, SearchDocumentSummary>();
  private readonly entityTermsById = new Map<string, string[]>();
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
      this.entityTermsById.set(d.objectId, extractDocEntityTerms(d));
      this.allDocs.push(d);
    }
  }

  private cacheKey(query: string, filters: SearchFilters, pageSize: number): string {
    return JSON.stringify([
      query.trim().toLowerCase(),
      filters.market ?? "",
      filters.executionMode ?? "",
      filters.investmentPhilosophy ?? "",
      filters.accessTier ?? "",
      filters.assetClass ?? "",
      filters.language ?? "",
      filters.updatedWithin ?? "",
      pageSize,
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
    const cutoffMs = updatedSinceCutoffMs(filters.updatedWithin);
    const hasFilter = Boolean(
      filters.market ||
        filters.executionMode ||
        filters.investmentPhilosophy ||
        filters.accessTier ||
        filters.assetClass ||
        filters.language ||
        cutoffMs !== null,
    );
    if (!hasFilter) return null;

    const allowed = new Set<string>();
    for (const doc of this.allDocs) {
      if (filters.executionMode && (doc.cardMode || doc.executionMode) !== filters.executionMode) continue;
      if (filters.accessTier && doc.accessTier !== filters.accessTier) continue;
      if (filters.language && doc.language !== filters.language) continue;
      if (cutoffMs !== null && !isAtOrAfterCutoff(doc.lastUpdated, cutoffMs)) continue;
      if (filters.market && !doc.markets.includes(filters.market)) continue;
      if (filters.assetClass && !doc.assetClasses.includes(filters.assetClass)) continue;
      if (
        filters.investmentPhilosophy &&
        !(doc.investmentPhilosophy ?? []).includes(filters.investmentPhilosophy)
      ) {
        continue;
      }
      allowed.add(doc.objectId);
    }
    return allowed;
  }

  private async buildPool(query: string, filters: SearchFilters): Promise<{ pool: PoolCandidate[]; stage1Ms: number }> {
    const t0 = Date.now();
    const allowed = this.getAllowedIds(filters);
    const queryVec = await this.getQueryEmbedding(query);
    const queryLower = query.trim().toLowerCase().replace(/\s+/g, " ");

    const pool: PoolCandidate[] = [];
    for (const doc of this.allDocs) {
      if (allowed && !allowed.has(doc.objectId)) continue;
      if (doc.securityStatus === "suspicious" || doc.implementationQuality === "stub_or_mock") continue;
      const cosine = dotInt8(queryVec, doc.embedding);
      const entityTerms = this.entityTermsById.get(doc.objectId) ?? [];
      const entityHit = queryLower.length > 0 && matchesDocEntity(queryLower, entityTerms);
      if (cosine >= this.config.coarseCosineFloor || entityHit) {
        const stage1Score = cosine + (entityHit ? ENTITY_MATCH_BOOST : 0);
        pool.push({
          objectId: doc.objectId,
          cosine,
          ftsRank: null,
          exactIdentHit: entityHit,
          rrfScore: stage1Score,
        });
      }
    }

    pool.sort((a, b) => b.rrfScore - a.rrfScore || b.cosine - a.cosine);
    const capped = pool.slice(0, this.config.maxPoolSize);
    return { pool: capped, stage1Ms: Date.now() - t0 };
  }

  private compareHits(a: SearchHit, b: SearchHit, queryLang: string | null): number {
    const docA = this.docsById.get(a.objectId);
    const docB = this.docsById.get(b.objectId);
    const scoreA = a.rankScore ?? computeHitRankScore(a.likelihood, docA, queryLang);
    const scoreB = b.rankScore ?? computeHitRankScore(b.likelihood, docB, queryLang);
    const starsA =
      typeof docA?.stars === "number" && Number.isFinite(docA.stars) && docA.stars > 0 ? docA.stars : 0;
    const starsB =
      typeof docB?.stars === "number" && Number.isFinite(docB.stars) && docB.stars > 0 ? docB.stars : 0;
    return scoreB - scoreA || b.likelihood - a.likelihood || starsB - starsA || b.rrfScore - a.rrfScore;
  }

  private async verifyWindow(
    query: string,
    windowCandidates: readonly PoolCandidate[],
    queryLang: string | null,
  ): Promise<{ survivors: SearchHit[]; nearMatches: SearchHit[]; latencyMs: number; inputTokens: number }> {
    if (windowCandidates.length === 0) {
      return { survivors: [], nearMatches: [], latencyMs: 0, inputTokens: 0 };
    }

    const lines: string[] = [
      "You are a strict precision relevance judge for an investment & financial-market AI skill search engine.",
      `User Search Query: "${query}"`,
      "A candidate is RELEVANT ONLY IF it specifically matches the core asset class, market, topic, or tool requested in the user's query (including bilingual CN/EN equivalents).",
      "STRICT EXCLUSIONS:",
      "- If the query specifies a particular asset class (e.g. crypto, futures, options, bonds, ETFs, forex), a skill that only covers stocks/equities, general industry research, or generic backtesting WITHOUT supporting that asset class is NOT relevant, even if it mentions generic words like 'global' or 'market'.",
      "- If the query explicitly specifies a particular market/region (e.g. US stocks, China A-shares, HK stocks), skills strictly restricted to a different market are NOT relevant.",
      "- Compound workflows: if the query requests multiple combined capabilities (e.g. data + strategy/signals + execution), a dedicated specialist covering the requested market and asset class for a primary component of that workflow IS relevant even when it does not cover every sub-requirement alone.",
      "- Sector hierarchy: a parent-sector specialist is relevant ONLY when it provides the analytical or research capability requested. If the query explicitly asks for sub-sector quantitative metrics, pricing series, or volume/shipment data, an offline qualitative parent-sector essay lacking data or coverage of those metrics is NOT a high-confidence match (score it as a weak partial candidate).",
      "- If the query explicitly states execution, data-input, or access constraints (e.g. runnable/executable scripts rather than prompt guides, live data fetching rather than user-provided files, or free/no-key access), enforce those stated constraints using mode/data/access/lim. Do NOT penalize display language or API keys when the query does not ask for those constraints.",
      "- If the query is outside finance/investing (e.g. cooking, DevOps, photo editing), NO candidate is relevant.",
      "",
      "Candidates:",
    ];

    const questions: Record<string, DecisionQuestion> = {};
    for (let i = 0; i < windowCandidates.length; i += 1) {
      const c = windowCandidates[i];
      const doc = this.docsById.get(c.objectId);
      if (!doc) continue;
      lines.push(formatVerifyCandidateLine(i, doc));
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
    const nearMatches: SearchHit[] = [];
    const NEAR_MATCH_FLOOR = 0.03;

    for (let i = 0; i < windowCandidates.length; i += 1) {
      const c = windowCandidates[i];
      const doc = this.docsById.get(c.objectId);
      const ans = res.answers[`c${i}`];
      const rawAnswer = ans as { type?: unknown; noul?: unknown } | undefined;
      const rawNoul = rawAnswer?.type === "noul" ? rawAnswer.noul : 0;
      const likelihood =
        typeof rawNoul === "number" && Number.isFinite(rawNoul) && rawNoul >= 0 && rawNoul <= 1 ? rawNoul : 0;
      if (!doc) continue;
      const rankScore = Number(computeHitRankScore(likelihood, doc, queryLang).toFixed(4));
      const demotedReason = computeDemotedReasons(doc);
      const hit: SearchHit = {
        objectId: c.objectId,
        name: doc.name,
        likelihood,
        rankScore,
        ...(demotedReason.length > 0 ? { demotedReason } : {}),
        cosine: c.cosine,
        ftsRank: c.ftsRank,
        rrfScore: c.rrfScore,
      };
      if (likelihood >= this.config.relevanceThreshold) {
        survivors.push(hit);
      } else if (likelihood >= NEAR_MATCH_FLOOR) {
        nearMatches.push(hit);
      }
    }

    survivors.sort((a, b) => this.compareHits(a, b, queryLang));
    nearMatches.sort((a, b) => this.compareHits(a, b, queryLang));
    return {
      survivors,
      nearMatches: nearMatches.slice(0, 5),
      latencyMs: res.latencyMs,
      inputTokens: res.usage.total_input_tokens,
    };
  }

  hasCachedPage(query: string, filters: SearchFilters = {}, opts: { page?: number; pageSize?: number } = {}): boolean {
    const boundedQuery = query.trim().slice(0, this.config.maxQueryChars);
    const page = Math.max(1, Math.min(this.config.maxPage, opts.page ?? 1));
    const pageSize = Math.max(1, Math.min(50, opts.pageSize ?? 24));
    const key = this.cacheKey(boundedQuery, filters, pageSize);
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
    const key = this.cacheKey(boundedQuery, filters, pageSize);

    let session = this.sessionCache.get(key);
    const hadFreshSession = Boolean(session && Date.now() - session.createdAt < this.config.cacheTtlMs);
    const cacheHit = Boolean(
      hadFreshSession &&
        session &&
        (session.verified.length >= page * pageSize || session.tailExhausted),
    );
    let stage1Ms = 0;
    if (!session || !hadFreshSession) {
      let pending = this.inFlightBuilds.get(key);
      if (!pending) {
        pending = (async () => {
          const built = await this.buildPool(boundedQuery, filters);
          const created: CachedSearchSession = {
            createdAt: Date.now(),
            queryLang: detectQueryLanguage(boundedQuery),
            pool: built.pool,
            nextWindowOffset: 0,
            verified: [],
            servedCount: 0,
            nearMatches: [],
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
      const diversifyUnserved = (): void => {
        if (activeSession.verified.length <= activeSession.servedCount + MAX_SINGLE_PROVIDER_PER_PAGE) return;
        const unserved = activeSession.verified.slice(activeSession.servedCount);
        const diversified = diversifySearchHitsByProvider(
          unserved,
          this.docsById,
          MAX_SINGLE_PROVIDER_PER_PAGE,
          pageSize,
        );
        activeSession.verified.splice(activeSession.servedCount, unserved.length, ...diversified);
      };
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
        const verifiedWin = await this.verifyWindow(boundedQuery, slice, activeSession.queryLang);
        activeSession.nextWindowOffset += slice.length;
        stage2Ms += verifiedWin.latencyMs;
        decisionCalls += 1;
        decisionInputTokens += verifiedWin.inputTokens;

        if (verifiedWin.survivors.length === 0) {
          if (activeSession.verified.length === 0 && verifiedWin.nearMatches.length > 0) {
            activeSession.nearMatches = verifiedWin.nearMatches;
          }
          if (
            activeSession.verified.length === 0 ||
            decisionCalls >= 2 ||
            activeSession.verified.length >= Math.min(3, neededEnd) ||
            activeSession.nextWindowOffset >= activeSession.pool.length
          ) {
            activeSession.tailExhausted = true;
            break;
          }
          continue;
        }
        activeSession.verified.push(...verifiedWin.survivors);
        if (activeSession.verified.length > activeSession.servedCount + 1) {
          const tail = activeSession.verified.slice(activeSession.servedCount);
          tail.sort((a, b) => this.compareHits(a, b, activeSession.queryLang));
          activeSession.verified.splice(activeSession.servedCount, tail.length, ...tail);
        }
        const servedPrefix = activeSession.verified.slice(0, activeSession.servedCount);
        const dedupedAll = deduplicateSearchHits(activeSession.verified, this.docsById);
        const dedupedTail = dedupedAll.filter((h) => !servedPrefix.some((s) => s.objectId === h.objectId));
        activeSession.verified.splice(activeSession.servedCount, activeSession.verified.length - activeSession.servedCount, ...dedupedTail);
        if (activeSession.nextWindowOffset >= activeSession.pool.length) {
          activeSession.tailExhausted = true;
        }
        const fullPagesReady = Math.floor(activeSession.verified.length / pageSize) * pageSize;
        if (fullPagesReady > activeSession.servedCount) {
          diversifyUnserved();
          activeSession.servedCount = fullPagesReady;
        } else if (activeSession.tailExhausted) {
          diversifyUnserved();
        }
        if (activeSession.verified.length >= neededEnd) {
          break;
        }
      }
      if (
        !activeSession.tailExhausted &&
        activeSession.verified.length < neededEnd &&
        decisionCalls >= this.config.maxDecisionCallsPerSearch
      ) {
        diversifyUnserved();
      }
    };

    const nextLock = activeSession.lock.then(runLocked, runLocked);
    activeSession.lock = nextLock.catch(() => undefined);
    await nextLock;

    const start = (page - 1) * pageSize;
    const items = activeSession.verified.slice(start, neededEnd);
    if (items.length > 0) {
      activeSession.servedCount = Math.max(activeSession.servedCount, start + items.length);
    }
    const hasMore =
      page < this.config.maxPage &&
      (activeSession.verified.length > neededEnd ||
        (!activeSession.tailExhausted && activeSession.verified.length >= neededEnd));

    const abstained = page === 1 && items.length === 0;
    return {
      query: boundedQuery,
      queryLang: activeSession.queryLang,
      cacheHit,
      page,
      pageSize,
      items,
      ...(abstained && activeSession.nearMatches.length > 0 ? { nearMatches: activeSession.nearMatches } : {}),
      hasMore,
      abstained,
      poolSize: activeSession.pool.length,
      verifiedSoFar: activeSession.verified.length,
      stage1Ms,
      stage2Ms,
      decisionCalls,
      decisionInputTokens,
    };
  }
}
