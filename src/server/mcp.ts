import type { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { SearchFilters } from "../core/search-engine.js";
import {
  compileSkillCardV1,
  deriveInstallSummaryFromSources,
  detectDocSafetySignals,
  extractStaticFacts,
  isValidSkillCardV1,
  renderMiniSkillCardMarkdown,
  sanitizeQuickStartHint,
  SKILL_CARD_ACCESS_TIERS,
  SKILL_CARD_AUTH_MECHANISMS,
  SKILL_CARD_COMPLETENESS_STATUSES,
  SKILL_CARD_DATA_INPUTS,
  SKILL_CARD_EVIDENCE_SOURCES,
  SKILL_CARD_EXECUTION_RISKS,
  SKILL_CARD_IMPL_QUALITIES,
  SKILL_CARD_INSTALL_READINESSES,
  SKILL_CARD_MODES,
  SKILL_CARD_SCHEMA_VERSION,
  SKILL_CARD_SIDE_EFFECTS,
  type SkillCardExecutionRisk,
  type SkillCardSideEffect,
  type SkillCardV1,
} from "../core/skill-card.js";
import {
  SUPPORTED_AGENTS,
  type InstallResolver,
  type TargetAgent,
} from "./install.js";
import { extractClientKey, type SlidingWindowRateLimiter } from "./rate-limit.js";
import { compactFilters, type TelemetryLogger } from "./telemetry.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";

const MAX_MCP_BODY_BYTES = 256 * 1024;
const ALLOWED_METHODS = new Set(["POST", "GET", "DELETE", "OPTIONS"]);

const MARKETS = ["CN_A", "HK", "US", "CA", "GLOBAL"] as const;
const ASSET_CLASSES = [
  "stock",
  "fund_etf",
  "bond",
  "option",
  "futures",
  "commodity",
  "crypto",
  "fx",
] as const;
const CONTENT_TYPES = ["tool", "knowledge", "hybrid"] as const;
const FAMILIES = [
  "value",
  "growth",
  "indexing",
  "arbitrage",
  "market-timing",
  "charting",
  "information",
  "alternatives",
  "Neutral",
] as const;
const AUTH_TIERS = ["no", "optional", "yes"] as const;
const ACCESS_TIERS = ["free", "free_with_key", "freemium", "paid"] as const;
const LANGUAGES = ["en", "zh", "es", "fr", "ja", "ko", "other"] as const;
const UPDATED_WITHINS = ["1d", "7d", "30d", "90d"] as const;

const SIDE_EFFECT_ORDER: Record<SkillCardSideEffect, number> = {
  read_only: 0,
  local_write: 1,
  unverified: 2,
  external_mutation: 3,
};

const EXECUTION_RISK_ORDER: Record<SkillCardExecutionRisk, number> = {
  none: 0,
  paper_or_backtest: 1,
  unverified: 2,
  live_broker_order: 3,
};

const COMPACT_CARD_SCHEMA = z
  .object({
    mode: z.enum(SKILL_CARD_MODES),
    dataInput: z.enum(SKILL_CARD_DATA_INPUTS),
    completenessStatus: z.enum(SKILL_CARD_COMPLETENESS_STATUSES),
    engines: z.array(z.string()),
    osBlockers: z.array(z.string()),
    sideEffects: z.enum(SKILL_CARD_SIDE_EFFECTS),
    executionRisk: z.enum(SKILL_CARD_EXECUTION_RISKS),
    credentialsCount: z.number().int(),
    installReadiness: z.enum(SKILL_CARD_INSTALL_READINESSES),
    verification: z.enum(["static_only", "hybrid_static_llm"]),
  })
  .strict();

const SEARCH_INPUT_SCHEMA = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe("Search query in English or Chinese describing the investment task or tool (1..500 chars)."),
    market: z.enum(MARKETS).optional().describe("Filter by target market (CN_A, HK, US, CA, GLOBAL)."),
    assetClass: z
      .enum(ASSET_CLASSES)
      .optional()
      .describe("Filter by asset class (stock, fund_etf, bond, option, futures, commodity, crypto, fx)."),
    contentType: z
      .enum(CONTENT_TYPES)
      .optional()
      .describe("Filter by content type: tool (executable scripts), knowledge (guides/prompts), or hybrid."),
    family: z.enum(FAMILIES).optional().describe("Filter by investment strategy family."),
    authTier: z
      .enum(AUTH_TIERS)
      .optional()
      .describe("Filter by authentication requirement: no, optional, or yes."),
    accessTier: z
      .enum(ACCESS_TIERS)
      .optional()
      .describe("Filter by third-party API/data access tier: free, free_with_key, freemium, or paid."),
    language: z
      .enum(LANGUAGES)
      .optional()
      .describe("Filter by primary skill documentation language (en, zh, es, fr, ja, ko, other)."),
    updatedWithin: z
      .enum(UPDATED_WITHINS)
      .optional()
      .describe("Filter by recency window (1d, 7d, 30d, 90d)."),
    mode: z
      .enum(SKILL_CARD_MODES)
      .optional()
      .describe("Filter by execution mode: runnable_script, library_wrapper, prompt_guide, or mcp_server."),
    dataInput: z
      .enum(SKILL_CARD_DATA_INPUTS)
      .optional()
      .describe("Filter by data input pattern: built_in_fetcher, requires_user_data, hybrid, or none."),
    maxSideEffects: z
      .enum(SKILL_CARD_SIDE_EFFECTS)
      .optional()
      .describe("Upper bound on side effects: read_only <= local_write <= unverified <= external_mutation."),
    maxExecutionRisk: z
      .enum(SKILL_CARD_EXECUTION_RISKS)
      .optional()
      .describe("Upper bound on trading risk: none <= paper_or_backtest <= unverified <= live_broker_order."),
    excludeOsBlockers: z
      .boolean()
      .optional()
      .describe("When true, exclude skills with OS-level binary or system library blockers."),
    page: z.number().int().min(1).default(1).describe("1-based page number (integer >= 1, default 1)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(5)
      .describe("Results per page (integer 1..20, default 5)."),
  })
  .strict();

