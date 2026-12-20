#!/usr/bin/env tsx
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { openV3Db, resolveV3DbPath, upsertFtsRow } from "../core/db.js";
import { loadEnv } from "../core/env.js";
import { GeminiV3Client, mapWithConcurrency } from "../core/gemini-client.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";
import {
  buildSkillCardPrompt,
  compileSkillCardV1,
  deriveInstallSummaryFromSources,
  extractStaticFacts,
  isValidSkillCardV1,
  readPackageTextEntriesFromZip,
  resolvePackageZipFile,
  resolveUpstreamUpdatedAt,
  sanitizeUtf16,
  SKILL_CARD_SCANNER_VERSION,
  SKILL_CARD_SEMANTICS_VERSION,
  validateSkillCardSemantics,
  verifyPackageZipIntegrity,
  type SkillCardLlmSemantics,
} from "../core/skill-card.js";
import { packagesDirPath } from "../crawlers/package-store.js";

type BackfillProvider = "gemini" | "anthropic-compat";
type BackfillTier = "runnable-first" | "runnable-only" | "doc-only" | "all";

interface BackfillRow {
  object_id: string;
  name: string;
  summary: string;
  language: string;
  access_pricing: string;
  downloads: number;
  installs: number;
  first_seen: string | null;
  last_updated: string;
  primary_version_id: string;
  published_at: string | null;
  skill_md: string;
  entry_path: string | null;
  frontmatter_name: string | null;
  root_dir: string;
  file_tree_json: string;
  zip_key: string | null;
  package_sha256: string | null;
  skill_md_sha256: string | null;
  access_profile_json: string | null;
  static_facts_json: string | null;
  llm_semantics_json: string | null;
  skill_card_json: string | null;
}

interface SourceRow {
  version_id: string | null;
  platform: string;
  url: string;
  raw_id: string;
  fetched_at: string | null;
}

interface FacetRow {
  facet_type: string;
  value: string;
}

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extractJsonObject(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const m = /\{[\s\S]*\}/.exec(trimmed);
    if (!m) throw new Error("No JSON object found in model output");
    return JSON.parse(m[0]) as unknown;
  }
}

async function extractWithAnthropicCompat(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
}): Promise<SkillCardLlmSemantics> {
  let lastErr = "unknown error";
  const url = `${params.baseUrl.replace(/\/+$/, "")}/v1/messages`;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const content =
      attempt === 0
        ? params.prompt
        : `${params.prompt}\n\nIMPORTANT RETRY FIX: Previous output failed validation (${lastErr}). Return strictly valid RFC-8259 JSON with ALL 14 required keys and valid enum strings.`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, 45_000);
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          redirect: "manual",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": params.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: params.model,
            max_tokens: 2048,
            thinking: { type: "disabled" },
            messages: [{ role: "user", content: sanitizeUtf16(content) }],
          }),
          signal: controller.signal,
        });

        if (res.status >= 300 && res.status < 400) {
          throw new Error(`HTTP ${res.status} redirect blocked`);
        }

        if (!res.ok) {
          lastErr = `HTTP ${res.status}`;
          if (res.status === 429 || res.status >= 500) {
            await sleep(1500 * 2 ** attempt + Math.floor(Math.random() * 400));
            continue;
          }
          throw new Error(`Anthropic-compatible API ${lastErr}: ${(await res.text()).slice(0, 240)}`);
        }

        const data = (await res.json()) as {
          stop_reason?: string;
          content?: { type?: string; text?: string }[];
        };
        const textBlock = (data.content ?? []).find((b) => b.type === "text" && typeof b.text === "string");
        if (!textBlock?.text) {
          lastErr = `empty_text(stop=${data.stop_reason ?? "unknown"})`;
          await sleep(800 * (attempt + 1));
          continue;
        }

        const parsed = extractJsonObject(textBlock.text);
        const checked = validateSkillCardSemantics(parsed);
        if (checked.ok) {
          return {
            ...checked.semantics,
            model: params.model,
            extractedAt: new Date().toISOString(),
          };
        }
        lastErr = checked.issues.join(",");
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      await sleep(1200 * (attempt + 1));
    }
  }
  throw new Error(`Anthropic-compatible extraction failed after 3 attempts: ${lastErr}`);
}

const SCRIPT_RE = /\.(py|js|mjs|cjs|ts|tsx|jsx|sh|bash|rb|go|r)$/i;

