#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveV3DbPath } from "../core/db.js";
import { createV3App } from "../server/api.js";
import { runCli } from "../../packages/cli/lib/cli.js";

export interface CorpusVerificationFailure {
  objectId: string;
  stage: string;
  detail: string;
}

export interface CorpusVerificationReport {
  ok: boolean;
  dbPath: string;
  totalCorpusObjects: number;
  sampledObjects: number;
  platformCoverage: Record<string, number>;
  multiVersionChecked: number;
  endpointChecksPassed: number;
  failures: CorpusVerificationFailure[];
}

const PLATFORMS = ["github", "skillhub", "clawhub", "agentskill", "modelscope", "skillssh", "skillsmp"];
const SHELL_META_RE = /[;&|`$<>]/;
export const DOC_ONLY_CLEAN_REVIEW_LINE_RE =
  /(?:^|\n)- \*\*Security & review\*\*: Clean · [^\n]*(?:reviewed(?: \(non-doc assets skipped\)| \(non-doc or sampled files skipped\))?|\+ partial docs \(oversized\/sampled\)|only \(companions not fetched\)) \(static \+ AI, not executed\)(?:\n|$)/;

function pickStratifiedObjectIds(
  db: DatabaseSync,
  opts: { topN?: number; perPlatform?: number; multiSourceN?: number; multiVersionN?: number } = {},
): { objectIds: string[]; platformCoverage: Record<string, number> } {
  const topN = opts.topN ?? 20;
  const perPlatform = opts.perPlatform ?? 5;
  const multiSourceN = opts.multiSourceN ?? 8;
  const multiVersionN = opts.multiVersionN ?? 8;

  const picked = new Set<string>();
  const platformCoverage: Record<string, number> = {};

  const topRows = db
    .prepare("SELECT object_id FROM objects ORDER BY downloads DESC, object_id ASC LIMIT ?")
    .all(topN) as { object_id: string }[];
  for (const r of topRows) picked.add(r.object_id);

  for (const plat of PLATFORMS) {
    const rows = db
      .prepare(
        `SELECT DISTINCT o.object_id
         FROM objects o
         JOIN object_sources s ON s.object_id = o.object_id AND s.version_id = o.primary_version_id
         WHERE lower(s.platform) = ?
         ORDER BY o.downloads DESC, o.object_id ASC
         LIMIT ?`,
      )
      .all(plat, perPlatform) as { object_id: string }[];
    platformCoverage[plat] = rows.length;
    for (const r of rows) picked.add(r.object_id);
  }

  const multiSrcRows = db
    .prepare("SELECT object_id FROM objects WHERE source_count >= 2 ORDER BY downloads DESC LIMIT ?")
    .all(multiSourceN) as { object_id: string }[];
  for (const r of multiSrcRows) picked.add(r.object_id);

  const multiVerRows = db
    .prepare("SELECT object_id FROM objects WHERE version_count >= 2 ORDER BY downloads DESC LIMIT ?")
    .all(multiVersionN) as { object_id: string }[];
  for (const r of multiVerRows) picked.add(r.object_id);

  const specialPathRows = db
    .prepare(
      `SELECT DISTINCT object_id FROM object_sources
       WHERE instr(url, '%20') > 0 OR instr(url, '%28') > 0 OR instr(url, '/.skills/') > 0 OR instr(url, '/-MARKET-MIND-AI/') > 0
       LIMIT 6`,
    )
    .all() as { object_id: string }[];
  for (const r of specialPathRows) picked.add(r.object_id);

  return { objectIds: [...picked], platformCoverage };
}

export async function verifyCorpusMatrix(
  dbPath: string,
  opts: { topN?: number; perPlatform?: number; multiSourceN?: number; multiVersionN?: number } = {},
): Promise<CorpusVerificationReport> {
  const { app, db } = createV3App({
    dbPath,
    geminiClient: null,
    enableLogger: false,
    ingressRateLimit: { maxRequests: 10000, windowMs: 60_000 },
    catalogReadRateLimit: { maxRequests: 10000, windowMs: 60_000 },
  });

  const failures: CorpusVerificationFailure[] = [];
  let endpointChecksPassed = 0;
  let multiVersionChecked = 0;

  try {
    const totalCorpusObjects = (db.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
    const distMeta = db
      .prepare("SELECT value FROM meta WHERE key = 'distribution_mode'")
      .get() as { value?: string } | undefined;
    const isPublicMetadataIndex = distMeta?.value === "public-metadata-index";

    const localFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return app.fetch(req);
    }) as typeof globalThis.fetch;

    const base = "http://127.0.0.1:3000";

    const assertOk = async (stage: string, req: Request, objectId = "global"): Promise<Response | null> => {
      const res = await app.fetch(req);
      if (!res.ok) {
        failures.push({ objectId, stage, detail: `HTTP ${res.status}` });
        return null;
      }
      endpointChecksPassed += 1;
      return res;
    };

    await assertOk("GET /health", new Request(`${base}/health`));
    await assertOk("GET /stats", new Request(`${base}/stats`));
    await assertOk("GET /browse", new Request(`${base}/browse?limit=10`));
    await assertOk("GET /browse/facets", new Request(`${base}/browse/facets`));
    await assertOk("GET /api/objects/search", new Request(`${base}/api/objects/search?limit=10`));

    const mcpListRes = await assertOk(
      "POST /mcp tools/list",
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
      }),
    );
    if (mcpListRes) {
      const listPayload = (await mcpListRes.json()) as {
        result?: { tools?: { name: string; description?: string }[] };
      };
      for (const tool of listPayload.result?.tools ?? []) {
        if ((tool.description ?? "").length > 420) {
          failures.push({
            objectId: "global",
            stage: "POST /mcp tools/list",
            detail: `${tool.name} description exceeds 420 chars (${tool.description?.length})`,
          });
        }
      }
    }

    const mcpSearchRes = await assertOk(
      "POST /mcp search_skills",
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_skills", arguments: { query: "stock", limit: 3 } },
        }),
      }),
    );
    if (mcpSearchRes) {
      const payload = (await mcpSearchRes.json()) as {
        error?: unknown;
        result?: { isError?: boolean; content?: { text?: string }[] };
      };
      if (payload.error || payload.result?.isError) {
        failures.push({ objectId: "global", stage: "POST /mcp search_skills", detail: JSON.stringify(payload) });
      } else {
        try {
          const parsedSearch = JSON.parse(payload.result?.content?.[0]?.text ?? "{}") as {
            results?: { card?: Record<string, unknown> }[];
          };
          for (const r of parsedSearch.results ?? []) {
            const c = r.card ?? {};
            if (c.installReadiness !== undefined && c.installReadiness !== "unavailable") {
              failures.push({
                objectId: "global",
                stage: "POST /mcp search_skills",
                detail: `unexpected routine installReadiness=${JSON.stringify(c.installReadiness)}`,
              });
            }
            if (c.liveTrading === "unverified") {
              failures.push({
                objectId: "global",
                stage: "POST /mcp search_skills",
                detail: "liveTrading=unverified leaked into search card",
              });
            }
            if ("language" in c || "scriptsCount" in c) {
              failures.push({
                objectId: "global",
                stage: "POST /mcp search_skills",
                detail: "noisy language/scriptsCount leaked into search card",
              });
            }
          }
        } catch (e) {
          failures.push({
            objectId: "global",
            stage: "POST /mcp search_skills",
            detail: `invalid JSON payload: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
    }

    const { objectIds, platformCoverage } = pickStratifiedObjectIds(db, opts);
    if (objectIds.length === 0) {
      failures.push({ objectId: "global", stage: "sampling", detail: "no objects sampled from target database" });
    }

    for (const objectId of objectIds) {
      const encodedId = encodeURIComponent(objectId);

      const objRes = await assertOk("GET /objects/:id", new Request(`${base}/objects/${encodedId}`), objectId);
      if (!objRes) continue;
      const obj = (await objRes.json()) as {
        objectId: string;
        primaryVersionId: string;
        versions: { versionId: string; skillId: string; isPrimary: boolean; entryPath?: string }[];
        sources: { versionId: string | null; platform: string; url: string }[];
      };

      const primarySources = obj.sources.filter((s) => s.versionId === obj.primaryVersionId);
      if (primarySources.length === 0) {
        failures.push({ objectId, stage: "primary_sources", detail: "primary version has 0 linked sources" });
      }

      const wikiRes = await assertOk("GET /objects/:id/wiki", new Request(`${base}/objects/${encodedId}/wiki`), objectId);
      let entryPath = "SKILL.md";
      if (wikiRes) {
        const wiki = (await wikiRes.json()) as { entryPath?: string; taxonomy?: { accessTier?: string } };
        if (wiki.entryPath) entryPath = wiki.entryPath;
        if (!wiki.taxonomy?.accessTier) {
          failures.push({ objectId, stage: "GET /objects/:id/wiki", detail: "missing taxonomy.accessTier" });
        }
      }

      const primaryVer = obj.versions.find((v) => v.versionId === obj.primaryVersionId) ?? obj.versions.at(0);
      if (primaryVer) {
        const skillRes = await assertOk(
          "GET /skills/:id",
          new Request(`${base}/skills/${encodeURIComponent(primaryVer.skillId)}`),
          objectId,
        );
        if (skillRes) {
          const skillJson = (await skillRes.json()) as { provenance?: { sources?: unknown[] } };
          if (!Array.isArray(skillJson.provenance?.sources)) {
            failures.push({ objectId, stage: "GET /skills/:id", detail: "missing provenance.sources array" });
          }
        }
        await assertOk(
          "GET /skills/:id/access",
          new Request(`${base}/skills/${encodeURIComponent(primaryVer.skillId)}/access`),
          objectId,
        );
        if (!isPublicMetadataIndex) {
          const fileRes = await assertOk(
            "GET /skills/:id/file",
            new Request(`${base}/skills/${encodeURIComponent(primaryVer.skillId)}/file?path=${encodeURIComponent(entryPath)}`),
            objectId,
          );
          if (fileRes) {
            const text = await fileRes.text();
            if (!text.trim()) {
              failures.push({ objectId, stage: "GET /skills/:id/file", detail: "empty primary document" });
            }
          }
        }
      }

      const mcpInspectRes = await assertOk(
        "POST /mcp inspect_skills",
        new Request(`${base}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "inspect_skills", arguments: { objectIds: [objectId] } },
          }),
        }),
        objectId,
      );
      if (mcpInspectRes) {
        const mcpJson = (await mcpInspectRes.json()) as {
          error?: unknown;
          result?: {
            isError?: boolean;
            content?: { type?: string; text?: string }[];
          };
        };
        const firstText = mcpJson.result?.content?.[0]?.text ?? "";
        if (
          mcpJson.error ||
          mcpJson.result?.isError ||
          !firstText.includes("## 1. Capability & Fit") ||
          !firstText.includes("## 4. Install & Source")
        ) {
          failures.push({ objectId, stage: "POST /mcp inspect_skills", detail: JSON.stringify(mcpJson) });
        } else {
          if (firstText.includes("**Sample input**:")) {
            failures.push({
              objectId,
              stage: "POST /mcp inspect_skills",
              detail: "deprecated Sample input line present in rendered card",
            });
          }
          if (
            DOC_ONLY_CLEAN_REVIEW_LINE_RE.test(firstText) &&
            firstText.includes("**Side effects**: Unverified")
          ) {
            failures.push({
              objectId,
              stage: "POST /mcp inspect_skills",
              detail: "contradictory unverified mutation scope on doc_only card",
            });
          }
        }
      }

      const cliOut: string[] = [];
      const cliErr: string[] = [];
      const cliCode = await runCli(["info", objectId, "--base-url", base, "--json"], {
        stdout: (line) => cliOut.push(line),
        stderr: (line) => cliErr.push(line),
        fetch: localFetch,
        env: {},
      });
      if (cliCode !== 0) {
        failures.push({ objectId, stage: "CLI info", detail: `exit=${cliCode} stderr=${cliErr.join(" ")}` });
      } else {
        endpointChecksPassed += 1;
        const parsed = JSON.parse(cliOut.join("\n")) as {
          installOptions: { label: string; command: string; pinned: boolean }[];
        };
        const labelSet = new Set<string>();
        for (const opt of parsed.installOptions) {
          if (labelSet.has(opt.label)) {
            failures.push({ objectId, stage: "CLI installOptions", detail: `duplicate label: ${opt.label}` });
          }
          labelSet.add(opt.label);
          if (SHELL_META_RE.test(opt.command)) {
            failures.push({ objectId, stage: "CLI installOptions", detail: `unsafe shell metachar in command: ${opt.command}` });
          }
        }
        const onlyLegacyClawhub =
          primarySources.length > 0 &&
          primarySources.every((s) => s.url.toLowerCase().startsWith("https://clawhub.ai/skills/"));
        if (parsed.installOptions.length === 0 && !onlyLegacyClawhub) {
          failures.push({
            objectId,
            stage: "CLI installOptions",
            detail: `0 install options generated for sources: ${primarySources.map((s) => s.url).join(", ")}`,
          });
        }
      }

      const altVer = obj.versions.find((v) => v.versionId !== obj.primaryVersionId);
      if (altVer) {
        multiVersionChecked += 1;
        const vOut: string[] = [];
        const vErr: string[] = [];
        const vCode = await runCli(["info", objectId, "--version", altVer.versionId, "--base-url", base, "--json"], {
          stdout: (line) => vOut.push(line),
          stderr: (line) => vErr.push(line),
          fetch: localFetch,
          env: {},
        });
        if (vCode !== 0) {
          failures.push({
            objectId,
            stage: "CLI info --version",
            detail: `version=${altVer.versionId} exit=${vCode} stderr=${vErr.join(" ")}`,
          });
        } else {
          endpointChecksPassed += 1;
          const parsedV = JSON.parse(vOut.join("\n")) as {
            wiki?: { versionId?: string };
            installOptions: { pinned: boolean; command: string }[];
          };
          if (parsedV.wiki?.versionId !== altVer.versionId) {
            failures.push({
              objectId,
              stage: "CLI info --version",
              detail: `expected versionId=${altVer.versionId}, got ${parsedV.wiki?.versionId ?? "null"}`,
            });
          }
          for (const opt of parsedV.installOptions) {
            if (!opt.pinned) {
              failures.push({
                objectId,
                stage: "CLI info --version",
                detail: `unpinned install option emitted for explicit version: ${opt.command}`,
              });
            }
          }
        }
      }
    }

    return {
      ok: failures.length === 0,
      dbPath,
      totalCorpusObjects,
      sampledObjects: objectIds.length,
      platformCoverage,
      multiVersionChecked,
      endpointChecksPassed,
      failures,
    };
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const dbArg = process.argv.find((a) => a.startsWith("--db="));
  const dbPath = dbArg ? path.resolve(dbArg.split("=")[1]) : resolveV3DbPath();
  const asJson = process.argv.includes("--json");

  const report = await verifyCorpusMatrix(dbPath);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Corpus Matrix Verification: ${report.sampledObjects} sampled from ${report.totalCorpusObjects} objects (${report.endpointChecksPassed} checks passed, multiVersion=${report.multiVersionChecked})`,
    );
    console.log("  Platform coverage:", JSON.stringify(report.platformCoverage));
    if (report.failures.length > 0) {
      console.log(`Failures (${report.failures.length}):`);
      for (const f of report.failures.slice(0, 20)) {
        console.log(`  [${f.stage}] ${f.objectId}: ${f.detail}`);
      }
    }
    console.log(`Summary: ${report.ok ? "OK" : "FAILED"}`);
  }
  if (!report.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
