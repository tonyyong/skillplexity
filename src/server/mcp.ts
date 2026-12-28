import type { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { SearchFilters } from "../core/search-engine.js";
import { searchInterfacesForMcp, type InterfaceMcpItem } from "../core/interface-catalog.js";
import {
  computeObjectStars,
  parseStringArray,
  parseV4Credentials,
  projectSkillCardFromV4,
  type V4ObjectRow,
  type V4SourceRow,
  type V4VersionRow,
} from "../core/schema-v4.js";
import {
  filterUserFacingConfigEnvVars,
  normalizeLicense,
  renderMiniSkillCardMarkdown,
  type SkillCardV1,
} from "../core/skill-card.js";
import {
  SUPPORTED_AGENTS,
  type InstallResolver,
  type TargetAgent,
} from "./install.js";
import { extractClientKey, type SlidingWindowRateLimiter } from "./rate-limit.js";
import { sanitizeLogString, type TelemetryLogger } from "./telemetry.js";

const MAX_MCP_BODY_BYTES = 256 * 1024;
const ALLOWED_METHODS = new Set(["POST", "GET", "DELETE", "OPTIONS"]);

interface CompactCard {
  executionMode: SkillCardV1["purpose"]["executionMode"];
  dataInput: SkillCardV1["purpose"]["dataInput"];
  installReadiness?: "unavailable";
  investmentPhilosophy?: string[];
  dataProviders?: string[];
  liveTrading?: "live_broker_order" | "paper_or_backtest";
  implementationQuality?: "doc_code_mismatch" | "uninspected";
  systemRequirements?: string[];
}

const SEARCH_INPUT_SCHEMA = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe(
        "Short core investing goal (market + asset class + task, 3-12 words; 1..300 chars). Do NOT pack negative filters (e.g. 'no API key', 'exclude docs') into query.",
      ),
    page: z.number().int().min(1).max(10).default(1).describe("1-based page number (integer 1..10, default 1)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(8)
      .describe("Results per page (integer 1..20, default 8)."),
  })
  .strict();

const INSPECT_SKILLS_INPUT_SCHEMA = z
  .object({
    objectIds: z
      .array(z.string().trim().min(1).max(200))
      .min(1)
      .max(10)
      .describe("1..10 canonical 'obj:...' IDs from search_skills (exact param name: objectIds; prefer 2-4 per call)."),
    versionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional specific versionId (single objectId only)."),
    agent: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        "Optional host agent id (e.g. codex, claude-code, cursor, openclaw, windsurf) for tailored install flags; omit or pass any other agent for universal install commands.",
      ),
  })
  .strict();

const SEARCH_INTERFACES_INPUT_SCHEMA = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe(
        "Purpose, market, dataset, or interface name in EN/ZH (e.g. 'free US SEC 13F filings', 'A-share financial statements', 'akshare').",
      ),
    accessTier: z
      .enum(["free", "free_with_key", "freemium", "paid"])
      .optional()
      .describe("Optional access tier filter: free (no key), free_with_key, freemium, or paid."),
    page: z.number().int().min(1).max(10).default(1).describe("1-based page number (integer 1..10, default 1)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(8)
      .describe("Results per page (integer 1..20, default 8)."),
  })
  .strict();

export interface SearchSkillItem {
  objectId: string;
  versionId: string;
  name: string;
  summary: string;
  markets: string[];
  assetClasses: string[];
  accessTier: string;
  language: string;
  likelihood?: number;
  rankScore?: number;
  demotedReason?: string[];
}

export interface SearchExecutionResult {
  results: SearchSkillItem[];
  nearMatches?: SearchSkillItem[];
  page: number;
  hasMore: boolean;
  abstained: boolean;
  searchEngine?: "hybrid" | "fts5";
  cacheHit?: boolean;
  queryLang?: string | null;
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
  fallbackReason?: string;
  ftsEmptyTokens?: boolean;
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
    signal?: AbortSignal,
  ) => Promise<SearchExecutionResult>;
  executeInterfaceSearch?: (
    params: { query: string; accessTier?: string; page: number; limit: number },
    signal?: AbortSignal,
  ) => Promise<{
    total: number;
    page: number;
    hasMore: boolean;
    searchEngine?: "hybrid" | "lexical";
    results: InterfaceMcpItem[];
  }>;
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

