#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, mergeUpsertSkills, getExistingUrls, recomputeAggregatedStats } from "../corpus.js";
import { mapWithConcurrency } from "../../core/gemini-client.js";
import { isInvestmentRelevant, loadDiscoveryQueries } from "../relevance.js";
import {
  extOf,
  hashEntries,
  isKept,
  isNodeModulesPath,
  isSuspiciousNodeModulesLoaderCode,
  isUnexpectedBinaryPath,
  MAX_FILE_BYTES,
  NODE_MODULES_SCRIPT_EXTS,
} from "../package.js";
import { persistZip } from "../package-store.js";
import { normalizeLicense } from "../../core/skill-card.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill, GitHubMeta } from "../../identity/types.js";

const BASE = "https://modelscope.cn";
const PAGE_SIZE = 50;
const MAX_PAGES = parseInt(process.env.MODELSCOPE_MAX_PAGES ?? "3", 10);
const MAX_PER_AUTHOR = parseInt(process.env.MODELSCOPE_MAX_PER_AUTHOR ?? "15", 10);
const MAX_PACK_FILES = 40;
const MAX_PACK_BYTES = 4 * 1024 * 1024;

export interface ModelScopeItem {
  Path?: string;
  Name?: string;
  DisplayName?: string;
  Description?: string;
  DescriptionEn?: string;
  DownloadCount?: number;
  Likes?: number;
  License?: string;
  SourceURL?: string;
  SourceStar?: number;
  SourceForks?: number;
  GmtCreate?: number;
  RepoModify?: number;
  Tags?: string[];
}

interface ModelScopeListResp {
  Code?: number;
  Data?: {
    TotalCount?: number;
    SkillList?: ModelScopeItem[];
  };
}

interface ModelScopeFileEntry {
  Path?: string;
  Name?: string;
  Type?: string;
  Size?: number;
}

interface ModelScopeFilesResp {
  Code?: number;
  Data?: {
    Files?: ModelScopeFileEntry[];
  };
}

const HEADERS = {
  Accept: "application/json",
  "User-Agent": "Skillplexity/1.0",
};

