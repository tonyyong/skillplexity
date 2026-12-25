import { zipSync } from "fflate";
import {
  extOf,
  fetchZipBuffer,
  safeUnzipWithReason,
  hashEntries,
  isKept,
  isNodeModulesPath,
  isSuspiciousNodeModulesLoaderCode,
  isUnexpectedBinaryPath,
  MAX_FILE_BYTES,
  NODE_MODULES_SCRIPT_EXTS,
  normalizeForChecksum,
  sha256Hex,
} from "./package.js";
import { persistZip, hasPersistedPackage } from "./package-store.js";
import { fingerprintText } from "../identity/fingerprint/structural.js";
import { deriveSkillHubSlug, deriveClawHubSlug, deriveClawHubOwner } from "./enrich.js";
import { isCanonicalSkillExcluded, type ExcludedCatalogLookup } from "./exclusions.js";
import type {
  CanonicalSkill,
  PackageCompleteness,
  PackageFetchMethod,
  ProvenanceSource,
  Platform,
} from "../identity/types.js";
import type { HashedPackage, ZipFetchResult } from "./package.js";

export const DEFAULT_MAX_ATTEMPTS = 3;

const SH_HEADERS = { Origin: "https://skillhub.cn", Referer: "https://skillhub.cn/" };

export function resolveDownloadUrl(
  src: ProvenanceSource,
): { url: string; headers: Record<string, string>; rootDir: string; entryFile: string | null; owner: string | null; repo: string | null; sha: string | null } | null {
  const ghHeaders: Record<string, string> = process.env.GITHUB_TOKEN
    ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" }
    : { Accept: "application/vnd.github+json" };

  if (src.platform === "skillhub") {
    const slug = deriveSkillHubSlug(src);
    return slug ? { url: `https://api.skillhub.cn/api/v1/download?slug=${encodeURIComponent(slug)}`, headers: SH_HEADERS, rootDir: "", entryFile: null, owner: null, repo: null, sha: null } : null;
  }
  if (src.platform === "clawhub") {
    const slug = deriveClawHubSlug(src);
    if (!slug) return null;
    const owner = deriveClawHubOwner(src);
    const qs = owner
      ? `slug=${encodeURIComponent(slug)}&ownerHandle=${encodeURIComponent(owner)}`
      : `slug=${encodeURIComponent(slug)}`;
    return { url: `https://clawhub.ai/api/download?${qs}`, headers: {}, rootDir: "", entryFile: null, owner, repo: null, sha: null };
  }

  if (src.platform === "github" || src.platform === "skillssh" || src.platform === "agentskill") {
    const m = src.url.match(/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
    if (!m) return null;
    const [, owner, repo, sha, rawFilePath] = m;
    const filePath = rawFilePath
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join("/");
    const rootDir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";

    const entryFile = filePath.split("/").pop() ?? null;
    return { url: `https://codeload.github.com/${owner}/${repo}/zip/${sha}`, headers: ghHeaders, rootDir, entryFile, owner, repo, sha };
  }

  if (src.platform === "skillsmp") {
    const m = src.url.match(/github\.com\/([^/]+)\/([^/]+?)\/tree\/([^/]+)\/(.+)$/);
    if (m) {
      const [, owner, repo, branch, dir] = m;

      return { url: `https://codeload.github.com/${owner}/${repo}/zip/${encodeURIComponent(branch)}`, headers: ghHeaders, rootDir: dir, entryFile: null, owner, repo, sha: null };
    }

    const bare = src.url.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
    if (bare) {
      const [, owner, repo] = bare;
      return { url: `https://codeload.github.com/${owner}/${repo}/zip/HEAD`, headers: ghHeaders, rootDir: "", entryFile: null, owner, repo, sha: null };
    }
    return null;
  }
  return null;
}

export interface DownloadedArtifact {
  buf: Uint8Array;
  pkg: HashedPackage;
  fetchMethod?: PackageFetchMethod;
  completeness?: PackageCompleteness;
  incompleteReason?: string | null;
  omittedFileCount?: number;
}

export type DownloadOutcome =
  | ({ kind: "ok"; cached?: boolean } & DownloadedArtifact)
  | { kind: "failed"; status: number; permanent: boolean; oversize?: boolean; cached?: boolean };

export type Downloader = (
  url: string,
  headers: Record<string, string>,
  rootDir: string,
  entryFile?: string | null,
) => Promise<DownloadOutcome>;

export type GithubSubdirFetcher = (
  owner: string,
  repo: string,
  sha: string,
  rootDir: string,
  entryFile: string | null,
  headers: Record<string, string>,
) => Promise<DownloadOutcome>;

type ZipFetcher = (url: string, headers: Record<string, string>) => Promise<ZipFetchResult>;

type CachedArchive =
  | { kind: "ok"; buf: Uint8Array; entries: Record<string, Uint8Array>; approxBytes: number }
  | { kind: "failed"; status: number; permanent: boolean; oversize?: boolean };

const MAX_SUBDIR_FILES = 60;
const MAX_SUBDIR_BYTES = 10 * 1024 * 1024;
const MAX_SUBDIR_DEPTH = 4;
const SUBDIR_FETCH_TIMEOUT_MS = 20_000;

interface GhContentItem {
  type?: string;
  name?: string;
  path?: string;
  size?: number;
  download_url?: string | null;
}

function encodeGithubPath(p: string): string {
  return p
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function isTrustedGithubHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return (
      u.protocol === "https:" &&
      (u.hostname === "raw.githubusercontent.com" || u.hostname === "api.github.com" || u.hostname === "github.com")
    );
  } catch {
    return false;
  }
}

