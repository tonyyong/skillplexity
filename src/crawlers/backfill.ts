import {
  fetchZipBuffer,
  safeUnzip,
  hashEntries,
  normalizeForChecksum,
  sha256Hex,
} from "./package.js";
import { persistZip, hasPersistedPackage } from "./package-store.js";
import { fingerprintText } from "../identity/fingerprint/structural.js";
import { deriveSkillHubSlug, deriveClawHubSlug } from "./enrich.js";
import type {
  CanonicalSkill,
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
    return slug ? { url: `https://clawhub.ai/api/download?slug=${encodeURIComponent(slug)}`, headers: {}, rootDir: "", entryFile: null, owner: null, repo: null, sha: null } : null;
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
}

export type DownloadOutcome =
  | ({ kind: "ok"; cached?: boolean } & DownloadedArtifact)
  | { kind: "failed"; status: number; permanent: boolean; cached?: boolean };

export type Downloader = (
  url: string,
  headers: Record<string, string>,
  rootDir: string,
  entryFile?: string | null,
) => Promise<DownloadOutcome>;

type ZipFetcher = (url: string, headers: Record<string, string>) => Promise<ZipFetchResult>;

type CachedArchive =
  | { kind: "ok"; buf: Uint8Array; entries: Record<string, Uint8Array>; approxBytes: number }
  | { kind: "failed"; status: number; permanent: boolean };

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
  maxEntries = 16,
  maxBytes = 80 * 1024 * 1024,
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
    if (!res.ok) return { kind: "failed", status: res.status, permanent: res.permanent };
    const entries = safeUnzip(res.buf);
    if (!entries) return { kind: "failed", status: -1, permanent: true };
    return { kind: "ok", buf: res.buf, entries, approxBytes: estimateArchiveBytes(res.buf, entries) };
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
      return { kind: "failed", status: archive.status, permanent: archive.permanent, cached };
    }
    return {
      kind: "ok",
      buf: archive.buf,
      pkg: hashEntries(archive.entries, rootDir, entryFile),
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

  purgeGone?: boolean;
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

function packagedSourceActivityMs(skill: CanonicalSkill): number | null {
  const pUrl = skill.package?.source.url;
  const gm = skill.provenance.sources.find((s) => s.url === pUrl)?.githubMeta;
  if (!gm) return null;
  let latest: number | null = null;
  for (const act of [gm.pushedAt, gm.updatedAt, gm.latestReleaseAt]) {
    const ms = act == null ? NaN : Date.parse(act);
    if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

function packageIsStale(skill: CanonicalSkill): boolean {
  const packagedAt = Date.parse(String(skill.package?.packagedAt ?? ""));
  if (!Number.isFinite(packagedAt)) return false;
  const activity = packagedSourceActivityMs(skill);
  return activity !== null && activity > packagedAt;
}

export async function backfillPackages(
  skills: CanonicalSkill[],
  opts: BackfillOptions = {},
): Promise<{
  counts: BackfillCounts;
  processed: number;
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
    purgeGone = false,
  } = opts;

  const counts: BackfillCounts = {};
  let processed = 0;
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

    if (hasPersistedPackage(skill) && !packageIsStale(skill)) {
      counts[plat].skip++;
      continue;
    }
    workQueue.push({ skill, plat });
  }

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
          if (out.permanent) {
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

  return { counts, processed, purgedIds, dirtySkills: dirtyAll, unflushedDirtySkills: dirtySinceCheckpoint };
}
