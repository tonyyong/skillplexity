#!/usr/bin/env tsx
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../core/env.js";
import { accessProfileFor } from "../access/sidecar.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";
import type { CanonicalSkill, PackageFile, SkillObject } from "../identity/types.js";
import {
  formatEmbeddingDocument,
  GeminiV3Client,
  mapWithConcurrency,
  quantizeInt8,
} from "../core/gemini-client.js";
import {
  buildSkillDecisionInput,
  DEFAULT_V3_THRESHOLDS,
  deriveV3Classification,
  reconcileSkillLanguage,
  SKILL_DECISION_QUESTIONS,
  V3_DECISION_PROMPT_VERSION,
} from "../core/decision-questions.js";
import { extractSkillPackage, type ExtractedSkillPackage } from "../core/package-extract.js";
import {
  buildSkillCardPrompt,
  compileSkillCardV1,
  deriveInstallSummaryFromSources,
  extractStaticFacts,
  isLowTrustMirrorUrl,
  readPackageTextEntriesFromZip,
  resolvePackageZipFile,
  resolveUpstreamUpdatedAt,
  validateSkillCardSemantics,
  verifyPackageZipIntegrity,
  type SkillCardLlmSemantics,
  type SkillCardStaticFacts,
} from "../core/skill-card.js";
import { openV3Db, resolveV3DbPath, upsertFtsRow } from "../core/db.js";
import { auditV3Db } from "./audit-db.js";
import { canonicalizeGitHubUrlPath, repairV3Sources } from "./repair-sources.js";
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
const PACKAGES_DIR = path.join(MODULE_ROOT, "data/corpus/packages");
const OPT_OUT_PATH = path.join(MODULE_ROOT, "data/opt-out-sources.json");

function resolveStagingDbPath(): string {
  const override = process.env.CRAWL_STAGING_DB_PATH?.trim();
  if (override) return path.resolve(override);
  const staging = path.join(MODULE_ROOT, "data/corpus/crawl-staging.db");
  if (fs.existsSync(staging)) return staging;
  return path.join(MODULE_ROOT, "data/corpus/skills.db");
}

interface OptOutEntry {
  objectId?: string;
  fingerprint?: string;
  sourceUrl?: string;
  reason?: string;
  addedAt?: string;
}

function loadOptOutRules(): { fingerprints: Set<string>; urls: Set<string>; objectIds: Set<string> } {
  const fingerprints = new Set<string>();
  const urls = new Set<string>();
  const objectIds = new Set<string>();
  if (!fs.existsSync(OPT_OUT_PATH)) return { fingerprints, urls, objectIds };
  try {
    const entries = JSON.parse(fs.readFileSync(OPT_OUT_PATH, "utf8")) as OptOutEntry[];
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (e.fingerprint) fingerprints.add(e.fingerprint);
        if (e.sourceUrl) urls.add(e.sourceUrl.trim().replace(/\/+$/, "").toLowerCase());
        if (e.objectId) objectIds.add(e.objectId);
      }
    }
  } catch {
  }
  return { fingerprints, urls, objectIds };
}

function runStep(label: string, cmd: string, args: string[], cwd = MODULE_ROOT): void {
  console.log(`\n[daily-v3] ${label}: ${cmd} ${args.join(" ")}`);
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
      `\n[daily-v3] gcs-upload (${chunk.length} ${chunk.length === 1 ? "file" : "files"} -> ${destination})`,
    );
    execUpload(["storage", "cp", ...chunk.map((z) => z.localZip), destination]);
    for (const z of chunk) {
      uploadedZipSet.add(z.zipBase);
      newlyUploaded.push(z.zipBase);
    }
  }
  return newlyUploaded;
}

interface VersionPayload {
  versionId: string;
  skill: CanonicalSkill;
  ext: ExtractedSkillPackage;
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

export function isGeminiSafetyBlock(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\bHTTP\s+(?:408|429|5\d\d)\b/i.test(msg)) return false;
  return /prohibited_content|prohibited use|harm_category|block_?reason|safety_?ratings|blocked by safety|content policy|input blocked|"code"\s*:\s*"safety"/i.test(msg);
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
  const publishedAt = latestVer?.publishedAt
    ? new Date(latestVer.publishedAt).toISOString()
    : new Date(skill.stats.lastUpdated).toISOString();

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
    for (const sid of v.legacySkillIds) {
      const s = skillsById.get(sid);
      if (!s) continue;
      if (s.package?.zipPath) {
        chosen = s;
        break;
      }
      if (!chosen) chosen = s;
    }
    if (!chosen) continue;
    const ext = extractSkillPackage(chosen);
    const fm = extractFrontmatterSignals(ext.skillMd);
    out.push({
      versionId: v.versionId,
      skill: chosen,
      ext,
      isPrimary: v.versionId === obj.primaryVersionId,
      versionLabel: fm.version ?? v.versionLabel ?? "",
      labelSource: fm.version ? "package-frontmatter" : v.labelSource,
      publishedAt: v.publishedAt ?? "",
      selectionReason: v.selectionReason ?? "",
      downloads: v.downloads,
      skillMdSha256: v.skillMdSha256,
      packageSha256: v.packageSha256,
      cleanPackageSha256: computeCleanPackageSha256(ext.files),
      frontmatterName: fm.name,
      homepageUrl: fm.homepage,
    });
  }
  return out;
}