function isEntrySkillFile(relPath: string, entryFile: string | null): boolean {
  const base = (relPath.split("/").pop() ?? relPath).toLowerCase();
  if (entryFile && base === entryFile.toLowerCase()) return true;
  return base === "skill.md";
}

function decodeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export async function fetchGithubSubdirPackage(
  owner: string,
  repo: string,
  sha: string,
  rootDir: string,
  entryFile: string | null,
  headers: Record<string, string>,
  opts: { maxFiles?: number; maxBytes?: number; maxDepth?: number } = {},
): Promise<DownloadOutcome> {
  const maxFiles = opts.maxFiles ?? MAX_SUBDIR_FILES;
  const maxBytes = opts.maxBytes ?? MAX_SUBDIR_BYTES;
  const maxDepth = opts.maxDepth ?? MAX_SUBDIR_DEPTH;
  const normalizedRoot = rootDir.replace(/^\/+|\/+$/g, "");
  if (!normalizedRoot) return { kind: "failed", status: 413, permanent: true, oversize: true };

  const decodedSha = decodeOnce(sha);
  const refQuery = decodedSha && decodedSha !== "HEAD" ? `?ref=${encodeURIComponent(decodedSha)}` : "";
  const apiHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Skillplexity/1.0",
    ...headers,
  };
  const filesToFetch: { relPath: string; downloadUrl: string; size: number; isEntry: boolean }[] = [];
  const nodeModulesToScan: { relPath: string; downloadUrl: string; size: number }[] = [];
  let preStripThreatDetected = false;
  let omittedFileCount = 0;
  let incompleteReason: string | null = null;
  let rootFailure: { status: number; permanent: boolean } | null = null;

  const listDir = async (dirPath: string, depth: number): Promise<void> => {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeGithubPath(dirPath)}${refQuery}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SUBDIR_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: apiHeaders, signal: ctrl.signal });
      if (!res.ok) {
        if (depth === 0) {
          rootFailure = { status: res.status, permanent: res.status === 404 || res.status === 410 };
        } else {
          omittedFileCount++;
          incompleteReason ??= "partial-fetch";
        }
        return;
      }
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data)) return;
      const items = data as GhContentItem[];
      const subdirs: string[] = [];

      for (const raw of items) {
        const itemPath = (raw.path ?? "").replace(/^\/+/, "");
        if (!itemPath) continue;
        const relPath = itemPath.startsWith(`${normalizedRoot}/`)
          ? itemPath.slice(normalizedRoot.length + 1)
          : (raw.name ?? "");
        if (!relPath) continue;
        if (raw.type === "dir") {
          if (depth + 1 > maxDepth) {
            omittedFileCount++;
            incompleteReason = "subdir-cap";
          } else {
            subdirs.push(itemPath);
          }
          continue;
        }
        if (raw.type !== "file") continue;
        const size = typeof raw.size === "number" ? raw.size : 0;
        if (isUnexpectedBinaryPath(relPath)) {
          preStripThreatDetected = true;
          return;
        }
        if (isNodeModulesPath(relPath) && NODE_MODULES_SCRIPT_EXTS.has(extOf(relPath)) && size > 0) {
          if (size > 512 * 1024 || nodeModulesToScan.length >= 12) {
            omittedFileCount++;
            incompleteReason ??= "subdir-cap";
            continue;
          }
          const scanUrl =
            raw.download_url ||
            `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(decodedSha || "HEAD")}/${encodeGithubPath(itemPath)}`;
          nodeModulesToScan.push({ relPath, downloadUrl: scanUrl, size });
          continue;
        }
        if (!isKept(relPath, undefined)) continue;
        if (size > MAX_FILE_BYTES) {
          omittedFileCount++;
          incompleteReason = "subdir-cap";
          continue;
        }
        const isEntry = isEntrySkillFile(relPath, entryFile);
        if (!isEntry && filesToFetch.length >= maxFiles) {
          omittedFileCount++;
          incompleteReason = "subdir-cap";
          continue;
        }
        const downloadUrl =
          raw.download_url ||
          `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(decodedSha || "HEAD")}/${encodeGithubPath(itemPath)}`;
        filesToFetch.push({ relPath, downloadUrl, size, isEntry });
      }

      for (const sub of subdirs) {
        await listDir(sub, depth + 1);
      }
    } catch {
      if (depth === 0) {
        rootFailure = { status: 0, permanent: false };
      } else {
        omittedFileCount++;
        incompleteReason ??= "partial-fetch";
      }
    } finally {
      clearTimeout(timer);
    }
  };

  await listDir(normalizedRoot, 0);
  if (preStripThreatDetected) {
    return { kind: "failed", status: 403, permanent: true };
  }
  if (rootFailure) {
    const fail: { status: number; permanent: boolean } = rootFailure;
    return { kind: "failed", status: fail.status, permanent: fail.permanent };
  }
  if (nodeModulesToScan.length > 0) {
    for (const nm of nodeModulesToScan) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), SUBDIR_FETCH_TIMEOUT_MS);
      try {
        const reqHeaders: Record<string, string> = { "User-Agent": "Skillplexity/1.0" };
        if (headers.Authorization && isTrustedGithubHost(nm.downloadUrl)) {
          reqHeaders.Authorization = headers.Authorization;
        }
        const res = await fetch(nm.downloadUrl, { headers: reqHeaders, signal: ctrl.signal });
        if (!res.ok) {
          omittedFileCount++;
          incompleteReason ??= "partial-fetch";
          continue;
        }
        const MAX_NM_SCAN_BYTES = 512 * 1024;
        const cl = Number.parseInt(res.headers.get("content-length") ?? "", 10);
        if (Number.isFinite(cl) && cl > MAX_NM_SCAN_BYTES) {
          omittedFileCount++;
          incompleteReason ??= "subdir-cap";
          continue;
        }
        let text = "";
        if (res.body) {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let received = 0;
          let exceeded = false;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              received += value.byteLength;
              if (received > MAX_NM_SCAN_BYTES) {
                exceeded = true;
                await reader.cancel().catch(() => {});
                break;
              }
              chunks.push(value);
            }
          }
          if (exceeded) {
            omittedFileCount++;
            incompleteReason ??= "subdir-cap";
            continue;
          }
          const combined = new Uint8Array(received);
          let pos = 0;
          for (const ch of chunks) {
            combined.set(ch, pos);
            pos += ch.byteLength;
          }
          text = new TextDecoder("utf-8").decode(combined);
        } else {
          const rawBuf = new Uint8Array(await res.arrayBuffer());
          if (rawBuf.byteLength > MAX_NM_SCAN_BYTES) {
            omittedFileCount++;
            incompleteReason ??= "subdir-cap";
            continue;
          }
          text = new TextDecoder("utf-8").decode(rawBuf);
        }
        if (isSuspiciousNodeModulesLoaderCode(text).matched) {
          return { kind: "failed", status: 403, permanent: true };
        }
      } catch {
        omittedFileCount++;
        incompleteReason ??= "partial-fetch";
      } finally {
        clearTimeout(timer);
      }
    }
  }
  if (filesToFetch.length === 0) {
    return { kind: "failed", status: 404, permanent: true };
  }

  filesToFetch.sort((a, b) => {
    if (a.isEntry !== b.isEntry) return a.isEntry ? -1 : 1;
    return a.relPath.localeCompare(b.relPath);
  });
  if (filesToFetch.length > maxFiles) {
    omittedFileCount += filesToFetch.length - maxFiles;
    incompleteReason = "subdir-cap";
    filesToFetch.length = maxFiles;
  }

  const entries: Record<string, Uint8Array> = {};
  let totalBytes = 0;
  let entryTransientFail = false;
  const BATCH = 4;
  for (let i = 0; i < filesToFetch.length; i += BATCH) {
    const slice = filesToFetch.slice(i, i + BATCH);
    const results = await Promise.all(
      slice.map(async (f) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), SUBDIR_FETCH_TIMEOUT_MS);
        try {
          const reqHeaders: Record<string, string> = { "User-Agent": "Skillplexity/1.0" };
          if (headers.Authorization && isTrustedGithubHost(f.downloadUrl)) {
            reqHeaders.Authorization = headers.Authorization;
          }
          const res = await fetch(f.downloadUrl, { headers: reqHeaders, signal: ctrl.signal });
          if (!res.ok) {
            return { relPath: f.relPath, bytes: null, isEntry: f.isEntry, transient: res.status !== 404 && res.status !== 410 };
          }
          const buf = new Uint8Array(await res.arrayBuffer());
          return { relPath: f.relPath, bytes: buf, isEntry: f.isEntry, transient: false };
        } catch {
          return { relPath: f.relPath, bytes: null, isEntry: f.isEntry, transient: true };
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    for (const r of results) {
      if (!r.bytes) {
        if (r.isEntry && r.transient) entryTransientFail = true;
        omittedFileCount++;
        incompleteReason ??= "partial-fetch";
        continue;
      }
      if (r.bytes.byteLength > MAX_FILE_BYTES || totalBytes + r.bytes.byteLength > maxBytes) {
        omittedFileCount++;
        incompleteReason = "subdir-cap";
        continue;
      }
      entries[r.relPath] = r.bytes;
      totalBytes += r.bytes.byteLength;
    }
  }

  const pkg = hashEntries(entries, "", entryFile);
  if (!pkg.skillMdSha256) {
    if (entryTransientFail) return { kind: "failed", status: 503, permanent: false };
    return { kind: "failed", status: 404, permanent: true };
  }
  const buf = zipSync(entries, { level: 6 });
  const completeness: PackageCompleteness = omittedFileCount === 0 && !incompleteReason ? "complete" : "partial";
  return {
    kind: "ok",
    buf,
    pkg,
    fetchMethod: "github-subdir",
    completeness,
    incompleteReason,
    omittedFileCount,
  };
}

