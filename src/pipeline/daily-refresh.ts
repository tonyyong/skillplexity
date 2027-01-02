#!/usr/bin/env tsx
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../core/env.js";
import { resolveTrustedSkillPublishedAt } from "../crawlers/corpus.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";
import type { CanonicalSkill, PackageFile, SkillObject } from "../identity/types.js";
import { GeminiV3Client, mapWithConcurrency, quantizeInt8 } from "../core/gemini-client.js";
import {
  clearSearchWarmupStamp,
  invalidateSearchWarmupSnapshot,
  writeSearchWarmupSnapshot,
} from "../core/search-warmup.js";
import { extractSkillPackage, type ExtractedSkillPackage } from "../core/package-extract.js";
import {
  buildV4EmbeddingDocument,
  computeObjectStars,
  detectSkillLanguage,
  hasV4SchemaMeta,
  isV4CleanDb,
  MAX_OBJECT_AUTHOR_CHARS,
  MAX_OBJECT_NAME_CHARS,
  MAX_VERSION_LABEL_CHARS,
  openV4Db,
  parseStringArray,
  parseV4Credentials,
  resolveIndexedAt,
  upsertV4FtsRow,
  type V4ExecutionMode,
  type V4ImplQuality,
  type V4SecurityStatus,
} from "../core/schema-v4.js";
import {
  buildSinglePassUserPayload,
  callSinglePassAnthropicCompatible,
  callSinglePassGemini,
  DEFAULT_GEMINI_SINGLE_PASS_MODEL,
  DEFAULT_GLM_BASE_URL,
  DEFAULT_GLM_MODEL,
  isModeration1301Error,
  normalizeSinglePassResult,
  packFullPackageForLlm,
  SINGLE_PASS_SEMANTICS_VERSION,
  type SinglePassProvider,
} from "../core/single-pass-extractor.js";
import {
  canVersionHaveTrustedPublishedAt,
  classifyVersionProvenance,
  expandSkillHubExclusionAliases,
  extractStaticFacts,
  filterUserFacingConfigEnvVars,
  isLowTrustMirrorUrl,
  isTrustedRegistryPlatform,
  MAX_SECURITY_NOTE_CHARS,
  MAX_SUMMARY_CHARS,
  mergeNullableStars,
  normalizeDataProviders,
  normalizeLicense,
  readPackageAuditFromZip,
  readPreStripEvidenceFromZip,
  resolvePackageZipFile,
  resolveTrustedVersionPublishedAt,
  resolveUpstreamUpdatedAt,
  sanitizeCardText,
  SCRIPT_EXT_RE,
  SKILL_CARD_SCANNER_VERSION,
  verifyPackageZipIntegrity,
  type SkillCardAnalysisScope,
} from "../core/skill-card.js";
import { countVisibleV4Objects, DEFAULT_V3_DB_PATH, DEMO_DB_PATH } from "../core/db.js";
import {
  applyInterfaceDependencyRollup,
  auditInterfaceCatalogDb,
  buildInterfaceCandidateIndex,
  countInterfacesNeedingEmbedding,
  diffInterfacesState,
  drainPendingInterfaceRelinks,
  embedInterfacesInDb,
  formatInterfaceDeltaLogLine,
  loadCachedInterfacesBundle,
  loadInterfaceCatalogEntriesFromDb,
  recallInterfaceCandidates,
  recomputeLinkedSkillCounts,
  recomputeSkillDependenciesInDb,
  sanitizeUnmatchedInterfaceLabel,
  snapshotInterfacesState,
  syncInterfacesCatalogToDb,
  type InterfaceCandidateIndex,
} from "../core/interface-catalog.js";
import {
  buildKnownInterfaceLookup,
  discoverUnmatchedInterfaces,
  isKnownInterfaceClue,
  type AutoDiscoveryReport,
} from "../core/interface-discovery.js";
import {
  buildInterfaceProbeUrls,
  probeInterfaceUrls,
} from "../core/interface-verifier.js";
import type { PreStripSecurityEvidence } from "../crawlers/package.js";
import { packagesDirPath, resolveStoredZipPath } from "../crawlers/package-store.js";
import { auditV3Db } from "./audit-db.js";
import { isUndeliverableStagingSkill } from "../crawlers/backfill.js";
import { buildSourceInstallOptions } from "../../packages/cli/lib/cli.js";
import {
  canonicalizeGitHubUrlPath,
  compareGitHubSourcePriority,
  compareGitHubSourceStructure,
  extractGitHubRepoKey,
  extractSkillHubPair,
  GITHUB_HOSTED_SOURCE_PLATFORMS,
  reconcileV4StaticFacts,
  repairV3Sources,
  type GitHubRepoKeyMeta,
} from "./repair-sources.js";
import { isUrlExcluded } from "../crawlers/exclusions.js";
import { isPureMcpServerWrapper } from "../crawlers/relevance.js";
import { getGcsBucketName, toGcsObjectKey } from "../server/package-storage.js";
import {
  canonicalSourceKey,
  comparePrimaryVersion,
  computeCleanPackageSha256,
  extractFrontmatterSignals,
  isPlatformWrapperFile,
  judgeCrossPlatformLineage,
  matchDeterministicObject,
  recallCrossPlatformCandidates,
  type VersionRecordView,
} from "../core/version-resolver.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OPT_OUT_PATH = path.join(MODULE_ROOT, "data/opt-out-sources.json");
const RAW_CODE_EXT_RE =
  /\.(?:py|pyi|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|fish|ksh|csh|ps1|psm1|psd1|bat|cmd|vbs|wsf|rb|go|rs|java|c|cpp|h|r|php|pl|pm|lua|jl)$/i;

export interface LiveExclusions {
  fingerprints: Set<string>;
  objectIds: Set<string>;
  skillIds: Set<string>;
  urls: Set<string>;
  urlList: string[];
}

function parseCrawlTimestampMs(raw: unknown): number {
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof raw === "string" || typeof raw === "number") {
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toUtcIsoTimestamp(raw: unknown): string {
  const ms = parseCrawlTimestampMs(raw);
  if (ms > 0) return new Date(ms).toISOString();
  if (typeof raw === "string" || typeof raw === "number") return String(raw);
  return "";
}

function normalizeExclusionUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

function resolveRefreshTargetDbPath(): string {
  const override = process.env.SKILLS_DB_PATH?.trim();
  const target = path.resolve(override || DEFAULT_V3_DB_PATH);
  const demoResolved = path.resolve(DEMO_DB_PATH);
  let realTarget = target;
  let realDemo = demoResolved;
  try {
    if (fs.existsSync(target)) realTarget = fs.realpathSync(target);
  } catch {
  }
  try {
    if (fs.existsSync(demoResolved)) realDemo = fs.realpathSync(demoResolved);
  } catch {
  }
  if (
    target === demoResolved ||
    realTarget === realDemo ||
    path.basename(realTarget) === "skills-demo.db"
  ) {
    throw new Error(`Refusing to run daily-refresh against demo database: ${target}`);
  }
  return target;
}

export function loadLiveExclusions(db: DatabaseSync, optOutPath = OPT_OUT_PATH): LiveExclusions {
  const rows = db
    .prepare("SELECT fingerprint, object_id, skill_id, source_url, reason FROM excluded_fingerprints")
    .all() as {
    fingerprint: string;
    object_id: string | null;
    skill_id: string | null;
    source_url: string;
    reason: string | null;
  }[];
  const optOuts = loadOptOutRules(optOutPath);
  const fingerprints = new Set<string>(optOuts.fingerprints);
  const objectIds = new Set<string>(optOuts.objectIds);
  const skillIds = new Set<string>(optOuts.skillIds);
  const urls = new Set<string>(optOuts.urls);
  for (const r of rows) {
    if (r.fingerprint) {
      fingerprints.add(r.fingerprint);
      if (r.fingerprint.startsWith("skill:")) {
        const sid = r.fingerprint.slice(6).trim();
        if (sid) skillIds.add(sid);
      }
    }
    if (r.object_id) objectIds.add(r.object_id);
    if (r.skill_id && (/takedown|opt-out/i.test(r.reason ?? "") || r.fingerprint.startsWith("skill:"))) {
      skillIds.add(r.skill_id);
    }
    if (r.source_url) {
      const nu = normalizeExclusionUrl(r.source_url);
      if (nu) {
        urls.add(nu);
        for (const alias of expandSkillHubExclusionAliases(r.source_url)) urls.add(alias);
      }
    }
  }
  return { fingerprints, objectIds, skillIds, urls, urlList: [...urls] };
}

function isUrlBlockedByExclusions(rawUrl: string, ex: LiveExclusions): boolean {
  const n = normalizeExclusionUrl(rawUrl);
  if (!n) return false;
  if (ex.urls.has(n) || isUrlExcluded(rawUrl, ex.urls) || isUrlExcluded(n, ex.urls)) return true;
  for (const alias of expandSkillHubExclusionAliases(rawUrl)) {
    if (ex.urls.has(alias)) return true;
  }
  return ex.urlList.some((u) => n.startsWith(`${u}/`));
}

export function isVersionSetExcluded(
  objectId: string,
  targetObjectId: string | null,
  versions: readonly Pick<
    VersionPayload,
    "versionId" | "skill" | "legacySkillIds" | "cleanPackageSha256" | "packageSha256" | "skillMdSha256" | "ext" | "allSources"
  >[],
  ex: LiveExclusions,
  objectSkillIds: readonly string[] = [],
): boolean {
  if (ex.objectIds.has(objectId)) return true;
  if (targetObjectId && ex.objectIds.has(targetObjectId)) return true;
  for (const sid of objectSkillIds) {
    if (sid && (ex.skillIds.has(sid) || ex.fingerprints.has(`skill:${sid}`))) return true;
  }
  for (const v of versions) {
    if (v.skill.id && (ex.skillIds.has(v.skill.id) || ex.fingerprints.has(`skill:${v.skill.id}`))) return true;
    for (const sid of v.legacySkillIds) {
      if (sid && (ex.skillIds.has(sid) || ex.fingerprints.has(`skill:${sid}`))) return true;
    }
    if (v.cleanPackageSha256 && ex.fingerprints.has(v.cleanPackageSha256)) return true;
    if (v.packageSha256 && ex.fingerprints.has(v.packageSha256)) return true;
    if (v.skillMdSha256 && ex.fingerprints.has(v.skillMdSha256)) return true;
    if (v.ext.skillMd && v.ext.skillMd.trim().length > 0) {
      const mdSha = crypto.createHash("sha256").update(v.ext.skillMd, "utf8").digest("hex");
      if (ex.fingerprints.has(mdSha)) return true;
    }
    if (ex.fingerprints.has(v.versionId)) return true;
    for (const s of v.allSources) {
      const cleanUrl = canonicalizeGitHubUrlPath(s.url) ?? s.url;
      if (isUrlBlockedByExclusions(s.url, ex)) return true;
      if (cleanUrl !== s.url && isUrlBlockedByExclusions(cleanUrl, ex)) return true;
      if (s.upstreamUrl && isUrlBlockedByExclusions(s.upstreamUrl, ex)) return true;
    }
  }
  return false;
}

function resolveStagingDbPath(): string {
  const override = process.env.CRAWL_STAGING_DB_PATH?.trim();
  if (override) return path.resolve(override);
  const staging = path.join(MODULE_ROOT, "data/corpus/crawl-staging.db");
  if (fs.existsSync(staging)) return staging;
  return path.join(MODULE_ROOT, "data/corpus/skills.db");
}

interface OptOutEntry {
  objectId?: string;
  skillId?: string;
  fingerprint?: string;
  sourceUrl?: string;
  reason?: string;
  addedAt?: string;
}

function loadOptOutRules(
  optOutPath = OPT_OUT_PATH,
): { fingerprints: Set<string>; urls: Set<string>; objectIds: Set<string>; skillIds: Set<string> } {
  const fingerprints = new Set<string>();
  const urls = new Set<string>();
  const objectIds = new Set<string>();
  const skillIds = new Set<string>();
  if (!fs.existsSync(optOutPath)) return { fingerprints, urls, objectIds, skillIds };
  try {
    const entries = JSON.parse(fs.readFileSync(optOutPath, "utf8")) as OptOutEntry[];
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (e.fingerprint) {
          fingerprints.add(e.fingerprint);
          if (e.fingerprint.startsWith("skill:")) {
            const sid = e.fingerprint.slice(6).trim();
            if (sid) skillIds.add(sid);
          }
        }
        if (e.skillId) skillIds.add(e.skillId);
        if (e.sourceUrl) {
          const nu = normalizeExclusionUrl(e.sourceUrl);
          if (nu) {
            urls.add(nu);
            for (const alias of expandSkillHubExclusionAliases(e.sourceUrl)) urls.add(alias);
          }
        }
        if (e.objectId) objectIds.add(e.objectId);
      }
    }
  } catch {
  }
  return { fingerprints, urls, objectIds, skillIds };
}

function runStep(label: string, cmd: string, args: string[], cwd = MODULE_ROOT): void {
  console.log(`\n[daily-v4] ${label}: ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", env: process.env });
}

export const GCS_UPLOAD_CHUNK_SIZE = 100;
export const GCS_UPLOAD_MAX_ARG_CHARS = 6000;

export function uploadBatchZipsToGcs(
  bucket: string,
  localZips: string[],
  uploadedZipSet: Set<string>,
  execUpload: (args: string[]) => void = (args) => {
    execFileSync("gcloud", args, { cwd: MODULE_ROOT, stdio: "inherit", env: process.env });
  },
  chunkSize = GCS_UPLOAD_CHUNK_SIZE,
  maxArgChars = GCS_UPLOAD_MAX_ARG_CHARS,
): string[] {
  const trimmedBucket = bucket.trim();
  if (!trimmedBucket) return [];

  const pending: { zipBase: string; localZip: string }[] = [];
  const seenInBatch = new Set<string>();
  for (const localZip of localZips) {
    const resolvedZip = path.resolve(localZip);
    const zipBase = path.basename(resolvedZip);
    if (!zipBase || uploadedZipSet.has(zipBase) || seenInBatch.has(zipBase)) continue;
    seenInBatch.add(zipBase);
    pending.push({ zipBase, localZip: resolvedZip });
  }
  if (pending.length === 0) return [];

  const effectiveChunkSize =
    Number.isFinite(chunkSize) && chunkSize >= 1 ? Math.floor(chunkSize) : GCS_UPLOAD_CHUNK_SIZE;
  const effectiveMaxArgChars =
    Number.isFinite(maxArgChars) && maxArgChars >= 256 ? Math.floor(maxArgChars) : GCS_UPLOAD_MAX_ARG_CHARS;

  const chunks: { zipBase: string; localZip: string }[][] = [];
  let currentChunk: { zipBase: string; localZip: string }[] = [];
  let currentChars = 0;
  for (const item of pending) {
    const itemChars = item.localZip.length + 1;
    if (
      currentChunk.length > 0 &&
      (currentChunk.length >= effectiveChunkSize || currentChars + itemChars > effectiveMaxArgChars)
    ) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentChars = 0;
    }
    currentChunk.push(item);
    currentChars += itemChars;
  }
  if (currentChunk.length > 0) chunks.push(currentChunk);

  const newlyUploaded: string[] = [];
  for (const chunk of chunks) {
    const destination =
      chunk.length === 1
        ? `gs://${trimmedBucket}/packages/${chunk[0].zipBase}`
        : `gs://${trimmedBucket}/packages/`;
    console.log(
      `\n[daily-v4] gcs-upload (${chunk.length} ${chunk.length === 1 ? "file" : "files"} -> ${destination})`,
    );
    execUpload(["storage", "cp", ...chunk.map((z) => z.localZip), destination]);
    for (const z of chunk) {
      uploadedZipSet.add(z.zipBase);
      newlyUploaded.push(z.zipBase);
    }
  }
  return newlyUploaded;
}

export function isGeminiSafetyBlock(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\bHTTP\s+(?:408|429|5\d\d)\b/i.test(msg)) return false;
  return /prohibited_content|prohibited use|harm_category|block_?reason|safety_?ratings|blocked by safety|content policy|input blocked|"code"\s*:\s*"safety"/i.test(msg);
}

interface VersionPayload {
  versionId: string;
  skill: CanonicalSkill;
  ext: ExtractedSkillPackage;
  boundPackages: { zipPath: string; rootDir: string }[];
  legacySkillIds: string[];
  allSources: CanonicalSkill["provenance"]["sources"];
  isPrimary: boolean;
  versionLabel: string;
  labelSource: string;
  publishedAt: string;
  selectionReason: string;
  downloads: number;
  skillMdSha256: string | null;
  packageSha256: string | null;
  cleanPackageSha256: string | null;
  frontmatterName: string | null;
  homepageUrl: string | null;
}

function sha256Text(text: string): string | null {
  if (!text || !text.trim()) return null;
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function countScriptsInFiles(files: readonly PackageFile[]): number {
  let c = 0;
  for (const f of files) {
    if (f.path && SCRIPT_EXT_RE.test(f.path)) c += 1;
  }
  return c;
}

function resolveSourceAuthor(
  src: CanonicalSkill["provenance"]["sources"][number],
  skill: CanonicalSkill,
): string {
  const plat = src.platform.trim().toLowerCase();
  if (plat === "github" || plat === "skillsmp" || plat === "skillssh" || plat === "agentskill") {
    const ghMatch = src.url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/[^/]+/i);
    if (ghMatch?.[1]) return ghMatch[1];
    if (src.repo && src.repo.includes("/")) {
      const repoOwner = src.repo.split("/")[0]?.trim();
      if (repoOwner) return repoOwner;
    }
  } else if (plat === "clawhub") {
    const chMatch = src.url.match(/^https?:\/\/(?:www\.)?clawhub\.ai\/([^/]+)\/[^/]+/i);
    const chOwner = chMatch?.[1]?.trim();
    if (chOwner && chOwner.toLowerCase() !== "skills" && chOwner.toLowerCase() !== "unknown") {
      return chOwner;
    }
    const hasOtherPlatform = skill.provenance.sources.some((x) => x.platform !== "clawhub");
    if (hasOtherPlatform) return src.upstreamOwner ?? "";
  } else if (plat === "modelscope") {
    const msMatch = src.url.match(/^https?:\/\/(?:www\.)?modelscope\.cn\/skills\/([^/]+)\/[^/]+/i);
    if (msMatch?.[1]) return msMatch[1];
  }
  return src.upstreamOwner ?? skill.author ?? "";
}