function rowHasScripts(fileTreeJson: string): boolean {
  try {
    const arr = JSON.parse(fileTreeJson) as unknown[];
    if (!Array.isArray(arr)) return false;
    return arr.some((item) => {
      if (typeof item === "string") return SCRIPT_RE.test(item);
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const p = (item as { path?: unknown }).path;
        return typeof p === "string" && SCRIPT_RE.test(p);
      }
      return false;
    });
  } catch {
    return false;
  }
}

export async function runBackfillCards(opts: {
  dbPath?: string;
  packagesDir?: string;
  provider?: BackfillProvider;
  model?: string;
  tier?: BackfillTier;
  concurrency?: number;
  limit?: number;
  objectIds?: readonly string[];
  reconcileOnly?: boolean;
  force?: boolean;
} = {}): Promise<{ processed: number; succeeded: number; skipped: number; failed: number }> {
  const dbPath = opts.dbPath ?? resolveV3DbPath();
  const packagesDir = opts.packagesDir ?? packagesDirPath();
  const provider: BackfillProvider = opts.provider ?? "gemini";
  const model = opts.model ?? (provider === "gemini" ? "gemini-3.5-flash-lite" : "glm-5.3-flash");
  const tier: BackfillTier = opts.tier ?? "runnable-first";
  const reconcileOnly = Boolean(opts.reconcileOnly);
  const force = Boolean(opts.force);
  const concurrency = Math.max(
    1,
    opts.concurrency ?? (provider === "anthropic-compat" ? 4 : 12),
  );

  let geminiClient: GeminiV3Client | null = null;
  let anthropicBaseUrl = "";
  let anthropicApiKey = "";

  if (!reconcileOnly) {
    if (provider === "gemini") {
      geminiClient = new GeminiV3Client({ summaryModel: model });
    } else {
      anthropicBaseUrl = (process.env.ANTHROPIC_BASE_URL ?? "").trim();
      anthropicApiKey = process.env.ANTHROPIC_AUTH_TOKEN?.trim() || process.env.ANTHROPIC_API_KEY?.trim() || "";
      if (!anthropicBaseUrl || !anthropicApiKey) {
        throw new Error(
          "anthropic-compat provider requires ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN (or ANTHROPIC_API_KEY)",
        );
      }
    }
  }

  const db = openV3Db(dbPath, false);
  const allRows = db
    .prepare(
      `SELECT o.object_id, o.name, o.summary, o.language, o.access_pricing,
              o.downloads, o.installs, o.first_seen, o.last_updated, o.primary_version_id,
              v.published_at, v.skill_md, v.entry_path, v.frontmatter_name, v.root_dir, v.file_tree_json, v.zip_key,
              v.package_sha256, v.skill_md_sha256,
              v.access_profile_json, v.static_facts_json, v.llm_semantics_json, v.skill_card_json
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id
       ORDER BY o.downloads DESC, o.installs DESC`,
    )
    .all() as unknown as BackfillRow[];

  const idFilter = opts.objectIds !== undefined ? new Set(opts.objectIds) : null;
  const scopedRows = idFilter ? allRows.filter((r) => idFilter.has(r.object_id)) : allRows;

  let filtered = scopedRows;
  if (tier === "runnable-only") {
    filtered = scopedRows.filter((r) => rowHasScripts(r.file_tree_json));
  } else if (tier === "doc-only") {
    filtered = scopedRows.filter((r) => !rowHasScripts(r.file_tree_json));
  } else if (tier === "runnable-first") {
    const withScripts = scopedRows.filter((r) => rowHasScripts(r.file_tree_json));
    const docOnly = scopedRows.filter((r) => !rowHasScripts(r.file_tree_json));
    filtered = [...withScripts, ...docOnly];
  }

  const toProcess: BackfillRow[] = [];
  let skipped = 0;
  for (const row of filtered) {
    if (!reconcileOnly && !force && row.llm_semantics_json && row.static_facts_json && row.skill_card_json) {
      try {
        const parsedSem = JSON.parse(row.llm_semantics_json) as { semanticsVersion?: string };
        const parsedStatic = JSON.parse(row.static_facts_json) as { scannerVersion?: string };
        const parsedCard = JSON.parse(row.skill_card_json) as unknown;
        if (
          parsedSem.semanticsVersion === SKILL_CARD_SEMANTICS_VERSION &&
          parsedStatic.scannerVersion === SKILL_CARD_SCANNER_VERSION &&
          isValidSkillCardV1(parsedCard)
        ) {
          skipped += 1;
          continue;
        }
      } catch {
      }
    }
    toProcess.push(row);
    if (opts.limit && toProcess.length >= opts.limit) break;
  }

  const selSources = db.prepare(
    "SELECT version_id, platform, url, raw_id, fetched_at FROM object_sources WHERE object_id = ?",
  );
  const selFacets = db.prepare(
    "SELECT facet_type, value FROM object_facets WHERE object_id = ?",
  );
  const updVer = db.prepare(
    `UPDATE object_versions
     SET static_facts_json = ?, llm_semantics_json = ?, skill_card_json = ?
     WHERE version_id = ?`,
  );
  const updObjName = db.prepare("UPDATE objects SET name = ? WHERE object_id = ?");

  const workItems = toProcess.map((row) => {
    const sources = selSources.all(row.object_id) as unknown as SourceRow[];
    const facets = selFacets.all(row.object_id) as unknown as FacetRow[];
    return { row, sources, facets };
  });

  const t0 = Date.now();
  let succeeded = 0;
  let failed = 0;
  let repairedNames = 0;
  const pendingWrites: {
    objectId: string;
    versionId: string;
    repairedName?: { name: string; summary: string; tags: string[]; envVars: string[]; skillMd: string };
    staticFactsJson: string;
    llmSemanticsJson: string | null;
    skillCardJson: string;
  }[] = [];

  const flushBatch = (): void => {
    if (pendingWrites.length === 0) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const w of pendingWrites) {
        updVer.run(w.staticFactsJson, w.llmSemanticsJson, w.skillCardJson, w.versionId);
        if (w.repairedName) {
          updObjName.run(w.repairedName.name, w.objectId);
          upsertFtsRow(db, {
            objectId: w.objectId,
            name: w.repairedName.name,
            summary: w.repairedName.summary,
            tags: w.repairedName.tags,
            envVars: w.repairedName.envVars,
            skillMd: w.repairedName.skillMd,
          });
          repairedNames += 1;
        }
      }
      db.exec("COMMIT");
      succeeded += pendingWrites.length;
      pendingWrites.length = 0;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw err;
    }
  };

  console.log(
    `[backfill-cards] mode=${reconcileOnly ? "reconcile-only" : `${provider}/${model}`} tier=${tier} queue=${workItems.length} skipped=${skipped} concurrency=${concurrency}`,
  );

  await mapWithConcurrency(workItems, concurrency, async ({ row, sources, facets }, idx) => {
    try {
      const localZip = resolvePackageZipFile(row.zip_key, packagesDir);
      let zipEntries = null;
      if (
        localZip &&
        verifyPackageZipIntegrity(localZip, {
          rootDir: row.root_dir,
          entryPath: row.entry_path,
          packageSha256: row.package_sha256,
          skillMdSha256: row.skill_md_sha256,
        })
      ) {
        try {
          zipEntries = readPackageTextEntriesFromZip(localZip, row.root_dir);
        } catch {
          zipEntries = null;
        }
      }
      const cleanName = repairCorruptedSkillName(row.name, row.skill_md, row.frontmatter_name);
      const { staticFacts, promptContext } = extractStaticFacts({
        name: cleanName,
        language: row.language || "en",
        skillMd: row.skill_md,
        entryPath: row.entry_path,
        fileTreeJson: row.file_tree_json,
        accessProfileJson: row.access_profile_json,
        zipEntries,
      });

      let llmSemantics: SkillCardLlmSemantics | null = null;
      if (reconcileOnly) {
        if (row.llm_semantics_json) {
          try {
            const parsed = JSON.parse(row.llm_semantics_json) as unknown;
            const checked = validateSkillCardSemantics(parsed);
            if (checked.ok) {
              const existingMeta = parsed as { model?: string; extractedAt?: string };
              llmSemantics = {
                ...checked.semantics,
                model: existingMeta.model,
                extractedAt: existingMeta.extractedAt,
              };
            }
          } catch {
          }
        }
      } else if (provider === "gemini" && geminiClient) {
        const prompt = buildSkillCardPrompt(staticFacts, promptContext, false);
        const res = await geminiClient.extractSkillCardSemantics(prompt);
        llmSemantics = res.semantics;
      } else {
        const prompt = buildSkillCardPrompt(staticFacts, promptContext, true);
        llmSemantics = await extractWithAnthropicCompat({
          baseUrl: anthropicBaseUrl,
          apiKey: anthropicApiKey,
          model,
          prompt,
        });
      }

      const installSummary = deriveInstallSummaryFromSources(
        sources.map((s) => ({
          versionId: s.version_id,
          platform: s.platform,
          url: s.url,
          rawId: s.raw_id,
        })),
        row.primary_version_id,
      );

      const markets = facets.filter((f) => f.facet_type === "market").map((f) => f.value);
      const assetClasses = facets.filter((f) => f.facet_type === "asset_class").map((f) => f.value);
      const family = facets.find((f) => f.facet_type === "family")?.value ?? "Neutral";
      const tags = facets.filter((f) => f.facet_type === "tag").map((f) => f.value);
      const envVars = facets.filter((f) => f.facet_type === "env_var").map((f) => f.value);

      const primaryFetches = sources
        .filter((s) => s.version_id === row.primary_version_id)
        .map((s) => s.fetched_at);
      const allFetches = sources.map((s) => s.fetched_at).filter((v): v is string => Boolean(v)).sort();
      const latestFetched = allFetches.at(-1);
      const card = compileSkillCardV1(staticFacts, llmSemantics, {
        objectId: row.object_id,
        versionId: row.primary_version_id,
        name: cleanName,
        language: row.language || "en",
        summaryFallback: row.summary,
        upstreamUpdatedAt: resolveUpstreamUpdatedAt(row.published_at, primaryFetches),
        indexedAt: (latestFetched || row.first_seen || "unknown").slice(0, 10),
        accessTier: row.access_pricing || "free",
        markets,
        assetClasses,
        family,
        installReadiness: installSummary.readiness,
        installMethods: installSummary.methods,
        groundingText: promptContext.groundingText,
      });

      pendingWrites.push({
        objectId: row.object_id,
        versionId: row.primary_version_id,
        ...(cleanName !== row.name
          ? {
              repairedName: {
                name: cleanName,
                summary: row.summary,
                tags,
                envVars,
                skillMd: row.skill_md,
              },
            }
          : {}),
        staticFactsJson: JSON.stringify(staticFacts),
        llmSemanticsJson: llmSemantics ? JSON.stringify(llmSemantics) : row.llm_semantics_json,
        skillCardJson: JSON.stringify(card),
      });
      if (pendingWrites.length >= 25) flushBatch();
    } catch (err) {
      failed += 1;
      console.warn(
        `[backfill-cards] Failed "${row.name}" (${row.object_id}):`,
        err instanceof Error ? err.message : String(err),
      );
    }

    if ((idx + 1) % 25 === 0 || idx + 1 === workItems.length) {
      flushBatch();
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `[backfill-cards] Progress: ${idx + 1}/${workItems.length} (ok=${succeeded}, err=${failed}, ${elapsed}s)`,
      );
    }
  });

  flushBatch();
  if (repairedNames > 0) {
    console.log(`[backfill-cards] Repaired ${repairedNames} corrupted object names and updated objects_fts.`);
  }
  db.close();
  return { processed: workItems.length, succeeded, skipped, failed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  const providerRaw = readArg("--provider") ?? "gemini";
  if (providerRaw !== "gemini" && providerRaw !== "anthropic-compat") {
    throw new Error(`Unsupported --provider "${providerRaw}" (expected gemini | anthropic-compat)`);
  }
  const tierRaw = readArg("--tier") ?? "runnable-first";
  if (!["runnable-first", "runnable-only", "doc-only", "all"].includes(tierRaw)) {
    throw new Error(`Unsupported --tier "${tierRaw}"`);
  }
  const limitRaw = readArg("--limit");
  const concurrencyRaw = readArg("--concurrency");
  const hasObjectIdsFlag = process.argv.some(
    (a) => a === "--object-ids-file" || a.startsWith("--object-ids-file="),
  );
  const objectIdsFile = readArg("--object-ids-file");
  if (hasObjectIdsFlag && !objectIdsFile) {
    throw new Error("--object-ids-file requires a non-empty file path");
  }
  let objectIds: string[] | undefined;
  if (objectIdsFile !== undefined) {
    const raw = fs.readFileSync(objectIdsFile, "utf8").trim();
    if (!raw) {
      objectIds = [];
    } else if (raw.startsWith("[")) {
      objectIds = (JSON.parse(raw) as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0);
    } else {
      objectIds = raw
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  const result = await runBackfillCards({
    dbPath: readArg("--db"),
    packagesDir: readArg("--packages-dir"),
    provider: providerRaw,
    model: readArg("--model"),
    tier: tierRaw as BackfillTier,
    concurrency: concurrencyRaw ? Number(concurrencyRaw) : undefined,
    limit: limitRaw ? Number(limitRaw) : undefined,
    objectIds,
    reconcileOnly: process.argv.includes("--reconcile-only"),
    force: process.argv.includes("--force"),
  });
  console.log(
    `[backfill-cards] Done: processed=${result.processed} ok=${result.succeeded} skipped=${result.skipped} failed=${result.failed}`,
  );
  if (result.failed > 0 && result.succeeded === 0) process.exit(1);
}