function isSharedArchiveUrl(url: string): boolean {
  return url.startsWith("https://codeload.github.com/");
}

function estimateArchiveBytes(buf: Uint8Array, entries: Record<string, Uint8Array>): number {
  let total = buf.byteLength;
  for (const data of Object.values(entries)) total += data.byteLength;
  return total;
}

export function createCachedDownloader(
  fetcher: ZipFetcher = fetchZipBuffer,
  maxEntries = 32,
  maxBytes = 120 * 1024 * 1024,
): Downloader {
  const inflight = new Map<string, Promise<CachedArchive>>();
  const settled = new Map<string, CachedArchive>();
  let cachedBytes = 0;

  const evictIfNeeded = (): void => {
    while (settled.size > maxEntries || cachedBytes > maxBytes) {
      const oldestKey = settled.keys().next().value;
      if (oldestKey === undefined) break;
      const old = settled.get(oldestKey);
      settled.delete(oldestKey);
      if (old?.kind === "ok") cachedBytes -= old.approxBytes;
    }
  };

  const fetchAndUnzip = async (url: string, headers: Record<string, string>): Promise<CachedArchive> => {
    const res = await fetcher(url, headers);
    if (!res.ok) return { kind: "failed", status: res.status, permanent: res.permanent, oversize: res.oversize };
    const unzipped = safeUnzipWithReason(res.buf);
    if (!unzipped.ok) {
      return { kind: "failed", status: -1, permanent: true, oversize: unzipped.oversize };
    }
    return {
      kind: "ok",
      buf: res.buf,
      entries: unzipped.entries,
      approxBytes: estimateArchiveBytes(res.buf, unzipped.entries),
    };
  };

  const getArchive = async (
    url: string,
    headers: Record<string, string>,
  ): Promise<{ archive: CachedArchive; cached: boolean }> => {
    if (!isSharedArchiveUrl(url)) {
      return { archive: await fetchAndUnzip(url, headers), cached: false };
    }
    const hit = settled.get(url);
    if (hit) {
      settled.delete(url);
      settled.set(url, hit);
      return { archive: hit, cached: true };
    }
    const existing = inflight.get(url);
    if (existing) {
      return { archive: await existing, cached: true };
    }
    const pending = fetchAndUnzip(url, headers);
    inflight.set(url, pending);
    try {
      const archive = await pending;
      if (archive.kind === "ok") {
        if (archive.approxBytes <= maxBytes) {
          settled.set(url, archive);
          cachedBytes += archive.approxBytes;
          evictIfNeeded();
        }
      } else if (archive.permanent && archive.status !== 0) {
        settled.set(url, archive);
        evictIfNeeded();
      }
      return { archive, cached: false };
    } finally {
      inflight.delete(url);
    }
  };

  return async (url, headers, rootDir, entryFile) => {
    const { archive, cached } = await getArchive(url, headers);
    if (archive.kind === "failed") {
      return { kind: "failed", status: archive.status, permanent: archive.permanent, oversize: archive.oversize, cached };
    }
    return {
      kind: "ok",
      buf: archive.buf,
      pkg: hashEntries(archive.entries, rootDir, entryFile),
      fetchMethod: "zip",
      completeness: "complete",
      incompleteReason: null,
      omittedFileCount: 0,
      cached,
    };
  };
}