const SEARCH_OUTPUT_SCHEMA = z
  .object({
    results: z.array(
      z
        .object({
          objectId: z.string(),
          versionId: z.string(),
          name: z.string(),
          summary: z.string(),
          versionLabel: z.string().nullable(),
          accessTier: z.string(),
          authTier: z.string(),
          language: z.string(),
          likelihood: z.number().optional(),
          card: COMPACT_CARD_SCHEMA,
        })
        .strict(),
    ),
    page: z.number().int(),
    hasMore: z.boolean(),
    abstained: z.boolean(),
    zeroHitDiagnostics: z
      .object({
        unfilteredMatchCount: z.number().int(),
        filteredOutByCardConstraints: z.number().int(),
      })
      .strict()
      .optional(),
  })
  .strict();

const SKILL_CARD_V1_SCHEMA = z
  .object({
    schemaVersion: z.literal(SKILL_CARD_SCHEMA_VERSION),
    objectId: z.string(),
    versionId: z.string(),
    name: z.string(),
    language: z.string(),
    indexedAt: z.string(),
    purpose: z
      .object({
        summary: z.string(),
        capabilities: z.array(z.string()),
        limitations: z.array(z.string()),
        mode: z.enum(SKILL_CARD_MODES),
        dataInput: z.enum(SKILL_CARD_DATA_INPUTS),
        tags: z.array(z.string()),
      })
      .strict(),
    completeness: z
      .object({
        status: z.enum(SKILL_CARD_COMPLETENESS_STATUSES),
        scriptsCount: z.number().int().min(0),
        hasManifest: z.boolean(),
        packageSource: z.enum(["zip", "db_metadata_only"]),
        implementationQuality: z.enum(SKILL_CARD_IMPL_QUALITIES),
        docCodeDriftDetected: z.boolean(),
        docCodeDriftNote: z.string(),
        warnings: z.array(z.string()),
        verification: z.enum(["static_only", "hybrid_static_llm"]),
      })
      .strict(),
    runtime: z
      .object({
        engines: z.array(z.string()),
        packages: z
          .object({
            weight: z.enum(["light", "medium", "heavy"]),
            hasManifest: z.boolean(),
            pip: z.array(z.string()),
            npm: z.array(z.string()),
            osBlockers: z.array(z.string()),
          })
          .strict(),
        accessTier: z.enum(SKILL_CARD_ACCESS_TIERS),
        credentials: z.array(
          z
            .object({
              provider: z.string(),
              envVar: z.string().nullable(),
              authMechanism: z.enum(SKILL_CARD_AUTH_MECHANISMS),
              accessTier: z.enum(SKILL_CARD_ACCESS_TIERS),
              required: z.boolean(),
              rationale: z.string(),
              evidenceSource: z.enum(SKILL_CARD_EVIDENCE_SOURCES),
            })
            .strict(),
        ),
        domains: z.array(z.string()),
        sideEffects: z.enum(SKILL_CARD_SIDE_EFFECTS),
        localWritePaths: z.array(z.string()),
      })
      .strict(),
    install: z
      .object({
        readiness: z.enum(SKILL_CARD_INSTALL_READINESSES),
        methods: z.array(
          z
            .object({
              source: z.string(),
              matchesPrimaryVersion: z.boolean(),
              command: z.string().nullable(),
              sourceUrl: z.string().nullable(),
              cliBootstrap: z.string().nullable().optional(),
            })
            .strict(),
        ),
        quickStartHints: z.array(z.string()),
      })
      .strict(),
    domain: z
      .object({
        finance: z
          .object({
            markets: z.array(z.string()),
            assetClasses: z.array(z.string()),
            family: z.string(),
            dataProviders: z.array(z.string()),
            executionRisk: z.enum(SKILL_CARD_EXECUTION_RISKS),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

const INSPECT_SKILLS_INPUT_SCHEMA = z
  .object({
    objectIds: z
      .array(z.string().trim().min(1).max(200))
      .min(1)
      .max(5)
      .describe("1 to 5 canonical objectIds returned by search_skills."),
    versionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional specific versionId (allowed only when inspecting a single objectId)."),
    agent: z
      .enum(SUPPORTED_AGENTS)
      .optional()
      .describe("Optional target agent for tailored install command (codex, claude-code, openclaw, antigravity, pi)."),
  })
  .strict();

const INSPECT_SKILL_ITEM_SCHEMA = z
  .object({
    objectId: z.string(),
    versionId: z.string(),
    versionLabel: z.string().nullable(),
    agent: z.enum(SUPPORTED_AGENTS).nullable(),
    name: z.string(),
    summary: z.string(),
    objectClassification: z
      .object({
        accessTier: z.string(),
        authTier: z.string(),
        envVars: z.array(z.string()),
      })
      .strict(),
    versionScan: z
      .object({
        dependencies: z
          .object({
            pip: z.array(z.string()),
            npm: z.array(z.string()),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    catalogStats: z
      .object({
        author: z.string().nullable(),
        downloads: z.number().int(),
        installs: z.number().int(),
        sourceCount: z.number().int(),
        versionCount: z.number().int(),
        firstSeen: z.string().nullable(),
        lastUpdated: z.string().nullable(),
        publishedAt: z.string().nullable(),
      })
      .strict(),
    installation: z
      .object({
        status: z.enum(["verified", "link_only", "unavailable"]),
        reason: z.string().nullable(),
        provider: z.string().nullable(),
        publisher: z.string().nullable(),
        sourceUrl: z.string().nullable(),
        license: z.string().nullable(),
        checkedAt: z.string().nullable(),
        argv: z.array(z.string()).nullable(),
      })
      .strict(),
    card: SKILL_CARD_V1_SCHEMA,
  })
  .strict();

const INSPECT_SKILLS_OUTPUT_SCHEMA = z
  .object({
    skills: z.array(INSPECT_SKILL_ITEM_SCHEMA),
    errors: z.array(
      z
        .object({
          objectId: z.string(),
          code: z.string(),
          message: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export interface SearchSkillItem {
  objectId: string;
  versionId: string;
  name: string;
  summary: string;
  versionLabel: string | null;
  accessTier: string;
  authTier: string;
  language: string;
  likelihood?: number;
}

export interface SearchExecutionResult {
  results: SearchSkillItem[];
  page: number;
  hasMore: boolean;
  abstained: boolean;
}

export interface McpDependencies {
  db: DatabaseSync;
  installResolver: InstallResolver;
  ingressLimiter: SlidingWindowRateLimiter;
  executeSearch: (
    query: string,
    filters: SearchFilters,
    page: number,
    limit: number,
  ) => Promise<SearchExecutionResult>;
  extraAllowedOrigins?: readonly string[];
  telemetry?: TelemetryLogger;
}

function parseConfiguredOrigins(extra?: readonly string[]): Set<string> {
  const allowed = new Set<string>(["https://skillplexity.com"]);
  const fromEnv = (process.env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const raw of [...fromEnv, ...(extra ?? [])]) {
    try {
      const u = new URL(raw);
      if (u.protocol === "https:" || u.protocol === "http:") {
        allowed.add(u.origin);
      }
    } catch {
    }
  }
  return allowed;
}

export function isAllowedMcpOrigin(origin: string, extraAllowed?: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (origin !== parsed.origin) return false;
  if (parsed.protocol === "http:") {
    const h = parsed.hostname.toLowerCase();
    if (h === "localhost" || h === "127.0.0.1" || h === "[::1]") {
      return true;
    }
  }
  return parseConfiguredOrigins(extraAllowed).has(parsed.origin);
}

function extractDependenciesFromAccessProfile(
  rawJson: string | null,
): { pip: string[]; npm: string[] } | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const pip = Array.isArray(obj.pip)
      ? obj.pip.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const npm = Array.isArray(obj.npm)
      ? obj.npm.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    return { pip, npm };
  } catch {
    return null;
  }
}

function dbHasSkillCardColumn(db: DatabaseSync): boolean {
  const cols = db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[];
  return cols.some((c) => c.name === "skill_card_json");
}

function parseStoredSkillCard(rawJson: string | null): SkillCardV1 | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const res = SKILL_CARD_V1_SCHEMA.safeParse(parsed);
    return res.success && isValidSkillCardV1(res.data) ? res.data : null;
  } catch {
    return null;
  }
}

function loadOrCompileCardForVersion(
  db: DatabaseSync,
  params: {
    objectId: string;
    versionId: string;
    name: string;
    summary: string;
    language: string;
    accessTier: string;
    skillMd: string;
    entryPath?: string | null;
    fileTreeJson: string | null;
    accessProfileJson: string | null;
    skillCardJson: string | null;
    indexedAt?: string;
  },
): SkillCardV1 {
  const stored = parseStoredSkillCard(params.skillCardJson);
  if (stored) {
    const safeHints = stored.install.quickStartHints
      .map((h) => sanitizeQuickStartHint(h))
      .filter((h): h is string => h !== null);
    let nextCard =
      safeHints.length === stored.install.quickStartHints.length &&
      safeHints.every((h, i) => h === stored.install.quickStartHints[i])
        ? stored
        : { ...stored, install: { ...stored.install, quickStartHints: safeHints } };
    if (params.skillMd) {
      const { hasDocTradeSignal, hasDocMutationSignal } = detectDocSafetySignals(params.skillMd);
      const bumpSideEffects =
        (hasDocTradeSignal || hasDocMutationSignal) &&
        (nextCard.runtime.sideEffects === "read_only" || nextCard.runtime.sideEffects === "local_write");
      const bumpExecutionRisk =
        hasDocTradeSignal &&
        (nextCard.domain.finance.executionRisk === "none" ||
          nextCard.domain.finance.executionRisk === "paper_or_backtest");
      if (bumpSideEffects || bumpExecutionRisk) {
        nextCard = {
          ...nextCard,
          runtime: {
            ...nextCard.runtime,
            sideEffects: bumpSideEffects ? "unverified" : nextCard.runtime.sideEffects,
          },
          domain: {
            ...nextCard.domain,
            finance: {
              ...nextCard.domain.finance,
              executionRisk: bumpExecutionRisk ? "unverified" : nextCard.domain.finance.executionRisk,
            },
          },
        };
      }
    }
    return nextCard;
  }

  const facets = db
    .prepare("SELECT facet_type, value FROM object_facets WHERE object_id = ?")
    .all(params.objectId) as { facet_type: string; value: string }[];
  const sources = db
    .prepare("SELECT version_id, platform, url, raw_id FROM object_sources WHERE object_id = ? ORDER BY id ASC")
    .all(params.objectId) as { version_id: string | null; platform: string; url: string; raw_id: string }[];

  const { staticFacts } = extractStaticFacts({
    name: params.name,
    language: params.language || "en",
    skillMd: params.skillMd,
    entryPath: params.entryPath ?? undefined,
    fileTreeJson: params.fileTreeJson,
    accessProfileJson: params.accessProfileJson,
    zipEntries: null,
  });

  const envFacets = facets.filter((f) => f.facet_type === "env_var").map((f) => f.value);
  for (const ev of envFacets) {
    if (!staticFacts.envEvidence.some((e) => e.envVar === ev)) {
      staticFacts.envEvidence.push({ envVar: ev, inCode: false, hardFail: false });
    }
  }

  const installSummary = deriveInstallSummaryFromSources(
    sources.map((s) => ({
      versionId: s.version_id,
      platform: s.platform,
      url: s.url,
      rawId: s.raw_id,
    })),
    params.versionId,
  );

  return compileSkillCardV1(staticFacts, null, {
    objectId: params.objectId,
    versionId: params.versionId,
    name: params.name,
    language: params.language || "en",
    summaryFallback: params.summary,
    tagsFallback: facets.filter((f) => f.facet_type === "tag").map((f) => f.value),
    indexedAt: (params.indexedAt ?? "").slice(0, 10) || "unknown",
    accessTier: params.accessTier || "free",
    markets: facets.filter((f) => f.facet_type === "market").map((f) => f.value),
    assetClasses: facets.filter((f) => f.facet_type === "asset_class").map((f) => f.value),
    family: facets.find((f) => f.facet_type === "family")?.value ?? "Neutral",
    installReadiness: installSummary.readiness,
    installMethods: installSummary.methods,
  });
}

function toCompactCard(card: SkillCardV1): z.infer<typeof COMPACT_CARD_SCHEMA> {
  return {
    mode: card.purpose.mode,
    dataInput: card.purpose.dataInput,
    completenessStatus: card.completeness.status,
    engines: card.runtime.engines,
    osBlockers: card.runtime.packages.osBlockers,
    sideEffects: card.runtime.sideEffects,
    executionRisk: card.domain.finance.executionRisk,
    credentialsCount: card.runtime.credentials.length,
    installReadiness: card.install.readiness,
    verification: card.completeness.verification,
  };
}

function applyMcpCorsHeaders(res: Response, origin: string | null): Response {
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "no-store");
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
    headers.set("Vary", "Origin");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
  origin: string | null,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
    headers.set("Vary", "Origin");
  }
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers,
  });
}

function createPerRequestServer(
  deps: McpDependencies,
  clientKey: string,
  reqSignal: AbortSignal,
  reqHeaders: Headers,
  onToolEmitted: () => void,
): McpServer {
  const hasCardCol = dbHasSkillCardColumn(deps.db);
  const skillCardColExpr = hasCardCol ? "v.skill_card_json" : "NULL AS skill_card_json";

  const server = new McpServer(
    {
      name: "skillplexity",
      version: "2.0.0",
    },
    {
      instructions:
        "Investment skill discovery & pre-install audit (skill-card@1). Always search_skills then inspect_skills before recommending; rely on indexed cards instead of cloning repos, and ask user before installing.",
    },
  );

  server.registerTool(
    "search_skills",
    {
      title: "Search Investment Skills",
      description:
        "Search curated investment-domain AI agent skills with finance and pre-install skill-card@1 filters (limit 1..20, default 5). Use mode=runnable_script when the user wants executable code rather than prompt guides. Returns compact cards (mode, completeness, engines, osBlockers, sideEffects, executionRisk, credentialsCount). Follow with inspect_skills on top candidates; if results are empty, report zero hits honestly and suggest which optional filter to relax without silently weakening user safety or cost constraints.",
      inputSchema: SEARCH_INPUT_SCHEMA,
      outputSchema: SEARCH_OUTPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const t0 = Date.now();
      const filters: SearchFilters = {
        market: args.market,
        assetClass: args.assetClass,
        contentType: args.contentType,
        family: args.family,
        authTier: args.authTier,
        accessTier: args.accessTier,
        language: args.language,
        updatedWithin: args.updatedWithin,
      };
      const hasCardPostFilters =
        args.mode !== undefined ||
        args.dataInput !== undefined ||
        args.maxSideEffects !== undefined ||
        args.maxExecutionRisk !== undefined ||
        args.excludeOsBlockers === true;

      const verLookup = deps.db.prepare(
        `SELECT o.last_updated, v.skill_md, v.entry_path, v.frontmatter_name, v.file_tree_json, v.access_profile_json, ${skillCardColExpr}
         FROM objects o
         JOIN object_versions v ON v.version_id = ?
         WHERE o.object_id = ?`,
      );

      const enrichBatch = (items: SearchExecutionResult["results"]) =>
        items.map((item) => {
          const meta = verLookup.get(item.versionId, item.objectId) as
            | {
                last_updated: string;
                skill_md: string | null;
                entry_path: string | null;
                frontmatter_name: string | null;
                file_tree_json: string | null;
                access_profile_json: string | null;
                skill_card_json: string | null;
              }
            | undefined;
          const cleanName = repairCorruptedSkillName(item.name, meta?.skill_md ?? "", meta?.frontmatter_name);
          const card = loadOrCompileCardForVersion(deps.db, {
            objectId: item.objectId,
            versionId: item.versionId,
            name: cleanName,
            summary: item.summary,
            language: item.language,
            accessTier: item.accessTier,
            skillMd: meta?.skill_md ?? "",
            entryPath: meta?.entry_path ?? null,
            fileTreeJson: meta?.file_tree_json ?? null,
            accessProfileJson: meta?.access_profile_json ?? null,
            skillCardJson: meta?.skill_card_json ?? null,
            indexedAt: meta?.last_updated,
          });
          return {
            ...item,
            name: cleanName,
            card: toCompactCard(card),
          };
        });

      const matchesCardFilters = (entry: ReturnType<typeof enrichBatch>[number]): boolean => {
        const c = entry.card;
        if (args.mode && c.mode !== args.mode) return false;
        if (args.dataInput && c.dataInput !== args.dataInput) return false;
        if (args.maxSideEffects && SIDE_EFFECT_ORDER[c.sideEffects] > SIDE_EFFECT_ORDER[args.maxSideEffects]) {
          return false;
        }
        if (
          args.maxExecutionRisk &&
          EXECUTION_RISK_ORDER[c.executionRisk] > EXECUTION_RISK_ORDER[args.maxExecutionRisk]
        ) {
          return false;
        }
        if (args.excludeOsBlockers && c.osBlockers.length > 0) return false;
        return true;
      };

      let finalResults: ReturnType<typeof enrichBatch> = [];
      let hasMore = false;
      let abstained = false;
      let zeroHitDiagnostics:
        | { unfilteredMatchCount: number; filteredOutByCardConstraints: number }
        | undefined;

      if (!hasCardPostFilters) {
        const out = await deps.executeSearch(args.query, filters, args.page, args.limit);
        finalResults = enrichBatch(out.results);
        hasMore = out.hasMore;
        abstained = out.abstained;
      } else {
        const offset = (args.page - 1) * args.limit;
        const targetFilteredCount = offset + args.limit + 1;
        const allEnriched: ReturnType<typeof enrichBatch> = [];
        const filteredAll: ReturnType<typeof enrichBatch> = [];
        for (let fetchPage = 1; fetchPage <= 10; fetchPage += 1) {
          const pageOut = await deps.executeSearch(args.query, filters, fetchPage, 40);
          if (fetchPage === 1) abstained = pageOut.abstained;
          const batch = enrichBatch(pageOut.results);
          allEnriched.push(...batch);
          for (const entry of batch) {
            if (matchesCardFilters(entry)) filteredAll.push(entry);
          }
          if (pageOut.abstained || !pageOut.hasMore || filteredAll.length >= targetFilteredCount) {
            break;
          }
        }
        finalResults = filteredAll.slice(offset, offset + args.limit);
        hasMore = filteredAll.length > offset + args.limit;
        if (finalResults.length === 0 && !abstained && allEnriched.length > 0) {
          zeroHitDiagnostics = {
            unfilteredMatchCount: allEnriched.length,
            filteredOutByCardConstraints: allEnriched.length - filteredAll.length,
          };
        }
      }

      onToolEmitted();
      deps.telemetry?.emitFromHeaders(
        "mcp_search",
        reqHeaders,
        {
          query: args.query,
          filters: compactFilters({
            market: args.market,
            assetClass: args.assetClass,
            contentType: args.contentType,
            family: args.family,
            authTier: args.authTier,
            accessTier: args.accessTier,
            language: args.language,
            updatedWithin: args.updatedWithin,
            mode: args.mode,
            dataInput: args.dataInput,
            maxSideEffects: args.maxSideEffects,
            maxExecutionRisk: args.maxExecutionRisk,
            excludeOsBlockers: args.excludeOsBlockers ? "true" : undefined,
          }),
          page: args.page,
          limit: args.limit,
          resultCount: finalResults.length,
          abstained,
          zeroResults: finalResults.length === 0,
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );

      const structured: Record<string, unknown> = {
        results: finalResults,
        page: args.page,
        hasMore,
        abstained,
        ...(zeroHitDiagnostics ? { zeroHitDiagnostics } : {}),
      };
      return {
        structuredContent: structured,
        content: [{ type: "text", text: JSON.stringify(structured) }],
      };
    },
  );

  server.registerTool(
    "inspect_skills",
    {
      title: "Inspect Skills & Resolve Pre-Install Cards",
      description:
        "Batch-inspect 1..5 skills by objectIds and return indexed pre-install skill-card@1 data (purpose, completeness/warnings, engines, pip/npm/osBlockers, accessTier, credentials, sideEffects, executionRisk, catalogStats author/freshness/downloads, install status). Rely on these indexed card facts (and call out any unverified fields) to compare candidates; do not clone, download, or run candidate code during discovery, and ask user confirmation before installing.",
      inputSchema: INSPECT_SKILLS_INPUT_SCHEMA,
      outputSchema: INSPECT_SKILLS_OUTPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      const t0 = Date.now();
      const agent: TargetAgent | null = args.agent ?? null;
      const uniqueIds = [...new Set(args.objectIds)];
      if (args.versionId && uniqueIds.length > 1) {
        onToolEmitted();
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: {
                  code: "invalid_parameter",
                  message: "versionId may only be specified when inspecting a single objectId.",
                },
              }),
            },
          ],
        };
      }

      const batchTimeoutSignal = AbortSignal.timeout(4500);
      const combinedSignal = AbortSignal.any([reqSignal, extra.signal, batchTimeoutSignal]);
      const skills: z.infer<typeof INSPECT_SKILL_ITEM_SCHEMA>[] = [];
      const errors: { objectId: string; code: string; message: string; status: number }[] = [];
      const markdownCards: string[] = [];

      const envFacetStmt = deps.db.prepare(
        "SELECT value FROM object_facets WHERE object_id = ? AND facet_type = 'env_var' ORDER BY value ASC",
      );
      const inspectMetaStmt = deps.db.prepare(
        `SELECT o.author, o.downloads, o.installs, o.source_count, o.version_count,
                o.first_seen, o.last_updated, v.published_at, v.frontmatter_name, v.skill_md, v.entry_path
         FROM objects o
         JOIN object_versions v ON v.version_id = ?
         WHERE o.object_id = ?`,
      );

      for (const objectId of uniqueIds) {
        const outcome = await deps.installResolver.resolve(deps.db, {
          objectId,
          versionId: uniqueIds.length === 1 ? args.versionId : undefined,
          agent,
          clientKey,
          signal: combinedSignal,
        });

        if (!outcome.ok) {
          errors.push({
            objectId,
            code: outcome.code,
            message: outcome.message,
            status: outcome.status,
          });
          continue;
        }

        const envVars = (envFacetStmt.all(outcome.obj.object_id) as { value: string }[]).map((r) => r.value);
        const verMeta = inspectMetaStmt.get(outcome.response.versionId, outcome.obj.object_id) as
          | {
              author: string | null;
              downloads: number | null;
              installs: number | null;
              source_count: number | null;
              version_count: number | null;
              first_seen: string | null;
              last_updated: string | null;
              published_at: string | null;
              frontmatter_name: string | null;
              skill_md: string | null;
              entry_path: string | null;
            }
          | undefined;

        const cleanName = repairCorruptedSkillName(
          outcome.obj.name,
          verMeta?.skill_md ?? "",
          verMeta?.frontmatter_name,
        );
        const card = loadOrCompileCardForVersion(deps.db, {
          objectId: outcome.response.objectId,
          versionId: outcome.response.versionId,
          name: cleanName,
          summary: outcome.obj.summary,
          language: outcome.obj.language,
          accessTier: outcome.obj.access_pricing || "free",
          skillMd: verMeta?.skill_md ?? "",
          entryPath: verMeta?.entry_path ?? null,
          fileTreeJson: outcome.version.file_tree_json,
          accessProfileJson: outcome.version.access_profile_json,
          skillCardJson: outcome.version.skill_card_json,
          indexedAt: verMeta?.last_updated ?? undefined,
        });
        card.name = cleanName;
        const dependencies =
          card.completeness.packageSource === "zip"
            ? { pip: card.runtime.packages.pip, npm: card.runtime.packages.npm }
            : extractDependenciesFromAccessProfile(outcome.version.access_profile_json);

        const inst = outcome.response.installation;
        if (inst.status === "verified" && inst.argv && inst.argv.length > 0) {
          const verifiedCmd = inst.argv.join(" ");
          card.install.methods = [
            {
              source: inst.provider ?? "upstream",
              matchesPrimaryVersion: true,
              command: verifiedCmd,
              sourceUrl: inst.sourceUrl,
            },
          ];
          card.install.readiness = inst.provider === "clawhub" ? "npx_zero_install" : "direct_git";
        } else if (inst.status === "link_only" && inst.sourceUrl) {
          card.install.methods = [
            {
              source: inst.provider ?? "upstream",
              matchesPrimaryVersion: true,
              command: null,
              sourceUrl: inst.sourceUrl,
            },
          ];
          card.install.readiness = "needs_cli_bootstrap";
        } else {
          card.install.methods = [];
          card.install.readiness = "unavailable";
        }

        const catalogStats = {
          author: verMeta?.author ?? null,
          downloads: verMeta?.downloads ?? 0,
          installs: verMeta?.installs ?? 0,
          sourceCount: verMeta?.source_count ?? 0,
          versionCount: verMeta?.version_count ?? 1,
          firstSeen: verMeta?.first_seen ?? null,
          lastUpdated: verMeta?.last_updated ?? null,
          publishedAt: verMeta?.published_at ?? null,
        };

        skills.push({
          objectId: outcome.response.objectId,
          versionId: outcome.response.versionId,
          versionLabel: outcome.response.versionLabel,
          agent: outcome.response.agent,
          name: cleanName,
          summary: outcome.obj.summary,
          objectClassification: {
            accessTier: outcome.obj.access_pricing || "free",
            authTier: outcome.obj.auth_tier,
            envVars,
          },
          versionScan: {
            dependencies,
          },
          catalogStats,
          installation: outcome.response.installation,
          card,
        });
        const safeAuthor = (catalogStats.author ?? "unknown")
          .replace(/[\r\n\t]+/g, " ")
          .replace(/[`|#*_<>]/g, "")
          .trim()
          .slice(0, 80) || "unknown";
        const safeUpdated = (catalogStats.lastUpdated?.slice(0, 10) ?? "unknown").replace(/[^0-9-]/g, "") || "unknown";
        const catalogLine = `- **Catalog & Freshness**: author=${safeAuthor} | downloads=${catalogStats.downloads} | installs=${catalogStats.installs} | versions=${catalogStats.versionCount} | sources=${catalogStats.sourceCount} | updated=${safeUpdated}`;
        markdownCards.push(`${renderMiniSkillCardMarkdown(card)}\n${catalogLine}`);
      }

      onToolEmitted();
      if (skills.length === 0 && errors.length > 0) {
        const firstErr = errors[0];
        const publicErrors = errors.map(({ objectId, code, message }) => ({ objectId, code, message }));
        deps.telemetry?.emitFromHeaders(
          "mcp_inspect_skills",
          reqHeaders,
          {
            objectIds: uniqueIds,
            versionId: args.versionId,
            agent: agent ?? undefined,
            foundCount: 0,
            errorCount: errors.length,
            errorCode: firstErr.code,
          },
          { channel: "mcp", status: firstErr.status, latencyMs: Date.now() - t0 },
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: {
                  code: firstErr.code,
                  message: firstErr.message,
                },
                errors: publicErrors,
              }),
            },
          ],
        };
      }

      deps.telemetry?.emitFromHeaders(
        "mcp_inspect_skills",
        reqHeaders,
        {
          objectIds: uniqueIds,
          agent: agent ?? undefined,
          foundCount: skills.length,
          errorCount: errors.length,
          installStatus: skills[0]?.installation.status,
          provider: skills[0]?.installation.provider ?? undefined,
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );

      const publicErrors = errors.map(({ objectId, code, message }) => ({ objectId, code, message }));
      const payload = { skills, errors: publicErrors };
      const textSections = [...markdownCards];
      if (publicErrors.length > 0) {
        textSections.push(
          ["## Inspection Errors", ...publicErrors.map((e) => `- \`${e.objectId}\`: ${e.code} — ${e.message}`)].join(
            "\n",
          ),
        );
      }

      return {
        structuredContent: payload,
        content: [{ type: "text", text: textSections.join("\n\n---\n\n") }],
      };
    },
  );

  return server;
}

async function readBoundedJsonBody(
  req: Request,
  maxBytes: number,
): Promise<
  | { ok: true; body: unknown }
  | { ok: false; status: 400 | 413; code: string; message: string }
> {
  if (!req.body) {
    const text = await req.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, status: 413, code: "payload_too_large", message: "MCP request body too large." };
    }
    try {
      return { ok: true, body: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, status: 400, code: "invalid_json", message: "Invalid JSON payload." };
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
        return { ok: false, status: 413, code: "payload_too_large", message: "MCP request body too large." };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400, code: "invalid_json", message: "Invalid JSON payload." };
  }
}