function synthesizeSkillObject(skill: CanonicalSkill): SkillObject {
  const hash16 = (s: string): string =>
    crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
  const objectId = `obj:${hash16(skill.id)}`;
  const firstSrc = skill.provenance.sources.at(0);
  const latestVer = skill.versions.at(0);
  const mdSha = firstSrc?.skillMdSha256 ?? (latestVer?.contentHash || null);
  const pkgSha = skill.package?.files.length
    ? crypto
        .createHash("sha256")
        .update(
          skill.package.files
            .map((f) => `${f.path}:${f.sha256}`)
            .sort()
            .join("\n"),
        )
        .digest("hex")
    : null;
  const versionId = `ver:${hash16(`${skill.id}:${pkgSha ?? mdSha ?? skill.currentVersion}`)}`;
  const publishedAt = resolveTrustedSkillPublishedAt(skill);

  return {
    objectId,
    name: skill.name,
    groupKind: "single",
    primaryVersionId: versionId,
    legacySkillIds: [skill.id],
    versions: [
      {
        versionId,
        objectId,
        skillMdSha256: mdSha,
        packageSha256: pkgSha,
        bodySha256: null,
        versionLabel: skill.platformDeclaredVersion ?? (skill.currentVersion || latestVer?.versionId || null),
        labelSource: latestVer?.labelSource ?? "none",
        platformVersion: skill.platformDeclaredVersion ?? (skill.currentVersion || null),
        publishedAt,
        downloads: skill.stats.totalDownloads,
        isPrimary: true,
        selectionReason: "sole-version",
        legacySkillIds: [skill.id],
        current: true,
      },
    ],
    sources: skill.provenance.sources.map((s) => ({
      sourceKey: canonicalSourceKey(s.platform, s.url),
      versionId,
      platform: s.platform,
      url: s.url,
      publisher: skill.author ?? null,
      listingId: s.path || null,
      firstSeen: new Date(skill.stats.firstSeen).toISOString(),
      lastSeen: new Date(skill.stats.lastUpdated).toISOString(),
      downloads: s.githubMeta?.downloads ?? 0,
      installs: s.githubMeta?.installs ?? 0,
    })),
    links: [],
    downloads: skill.stats.totalDownloads,
    installs: skill.stats.totalInstalls ?? 0,
  };
}

function buildVersionPayloads(
  obj: SkillObject,
  skillsById: Map<string, CanonicalSkill>,
): VersionPayload[] {
  const out: VersionPayload[] = [];
  for (const v of obj.versions) {
    let chosen: CanonicalSkill | null = null;
    const mergedSkillIds = new Set<string>(v.legacySkillIds);
    const mergedSources: CanonicalSkill["provenance"]["sources"] = [];
    const seenSrcKeys = new Set<string>();
    const boundPackages: { zipPath: string; rootDir: string }[] = [];
    const seenBoundPkgKeys = new Set<string>();
    for (const sid of v.legacySkillIds) {
      const s = skillsById.get(sid);
      if (!s) continue;
      mergedSkillIds.add(s.id);
      if (s.package?.zipPath) {
        const bpKey = `${s.package.zipPath}|${s.package.rootDir}`;
        if (!seenBoundPkgKeys.has(bpKey)) {
          seenBoundPkgKeys.add(bpKey);
          boundPackages.push({ zipPath: s.package.zipPath, rootDir: s.package.rootDir });
        }
      }
      for (const src of s.provenance.sources) {
        const cleanUrl = canonicalizeGitHubUrlPath(src.url) ?? src.url;
        const sk = `${src.platform.toLowerCase()}|${cleanUrl}`;
        if (!seenSrcKeys.has(sk)) {
          seenSrcKeys.add(sk);
          mergedSources.push(src);
        }
      }
      if (s.package?.zipPath && !chosen?.package?.zipPath) {
        chosen = s;
      } else if (!chosen) {
        chosen = s;
      }
    }
    if (!chosen) continue;
    const ext = extractSkillPackage(chosen);
    const fm = extractFrontmatterSignals(ext.skillMd);
    const pkgSource = chosen.package?.source;
    const pkgSrc = pkgSource
      ? chosen.provenance.sources.find(
          (s) =>
            s.platform === pkgSource.platform &&
            (!pkgSource.url || s.url === pkgSource.url),
        )
      : undefined;
    const freshMdSha = pkgSrc?.skillMdSha256 ?? chosen.provenance.sources.find((s) => s.skillMdSha256)?.skillMdSha256 ?? null;
    const freshPkgSha = pkgSrc?.packageSha ?? chosen.provenance.sources.find((s) => s.packageSha)?.packageSha ?? null;
    const sourceCrawlIsos = mergedSources
      .map((s) => toUtcIsoTimestamp(s.crawledAt))
      .filter((ts) => ts.length > 0);
    let resolvedPublishedAt = "";
    if (
      v.publishedAt &&
      v.labelSource !== "placeholder" &&
      v.labelSource !== "crawl-sequence" &&
      canVersionHaveTrustedPublishedAt(mergedSources, chosen.package?.rootDir)
    ) {
      resolvedPublishedAt = resolveUpstreamUpdatedAt(v.publishedAt, sourceCrawlIsos) ?? "";
    }
    if (!resolvedPublishedAt) {
      let bestMs = -Infinity;
      for (const sid of mergedSkillIds) {
        const s = skillsById.get(sid);
        if (!s) continue;
        const cand = resolveTrustedSkillPublishedAt(s);
        if (!cand) continue;
        const safe = resolveUpstreamUpdatedAt(cand, sourceCrawlIsos);
        if (!safe) continue;
        const ms = Date.parse(safe);
        if (Number.isFinite(ms) && ms > bestMs) {
          bestMs = ms;
          resolvedPublishedAt = safe;
        }
      }
    }
    out.push({
      versionId: v.versionId,
      skill: chosen,
      ext,
      boundPackages,
      legacySkillIds: [...mergedSkillIds],
      allSources: mergedSources,
      isPrimary: v.versionId === obj.primaryVersionId,
      versionLabel: fm.version ?? v.versionLabel ?? "",
      labelSource: fm.version ? "package-frontmatter" : v.labelSource,
      publishedAt: resolvedPublishedAt,
      selectionReason: v.selectionReason ?? "",
      downloads: v.downloads,
      skillMdSha256: freshMdSha ?? v.skillMdSha256 ?? sha256Text(ext.skillMd),
      packageSha256: freshPkgSha ?? v.packageSha256,
      cleanPackageSha256: computeCleanPackageSha256(ext.files),
      frontmatterName: fm.name,
      homepageUrl: fm.homepage,
    });
  }
  return out;
}

export function versionZipVerificationKey(objectId: string, versionId: string, gcsKey: string): string {
  return `${objectId}|${versionId}|${gcsKey}`;
}

export function verifyVersionZipForPersistence(
  zipPath: string,
  meta: {
    objectId: string;
    versionId: string;
    rootDir: string;
    entryPath: string | null;
    packageSha256: string | null;
    cleanPackageSha256?: string | null;
    skillMdSha256: string | null;
  },
): { resolvedZip: string; gcsKey: string; scopeKey: string } | null {
  try {
    const resolvedZip = resolveStoredZipPath(zipPath);
    if (!fs.existsSync(resolvedZip) || !fs.statSync(resolvedZip).isFile()) return null;
    const ok = verifyPackageZipIntegrity(resolvedZip, {
      rootDir: meta.rootDir,
      entryPath: meta.entryPath,
      packageSha256: meta.packageSha256,
      cleanPackageSha256: meta.cleanPackageSha256,
      skillMdSha256: meta.skillMdSha256,
    });
    if (!ok) return null;
    const gcsKey = toGcsObjectKey(zipPath);
    return {
      resolvedZip,
      gcsKey,
      scopeKey: versionZipVerificationKey(meta.objectId, meta.versionId, gcsKey),
    };
  } catch {
    return null;
  }
}

export function loadExistingV4Views(db: DatabaseSync): {
  views: VersionRecordView[];
  byObjectId: Map<string, VersionRecordView>;
  knownCleanShasByObj: Map<string, Map<string, string>>;
  knownMdShasByObj: Map<string, Map<string, string>>;
  knownSecurityByVerId: Map<string, string>;
  knownPublishedAtByVerId: Map<string, string>;
  knownRootDirByVerId: Map<string, string>;
  knownSourcesByVerId: Map<string, { platform: string; url: string; fetchedAt: string | null }[]>;
} {
  const objRows = db
    .prepare(
      `SELECT o.object_id, o.name, o.downloads, o.stars, o.primary_version_id, o.embedding,
              v.version_label, v.published_at, v.entry_path, v.root_dir, v.skill_md, v.file_tree, v.clean_package_sha256
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id`,
    )
    .all() as {
      object_id: string;
      name: string;
      downloads: number;
      stars: number;
      primary_version_id: string;
      embedding: Uint8Array;
      version_label: string;
      published_at: string;
      entry_path: string | null;
      root_dir: string;
      skill_md: string;
      file_tree: string;
      clean_package_sha256: string | null;
    }[];

  const allVerShas = db
    .prepare("SELECT object_id, version_id, is_primary, clean_package_sha256, skill_md, security_status, published_at, root_dir FROM object_versions ORDER BY is_primary DESC")
    .all() as {
      object_id: string;
      version_id: string;
      is_primary: number;
      clean_package_sha256: string | null;
      skill_md: string;
      security_status: string;
      published_at: string;
      root_dir: string;
    }[];

  const knownCleanShasByObj = new Map<string, Map<string, string>>();
  const knownMdShasByObj = new Map<string, Map<string, string>>();
  const knownSecurityByVerId = new Map<string, string>();
  const knownPublishedAtByVerId = new Map<string, string>();
  const knownRootDirByVerId = new Map<string, string>();
  for (const r of allVerShas) {
    knownSecurityByVerId.set(r.version_id, r.security_status || "clean");
    knownPublishedAtByVerId.set(r.version_id, r.published_at || "");
    knownRootDirByVerId.set(r.version_id, r.root_dir || "");
    if (r.clean_package_sha256) {
      const m = knownCleanShasByObj.get(r.object_id) ?? new Map<string, string>();
      if (!m.has(r.clean_package_sha256)) m.set(r.clean_package_sha256, r.version_id);
      knownCleanShasByObj.set(r.object_id, m);
    }
    const mdSha = sha256Text(r.skill_md);
    if (mdSha) {
      const m = knownMdShasByObj.get(r.object_id) ?? new Map<string, string>();
      if (!m.has(mdSha)) m.set(mdSha, r.version_id);
      knownMdShasByObj.set(r.object_id, m);
    }
  }

  const srcRows = db
    .prepare("SELECT object_id, version_id, platform, url, stars, fetched_at FROM object_sources")
    .all() as { object_id: string; version_id: string | null; platform: string; url: string; stars: number | null; fetched_at: string | null }[];
  const srcByObj = new Map<string, { platforms: Set<string>; sourceKeys: Set<string>; urls: Set<string> }>();
  const urlsByObjVer = new Map<string, string[]>();
  const starsByObjVer = new Map<string, number>();
  const knownSourcesByVerId = new Map<string, { platform: string; url: string; fetchedAt: string | null }[]>();
  for (const s of srcRows) {
    let e = srcByObj.get(s.object_id);
    if (!e) {
      e = { platforms: new Set(), sourceKeys: new Set(), urls: new Set() };
      srcByObj.set(s.object_id, e);
    }
    e.platforms.add(s.platform);
    e.sourceKeys.add(canonicalSourceKey(s.platform, s.url));
    e.urls.add(s.url);
    if (s.version_id) {
      const vKey = `${s.object_id}|${s.version_id}`;
      const list = urlsByObjVer.get(vKey) ?? [];
      list.push(s.url);
      urlsByObjVer.set(vKey, list);
      const sList = knownSourcesByVerId.get(s.version_id) ?? [];
      sList.push({ platform: s.platform, url: s.url, fetchedAt: s.fetched_at });
      knownSourcesByVerId.set(s.version_id, sList);
    }
    if (
      s.version_id &&
      typeof s.stars === "number" &&
      Number.isFinite(s.stars) &&
      s.stars > 0 &&
      !isLowTrustMirrorUrl(s.url)
    ) {
      const key = `${s.object_id}|${s.version_id}`;
      const prev = starsByObjVer.get(key) ?? 0;
      if (s.stars > prev) starsByObjVer.set(key, s.stars);
    }
  }

  const views: VersionRecordView[] = objRows.map((r) => {
    const files = JSON.parse(r.file_tree || "[]") as PackageFile[];
    const fm = extractFrontmatterSignals(r.skill_md);
    const sInfo = srcByObj.get(r.object_id);
    const stars = starsByObjVer.get(`${r.object_id}|${r.primary_version_id}`) ?? r.stars;
    const primaryVersionUrls = urlsByObjVer.get(`${r.object_id}|${r.primary_version_id}`) ?? [];
    const safePublishedAt =
      resolveTrustedVersionPublishedAt(
        r.published_at,
        knownSourcesByVerId.get(r.primary_version_id) ?? [],
        r.root_dir,
      ) ?? "";
    return {
      objectId: r.object_id,
      name: r.name,
      versionLabel: r.version_label || fm.version || "",
      publishedAt: safePublishedAt,
      downloads: r.downloads,
      stars,
      platforms: [...(sInfo?.platforms ?? [])],
      sourceKeys: [...(sInfo?.sourceKeys ?? [])],
      upstreamUrls: [...(sInfo?.urls ?? [])],
      primaryVersionUrls,
      skillMdSha256: sha256Text(r.skill_md),
      cleanPackageSha256: r.clean_package_sha256,
      frontmatterName: fm.name,
      homepageUrl: fm.homepage,
      entryPath: r.entry_path ?? null,
      files,
      skillMd: r.skill_md,
      embedding: r.embedding,
    };
  });

  return {
    views,
    byObjectId: new Map(views.map((v) => [v.objectId, v])),
    knownCleanShasByObj,
    knownMdShasByObj,
    knownSecurityByVerId,
    knownPublishedAtByVerId,
    knownRootDirByVerId,
    knownSourcesByVerId,
  };
}

const SECURITY_STATUS_RANK: Record<V4SecurityStatus, number> = {
  clean: 0,
  uninspected: 1,
  suspicious: 2,
};

function parseV4SecurityStatus(raw: string | null | undefined): V4SecurityStatus {
  return raw === "suspicious" || raw === "uninspected" ? raw : "clean";
}

function maxV4SecurityStatus(a: V4SecurityStatus, b: V4SecurityStatus): V4SecurityStatus {
  return SECURITY_STATUS_RANK[a] >= SECURITY_STATUS_RANK[b] ? a : b;
}

function mergePreStripEvidences(
  list: readonly (PreStripSecurityEvidence | null | undefined)[],
): PreStripSecurityEvidence | null {
  const items = list.filter((e): e is PreStripSecurityEvidence => Boolean(e));
  if (items.length === 0) return null;
  if (items.length === 1) return items[0];
  const signals = new Set<string>();
  const snippets: string[] = [];
  const seenSnippets = new Set<string>();
  const evidenceFiles = new Set<string>();
  let scannedNodeModulesFiles = 0;
  let skippedEntries = 0;
  let incompleteReason: string | undefined;
  let hasSuspicious = false;
  let hasIncomplete = false;
  for (const item of items) {
    if (item.status === "suspicious") hasSuspicious = true;
    else if (item.status === "incomplete") hasIncomplete = true;
    for (const s of item.signals) signals.add(s);
    for (const sn of item.snippets) {
      if (!seenSnippets.has(sn) && snippets.length < 10) {
        seenSnippets.add(sn);
        snippets.push(sn);
      }
    }
    for (const f of item.evidenceFiles) evidenceFiles.add(f);
    scannedNodeModulesFiles += item.scannedNodeModulesFiles;
    skippedEntries += item.skippedEntries;
    incompleteReason ??= item.incompleteReason;
  }
  return {
    status: hasSuspicious ? "suspicious" : hasIncomplete ? "incomplete" : "completed",
    signals: [...signals].sort(),
    snippets,
    evidenceFiles: [...evidenceFiles].sort(),
    scannedNodeModulesFiles,
    skippedEntries,
    ...(incompleteReason ? { incompleteReason } : {}),
  };
}

function makeUnreadablePreStripEvidence(
  reason: "archive_unreadable" | "archive_missing" = "archive_unreadable",
): PreStripSecurityEvidence {
  return {
    status: "incomplete",
    signals: [],
    snippets: [],
    evidenceFiles: [],
    scannedNodeModulesFiles: 0,
    skippedEntries: 0,
    incompleteReason: reason,
  };
}

function normalizeBoundRootDir(rootDir: string): string {
  return rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function scanBoundArchivesPreStrip(
  boundPackages: readonly { zipPath: string; rootDir: string }[],
  pkgDir: string,
  exclude?: { resolvedZip: string; rootDir: string } | null,
  cache?: Map<string, PreStripSecurityEvidence>,
): PreStripSecurityEvidence | null {
  const evidences: PreStripSecurityEvidence[] = [];
  const excludedRoot = exclude ? normalizeBoundRootDir(exclude.rootDir) : null;
  for (const bp of boundPackages) {
    const zp = resolvePackageZipFile(bp.zipPath, pkgDir);
    const normRoot = normalizeBoundRootDir(bp.rootDir);
    if (
      exclude &&
      zp &&
      zp === exclude.resolvedZip &&
      normRoot === excludedRoot
    ) {
      continue;
    }
    if (!zp || !fs.existsSync(zp)) {
      evidences.push(makeUnreadablePreStripEvidence("archive_missing"));
      continue;
    }
    const cacheKey = `${zp}|${normRoot}`;
    const cached = cache?.get(cacheKey);
    if (cached) {
      evidences.push(cached);
      continue;
    }
    let ev: PreStripSecurityEvidence;
    try {
      ev = readPreStripEvidenceFromZip(zp, bp.rootDir);
    } catch {
      ev = makeUnreadablePreStripEvidence("archive_unreadable");
    }
    cache?.set(cacheKey, ev);
    evidences.push(ev);
  }
  return mergePreStripEvidences(evidences);
}

function preStripEscalates(
  ev: PreStripSecurityEvidence | null,
  existingSec: V4SecurityStatus,
): boolean {
  if (!ev || existingSec === "suspicious") return false;
  if (ev.status === "suspicious") return true;
  if (ev.status === "incomplete" && existingSec === "clean") return true;
  return false;
}

function formatPreStripSuspiciousNote(ev: PreStripSecurityEvidence): string {
  const detail = ev.signals.length > 0 ? ev.signals.join(", ") : "pre_strip_anomaly";
  return sanitizeCardText(`Flagged suspicious security signal (${detail}).`, MAX_SECURITY_NOTE_CHARS);
}

function mergeJsonWarnings(existingJson: string | null | undefined, incoming: readonly string[]): string {
  const merged = new Set<string>();
  if (existingJson) {
    try {
      const parsed = JSON.parse(existingJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string" && item.trim()) merged.add(item);
        }
      }
    } catch {
    }
  }
  for (const w of incoming) {
    if (w.trim()) merged.add(w);
  }
  return JSON.stringify([...merged].sort());
}

function isCrossPlatformOrSameSlug(a: VersionRecordView, b: VersionRecordView): boolean {
  const platA = new Set(a.platforms);
  if (b.platforms.some((p) => !platA.has(p))) return true;
  return Boolean(a.frontmatterName && b.frontmatterName && a.frontmatterName === b.frontmatterName);
}