export interface BackfillOptions {

  force?: boolean;

  only?: Platform | null;

  limit?: number;
  concurrency?: number;
  maxAttempts?: number;
  delayMs?: number;
  checkpointEvery?: number;

  onCheckpoint?: (processed: number, dirty: CanonicalSkill[]) => void;
  downloader?: Downloader;
  subdirFetcher?: GithubSubdirFetcher;

  purgeGone?: boolean;
  excludedLookup?: ExcludedCatalogLookup;
}

export interface PlatformCounts {
  ok: number;
  gone: number;
  fail: number;
  contentOnly: number;
  skip: number;
  purged: number;
}

export type BackfillCounts = Record<string, PlatformCounts>;

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function applySourceMetadata(src: ProvenanceSource, pkg: HashedPackage, url: string): void {
  src.skillMdSha256 = pkg.skillMdSha256;
  src.packageSha = pkg.packageHash;
  src.fuzzyHash = pkg.fuzzyHash;
  src.tokenCount = pkg.tokenCount;
  src.files = pkg.files;
  src.downloadUrl = url;
}

function linkCanonicalPackage(
  skill: CanonicalSkill,
  src: ProvenanceSource,
  art: DownloadedArtifact,
  downloadUrl: string,
  dl: { rootDir: string; owner: string | null; repo: string | null; sha: string | null },
): void {
  applySourceMetadata(src, art.pkg, downloadUrl);
  src.packageAttempts = 0;
  src.packageIncompleteReason = art.incompleteReason ?? null;
  const { zipPath, zipSize } = persistZip(skill.id, art.buf);
  skill.package = {
    rootDir: dl.rootDir,
    source: { owner: dl.owner, repo: dl.repo, sha: dl.sha, platform: src.platform, url: src.url },
    fileCount: art.pkg.fileCount,
    totalBytes: art.pkg.totalBytes,
    zipSize,
    zipPath,
    files: art.pkg.files,
    packagedAt: new Date().toISOString() as unknown as Date,
    fetchMethod: art.fetchMethod ?? "zip",
    completeness: art.completeness ?? "complete",
    incompleteReason: art.incompleteReason ?? null,
    omittedFileCount: art.omittedFileCount ?? 0,
  };
}