function loadV4ProjectedCard(
  db: DatabaseSync,
  installResolver: InstallResolver,
  objectId: string,
  versionId: string,
  agent?: string | null,
): SkillCardV1 | null {
  const obj = db
    .prepare("SELECT object_id, name, summary, language, first_seen, last_updated FROM objects WHERE object_id = ?")
    .get(objectId) as
    | Pick<V4ObjectRow, "object_id" | "name" | "summary" | "language" | "first_seen" | "last_updated">
    | undefined;
  if (!obj) return null;
  const ver = db
    .prepare("SELECT * FROM object_versions WHERE object_id = ? AND version_id = ?")
    .get(objectId, versionId) as V4VersionRow | undefined;
  if (!ver) return null;
  const rawSources = db
    .prepare(
      "SELECT version_id, platform, url, raw_id, author, stars, downloads, fetched_at FROM object_sources WHERE object_id = ? ORDER BY stars DESC, downloads DESC, id ASC",
    )
    .all(objectId) as (Pick<V4SourceRow, "version_id" | "platform" | "url" | "raw_id" | "fetched_at"> & {
    author?: string | null;
    stars?: number | null;
    downloads?: number | null;
  })[];
  const activeSources = installResolver.filterActiveSources(db, objectId, rawSources);
  return projectSkillCardFromV4(obj, ver, activeSources, agent);
}