function resolveOfflineLlmConfig(providerOverride?: SinglePassProvider): {
  provider: SinglePassProvider;
  model: string;
  glmBaseUrl: string;
  glmApiKey: string;
  geminiApiKey: string;
} {
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  if (!geminiApiKey) {
    throw new Error("GEMINI_API_KEY is required for gemini-embedding-2 and cross-platform lineage checks.");
  }
  const explicitOfflineKey = process.env.OFFLINE_LLM_API_KEY?.trim() ?? "";
  const explicitOfflineBase = process.env.OFFLINE_LLM_BASE_URL?.trim() ?? "";
  const anthropicCompatBase = process.env.ANTHROPIC_BASE_URL?.trim() ?? "";
  const anthropicCompatToken = process.env.ANTHROPIC_AUTH_TOKEN?.trim() ?? "";
  let glmBaseUrl = DEFAULT_GLM_BASE_URL;
  let glmApiKey = "";
  if (explicitOfflineKey) {
    glmApiKey = explicitOfflineKey;
    glmBaseUrl = explicitOfflineBase || DEFAULT_GLM_BASE_URL;
  } else if (anthropicCompatBase && anthropicCompatToken && !explicitOfflineBase) {
    glmApiKey = anthropicCompatToken;
    glmBaseUrl = anthropicCompatBase;
  }
  const envProvider = (process.env.OFFLINE_LLM_PROVIDER ?? "").trim().toLowerCase();
  const provider: SinglePassProvider =
    providerOverride ??
    (envProvider === "gemini"
      ? "gemini"
      : envProvider === "glm" || glmApiKey
        ? "glm"
        : "gemini");
  if (provider === "glm" && !glmApiKey) {
    throw new Error(
      "OFFLINE_LLM_API_KEY (or paired ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN) is required for GLM incremental extraction.",
    );
  }
  const model =
    process.env.OFFLINE_LLM_MODEL?.trim() ||
    (provider === "glm" ? DEFAULT_GLM_MODEL : DEFAULT_GEMINI_SINGLE_PASS_MODEL);
  return { provider, model, glmBaseUrl, glmApiKey, geminiApiKey };
}