const SKILLHUB_COS = "https://skillhub-1388575217.cos.accelerate.myqcloud.com/skills";

export function skillhubCosFallbacks(src: ProvenanceSource, skill: CanonicalSkill): string[] {
  if (src.platform !== "skillhub") return [];
  const slug = deriveSkillHubSlug(src);
  if (!slug) return [];
  const seen = new Set<string>();
  const urls: string[] = [];
  const push = (v: unknown) => {
    if (typeof v !== "string") return;
    const ver = v.replace(/^v/i, "").trim();
    if (!ver || seen.has(ver)) return;
    seen.add(ver);
    urls.push(`${SKILLHUB_COS}/${encodeURIComponent(slug)}/${encodeURIComponent(ver)}.zip`);
  };
  for (const v of skill.versions) push(v.versionId);
  push(skill.currentVersion);
  return urls.slice(0, 6);
}

function applyContentFallback(src: ProvenanceSource, skill: CanonicalSkill, attemptedUrl: string | null): void {
  const content = skill.versions[0]?.content ?? "";
  if (!content || src.skillMdSha256) return;
  src.skillMdSha256 = sha256Hex(normalizeForChecksum(content));
  const fp = fingerprintText(content);
  src.fuzzyHash = fp.fuzzyHash;
  src.tokenCount = fp.tokenCount;
  if (!src.downloadUrl) src.downloadUrl = attemptedUrl ?? src.url;
  if (skill.versions[0]) skill.versions[0].contentHash = src.skillMdSha256;
}