function toCompactCard(card: SkillCardV1): CompactCard {
  const implQuality = card.completeness.implementationQuality;
  const philosophies = card.domain.finance.investmentPhilosophy.filter((p) => p !== "Neutral");
  const providers = card.domain.finance.dataProviders.slice(0, 4);
  const liveTrading = card.domain.finance.liveTrading;
  return {
    executionMode: card.purpose.executionMode,
    dataInput: card.purpose.dataInput,
    ...(card.install.readiness === "unavailable" ? { installReadiness: "unavailable" as const } : {}),
    ...(philosophies.length > 0 ? { investmentPhilosophy: philosophies } : {}),
    ...(providers.length > 0 ? { dataProviders: providers } : {}),
    ...(liveTrading === "live_broker_order" || liveTrading === "paper_or_backtest"
      ? { liveTrading }
      : {}),
    ...(implQuality === "doc_code_mismatch" || implQuality === "uninspected"
      ? { implementationQuality: implQuality }
      : {}),
    ...(card.runtime.packageDependencies.systemRequirements.length > 0
      ? { systemRequirements: card.runtime.packageDependencies.systemRequirements }
      : {}),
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

const CANONICAL_OBJECT_OR_VERSION_ID_RE = /^(?:obj|ver):[0-9a-f]{8,64}$/i;

function safeLogObjectId(id: string): string {
  return CANONICAL_OBJECT_OR_VERSION_ID_RE.test(id) ? id : "[invalid_id]";
}

function buildSafeArgSummary(rawArgs: unknown): Record<string, unknown> | undefined {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const obj = rawArgs as Record<string, unknown>;
  const argKeys = Object.keys(obj)
    .slice(0, 20)
    .map((k) => sanitizeLogString(k, 32))
    .filter((k): k is string => Boolean(k));
  const summary: Record<string, unknown> = { argKeys };
  if (typeof obj.query === "string") {
    const q = sanitizeLogString(obj.query, 300);
    if (q) summary.query = q;
  }
  if (typeof obj.accessTier === "string" && ["free", "free_with_key", "freemium", "paid"].includes(obj.accessTier)) {
    summary.accessTier = obj.accessTier;
  }
  if (typeof obj.page === "number" && Number.isFinite(obj.page)) summary.page = Math.trunc(obj.page);
  if (typeof obj.limit === "number" && Number.isFinite(obj.limit)) summary.limit = Math.trunc(obj.limit);
  if (Array.isArray(obj.objectIds)) summary.objectIdsCount = obj.objectIds.length;
  if (typeof obj.agent === "string" && (SUPPORTED_AGENTS as readonly string[]).includes(obj.agent)) {
    summary.agent = obj.agent;
  }
  return summary;
}

function createPerRequestServer(
  deps: McpDependencies,
  _clientKey: string,
  reqSignal: AbortSignal,
  reqHeaders: Headers,
  onToolEmitted: () => void,
): McpServer {
  const server = new McpServer(
    {
      name: "skillplexity",
      version: "2.3.0",
    },
    {
      instructions:
        "Investment skill & data-interface discovery (skill-card@1). For skills: search_skills (1-2 queries), then inspect_skills (top 2-3); keep install commands, args & env vars verbatim and disclose uninspected, doc_code_mismatch & live_broker_order caveats. For APIs/SDKs/MCPs: search_interfaces. Use indexed metadata only; never probe, clone, or install unconfirmed.",
    },
  );

  server.registerTool(
    "search_skills",
    {
      title: "Search Investment Skills",
      description:
        "Search investment AI skills by short focused goal (market, asset, task; 3-12 words; no negative filters). Split multi-provider needs into separate calls; stop when hasMore=false. Inspect top 2-3 hits via inspect_skills. Returns triage cards (executionMode, dataInput, accessTier, markets, assetClasses, investmentPhilosophy, dataProviders, rankScore, demotedReason). On abstained=true, inspect nearMatches.",
      inputSchema: SEARCH_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      const t0 = Date.now();
      const filters: SearchFilters = {};
      const effectiveSignal = AbortSignal.any([reqSignal, extra.signal]);

      const enrichBatch = (items: SearchExecutionResult["results"]) =>
        items.flatMap((item) => {
          const v4Card = loadV4ProjectedCard(deps.db, deps.installResolver, item.objectId, item.versionId);
          if (!v4Card) return [];
          return [
            {
              objectId: item.objectId,
              name: v4Card.name,
              summary: v4Card.purpose.summary,
              markets: v4Card.domain.finance.markets,
              assetClasses: v4Card.domain.finance.assetClasses,
              accessTier: v4Card.runtime.accessTier,
              ...(item.likelihood !== undefined ? { likelihood: item.likelihood } : {}),
              ...(item.rankScore !== undefined ? { rankScore: item.rankScore } : {}),
              ...(item.demotedReason && item.demotedReason.length > 0 ? { demotedReason: item.demotedReason } : {}),
              card: toCompactCard(v4Card),
            },
          ];
        });

      const out = await deps.executeSearch(args.query, filters, args.page, args.limit, effectiveSignal);
      const finalResults = enrichBatch(out.results);
      const finalNearMatches =
        out.abstained && out.nearMatches && out.nearMatches.length > 0 ? enrichBatch(out.nearMatches) : undefined;
      const hasMore = out.hasMore;
      const abstained = out.abstained;

      onToolEmitted();
      const payload: Record<string, unknown> = {
        results: finalResults,
        ...(finalNearMatches && finalNearMatches.length > 0 ? { nearMatches: finalNearMatches } : {}),
        ...(abstained && finalNearMatches && finalNearMatches.length > 0
          ? {
              abstentionHint:
                "No exact match passed the precision threshold. Review nearMatches above and inspect 1-2 closest candidates instead of re-querying.",
            }
          : {}),
        page: args.page,
        hasMore,
        abstained,
      };
      deps.telemetry?.emitFromHeaders(
        "mcp_search",
        reqHeaders,
        {
          query: args.query,
          filters: {},
          page: args.page,
          limit: args.limit,
          resultCount: finalResults.length,
          nearMatchCount: finalNearMatches?.length ?? 0,
          abstained,
          hasMore,
          zeroResults: finalResults.length === 0,
          ...(out.searchEngine ? { searchEngine: out.searchEngine } : {}),
          ...(out.cacheHit !== undefined ? { cacheHit: out.cacheHit } : {}),
          ...(out.queryLang !== undefined && out.queryLang !== null ? { queryLang: out.queryLang } : {}),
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
          responsePayload: payload,
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      };
    },
  );

  server.registerTool(
    "inspect_skills",
    {
      title: "Inspect Skills & Resolve Pre-Install Cards",
      description:
        "Batch-inspect 1..10 skills via objectIds (obj:...; prefer 2-4) and optional host agent id (omit or pass any agent for universal install commands). Returns Markdown skill cards (purpose, I/O, safety, credentials, install). Keep commands/args/env vars verbatim; disclose live_broker_order, uninspected, doc_code_mismatch caveats; never install unconfirmed.",
      inputSchema: INSPECT_SKILLS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => {
      const t0 = Date.now();
      const rawAgent = args.agent?.trim() || null;
      const agent: TargetAgent | null =
        rawAgent && (SUPPORTED_AGENTS as readonly string[]).includes(rawAgent)
          ? (rawAgent as TargetAgent)
          : null;
      const uniqueIds = [...new Set(args.objectIds)];
      if (args.versionId && uniqueIds.length > 1) {
        onToolEmitted();
        const errText = JSON.stringify({
          error: {
            code: "invalid_parameter",
            message: "versionId may only be specified when inspecting a single objectId.",
          },
        });
        deps.telemetry?.emitFromHeaders(
          "mcp_inspect_skills",
          reqHeaders,
          {
            objectIds: uniqueIds.map(safeLogObjectId),
            versionId: args.versionId ? safeLogObjectId(args.versionId) : undefined,
            agent: agent ?? undefined,
            foundCount: 0,
            errorCount: 1,
            errorCode: "invalid_parameter",
            responseText: errText,
          },
          { channel: "mcp", status: 400, latencyMs: Date.now() - t0 },
        );
        return {
          isError: true,
          content: [{ type: "text", text: errText }],
        };
      }

      const inspectedMeta: {
        objectId: string;
        versionId: string;
        name: string;
        readiness: string;
        securityStatus: string;
        implQuality: string;
        accessTier: string;
        executionMode: string;
        firstSource: string | undefined;
        methodsCount: number;
        cardChars: number;
      }[] = [];
      const errors: { objectId: string; code: string; message: string; status: number }[] = [];
      const markdownCards: string[] = [];
      const resolvedLogIds = new Map<string, string>();
      let resolvedVersionLogId: string | undefined;

      const hasStarsCol = (
        deps.db.prepare("PRAGMA table_info(objects)").all() as { name: string }[]
      ).some((c) => c.name === "stars");
      const starsExpr = hasStarsCol ? "o.stars" : "0 AS stars";
      const inspectV4VerStmt = deps.db.prepare("SELECT * FROM object_versions WHERE object_id = ? AND version_id = ?");
      const allSourcesStmt = deps.db.prepare(
        "SELECT version_id, platform, url, raw_id, author, license, stars, downloads, fetched_at FROM object_sources WHERE object_id = ? ORDER BY stars DESC, downloads DESC, id ASC",
      );

      for (const objectId of uniqueIds) {
        const lookup = deps.installResolver.lookupCanonical(
          deps.db,
          objectId,
          uniqueIds.length === 1 ? args.versionId : undefined,
        );

        if (!lookup.ok) {
          errors.push({
            objectId,
            code: lookup.code,
            message: lookup.message,
            status: lookup.status,
          });
          continue;
        }

        const rawSources = allSourcesStmt.all(lookup.obj.object_id) as {
          version_id: string | null;
          platform: string;
          url: string;
          raw_id: string;
          author: string | null;
          license: string | null;
          stars: number | null;
          downloads: number | null;
          fetched_at: string | null;
        }[];
        const activeSources = deps.installResolver.filterActiveSources(deps.db, lookup.obj.object_id, rawSources);
        const versionLicense =
          activeSources
            .filter((s) => s.version_id === lookup.version.version_id)
            .map((s) => normalizeLicense(s.license))
            .find((l): l is string => l !== null) ??
          activeSources.map((s) => normalizeLicense(s.license)).find((l): l is string => l !== null) ??
          null;

        const objRow = deps.db
          .prepare(
            `SELECT o.object_id, o.name, o.author, o.summary, o.language, o.downloads, ${starsExpr}, o.first_seen, o.last_updated
             FROM objects o WHERE o.object_id = ?`,
          )
          .get(lookup.obj.object_id) as
          | (Pick<V4ObjectRow, "object_id" | "name" | "author" | "summary" | "language" | "downloads" | "first_seen" | "last_updated"> & {
              stars: number | null;
            })
          | undefined;
        const verRow = inspectV4VerStmt.get(lookup.obj.object_id, lookup.version.version_id) as
          | V4VersionRow
          | undefined;
        if (!objRow || !verRow) {
          errors.push({
            objectId,
            code: "not_found",
            message: "Skill version record not found.",
            status: 404,
          });
          continue;
        }
        resolvedLogIds.set(objectId, lookup.obj.object_id);
        if (uniqueIds.length === 1 && args.versionId) {
          resolvedVersionLogId = lookup.version.version_id;
        }
        const card = projectSkillCardFromV4(
          objRow,
          verRow,
          activeSources.map((s) => ({ ...s, fetched_at: s.fetched_at ?? "" })),
          agent,
        );
        const author = objRow.author;
        const downloads = objRow.downloads;
        const resolvedStars =
          objRow.stars && objRow.stars > 0 ? objRow.stars : computeObjectStars(activeSources);
        const totalCredentials = parseV4Credentials(verRow.credentials).length;
        const totalConfigEnvVars = filterUserFacingConfigEnvVars(parseStringArray(verRow.config_env_vars)).length;
        const totalOutboundHosts = parseStringArray(verRow.outbound_hosts).length;

        const rawLabel = lookup.version.version_label.trim();
        const cleanVersionLabel = rawLabel && !rawLabel.startsWith("ver:") ? rawLabel : null;

        const renderedCard = renderMiniSkillCardMarkdown(card, {
          versionLabel: cleanVersionLabel,
          license: versionLicense,
          author,
          downloads,
          stars: resolvedStars,
          totalCredentials,
          totalConfigEnvVars,
          totalOutboundHosts,
        });
        inspectedMeta.push({
          objectId: card.objectId,
          versionId: card.versionId,
          name: card.name,
          readiness: card.install.readiness,
          securityStatus: card.completeness.securityStatus ?? "uninspected",
          implQuality: card.completeness.implementationQuality,
          accessTier: card.runtime.accessTier,
          executionMode: card.purpose.executionMode,
          firstSource: card.install.methods[0]?.source ?? undefined,
          methodsCount: card.install.methods.length,
          cardChars: renderedCard.length,
        });
        markdownCards.push(renderedCard);
      }

      onToolEmitted();
      const loggedObjectIds = uniqueIds.map((id) => resolvedLogIds.get(id) ?? safeLogObjectId(id));
      const loggedVersionId = args.versionId
        ? (resolvedVersionLogId ?? safeLogObjectId(args.versionId))
        : undefined;
      if (inspectedMeta.length === 0 && errors.length > 0) {
        const firstErr = errors[0];
        const publicErrors = errors.map(({ objectId, code, message }) => ({ objectId, code, message }));
        const errText = JSON.stringify({
          error: {
            code: firstErr.code,
            message: firstErr.message,
          },
          errors: publicErrors,
        });
        const logErrors = publicErrors.map((e) => ({
          objectId: resolvedLogIds.get(e.objectId) ?? safeLogObjectId(e.objectId),
          code: e.code,
          message: e.message,
        }));
        const logErrText = JSON.stringify({
          error: {
            code: firstErr.code,
            message: firstErr.message,
          },
          errors: logErrors,
        });
        deps.telemetry?.emitFromHeaders(
          "mcp_inspect_skills",
          reqHeaders,
          {
            objectIds: loggedObjectIds,
            versionId: loggedVersionId,
            agent: agent ?? undefined,
            foundCount: 0,
            errorCount: errors.length,
            errorCode: firstErr.code,
            errors: logErrors,
            responseText: logErrText,
          },
          { channel: "mcp", status: firstErr.status, latencyMs: Date.now() - t0 },
        );
        return {
          isError: true,
          content: [{ type: "text", text: errText }],
        };
      }

      const publicErrors = errors.map(({ objectId, code, message }) => ({ objectId, code, message }));
      const logErrors = publicErrors.map((e) => ({
        objectId: resolvedLogIds.get(e.objectId) ?? safeLogObjectId(e.objectId),
        code: e.code,
        message: e.message,
      }));
      const textSections = [...markdownCards];
      if (publicErrors.length > 0) {
        textSections.push(
          ["## Inspection Errors", ...publicErrors.map((e) => `- \`${e.objectId}\`: ${e.code} — ${e.message}`)].join(
            "\n",
          ),
        );
      }
      const responseText = textSections.join("\n\n---\n\n");
      const logTextSections = [...markdownCards];
      if (logErrors.length > 0) {
        logTextSections.push(
          ["## Inspection Errors", ...logErrors.map((e) => `- \`${e.objectId}\`: ${e.code} — ${e.message}`)].join(
            "\n",
          ),
        );
      }
      const logResponseMarkdown = logTextSections.join("\n\n---\n\n");

      deps.telemetry?.emitFromHeaders(
        "mcp_inspect_skills",
        reqHeaders,
        {
          objectIds: loggedObjectIds,
          versionId: loggedVersionId,
          agent: agent ?? undefined,
          foundCount: inspectedMeta.length,
          errorCount: errors.length,
          installStatus: inspectedMeta[0]?.readiness,
          provider: inspectedMeta[0]?.firstSource,
          items: inspectedMeta,
          ...(logErrors.length > 0 ? { errors: logErrors } : {}),
          responseMarkdown: logResponseMarkdown,
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );

      return {
        content: [{ type: "text", text: responseText }],
      };
    },
  );

  server.registerTool(
    "search_interfaces",
    {
      title: "Search Financial Data Interfaces",
      description:
        "Discover verified financial data APIs, SDKs, MCP servers & portals by purpose, market, dataset, or name (EN/ZH; e.g. 'free US SEC 13F filings', 'A-share financials', 'akshare'). Optional accessTier filter (free|free_with_key|freemium|paid). Returns tier, auth, live-probe status, datasetsByTier, limits, docsUrl, envVars/packages, and topSkills (obj:...) ready for inspect_skills.",
      inputSchema: SEARCH_INTERFACES_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const t0 = Date.now();
      const out = deps.executeInterfaceSearch
        ? await deps.executeInterfaceSearch(
            {
              query: args.query,
              accessTier: args.accessTier,
              page: args.page,
              limit: args.limit,
            },
            reqSignal,
          )
        : searchInterfacesForMcp(deps.db, {
            query: args.query,
            accessTier: args.accessTier,
            page: args.page,
            limit: args.limit,
          });
      onToolEmitted();
      const payload = {
        total: out.total,
        page: out.page,
        hasMore: out.hasMore,
        results: out.results,
      };
      deps.telemetry?.emitFromHeaders(
        "mcp_search_interfaces",
        reqHeaders,
        {
          query: args.query,
          ...(args.accessTier ? { accessTier: args.accessTier } : {}),
          page: out.page,
          limit: args.limit,
          resultCount: out.results.length,
          total: out.total,
          hasMore: out.hasMore,
          zeroResults: out.results.length === 0,
          ...("searchEngine" in out && out.searchEngine ? { searchEngine: out.searchEngine } : {}),
          results: out.results.slice(0, 10).map((r, idx) => ({
            rank: idx + 1,
            interfaceId: r.interfaceId,
            name: r.name,
            accessTier: r.accessTier,
            verificationStatus: r.verificationStatus,
            linkedSkillCount: r.linkedSkillCount,
          })),
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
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
      emitRpc(403, { ok: false, errorCode: "forbidden_origin" });
      return jsonErrorResponse(403, "forbidden_origin", "Origin is not allowed for /mcp.", null);
    }

    const method = req.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      emitRpc(405, { ok: false, httpMethod: method, errorCode: "method_not_allowed" });
      return jsonErrorResponse(405, "method_not_allowed", "Method not allowed on /mcp.", validOrigin, {
        Allow: "POST, DELETE, OPTIONS",
      });
    }

    if (method === "OPTIONS") {
      const headers = new Headers({
        Allow: "POST, DELETE, OPTIONS",
        "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, X-Skillplexity-Trace",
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
        emitRpc(415, { ok: false, errorCode: "unsupported_media_type" });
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
          emitRpc(413, { ok: false, errorCode: "payload_too_large" });
          return jsonErrorResponse(413, "payload_too_large", "MCP request body too large.", validOrigin);
        }
      }

      const parsed = await readBoundedJsonBody(req, MAX_MCP_BODY_BYTES);
      if (!parsed.ok) {
        emitRpc(parsed.status, { ok: false, errorCode: parsed.code });
        return jsonErrorResponse(parsed.status, parsed.code, parsed.message, validOrigin);
      }
      if (Array.isArray(parsed.body)) {
        emitRpc(400, { ok: false, errorCode: "batch_not_supported" });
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
        emitRpc(429, { rpcMethod, rpcToolName, ok: false, errorCode: "rate_limited" });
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
          let errorMessage: string | undefined;
          let ok = res.status >= 200 && res.status < 400;
          const resCt = res.headers.get("content-type")?.toLowerCase() ?? "";
          if (resCt.includes("application/json")) {
            try {
              const payload = (await res.clone().json()) as {
                error?: { code?: unknown; message?: unknown };
                result?: { isError?: unknown; content?: unknown };
              };
              if (payload.error && typeof payload.error === "object") {
                ok = false;
                if (typeof payload.error.code === "number") {
                  rpcErrorCode = payload.error.code;
                }
                if (typeof payload.error.message === "string") {
                  errorMessage = payload.error.message;
                }
              } else if (payload.result && typeof payload.result === "object" && payload.result.isError === true) {
                ok = false;
                errorCode = "tool_error";
                const firstContent = Array.isArray(payload.result.content)
                  ? (payload.result.content[0] as { text?: unknown } | undefined)
                  : undefined;
                if (typeof firstContent?.text === "string") {
                  errorMessage = firstContent.text;
                }
              }
            } catch {
            }
          }
          let clientInfo: { name?: string; version?: string } | undefined;
          if (
            deps.telemetry?.isEnabled() &&
            rpcMethod === "initialize" &&
            rpcParams &&
            typeof rpcParams.clientInfo === "object" &&
            rpcParams.clientInfo !== null
          ) {
            const rawClientInfo = rpcParams.clientInfo as Record<string, unknown>;
            const clientInfoName = sanitizeLogString(rawClientInfo.name, 80);
            const clientInfoVersion = sanitizeLogString(rawClientInfo.version, 40);
            if (clientInfoName || clientInfoVersion) {
              clientInfo = {
                ...(clientInfoName ? { name: clientInfoName } : {}),
                ...(clientInfoVersion ? { version: clientInfoVersion } : {}),
              };
            }
          }
          const rpcArgSummary =
            !ok && rpcMethod === "tools/call" && deps.telemetry?.isEnabled()
              ? buildSafeArgSummary(rpcParams?.arguments)
              : undefined;
          emitRpc(res.status, {
            rpcMethod,
            ...(rpcToolName ? { rpcToolName } : {}),
            ...(clientInfo ? { clientInfo } : {}),
            ...(rpcArgSummary ? { rpcArgSummary } : {}),
            ok,
            ...(rpcErrorCode !== undefined ? { rpcErrorCode } : {}),
            ...(errorCode ? { errorCode } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          });
        }
        return applyMcpCorsHeaders(res, validOrigin);
      } catch {
        if (!toolState.emitted) {
          emitRpc(500, {
            rpcMethod,
            ...(rpcToolName ? { rpcToolName } : {}),
            ok: false,
            errorCode: "internal_error",
          });
        }
        return jsonErrorResponse(500, "internal_error", "Internal server error", validOrigin);
      } finally {
        await server.close().catch(() => undefined);
      }
    }

    if (method === "GET") {
      emitRpc(405, { ok: true, httpMethod: method, rpcMethod: "sse_probe_unsupported" });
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