export async function syncIncrementalObjects(opts: {
  skipCrawl: boolean;
  provider?: SinglePassProvider;
}): Promise<{
  evaluated: number;
  admitted: number;
  attachedAsVersion: number;
  purged: number;
  skippedKnown: number;
  refreshedMetadata: number;
  skippedExcluded: number;
  uploadedZips: string[];
  deletedLocalZips: number;
  reportId: string;
}> {
  const stagingDbPath = resolveStagingDbPath();
  if (!fs.existsSync(stagingDbPath)) {
    throw new Error(`Staging crawl DB not found at ${stagingDbPath}`);
  }

  const dbPath = resolveRefreshTargetDbPath();
  if (fs.existsSync(dbPath)) {
    const probe = new DatabaseSync(dbPath, { readOnly: true });
    const hasMeta = hasV4SchemaMeta(probe);
    probe.close();
    if (!hasMeta) {
      throw new Error(`Target database ${dbPath} is not in v4-clean schema.`);
    }
  }

  const db = openV4Db(dbPath, false);
  if (!isV4CleanDb(db)) {
    db.close();
    throw new Error(`Target database ${dbPath} is not in v4-clean schema.`);
  }
  const pkgDir = packagesDirPath();
  const corpusBefore = countVisibleV4Objects(db);
  invalidateSearchWarmupSnapshot(db, dbPath);
  const {
    views: existingViews,
    byObjectId,
    knownCleanShasByObj,
    knownMdShasByObj,
    knownSecurityByVerId,
    knownPublishedAtByVerId,
    knownRootDirByVerId,
    knownSourcesByVerId,
  } = loadExistingV4Views(db);

  const existingInstallsByObj = new Map<string, number>();
  for (const row of db.prepare("SELECT object_id, installs FROM objects").all() as {
    object_id: string;
    installs: number;
  }[]) {
    existingInstallsByObj.set(row.object_id, row.installs);
  }
  const existingAliasesSet = new Set<string>();
  for (const row of db.prepare("SELECT skill_id FROM skill_aliases").all() as { skill_id: string }[]) {
    existingAliasesSet.add(row.skill_id);
  }
  const isInstallableGitHubUrl = (platform: string, url: string): boolean =>
    buildSourceInstallOptions([{ platform, url }], null).some((o) => Boolean(o.command));
  const existingSrcSetByObj = new Map<string, Set<string>>();
  const existingGhRepoByObj = new Map<
    string,
    Map<string, { url: string; installable: boolean; meta: GitHubRepoKeyMeta }>
  >();
  for (const row of db.prepare("SELECT object_id, version_id, platform, url FROM object_sources").all() as {
    object_id: string;
    version_id: string | null;
    platform: string;
    url: string;
  }[]) {
    const platLower = row.platform.toLowerCase();
    let set = existingSrcSetByObj.get(row.object_id);
    if (!set) {
      set = new Set();
      existingSrcSetByObj.set(row.object_id, set);
    }
    set.add(`${row.version_id ?? ""}|${platLower}|${row.url}`);
    if (GITHUB_HOSTED_SOURCE_PLATFORMS.has(platLower)) {
      const ghMeta = extractGitHubRepoKey(row.url);
      if (ghMeta) {
        let ghMap = existingGhRepoByObj.get(row.object_id);
        if (!ghMap) {
          ghMap = new Map();
          existingGhRepoByObj.set(row.object_id, ghMap);
        }
        const rk = `${row.version_id ?? ""}|${platLower}|${ghMeta.repoKey}`;
        const cand = {
          url: row.url,
          installable: isInstallableGitHubUrl(platLower, row.url),
          meta: ghMeta,
        };
        const prev = ghMap.get(rk);
        if (!prev || compareGitHubSourceStructure(cand, prev) < 0) {
          ghMap.set(rk, cand);
        }
      }
    }
  }
  const initialExclusions = loadLiveExclusions(db);

  const srcDb = new DatabaseSync(stagingDbPath, { readOnly: true });
  const skillsById = new Map<string, CanonicalSkill>();
  for (const row of srcDb.prepare("SELECT id, data FROM skills").all() as { id: string; data: string }[]) {
    skillsById.set(row.id, JSON.parse(row.data) as CanonicalSkill);
  }
  const objRows = srcDb
    .prepare("SELECT object_id, data FROM skill_objects")
    .all() as { object_id: string; data: string }[];
  srcDb.close();

  const incomingObjects: SkillObject[] = [];
  const coveredSkillIds = new Set<string>();
  for (const row of objRows) {
    const obj = JSON.parse(row.data) as SkillObject;
    incomingObjects.push(obj);
    for (const lid of obj.legacySkillIds) coveredSkillIds.add(lid);
    for (const v of obj.versions) {
      for (const lid of v.legacySkillIds) coveredSkillIds.add(lid);
    }
  }
  for (const [sid, skill] of skillsById) {
    if (coveredSkillIds.has(sid)) continue;
    incomingObjects.push(synthesizeSkillObject(skill));
  }

  interface Candidate {
    obj: SkillObject;
    primaryVer: VersionPayload;
    versions: VersionPayload[];
    view: VersionRecordView;
    deterministicTargetId: string | null;
    fingerprint: string;
    sourceUrl: string;
  }

  let skippedKnown = 0;
  let refreshedMetadata = 0;
  let skippedExcluded = 0;
  let skippedUndeliverable = 0;
  const candidates: Candidate[] = [];
  const directVersionEscalations = new Map<string, PreStripSecurityEvidence[]>();
  const preStripCache = new Map<string, PreStripSecurityEvidence>();
  const metadataRefreshes: {
    objectId: string;
    primaryMatchedVersionId: string;
    incomingObjectId: string;
    skillIds: string[];
    fingerprints: string[];
    downloads: number;
    installs: number;
    stars: number;
    repairedName: string | null;
    objLegacySkillIds: string[];
    versionBindings: {
      matchedVersionId: string;
      publishedAtUpdate: string | null;
      legacySkillIds: string[];
      sources: {
        platform: string;
        url: string;
        upstreamUrl: string | null;
        rawId: string;
        author: string;
        downloads: number;
        stars: number | null;
        license: string | null;
        fetchedAt: string;
      }[];
    }[];
  }[] = [];

  for (const obj of incomingObjects) {
    const versions = buildVersionPayloads(obj, skillsById);
    const primaryVer = versions.find((v) => v.isPrimary) ?? versions.at(0);
    if (!primaryVer) continue;

    const platforms = [...new Set(primaryVer.skill.provenance.sources.map((s) => s.platform))];
    const sourceKeys = [
      ...new Set(primaryVer.skill.provenance.sources.map((s) => canonicalSourceKey(s.platform, s.url))),
    ];
    const upstreamUrls = [
      ...new Set(
        primaryVer.skill.provenance.sources
          .flatMap((s) => [s.url, s.upstreamUrl ?? ""])
          .filter(Boolean),
      ),
    ];

    obj.name = repairCorruptedSkillName(
      obj.name,
      primaryVer.ext.skillMd,
      primaryVer.frontmatterName,
      primaryVer.ext.entryPath,
      upstreamUrls[0] ?? null,
    );

    const incomingStars = computeObjectStars(
      versions.flatMap((v) =>
        v.skill.provenance.sources.map((s) => ({
          url: s.url,
          stars: s.githubMeta?.stars ?? null,
          platform: s.platform,
        })),
      ),
    );

    const incomingView: VersionRecordView = {
      objectId: obj.objectId,
      name: obj.name,
      versionLabel: primaryVer.versionLabel,
      publishedAt: primaryVer.publishedAt,
      downloads: obj.downloads,
      stars: incomingStars,
      platforms,
      sourceKeys,
      upstreamUrls,
      primaryVersionUrls: [...new Set(primaryVer.skill.provenance.sources.map((s) => s.url).filter(Boolean))],
      skillMdSha256: primaryVer.skillMdSha256,
      cleanPackageSha256: primaryVer.cleanPackageSha256,
      frontmatterName: primaryVer.frontmatterName,
      homepageUrl: primaryVer.homepageUrl,
      entryPath: primaryVer.ext.entryPath,
      files: primaryVer.ext.files,
      skillMd: primaryVer.ext.skillMd,
    };

    const sourceUrl = primaryVer.skill.provenance.sources.at(0)?.url ?? "";
    const fingerprint =
      primaryVer.cleanPackageSha256 ?? primaryVer.skillMdSha256 ?? primaryVer.skill.id;
    if (isVersionSetExcluded(obj.objectId, null, versions, initialExclusions, obj.legacySkillIds)) {
      skippedExcluded += 1;
      continue;
    }

    const directExisting = byObjectId.get(obj.objectId) ?? null;
    const detMatch = directExisting
      ? { target: directExisting, rule: "same-source-key" as const }
      : matchDeterministicObject(incomingView, existingViews);

    if (detMatch) {
      const targetId = detMatch.target.objectId;
      const versionMatches = versions.map((v) => {
        const mClean = v.cleanPackageSha256
          ? knownCleanShasByObj.get(targetId)?.get(v.cleanPackageSha256)
          : undefined;
        const mMd =
          !v.cleanPackageSha256 && v.skillMdSha256
            ? knownMdShasByObj.get(targetId)?.get(v.skillMdSha256)
            : undefined;
        return { v, matchedVersionId: mClean ?? mMd ?? null };
      });
      const allMatched =
        versionMatches.length > 0 && versionMatches.every((m) => m.matchedVersionId !== null);
      const primaryMatch =
        versionMatches.find((m) => m.v === primaryVer) ?? versionMatches[0];
      const evidencesByMatchedVerId = new Map<string, PreStripSecurityEvidence[]>();
      for (const { v, matchedVersionId } of versionMatches) {
        if (!matchedVersionId) continue;
        const ev = scanBoundArchivesPreStrip(v.boundPackages, pkgDir, null, preStripCache);
        const entryZipFailed = Boolean(v.ext.zipPath && v.ext.entryPath && v.ext.skillMdSource !== "zip");
        const combined = mergePreStripEvidences([
          ev,
          entryZipFailed ? makeUnreadablePreStripEvidence("archive_unreadable") : null,
        ]);
        if (!combined) continue;
        const list = evidencesByMatchedVerId.get(matchedVersionId) ?? [];
        list.push(combined);
        evidencesByMatchedVerId.set(matchedVersionId, list);
      }
      for (const [matchedVerId, evList] of evidencesByMatchedVerId) {
        const merged = mergePreStripEvidences(evList);
        const existingSec = parseV4SecurityStatus(knownSecurityByVerId.get(matchedVerId));
        if (!merged || !preStripEscalates(merged, existingSec)) continue;
        const list = directVersionEscalations.get(matchedVerId) ?? [];
        list.push(merged);
        directVersionEscalations.set(matchedVerId, list);
      }

      if (allMatched) {
        const primaryMatchId = primaryMatch.matchedVersionId ?? "";
        const freshDownloads = Math.max(
          obj.downloads,
          detMatch.target.downloads,
          ...versions.map((v) => v.skill.stats.totalDownloads),
        );
        const existingInstalls = existingInstallsByObj.get(targetId) ?? 0;
        const freshInstalls = Math.max(
          existingInstalls,
          obj.installs,
          ...versions.map((v) => v.skill.stats.totalInstalls ?? 0),
        );
        const freshStars = Math.max(detMatch.target.stars ?? 0, incomingStars);
        const repairedExistingName = repairCorruptedSkillName(
          detMatch.target.name,
          detMatch.target.skillMd,
          detMatch.target.frontmatterName,
          detMatch.target.entryPath ?? null,
          detMatch.target.upstreamUrls[0] ?? null,
        );
        const nameNeedsRepair = repairedExistingName !== detMatch.target.name;
        const versionBindings = versionMatches.map(({ v, matchedVersionId }) => {
          const mvId = matchedVersionId ?? "";
          const existingRawPub = knownPublishedAtByVerId.get(mvId) ?? "";
          const existingVerSources = knownSourcesByVerId.get(mvId) ?? [];
          const incomingNormalizedSources = v.allSources.map((s) => ({
            platform: s.platform.toLowerCase(),
            url: canonicalizeGitHubUrlPath(s.url) ?? s.url,
            upstreamUrl: s.upstreamUrl ?? null,
            rawId: s.repo ?? s.path,
            author: resolveSourceAuthor(s, v.skill),
            downloads: s.githubMeta?.downloads ?? 0,
            stars: s.githubMeta?.stars ?? null,
            license: normalizeLicense(s.githubMeta?.license),
            fetchedAt: toUtcIsoTimestamp(s.crawledAt),
          }));
          const combinedSources = [
            ...existingVerSources,
            ...incomingNormalizedSources.map((s) => ({
              platform: s.platform,
              url: s.url,
              fetchedAt: s.fetchedAt,
            })),
          ];
          const allFetches = combinedSources
            .map((s) => s.fetchedAt)
            .filter((ts): ts is string => Boolean(ts));
          const verRootDir = knownRootDirByVerId.get(mvId) ?? v.skill.package?.rootDir ?? "";
          const existingCanHaveDate =
            existingVerSources.length === 0 ||
            canVersionHaveTrustedPublishedAt(existingVerSources, verRootDir);
          const verCanHaveDate =
            combinedSources.length === 0 || canVersionHaveTrustedPublishedAt(combinedSources, verRootDir);
          const existingSafePub = existingCanHaveDate
            ? resolveUpstreamUpdatedAt(existingRawPub, allFetches)
            : null;
          const incomingSafePub = v.publishedAt
            ? resolveUpstreamUpdatedAt(v.publishedAt, allFetches)
            : null;
          const incomingHasRegistry = incomingNormalizedSources.some((s) =>
            isTrustedRegistryPlatform(s.platform),
          );
          const existingHasRegistry = existingVerSources.some((s) =>
            isTrustedRegistryPlatform(s.platform),
          );
          let publishedAtUpdate: string | null = null;
          if (!verCanHaveDate) {
            if (existingRawPub.trim().length > 0) {
              publishedAtUpdate = "";
            }
          } else if (incomingSafePub) {
            if (!existingSafePub) {
              publishedAtUpdate = incomingSafePub;
            } else if (incomingHasRegistry || !existingHasRegistry) {
              if (incomingSafePub !== existingSafePub) {
                publishedAtUpdate = incomingSafePub;
              }
            }
          } else if (existingRawPub.trim().length > 0 && !existingSafePub) {
            publishedAtUpdate = "";
          }
          return {
            matchedVersionId: mvId,
            publishedAtUpdate,
            legacySkillIds: [...new Set(v.legacySkillIds.filter(Boolean))],
            sources: incomingNormalizedSources,
          };
        });
        const hasPublishedAtBackfill = versionBindings.some((b) => b.publishedAtUpdate !== null);
        const objLegacySkillIds = [...new Set(obj.legacySkillIds.filter(Boolean))];
        const allAliases = [
          ...new Set([
            ...objLegacySkillIds,
            ...versionBindings.flatMap((b) => b.legacySkillIds),
          ]),
        ];
        const hasNewAlias = allAliases.some((sid) => !existingAliasesSet.has(sid));
        const refreshFingerprints = [
          ...new Set(
            versions.flatMap((v) => {
              const mdSha = v.ext.skillMd.trim().length > 0 ? sha256Text(v.ext.skillMd) : null;
              return [
                ...(v.cleanPackageSha256 ? [v.cleanPackageSha256] : []),
                ...(v.packageSha256 ? [v.packageSha256] : []),
                ...(v.skillMdSha256 ? [v.skillMdSha256] : []),
                ...(mdSha ? [mdSha] : []),
                v.versionId,
              ];
            }),
          ),
        ];
        const existingObjSrcSet = existingSrcSetByObj.get(targetId) ?? new Set<string>();
        const existingObjGhMap = existingGhRepoByObj.get(targetId);
        const hasNewSource = versionBindings.some((b) =>
          b.sources.some((s) => {
            if (existingObjSrcSet.has(`${b.matchedVersionId}|${s.platform}|${s.url}`)) return false;
            if (GITHUB_HOSTED_SOURCE_PLATFORMS.has(s.platform)) {
              const ghMeta = extractGitHubRepoKey(s.url);
              if (ghMeta) {
                const existingGh = existingObjGhMap?.get(`${b.matchedVersionId}|${s.platform}|${ghMeta.repoKey}`);
                if (existingGh) {
                  return (
                    compareGitHubSourceStructure(
                      { installable: isInstallableGitHubUrl(s.platform, s.url), meta: ghMeta },
                      existingGh,
                    ) < 0
                  );
                }
              }
            }
            return true;
          }),
        );
        if (
          freshDownloads > detMatch.target.downloads ||
          freshInstalls > existingInstalls ||
          freshStars > (detMatch.target.stars ?? 0) ||
          nameNeedsRepair ||
          hasNewAlias ||
          hasNewSource ||
          hasPublishedAtBackfill
        ) {
          metadataRefreshes.push({
            objectId: targetId,
            primaryMatchedVersionId: primaryMatchId,
            incomingObjectId: obj.objectId,
            skillIds: allAliases,
            fingerprints: refreshFingerprints,
            downloads: freshDownloads,
            installs: freshInstalls,
            stars: freshStars,
            repairedName: nameNeedsRepair ? repairedExistingName : null,
            objLegacySkillIds,
            versionBindings,
          });
          for (const b of versionBindings) {
            if (b.publishedAtUpdate !== null) {
              knownPublishedAtByVerId.set(b.matchedVersionId, b.publishedAtUpdate);
            }
            const curVerSrcs = knownSourcesByVerId.get(b.matchedVersionId) ?? [];
            for (const s of b.sources) {
              curVerSrcs.push({ platform: s.platform, url: s.url, fetchedAt: s.fetchedAt });
            }
            knownSourcesByVerId.set(b.matchedVersionId, curVerSrcs);
          }
          existingInstallsByObj.set(targetId, freshInstalls);
          for (const sid of allAliases) existingAliasesSet.add(sid);
          let set = existingSrcSetByObj.get(targetId);
          if (!set) {
            set = new Set();
            existingSrcSetByObj.set(targetId, set);
          }
          let ghMap = existingGhRepoByObj.get(targetId);
          if (!ghMap) {
            ghMap = new Map();
            existingGhRepoByObj.set(targetId, ghMap);
          }
          for (const b of versionBindings) {
            for (const s of b.sources) {
              set.add(`${b.matchedVersionId}|${s.platform}|${s.url}`);
              if (GITHUB_HOSTED_SOURCE_PLATFORMS.has(s.platform)) {
                const ghMeta = extractGitHubRepoKey(s.url);
                if (ghMeta) {
                  const rk = `${b.matchedVersionId}|${s.platform}|${ghMeta.repoKey}`;
                  const cand = {
                    url: s.url,
                    installable: isInstallableGitHubUrl(s.platform, s.url),
                    meta: ghMeta,
                  };
                  const prev = ghMap.get(rk);
                  if (!prev || compareGitHubSourceStructure(cand, prev) < 0) {
                    ghMap.set(rk, cand);
                  }
                }
              }
            }
          }
        }
        skippedKnown += 1;
        continue;
      }
    }

    if (
      primaryVer.ext.skillMdSource !== "zip" &&
      !primaryVer.ext.zipPath &&
      versions.every((v) => isUndeliverableStagingSkill(v.skill))
    ) {
      skippedUndeliverable += 1;
      continue;
    }

    candidates.push({
      obj,
      primaryVer,
      versions,
      view: incomingView,
      deterministicTargetId: detMatch?.target.objectId ?? null,
      fingerprint,
      sourceUrl,
    });
  }

  console.log(
    `[daily-v4] Delta check: ${candidates.length} new/changed objects (${skippedKnown} unchanged, ${metadataRefreshes.length} metadata updates, ${skippedExcluded} skipped via excluded_fingerprints${skippedUndeliverable > 0 ? `, ${skippedUndeliverable} skipped undeliverable` : ""}).`,
  );

  if (metadataRefreshes.length > 0 || directVersionEscalations.size > 0) {
    const selRefreshInfo = db.prepare(
      `SELECT o.primary_version_id, o.summary, v.skill_md, v.capabilities, v.expected_input, v.credentials, v.config_env_vars, v.data_providers
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id
       WHERE o.object_id = ?`,
    );
    const updObjStats = db.prepare(
      "UPDATE objects SET downloads = ?, installs = MAX(installs, ?), stars = ?, source_count = ? WHERE object_id = ?",
    );
    const selExactSrc = db.prepare(
      `SELECT id, fetched_at
       FROM object_sources
       WHERE object_id = ? AND version_id = ? AND lower(platform) = ? AND url = ?`,
    );
    const selExistingShSrcs = db.prepare(
      `SELECT id, url, downloads, stars, fetched_at
       FROM object_sources
       WHERE object_id = ? AND version_id = ? AND lower(platform) = 'skillhub'`,
    );
    const selExistingPlatSrcs = db.prepare(
      `SELECT id, url, raw_id, downloads, stars, fetched_at
       FROM object_sources
       WHERE object_id = ? AND version_id = ? AND lower(platform) = ?`,
    );
    const upgradeSourceById = db.prepare(
      `UPDATE object_sources
       SET url = ?,
           raw_id = ?,
           downloads = MAX(downloads, ?),
           stars = CASE WHEN ? IS NULL THEN stars WHEN stars IS NULL THEN ? ELSE MAX(stars, ?) END,
           fetched_at = ?
       WHERE id = ?`,
    );
    const updSrcStatsById = db.prepare(
      `UPDATE object_sources
       SET downloads = MAX(downloads, ?),
           stars = CASE WHEN ? IS NULL THEN stars WHEN stars IS NULL THEN ? ELSE MAX(stars, ?) END,
           fetched_at = ?
       WHERE id = ?`,
    );
    const upgradeSkillHubSrcById = db.prepare(
      `UPDATE object_sources
       SET url = ?,
           raw_id = ?,
           downloads = MAX(downloads, ?),
           stars = CASE WHEN ? IS NULL THEN stars WHEN stars IS NULL THEN ? ELSE MAX(stars, ?) END,
           fetched_at = ?
       WHERE id = ?`,
    );
    const insRefreshSrc = db.prepare(
      `INSERT INTO object_sources (
         object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insRefreshAlias = db.prepare(
      "INSERT OR IGNORE INTO skill_aliases (skill_id, object_id, version_id) VALUES (?, ?, ?)",
    );
    const selSrcsForStars = db.prepare(
      "SELECT platform, url, stars FROM object_sources WHERE object_id = ?",
    );
    const cntRefreshSrc = db.prepare(
      "SELECT count(DISTINCT lower(platform) || '|' || url) AS c FROM object_sources WHERE object_id = ?",
    );
    const updObjName = db.prepare("UPDATE objects SET name = ? WHERE object_id = ?");
    const updVerPublishedAt = db.prepare(
      "UPDATE object_versions SET published_at = ? WHERE version_id = ?",
    );
    const updObjLastUpdated = db.prepare(
      "UPDATE objects SET last_updated = ? WHERE object_id = ?",
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      const liveRefreshExclusions = loadLiveExclusions(db);
      for (const m of metadataRefreshes) {
        const blockedRefresh =
          liveRefreshExclusions.objectIds.has(m.objectId) ||
          liveRefreshExclusions.objectIds.has(m.incomingObjectId) ||
          m.skillIds.some(
            (sid) =>
              liveRefreshExclusions.skillIds.has(sid) ||
              liveRefreshExclusions.fingerprints.has(`skill:${sid}`),
          ) ||
          m.fingerprints.some((fp) => liveRefreshExclusions.fingerprints.has(fp)) ||
          m.versionBindings.some(
            (b) =>
              b.legacySkillIds.some(
                (sid) =>
                  liveRefreshExclusions.skillIds.has(sid) ||
                  liveRefreshExclusions.fingerprints.has(`skill:${sid}`),
              ) ||
              b.sources.some(
                (s) =>
                  isUrlBlockedByExclusions(s.url, liveRefreshExclusions) ||
                  (s.upstreamUrl !== null && isUrlBlockedByExclusions(s.upstreamUrl, liveRefreshExclusions)),
              ),
          );
        if (blockedRefresh) {
          skippedExcluded += 1;
          continue;
        }
        const info = selRefreshInfo.get(m.objectId) as
          | {
              primary_version_id: string;
              summary: string;
              skill_md: string;
              capabilities: string;
              expected_input: string;
              credentials: string;
              config_env_vars: string;
              data_providers: string;
            }
          | undefined;
        for (const b of m.versionBindings) {
          if (b.publishedAtUpdate !== null) {
            updVerPublishedAt.run(b.publishedAtUpdate, b.matchedVersionId);
            if (info && b.matchedVersionId === info.primary_version_id) {
              updObjLastUpdated.run(b.publishedAtUpdate, m.objectId);
            }
          }
          for (const sid of b.legacySkillIds) {
            insRefreshAlias.run(sid, m.objectId, b.matchedVersionId);
          }
          for (const s of b.sources) {
            const platLower = s.platform.toLowerCase();
            const exactRow = selExactSrc.get(m.objectId, b.matchedVersionId, platLower, s.url) as
              | { id: number; fetched_at: string | null }
              | undefined;
            if (exactRow) {
              const winningFetchedAt =
                parseCrawlTimestampMs(s.fetchedAt) > parseCrawlTimestampMs(exactRow.fetched_at)
                  ? s.fetchedAt
                  : (exactRow.fetched_at ?? s.fetchedAt);
              updSrcStatsById.run(
                s.downloads,
                s.stars,
                s.stars,
                s.stars,
                winningFetchedAt,
                exactRow.id,
              );
              continue;
            }
            if (info) {
              let mergedExisting = false;
              let insertUrl = s.url;
              if (platLower === "skillhub") {
                const pair = extractSkillHubPair(s.url);
                if (pair) {
                  insertUrl = pair.canonicalUrl;
                  const existingShRows = selExistingShSrcs.all(m.objectId, b.matchedVersionId) as {
                    id: number;
                    url: string;
                    downloads: number;
                    stars: number | null;
                    fetched_at: string | null;
                  }[];
                  const matchRow = existingShRows.find((er) => {
                    const ep = extractSkillHubPair(er.url);
                    return (
                      ep !== null &&
                      ep.baseNs.toLowerCase() === pair.baseNs.toLowerCase() &&
                      ep.slug.toLowerCase() === pair.slug.toLowerCase()
                    );
                  });
                  if (matchRow) {
                    const winningFetchedAt =
                      parseCrawlTimestampMs(s.fetchedAt) > parseCrawlTimestampMs(matchRow.fetched_at)
                        ? s.fetchedAt
                        : (matchRow.fetched_at ?? s.fetchedAt);
                    const matchPair = extractSkillHubPair(matchRow.url);
                    if (pair.isClawhubPrefixed && matchPair && !matchPair.isClawhubPrefixed) {
                      upgradeSkillHubSrcById.run(
                        pair.canonicalUrl,
                        s.rawId,
                        s.downloads,
                        s.stars,
                        s.stars,
                        s.stars,
                        winningFetchedAt,
                        matchRow.id,
                      );
                    } else {
                      updSrcStatsById.run(
                        s.downloads,
                        s.stars,
                        s.stars,
                        s.stars,
                        winningFetchedAt,
                        matchRow.id,
                      );
                    }
                    mergedExisting = true;
                  }
                }
              } else if (GITHUB_HOSTED_SOURCE_PLATFORMS.has(platLower)) {
                const incomingGh = extractGitHubRepoKey(s.url);
                if (incomingGh) {
                  const existingGhRows = selExistingPlatSrcs.all(
                    m.objectId,
                    b.matchedVersionId,
                    platLower,
                  ) as {
                    id: number;
                    url: string;
                    raw_id: string | null;
                    downloads: number;
                    stars: number | null;
                    fetched_at: string | null;
                  }[];
                  const matchRow = existingGhRows.find((er) => {
                    const em = extractGitHubRepoKey(er.url);
                    return em !== null && em.repoKey === incomingGh.repoKey;
                  });
                  if (matchRow) {
                    const matchMeta = extractGitHubRepoKey(matchRow.url);
                    const winningFetchedAt =
                      parseCrawlTimestampMs(s.fetchedAt) > parseCrawlTimestampMs(matchRow.fetched_at)
                        ? s.fetchedAt
                        : (matchRow.fetched_at ?? s.fetchedAt);
                    const incomingWins =
                      matchMeta !== null &&
                      compareGitHubSourcePriority(
                        {
                          installable: isInstallableGitHubUrl(platLower, s.url),
                          meta: incomingGh,
                          fetchedAt: s.fetchedAt,
                          downloads: s.downloads,
                          id: Number.MAX_SAFE_INTEGER,
                        },
                        {
                          installable: isInstallableGitHubUrl(platLower, matchRow.url),
                          meta: matchMeta,
                          fetchedAt: matchRow.fetched_at ?? "",
                          downloads: matchRow.downloads,
                          id: matchRow.id,
                        },
                      ) < 0;
                    if (incomingWins) {
                      upgradeSourceById.run(
                        s.url,
                        s.rawId,
                        s.downloads,
                        s.stars,
                        s.stars,
                        s.stars,
                        winningFetchedAt,
                        matchRow.id,
                      );
                    } else {
                      updSrcStatsById.run(
                        s.downloads,
                        s.stars,
                        s.stars,
                        s.stars,
                        winningFetchedAt,
                        matchRow.id,
                      );
                    }
                    mergedExisting = true;
                  }
                }
              }
              if (!mergedExisting) {
                insRefreshSrc.run(
                  m.objectId,
                  b.matchedVersionId,
                  s.platform,
                  insertUrl,
                  s.rawId,
                  s.author,
                  s.downloads,
                  s.stars,
                  s.license,
                  s.fetchedAt,
                );
              }
            }
          }
        }
        for (const sid of m.objLegacySkillIds) {
          insRefreshAlias.run(sid, m.objectId, m.primaryMatchedVersionId);
        }
        const curSrcRows = selSrcsForStars.all(m.objectId) as {
          platform: string;
          url: string;
          stars: number | null;
        }[];
        const syncedStars = computeObjectStars(curSrcRows);
        const syncedSrcCount = (cntRefreshSrc.get(m.objectId) as { c: number }).c;
        updObjStats.run(m.downloads, m.installs, Math.max(syncedStars, 0), syncedSrcCount, m.objectId);
        if (m.repairedName) {
          const cleanRepaired = sanitizeCardText(m.repairedName, MAX_OBJECT_NAME_CHARS);
          updObjName.run(cleanRepaired, m.objectId);
          if (info) {
            let caps: string[] = [];
            let creds: { envVar?: string | null }[] = [];
            let cfgVars: string[] = [];
            try {
              const p = JSON.parse(info.capabilities) as unknown;
              if (Array.isArray(p)) caps = p.filter((x): x is string => typeof x === "string");
            } catch {
            }
            try {
              const p = JSON.parse(info.credentials) as unknown;
              if (Array.isArray(p)) creds = p as { envVar?: string | null }[];
            } catch {
            }
            try {
              const p = JSON.parse(info.config_env_vars) as unknown;
              if (Array.isArray(p)) cfgVars = p.filter((x): x is string => typeof x === "string");
            } catch {
            }
            const envVars = [
              ...new Set([
                ...creds.map((c) => c.envVar).filter((x): x is string => Boolean(x)),
                ...filterUserFacingConfigEnvVars(cfgVars),
              ]),
            ];
            let dataProviders: string[] = [];
            try {
              const p = JSON.parse(info.data_providers) as unknown;
              if (Array.isArray(p)) dataProviders = p.filter((x): x is string => typeof x === "string");
            } catch {
            }
            upsertV4FtsRow(db, {
              objectId: m.objectId,
              name: cleanRepaired,
              summary: info.summary,
              capabilities: caps,
              expectedInput: info.expected_input,
              envVars,
              dataProviders,
              skillMd: info.skill_md,
            });
          }
        }
        refreshedMetadata += 1;
      }
      if (directVersionEscalations.size > 0) {
        const selDirectVerSec = db.prepare(
          "SELECT security_status, security_note, warnings FROM object_versions WHERE version_id = ?",
        );
        const updDirectVerSec = db.prepare(
          "UPDATE object_versions SET security_status = ?, security_note = ?, warnings = ? WHERE version_id = ?",
        );
        for (const [verId, evList] of directVersionEscalations) {
          const merged = mergePreStripEvidences(evList);
          if (!merged) continue;
          const row = selDirectVerSec.get(verId) as
            | { security_status: string; security_note: string; warnings: string }
            | undefined;
          if (!row) continue;
          const prevSec = parseV4SecurityStatus(row.security_status);
          if (!preStripEscalates(merged, prevSec)) continue;
          const nextSec: V4SecurityStatus =
            merged.status === "suspicious" ? "suspicious" : maxV4SecurityStatus(prevSec, "uninspected");
          const nextNote =
            nextSec === "suspicious"
              ? row.security_note.trim() || formatPreStripSuspiciousNote(merged)
              : row.security_note;
          const nextWarnings = mergeJsonWarnings(
            row.warnings,
            merged.status === "incomplete" || Boolean(merged.incompleteReason)
              ? ["incomplete_pre_strip_inspection"]
              : [],
          );
          updDirectVerSec.run(nextSec, nextNote, nextWarnings, verId);
          knownSecurityByVerId.set(verId, nextSec);
        }
      }
      clearSearchWarmupStamp(db);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      db.close();
      throw err;
    }
  }

  const interfacesBeforeSnapshot = snapshotInterfacesState(db);
  let ifaceIndex: InterfaceCandidateIndex | null = null;
  let interfaceCatalogCount = 0;
  let interfaceCatalogChanged = false;
  const explicitInterfacesConfig = process.env.INTERFACES_CONFIG_PATH?.trim();
  if (explicitInterfacesConfig && fs.existsSync(explicitInterfacesConfig)) {
    const bundle = loadCachedInterfacesBundle(explicitInterfacesConfig);
    const storedStamp = (
      db.prepare("SELECT value FROM meta WHERE key = 'interfaces_catalog_stamp'").get() as { value?: string } | undefined
    )?.value;
    const existingCount = (db.prepare("SELECT count(*) AS c FROM interfaces").get() as { c: number }).c;
    if (storedStamp !== bundle.stamp || existingCount < bundle.normalized.length) {
      interfaceCatalogChanged = true;
      db.exec("BEGIN IMMEDIATE");
      try {
        syncInterfacesCatalogToDb(db, bundle.normalized, {
          generatedAt: bundle.config.generated_at,
          pruneRemoved: false,
        });
        const startupRollup = recomputeSkillDependenciesInDb(db);
        if (startupRollup.providersUpdated > 0 || startupRollup.credentialsUpdated > 0) {
          const primRows = db
            .prepare(
              `SELECT o.object_id, o.name, o.summary, v.capabilities, v.expected_input,
                      v.credentials, v.config_env_vars, v.data_providers, v.skill_md
               FROM objects o
               JOIN object_versions v ON v.version_id = o.primary_version_id
               WHERE EXISTS (SELECT 1 FROM object_version_interfaces l WHERE l.version_id = v.version_id)`,
            )
            .all() as {
            object_id: string;
            name: string;
            summary: string;
            capabilities: string;
            expected_input: string;
            credentials: string;
            config_env_vars: string;
            data_providers: string;
            skill_md: string;
          }[];
          for (const r of primRows) {
            const envVars = [
              ...new Set([
                ...parseV4Credentials(r.credentials)
                  .map((c) => c.envVar)
                  .filter((x): x is string => Boolean(x)),
                ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
              ]),
            ];
            upsertV4FtsRow(db, {
              objectId: r.object_id,
              name: r.name,
              summary: r.summary,
              capabilities: parseStringArray(r.capabilities),
              expectedInput: r.expected_input,
              envVars,
              dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
              skillMd: r.skill_md,
            });
          }
        }
        const ifaceChecks = auditInterfaceCatalogDb(db);
        const badChecks = ifaceChecks.filter((c) => c.severity === "error" && c.count > 0);
        if (badChecks.length > 0) {
          throw new Error(
            `Interface catalog audit failed: ${badChecks.map((c) => `${c.id}=${c.count}`).join(", ")}`,
          );
        }
        db.prepare("INSERT OR REPLACE INTO meta VALUES ('interfaces_catalog_stamp', ?)").run(bundle.stamp);
        clearSearchWarmupStamp(db);
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
        }
        throw err;
      }
    }
    ifaceIndex = bundle.index;
    interfaceCatalogCount = bundle.normalized.length;
  } else {
    const dbEntries = loadInterfaceCatalogEntriesFromDb(db);
    if (dbEntries.length > 0) {
      ifaceIndex = buildInterfaceCandidateIndex(dbEntries);
      interfaceCatalogCount = dbEntries.length;
    }
  }
  if (interfaceCatalogCount > 0) {
    const geminiKeyForInterfaces = process.env.GEMINI_API_KEY?.trim();
    if (geminiKeyForInterfaces && countInterfacesNeedingEmbedding(db) > 0) {
      try {
        const ifaceEmbedClient = new GeminiV3Client({ apiKey: geminiKeyForInterfaces, timeoutMs: 45_000 });
        const embStats = await embedInterfacesInDb(db, ifaceEmbedClient);
        if (embStats.embedded > 0) {
          console.log(`[daily-v4] Embedded ${embStats.embedded}/${embStats.total} data interfaces via gemini-embedding-2.`);
        }
      } catch (err) {
        console.warn(
          `[daily-v4] Data interface embedding skipped due to error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  if (candidates.length === 0) {
    let pendingLinkedThisRun = 0;
    let pendingLiveTradingConflicts = 0;
    let pendingMarketConflicts = 0;
    try {
      const pendingRelink = drainPendingInterfaceRelinks(db);
      if (pendingRelink.attemptedIds.length > 0 && pendingRelink.linksInserted > 0) {
        pendingLinkedThisRun += pendingRelink.linksInserted;
        pendingLiveTradingConflicts += pendingRelink.rollup.liveTradingConflicts;
        pendingMarketConflicts += pendingRelink.rollup.marketConflicts;
        if (pendingRelink.mutatedVersions > 0) {
          interfaceCatalogChanged = true;
        }
        console.log(
          `[daily-v4] Retried pending interface relink (${pendingRelink.attemptedIds.join(",")}): linkedVersions=${pendingRelink.linkedVersions}, linksInserted=${pendingRelink.linksInserted}, mutatedVersions=${pendingRelink.mutatedVersions}`,
        );
      }
    } catch (err) {
      console.warn(
        `[daily-v4] Pending interface relink retry deferred due to error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    recomputeLinkedSkillCounts(db);
    if (interfaceCatalogChanged) {
      invalidateSearchWarmupSnapshot(db, dbPath);
    }
    const integrityRepair = repairV3Sources(db);
    const staticReconcile = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
    if (staticReconcile.updated > 0) db.exec("ANALYZE");
    const integrityAudit = auditV3Db(db);
    const interfacesDelta = diffInterfacesState(interfacesBeforeSnapshot, snapshotInterfacesState(db));
    console.log(formatInterfaceDeltaLogLine(interfacesDelta));
    const corpusAfter = countVisibleV4Objects(db);
    const rawCorpusAfter = (db.prepare("SELECT count(*) as c FROM objects").get() as { c: number }).c;
    const hiddenCount = Math.max(0, rawCorpusAfter - corpusAfter);
    const nowIso = new Date().toISOString();
    const reportId = nowIso.replace(/[:.]/g, "-");
    db.prepare("INSERT OR REPLACE INTO update_reports VALUES (?, ?, ?)").run(
      reportId,
      nowIso,
      JSON.stringify({
        date: nowIso.slice(0, 10),
        runAt: nowIso,
        generatedAt: nowIso,
        pipeline: "daily-refresh-v4",
        promptVersion: SINGLE_PASS_SEMANTICS_VERSION,
        corpusBefore,
        corpusAfter,
        rawCorpusAfter,
        hiddenCount,
        netDelta: corpusAfter - corpusBefore,
        integrity: {
          ok: integrityAudit.ok,
          errorCount: integrityAudit.errorCount,
          warnCount: integrityAudit.warnCount,
          repaired: integrityRepair,
          staticReconcile,
        },
        interfaces: {
          catalogCount: interfacesDelta.afterCount,
          linkedThisRun: pendingLinkedThisRun,
          liveTradingConflicts: pendingLiveTradingConflicts,
          marketConflicts: pendingMarketConflicts,
          delta: interfacesDelta,
          autoDiscovered: [],
          autoRejected: [],
          unmatchedTop: [],
        },
        classifiedNew: 0,
        newCount: 0,
        updatedCount: 0,
        addedCount: 0,
        deletedCount: 0,
        removedRealCount: 0,
        churnedCount: 0,
        deploy: "local-only",
        stages: {
          crawl: opts.skipCrawl ? "skipped" : "ok",
          extract: "noop",
          gcs: "noop",
          index: "ok",
          audit: integrityAudit.ok ? "ok" : "warn",
        },
        added: [],
        deleted: [],
        summary: {
          evaluated: 0,
          admitted: 0,
          attachedAsVersion: 0,
          purged: 0,
          skippedKnown,
          refreshedMetadata,
          skippedExcluded,
          inputTokens: 0,
          outputTokens: 0,
          embedCalls: 0,
        },
      }),
    );
    db.exec("INSERT INTO objects_fts(objects_fts) VALUES('optimize')");
    invalidateSearchWarmupSnapshot(db, dbPath);
    await writeSearchWarmupSnapshot(db, dbPath);
    db.close();
    return {
      evaluated: 0,
      admitted: 0,
      attachedAsVersion: 0,
      purged: 0,
      skippedKnown,
      refreshedMetadata,
      skippedExcluded,
      uploadedZips: [],
      deletedLocalZips: 0,
      reportId,
    };
  }

  const llmCfg = resolveOfflineLlmConfig(opts.provider);
  const client = new GeminiV3Client({
    apiKey: llmCfg.geminiApiKey,
    summaryModel: llmCfg.provider === "gemini" ? llmCfg.model : DEFAULT_GEMINI_SINGLE_PASS_MODEL,
    timeoutMs: 90_000,
  });
  const nowIso = new Date().toISOString();
  const batchSize = Math.max(1, parseInt(process.env.REFRESH_BATCH_SIZE ?? "100", 10) || 100);
  const extractConcurrency = Math.max(
    1,
    Math.min(6, parseInt(process.env.REFRESH_DECIDE_CONCURRENCY ?? "4", 10) || 4),
  );
  const totalBatches = Math.ceil(candidates.length / batchSize);

  const upsertObj = db.prepare(`
    INSERT INTO objects (
      object_id, name, author, summary, language, primary_version_id,
      downloads, installs, stars, source_count, version_count, first_seen, last_updated, embedding
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(object_id) DO UPDATE SET
      name = excluded.name,
      author = excluded.author,
      summary = excluded.summary,
      language = excluded.language,
      primary_version_id = excluded.primary_version_id,
      downloads = MAX(objects.downloads, excluded.downloads),
      installs = MAX(objects.installs, excluded.installs),
      stars = MAX(objects.stars, excluded.stars),
      source_count = excluded.source_count,
      version_count = excluded.version_count,
      last_updated = excluded.last_updated,
      embedding = excluded.embedding
  `);

  const upsertVer = db.prepare(`
    INSERT INTO object_versions (
      version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
      entry_path, root_dir, zip_key, package_sha256, clean_package_sha256, skill_md, file_tree,
      markets, asset_classes, investment_philosophy, expected_input, expected_output, capabilities, limitations,
      execution_mode, data_input, analysis_scope, package_source, scripts_count, has_manifest,
      security_status, security_note, implementation_quality, doc_code_drift_note, mutation_scope, live_trading, warnings,
      access_tier, credentials, config_env_vars, script_runtimes, package_dependencies, external_dependencies,
      data_providers, outbound_hosts, quick_start_hints, pipeline_meta
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?
    )
    ON CONFLICT(version_id) DO UPDATE SET
      object_id = excluded.object_id,
      skill_id = excluded.skill_id,
      version_label = excluded.version_label,
      published_at = excluded.published_at,
      is_primary = CASE WHEN excluded.is_primary = 1 THEN 1 ELSE object_versions.is_primary END,
      downloads = MAX(object_versions.downloads, excluded.downloads),
      entry_path = excluded.entry_path,
      root_dir = excluded.root_dir,
      zip_key = COALESCE(excluded.zip_key, object_versions.zip_key),
      package_sha256 = COALESCE(excluded.package_sha256, object_versions.package_sha256),
      clean_package_sha256 = COALESCE(excluded.clean_package_sha256, object_versions.clean_package_sha256),
      skill_md = excluded.skill_md,
      file_tree = excluded.file_tree,
      markets = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.markets ELSE excluded.markets END,
      asset_classes = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.asset_classes ELSE excluded.asset_classes END,
      investment_philosophy = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.investment_philosophy ELSE excluded.investment_philosophy END,
      expected_input = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.expected_input ELSE excluded.expected_input END,
      expected_output = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.expected_output ELSE excluded.expected_output END,
      capabilities = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.capabilities ELSE excluded.capabilities END,
      limitations = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.limitations ELSE excluded.limitations END,
      execution_mode = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.execution_mode ELSE excluded.execution_mode END,
      data_input = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.data_input ELSE excluded.data_input END,
      analysis_scope = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.analysis_scope ELSE excluded.analysis_scope END,
      package_source = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.package_source ELSE excluded.package_source END,
      scripts_count = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.scripts_count ELSE excluded.scripts_count END,
      has_manifest = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.has_manifest ELSE excluded.has_manifest END,
      security_status = CASE
        WHEN object_versions.security_status = 'suspicious' AND (excluded.clean_package_sha256 IS NULL OR object_versions.clean_package_sha256 IS NULL OR object_versions.clean_package_sha256 = excluded.clean_package_sha256) THEN 'suspicious'
        WHEN excluded.security_status = 'suspicious' THEN 'suspicious'
        WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.security_status
        ELSE excluded.security_status
      END,
      security_note = CASE
        WHEN object_versions.security_status = 'suspicious' AND (excluded.clean_package_sha256 IS NULL OR object_versions.clean_package_sha256 IS NULL OR object_versions.clean_package_sha256 = excluded.clean_package_sha256) THEN CASE WHEN trim(object_versions.security_note) != '' THEN object_versions.security_note ELSE excluded.security_note END
        WHEN excluded.security_status = 'suspicious' THEN CASE WHEN trim(excluded.security_note) != '' THEN excluded.security_note ELSE object_versions.security_note END
        WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.security_note
        ELSE excluded.security_note
      END,
      implementation_quality = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.implementation_quality ELSE excluded.implementation_quality END,
      doc_code_drift_note = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.doc_code_drift_note ELSE excluded.doc_code_drift_note END,
      mutation_scope = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.mutation_scope ELSE excluded.mutation_scope END,
      live_trading = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.live_trading ELSE excluded.live_trading END,
      warnings = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.warnings ELSE excluded.warnings END,
      access_tier = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.access_tier ELSE excluded.access_tier END,
      credentials = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.credentials ELSE excluded.credentials END,
      config_env_vars = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.config_env_vars ELSE excluded.config_env_vars END,
      script_runtimes = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.script_runtimes ELSE excluded.script_runtimes END,
      package_dependencies = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.package_dependencies ELSE excluded.package_dependencies END,
      external_dependencies = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.external_dependencies ELSE excluded.external_dependencies END,
      data_providers = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.data_providers ELSE excluded.data_providers END,
      outbound_hosts = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.outbound_hosts ELSE excluded.outbound_hosts END,
      quick_start_hints = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.quick_start_hints ELSE excluded.quick_start_hints END,
      pipeline_meta = CASE WHEN (excluded.pipeline_meta = '{}' OR excluded.pipeline_meta = '') AND object_versions.pipeline_meta != '{}' THEN object_versions.pipeline_meta ELSE excluded.pipeline_meta END
  `);

  const insAlias = db.prepare(
    "INSERT OR IGNORE INTO skill_aliases (skill_id, object_id, version_id) VALUES (?, ?, ?)",
  );

  const insSrc = db.prepare(`
    INSERT INTO object_sources (
      object_id, version_id, platform, url, raw_id, author, downloads, stars, license, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const resetPrimaryVer = db.prepare("UPDATE object_versions SET is_primary = 0 WHERE object_id = ?");
  const selVerSecurity = db.prepare(
    "SELECT security_status, security_note, warnings, clean_package_sha256 FROM object_versions WHERE version_id = ?",
  );
  const selObjSources = db.prepare(
    "SELECT id, version_id, platform, url, raw_id, downloads, stars, fetched_at FROM object_sources WHERE object_id = ?",
  );
  const updExistingSrcStats = db.prepare(
    `UPDATE object_sources
     SET downloads = MAX(downloads, ?),
         stars = CASE WHEN ? IS NULL THEN stars WHEN stars IS NULL THEN ? ELSE MAX(stars, ?) END,
         fetched_at = ?
     WHERE id = ?`,
  );
  const upgradeExistingSkillHubSrc = db.prepare(
    `UPDATE object_sources
     SET url = ?,
         raw_id = ?,
         downloads = MAX(downloads, ?),
         stars = CASE WHEN ? IS NULL THEN stars WHEN stars IS NULL THEN ? ELSE MAX(stars, ?) END,
         fetched_at = ?
     WHERE id = ?`,
  );
  const cntVerStmt = db.prepare("SELECT count(*) AS c FROM object_versions WHERE object_id = ?");
  const cntSrcStmt = db.prepare(
    "SELECT count(DISTINCT lower(platform) || '|' || url) AS c FROM object_sources WHERE object_id = ?",
  );
  const updObjCounts = db.prepare("UPDATE objects SET version_count = ?, source_count = ?, stars = ? WHERE object_id = ?");
  const insExcluded = db.prepare(
    `INSERT INTO excluded_fingerprints (
      fingerprint, object_id, skill_id, name, source_url, reason,
      is_investment_prob, is_substantive_prob, excluded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(fingerprint) DO UPDATE SET
      object_id = excluded.object_id,
      skill_id = excluded.skill_id,
      name = excluded.name,
      source_url = excluded.source_url,
      reason = excluded.reason,
      is_investment_prob = excluded.is_investment_prob,
      is_substantive_prob = excluded.is_substantive_prob,
      excluded_at = excluded.excluded_at
    WHERE (lower(excluded.reason) LIKE '%takedown%'
      OR lower(excluded.reason) LIKE '%opt-out%')
      OR (lower(excluded_fingerprints.reason) NOT LIKE '%takedown%'
      AND lower(excluded_fingerprints.reason) NOT LIKE '%opt-out%')`,
  );

  const referencedZipRealpaths = new Set<string>();
  for (const row of db
    .prepare("SELECT DISTINCT zip_key FROM object_versions WHERE zip_key IS NOT NULL")
    .all() as { zip_key: string }[]) {
    const resolved = resolvePackageZipFile(row.zip_key, pkgDir);
    if (resolved) referencedZipRealpaths.add(resolved);
  }
  const bucket = getGcsBucketName();
  const uploadedZips: string[] = [];
  const uploadedZipSet = new Set<string>();
  const verifiedVersionZipKeys = new Set<string>();
  const candidatePurgeZips = new Set<string>();
  const allAddedEntries: { name: string; source: string; assetClass: string | null; updated: boolean }[] = [];
  let totalEvaluated = 0;
  let totalAdmitted = 0;
  let totalPurged = 0;
  let attachedAsVersion = 0;
  let totalRetryLater = 0;
  let totalDeferredBackoff = 0;
  let deferredDeletedLocalZips = 0;
  const MISSING_ARCHIVE_META_KEY = "missing_archive_retries";
  const MISSING_ARCHIVE_BACKOFF_THRESHOLD = 3;
  const MISSING_ARCHIVE_RECHECK_MS = 7 * 86_400_000;
  const MISSING_ARCHIVE_MAX_AGE_MS = 90 * 86_400_000;
  const missingArchiveRetries = new Map<string, { count: number; lastAt: string }>();
  const runNowMs = Date.now();
  const runNowIso = new Date(runNowMs).toISOString();
  try {
    const rawRetryMeta = db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(MISSING_ARCHIVE_META_KEY) as { value?: string } | undefined;
    if (rawRetryMeta?.value) {
      const parsed = JSON.parse(rawRetryMeta.value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [oid, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (!oid || !val || typeof val !== "object" || Array.isArray(val)) continue;
          const cnt = (val as { count?: unknown }).count;
          const lastAt = (val as { lastAt?: unknown }).lastAt;
          const lastMs = typeof lastAt === "string" ? Date.parse(lastAt) : Number.NaN;
          if (
            typeof cnt === "number" &&
            Number.isInteger(cnt) &&
            cnt > 0 &&
            cnt < 1_000_000 &&
            typeof lastAt === "string" &&
            Number.isFinite(lastMs) &&
            runNowMs - lastMs <= MISSING_ARCHIVE_MAX_AGE_MS &&
            lastMs <= runNowMs + 86_400_000
          ) {
            missingArchiveRetries.set(oid, { count: cnt, lastAt });
          }
        }
      }
    }
  } catch {
  }
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let linkedInterfacesThisRun = 0;
  let liveTradingConflictsThisRun = 0;
  let marketConflictsThisRun = 0;
  const unmatchedInterfaceCounts = new Map<string, number>();

  const delVerIfaces = db.prepare("DELETE FROM object_version_interfaces WHERE version_id = ?");
  const insVerIface = db.prepare(
    `INSERT OR REPLACE INTO object_version_interfaces (version_id, interface_id, requirement, observed_version)
     VALUES (?, ?, ?, ?)`,
  );

  interface ExtractedCandidate {
    c: Candidate;
    extracted: ReturnType<typeof normalizeSinglePassResult>;
    staticFacts: ReturnType<typeof extractStaticFacts>["staticFacts"];
    rolledDataProviders: string[];
    analysisScope: SkillCardAnalysisScope;
    warnings: string[];
    mergedConfigEnvVars: string[];
    envVarsForSearch: string[];
    effectiveProvider: string;
    effectiveModel: string;
    packMode: string;
    rawTotalBytes: number;
    packedBytes: number;
    omittedScriptsCount: number;
    omittedDocsCount: number;
    hasInspectedScripts: boolean;
    targetObjectId: string;
    isCrossPlatformMerge: boolean;
    decisionNewerHint?: "a_newer" | "b_newer" | "same_or_unclear";
    secondaryPreStripByVerId: Map<string, PreStripSecurityEvidence>;
  }

  for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
    const batch = candidates.slice(batchIdx * batchSize, (batchIdx + 1) * batchSize);
    const batchAdmitted: ExtractedCandidate[] = [];
    const batchPurged: { c: Candidate; reason: string; invProb: number | null; subProb: number | null }[] = [];
    let batchRetryLater = 0;
    let batchDeferredBackoff = 0;

    await mapWithConcurrency(batch, extractConcurrency, async (c) => {
      const pv = c.primaryVer;
      const hasMdEntry = Boolean(pv.ext.entryPath && /\.md(?:own)?$/i.test(pv.ext.entryPath));
      const entryIsRawCode = Boolean(pv.ext.entryPath && RAW_CODE_EXT_RE.test(pv.ext.entryPath));
      const allSourcesRawCode =
        pv.skill.provenance.sources.length > 0 &&
        pv.skill.provenance.sources.every((s) => {
          try {
            return RAW_CODE_EXT_RE.test(new URL(s.url).pathname);
          } catch {
            return RAW_CODE_EXT_RE.test(s.url);
          }
        });
      if (entryIsRawCode || (!hasMdEntry && allSourcesRawCode)) {
        batchPurged.push({ c, reason: "non_markdown_source_code_file", invProb: 0, subProb: 0 });
        return;
      }

      const localZip = resolvePackageZipFile(pv.ext.zipPath, pkgDir);
      let rawEntries = null;
      let preStripEvidence = null;
      if (localZip) {
        try {
          const audit = readPackageAuditFromZip(localZip, pv.skill.package?.rootDir ?? "");
          rawEntries = audit.textEntries;
          preStripEvidence = audit.preStripEvidence;
        } catch {
          rawEntries = null;
          preStripEvidence = null;
        }
      }
      if (!rawEntries || rawEntries.length === 0) {
        if (localZip && fs.existsSync(localZip) && !referencedZipRealpaths.has(localZip)) {
          try {
            fs.unlinkSync(localZip);
            deferredDeletedLocalZips += 1;
          } catch {
          }
        }
        const prevMiss = missingArchiveRetries.get(c.obj.objectId);
        const nextCount = (prevMiss?.count ?? 0) + 1;
        const prevMs = prevMiss ? Date.parse(prevMiss.lastAt) : 0;
        const shouldLogBackoff = !Number.isFinite(prevMs) || runNowMs - prevMs >= MISSING_ARCHIVE_RECHECK_MS;
        missingArchiveRetries.set(c.obj.objectId, {
          count: nextCount,
          lastAt:
            nextCount >= MISSING_ARCHIVE_BACKOFF_THRESHOLD && !shouldLogBackoff && prevMiss
              ? prevMiss.lastAt
              : runNowIso,
        });
        if (nextCount >= MISSING_ARCHIVE_BACKOFF_THRESHOLD) {
          batchDeferredBackoff += 1;
          if (shouldLogBackoff) {
            console.warn(
              `[daily-v4] Deferring "${c.obj.name}" (${c.obj.objectId}, attempt #${nextCount}, weekly backoff): package archive missing or unreadable`,
            );
          }
        } else {
          console.warn(
            `[daily-v4] Deferring "${c.obj.name}" (${c.obj.objectId}, attempt #${nextCount}): package archive missing or unreadable; will retry next run`,
          );
          batchRetryLater += 1;
        }
        return;
      }
      if (
        !localZip ||
        !verifyPackageZipIntegrity(localZip, {
          rootDir: pv.skill.package?.rootDir ?? "",
          entryPath: pv.ext.entryPath,
          packageSha256: pv.packageSha256,
          cleanPackageSha256: pv.cleanPackageSha256,
          skillMdSha256: pv.skillMdSha256,
        })
      ) {
        console.warn(`[daily-v4] Deferring "${c.obj.name}" (${c.obj.objectId}): package archive failed integrity check; will retry next run`);
        batchRetryLater += 1;
        return;
      }
      const zipEntries = rawEntries;

      if (pv.ext.skillMd.trim().length < 80) {
        batchPurged.push({ c, reason: "empty-or-tiny-skill-md", invProb: null, subProb: null });
        return;
      }
      const scriptFileCount = countScriptsInFiles(pv.ext.files);
      if (
        pv.ext.packageCompleteness === "complete" &&
        scriptFileCount === 0 &&
        isPureMcpServerWrapper(c.obj.name, pv.ext.skillMd, 0)
      ) {
        batchPurged.push({ c, reason: "pure-mcp-server-wrapper", invProb: null, subProb: null });
        return;
      }

      const secondaryPreStripByVerId = new Map<string, PreStripSecurityEvidence>();
      const sameHashSiblingPreStrips: PreStripSecurityEvidence[] = [];
      const extraPrimaryBoundPreStrip = scanBoundArchivesPreStrip(
        pv.boundPackages,
        pkgDir,
        {
          resolvedZip: localZip,
          rootDir: pv.skill.package?.rootDir ?? "",
        },
        preStripCache,
      );
      if (extraPrimaryBoundPreStrip) {
        sameHashSiblingPreStrips.push(extraPrimaryBoundPreStrip);
      }
      for (const v of c.versions) {
        if (v === pv) continue;
        const sev = scanBoundArchivesPreStrip(v.boundPackages, pkgDir, null, preStripCache);
        if (!sev) continue;
        secondaryPreStripByVerId.set(v.versionId, sev);
        if (
          pv.cleanPackageSha256 &&
          v.cleanPackageSha256 &&
          v.cleanPackageSha256 === pv.cleanPackageSha256
        ) {
          sameHashSiblingPreStrips.push(sev);
        }
      }

      const mergedPrimaryPreStrip = mergePreStripEvidences([
        preStripEvidence,
        ...sameHashSiblingPreStrips,
      ]);

      const effectivePreStripEvidence =
        mergedPrimaryPreStrip &&
        pv.ext.packageCompleteness !== "complete" &&
        mergedPrimaryPreStrip.status === "completed"
          ? {
              ...mergedPrimaryPreStrip,
              status: "incomplete" as const,
              incompleteReason:
                pv.skill.package?.incompleteReason ?? `package_${pv.ext.packageCompleteness}`,
            }
          : mergedPrimaryPreStrip;

      const detLang = detectSkillLanguage(c.obj.name, pv.ext.skillMd);
      const { staticFacts, promptContext } = extractStaticFacts({
        name: c.obj.name,
        language: detLang,
        skillMd: pv.ext.skillMd,
        entryPath: pv.ext.entryPath,
        zipEntries,
        fileTreeJson: JSON.stringify(pv.ext.files),
        preStripEvidence: effectivePreStripEvidence,
      });

      const packed = packFullPackageForLlm({
        skillMd: pv.ext.skillMd,
        entryPath: pv.ext.entryPath,
        zipEntries,
        securitySnippets: promptContext.securitySnippets ?? [],
        securityEvidenceFiles: promptContext.securityEvidenceFiles ?? [],
      });

      const candidateInterfaces = ifaceIndex
        ? recallInterfaceCandidates(ifaceIndex, {
            outboundHosts: staticFacts.codeDomains,
            configEnvVars: staticFacts.configEnvVars,
            credentialEnvVars: staticFacts.envEvidence.map((e) => e.envVar),
            pipPackages: staticFacts.pip,
            npmPackages: staticFacts.npm,
            mcpNames: staticFacts.externalDependencies.mcps,
            skillMd: pv.ext.skillMd,
          })
        : [];

      const userPayload = buildSinglePassUserPayload({
        name: c.obj.name,
        staticFacts,
        promptContext,
        packed,
        candidateInterfaces,
      });

      try {
        let callRes;
        let effectiveProvider: string = llmCfg.provider;
        let effectiveModel: string = llmCfg.model;
        if (llmCfg.provider === "glm") {
          try {
            callRes = await callSinglePassAnthropicCompatible({
              baseUrl: llmCfg.glmBaseUrl,
              apiKey: llmCfg.glmApiKey,
              model: llmCfg.model,
              userPayload,
            });
          } catch (err) {
            if (isModeration1301Error(err) && llmCfg.geminiApiKey) {
              console.warn(`[daily-v4] GLM code 1301 block on "${c.obj.name}" (${c.obj.objectId}); falling back to gemini`);
              callRes = await callSinglePassGemini({ client, userPayload });
              effectiveProvider = "gemini-1301-fallback";
              effectiveModel = DEFAULT_GEMINI_SINGLE_PASS_MODEL;
            } else {
              throw err;
            }
          }
        } else {
          callRes = await callSinglePassGemini({ client, userPayload });
        }
        totalInputTokens += callRes.inputTokens;
        totalOutputTokens += callRes.outputTokens;

        const fallbackSummary = pv.skill.classification?.aiSummary || pv.skill.description || "";
        const presentedCandidateIds = new Set(candidateInterfaces.map((ci) => ci.interfaceId));
        const extracted = normalizeSinglePassResult({
          raw: callRes.raw,
          name: c.obj.name,
          skillMd: pv.ext.skillMd,
          fallbackSummary,
          staticFacts,
          promptContext,
          packed,
          validInterfaceIds: presentedCandidateIds,
        });

        if (!extracted.isInvestment || !extracted.isSubstantive) {
          batchPurged.push({
            c,
            reason: !extracted.isInvestment ? "non-investment" : "non-substantive",
            invProb: extracted.isInvestment ? 1 : 0,
            subProb: extracted.isSubstantive ? 1 : 0,
          });
          return;
        }

        const omittedScriptsCount = packed.omittedScriptsCount ?? 0;
        const omittedDocsCount = packed.omittedDocsCount ?? 0;
        const hasInspectedScripts =
          staticFacts.scriptsCount > 0 &&
          staticFacts.packageSource === "zip" &&
          !staticFacts.staticWarnings.includes("oversized_or_unextracted_scripts") &&
          omittedScriptsCount === 0;
        const analysisScope: SkillCardAnalysisScope =
          staticFacts.scriptsCount === 0
            ? "doc_only"
            : hasInspectedScripts
              ? "static_and_ai"
              : "static_scripts_only";
        const baseWarnings = [
          ...new Set<string>([
            ...staticFacts.staticWarnings,
            ...(omittedScriptsCount > 0 ? ["oversized_or_unextracted_scripts"] : []),
            ...(omittedDocsCount > 0 ? ["oversized_or_unextracted_docs"] : []),
          ]),
        ].sort();

        for (const u of extracted.unmatchedInterfaces) {
          const uk = sanitizeUnmatchedInterfaceLabel(u).toLowerCase();
          if (uk) unmatchedInterfaceCounts.set(uk, (unmatchedInterfaceCounts.get(uk) ?? 0) + 1);
        }

        let rolledDataProviders = [...staticFacts.dataProviders];
        let warnings = baseWarnings;
        if (ifaceIndex && extracted.linkedInterfaces.length > 0) {
          linkedInterfacesThisRun += extracted.linkedInterfaces.length;
          const rolled = applyInterfaceDependencyRollup({
            executionMode: extracted.executionMode,
            dataInput: extracted.dataInput,
            accessTier: extracted.accessTier,
            markets: extracted.markets,
            liveTrading: extracted.liveTrading,
            dataProviders: staticFacts.dataProviders,
            credentials: extracted.credentials,
            warnings: baseWarnings,
            hasSkillPaywallGate: Boolean(staticFacts.hasPaywallGate),
            links: extracted.linkedInterfaces,
            catalogById: ifaceIndex.byId,
          });
          extracted.accessTier = rolled.accessTier;
          extracted.markets = rolled.markets;
          extracted.liveTrading = rolled.liveTrading as typeof extracted.liveTrading;
          extracted.credentials = rolled.credentials as typeof extracted.credentials;
          rolledDataProviders = rolled.dataProviders;
          warnings = rolled.warnings;
          if (rolled.liveTradingConflict) liveTradingConflictsThisRun += 1;
          if (rolled.marketConflict) marketConflictsThisRun += 1;
        }

        const mergedConfigEnvVars = filterUserFacingConfigEnvVars([
          ...staticFacts.configEnvVars,
          ...extracted.extraConfigEnvVars,
        ]);
        const envVarsForSearch = [
          ...new Set([
            ...extracted.credentials.map((cr) => cr.envVar).filter((x): x is string => Boolean(x)),
            ...mergedConfigEnvVars,
          ]),
        ];

        batchAdmitted.push({
          c,
          extracted,
          staticFacts,
          rolledDataProviders,
          analysisScope,
          warnings,
          mergedConfigEnvVars,
          envVarsForSearch,
          effectiveProvider,
          effectiveModel,
          packMode: packed.mode,
          rawTotalBytes: packed.rawTotalBytes,
          packedBytes: packed.packedBytes,
          omittedScriptsCount,
          omittedDocsCount,
          hasInspectedScripts,
          targetObjectId: c.deterministicTargetId ?? c.obj.objectId,
          isCrossPlatformMerge: c.deterministicTargetId !== null,
          secondaryPreStripByVerId,
        });
      } catch (err) {
        if (isGeminiSafetyBlock(err)) {
          console.warn(`[daily-v4] Safety-blocked candidate "${c.obj.name}" (${c.obj.objectId}) -> excluded`);
          batchPurged.push({ c, reason: "gemini-prohibited-content", invProb: null, subProb: null });
        } else {
          batchRetryLater += 1;
          console.warn(
            `[daily-v4] Deferring "${c.obj.name}" after extraction error (will retry next run):`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    });

    const embedDocs = batchAdmitted.map((item) =>
      buildV4EmbeddingDocument({
        name: item.c.obj.name,
        summary: item.extracted.summary,
        expectedInput: item.extracted.expectedInput,
        capabilities: item.extracted.capabilities,
        markets: item.extracted.markets,
        assetClasses: item.extracted.assetClasses,
        investmentPhilosophy: item.extracted.investmentPhilosophy,
        dataProviders: item.rolledDataProviders,
        envVars: item.envVarsForSearch,
        executionMode: item.extracted.executionMode,
        dataInput: item.extracted.dataInput,
        accessTier: item.extracted.accessTier,
        skillMd: item.c.primaryVer.ext.skillMd,
      }),
    );

    let embedVectors: (Float32Array | null)[] = [];
    if (batchAdmitted.length > 0) {
      try {
        embedVectors = await client.batchEmbedTexts(embedDocs, 768, 40);
      } catch (batchErr) {
        console.warn(
          "[daily-v4] Batch embed failed, falling back to per-item embedding:",
          batchErr instanceof Error ? batchErr.message : String(batchErr),
        );
        embedVectors = await mapWithConcurrency(embedDocs, 4, async (doc, idx) => {
          try {
            return await client.embedText(doc, 768);
          } catch (itemErr) {
            const bad = batchAdmitted[idx];
            if (isGeminiSafetyBlock(itemErr)) {
              batchPurged.push({ c: bad.c, reason: "gemini-prohibited-content", invProb: null, subProb: null });
            } else {
              batchRetryLater += 1;
              console.warn(
                `[daily-v4] Deferring "${bad.c.obj.name}" after embed error:`,
                itemErr instanceof Error ? itemErr.message : String(itemErr),
              );
            }
            return null;
          }
        });
      }
    }

    const readyAdmitted: { entry: ExtractedCandidate; vec: Float32Array }[] = [];
    for (let i = 0; i < batchAdmitted.length; i += 1) {
      const vec = embedVectors[i];
      if (vec) readyAdmitted.push({ entry: batchAdmitted[i], vec });
    }

    const committedAdmitted: { entry: ExtractedCandidate; vec: Float32Array }[] = [];
    for (const item of readyAdmitted) {
      const { entry, vec } = item;
      if (entry.isCrossPlatformMerge) {
        committedAdmitted.push(item);
        continue;
      }
      entry.c.view.embedding = vec;
      const recalled = recallCrossPlatformCandidates(entry.c.view, existingViews, 3).filter((cand) =>
        isCrossPlatformOrSameSlug(entry.c.view, cand.target),
      );
      let lineageTransientError = false;
      for (const cand of recalled) {
        try {
          const lineage = await judgeCrossPlatformLineage(client, entry.c.view, cand.target, cand.sharedFiles);
          if (lineage.sameSkillLineage) {
            entry.targetObjectId = cand.target.objectId;
            entry.isCrossPlatformMerge = true;
            entry.decisionNewerHint = lineage.whichIsNewer;
            console.log(
              `[daily-v4] Cross-platform version merged: "${entry.c.obj.name}" -> "${cand.target.name}" (${cand.target.objectId}, p=${lineage.sameSkillProb.toFixed(2)}, ${lineage.whichIsNewer})`,
            );
            break;
          }
        } catch (err) {
          if (!isGeminiSafetyBlock(err)) {
            lineageTransientError = true;
            batchRetryLater += 1;
            console.warn(
              `[daily-v4] Deferring "${entry.c.obj.name}" after transient lineage error:`,
              err instanceof Error ? err.message : String(err),
            );
            break;
          }
        }
      }
      if (lineageTransientError) continue;
      committedAdmitted.push(item);
      if (!entry.isCrossPlatformMerge) {
        existingViews.push(entry.c.view);
      }
    }

    const preUploadExclusions = loadLiveExclusions(db);
    const readyForUpload = committedAdmitted.filter(({ entry }) => {
      if (isVersionSetExcluded(entry.c.obj.objectId, entry.targetObjectId, entry.c.versions, preUploadExclusions, entry.c.obj.legacySkillIds)) {
        skippedExcluded += 1;
        return false;
      }
      return true;
    });

    const batchLocalZips: string[] = [];
    const pendingScopesByZipBase = new Map<string, string[]>();
    for (const { entry } of readyForUpload) {
      for (const v of entry.c.versions) {
        if (!v.ext.zipPath) continue;
        const verified = verifyVersionZipForPersistence(v.ext.zipPath, {
          objectId: entry.targetObjectId,
          versionId: v.versionId,
          rootDir: v.skill.package?.rootDir ?? "",
          entryPath: v.ext.entryPath,
          packageSha256: v.packageSha256,
          cleanPackageSha256: v.cleanPackageSha256,
          skillMdSha256: v.skillMdSha256,
        });
        if (!verified) continue;
        const zipBase = path.basename(verified.resolvedZip);
        if (!bucket) {
          verifiedVersionZipKeys.add(verified.scopeKey);
        } else if (!uploadedZipSet.has(zipBase)) {
          batchLocalZips.push(verified.resolvedZip);
          const list = pendingScopesByZipBase.get(zipBase) ?? [];
          list.push(verified.scopeKey);
          pendingScopesByZipBase.set(zipBase, list);
        } else {
          verifiedVersionZipKeys.add(verified.scopeKey);
        }
      }
    }
    const newlyUploadedThisBatch = new Set<string>();
    if (bucket && batchLocalZips.length > 0) {
      const doneBases = uploadBatchZipsToGcs(bucket, batchLocalZips, uploadedZipSet);
      uploadedZips.push(...doneBases);
      for (const b of doneBases) {
        const key = toGcsObjectKey(b);
        newlyUploadedThisBatch.add(key);
        for (const scopeKey of pendingScopesByZipBase.get(b) ?? []) {
          verifiedVersionZipKeys.add(scopeKey);
        }
      }
    }

    const lateExcludedKeys = new Set<string>();
    const committedObjectIds = new Set<string>();
    let batchActuallyAdmitted = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      const liveExclusions = loadLiveExclusions(db);
      for (const { entry, vec } of readyForUpload) {
        const {
          c,
          extracted,
          staticFacts,
          rolledDataProviders,
          analysisScope,
          warnings,
          mergedConfigEnvVars,
          envVarsForSearch,
          effectiveProvider,
          effectiveModel,
          packMode,
          rawTotalBytes,
          packedBytes,
          omittedScriptsCount,
          omittedDocsCount,
          targetObjectId,
          isCrossPlatformMerge,
          decisionNewerHint,
          hasInspectedScripts,
          secondaryPreStripByVerId,
        } = entry;

        const excludedNow = isVersionSetExcluded(c.obj.objectId, targetObjectId, c.versions, liveExclusions, c.obj.legacySkillIds);
        if (excludedNow) {
          skippedExcluded += 1;
          for (const v of c.versions) {
            if (!v.ext.zipPath) continue;
            candidatePurgeZips.add(path.basename(v.ext.zipPath));
            const key = toGcsObjectKey(v.ext.zipPath);
            if (newlyUploadedThisBatch.has(key)) lateExcludedKeys.add(key);
          }
          continue;
        }
        batchActuallyAdmitted += 1;
        committedObjectIds.add(c.obj.objectId);
        if (isCrossPlatformMerge) {
          attachedAsVersion += 1;
        }
        const emb = quantizeInt8(vec);
        const ps = c.primaryVer.skill;

        const existingTarget = byObjectId.get(targetObjectId);
        let incomingWinsPrimary = true;
        if (existingTarget) {
          const incAuthorCount = c.primaryVer.ext.files.filter((f) => !isPlatformWrapperFile(f.path)).length;
          const exAuthorCount = existingTarget.files.filter((f) => !isPlatformWrapperFile(f.path)).length;
          const incProv = classifyVersionProvenance(
            c.view.primaryVersionUrls && c.view.primaryVersionUrls.length > 0
              ? c.view.primaryVersionUrls
              : c.view.upstreamUrls,
          );
          const exProv = classifyVersionProvenance(
            existingTarget.primaryVersionUrls && existingTarget.primaryVersionUrls.length > 0
              ? existingTarget.primaryVersionUrls
              : existingTarget.upstreamUrls,
          );
          incomingWinsPrimary =
            comparePrimaryVersion(
              {
                versionLabel: c.primaryVer.versionLabel,
                authorFileCount: incAuthorCount,
                downloads: c.obj.downloads,
                stars: c.view.stars ?? 0,
                publishedAt: c.primaryVer.publishedAt,
                isLowTrustMirror: incProv.isLowTrustMirror,
                isInstalledCopyMirror: incProv.isInstalledCopyMirror,
              },
              {
                versionLabel: existingTarget.versionLabel,
                authorFileCount: exAuthorCount,
                downloads: existingTarget.downloads,
                stars: existingTarget.stars ?? 0,
                publishedAt: existingTarget.publishedAt,
                isLowTrustMirror: exProv.isLowTrustMirror,
                isInstalledCopyMirror: exProv.isInstalledCopyMirror,
              },
              decisionNewerHint,
            ) < 0;
        }

        const cleanName = sanitizeCardText(c.obj.name, MAX_OBJECT_NAME_CHARS);
        const cleanFirstSeen = resolveIndexedAt(
          String(ps.stats.firstSeen),
          c.versions.flatMap((v) => v.skill.provenance.sources.map((s) => String(s.crawledAt))),
          c.primaryVer.publishedAt || String(ps.stats.lastUpdated),
        );
        const finalImplQuality: V4ImplQuality =
          !extracted.isSubstantive && staticFacts.scriptsCount > 0 && hasInspectedScripts
            ? "stub_or_mock"
            : extracted.implementationQuality;

        if (!existingTarget || incomingWinsPrimary) {
          upsertObj.run(
            targetObjectId,
            cleanName,
            sanitizeCardText(ps.author ?? "", MAX_OBJECT_AUTHOR_CHARS),
            sanitizeCardText(extracted.summary, MAX_SUMMARY_CHARS),
            extracted.language,
            c.primaryVer.versionId,
            c.obj.downloads,
            c.obj.installs,
            c.view.stars ?? 0,
            c.obj.sources.length,
            c.versions.length,
            cleanFirstSeen,
            c.primaryVer.publishedAt,
            emb,
          );
          const canonicalView = { ...c.view, objectId: targetObjectId, embedding: vec };
          byObjectId.set(targetObjectId, canonicalView);
          const viewIdx = existingViews.findIndex((v) => v.objectId === targetObjectId);
          if (viewIdx >= 0) existingViews[viewIdx] = canonicalView;
          else existingViews.push(canonicalView);
        }

        if (incomingWinsPrimary) {
          resetPrimaryVer.run(targetObjectId);
        }

        const hasIncompletePreStrip =
          staticFacts.preStripInspectionStatus === "incomplete" ||
          staticFacts.staticWarnings.includes("incomplete_pre_strip_inspection");
        const finalSecurityStatus: V4SecurityStatus =
          extracted.securityStatus === "suspicious"
            ? "suspicious"
            : omittedDocsCount > 0 ||
                (staticFacts.scriptsCount > 0 && !hasInspectedScripts) ||
                hasIncompletePreStrip
              ? "uninspected"
              : extracted.securityStatus;

        const pipelineMeta = JSON.stringify({
          scannerVersion: SKILL_CARD_SCANNER_VERSION,
          provider: effectiveProvider,
          llmModel: effectiveModel,
          packMode,
          rawTextBytes: rawTotalBytes,
          packedBytes,
          omittedScriptsCount,
          omittedDocsCount,
          semanticsVersion: SINGLE_PASS_SEMANTICS_VERSION,
          processedAt: nowIso,
        });

        const existingPrimaryRow =
          !incomingWinsPrimary && existingTarget
            ? (db
                .prepare("SELECT primary_version_id FROM objects WHERE object_id = ?")
                .get(targetObjectId) as { primary_version_id: string } | undefined)
            : undefined;
        for (const v of c.versions) {
          const isReinspectedExistingPrimary =
            existingPrimaryRow !== undefined && v.versionId === existingPrimaryRow.primary_version_id;
          if (isReinspectedExistingPrimary && !v.isPrimary) {
            continue;
          }
          const isPrimary = (incomingWinsPrimary && v.isPrimary) || isReinspectedExistingPrimary;
          const secondaryScriptsCount = v.isPrimary ? staticFacts.scriptsCount : countScriptsInFiles(v.ext.files);
          const versionExecutionMode: V4ExecutionMode = v.isPrimary
            ? extracted.executionMode
            : secondaryScriptsCount > 0
              ? "runnable_script"
              : extracted.executionMode === "runnable_script"
                ? "methodology_guide"
                : extracted.executionMode;
          const versionImplQuality: V4ImplQuality = v.isPrimary
            ? finalImplQuality
            : secondaryScriptsCount > 0
              ? "uninspected"
              : "no_code";
          const secPreStrip = v.isPrimary ? null : (secondaryPreStripByVerId.get(v.versionId) ?? null);
          const rawVersionSecurityStatus: V4SecurityStatus = v.isPrimary
            ? finalSecurityStatus
            : secPreStrip?.status === "suspicious"
              ? "suspicious"
              : "uninspected";
          const rawVersionSecurityNote = v.isPrimary
            ? extracted.securityNote
            : secPreStrip?.status === "suspicious"
              ? formatPreStripSuspiciousNote(secPreStrip)
              : "";
          const rawVersionWarnings = v.isPrimary
            ? warnings
            : secPreStrip && (secPreStrip.status === "incomplete" || Boolean(secPreStrip.incompleteReason))
              ? ["incomplete_pre_strip_inspection", "secondary_version_uninspected"]
              : ["secondary_version_uninspected"];

          const existingVerSec = selVerSecurity.get(v.versionId) as
            | { security_status: string; security_note: string; warnings: string; clean_package_sha256: string | null }
            | undefined;
          const samePackageDigest =
            existingVerSec !== undefined &&
            (!v.cleanPackageSha256 ||
              !existingVerSec.clean_package_sha256 ||
              existingVerSec.clean_package_sha256 === v.cleanPackageSha256);
          const prevSecStatus = samePackageDigest
            ? parseV4SecurityStatus(existingVerSec.security_status)
            : "clean";
          const versionSecurityStatus: V4SecurityStatus = samePackageDigest
            ? maxV4SecurityStatus(prevSecStatus, rawVersionSecurityStatus)
            : rawVersionSecurityStatus;
          const versionSecurityNote =
            versionSecurityStatus === "suspicious"
              ? rawVersionSecurityStatus === "suspicious" && rawVersionSecurityNote.trim()
                ? rawVersionSecurityNote
                : samePackageDigest && existingVerSec.security_note.trim()
                  ? existingVerSec.security_note
                  : rawVersionSecurityNote.trim() ||
                    "Flagged suspicious behavior during security audit (review instructions and scripts carefully before installing)."
              : "";
          const versionWarningsJson =
            samePackageDigest && versionSecurityStatus !== rawVersionSecurityStatus
              ? mergeJsonWarnings(existingVerSec.warnings, rawVersionWarnings)
              : JSON.stringify(rawVersionWarnings);
          const rawZipKey = v.ext.zipPath ? toGcsObjectKey(v.ext.zipPath) : null;
          const zipKey =
            rawZipKey && verifiedVersionZipKeys.has(versionZipVerificationKey(targetObjectId, v.versionId, rawZipKey))
              ? rawZipKey
              : null;
          if (zipKey) {
            const resolvedCommittedZip = resolvePackageZipFile(zipKey, pkgDir);
            if (resolvedCommittedZip) referencedZipRealpaths.add(resolvedCommittedZip);
          }

          upsertVer.run(
            v.versionId,
            targetObjectId,
            v.skill.id,
            sanitizeCardText(v.versionLabel, MAX_VERSION_LABEL_CHARS),
            v.publishedAt,
            isPrimary ? 1 : 0,
            v.downloads,
            v.ext.entryPath,
            v.skill.package?.rootDir ?? "",
            zipKey,
            v.packageSha256,
            v.cleanPackageSha256,
            v.ext.skillMd,
            JSON.stringify(v.ext.files),
            JSON.stringify(extracted.markets),
            JSON.stringify(extracted.assetClasses),
            JSON.stringify(extracted.investmentPhilosophy),
            v.isPrimary ? extracted.expectedInput : "",
            v.isPrimary ? extracted.expectedOutput : "",
            JSON.stringify(v.isPrimary ? extracted.capabilities : []),
            JSON.stringify(v.isPrimary ? extracted.limitations : []),
            versionExecutionMode,
            extracted.dataInput,
            v.isPrimary ? analysisScope : secondaryScriptsCount > 0 ? "static_scripts_only" : "doc_only",
            v.isPrimary ? staticFacts.packageSource : "db_metadata_only",
            secondaryScriptsCount,
            v.isPrimary && staticFacts.hasManifest ? 1 : 0,
            versionSecurityStatus,
            versionSecurityNote,
            versionImplQuality,
            v.isPrimary ? extracted.docCodeDriftNote : "",
            v.isPrimary ? extracted.mutationScope : "unverified",
            v.isPrimary ? extracted.liveTrading : "unverified",
            versionWarningsJson,
            extracted.accessTier,
            JSON.stringify(v.isPrimary ? extracted.credentials : []),
            JSON.stringify(v.isPrimary ? mergedConfigEnvVars : []),
            JSON.stringify(v.isPrimary ? staticFacts.engines : []),
            JSON.stringify(
              v.isPrimary
                ? { pip: staticFacts.pip, npm: staticFacts.npm, systemRequirements: staticFacts.osBlockers }
                : { pip: [], npm: [], systemRequirements: [] },
            ),
            JSON.stringify(
              v.isPrimary ? staticFacts.externalDependencies : { mcps: [], skills: [], cliTools: [] },
            ),
            JSON.stringify(v.isPrimary ? rolledDataProviders : []),
            JSON.stringify(v.isPrimary ? staticFacts.codeDomains : []),
            JSON.stringify(v.isPrimary ? extracted.quickStartHints : []),
            v.isPrimary ? pipelineMeta : "{}",
          );
          if (v.isPrimary) {
            delVerIfaces.run(v.versionId);
            for (const li of extracted.linkedInterfaces) {
              insVerIface.run(v.versionId, li.interfaceId, li.requirement, li.observedVersion);
            }
          }
        }

        for (const v of c.versions) {
          for (const sid of v.legacySkillIds) {
            if (sid) insAlias.run(sid, targetObjectId, v.versionId);
          }
        }
        for (const sid of c.obj.legacySkillIds) {
          if (sid) insAlias.run(sid, targetObjectId, c.primaryVer.versionId);
        }

        const existingSrcRows = selObjSources.all(targetObjectId) as {
          id: number;
          version_id: string | null;
          platform: string;
          url: string;
          raw_id: string;
          downloads: number;
          stars: number | null;
          fetched_at: string | null;
        }[];
        const existingSrcByKey = new Map<string, (typeof existingSrcRows)[number]>();
        const existingShByPairKey = new Map<string, (typeof existingSrcRows)[number]>();
        const existingGhByRepoKey = new Map<string, (typeof existingSrcRows)[number]>();
        for (const es of existingSrcRows) {
          const esPlat = es.platform.toLowerCase();
          existingSrcByKey.set(`${es.version_id ?? ""}|${esPlat}|${es.url}`, es);
          if (esPlat === "skillhub") {
            const ep = extractSkillHubPair(es.url);
            if (ep) {
              existingShByPairKey.set(`${es.version_id ?? ""}|${ep.baseNs.toLowerCase()}|${ep.slug.toLowerCase()}`, es);
            }
          } else if (GITHUB_HOSTED_SOURCE_PLATFORMS.has(esPlat)) {
            const em = extractGitHubRepoKey(es.url);
            if (em) {
              existingGhByRepoKey.set(`${es.version_id ?? ""}|${esPlat}|${em.repoKey}`, es);
            }
          }
        }
        for (const v of c.versions) {
          const coalesced: {
            platform: string;
            platLower: string;
            url: string;
            rawId: string;
            author: string;
            downloads: number;
            stars: number | null;
            license: string | null;
            fetchedAt: string;
            fetchedTs: number;
            shPair: ReturnType<typeof extractSkillHubPair>;
            ghMeta: GitHubRepoKeyMeta | null;
          }[] = [];
          const coalescedShIdx = new Map<string, number>();
          const coalescedGhIdx = new Map<string, number>();
          for (const s of v.allSources) {
            const platLower = s.platform.toLowerCase();
            const shPair = platLower === "skillhub" ? extractSkillHubPair(s.url) : null;
            const cleanUrl = shPair ? shPair.canonicalUrl : (canonicalizeGitHubUrlPath(s.url) ?? s.url);
            const ghMeta = GITHUB_HOSTED_SOURCE_PLATFORMS.has(platLower) ? extractGitHubRepoKey(cleanUrl) : null;
            const rawId = s.repo ?? s.path;
            const author = resolveSourceAuthor(s, v.skill);
            const downloads = s.githubMeta?.downloads ?? 0;
            const stars =
              typeof s.githubMeta?.stars === "number" && Number.isFinite(s.githubMeta.stars) && s.githubMeta.stars >= 0
                ? s.githubMeta.stars
                : null;
            const license = normalizeLicense(s.githubMeta?.license);
            const fetchedAt = toUtcIsoTimestamp(s.crawledAt);
            const fetchedTs = parseCrawlTimestampMs(s.crawledAt);
            if (shPair) {
              const pairKey = `${shPair.baseNs.toLowerCase()}|${shPair.slug.toLowerCase()}`;
              const prevIdx = coalescedShIdx.get(pairKey);
              if (prevIdx !== undefined) {
                const prev = coalesced[prevIdx];
                const preferIncoming = Boolean(
                  shPair.isClawhubPrefixed && prev.shPair && !prev.shPair.isClawhubPrefixed,
                );
                coalesced[prevIdx] = {
                  ...(preferIncoming
                    ? { platform: s.platform, platLower, url: cleanUrl, rawId, author, license: license ?? prev.license, shPair, ghMeta: null }
                    : prev),
                  downloads: Math.max(prev.downloads, downloads),
                  stars: mergeNullableStars(prev.stars, stars),
                  fetchedAt: fetchedTs > prev.fetchedTs ? fetchedAt : prev.fetchedAt,
                  fetchedTs: Math.max(prev.fetchedTs, fetchedTs),
                };
                continue;
              }
              coalescedShIdx.set(pairKey, coalesced.length);
            } else if (ghMeta) {
              const ghKey = `${platLower}|${ghMeta.repoKey}`;
              const prevIdx = coalescedGhIdx.get(ghKey);
              if (prevIdx !== undefined) {
                const prev = coalesced[prevIdx];
                const preferIncoming =
                  prev.ghMeta !== null &&
                  compareGitHubSourcePriority(
                    { installable: isInstallableGitHubUrl(platLower, cleanUrl), meta: ghMeta, fetchedAt, downloads, id: Number.MAX_SAFE_INTEGER },
                    { installable: isInstallableGitHubUrl(prev.platLower, prev.url), meta: prev.ghMeta, fetchedAt: prev.fetchedAt, downloads: prev.downloads, id: 1 },
                  ) < 0;
                coalesced[prevIdx] = {
                  ...(preferIncoming
                    ? { platform: s.platform, platLower, url: cleanUrl, rawId, author, license: license ?? prev.license, shPair: null, ghMeta }
                    : prev),
                  downloads: Math.max(prev.downloads, downloads),
                  stars: mergeNullableStars(prev.stars, stars),
                  fetchedAt: fetchedTs > prev.fetchedTs ? fetchedAt : prev.fetchedAt,
                  fetchedTs: Math.max(prev.fetchedTs, fetchedTs),
                };
                continue;
              }
              coalescedGhIdx.set(ghKey, coalesced.length);
            }
            coalesced.push({
              platform: s.platform,
              platLower,
              url: cleanUrl,
              rawId,
              author,
              downloads,
              stars,
              license,
              fetchedAt,
              fetchedTs,
              shPair,
              ghMeta,
            });
          }
          for (const cs of coalesced) {
            if (cs.shPair) {
              const shKey = `${v.versionId}|${cs.shPair.baseNs.toLowerCase()}|${cs.shPair.slug.toLowerCase()}`;
              const existingSh = existingShByPairKey.get(shKey);
              if (existingSh) {
                const existingPair = extractSkillHubPair(existingSh.url);
                const winningFetchedAt =
                  cs.fetchedTs > parseCrawlTimestampMs(existingSh.fetched_at)
                    ? cs.fetchedAt
                    : (existingSh.fetched_at ?? cs.fetchedAt);
                if (cs.shPair.isClawhubPrefixed && existingPair && !existingPair.isClawhubPrefixed) {
                  upgradeExistingSkillHubSrc.run(
                    cs.url,
                    cs.rawId,
                    cs.downloads,
                    cs.stars,
                    cs.stars,
                    cs.stars,
                    winningFetchedAt,
                    existingSh.id,
                  );
                  existingSh.url = cs.url;
                  existingSh.fetched_at = winningFetchedAt;
                } else {
                  updExistingSrcStats.run(
                    cs.downloads,
                    cs.stars,
                    cs.stars,
                    cs.stars,
                    winningFetchedAt,
                    existingSh.id,
                  );
                  existingSh.fetched_at = winningFetchedAt;
                }
                continue;
              }
            }
            if (cs.ghMeta) {
              const ghRepoKey = `${v.versionId}|${cs.platLower}|${cs.ghMeta.repoKey}`;
              const existingGh = existingGhByRepoKey.get(ghRepoKey);
              if (existingGh) {
                const existingMeta = extractGitHubRepoKey(existingGh.url);
                const winningFetchedAt =
                  cs.fetchedTs > parseCrawlTimestampMs(existingGh.fetched_at)
                    ? cs.fetchedAt
                    : (existingGh.fetched_at ?? cs.fetchedAt);
                const incomingWins =
                  existingMeta !== null &&
                  compareGitHubSourcePriority(
                    {
                      installable: isInstallableGitHubUrl(cs.platLower, cs.url),
                      meta: cs.ghMeta,
                      fetchedAt: cs.fetchedAt,
                      downloads: cs.downloads,
                      id: Number.MAX_SAFE_INTEGER,
                    },
                    {
                      installable: isInstallableGitHubUrl(cs.platLower, existingGh.url),
                      meta: existingMeta,
                      fetchedAt: existingGh.fetched_at ?? "",
                      downloads: existingGh.downloads,
                      id: existingGh.id,
                    },
                  ) < 0;
                if (incomingWins) {
                  upgradeExistingSkillHubSrc.run(
                    cs.url,
                    cs.rawId,
                    cs.downloads,
                    cs.stars,
                    cs.stars,
                    cs.stars,
                    winningFetchedAt,
                    existingGh.id,
                  );
                  existingGh.url = cs.url;
                  existingGh.fetched_at = winningFetchedAt;
                } else {
                  updExistingSrcStats.run(
                    cs.downloads,
                    cs.stars,
                    cs.stars,
                    cs.stars,
                    winningFetchedAt,
                    existingGh.id,
                  );
                  existingGh.fetched_at = winningFetchedAt;
                }
                continue;
              }
            }
            const key = `${v.versionId}|${cs.platLower}|${cs.url}`;
            const existingRow = existingSrcByKey.get(key);
            if (existingRow) {
              const winningFetchedAt =
                cs.fetchedTs > parseCrawlTimestampMs(existingRow.fetched_at)
                  ? cs.fetchedAt
                  : (existingRow.fetched_at ?? cs.fetchedAt);
              updExistingSrcStats.run(
                cs.downloads,
                cs.stars,
                cs.stars,
                cs.stars,
                winningFetchedAt,
                existingRow.id,
              );
              existingRow.fetched_at = winningFetchedAt;
              continue;
            }
            const inserted = insSrc.run(
              targetObjectId,
              v.versionId,
              cs.platform,
              cs.url,
              cs.rawId,
              cs.author,
              cs.downloads,
              cs.stars,
              cs.license,
              cs.fetchedAt,
            );
            const syntheticRow = {
              id: Number(inserted.lastInsertRowid),
              version_id: v.versionId,
              platform: cs.platform,
              url: cs.url,
              raw_id: cs.rawId,
              downloads: cs.downloads,
              stars: cs.stars,
              fetched_at: cs.fetchedAt,
            };
            existingSrcByKey.set(key, syntheticRow);
            if (cs.shPair) {
              existingShByPairKey.set(
                `${v.versionId}|${cs.shPair.baseNs.toLowerCase()}|${cs.shPair.slug.toLowerCase()}`,
                syntheticRow,
              );
            }
            if (cs.ghMeta) {
              existingGhByRepoKey.set(
                `${v.versionId}|${cs.platLower}|${cs.ghMeta.repoKey}`,
                syntheticRow,
              );
            }
          }
        }

        const settledSrcRows = selObjSources.all(targetObjectId) as {
          platform: string;
          url: string;
          stars: number | null;
        }[];
        const settledStars = computeObjectStars(settledSrcRows);
        const verCount = (cntVerStmt.get(targetObjectId) as { c: number }).c;
        const srcCount = (cntSrcStmt.get(targetObjectId) as { c: number }).c;
        updObjCounts.run(verCount, srcCount, settledStars, targetObjectId);

        if (!existingTarget || incomingWinsPrimary) {
          upsertV4FtsRow(db, {
            objectId: targetObjectId,
            name: cleanName,
            summary: extracted.summary,
            capabilities: extracted.capabilities,
            expectedInput: extracted.expectedInput,
            envVars: envVarsForSearch,
            dataProviders: rolledDataProviders,
            skillMd: c.primaryVer.ext.skillMd,
          });
        }

        const settledPrimary = db
          .prepare(
            `SELECT o.name, v.security_status, v.implementation_quality, v.asset_classes
             FROM objects o
             JOIN object_versions v ON v.version_id = o.primary_version_id
             WHERE o.object_id = ?`,
          )
          .get(targetObjectId) as
          | {
              name: string;
              security_status: string | null;
              implementation_quality: string | null;
              asset_classes: string | null;
            }
          | undefined;
        if (
          settledPrimary &&
          (settledPrimary.security_status ?? "clean") !== "suspicious" &&
          (settledPrimary.implementation_quality ?? "") !== "stub_or_mock"
        ) {
          let settledAssetClass: string | null = extracted.assetClasses.at(0) ?? null;
          if (settledPrimary.asset_classes) {
            try {
              const parsed = JSON.parse(settledPrimary.asset_classes) as unknown;
              if (Array.isArray(parsed) && typeof parsed[0] === "string") {
                settledAssetClass = parsed[0];
              }
            } catch {
            }
          }
          allAddedEntries.push({
            name: settledPrimary.name || cleanName,
            source: c.primaryVer.skill.provenance.sources.at(0)?.platform ?? "unknown",
            assetClass: settledAssetClass,
            updated: isCrossPlatformMerge || c.deterministicTargetId !== null,
          });
        }
      }

      for (const p of batchPurged) {
        insExcluded.run(
          p.c.fingerprint,
          p.c.obj.objectId,
          p.c.primaryVer.skill.id,
          sanitizeCardText(p.c.obj.name, MAX_OBJECT_NAME_CHARS),
          p.c.sourceUrl,
          p.reason,
          p.invProb,
          p.subProb,
          nowIso,
        );
        for (const v of p.c.versions) {
          if (v.ext.zipPath) candidatePurgeZips.add(path.basename(v.ext.zipPath));
        }
      }
      clearSearchWarmupStamp(db);
      db.exec("COMMIT");
      for (const oid of committedObjectIds) {
        missingArchiveRetries.delete(oid);
      }
      for (const p of batchPurged) {
        missingArchiveRetries.delete(p.c.obj.objectId);
      }
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      db.close();
      throw err;
    }

    if (bucket && lateExcludedKeys.size > 0) {
      const checkRef = db.prepare("SELECT 1 FROM object_versions WHERE zip_key = ? LIMIT 1");
      for (const key of lateExcludedKeys) {
        if (!checkRef.get(key)) {
          try {
            execFileSync("gcloud", ["storage", "rm", `gs://${bucket}/${key}`], { stdio: "ignore" });
          } catch {
          }
          const base = path.basename(key);
          uploadedZipSet.delete(base);
          for (let idx = uploadedZips.length - 1; idx >= 0; idx -= 1) {
            if (uploadedZips[idx] === base) uploadedZips.splice(idx, 1);
          }
          for (const scopeKey of [...verifiedVersionZipKeys]) {
            if (scopeKey.endsWith(`|${key}`)) verifiedVersionZipKeys.delete(scopeKey);
          }
        }
      }
    }

    totalAdmitted += batchActuallyAdmitted;
    totalPurged += batchPurged.length;
    totalRetryLater += batchRetryLater;
    totalDeferredBackoff += batchDeferredBackoff;
    totalEvaluated += batchActuallyAdmitted + batchPurged.length;
    console.log(
      `[daily-v4] Batch ${batchIdx + 1}/${totalBatches} committed (${Math.min((batchIdx + 1) * batchSize, candidates.length)}/${candidates.length}): +${batchActuallyAdmitted} admitted, ${batchPurged.length} purged${batchRetryLater > 0 ? `, ${batchRetryLater} retry-later` : ""}${batchDeferredBackoff > 0 ? `, ${batchDeferredBackoff} backoff` : ""} (cumulative: ${totalAdmitted} admitted, ${totalPurged} purged)`,
    );
  }

  try {
    if (missingArchiveRetries.size === 0) {
      db.prepare("DELETE FROM meta WHERE key = ?").run(MISSING_ARCHIVE_META_KEY);
    } else {
      const capped = [...missingArchiveRetries.entries()]
        .filter(([, val]) => {
          const ms = Date.parse(val.lastAt);
          return Number.isFinite(ms) && runNowMs - ms <= MISSING_ARCHIVE_MAX_AGE_MS && ms <= runNowMs + 86_400_000;
        })
        .sort((a, b) => b[1].lastAt.localeCompare(a[1].lastAt))
        .slice(0, 1000);
      if (capped.length === 0) {
        db.prepare("DELETE FROM meta WHERE key = ?").run(MISSING_ARCHIVE_META_KEY);
      } else {
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
          MISSING_ARCHIVE_META_KEY,
          JSON.stringify(Object.fromEntries(capped)),
        );
      }
    }
  } catch {
  }

  let autoDiscovery: AutoDiscoveryReport = {
    attempted: 0,
    discovered: [],
    rejected: [],
    embedded: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  if (unmatchedInterfaceCounts.size > 0 && interfaceCatalogCount > 0) {
    try {
      autoDiscovery = await discoverUnmatchedInterfaces(db, unmatchedInterfaceCounts, {
        runDate: nowIso.slice(0, 10),
        maxCandidates: 10,
        provider: llmCfg.provider,
        llmBaseUrl: llmCfg.glmBaseUrl,
        llmApiKey: llmCfg.glmApiKey,
        llmModel: llmCfg.model,
        geminiClient: client,
        probeEntry: async (entry) => {
          const urls = buildInterfaceProbeUrls({
            docs_url: entry.docs_url,
            base_hosts: JSON.stringify(entry.base_hosts),
          });
          const outcome = await probeInterfaceUrls(urls, 8_000, {}, entry.base_hosts);
          if (!outcome.isBaseHostProbe) {
            return "l1_docs_reachable";
          }
          if (
            outcome.errorClass === "ok_live_json" ||
            outcome.errorClass === "ok_auth_gate_401" ||
            outcome.errorClass === "ok_method_not_allowed_405"
          ) {
            return "l2_endpoint_reachable";
          }
          return "l1_docs_reachable";
        },
      });
      totalInputTokens += autoDiscovery.inputTokens;
      totalOutputTokens += autoDiscovery.outputTokens;
      console.log(
        `[daily-v4] Auto-discovery: attempted=${autoDiscovery.attempted}, discovered=${autoDiscovery.discovered.length}, rejected=${autoDiscovery.rejected.length}, embedded=${autoDiscovery.embedded}` +
          (autoDiscovery.discovered.length > 0
            ? ` added=[${autoDiscovery.discovered.map((d) => d.interfaceId).join(",")}]`
            : "") +
          (autoDiscovery.rejected.length > 0
            ? ` rejected=[${autoDiscovery.rejected.map((r) => `${r.label}:${r.reason}`).join("; ")}]`
            : ""),
      );
    } catch (err) {
      console.warn(
        `[daily-v4] Auto-discovery skipped due to error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    const discoveredIds = autoDiscovery.discovered.map((d) => d.interfaceId);
    const postLink = drainPendingInterfaceRelinks(db, discoveredIds);
    if (postLink.linksInserted > 0) {
      linkedInterfacesThisRun += postLink.linksInserted;
      liveTradingConflictsThisRun += postLink.rollup.liveTradingConflicts;
      marketConflictsThisRun += postLink.rollup.marketConflicts;
      console.log(
        `[daily-v4] Post-discovery relink (${postLink.attemptedIds.join(",")}): linkedVersions=${postLink.linkedVersions}, linksInserted=${postLink.linksInserted}, mutatedVersions=${postLink.mutatedVersions}`,
      );
    }
  } catch (err) {
    console.warn(
      `[daily-v4] Post-discovery relink deferred for next run due to error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  recomputeLinkedSkillCounts(db);
  const integrityRepair = repairV3Sources(db);
  const staticReconcile = reconcileV4StaticFacts(db, { packagesDir: pkgDir });
  if (staticReconcile.updated > 0) db.exec("ANALYZE");
  const integrityAudit = auditV3Db(db);
  const interfacesDelta = diffInterfacesState(interfacesBeforeSnapshot, snapshotInterfacesState(db));
  console.log(formatInterfaceDeltaLogLine(interfacesDelta));
  if (!integrityAudit.ok) {
    console.warn(
      "[daily-v4] Post-refresh DB audit errors:",
      integrityAudit.checks
        .filter((c) => c.severity === "error" && c.count > 0)
        .map((c) => `${c.id}=${c.count}`)
        .join(", "),
    );
  }

  const corpusAfter = countVisibleV4Objects(db);
  const rawCorpusAfter = (db.prepare("SELECT count(*) as c FROM objects").get() as { c: number }).c;
  const hiddenCount = Math.max(0, rawCorpusAfter - corpusAfter);
  const netDelta = corpusAfter - corpusBefore;
  const reportId = nowIso.replace(/[:.]/g, "-");
  const newCount = allAddedEntries.filter((e) => !e.updated).length;
  const updatedCount = allAddedEntries.filter((e) => e.updated).length;

  const reportObj = {
    date: nowIso.slice(0, 10),
    runAt: nowIso,
    generatedAt: nowIso,
    pipeline: "daily-refresh-v4",
    promptVersion: SINGLE_PASS_SEMANTICS_VERSION,
    corpusBefore,
    corpusAfter,
    rawCorpusAfter,
    hiddenCount,
    netDelta,
    classifiedNew: totalEvaluated,
    newCount,
    updatedCount,
    addedCount: allAddedEntries.length,
    deletedCount: 0,
    removedRealCount: 0,
    churnedCount: 0,
    deploy: "local-only",
    stages: {
      crawl: opts.skipCrawl ? "skipped" : "ok",
      extract: totalRetryLater > 0 ? "partial" : "ok",
      gcs: uploadedZips.length > 0 ? "ok" : "noop",
      index: "ok",
      audit: integrityAudit.ok ? "ok" : "warn",
    },
    integrity: {
      ok: integrityAudit.ok,
      errorCount: integrityAudit.errorCount,
      warnCount: integrityAudit.warnCount,
      repaired: integrityRepair,
      staticReconcile,
    },
    interfaces: {
      catalogCount: interfacesDelta.afterCount,
      linkedThisRun: linkedInterfacesThisRun,
      liveTradingConflicts: liveTradingConflictsThisRun,
      marketConflicts: marketConflictsThisRun,
      delta: interfacesDelta,
      autoDiscovered: autoDiscovery.discovered,
      autoRejected: autoDiscovery.rejected,
      unmatchedTop: (() => {
        const knownLookup = buildKnownInterfaceLookup(db);
        return [...unmatchedInterfaceCounts.entries()]
          .filter(([label]) => !isKnownInterfaceClue(label, knownLookup))
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 20)
          .map(([label, count]) => ({ label, count }));
      })(),
    },
    added: allAddedEntries,
    deleted: [],
    summary: {
      evaluated: totalEvaluated,
      admitted: totalAdmitted,
      attachedAsVersion,
      purged: totalPurged,
      skippedKnown,
      refreshedMetadata,
      skippedExcluded,
      retryLater: totalRetryLater,
      deferredBackoff: totalDeferredBackoff,
      provider: llmCfg.provider,
      model: llmCfg.model,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      embedCalls: client.stats.embedCalls,
    },
  };
  db.prepare("INSERT OR REPLACE INTO update_reports VALUES (?, ?, ?)").run(
    reportId,
    nowIso,
    JSON.stringify(reportObj),
  );

  let deletedLocalZips = 0;
  const checkZipRef = db.prepare("SELECT 1 FROM object_versions WHERE zip_key = ? LIMIT 1");
  for (const zipBase of candidatePurgeZips) {
    const gcsKey = toGcsObjectKey(zipBase);
    if (!checkZipRef.get(gcsKey)) {
      const zipFile = path.join(pkgDir, zipBase);
      if (fs.existsSync(zipFile)) {
        fs.unlinkSync(zipFile);
        deletedLocalZips += 1;
      }
    }
  }
  db.exec("INSERT INTO objects_fts(objects_fts) VALUES('optimize')");
  invalidateSearchWarmupSnapshot(db, dbPath);
  await writeSearchWarmupSnapshot(db, dbPath);
  db.close();

  return {
    evaluated: totalEvaluated,
    admitted: totalAdmitted,
    attachedAsVersion,
    purged: totalPurged,
    skippedKnown,
    refreshedMetadata,
    skippedExcluded,
    uploadedZips,
    deletedLocalZips: deletedLocalZips + deferredDeletedLocalZips,
    reportId,
  };
}

async function main(): Promise<void> {
  loadEnv();
  const skipCrawl = process.argv.includes("--skip-crawl");
  const providerIdx = process.argv.indexOf("--provider");
  const providerEq = process.argv.find((a) => a.startsWith("--provider="));
  const rawProvider = providerEq
    ? providerEq.slice("--provider=".length)
    : providerIdx >= 0
      ? process.argv[providerIdx + 1]
      : undefined;
  let provider: SinglePassProvider | undefined;
  if (rawProvider !== undefined) {
    const norm = rawProvider.trim().toLowerCase();
    if (norm !== "glm" && norm !== "gemini") {
      throw new Error(`Unsupported --provider "${rawProvider}" (expected glm | gemini)`);
    }
    provider = norm;
  }

  if (!skipCrawl) {
    runStep("1-2/5 crawl + metadata + packages", "npx", [
      "tsx",
      "src/pipeline/daily-crawl.ts",
      "--only=crawl-skillhub,crawl-clawhub,crawl-investment,crawl-modelscope,crawl-skillssh,crawl-agentskill,refresh-metadata,backfill-packages",
    ]);
  }

  const res = await syncIncrementalObjects({ skipCrawl, provider });
  console.log("\n[daily-refresh] Incremental sync summary:", JSON.stringify(res));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