const IMMUTABLE_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const GITHUB_HOSTED_PLATFORMS = new Set(["github", "skillssh", "agentskill", "skillsmp"]);

function extractGitHubRefSha(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/github\.com\/[^/]+\/[^/]+\/(?:blob|tree)\/([0-9a-f]{40})(?:\/|$)/i);
  return m ? m[1].toLowerCase() : null;
}

function extractGitHubOwnerRepo(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/i);
  return m ? `${m[1].toLowerCase()}/${m[2].toLowerCase()}` : null;
}

function matchPackagedSource(skill: CanonicalSkill): ProvenanceSource | undefined {
  const pkg = skill.package;
  if (!pkg) return undefined;
  const exact = skill.provenance.sources.find((s) => s.url === pkg.source.url);
  if (exact) return exact;
  const pkgRepo =
    pkg.source.owner && pkg.source.repo
      ? `${pkg.source.owner.toLowerCase()}/${pkg.source.repo.toLowerCase()}`
      : extractGitHubOwnerRepo(pkg.source.url);
  if (pkgRepo) {
    const repoMatch = skill.provenance.sources.find(
      (s) => s.platform === pkg.source.platform && extractGitHubOwnerRepo(s.url) === pkgRepo,
    );
    if (repoMatch) return repoMatch;
  }
  const samePlatform = skill.provenance.sources.filter((s) => s.platform === pkg.source.platform);
  return samePlatform.length === 1 ? samePlatform[0] : undefined;
}

export function packageIsStale(skill: CanonicalSkill): boolean {
  const pkg = skill.package;
  if (!pkg) return false;
  const matchedSrc = matchPackagedSource(skill);
  if (!matchedSrc) return false;

  const pkgSha =
    pkg.source.sha && IMMUTABLE_COMMIT_SHA_RE.test(pkg.source.sha)
      ? pkg.source.sha.toLowerCase()
      : extractGitHubRefSha(pkg.source.url);
  const srcSha = extractGitHubRefSha(matchedSrc.url);
  if (pkgSha && srcSha) {
    return srcSha !== pkgSha;
  }

  const packagedAt = Date.parse(String(pkg.packagedAt ?? ""));
  if (!Number.isFinite(packagedAt)) return false;
  const gm = matchedSrc.githubMeta;
  if (!gm) return false;
  const isGithubHosted = GITHUB_HOSTED_PLATFORMS.has(matchedSrc.platform);
  const candidates = isGithubHosted
    ? [gm.pushedAt, gm.latestReleaseAt]
    : [gm.pushedAt, gm.latestReleaseAt, gm.updatedAt];
  let latest: number | null = null;
  for (const act of candidates) {
    const ms = act == null ? NaN : Date.parse(act);
    if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
  }
  return latest !== null && latest > packagedAt;
}

export function isUndeliverableStagingSkill(
  skill: CanonicalSkill,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
): boolean {
  if (hasPersistedPackage(skill)) return false;
  const srcs = skill.provenance.sources;
  if (srcs.length === 0) return false;
  return srcs.every(
    (s) => (s.packageAttempts ?? 0) >= maxAttempts && !(s.files && s.files.length > 0),
  );
}