export function createSkillplexityMcpHandler(deps: McpDependencies): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const t0 = Date.now();
    const emitRpc = (
      status: number,
      fields: Record<string, unknown>,
    ): void => {
      deps.telemetry?.emitFromHeaders("mcp_rpc", req.headers, fields, {
        channel: "mcp",
        status,
        latencyMs: Date.now() - t0,
      });
    };

    const rawOrigin = req.headers.get("origin");
    const validOrigin =
      rawOrigin && isAllowedMcpOrigin(rawOrigin, deps.extraAllowedOrigins)
        ? new URL(rawOrigin).origin
        : null;

    if (rawOrigin && !validOrigin) {
      emitRpc(403, { errorCode: "forbidden_origin" });
      return jsonErrorResponse(403, "forbidden_origin", "Origin is not allowed for /mcp.", null);
    }

    const method = req.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      emitRpc(405, { httpMethod: method, errorCode: "method_not_allowed" });
      return jsonErrorResponse(405, "method_not_allowed", "Method not allowed on /mcp.", validOrigin, {
        Allow: "POST, DELETE, OPTIONS",
      });
    }

    if (method === "OPTIONS") {
      const headers = new Headers({
        Allow: "POST, DELETE, OPTIONS",
        "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
        "Cache-Control": "no-store",
      });
      if (validOrigin) {
        headers.set("Access-Control-Allow-Origin", validOrigin);
        headers.set("Vary", "Origin");
      }
      return new Response(null, { status: 204, headers });
    }

    if (method === "POST") {
      const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("application/json")) {
        emitRpc(415, { errorCode: "unsupported_media_type" });
        return jsonErrorResponse(
          415,
          "unsupported_media_type",
          "Content-Type must be application/json.",
          validOrigin,
        );
      }

      const contentLength = req.headers.get("content-length");
      if (contentLength) {
        const declared = Number.parseInt(contentLength, 10);
        if (Number.isFinite(declared) && declared > MAX_MCP_BODY_BYTES) {
          emitRpc(413, { errorCode: "payload_too_large" });
          return jsonErrorResponse(413, "payload_too_large", "MCP request body too large.", validOrigin);
        }
      }

      const parsed = await readBoundedJsonBody(req, MAX_MCP_BODY_BYTES);
      if (!parsed.ok) {
        emitRpc(parsed.status, { errorCode: parsed.code });
        return jsonErrorResponse(parsed.status, parsed.code, parsed.message, validOrigin);
      }
      if (Array.isArray(parsed.body)) {
        emitRpc(400, { errorCode: "batch_not_supported" });
        return jsonErrorResponse(
          400,
          "batch_not_supported",
          "JSON-RPC batch requests are not supported on /mcp.",
          validOrigin,
        );
      }

      const rpcBody =
        typeof parsed.body === "object" && parsed.body !== null
          ? (parsed.body as Record<string, unknown>)
          : null;
      const rpcMethod = typeof rpcBody?.method === "string" ? rpcBody.method : undefined;
      const rpcParams =
        rpcBody && typeof rpcBody.params === "object" && rpcBody.params !== null
          ? (rpcBody.params as Record<string, unknown>)
          : null;
      const rpcToolName = typeof rpcParams?.name === "string" ? rpcParams.name : undefined;

      const clientKey = extractClientKey(req.headers);
      const quota = deps.ingressLimiter.check(clientKey);
      if (!quota.allowed) {
        emitRpc(429, { rpcMethod, rpcToolName, errorCode: "rate_limited" });
        return jsonErrorResponse(429, "rate_limited", "Ingress quota exceeded.", validOrigin, {
          "Retry-After": String(quota.retryAfterSeconds),
        });
      }

      const toolState = { emitted: false };
      const server = createPerRequestServer(deps, clientKey, req.signal, req.headers, () => {
        toolState.emitted = true;
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_MCP_BODY_BYTES,
      });

      try {
        await server.connect(transport);
        const res = await transport.handleRequest(req, { parsedBody: parsed.body });
        if (!toolState.emitted) {
          let rpcErrorCode: number | undefined;
          let errorCode: string | undefined;
          let ok = res.status >= 200 && res.status < 400;
          const resCt = res.headers.get("content-type")?.toLowerCase() ?? "";
          if (resCt.includes("application/json")) {
            try {
              const payload = (await res.clone().json()) as {
                error?: { code?: unknown };
                result?: { isError?: unknown };
              };
              if (payload.error && typeof payload.error === "object") {
                ok = false;
                if (typeof payload.error.code === "number") {
                  rpcErrorCode = payload.error.code;
                }
              } else if (payload.result && typeof payload.result === "object" && payload.result.isError === true) {
                ok = false;
                errorCode = "tool_error";
              }
            } catch {
            }
          }
          emitRpc(res.status, {
            rpcMethod,
            ...(rpcToolName ? { rpcToolName } : {}),
            ok,
            ...(rpcErrorCode !== undefined ? { rpcErrorCode } : {}),
            ...(errorCode ? { errorCode } : {}),
          });
        }
        return applyMcpCorsHeaders(res, validOrigin);
      } finally {
        await server.close().catch(() => undefined);
      }
    }

    if (method === "GET") {
      emitRpc(405, { httpMethod: method, errorCode: "method_not_allowed" });
      return jsonErrorResponse(
        405,
        "method_not_allowed",
        "Stateless MCP endpoint does not open standalone SSE streams; use POST /mcp.",
        validOrigin,
        { Allow: "POST, DELETE, OPTIONS" },
      );
    }

    emitRpc(204, { httpMethod: method });
    return new Response(null, {
      status: 204,
      headers: {
        "Cache-Control": "no-store",
        ...(validOrigin
          ? {
              "Access-Control-Allow-Origin": validOrigin,
              "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
              Vary: "Origin",
            }
          : {}),
      },
    });
  };
}