export function modelscopeSkillUrl(owner: string, name: string): string {
  return `${BASE}/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export function resolveModelscopePublishedIso(repoModifySec?: number | null, gmtCreateSec?: number | null): string | null {
  const sec =
    typeof repoModifySec === "number" && Number.isFinite(repoModifySec) && repoModifySec > 0
      ? repoModifySec
      : typeof gmtCreateSec === "number" && Number.isFinite(gmtCreateSec) && gmtCreateSec > 0
        ? gmtCreateSec
        : null;
  if (!sec) return null;
  const ms = sec < 1e12 ? sec * 1000 : sec;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export interface ModelScopeBlobInspection {
  status: "completed" | "suspicious" | "incomplete";
  keptPaths: string[];
  nodeModulesScriptPaths: string[];
  omittedCount: number;
  incompleteReason: string | null;
}

export function inspectModelscopeBlobPaths(entries: readonly ModelScopeFileEntry[]): ModelScopeBlobInspection {
  const keptPaths: string[] = [];
  const nodeModulesScriptPaths: string[] = [];
  let omittedCount = 0;
  let incompleteReason: string | null = null;
  for (const e of entries) {
    if (e.Type !== "blob") continue;
    const p = (e.Path || e.Name || "").replace(/^\/+/, "");
    if (!p) continue;
    if (isUnexpectedBinaryPath(p)) {
      return {
        status: "suspicious",
        keptPaths: [],
        nodeModulesScriptPaths: [],
        omittedCount: 0,
        incompleteReason: null,
      };
    }
    const size = typeof e.Size === "number" ? e.Size : undefined;
    if (isNodeModulesPath(p) && NODE_MODULES_SCRIPT_EXTS.has(extOf(p))) {
      if ((size !== undefined && size > 512 * 1024) || nodeModulesScriptPaths.length >= 12) {
        omittedCount += 1;
        incompleteReason ??= "subdir-cap";
      } else {
        nodeModulesScriptPaths.push(p);
      }
      continue;
    }
    if (!isKept(p, undefined)) continue;
    if (size !== undefined && size > MAX_FILE_BYTES) {
      omittedCount += 1;
      incompleteReason ??= "subdir-cap";
      continue;
    }
    keptPaths.push(p);
  }
  return {
    status: omittedCount > 0 ? "incomplete" : "completed",
    keptPaths,
    nodeModulesScriptPaths,
    omittedCount,
    incompleteReason,
  };
}

export function extractModelscopeBlobPaths(entries: readonly ModelScopeFileEntry[]): string[] {
  const inspected = inspectModelscopeBlobPaths(entries);
  return inspected.status === "suspicious" ? [] : inspected.keptPaths;
}

function parseGithubRepo(url?: string | null): { repo: string; url: string } | null {
  if (!url) return null;
  const m = url.match(/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/|$)/i);
  if (!m) return null;
  return { repo: m[1], url: url.replace(/\/+$/, "") };
}

async function queryModelScope(query: string, pageNumber: number, pageSize = PAGE_SIZE): Promise<ModelScopeItem[]> {
  try {
    const res = await fetch(`${BASE}/api/v1/dolphin/skills`, {
      method: "PUT",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ PageSize: pageSize, PageNumber: pageNumber, Query: query }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as ModelScopeListResp;
    return data?.Data?.SkillList ?? [];
  } catch {
    return [];
  }
}

function looksLikeHtml(buf: Uint8Array): boolean {
  const head = new TextDecoder().decode(buf.subarray(0, 128)).trimStart().toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html");
}

async function fetchModelscopeFileBytes(owner: string, name: string, filePath: string): Promise<Uint8Array | null> {
  const encodedPath = filePath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  const directUrl = `${BASE}/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resolve/master/${encodedPath}`;
  try {
    const res = await fetch(directUrl, { headers: { "User-Agent": "Skillplexity/1.0" } });
    const ct = res.headers.get("content-type") ?? "";
    const expectHtml = /\.(html|htm)$/i.test(filePath);
    if (res.ok && (expectHtml || !/text\/html/i.test(ct))) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 0 && buf.byteLength <= MAX_FILE_BYTES && (expectHtml || !looksLikeHtml(buf))) {
        return buf;
      }
    }
  } catch {
  }
  try {
    const rawApiUrl = `${BASE}/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/repo/raw?FilePath=${encodeURIComponent(filePath)}`;
    const res = await fetch(rawApiUrl, { headers: HEADERS });
    if (!res.ok) return null;
    const j = (await res.json()) as { Data?: { Content?: string } };
    if (typeof j?.Data?.Content === "string" && j.Data.Content.length > 0) {
      const encoded = new TextEncoder().encode(j.Data.Content);
      return encoded.byteLength <= MAX_FILE_BYTES ? encoded : null;
    }
  } catch {
  }
  return null;
}

async function fetchModelscopeFileInspection(owner: string, name: string): Promise<ModelScopeBlobInspection> {
  try {
    const url = `${BASE}/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/repo/files?Recursive=True`;
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) {
      return {
        status: "incomplete",
        keptPaths: [],
        nodeModulesScriptPaths: [],
        omittedCount: 1,
        incompleteReason: "partial-fetch",
      };
    }
    const j = (await res.json()) as ModelScopeFilesResp;
    return inspectModelscopeBlobPaths(j?.Data?.Files ?? []);
  } catch {
    return {
      status: "incomplete",
      keptPaths: [],
      nodeModulesScriptPaths: [],
      omittedCount: 1,
      incompleteReason: "partial-fetch",
    };
  }
}

async function main() {
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;

  console.log("ModelScope Investment-Skill Crawl\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const seenKey = new Set<string>();
  const authorCounts = new Map<string, number>();
  const candidates: ModelScopeItem[] = [];
  const queries = loadDiscoveryQueries().modelscopeQueries;
  const activeQueries = SAMPLE > 0 && SAMPLE <= 10 ? queries.slice(0, 4) : queries;
  const maxPages = SAMPLE > 0 && SAMPLE <= 10 ? 1 : MAX_PAGES;

  for (const q of activeQueries) {
    for (let page = 1; page <= maxPages; page++) {
      const items = await queryModelScope(q, page, PAGE_SIZE);
      if (items.length === 0) break;
      for (const it of items) {
        const owner = (it.Path || "").trim();
        const name = (it.Name || "").trim();
        if (!owner || !name) continue;
        const key = `${owner.toLowerCase()}/${name.toLowerCase()}`;
        if (seenKey.has(key)) continue;
        const url = modelscopeSkillUrl(owner, name);
        if (known.has(url)) continue;
        const text = `${it.DisplayName || name} ${it.Description || ""} ${it.DescriptionEn || ""}`;
        if (!isInvestmentRelevant(text)) continue;
        const authorKey = owner.toLowerCase();
        const prevAuthorCount = authorCounts.get(authorKey) ?? 0;
        if (MAX_PER_AUTHOR > 0 && prevAuthorCount >= MAX_PER_AUTHOR) continue;
        seenKey.add(key);
        authorCounts.set(authorKey, prevAuthorCount + 1);
        candidates.push(it);
      }
      process.stdout.write(`\r   query page ${page}: ${candidates.length} unique candidates   `);
      if (items.length < PAGE_SIZE) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  console.log(`\n\n   ${candidates.length} unique investment candidates from ModelScope`);
  const rawSkills: RawSkill[] = [];
  const packedEntriesByUrl = new Map<
    string,
    { entries: Record<string, Uint8Array>; omittedFileCount: number; incompleteReason: string | null }
  >();
  const skillConcurrency = SAMPLE ? Math.min(3, SAMPLE) : 3;

  await mapWithConcurrency(candidates, skillConcurrency, async (it) => {
    if (SAMPLE && rawSkills.length >= SAMPLE) return;
    const owner = (it.Path || "").trim();
    const name = (it.Name || "").trim();
    const url = modelscopeSkillUrl(owner, name);
    const mdBytes = await fetchModelscopeFileBytes(owner, name, "SKILL.md");
    if (!mdBytes) return;
    const content = new TextDecoder().decode(mdBytes);
    if (content.trim().length < 80 || content.trimStart().startsWith("<!DOCTYPE")) return;
    if (SAMPLE && rawSkills.length >= SAMPLE) return;

    const entries: Record<string, Uint8Array> = { "SKILL.md": mdBytes };
    let totalBytes = mdBytes.byteLength;
    const inspection = await fetchModelscopeFileInspection(owner, name);
    if (inspection.status === "suspicious") return;
    let omittedFileCount = inspection.omittedCount;
    let incompleteReason: string | null = inspection.incompleteReason;
    for (const nmPath of inspection.nodeModulesScriptPaths) {
      const nmBytes = await fetchModelscopeFileBytes(owner, name, nmPath);
      if (!nmBytes) {
        omittedFileCount += 1;
        incompleteReason ??= "partial-fetch";
        continue;
      }
      const nmText = new TextDecoder().decode(nmBytes);
      if (isSuspiciousNodeModulesLoaderCode(nmText).matched) return;
    }
    const allPaths = inspection.keptPaths.filter((p) => p.toLowerCase() !== "skill.md");
    const extraOmitted = Math.max(0, allPaths.length - (MAX_PACK_FILES - 1));
    omittedFileCount += extraOmitted;
    if (extraOmitted > 0) incompleteReason ??= "subdir-cap";
    const paths = allPaths.slice(0, MAX_PACK_FILES - 1);
    const BATCH = 3;
    for (let idx = 0; idx < paths.length; idx += BATCH) {
      const slice = paths.slice(idx, idx + BATCH);
      const fetched = await Promise.all(
        slice.map(async (relPath) => ({ relPath, bytes: await fetchModelscopeFileBytes(owner, name, relPath) })),
      );
      for (const { relPath, bytes } of fetched) {
        if (!bytes) {
          omittedFileCount++;
          incompleteReason ??= "partial-fetch";
          continue;
        }
        if (totalBytes + bytes.byteLength > MAX_PACK_BYTES) {
          omittedFileCount++;
          incompleteReason = "subdir-cap";
          continue;
        }
        entries[relPath] = bytes;
        totalBytes += bytes.byteLength;
      }
    }

    if (SAMPLE && rawSkills.length >= SAMPLE) return;
    packedEntriesByUrl.set(url, { entries, omittedFileCount, incompleteReason });
    rawSkills.push({
      url,
      content,
      metadata: {
        source: "modelscope",
        owner,
        name,
        displayName: it.DisplayName || name,
        summary: it.Description || it.DescriptionEn || "",
        downloads: it.DownloadCount ?? null,
        stars: it.Likes ?? 0,
        license: normalizeLicense(it.License),
        sourceUrl: it.SourceURL || null,
        tags: Array.isArray(it.Tags) ? it.Tags : [],
        createdIso: resolveModelscopePublishedIso(null, it.GmtCreate),
        publishedIso: resolveModelscopePublishedIso(it.RepoModify, it.GmtCreate),
      },
      crawledAt: new Date(),
      platform: "modelscope" as Platform,
    });
    process.stdout.write(`\r   fetched ModelScope packages: ${rawSkills.length}/${candidates.length}   `);
    await new Promise((r) => setTimeout(r, 80));
  });

  if (rawSkills.length === 0) {
    console.log("\nNo new ModelScope investment skills ingested.");
    process.exit(0);
  }

  const fingerprinted: FingerprintedSkill[] = rawSkills.map((raw) => ({
    raw,
    fingerprint: {
      structural: computeStructuralFingerprint(raw),
      semantic: null,
      provenance: {
        source: {
          platform: raw.platform,
          repo: `${raw.metadata.owner}/${raw.metadata.name}`,
          path: `modelscope:${raw.metadata.owner}/${raw.metadata.name}`,
          url: raw.url,
          crawledAt: raw.crawledAt,
        },
        version: {
          declared: null,
          inferred: null,
          lastModified: raw.metadata.publishedIso ? new Date(raw.metadata.publishedIso as string) : null,
        },
        lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
        publisher: { id: (raw.metadata.owner as string) || null, verified: false, reputation: 0 },
      },
    },
  }));

  const deduped = deduplicate(fingerprinted);
  const metaByContent = new Map(rawSkills.map((r) => [computeStructuralFingerprint(r).contentHash, r.metadata]));
  for (const s of deduped.canonicalSkills) {
    const ch = s.versions[0]?.contentHash;
    const md = (ch && metaByContent.get(ch)) || {};
    const rawContent = s.versions[0]?.content || "";
    const parsed = parseGenericSkill({
      url: s.aliases[0]?.url || "",
      content: rawContent,
      metadata: {},
      crawledAt: s.stats.firstSeen,
      platform: "modelscope",
    });
    s.name = (md.displayName as string) || s.name;
    s.capabilities = parsed.capabilities;
    s.description = (md.summary as string) || deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    s.author = (md.owner as string) || null;
    const src = s.provenance.sources[0];
    if (src) {
      src.tags = Array.isArray(md.tags) ? (md.tags as string[]) : [];
      src.githubMeta = {
        stars: (md.stars as number) ?? 0,
        forks: 0,
        watchers: 0,
        openIssues: 0,
        downloads: (md.downloads as number) ?? null,
        createdAt: (md.createdIso as string) ?? null,
        pushedAt: (md.publishedIso as string) ?? null,
        updatedAt: (md.publishedIso as string) ?? null,
        license: normalizeLicense(md.license as string | null | undefined),
        language: null,
        sizeKb: 0,
        defaultBranch: "master",
        releaseCount: 0,
        latestReleaseTag: null,
        latestReleaseAt: (md.publishedIso as string) ?? null,
        fetchedAt: new Date().toISOString(),
      } as GitHubMeta;

      const gh = parseGithubRepo(md.sourceUrl as string | null);
      if (gh) {
        src.upstreamUrl = gh.url;
        src.upstreamOwner = gh.repo.split("/")[0] || null;
      }

      const packed = packedEntriesByUrl.get(src.url);
      if (packed && Object.keys(packed.entries).length > 0) {
        const zipBytes = zipSync(packed.entries);
        const hashed = hashEntries(packed.entries, "", "SKILL.md");
        const { zipPath, zipSize } = persistZip(s.id, zipBytes);
        src.skillMdSha256 = hashed.skillMdSha256;
        src.packageSha = hashed.packageHash;
        src.fuzzyHash = hashed.fuzzyHash;
        src.tokenCount = hashed.tokenCount;
        src.files = hashed.files;
        src.packageIncompleteReason = packed.incompleteReason;
        s.package = {
          rootDir: "",
          source: {
            owner: (md.owner as string) || null,
            repo: (md.name as string) || null,
            sha: null,
            platform: "modelscope",
            url: src.url,
          },
          fileCount: hashed.fileCount,
          totalBytes: hashed.totalBytes,
          zipSize,
          zipPath,
          files: hashed.files,
          packagedAt: new Date().toISOString() as unknown as Date,
          fetchMethod: "modelscope-files",
          completeness: packed.omittedFileCount === 0 && !packed.incompleteReason ? "complete" : "partial",
          incompleteReason: packed.incompleteReason,
          omittedFileCount: packed.omittedFileCount,
        };
      }
      const pubIso = (md.publishedIso as string) ?? null;
      if (pubIso && s.versions[0]) {
        s.versions[0].publishedAt = new Date(pubIso);
      }
      recomputeAggregatedStats(s);
    }
  }

  const before = existing.length;
  mergeUpsertSkills(deduped.canonicalSkills);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`ModelScope: ingested ${deduped.canonicalSkills.length} new (pre-reconcile)`);
  console.log(`   corpus: ${before} -> ${before + deduped.canonicalSkills.length}`);
  console.log(`${"=".repeat(60)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