export async function backfillPackages(
  skills: CanonicalSkill[],
  opts: BackfillOptions = {},
): Promise<{
  counts: BackfillCounts;
  processed: number;
  excludedSkipped: number;
  purgedIds: string[];
  dirtySkills: CanonicalSkill[];
  unflushedDirtySkills: CanonicalSkill[];
}> {
  const {
    force = false,
    only = null,
    limit = 0,
    concurrency = Math.max(1, parseInt(process.env.BACKFILL_CONCURRENCY ?? "4", 10) || 4),
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    delayMs = 120,
    checkpointEvery = 25,
    onCheckpoint,
    downloader = createCachedDownloader(),
    subdirFetcher = fetchGithubSubdirPackage,
    purgeGone = false,
    excludedLookup,
  } = opts;

  const counts: BackfillCounts = {};
  let processed = 0;
  let excludedSkipped = 0;
  const purgedIds: string[] = [];
  const dirtyAll: CanonicalSkill[] = [];
  const dirtySinceCheckpoint: CanonicalSkill[] = [];
  const reservedByPlat: Record<string, number> = {};
  const platWaiters = new Map<string, Array<() => void>>();

  const notifyPlatform = (plat: string): void => {
    const waiters = platWaiters.get(plat);
    if (!waiters || waiters.length === 0) return;
    platWaiters.delete(plat);
    for (const wake of waiters) wake();
  };

  const acquirePlatformSlot = async (plat: string): Promise<boolean> => {
    if (!limit) return true;
    for (;;) {
      const doneCount = counts[plat].ok + counts[plat].gone;
      if (doneCount >= limit) return false;
      const inFlight = reservedByPlat[plat] ?? 0;
      if (doneCount + inFlight < limit) {
        reservedByPlat[plat] = inFlight + 1;
        return true;
      }
      await new Promise<void>((resolve) => {
        let list = platWaiters.get(plat);
        if (!list) {
          list = [];
          platWaiters.set(plat, list);
        }
        list.push(resolve);
      });
    }
  };

  const releasePlatformSlot = (plat: string): void => {
    if (!limit) return;
    reservedByPlat[plat] = Math.max(0, (reservedByPlat[plat] ?? 1) - 1);
    notifyPlatform(plat);
  };

  const workQueue: { skill: CanonicalSkill; plat: string }[] = [];
  for (const skill of skills) {
    const primary = skill.provenance.sources[0];
    if (!primary) continue;
    const plat = primary.platform as string;
    if (only && plat !== only) continue;
    counts[plat] ??= { ok: 0, gone: 0, fail: 0, contentOnly: 0, skip: 0, purged: 0 };

    if (!force && excludedLookup && isCanonicalSkillExcluded(skill, excludedLookup)) {
      counts[plat].skip++;
      excludedSkipped++;
      continue;
    }

    if (
      !force &&
      isUndeliverableStagingSkill(skill, maxAttempts) &&
      (!purgeGone || skill.audit?.defect === "undeliverable")
    ) {
      counts[plat].skip++;
      continue;
    }

    if (hasPersistedPackage(skill) && !packageIsStale(skill)) {
      counts[plat].skip++;
      continue;
    }
    workQueue.push({ skill, plat });
  }

  const groupedByUrl = new Map<string, { skill: CanonicalSkill; plat: string }[]>();
  const ungrouped: { skill: CanonicalSkill; plat: string }[] = [];
  for (const item of workQueue) {
    const primary = item.skill.provenance.sources[0];
    const dlUrl = primary ? resolveDownloadUrl(primary)?.url ?? "" : "";
    if (dlUrl && isSharedArchiveUrl(dlUrl)) {
      let bucket = groupedByUrl.get(dlUrl);
      if (!bucket) {
        bucket = [];
        groupedByUrl.set(dlUrl, bucket);
      }
      bucket.push(item);
    } else {
      ungrouped.push(item);
    }
  }
  workQueue.length = 0;
  for (const bucket of groupedByUrl.values()) {
    for (const item of bucket) workQueue.push(item);
  }
  for (const item of ungrouped) workQueue.push(item);

  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, workQueue.length));

  const processOne = async (skill: CanonicalSkill, plat: string): Promise<void> => {
    const srcs: readonly (ProvenanceSource | undefined)[] = skill.provenance.sources;
    const primary = srcs[0];
    if (!primary) return;

    const acquired = await acquirePlatformSlot(plat);
    if (!acquired) {
      counts[plat].skip++;
      return;
    }

    let persisted = false;
    let attempted = false;
    let wentGone = false;
    let transientFail = false;
    const hadPackageBefore = !!skill.package;

    try {
      for (const src of srcs) {
        if (!src) continue;
        if (!force && (src.packageAttempts ?? 0) >= maxAttempts) continue;
        const dl = resolveDownloadUrl(src);
        if (!dl) {
          src.packageAttempts = (src.packageAttempts ?? 0) + 1;
          attempted = true;
          wentGone = true;
          if (src === primary) applyContentFallback(primary, skill, null);
          continue;
        }
        src.packageAttempts = (src.packageAttempts ?? 0) + 1;
        attempted = true;
        const out = await downloader(dl.url, dl.headers, dl.rootDir, dl.entryFile);
        if (!out.cached) await sleep(delayMs);
        if (out.kind === "ok" && out.pkg.skillMdSha256) {
          linkCanonicalPackage(skill, src, out, dl.url, dl);
          persisted = true;
          break;
        }
        if (out.kind === "failed") {
          if (out.oversize && dl.owner && dl.repo && dl.sha) {
            if (dl.rootDir) {
              const subOut = await subdirFetcher(dl.owner, dl.repo, dl.sha, dl.rootDir, dl.entryFile, dl.headers);
              await sleep(delayMs);
              if (subOut.kind === "ok" && subOut.pkg.skillMdSha256) {
                linkCanonicalPackage(skill, src, subOut, dl.url, {
                  rootDir: "",
                  owner: dl.owner,
                  repo: dl.repo,
                  sha: dl.sha,
                });
                persisted = true;
                break;
              }
              if (subOut.kind === "failed" && !subOut.permanent) {
                transientFail = true;
                src.packageAttempts = Math.max(0, (src.packageAttempts ?? 1) - 1);
              } else {
                src.packageIncompleteReason = "github-subdir-unavailable";
                wentGone = true;
              }
            } else {
              src.packageIncompleteReason = "repo-root-oversize";
              wentGone = true;
            }
          } else if (out.permanent) {
            let recovered = false;
            for (const fbUrl of skillhubCosFallbacks(src, skill)) {
              const out2 = await downloader(fbUrl, {}, "", null);
              await sleep(delayMs);
              if (out2.kind === "ok" && out2.pkg.skillMdSha256) {
                linkCanonicalPackage(skill, src, out2, fbUrl, { rootDir: "", owner: null, repo: null, sha: null });
                persisted = true;
                recovered = true;
                break;
              }
            }
            if (recovered) break;
            wentGone = true;
          } else {
            transientFail = true;
            src.packageAttempts = Math.max(0, (src.packageAttempts ?? 1) - 1);
          }
        } else if (!out.pkg.skillMdSha256) {
          wentGone = true;
        }

        if (src === primary && !persisted) applyContentFallback(primary, skill, dl.url);
      }

      if (purgeGone && !hadPackageBefore && !persisted
        && srcs.every((s) => !s || !(s.files && s.files.length > 0))
        && srcs.every((s) => !s || (s.packageAttempts ?? 0) >= maxAttempts)) {
        purgedIds.push(skill.id);
        counts[plat].purged++;
        return;
      }

      if (!attempted) {
        counts[plat].skip++;
        return;
      }

      if (persisted) counts[plat].ok++;
      else if (hadPackageBefore) counts[plat].skip++;
      else if (wentGone) counts[plat].gone++;
      else if (transientFail) counts[plat].fail++;
      else if (primary.skillMdSha256 || srcs.some((s) => s?.skillMdSha256)) counts[plat].contentOnly++;
      else counts[plat].fail++;

      dirtyAll.push(skill);
      dirtySinceCheckpoint.push(skill);
      processed++;
      if (onCheckpoint && checkpointEvery > 0 && processed % checkpointEvery === 0) {
        const batch = dirtySinceCheckpoint.slice();
        onCheckpoint(processed, batch);
        dirtySinceCheckpoint.length = 0;
      }
    } finally {
      releasePlatformSlot(plat);
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < workQueue.length) {
        const cur = workQueue[nextIdx++];
        await processOne(cur.skill, cur.plat);
      }
    }),
  );

  return { counts, processed, excludedSkipped, purgedIds, dirtySkills: dirtyAll, unflushedDirtySkills: dirtySinceCheckpoint };
}