function loadExistingVersionViews(v3Db: DatabaseSync): {
  views: VersionRecordView[];
  byObjectId: Map<string, VersionRecordView>;
  knownCleanShasByObj: Map<string, Set<string>>;
  knownMdShasByObj: Map<string, Set<string>>;
  accessByVerId: Map<string, string | null>;
} {
  const objRows = v3Db
    .prepare(
      `SELECT o.object_id, o.name, o.downloads, o.primary_version_id, o.embedding,
              v.version_label, v.published_at, v.skill_md, v.file_tree_json,
              v.skill_md_sha256, v.clean_package_sha256, v.frontmatter_name, v.access_profile_json
       FROM objects o
       JOIN object_versions v ON v.version_id = o.primary_version_id`,
    )
    .all() as {
      object_id: string;
      name: string;
      downloads: number;
      primary_version_id: string;
      embedding: Uint8Array;
      version_label: string;
      published_at: string;
      skill_md: string;
      file_tree_json: string;
      skill_md_sha256: string | null;
      clean_package_sha256: string | null;
      frontmatter_name: string | null;
      access_profile_json: string | null;
    }[];

  const allVerShas = v3Db
    .prepare("SELECT object_id, version_id, clean_package_sha256, skill_md_sha256, access_profile_json FROM object_versions")
    .all() as {
      object_id: string;
      version_id: string;
      clean_package_sha256: string | null;
      skill_md_sha256: string | null;
      access_profile_json: string | null;
    }[];

  const knownCleanShasByObj = new Map<string, Set<string>>();
  const knownMdShasByObj = new Map<string, Set<string>>();
  const accessByVerId = new Map<string, string | null>();
  for (const r of allVerShas) {
    accessByVerId.set(r.version_id, r.access_profile_json);
    if (r.clean_package_sha256) {
      const s = knownCleanShasByObj.get(r.object_id) ?? new Set<string>();
      s.add(r.clean_package_sha256);
      knownCleanShasByObj.set(r.object_id, s);
    }
    if (r.skill_md_sha256) {
      const s = knownMdShasByObj.get(r.object_id) ?? new Set<string>();
      s.add(r.skill_md_sha256);
      knownMdShasByObj.set(r.object_id, s);
    }
  }

  const srcRows = v3Db
    .prepare("SELECT object_id, version_id, platform, url, stars FROM object_sources")
    .all() as { object_id: string; version_id: string | null; platform: string; url: string; stars: number | null }[];
  const srcByObj = new Map<string, { platforms: Set<string>; sourceKeys: Set<string>; urls: Set<string> }>();
  const starsByObjVer = new Map<string, number>();
  for (const s of srcRows) {
    let e = srcByObj.get(s.object_id);
    if (!e) {
      e = { platforms: new Set(), sourceKeys: new Set(), urls: new Set() };
      srcByObj.set(s.object_id, e);
    }
    e.platforms.add(s.platform);
    e.sourceKeys.add(canonicalSourceKey(s.platform, s.url));
    e.urls.add(s.url);
    if (s.version_id && typeof s.stars === "number" && Number.isFinite(s.stars) && s.stars > 0 && !isLowTrustMirrorUrl(s.url)) {
      const key = `${s.object_id}|${s.version_id}`;
      const prev = starsByObjVer.get(key) ?? 0;
      if (s.stars > prev) starsByObjVer.set(key, s.stars);
    }
  }

  const views: VersionRecordView[] = objRows.map((r) => {
    const files = JSON.parse(r.file_tree_json || "[]") as PackageFile[];
    const fm = extractFrontmatterSignals(r.skill_md);
    const sInfo = srcByObj.get(r.object_id);
    const stars = starsByObjVer.get(`${r.object_id}|${r.primary_version_id}`) ?? 0;
    return {
      objectId: r.object_id,
      name: r.name,
      versionLabel: r.version_label || fm.version || "",
      publishedAt: r.published_at || "",
      downloads: r.downloads,
      stars,
      platforms: [...(sInfo?.platforms ?? [])],
      sourceKeys: [...(sInfo?.sourceKeys ?? [])],
      upstreamUrls: [...(sInfo?.urls ?? [])],
      skillMdSha256: r.skill_md_sha256,
      cleanPackageSha256: r.clean_package_sha256,
      frontmatterName: r.frontmatter_name ?? fm.name,
      homepageUrl: fm.homepage,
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
    accessByVerId,
  };
}

function isCrossPlatformOrSameSlug(a: VersionRecordView, b: VersionRecordView): boolean {
  const platA = new Set(a.platforms);
  if (b.platforms.some((p) => !platA.has(p))) return true;
  return Boolean(a.frontmatterName && b.frontmatterName && a.frontmatterName === b.frontmatterName);
}

export async function syncIncrementalObjects(opts: { skipCrawl: boolean }): Promise<{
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

  const v3Db = openV3Db(resolveV3DbPath(), false);
  const corpusBefore = (v3Db.prepare("SELECT count(*) as c FROM objects").get() as { c: number }).c;
  const { views: existingViews, byObjectId, knownCleanShasByObj, knownMdShasByObj, accessByVerId } =
    loadExistingVersionViews(v3Db);

  const excludedRows = v3Db
    .prepare("SELECT fingerprint, source_url FROM excluded_fingerprints")
    .all() as { fingerprint: string; source_url: string }[];
  const optOuts = loadOptOutRules();
  const excludedFps = new Set([...excludedRows.map((r) => r.fingerprint), ...optOuts.fingerprints]);
  const excludedUrls = new Set([
    ...excludedRows.map((r) => r.source_url.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean),
    ...optOuts.urls,
  ]);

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
  let unmappedSkillsCount = 0;
  for (const [sid, skill] of skillsById) {
    if (coveredSkillIds.has(sid)) continue;
    incomingObjects.push(synthesizeSkillObject(skill));
    unmappedSkillsCount += 1;
  }
  if (unmappedSkillsCount > 0) {
    console.log(`[daily-v3] Picked up ${unmappedSkillsCount} direct skills rows not in legacy skill_objects`);
  }

  interface Candidate {
    obj: SkillObject;
    primaryVer: VersionPayload;
    versions: VersionPayload[];
    view: VersionRecordView;
    deterministicTargetId: string | null;
    fingerprint: string;
    sourceUrl: string;
    summary: string;
    tags: string[];
  }

  let skippedKnown = 0;
  let refreshedMetadata = 0;
  let skippedExcluded = 0;
  const candidates: Candidate[] = [];
  const metadataRefreshes: {
    objectId: string;
    downloads: number;
    installs: number;
    versionId: string;
    accessProfileJson: string | null;
    repairedName: string | null;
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

    obj.name = repairCorruptedSkillName(obj.name, primaryVer.ext.skillMd, primaryVer.frontmatterName);

    const cleanIncomingSources = primaryVer.skill.provenance.sources.filter((s) => !isLowTrustMirrorUrl(s.url));
    const incomingStars = Math.max(0, ...cleanIncomingSources.map((s) => s.githubMeta?.stars ?? 0));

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
      skillMdSha256: primaryVer.skillMdSha256,
      cleanPackageSha256: primaryVer.cleanPackageSha256,
      frontmatterName: primaryVer.frontmatterName,
      homepageUrl: primaryVer.homepageUrl,
      files: primaryVer.ext.files,
      skillMd: primaryVer.ext.skillMd,
    };

    const allSourceUrls = [
      ...new Set(
        versions
          .flatMap((v) => v.skill.provenance.sources.flatMap((s) => [s.url, s.upstreamUrl ?? ""]))
          .map((u) => u.trim().replace(/\/+$/, "").toLowerCase())
          .filter(Boolean),
      ),
    ];
    const sourceUrl = primaryVer.skill.provenance.sources.at(0)?.url ?? "";
    const fingerprint =
      primaryVer.cleanPackageSha256 ?? primaryVer.skillMdSha256 ?? primaryVer.skill.id;
    const urlBlocked = allSourceUrls.some((u) => isUrlExcluded(u, excludedUrls));
    if (excludedFps.has(fingerprint) || optOuts.objectIds.has(obj.objectId) || urlBlocked) {
      skippedExcluded += 1;
      continue;
    }

    const directExisting = byObjectId.get(obj.objectId) ?? null;
    const detMatch = directExisting
      ? { target: directExisting, rule: "same-source-key" as const }
      : matchDeterministicObject(incomingView, existingViews);

    if (detMatch) {
      const targetId = detMatch.target.objectId;
      const hasSameClean =
        Boolean(primaryVer.cleanPackageSha256) &&
        (knownCleanShasByObj.get(targetId)?.has(primaryVer.cleanPackageSha256 ?? "") ?? false);
      const hasSameMd =
        !primaryVer.cleanPackageSha256 &&
        Boolean(primaryVer.skillMdSha256) &&
        (knownMdShasByObj.get(targetId)?.has(primaryVer.skillMdSha256 ?? "") ?? false);

      if (hasSameClean || hasSameMd) {

        const latestAccess = accessProfileFor(primaryVer.skill.id);
        const latestAccessJson = latestAccess ? JSON.stringify(latestAccess) : null;
        const prevAccess = accessByVerId.get(primaryVer.versionId) ?? null;
        const freshDownloads = Math.max(
          obj.downloads,
          detMatch.target.downloads,
          ...versions.map((v) => v.skill.stats.totalDownloads),
        );
        const freshInstalls = Math.max(
          obj.installs,
          ...versions.map((v) => v.skill.stats.totalInstalls ?? 0),
        );
        const repairedExistingName = repairCorruptedSkillName(
          detMatch.target.name,
          detMatch.target.skillMd,
          detMatch.target.frontmatterName,
        );
        const nameNeedsRepair = repairedExistingName !== detMatch.target.name;
        if (
          (latestAccessJson !== null && latestAccessJson !== prevAccess) ||
          freshDownloads > detMatch.target.downloads ||
          nameNeedsRepair
        ) {
          metadataRefreshes.push({
            objectId: targetId,
            downloads: freshDownloads,
            installs: freshInstalls,
            versionId: primaryVer.versionId,
            accessProfileJson: latestAccessJson,
            repairedName: nameNeedsRepair ? repairedExistingName : null,
          });
        }
        skippedKnown += 1;
        continue;
      }
    }

    candidates.push({
      obj,
      primaryVer,
      versions,
      view: incomingView,
      deterministicTargetId: detMatch?.target.objectId ?? null,
      fingerprint,
      sourceUrl,
      summary: primaryVer.skill.classification?.aiSummary || primaryVer.skill.description || "",
      tags: primaryVer.skill.classification?.tags ?? [],
    });
  }

  console.log(
    `[daily-v3] Delta check: ${candidates.length} new/changed objects (${skippedKnown} unchanged, ${metadataRefreshes.length} metadata/access updates, ${skippedExcluded} skipped via excluded_fingerprints).`,
  );

  if (metadataRefreshes.length > 0) {
    const selRefreshVer = v3Db.prepare(
      `SELECT o.object_id, o.name, o.summary, o.language, o.access_pricing, o.first_seen, o.last_updated,
              v.version_id, v.published_at, v.frontmatter_name, v.skill_md, v.entry_path, v.root_dir, v.file_tree_json, v.zip_key,
              v.package_sha256, v.skill_md_sha256, v.llm_semantics_json
       FROM object_versions v
       JOIN objects o ON o.object_id = v.object_id
       WHERE v.version_id = ?`,
    );
    const selRefreshSources = v3Db.prepare(
      "SELECT version_id, platform, url, raw_id, fetched_at FROM object_sources WHERE object_id = ?",
    );
    const selRefreshFacets = v3Db.prepare(
      "SELECT facet_type, value FROM object_facets WHERE object_id = ?",
    );
    const recompiledCards = new Map<string, { staticFactsJson: string; skillCardJson: string }>();
    const repairedFtsDocs = new Map<
      string,
      { name: string; summary: string; tags: string[]; envVars: string[]; skillMd: string }
    >();

    for (const m of metadataRefreshes) {
      if (m.accessProfileJson === null && m.repairedName === null) continue;
      const row = selRefreshVer.get(m.versionId) as
        | {
            object_id: string;
            name: string;
            summary: string;
            language: string;
            access_pricing: string;
            first_seen: string | null;
            last_updated: string;
            version_id: string;
            published_at: string | null;
            frontmatter_name: string | null;
            skill_md: string;
            entry_path: string | null;
            root_dir: string;
            file_tree_json: string;
            zip_key: string | null;
            package_sha256: string | null;
            skill_md_sha256: string | null;
            llm_semantics_json: string | null;
          }
        | undefined;
      if (!row) continue;

      const effectiveName = m.repairedName ?? repairCorruptedSkillName(row.name, row.skill_md, row.frontmatter_name);
      const facets = selRefreshFacets.all(row.object_id) as { facet_type: string; value: string }[];
      if (effectiveName !== row.name) {
        repairedFtsDocs.set(row.object_id, {
          name: effectiveName,
          summary: row.summary,
          tags: facets.filter((f) => f.facet_type === "tag").map((f) => f.value),
          envVars: facets.filter((f) => f.facet_type === "env_var").map((f) => f.value),
          skillMd: row.skill_md,
        });
      }
      if (m.accessProfileJson === null) continue;

      try {
        const localZip = resolvePackageZipFile(row.zip_key, PACKAGES_DIR);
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
        const { staticFacts, promptContext } = extractStaticFacts({
          name: effectiveName,
          language: row.language || "en",
          skillMd: row.skill_md,
          entryPath: row.entry_path,
          fileTreeJson: row.file_tree_json,
          accessProfileJson: m.accessProfileJson,
          zipEntries,
        });
        let llmSemantics: SkillCardLlmSemantics | null = null;
        if (row.llm_semantics_json) {
          try {
            const parsed = JSON.parse(row.llm_semantics_json) as unknown;
            const checked = validateSkillCardSemantics(parsed);
            if (checked.ok) llmSemantics = checked.semantics;
          } catch {
          }
        }
        const srcs = selRefreshSources.all(row.object_id) as {
          version_id: string | null;
          platform: string;
          url: string;
          raw_id: string;
          fetched_at: string | null;
        }[];
        const installSummary = deriveInstallSummaryFromSources(
          srcs.map((s) => ({ versionId: s.version_id, platform: s.platform, url: s.url, rawId: s.raw_id })),
          row.version_id,
        );
        const primaryFetches = srcs
          .filter((s) => s.version_id === row.version_id)
          .map((s) => s.fetched_at);
        const allFetches = srcs.map((s) => s.fetched_at).filter((v): v is string => Boolean(v)).sort();
        const latestFetched = allFetches.at(-1);
        const card = compileSkillCardV1(staticFacts, llmSemantics, {
          objectId: row.object_id,
          versionId: row.version_id,
          name: effectiveName,
          language: row.language || "en",
          summaryFallback: row.summary,
          upstreamUpdatedAt: resolveUpstreamUpdatedAt(row.published_at, primaryFetches),
          indexedAt: (latestFetched || row.first_seen || "unknown").slice(0, 10),
          accessTier: row.access_pricing || "free",
          markets: facets.filter((f) => f.facet_type === "market").map((f) => f.value),
          assetClasses: facets.filter((f) => f.facet_type === "asset_class").map((f) => f.value),
          family: facets.find((f) => f.facet_type === "family")?.value ?? "Neutral",
          installReadiness: installSummary.readiness,
          installMethods: installSummary.methods,
          groundingText: promptContext.groundingText,
        });
        recompiledCards.set(m.versionId, {
          staticFactsJson: JSON.stringify(staticFacts),
          skillCardJson: JSON.stringify(card),
        });
      } catch {
      }
    }

    v3Db.exec("BEGIN");
    try {
      const updObjStats = v3Db.prepare("UPDATE objects SET downloads = ?, installs = MAX(installs, ?) WHERE object_id = ?");
      const updObjName = v3Db.prepare("UPDATE objects SET name = ? WHERE object_id = ?");
      const updVerAccess = v3Db.prepare(
        "UPDATE object_versions SET access_profile_json = ?, static_facts_json = NULL, skill_card_json = NULL WHERE version_id = ?",
      );
      const updVerAccessWithCard = v3Db.prepare(
        "UPDATE object_versions SET access_profile_json = ?, static_facts_json = ?, skill_card_json = ? WHERE version_id = ?",
      );
      for (const m of metadataRefreshes) {
        updObjStats.run(m.downloads, m.installs, m.objectId);
        const ftsDoc = repairedFtsDocs.get(m.objectId);
        if (ftsDoc) {
          updObjName.run(ftsDoc.name, m.objectId);
          upsertFtsRow(v3Db, {
            objectId: m.objectId,
            name: ftsDoc.name,
            summary: ftsDoc.summary,
            tags: ftsDoc.tags,
            envVars: ftsDoc.envVars,
            skillMd: ftsDoc.skillMd,
          });
        }
        if (m.accessProfileJson !== null) {
          const compiled = recompiledCards.get(m.versionId);
          if (compiled) {
            updVerAccessWithCard.run(m.accessProfileJson, compiled.staticFactsJson, compiled.skillCardJson, m.versionId);
          } else {
            updVerAccess.run(m.accessProfileJson, m.versionId);
          }
        }
        refreshedMetadata += 1;
      }
      v3Db.exec("COMMIT");
    } catch (err) {
      try {
        v3Db.exec("ROLLBACK");
      } catch {
      }
      v3Db.close();
      throw err;
    }
  }

  if (candidates.length === 0) {
    const integrityRepair = repairV3Sources(v3Db);
    const integrityAudit = auditV3Db(v3Db);
    const nowIso = new Date().toISOString();
    const reportId = nowIso.replace(/[:.]/g, "-");
    v3Db
      .prepare("INSERT OR REPLACE INTO update_reports VALUES (?, ?, ?)")
      .run(
        reportId,
        nowIso,
        JSON.stringify({
          date: nowIso.slice(0, 10),
          runAt: nowIso,
          generatedAt: nowIso,
          pipeline: "daily-refresh-v3",
          promptVersion: V3_DECISION_PROMPT_VERSION,
          corpusBefore,
          corpusAfter: corpusBefore,
          netDelta: 0,
          integrity: {
            ok: integrityAudit.ok,
            errorCount: integrityAudit.errorCount,
            warnCount: integrityAudit.warnCount,
            repaired: integrityRepair,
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
            decide: "noop",
            gcs: "noop",
            index: "ok",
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
            decisionInputTokens: 0,
            decisionOutputTokens: 0,
          },
        }),
      );
    v3Db.close();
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

  const client = new GeminiV3Client();
  const nowIso = new Date().toISOString();
  const batchSize = Math.max(1, parseInt(process.env.REFRESH_BATCH_SIZE ?? "150", 10) || 150);
  const decideConcurrency = Math.max(1, parseInt(process.env.REFRESH_DECIDE_CONCURRENCY ?? "8", 10) || 8);
  const totalBatches = Math.ceil(candidates.length / batchSize);

  const upsertObj = v3Db.prepare(`
    INSERT INTO objects (
      object_id, name, author, summary, primary_version_id, group_kind,
      content_type, auth_tier, cost_status, access_pricing, verification_level, language, quality_score,
      downloads, installs, source_count, version_count, first_seen, last_updated,
      links_json, decision_meta_json, embedding
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(object_id) DO UPDATE SET
      name = excluded.name,
      author = excluded.author,
      summary = excluded.summary,
      primary_version_id = excluded.primary_version_id,
      group_kind = excluded.group_kind,
      content_type = excluded.content_type,
      auth_tier = excluded.auth_tier,
      cost_status = excluded.cost_status,
      access_pricing = excluded.access_pricing,
      verification_level = excluded.verification_level,
      language = excluded.language,
      quality_score = excluded.quality_score,
      downloads = MAX(objects.downloads, excluded.downloads),
      installs = MAX(objects.installs, excluded.installs),
      source_count = excluded.source_count,
      version_count = excluded.version_count,
      last_updated = excluded.last_updated,
      decision_meta_json = excluded.decision_meta_json,
      embedding = excluded.embedding
  `);

  const upsertVer = v3Db.prepare(`
    INSERT INTO object_versions (
      version_id, object_id, skill_id, version_label, label_source, published_at,
      selection_reason, is_primary, downloads, skill_md, entry_path, root_dir,
      file_tree_json, fingerprint_json, zip_key, package_sha256, clean_package_sha256,
      skill_md_sha256, frontmatter_name, access_profile_json,
      static_facts_json, llm_semantics_json, skill_card_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(version_id) DO UPDATE SET
      object_id = excluded.object_id,
      skill_id = excluded.skill_id,
      version_label = excluded.version_label,
      label_source = excluded.label_source,
      published_at = excluded.published_at,
      selection_reason = excluded.selection_reason,
      is_primary = CASE WHEN excluded.is_primary = 1 THEN 1 ELSE object_versions.is_primary END,
      downloads = excluded.downloads,
      skill_md = excluded.skill_md,
      entry_path = excluded.entry_path,
      root_dir = excluded.root_dir,
      file_tree_json = excluded.file_tree_json,
      fingerprint_json = excluded.fingerprint_json,
      zip_key = excluded.zip_key,
      package_sha256 = excluded.package_sha256,
      clean_package_sha256 = excluded.clean_package_sha256,
      skill_md_sha256 = excluded.skill_md_sha256,
      frontmatter_name = excluded.frontmatter_name,
      access_profile_json = COALESCE(excluded.access_profile_json, object_versions.access_profile_json),
      static_facts_json = COALESCE(excluded.static_facts_json, object_versions.static_facts_json),
      llm_semantics_json = COALESCE(excluded.llm_semantics_json, object_versions.llm_semantics_json),
      skill_card_json = COALESCE(excluded.skill_card_json, object_versions.skill_card_json)
  `);

  const insSrc = v3Db.prepare(`
    INSERT INTO object_sources (
      object_id, version_id, platform, url, raw_id, author, downloads,
      stars, forks, license, safety_json, ai_eval_json, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const delFacets = v3Db.prepare("DELETE FROM object_facets WHERE object_id = ?");
  const insFacet = v3Db.prepare("INSERT OR IGNORE INTO object_facets VALUES (?, ?, ?, ?)");
  const resetPrimaryVer = v3Db.prepare("UPDATE object_versions SET is_primary = 0 WHERE object_id = ?");
  const upsertLegacy = v3Db.prepare("INSERT OR REPLACE INTO legacy_id_map VALUES (?, ?, ?, ?)");
  const ignoreLegacy = v3Db.prepare("INSERT OR IGNORE INTO legacy_id_map VALUES (?, ?, ?, ?)");
  const selObjSources = v3Db.prepare(
    "SELECT version_id, platform, url, raw_id, fetched_at FROM object_sources WHERE object_id = ?",
  );
  const updVerCard = v3Db.prepare("UPDATE object_versions SET skill_card_json = ? WHERE version_id = ?");
  const cntVerStmt = v3Db.prepare("SELECT count(*) AS c FROM object_versions WHERE object_id = ?");
  const cntSrcStmt = v3Db.prepare("SELECT count(DISTINCT platform || '|' || url) AS c FROM object_sources WHERE object_id = ?");
  const updObjCounts = v3Db.prepare(
    "UPDATE objects SET version_count = ?, source_count = ?, group_kind = ? WHERE object_id = ?",
  );
  const insExcluded = v3Db.prepare(
    `INSERT OR REPLACE INTO excluded_fingerprints (
      fingerprint, object_id, skill_id, name, source_url, reason,
      is_investment_prob, is_substantive_prob, excluded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const checkLiveExcluded = v3Db.prepare(
    `SELECT 1 FROM excluded_fingerprints
     WHERE fingerprint = ? OR object_id = ? OR source_url = ?
     LIMIT 1`,
  );

  const bucket = getGcsBucketName();
  const uploadedZips: string[] = [];
  const uploadedZipSet = new Set<string>();
  const candidatePurgeZips = new Set<string>();
  const allAddedEntries: { name: string; source: string; assetClass: string | null; updated: boolean }[] = [];
  let totalEvaluated = 0;
  let totalAdmitted = 0;
  let totalPurged = 0;
  let attachedAsVersion = 0;
  let totalRetryLater = 0;

  for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
    const batch = candidates.slice(batchIdx * batchSize, (batchIdx + 1) * batchSize);
    const batchAdmitted: {
      c: Candidate;
      derived: ReturnType<typeof deriveV3Classification>;
      inputTokens: number;
      targetObjectId: string;
      isCrossPlatformMerge: boolean;
      decisionNewerHint?: "a_newer" | "b_newer" | "same_or_unclear";
    }[] = [];
    const batchPurged: { c: Candidate; reason: string; invProb: number | null; subProb: number | null }[] = [];
    let batchRetryLater = 0;

    await mapWithConcurrency(batch, decideConcurrency, async (c) => {
      if (c.primaryVer.ext.skillMd.trim().length < 80) {
        batchPurged.push({ c, reason: "empty-or-tiny-skill-md", invProb: null, subProb: null });
        return;
      }
      const scriptFileCount = c.primaryVer.ext.files.filter((f) =>
        /\.(?:py|js|mjs|cjs|ts|tsx|jsx|sh|bash|rb|go|r)$/i.test(f.path),
      ).length;
      if (
        c.primaryVer.ext.packageCompleteness === "complete" &&
        scriptFileCount === 0 &&
        isPureMcpServerWrapper(c.obj.name, c.primaryVer.ext.skillMd, 0)
      ) {
        batchPurged.push({ c, reason: "pure-mcp-server-wrapper", invProb: null, subProb: null });
        return;
      }
      const input = buildSkillDecisionInput({
        objectId: c.obj.objectId,
        name: c.obj.name,
        summary: c.summary,
        tags: c.tags,
        files: c.primaryVer.ext.files.map((f) => f.path),
        envVars: c.primaryVer.ext.envVars,
        skillMd: c.primaryVer.ext.skillMd,
        packageCompleteness: c.primaryVer.ext.packageCompleteness,
        packageIncompleteReason: c.primaryVer.ext.packageIncompleteReason,
        omittedFileCount: c.primaryVer.ext.omittedFileCount,
      });
      try {
        const res = await client.decide(input, SKILL_DECISION_QUESTIONS);
        const derived = deriveV3Classification(res.answers, DEFAULT_V3_THRESHOLDS);
        derived.language = reconcileSkillLanguage(derived.language, c.obj.name, c.summary);
        if (derived.admitted) {
          batchAdmitted.push({
            c,
            derived,
            inputTokens: res.usage.total_input_tokens,
            targetObjectId: c.deterministicTargetId ?? c.obj.objectId,
            isCrossPlatformMerge: c.deterministicTargetId !== null,
          });
        } else {
          batchPurged.push({
            c,
            reason:
              derived.isInvestmentProb < DEFAULT_V3_THRESHOLDS.isInvestment
                ? `non-investment (p=${derived.isInvestmentProb.toFixed(2)})`
                : `non-substantive (p=${derived.isSubstantiveProb.toFixed(2)})`,
            invProb: derived.isInvestmentProb,
            subProb: derived.isSubstantiveProb,
          });
        }
      } catch (err) {
        if (isGeminiSafetyBlock(err)) {
          console.warn(`[daily-v3] Safety-blocked candidate "${c.obj.name}" (${c.obj.objectId}) -> excluded`);
          batchPurged.push({ c, reason: "gemini-prohibited-content", invProb: null, subProb: null });
        } else {
          batchRetryLater += 1;
          console.warn(
            `[daily-v3] Skipping "${c.obj.name}" after decision error (will retry next run):`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    });

    const primaryCards = new Map<
      string,
      { staticFacts: SkillCardStaticFacts; llmSemantics: SkillCardLlmSemantics | null; groundingText: string }
    >();
    await mapWithConcurrency(batchAdmitted, 8, async ({ c, derived }) => {
      const pv = c.primaryVer;
      const accessProfile = accessProfileFor(pv.skill.id);
      const localZip = resolvePackageZipFile(pv.ext.zipPath, PACKAGES_DIR);
      let zipEntries = null;
      if (
        localZip &&
        verifyPackageZipIntegrity(localZip, {
          rootDir: pv.skill.package?.rootDir ?? "",
          entryPath: pv.ext.entryPath,
          packageSha256: pv.packageSha256,
          skillMdSha256: pv.skillMdSha256,
        })
      ) {
        try {
          zipEntries = readPackageTextEntriesFromZip(localZip, pv.skill.package?.rootDir ?? "");
        } catch {
          zipEntries = null;
        }
      }
      let extracted: ReturnType<typeof extractStaticFacts>;
      try {
        extracted = extractStaticFacts({
          name: c.obj.name,
          language: derived.language,
          skillMd: pv.ext.skillMd,
          entryPath: pv.ext.entryPath,
          fileTreeJson: JSON.stringify(pv.ext.files),
          accessProfileJson: accessProfile ? JSON.stringify(accessProfile) : null,
          zipEntries,
        });
      } catch (err) {
        console.warn(
          `[daily-v3] Static package extraction fallback to metadata-only for "${c.obj.name}":`,
          err instanceof Error ? err.message : String(err),
        );
        extracted = extractStaticFacts({
          name: c.obj.name,
          language: derived.language,
          skillMd: pv.ext.skillMd,
          entryPath: pv.ext.entryPath,
          fileTreeJson: "[]",
          accessProfileJson: null,
          zipEntries: null,
        });
      }
      const { staticFacts, promptContext } = extracted;

      let llmSemantics: SkillCardLlmSemantics | null = null;
      try {
        const prompt = buildSkillCardPrompt(staticFacts, promptContext, false);
        const res = await client.extractSkillCardSemantics(prompt);
        llmSemantics = res.semantics;
        if (res.semantics.summary) {
          c.summary = res.semantics.summary;
          derived.language = reconcileSkillLanguage(derived.language, c.obj.name, c.summary);
        }
        if (res.semantics.tags.length > 0 && c.tags.length === 0) {
          c.tags = res.semantics.tags;
        }
      } catch (err) {
        console.warn(
          `[daily-v3] Skill-card extraction fallback to static-only for "${c.obj.name}":`,
          err instanceof Error ? err.message : String(err),
        );
      }

      primaryCards.set(pv.versionId, {
        staticFacts,
        llmSemantics,
        groundingText: promptContext.groundingText,
      });
    });

    const embedDocs = batchAdmitted.map(({ c, derived }) =>
      formatEmbeddingDocument(
        c.obj.name,
        [
          c.summary,
          c.tags.length > 0 ? `Tags: ${c.tags.join(", ")}` : "",
          derived.markets.length > 0 ? `Markets: ${derived.markets.join(", ")}` : "",
          c.primaryVer.ext.envVars.length > 0 ? `Env: ${c.primaryVer.ext.envVars.join(", ")}` : "",
          c.primaryVer.ext.skillMd.slice(0, 1800),
        ]
          .filter(Boolean)
          .join("\n"),
      ),
    );
    let embedVectors: (Float32Array | null)[] = [];
    if (batchAdmitted.length > 0) {
      try {
        embedVectors = await client.batchEmbedTexts(embedDocs, 768, 40);
      } catch (batchErr) {
        console.warn(
          "[daily-v3] Batch embed failed, falling back to per-item embedding:",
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
                `[daily-v3] Skipping "${bad.c.obj.name}" after embed error (will retry next run):`,
                itemErr instanceof Error ? itemErr.message : String(itemErr),
              );
            }
            return null;
          }
        });
      }
    }

    const readyAdmitted: { entry: (typeof batchAdmitted)[number]; vec: Float32Array }[] = [];
    for (let i = 0; i < batchAdmitted.length; i += 1) {
      const vec = embedVectors[i];
      if (!vec) continue;
      readyAdmitted.push({ entry: batchAdmitted[i], vec });
    }

    const committedAdmitted: { entry: (typeof batchAdmitted)[number]; vec: Float32Array }[] = [];
    for (const item of readyAdmitted) {
      const { entry, vec } = item;
      if (entry.isCrossPlatformMerge) {
        attachedAsVersion += 1;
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
          const lineage = await judgeCrossPlatformLineage(
            client,
            entry.c.view,
            cand.target,
            cand.sharedFiles,
          );
          if (lineage.sameSkillLineage) {
            entry.targetObjectId = cand.target.objectId;
            entry.isCrossPlatformMerge = true;
            entry.decisionNewerHint = lineage.whichIsNewer;
            attachedAsVersion += 1;
            console.log(
              `[daily-refresh] Cross-platform version merged: "${entry.c.obj.name}" -> "${cand.target.name}" (${cand.target.objectId}, p=${lineage.sameSkillProb.toFixed(2)}, ${lineage.whichIsNewer})`,
            );
            break;
          }
        } catch (err) {
          if (!isGeminiSafetyBlock(err)) {
            lineageTransientError = true;
            batchRetryLater += 1;
            console.warn(
              `[daily-v3] Deferring "${entry.c.obj.name}" after transient lineage error (will retry next run):`,
              err instanceof Error ? err.message : String(err),
            );
            break;
          }
          console.warn(
            `[daily-v3] Lineage check safety-blocked for "${entry.c.obj.name}":`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      if (lineageTransientError) continue;
      committedAdmitted.push(item);
      if (!entry.isCrossPlatformMerge) {
        existingViews.push(entry.c.view);
      }
    }

    if (bucket) {
      const batchLocalZips: string[] = [];
      for (const { entry } of committedAdmitted) {
        for (const v of entry.c.versions) {
          if (!v.ext.zipPath) continue;
          const zipBase = path.basename(v.ext.zipPath);
          if (uploadedZipSet.has(zipBase)) continue;
          const localZip = path.join(PACKAGES_DIR, zipBase);
          if (fs.existsSync(localZip)) {
            batchLocalZips.push(localZip);
          }
        }
      }
      const batchUploaded = uploadBatchZipsToGcs(bucket, batchLocalZips, uploadedZipSet);
      uploadedZips.push(...batchUploaded);
    }

    let batchActuallyAdmitted = 0;
    v3Db.exec("BEGIN IMMEDIATE");
    try {
      for (const { entry, vec } of committedAdmitted) {
        const { c, derived, inputTokens, targetObjectId, isCrossPlatformMerge, decisionNewerHint } = entry;
        const excludedNow =
          checkLiveExcluded.get(c.fingerprint, targetObjectId, c.sourceUrl) !== undefined ||
          checkLiveExcluded.get(c.fingerprint, c.obj.objectId, c.sourceUrl) !== undefined ||
          c.versions.some((v) =>
            v.skill.provenance.sources.some((s) => {
              const cleanUrl = canonicalizeGitHubUrlPath(s.url) ?? s.url;
              return (
                checkLiveExcluded.get(c.fingerprint, targetObjectId, s.url) !== undefined ||
                (cleanUrl !== s.url && checkLiveExcluded.get(c.fingerprint, targetObjectId, cleanUrl) !== undefined)
              );
            }),
          );
        if (excludedNow) {
          skippedExcluded += 1;
          continue;
        }
        batchActuallyAdmitted += 1;
        const emb = quantizeInt8(vec);
        const ps = c.primaryVer.skill;

        const existingTarget = byObjectId.get(targetObjectId);
        let incomingWinsPrimary = true;
        if (isCrossPlatformMerge && existingTarget) {
          const incAuthorCount = c.primaryVer.ext.files.filter((f) => !isPlatformWrapperFile(f.path)).length;
          const exAuthorCount = existingTarget.files.filter((f) => !isPlatformWrapperFile(f.path)).length;
          incomingWinsPrimary =
            comparePrimaryVersion(
              {
                versionLabel: c.primaryVer.versionLabel,
                authorFileCount: incAuthorCount,
                downloads: c.obj.downloads,
                stars: c.view.stars ?? 0,
                publishedAt: c.primaryVer.publishedAt,
              },
              {
                versionLabel: existingTarget.versionLabel,
                authorFileCount: exAuthorCount,
                downloads: existingTarget.downloads,
                stars: existingTarget.stars ?? 0,
                publishedAt: existingTarget.publishedAt,
              },
              decisionNewerHint,
            ) < 0;
        }

        if (!existingTarget || incomingWinsPrimary) {
          upsertObj.run(
            targetObjectId,
            c.obj.name,
            ps.author ?? "",
            c.summary,
            c.primaryVer.versionId,
            c.versions.length > 1 || isCrossPlatformMerge ? "multi-version" : "single",
            derived.contentType,
            derived.authTier,
            derived.costStatus,
            derived.accessPricing,
            c.primaryVer.ext.skillMdSource === "zip"
              ? c.primaryVer.ext.packageCompleteness === "partial"
                ? "partial-package"
                : "code-inspected"
              : "doc-claimed",
            derived.language,
            Number(derived.qualityScore.toFixed(3)),
            c.obj.downloads,
            c.obj.installs,
            c.obj.sources.length,
            c.versions.length,
            String(ps.stats.firstSeen),
            c.primaryVer.publishedAt || String(ps.stats.lastUpdated),
            JSON.stringify(c.obj.links),
            JSON.stringify({
              model: client.decisionModel,
              promptVersion: V3_DECISION_PROMPT_VERSION,
              decidedAt: nowIso,
              inputTokens,
            }),
            emb,
          );

          delFacets.run(targetObjectId);
          for (const m of derived.markets) insFacet.run(targetObjectId, "market", m, 1.0);
          for (const a of derived.assetClasses) insFacet.run(targetObjectId, "asset_class", a, 1.0);
          for (const f of derived.families) insFacet.run(targetObjectId, "family", f, 1.0);
          for (const t of c.tags) {
            if (t.trim()) insFacet.run(targetObjectId, "tag", t.trim(), 1.0);
          }
          for (const ev of c.primaryVer.ext.envVars) insFacet.run(targetObjectId, "env_var", ev, 1.0);
          const canonicalView = { ...c.view, objectId: targetObjectId, embedding: vec };
          byObjectId.set(targetObjectId, canonicalView);
          const viewIdx = existingViews.findIndex((v) => v.objectId === targetObjectId);
          if (viewIdx >= 0) existingViews[viewIdx] = canonicalView;
          else existingViews.push(canonicalView);
        }

        if (incomingWinsPrimary) {
          resetPrimaryVer.run(targetObjectId);
        }
        for (const v of c.versions) {
          const zipKey = v.ext.zipPath ? toGcsObjectKey(v.ext.zipPath) : null;
          const accessProfile = accessProfileFor(v.skill.id);
          const vSrc = v.skill.provenance.sources.at(0);
          const cardBundle = primaryCards.get(v.versionId);
          upsertVer.run(
            v.versionId,
            targetObjectId,
            v.skill.id,
            v.versionLabel,
            v.labelSource,
            v.publishedAt,
            v.selectionReason,
            incomingWinsPrimary && v.isPrimary ? 1 : 0,
            v.downloads,
            v.ext.skillMd,
            v.ext.entryPath,
            v.skill.package?.rootDir ?? "",
            JSON.stringify(v.ext.files),
            JSON.stringify({
              skillMdSha256: v.skillMdSha256 ?? vSrc?.skillMdSha256 ?? null,
              packageSha256: v.packageSha256 ?? vSrc?.packageSha ?? null,
              cleanPackageSha256: v.cleanPackageSha256,
              fuzzyHash: vSrc?.fuzzyHash ?? null,
              tokenCount: vSrc?.tokenCount ?? v.skill.quality.tokenCount,
              packageFetchMethod: v.ext.packageFetchMethod,
              packageCompleteness: v.ext.packageCompleteness,
              packageIncompleteReason: v.ext.packageIncompleteReason,
              omittedFileCount: v.ext.omittedFileCount,
            }),
            zipKey,
            v.packageSha256,
            v.cleanPackageSha256,
            v.skillMdSha256,
            v.frontmatterName,
            accessProfile ? JSON.stringify(accessProfile) : null,
            cardBundle ? JSON.stringify(cardBundle.staticFacts) : null,
            cardBundle?.llmSemantics ? JSON.stringify(cardBundle.llmSemantics) : null,
            null,
          );
          upsertLegacy.run(v.skill.id, targetObjectId, v.versionId, "daily-v3");
        }

        for (const sid of c.obj.legacySkillIds) {
          ignoreLegacy.run(sid, targetObjectId, c.primaryVer.versionId, "daily-v3-legacy");
        }
        if (targetObjectId !== c.obj.objectId) {
          upsertLegacy.run(c.obj.objectId, targetObjectId, c.primaryVer.versionId, "daily-v3-merged");
        }

        const existingSrcKeys = new Set(
          (selObjSources.all(targetObjectId) as { version_id: string | null; platform: string; url: string; raw_id: string }[]).map(
            (s) => `${s.version_id ?? ""}|${s.platform}|${s.url}`,
          ),
        );
        for (const v of c.versions) {
          for (const s of v.skill.provenance.sources) {
            const cleanUrl = canonicalizeGitHubUrlPath(s.url) ?? s.url;
            const key = `${v.versionId}|${s.platform}|${cleanUrl}`;
            if (existingSrcKeys.has(key)) continue;
            existingSrcKeys.add(key);
            insSrc.run(
              targetObjectId,
              v.versionId,
              s.platform,
              cleanUrl,
              s.repo ?? s.path,
              resolveSourceAuthor(s, v.skill),
              s.githubMeta?.downloads ?? 0,
              s.githubMeta?.stars ?? null,
              s.githubMeta?.forks ?? null,
              s.githubMeta?.license ?? null,
              s.safety ? JSON.stringify(s.safety) : null,
              s.sourceEvaluation ? JSON.stringify(s.sourceEvaluation) : null,
              String(s.crawledAt),
            );
          }
        }

        const primaryCardBundle = primaryCards.get(c.primaryVer.versionId);
        if (primaryCardBundle) {
          const settledSources = selObjSources.all(targetObjectId) as {
            version_id: string | null;
            platform: string;
            url: string;
            raw_id: string;
            fetched_at: string | null;
          }[];
          const settledInstall = deriveInstallSummaryFromSources(
            settledSources.map((s) => ({
              versionId: s.version_id,
              platform: s.platform,
              url: s.url,
              rawId: s.raw_id,
            })),
            c.primaryVer.versionId,
          );
          const compiledCard = compileSkillCardV1(
            primaryCardBundle.staticFacts,
            primaryCardBundle.llmSemantics,
            {
              objectId: targetObjectId,
              versionId: c.primaryVer.versionId,
              name: c.obj.name,
              language: derived.language,
              summaryFallback: c.summary,
              upstreamUpdatedAt: resolveUpstreamUpdatedAt(
                c.primaryVer.publishedAt,
                settledSources.filter((s) => s.version_id === c.primaryVer.versionId).map((s) => s.fetched_at),
              ),
              indexedAt: nowIso.slice(0, 10),
              accessTier: derived.accessPricing,
              markets: derived.markets,
              assetClasses: derived.assetClasses,
              family: derived.families[0] ?? "Neutral",
              installReadiness: settledInstall.readiness,
              installMethods: settledInstall.methods,
              groundingText: primaryCardBundle.groundingText,
            },
          );
          updVerCard.run(JSON.stringify(compiledCard), c.primaryVer.versionId);
        }

        const verCount = (cntVerStmt.get(targetObjectId) as { c: number }).c;
        const srcCount = (cntSrcStmt.get(targetObjectId) as { c: number }).c;
        updObjCounts.run(verCount, srcCount, verCount > 1 ? "multi-version" : "single", targetObjectId);

        if (!existingTarget || incomingWinsPrimary) {
          upsertFtsRow(v3Db, {
            objectId: targetObjectId,
            name: c.obj.name,
            summary: c.summary,
            tags: c.tags,
            envVars: c.primaryVer.ext.envVars,
            skillMd: c.primaryVer.ext.skillMd,
          });
        }

        allAddedEntries.push({
          name: c.obj.name,
          source: c.primaryVer.skill.provenance.sources.at(0)?.platform ?? "unknown",
          assetClass: derived.assetClasses.at(0) ?? null,
          updated: isCrossPlatformMerge || c.deterministicTargetId !== null,
        });
      }

      for (const p of batchPurged) {
        insExcluded.run(
          p.c.fingerprint,
          p.c.obj.objectId,
          p.c.primaryVer.skill.id,
          p.c.obj.name,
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
      v3Db.exec("COMMIT");
    } catch (err) {
      try {
        v3Db.exec("ROLLBACK");
      } catch {
      }
      v3Db.close();
      throw err;
    }

    totalAdmitted += batchActuallyAdmitted;
    totalPurged += batchPurged.length;
    totalRetryLater += batchRetryLater;
    totalEvaluated += batchActuallyAdmitted + batchPurged.length;
    console.log(
      `[daily-v3] Batch ${batchIdx + 1}/${totalBatches} committed (${Math.min((batchIdx + 1) * batchSize, candidates.length)}/${candidates.length}): +${batchActuallyAdmitted} admitted, ${batchPurged.length} purged${batchRetryLater > 0 ? `, ${batchRetryLater} retry-later` : ""} (cumulative: ${totalAdmitted} admitted, ${totalPurged} purged)`,
    );
  }

  const integrityRepair = repairV3Sources(v3Db);
  const integrityAudit = auditV3Db(v3Db);
  if (!integrityAudit.ok) {
    console.warn(
      "[daily-v3] Post-refresh DB audit warnings/errors:",
      integrityAudit.checks
        .filter((c) => c.severity === "error" && c.count > 0)
        .map((c) => `${c.id}=${c.count}`)
        .join(", "),
    );
  }

  const corpusAfter = (v3Db.prepare("SELECT count(*) as c FROM objects").get() as { c: number }).c;
  const netDelta = corpusAfter - corpusBefore;
  const reportId = nowIso.replace(/[:.]/g, "-");
  const newCount = allAddedEntries.filter((e) => !e.updated).length;
  const updatedCount = allAddedEntries.filter((e) => e.updated).length;

  const reportObj = {
    date: nowIso.slice(0, 10),
    runAt: nowIso,
    generatedAt: nowIso,
    pipeline: "daily-refresh-v3",
    promptVersion: V3_DECISION_PROMPT_VERSION,
    corpusBefore,
    corpusAfter,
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
      decide: totalRetryLater > 0 ? "partial" : "ok",
      gcs: uploadedZips.length > 0 ? "ok" : "noop",
      index: "ok",
      audit: integrityAudit.ok ? "ok" : "warn",
    },
    integrity: {
      ok: integrityAudit.ok,
      errorCount: integrityAudit.errorCount,
      warnCount: integrityAudit.warnCount,
      repaired: integrityRepair,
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
      decisionInputTokens: client.stats.decisionInputTokens,
      decisionOutputTokens: client.stats.decisionOutputTokens,
    },
  };
  v3Db
    .prepare("INSERT OR REPLACE INTO update_reports VALUES (?, ?, ?)")
    .run(reportId, nowIso, JSON.stringify(reportObj));

  let deletedLocalZips = 0;
  const checkZipRef = v3Db.prepare("SELECT 1 FROM object_versions WHERE zip_key = ? LIMIT 1");
  for (const zipBase of candidatePurgeZips) {
    const gcsKey = toGcsObjectKey(zipBase);
    const stillUsed = checkZipRef.get(gcsKey);
    if (!stillUsed) {
      const zipFile = path.join(PACKAGES_DIR, zipBase);
      if (fs.existsSync(zipFile)) {
        fs.unlinkSync(zipFile);
        deletedLocalZips += 1;
      }
    }
  }
  v3Db.close();

  return {
    evaluated: totalEvaluated,
    admitted: totalAdmitted,
    attachedAsVersion,
    purged: totalPurged,
    skippedKnown,
    refreshedMetadata,
    skippedExcluded,
    uploadedZips,
    deletedLocalZips,
    reportId,
  };
}

async function main(): Promise<void> {
  loadEnv();
  const skipCrawl = process.argv.includes("--skip-crawl");

  if (!skipCrawl) {
    runStep("1-2/5 crawl + metadata + packages + access", "npx", [
      "tsx",
      "src/pipeline/daily-crawl.ts",
      "--only=crawl-skillhub,crawl-clawhub,crawl-investment,crawl-modelscope,crawl-skillssh,crawl-agentskill,refresh-metadata,backfill-packages,scan-access",
    ]);
  }

  const res = await syncIncrementalObjects({ skipCrawl });
  console.log("\n[daily-refresh] Incremental sync summary:", JSON.stringify(res));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
