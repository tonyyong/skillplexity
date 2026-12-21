import type { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { SearchFilters } from "../core/search-engine.js";
import {
  computeObjectStars,
  isV4CleanDb,
  parseStringArray,
  parseV4Credentials,
  projectSkillCardFromV4,
  type V4ObjectRow,
  type V4SourceRow,
  type V4VersionRow,
} from "../core/schema-v4.js";
import {
  capCardRuntimeArrays,
  cleanCardWarnings,
  compileSkillCardV1,
  deriveInstallSummaryFromSources,
  detectDocSafetySignals,
  extractStaticFacts,
  filterUserFacingConfigEnvVars,
  isConfigOnlyEnvVar,
  isValidSkillCardV1,
  normalizeDataInput,
  normalizeDataProviders,
  normalizeImplQuality,
  reconcileCredentials,
  renderMiniSkillCardMarkdown,
  resolveUpstreamUpdatedAt,
  sanitizeQuickStartHint,
  SKILL_CARD_ACCESS_TIERS,
  SKILL_CARD_ANALYSIS_SCOPES,
  SKILL_CARD_AUTH_MECHANISMS,
  SKILL_CARD_COMPLETENESS_STATUSES,
  SKILL_CARD_DATA_INPUTS,
  SKILL_CARD_EVIDENCE_SOURCES,
  SKILL_CARD_IMPL_QUALITIES,
  SKILL_CARD_INSTALL_READINESSES,
  SKILL_CARD_LIVE_TRADING_STATES,
  SKILL_CARD_MODES,
  SKILL_CARD_SCHEMA_VERSION,
  SKILL_CARD_SECURITY_STATUSES,
  SKILL_CARD_SIDE_EFFECTS,
  type SkillCardLlmSemantics,
  type SkillCardV1,
  validateSkillCardSemantics,
} from "../core/skill-card.js";
import {
  SUPPORTED_AGENTS,
  type InstallResolver,
  type TargetAgent,
} from "./install.js";
import { extractClientKey, type SlidingWindowRateLimiter } from "./rate-limit.js";
import { type TelemetryLogger } from "./telemetry.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";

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

const SKILL_CARD_V1_SCHEMA = z
  .object({
    schemaVersion: z.literal(SKILL_CARD_SCHEMA_VERSION),
    objectId: z.string(),
    versionId: z.string(),
    name: z.string(),
    language: z.string(),
    upstreamUpdatedAt: z.string().nullable(),
    indexedAt: z.string(),
    purpose: z
      .object({
        summary: z.string(),
        expectedInput: z.string().optional(),
        expectedOutput: z.string().optional(),
        capabilities: z.array(z.string()),
        limitations: z.array(z.string()),
        executionMode: z.enum(SKILL_CARD_MODES),
        dataInput: z.enum(SKILL_CARD_DATA_INPUTS),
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
        securityStatus: z.enum(SKILL_CARD_SECURITY_STATUSES),
        securityNote: z.string(),
        warnings: z.array(z.string()),
        analysisScope: z.enum(SKILL_CARD_ANALYSIS_SCOPES),
      })
      .strict(),
    runtime: z
      .object({
        scriptRuntimes: z.array(z.string()),
        packageDependencies: z
          .object({
            hasManifest: z.boolean(),
            pip: z.array(z.string()),
            npm: z.array(z.string()),
            systemRequirements: z.array(z.string()),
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
        configEnvVars: z.array(z.string()),
        externalDependencies: z
          .object({
            mcps: z.array(z.string()),
            skills: z.array(z.string()),
            cliTools: z.array(z.string()),
          })
          .strict(),
        outboundHosts: z.array(z.string()),
        mutationScope: z.enum(SKILL_CARD_SIDE_EFFECTS),
      })
      .strict(),
    install: z
      .object({
        readiness: z.enum(SKILL_CARD_INSTALL_READINESSES),
        methods: z.array(
          z
            .object({
              source: z.string(),
              publisher: z.string().nullable().optional(),
              pinned: z.boolean().optional(),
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
            investmentPhilosophy: z.array(z.string()),
            dataProviders: z.array(z.string()),
            liveTrading: z.enum(SKILL_CARD_LIVE_TRADING_STATES),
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
      .describe("1..5 canonical objectIds from search_skills (prefer 2-3 per call)."),
    versionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Optional specific versionId (single objectId only)."),
    agent: z
      .enum(SUPPORTED_AGENTS)
      .optional()
      .describe(
        `Your host agent id (${SUPPORTED_AGENTS.join(", ")}) for tailored install commands and skills directory.`,
      ),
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

function dbHasVersionColumn(db: DatabaseSync, columnName: string): boolean {
  const cols = db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[];
  return cols.some((c) => c.name === columnName);
}

function migrateLegacySkillCard(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== SKILL_CARD_SCHEMA_VERSION) return parsed;
  const purpose = obj.purpose && typeof obj.purpose === "object" && !Array.isArray(obj.purpose)
    ? (obj.purpose as Record<string, unknown>)
    : null;
  const comp = obj.completeness && typeof obj.completeness === "object" && !Array.isArray(obj.completeness)
    ? (obj.completeness as Record<string, unknown>)
    : null;
  const rt = obj.runtime && typeof obj.runtime === "object" && !Array.isArray(obj.runtime)
    ? (obj.runtime as Record<string, unknown>)
    : null;
  if (!purpose || !comp || !rt) return parsed;
  const rawPkg =
    rt.packageDependencies && typeof rt.packageDependencies === "object" && !Array.isArray(rt.packageDependencies)
      ? (rt.packageDependencies as Record<string, unknown>)
      : rt.packages && typeof rt.packages === "object" && !Array.isArray(rt.packages)
        ? (rt.packages as Record<string, unknown>)
        : null;
  if (!rawPkg) return parsed;

  const restPurpose: Record<string, unknown> = { ...purpose };
  delete restPurpose.tags;
  if (
    restPurpose.expectedInput === undefined &&
    typeof restPurpose.inputsOutputs === "string" &&
    restPurpose.inputsOutputs.trim()
  ) {
    restPurpose.expectedInput = restPurpose.inputsOutputs.trim();
  }
  delete restPurpose.inputsOutputs;
  if (restPurpose.executionMode === undefined && restPurpose.mode !== undefined) {
    restPurpose.executionMode = restPurpose.mode;
  }
  delete restPurpose.mode;
  if (typeof restPurpose.dataInput === "string") {
    restPurpose.dataInput = normalizeDataInput(restPurpose.dataInput);
  }

  const scriptsCount = typeof comp.scriptsCount === "number" ? comp.scriptsCount : 0;
  const legacyVerif = comp.verification;
  const pkgSource = typeof comp.packageSource === "string" ? comp.packageSource : "db_metadata_only";
  const compWarnings = Array.isArray(comp.warnings)
    ? comp.warnings.filter((w): w is string => typeof w === "string")
    : [];
  const hasUninspectedScripts =
    pkgSource !== "zip" ||
    compWarnings.includes("oversized_or_unextracted_scripts") ||
    compWarnings.includes("oversized_archive_uninspected_scripts") ||
    compWarnings.includes("source_zip_missing_locally");
  const derivedScope =
    typeof comp.analysisScope === "string"
      ? comp.analysisScope
      : scriptsCount === 0
        ? "doc_only"
        : legacyVerif === "hybrid_static_llm" && !hasUninspectedScripts
          ? "static_and_ai"
          : "static_scripts_only";
  const cleanedWarnings = cleanCardWarnings(compWarnings);
  const driftNote = typeof comp.docCodeDriftNote === "string" ? comp.docCodeDriftNote.trim() : "";
  const rawImplQuality = typeof comp.implementationQuality === "string" ? comp.implementationQuality : "no_code";
  const normalizedImplQuality =
    scriptsCount === 0
      ? rawImplQuality === "doc_code_mismatch" || comp.docCodeDriftDetected === true || driftNote.length > 0
        ? "doc_code_mismatch"
        : "no_code"
      : hasUninspectedScripts
        ? "uninspected"
        : normalizeImplQuality(rawImplQuality, comp.docCodeDriftDetected === true || driftNote.length > 0);
  const derivedSecurityStatus =
    typeof comp.securityStatus === "string" &&
    (SKILL_CARD_SECURITY_STATUSES as readonly string[]).includes(comp.securityStatus)
      ? comp.securityStatus
      : scriptsCount > 0 && hasUninspectedScripts
        ? "uninspected"
        : "clean";
  const derivedSecurityNote = typeof comp.securityNote === "string" ? comp.securityNote : "";
  const restComp: Record<string, unknown> = {
    ...comp,
    analysisScope: derivedScope,
    implementationQuality: normalizedImplQuality,
    docCodeDriftDetected: normalizedImplQuality === "doc_code_mismatch" || driftNote.length > 0,
    securityStatus: derivedSecurityStatus,
    securityNote: derivedSecurityNote,
    warnings: cleanedWarnings,
  };
  delete restComp.verification;

  const restPkg: Record<string, unknown> = { ...rawPkg };
  delete restPkg.weight;
  if (restPkg.systemRequirements === undefined && restPkg.osBlockers !== undefined) {
    restPkg.systemRequirements = restPkg.osBlockers;
  }
  delete restPkg.osBlockers;

  const rawCreds = Array.isArray(rt.credentials) ? rt.credentials : [];
  const configVars = new Set<string>(
    Array.isArray(rt.configEnvVars) ? rt.configEnvVars.filter((x): x is string => typeof x === "string") : [],
  );
  const filteredCreds = rawCreds.filter((c) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) return true;
    const ev = (c as { envVar?: unknown }).envVar;
    if (typeof ev === "string" && isConfigOnlyEnvVar(ev)) {
      configVars.add(ev);
      return false;
    }
    return true;
  });

  const cappedRt = capCardRuntimeArrays({
    credentials: filteredCreds as SkillCardV1["runtime"]["credentials"],
    configEnvVars: [...configVars].sort(),
    outboundHosts: Array.isArray(rt.outboundHosts ?? rt.domains)
      ? ((rt.outboundHosts ?? rt.domains) as string[]).filter((x): x is string => typeof x === "string")
      : [],
  });
  const restRt: Record<string, unknown> = {
    ...rt,
    scriptRuntimes: rt.scriptRuntimes ?? rt.engines ?? [],
    packageDependencies: restPkg,
    credentials: cappedRt.credentials,
    configEnvVars: cappedRt.configEnvVars,
    externalDependencies: rt.externalDependencies ?? { mcps: [], skills: [], cliTools: [] },
    outboundHosts: cappedRt.outboundHosts,
    mutationScope: rt.mutationScope ?? rt.sideEffects ?? "read_only",
  };
  delete restRt.engines;
  delete restRt.packages;
  delete restRt.domains;
  delete restRt.sideEffects;
  delete restRt.localWritePaths;

  const domainObj =
    obj.domain && typeof obj.domain === "object" && !Array.isArray(obj.domain)
      ? (obj.domain as Record<string, unknown>)
      : null;
  const financeObj =
    domainObj?.finance && typeof domainObj.finance === "object" && !Array.isArray(domainObj.finance)
      ? (domainObj.finance as Record<string, unknown>)
      : null;
  let restDomain = obj.domain;
  if (domainObj && financeObj) {
    const restFinance: Record<string, unknown> = { ...financeObj };
    if (restFinance.investmentPhilosophy === undefined) {
      if (Array.isArray(restFinance.investFamilies)) {
        restFinance.investmentPhilosophy = restFinance.investFamilies;
      } else if (typeof restFinance.family === "string" && restFinance.family.trim()) {
        restFinance.investmentPhilosophy = [restFinance.family.trim()];
      } else {
        restFinance.investmentPhilosophy = ["Neutral"];
      }
    }
    delete restFinance.investFamilies;
    delete restFinance.family;
    if (restFinance.liveTrading === undefined) {
      if (restFinance.tradingRisk !== undefined) {
        restFinance.liveTrading = restFinance.tradingRisk;
      } else if (restFinance.executionRisk !== undefined) {
        restFinance.liveTrading = restFinance.executionRisk;
      }
    }
    delete restFinance.tradingRisk;
    delete restFinance.executionRisk;
    restDomain = { ...domainObj, finance: restFinance };
  }

  return {
    ...obj,
    upstreamUpdatedAt: obj.upstreamUpdatedAt ?? null,
    purpose: restPurpose,
    completeness: restComp,
    runtime: restRt,
    domain: restDomain,
  };
}

function parseStoredSkillCard(rawJson: string | null): SkillCardV1 | null {
  if (!rawJson) return null;
  try {
    const parsed = migrateLegacySkillCard(JSON.parse(rawJson) as unknown);
    const res = SKILL_CARD_V1_SCHEMA.safeParse(parsed);
    return res.success && isValidSkillCardV1(res.data) ? res.data : null;
  } catch {
    return null;
  }
}

function parseStoredLlmSemantics(rawJson: string | null | undefined): SkillCardLlmSemantics | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const res = validateSkillCardSemantics(parsed);
    return res.ok ? res.semantics : null;
  } catch {
    return null;
  }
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
    llmSemanticsJson?: string | null;
    publishedAt?: string | null;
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
    if (params.skillMd && nextCard.completeness.analysisScope === "static_scripts_only") {
      const { hasDocTradeSignal, hasDocMutationSignal } = detectDocSafetySignals(params.skillMd);
      const bumpMutationScope =
        (hasDocTradeSignal || hasDocMutationSignal) &&
        (nextCard.runtime.mutationScope === "read_only" || nextCard.runtime.mutationScope === "local_write");
      const bumpLiveTrading =
        hasDocTradeSignal &&
        (nextCard.domain.finance.liveTrading === "none" ||
          nextCard.domain.finance.liveTrading === "paper_or_backtest");
      if (bumpMutationScope || bumpLiveTrading) {
        nextCard = {
          ...nextCard,
          runtime: {
            ...nextCard.runtime,
            mutationScope: bumpMutationScope ? "unverified" : nextCard.runtime.mutationScope,
          },
          domain: {
            ...nextCard.domain,
            finance: {
              ...nextCard.domain.finance,
              liveTrading: bumpLiveTrading ? "unverified" : nextCard.domain.finance.liveTrading,
            },
          },
        };
      }
    }
    if (nextCard.install.readiness === "unavailable") {
      const liveSources = db
        .prepare("SELECT version_id, platform, url, raw_id FROM object_sources WHERE object_id = ? ORDER BY id ASC")
        .all(params.objectId) as {
        version_id: string | null;
        platform: string;
        url: string;
        raw_id: string | null;
      }[];
      const liveInstall = deriveInstallSummaryFromSources(
        liveSources.map((s) => ({
          versionId: s.version_id,
          platform: s.platform,
          url: s.url,
          rawId: s.raw_id,
        })),
        params.versionId,
      );
      if (liveInstall.readiness !== "unavailable") {
        nextCard = {
          ...nextCard,
          install: {
            ...nextCard.install,
            readiness: liveInstall.readiness,
            methods: liveInstall.methods,
          },
        };
      }
    }
    return {
      ...nextCard,
      runtime: {
        ...nextCard.runtime,
        credentials: reconcileCredentials(nextCard.runtime.credentials),
      },
      domain: {
        ...nextCard.domain,
        finance: {
          ...nextCard.domain.finance,
          dataProviders: normalizeDataProviders(nextCard.domain.finance.dataProviders),
        },
      },
    };
  }

  const facets = db
    .prepare("SELECT facet_type, value FROM object_facets WHERE object_id = ?")
    .all(params.objectId) as { facet_type: string; value: string }[];
  const sources = db
    .prepare("SELECT version_id, platform, url, raw_id, fetched_at FROM object_sources WHERE object_id = ? ORDER BY id ASC")
    .all(params.objectId) as {
    version_id: string | null;
    platform: string;
    url: string;
    raw_id: string;
    fetched_at: string | null;
  }[];

  const { staticFacts, promptContext } = extractStaticFacts({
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
    if (isConfigOnlyEnvVar(ev)) {
      if (!staticFacts.configEnvVars.includes(ev)) {
        staticFacts.configEnvVars.push(ev);
      }
    } else if (!staticFacts.envEvidence.some((e) => e.envVar === ev)) {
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
  const llm = parseStoredLlmSemantics(params.llmSemanticsJson);
  const versionFetches = sources
    .filter((s) => s.version_id === params.versionId)
    .map((s) => s.fetched_at);
  const allFetches = sources.map((s) => s.fetched_at).filter((v): v is string => Boolean(v)).sort();
  const upstreamUpdatedAt = resolveUpstreamUpdatedAt(params.publishedAt, versionFetches);
  const latestFetched = allFetches.at(-1);

  return compileSkillCardV1(staticFacts, llm, {
    objectId: params.objectId,
    versionId: params.versionId,
    name: params.name,
    language: params.language || "en",
    summaryFallback: params.summary,
    upstreamUpdatedAt,
    indexedAt: ((latestFetched || params.indexedAt) ?? "").slice(0, 10) || "unknown",
    accessTier: params.accessTier || "free",
    markets: facets.filter((f) => f.facet_type === "market").map((f) => f.value),
    assetClasses: facets.filter((f) => f.facet_type === "asset_class").map((f) => f.value),
    family: facets.find((f) => f.facet_type === "family")?.value ?? "Neutral",
    installReadiness: installSummary.readiness,
    installMethods: installSummary.methods,
    groundingText: promptContext.groundingText,
  });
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

function createPerRequestServer(
  deps: McpDependencies,
  _clientKey: string,
  _reqSignal: AbortSignal,
  reqHeaders: Headers,
  onToolEmitted: () => void,
): McpServer {
  const hasCardCol = dbHasVersionColumn(deps.db, "skill_card_json");
  const hasLlmCol = dbHasVersionColumn(deps.db, "llm_semantics_json");
  const skillCardColExpr = hasCardCol ? "v.skill_card_json" : "NULL AS skill_card_json";
  const llmSemanticsColExpr = hasLlmCol ? "v.llm_semantics_json" : "NULL AS llm_semantics_json";

  const server = new McpServer(
    {
      name: "skillplexity",
      version: "2.2.0",
    },
    {
      instructions:
        "Investment skill discovery & pre-install audit (skill-card@1). Call search_skills (1-2 queries), then inspect_skills (top 2-3). Use indexed cards only—never probe, clone, web-fetch source URLs, or install unconfirmed. Keep install commands, Quick Start args & env vars verbatim (incl. nearMatches); disclose uninspected, doc_code_mismatch & live_broker_order caveats even on SKILL.md-only guides.",
    },
  );

  server.registerTool(
    "search_skills",
    {
      title: "Search Investment Skills",
      description:
        "Search investment AI skills by short core goal (market, asset, task; 3-12 words; no negative filters). Prefer 1-2 queries, then inspect_skills on top 2-3 hits. Returns compact triage cards (executionMode, dataInput, accessTier, markets, assetClasses, investmentPhilosophy, dataProviders, rankScore, demotedReason, warning flags). On abstained=true, inspect nearMatches directly.",
      inputSchema: SEARCH_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const t0 = Date.now();
      const filters: SearchFilters = {};

      const isV4 = isV4CleanDb(deps.db);
      const verLookup = isV4
        ? null
        : deps.db.prepare(
            `SELECT o.first_seen, o.last_updated, v.published_at, v.skill_md, v.entry_path, v.frontmatter_name, v.file_tree_json, v.access_profile_json, ${skillCardColExpr}, ${llmSemanticsColExpr}
             FROM objects o
             JOIN object_versions v ON v.version_id = ?
             WHERE o.object_id = ?`,
          );

      const enrichBatch = (items: SearchExecutionResult["results"]) =>
        items.map((item) => {
          if (isV4) {
            const v4Card = loadV4ProjectedCard(deps.db, deps.installResolver, item.objectId, item.versionId);
            if (v4Card) {
              return {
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
              };
            }
          }
          const meta = verLookup?.get(item.versionId, item.objectId) as
            | {
                first_seen: string | null;
                last_updated: string;
                published_at: string | null;
                skill_md: string | null;
                entry_path: string | null;
                frontmatter_name: string | null;
                file_tree_json: string | null;
                access_profile_json: string | null;
                skill_card_json: string | null;
                llm_semantics_json: string | null;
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
            llmSemanticsJson: meta?.llm_semantics_json ?? null,
            publishedAt: meta?.published_at ?? null,
            indexedAt: meta?.first_seen ?? undefined,
          });
          return {
            objectId: item.objectId,
            name: cleanName,
            summary: item.summary,
            markets: item.markets,
            assetClasses: item.assetClasses,
            accessTier: item.accessTier,
            ...(item.likelihood !== undefined ? { likelihood: item.likelihood } : {}),
            ...(item.rankScore !== undefined ? { rankScore: item.rankScore } : {}),
            ...(item.demotedReason && item.demotedReason.length > 0 ? { demotedReason: item.demotedReason } : {}),
            card: toCompactCard(card),
          };
        });

      const out = await deps.executeSearch(args.query, filters, args.page, args.limit);
      const finalResults = enrichBatch(out.results);
      const finalNearMatches =
        out.abstained && out.nearMatches && out.nearMatches.length > 0 ? enrichBatch(out.nearMatches) : undefined;
      const hasMore = out.hasMore;
      const abstained = out.abstained;

      onToolEmitted();
      deps.telemetry?.emitFromHeaders(
        "mcp_search",
        reqHeaders,
        {
          query: args.query,
          filters: {},
          page: args.page,
          limit: args.limit,
          resultCount: finalResults.length,
          abstained,
          zeroResults: finalResults.length === 0,
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );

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
        "Batch-inspect 1..5 objectIds (prefer 2-3) with your host agent id (codex, claude-code, gemini-cli, openclaw, antigravity, cursor, windsurf, opencode, github-copilot, hermes-agent, pi). Returns Markdown skill cards (purpose, I/O, safety, credentials, install). Keep commands/args/env vars verbatim; disclose live_broker_order, uninspected, doc_code_mismatch caveats; never install unconfirmed.",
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

      const inspectedMeta: { readiness: string; firstSource: string | undefined }[] = [];
      const errors: { objectId: string; code: string; message: string; status: number }[] = [];
      const markdownCards: string[] = [];

      const isV4 = isV4CleanDb(deps.db);
      const hasStarsCol = (
        deps.db.prepare("PRAGMA table_info(objects)").all() as { name: string }[]
      ).some((c) => c.name === "stars");
      const starsExpr = hasStarsCol ? "o.stars" : "0 AS stars";
      const inspectV4VerStmt = isV4
        ? deps.db.prepare("SELECT * FROM object_versions WHERE object_id = ? AND version_id = ?")
        : null;
      const inspectMetaStmt = isV4
        ? null
        : deps.db.prepare(
            `SELECT o.author, o.downloads, ${starsExpr},
                    o.first_seen, o.last_updated, v.published_at, v.frontmatter_name, v.skill_md, v.entry_path,
                    ${llmSemanticsColExpr}
             FROM objects o
             JOIN object_versions v ON v.version_id = ?
             WHERE o.object_id = ?`,
          );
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
          activeSources.find((s) => s.version_id === lookup.version.version_id && s.license)?.license ??
          activeSources.find((s) => s.license)?.license ??
          null;

        let card: SkillCardV1;
        let author: string | null = null;
        let downloads = 0;
        let resolvedStars = 0;
        let totalCredentials = 0;
        let totalConfigEnvVars = 0;
        let totalOutboundHosts = 0;

        if (isV4 && inspectV4VerStmt) {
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
          card = projectSkillCardFromV4(
            objRow,
            verRow,
            activeSources.map((s) => ({ ...s, fetched_at: s.fetched_at ?? "" })),
            agent,
          );
          author = objRow.author;
          downloads = objRow.downloads;
          resolvedStars =
            objRow.stars && objRow.stars > 0 ? objRow.stars : computeObjectStars(activeSources);
          totalCredentials = parseV4Credentials(verRow.credentials).length;
          totalConfigEnvVars = filterUserFacingConfigEnvVars(parseStringArray(verRow.config_env_vars)).length;
          totalOutboundHosts = parseStringArray(verRow.outbound_hosts).length;
        } else {
          const verMeta = inspectMetaStmt?.get(lookup.version.version_id, lookup.obj.object_id) as
            | {
                author: string | null;
                downloads: number | null;
                stars: number | null;
                first_seen: string | null;
                last_updated: string | null;
                published_at: string | null;
                frontmatter_name: string | null;
                skill_md: string | null;
                entry_path: string | null;
                llm_semantics_json: string | null;
              }
            | undefined;
          const cleanName = repairCorruptedSkillName(
            lookup.obj.name,
            verMeta?.skill_md ?? "",
            verMeta?.frontmatter_name,
          );
          card = loadOrCompileCardForVersion(deps.db, {
            objectId: lookup.obj.object_id,
            versionId: lookup.version.version_id,
            name: cleanName,
            summary: lookup.obj.summary,
            language: lookup.obj.language,
            accessTier: lookup.obj.access_pricing || "free",
            skillMd: verMeta?.skill_md ?? "",
            entryPath: verMeta?.entry_path ?? null,
            fileTreeJson: lookup.version.file_tree_json,
            accessProfileJson: lookup.version.access_profile_json,
            skillCardJson: lookup.version.skill_card_json,
            llmSemanticsJson: verMeta?.llm_semantics_json ?? null,
            publishedAt: verMeta?.published_at ?? null,
            indexedAt: verMeta?.first_seen ?? undefined,
          });
          card.name = cleanName;
          const liveInstall = deriveInstallSummaryFromSources(
            activeSources.map((s) => ({
              versionId: s.version_id,
              platform: s.platform,
              url: s.url,
              rawId: s.raw_id,
              author: s.author,
              stars: s.stars,
              downloads: s.downloads,
            })),
            lookup.version.version_id,
            agent,
            cleanName,
          );
          card.install.readiness = liveInstall.readiness;
          card.install.methods = liveInstall.methods;
          author = verMeta?.author ?? null;
          downloads = verMeta?.downloads ?? 0;
          resolvedStars =
            verMeta?.stars && verMeta.stars > 0 ? verMeta.stars : computeObjectStars(activeSources);
          totalCredentials = card.runtime.credentials.length;
          totalConfigEnvVars = filterUserFacingConfigEnvVars(card.runtime.configEnvVars).length;
          totalOutboundHosts = card.runtime.outboundHosts.length;
        }

        const rawLabel = lookup.version.version_label.trim();
        const cleanVersionLabel = rawLabel && !rawLabel.startsWith("ver:") ? rawLabel : null;

        inspectedMeta.push({
          readiness: card.install.readiness,
          firstSource: card.install.methods[0]?.source ?? undefined,
        });
        markdownCards.push(
          renderMiniSkillCardMarkdown(card, {
            versionLabel: cleanVersionLabel,
            license: versionLicense,
            author,
            downloads,
            stars: resolvedStars,
            totalCredentials,
            totalConfigEnvVars,
            totalOutboundHosts,
          }),
        );
      }

      onToolEmitted();
      if (inspectedMeta.length === 0 && errors.length > 0) {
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
          foundCount: inspectedMeta.length,
          errorCount: errors.length,
          installStatus: inspectedMeta[0]?.readiness,
          provider: inspectedMeta[0]?.firstSource,
        },
        { channel: "mcp", status: 200, latencyMs: Date.now() - t0 },
      );

      const publicErrors = errors.map(({ objectId, code, message }) => ({ objectId, code, message }));
      const textSections = [...markdownCards];
      if (publicErrors.length > 0) {
        textSections.push(
          ["## Inspection Errors", ...publicErrors.map((e) => `- \`${e.objectId}\`: ${e.code} — ${e.message}`)].join(
            "\n",
          ),
        );
      }

      return {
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
