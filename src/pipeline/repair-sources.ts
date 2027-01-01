#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadEnv } from "../core/env.js";
import { resolveV3DbPath } from "../core/db.js";
import { getLinkedInterfacesForVersion, recomputeLinkedSkillCounts } from "../core/interface-catalog.js";
import { clearSearchWarmupStamp, invalidateSearchWarmupSnapshot, writeSearchWarmupSnapshot } from "../core/search-warmup.js";
import { mapWithConcurrency } from "../core/gemini-client.js";
import {
  computeObjectStars,
  ensureV4BrowseCoveringIndexes,
  MAX_OBJECT_NAME_CHARS,
  parseStringArray,
  parseV4Credentials,
  upsertV4FtsRow,
} from "../core/schema-v4.js";
import {
  canonicalGithubTargetKey,
  classifyVersionProvenance,
  expandSkillHubExclusionAliases,
  extractSkillHubPair,
  extractStaticFacts,
  filterUserFacingConfigEnvVars,
  HARD_STATIC_SECURITY_SIGNALS,
  hasHardStaticSecuritySignal,
  isLowTrustMirrorUrl,
  MAX_SECURITY_NOTE_CHARS,
  mergeNullableStars,
  normalizeDataProviders,
  parseIsoTimestampMs,
  readPackageForStaticReconcile,
  resolvePackageZipFile,
  resolveTrustedVersionPublishedAt,
  sanitizeCardText,
  SKILL_CARD_SCANNER_VERSION,
  type PackageTextEntry,
} from "../core/skill-card.js";
export { extractSkillHubPair };
import { cleanArchiveRelPath, normalizeForChecksum, sha256Hex } from "../crawlers/package.js";
import { packagesDirPath } from "../crawlers/package-store.js";
import { comparePrimaryVersion, isPlatformWrapperFile } from "../core/version-resolver.js";
import { repairCorruptedSkillName } from "../parser/formats/generic.js";
import { buildSourceInstallOptions } from "../../packages/cli/lib/cli.js";

const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,127})$/;
const GH_SHA_RE = /^[0-9a-f]{40}$/i;

export interface SkillHubNamespaceInfo {
  handle: string;
  slug: string;
  ownerHandle?: string | null;
}

export interface SourceRepairSummary {
  skillhubUrlsFixed: number;
  clawhubUrlsResolved: number;
  githubUrlsPinned: number;
  githubUrlsNormalized: number;
  authorsFixed: number;
  duplicatesRemoved: number;
  sameRepoDuplicatesRemoved: number;
  exactDuplicateObjectsMerged: number;
  orphanPrimariesFixed: number;
  mirrorPrimariesDemoted: number;
  primaryFlagsFixed: number;
  sourceCountsSynced: number;
  crawlTimestampsCleared: number;
  objectsUpdated: number;
}

export interface StaticFactReconcileSummary {
  scannerVersion: string;
  scanned: number;
  updated: number;
  providersAdded: number;
  hostsAdded: number;
  scriptsReconciled: number;
  securityEscalated: number;
  namesRepaired: number;
  ftsRefreshed: number;
  usedLocalZips: number;
  incompleteZipScans: number;
  skippedConcurrent: number;
  skippedPublicOrDemo: boolean;
}

export function canonicalizeGitHubUrlPath(rawUrl: string): string | null {
  try {
    const trimmed = rawUrl.trim();
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) return null;
    if (!/[\s()[\]]/.test(trimmed)) return null;
    const encodedPath = u.pathname
      .split("/")
      .map((seg) =>
        seg.replace(/[\s()[\]]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`),
      )
      .join("/");
    const rebuilt = `https://github.com${encodedPath}${u.search}${u.hash}`;
    return rebuilt !== rawUrl ? rebuilt : null;
  } catch {
    return null;
  }
}

export const GITHUB_HOSTED_SOURCE_PLATFORMS = new Set([
  "github",
  "agentskill",
  "skillssh",
  "skillsmp",
]);

export interface GitHubRepoKeyMeta {
  repoKey: string;
  targetKey: string;
  pinned: boolean;
  pathLen: number;
  mirrorPenalty: number;
}

export interface GitHubSourcePriorityCandidate {
  installable: boolean;
  meta: GitHubRepoKeyMeta;
  fetchedAt: string;
  downloads: number;
  id?: number;
}

export function compareGitHubSourceStructure(
  a: Pick<GitHubSourcePriorityCandidate, "installable" | "meta">,
  b: Pick<GitHubSourcePriorityCandidate, "installable" | "meta">,
): number {
  if (a.installable !== b.installable) return a.installable ? -1 : 1;
  if (a.meta.pinned !== b.meta.pinned) return a.meta.pinned ? -1 : 1;
  if (a.meta.mirrorPenalty !== b.meta.mirrorPenalty) return a.meta.mirrorPenalty - b.meta.mirrorPenalty;
  return 0;
}

export function compareGitHubSourcePriority(
  a: GitHubSourcePriorityCandidate,
  b: GitHubSourcePriorityCandidate,
): number {
  if (a.installable !== b.installable) return a.installable ? -1 : 1;
  if (a.meta.pinned !== b.meta.pinned) return a.meta.pinned ? -1 : 1;
  if (a.meta.mirrorPenalty !== b.meta.mirrorPenalty) return a.meta.mirrorPenalty - b.meta.mirrorPenalty;
  const fetchedCmp = parseIsoTimestampMs(b.fetchedAt) - parseIsoTimestampMs(a.fetchedAt);
  if (fetchedCmp !== 0) return fetchedCmp;
  if (a.meta.pathLen !== b.meta.pathLen) return a.meta.pathLen - b.meta.pathLen;
  if (a.downloads !== b.downloads) return b.downloads - a.downloads;
  return (a.id ?? 0) - (b.id ?? 0);
}

export function extractGitHubRepoKey(rawUrl: string): GitHubRepoKeyMeta | null {
  try {
    const targetKey = canonicalGithubTargetKey(rawUrl);
    if (!targetKey) return null;
    const u = new URL(rawUrl.trim());
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0].toLowerCase();
    const repo = parts[1].toLowerCase().replace(/\.git$/i, "");
    const pinned = Boolean((parts[2] === "blob" || parts[2] === "tree") && parts[3] && GH_SHA_RE.test(parts[3]));
    const relPath = parts.length >= 5 && (parts[2] === "blob" || parts[2] === "tree") ? parts.slice(4).join("/").toLowerCase() : "";
    const isMirrorDir = /(?:^|\/)(?:\.claude|\.agents|\.cursor|\.codex|\.validation|_skills)\//.test(relPath);
    const isStandardSkillsDir = /(?:^|\/)skills\//.test(relPath) || relPath === "skill.md" || relPath === "";
    const mirrorPenalty = isMirrorDir ? 2 : isStandardSkillsDir ? 0 : 1;
    return {
      repoKey: `${owner}/${repo}`,
      targetKey,
      pinned,
      pathLen: relPath.length,
      mirrorPenalty,
    };
  } catch {
    return null;
  }
}

function parseSkillHubApiPair(raw: string): { ns: string; slug: string } | null {
  if (!/^https:\/\/api\.skillhub\.cn\//i.test(raw.trim())) return null;
  const pair = extractSkillHubPair(raw);
  if (!pair) return null;
  return { ns: pair.ns, slug: pair.slug };
}

export function canonicalizeSkillHubUrl(
  rawUrl: string,
  rawId?: string | null,
  skillhubNamespaces?: ReadonlyMap<string, string | SkillHubNamespaceInfo>,
): string | null {
  const resolveEntry = (slug: string): SkillHubNamespaceInfo | null => {
    const raw = skillhubNamespaces?.get(slug.toLowerCase());
    if (!raw) return null;
    if (typeof raw === "string") {
      const h = raw.trim();
      return SAFE_HANDLE_RE.test(h) ? { handle: h, slug } : null;
    }
    const h = raw.handle.trim();
    const s = raw.slug.trim();
    if (!SAFE_HANDLE_RE.test(h) || !SAFE_SLUG_RE.test(s)) return null;
    const hl = h.toLowerCase();
    if (hl === "api" || hl === "skills") return null;
    return { handle: h, slug: s, ownerHandle: raw.ownerHandle?.trim() || null };
  };

  const fromUrl = parseSkillHubApiPair(rawUrl);
  if (fromUrl) {
    const resolved = resolveEntry(fromUrl.slug);
    if (
      resolved &&
      resolved.slug.toLowerCase() === fromUrl.slug.toLowerCase() &&
      (resolved.handle.toLowerCase() === `clawhub_${fromUrl.ns.toLowerCase()}` ||
        (resolved.ownerHandle && resolved.ownerHandle.toLowerCase() === fromUrl.ns.toLowerCase()))
    ) {
      return `https://skillhub.cn/skills/${resolved.handle}/${fromUrl.slug}`;
    }
    return `https://skillhub.cn/skills/${fromUrl.ns}/${fromUrl.slug}`;
  }
  const trimmedRaw = rawUrl.trim();
  if (/[\u0000-\u0020\u007f]|%(?:2e|2f|5c)/i.test(trimmedRaw)) return null;
  const rawPageMatch = /^https:\/\/(?:www\.)?skillhub\.cn(\/[^?#]*)$/i.exec(trimmedRaw);
  if (!rawPageMatch) return null;
  const rawParts = rawPageMatch[1].split("/").filter(Boolean);
  if (rawParts.some((seg) => seg === "." || seg === "..")) return null;
  if (rawParts[0]?.toLowerCase() !== "skills") return null;
  if (rawParts.length === 2) {
    const slug = rawParts[1];
    if (!SAFE_SLUG_RE.test(slug)) return null;
    const resolved = resolveEntry(slug);
    if (rawId) {
      const fromRawId = parseSkillHubApiPair(rawId);
      if (fromRawId && fromRawId.slug.toLowerCase() === slug.toLowerCase()) {
        if (
          resolved &&
          resolved.slug.toLowerCase() === slug.toLowerCase() &&
          (resolved.handle.toLowerCase() === `clawhub_${fromRawId.ns.toLowerCase()}` ||
            (resolved.ownerHandle && resolved.ownerHandle.toLowerCase() === fromRawId.ns.toLowerCase()))
        ) {
          return `https://skillhub.cn/skills/${resolved.handle}/${slug}`;
        }
        return `https://skillhub.cn/skills/${fromRawId.ns}/${slug}`;
      }
    }
    if (resolved && resolved.slug.toLowerCase() === slug.toLowerCase()) {
      return `https://skillhub.cn/skills/${resolved.handle}/${slug}`;
    }
    return null;
  }
  if (rawParts.length === 3) {
    const curNs = rawParts[1];
    const slug = rawParts[2];
    if (!SAFE_HANDLE_RE.test(curNs) || !SAFE_SLUG_RE.test(slug)) return null;
    const resolved = resolveEntry(slug);
    if (!resolved || resolved.slug.toLowerCase() !== slug.toLowerCase()) return null;
    const curNsLower = curNs.toLowerCase();
    const targetLower = resolved.handle.toLowerCase();
    if (targetLower === curNsLower) return null;
    const isClawhubMigration = targetLower === `clawhub_${curNsLower}`;
    const isOwnerMigration = Boolean(resolved.ownerHandle && resolved.ownerHandle.toLowerCase() === curNsLower);
    if (isClawhubMigration || isOwnerMigration) {
      return `https://skillhub.cn/skills/${resolved.handle}/${slug}`;
    }
    return null;
  }
  return null;
}

export function extractLegacyClawHubSlug(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host !== "clawhub.ai" && host !== "www.clawhub.ai") return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    const first = parts[0].toLowerCase();
    if (first !== "skills" && first !== "unknown") return null;
    return SAFE_SLUG_RE.test(parts[1]) ? parts[1] : null;
  } catch {
    return null;
  }
}

export function deriveCanonicalSourceAuthor(platform: string, url: string, currentAuthor: string): string {
  const plat = platform.trim().toLowerCase();
  if (plat === "github" || plat === "skillsmp" || plat === "skillssh" || plat === "agentskill") {
    const m = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/[^/]+/i);
    if (m?.[1]) return m[1];
  } else if (plat === "clawhub") {
    const m = url.match(/^https?:\/\/(?:www\.)?clawhub\.ai\/([^/]+)\/[^/]+/i);
    const owner = m?.[1]?.trim();
    if (owner && owner.toLowerCase() !== "skills" && owner.toLowerCase() !== "unknown") {
      return owner;
    }
  } else if (plat === "modelscope") {
    const m = url.match(/^https?:\/\/(?:www\.)?modelscope\.cn\/skills\/([^/]+)\/[^/]+/i);
    if (m?.[1]) return m[1];
  }
  return currentAuthor;
}

interface SourceRow {
  id: number;
  object_id: string;
  version_id: string | null;
  platform: string;
  url: string;
  author: string;
  raw_id: string | null;
  downloads: number;
  stars: number | null;
  fetched_at: string;
}

interface VersionCandidateRow {
  version_id: string;
  object_id: string;
  version_label: string;
  published_at: string;
  root_dir: string;
  downloads: number;
  is_primary: number;
  file_tree_json: string;
  security_status: string;
  implementation_quality: string;
  pipeline_meta: string;
}

function isHiddenVersionRow(v: Pick<VersionCandidateRow, "security_status" | "implementation_quality">): boolean {
  return v.security_status === "suspicious" || v.implementation_quality === "stub_or_mock";
}

function hasExtractedMetadata(pipelineMetaRaw: string | null | undefined): boolean {
  if (!pipelineMetaRaw) return false;
  const trimmed = pipelineMetaRaw.trim();
  if (!trimmed || trimmed === "{}") return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    if (rec.syntheticDemo === true) return true;
    const hasNonEmptyString = (val: unknown): boolean => typeof val === "string" && val.trim().length > 0;
    return (
      hasNonEmptyString(rec.scannerVersion) ||
      hasNonEmptyString(rec.semanticsVersion) ||
      hasNonEmptyString(rec.llmModel) ||
      hasNonEmptyString(rec.processedAt)
    );
  } catch {
    return false;
  }
}

function countAuthorFiles(fileTreeJson: string): number {
  try {
    const parsed = JSON.parse(fileTreeJson) as unknown;
    if (!Array.isArray(parsed)) return 0;
    return parsed.filter((f) => {
      const p = (f as { path?: unknown } | null)?.path;
      return typeof p === "string" && !isPlatformWrapperFile(p);
    }).length;
  } catch {
    return 0;
  }
}

function normalizeDedupUrl(platform: string, rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (platform === "github" || platform === "skillsmp" || platform === "skillssh" || platform === "agentskill") {
    try {
      const u = new URL(trimmed);
      return `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}${u.pathname}`;
    } catch {
      return trimmed;
    }
  }
  return trimmed.toLowerCase();
}

function loadTakedownUrls(db: DatabaseSync): Set<string> {
  const out = new Set<string>();
  try {
    const rows = db
      .prepare(
        "SELECT source_url FROM excluded_fingerprints WHERE source_url IS NOT NULL AND reason LIKE 'takedown:%'",
      )
      .all() as { source_url: string }[];
    for (const r of rows) {
      const norm = r.source_url.trim().replace(/\/+$/, "").toLowerCase();
      if (norm) {
        out.add(norm);
        for (const alias of expandSkillHubExclusionAliases(r.source_url)) out.add(alias);
      }
    }
  } catch {
  }
  return out;
}

function matchesTakedownUrl(rawUrl: string, takedownUrls: ReadonlySet<string>): boolean {
  const norm = rawUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!norm) return false;
  if (takedownUrls.has(norm)) return true;
  for (const alias of expandSkillHubExclusionAliases(rawUrl)) {
    if (takedownUrls.has(alias)) return true;
  }
  for (const ex of takedownUrls) {
    if (norm.startsWith(`${ex}/`)) return true;
  }
  return false;
}

export function mergeExactDuplicateV4Objects(db: DatabaseSync, dryRun = false): number {
  const objCols = new Set(
    (db.prepare("PRAGMA table_info(objects)").all() as { name: string }[]).map((c) => c.name),
  );
  const verCols = new Set(
    (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
  );
  if (
    !verCols.has("clean_package_sha256") ||
    !verCols.has("skill_md") ||
    !verCols.has("security_status") ||
    !verCols.has("implementation_quality")
  ) {
    return 0;
  }

  const dupKeys = db
    .prepare(
      `SELECT v.clean_package_sha256, v.skill_md
       FROM object_versions v
       JOIN objects o ON o.primary_version_id = v.version_id
       WHERE v.is_primary = 1
         AND v.clean_package_sha256 IS NOT NULL AND v.clean_package_sha256 != ''
         AND v.skill_md IS NOT NULL AND trim(v.skill_md) != ''
         AND COALESCE(v.security_status, 'clean') != 'suspicious'
         AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'
       GROUP BY v.clean_package_sha256, length(v.skill_md), v.skill_md
       HAVING count(DISTINCT v.object_id) > 1`,
    )
    .all() as { clean_package_sha256: string; skill_md: string }[];

  if (dupKeys.length === 0) return 0;

  const hasStarsCol = objCols.has("stars");
  const hasInstallsCol = objCols.has("installs");
  const hasAliasesTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skill_aliases'").get(),
  );
  const hasFtsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='objects_fts'").get(),
  );

  const selectGroupStmt = db.prepare(
    `SELECT o.object_id, o.primary_version_id, o.downloads,
            ${hasStarsCol ? "COALESCE(o.stars, 0)" : "0"} AS stars,
            ${hasInstallsCol ? "COALESCE(o.installs, 0)" : "0"} AS installs,
            o.source_count, o.first_seen
     FROM objects o
     JOIN object_versions v ON v.version_id = o.primary_version_id
     WHERE v.is_primary = 1
       AND v.clean_package_sha256 = ?
       AND v.skill_md = ?
       AND COALESCE(v.security_status, 'clean') != 'suspicious'
       AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
  );
  const selectObjSrcUrlsStmt = db.prepare("SELECT url FROM object_sources WHERE object_id = ?");
  const moveSourcesToPrimaryStmt = db.prepare(
    "UPDATE object_sources SET object_id = ?, version_id = ? WHERE object_id = ? AND (version_id IS NULL OR version_id = ?)",
  );
  const moveSourcesKeepVerStmt = db.prepare(
    "UPDATE object_sources SET object_id = ? WHERE object_id = ? AND version_id = ?",
  );
  const selectLoserVersStmt = db.prepare(
    "SELECT version_id, clean_package_sha256, skill_md FROM object_versions WHERE object_id = ?",
  );
  const selectWinnerVersStmt = db.prepare(
    "SELECT clean_package_sha256, skill_md FROM object_versions WHERE object_id = ?",
  );
  const moveSecondaryVerStmt = db.prepare(
    "UPDATE object_versions SET object_id = ?, is_primary = 0 WHERE version_id = ?",
  );
  const deleteVerStmt = db.prepare("DELETE FROM object_versions WHERE version_id = ?");
  const deleteObjStmt = db.prepare("DELETE FROM objects WHERE object_id = ?");
  const updateWinnerObjStmt = db.prepare(
    hasInstallsCol
      ? "UPDATE objects SET downloads = MAX(downloads, ?), installs = MAX(installs, ?), first_seen = CASE WHEN first_seen = '' OR (? != '' AND ? < first_seen) THEN ? ELSE first_seen END WHERE object_id = ?"
      : "UPDATE objects SET downloads = MAX(downloads, ?), first_seen = CASE WHEN first_seen = '' OR (? != '' AND ? < first_seen) THEN ? ELSE first_seen END WHERE object_id = ?",
  );
  const moveAliasesStmt = hasAliasesTable
    ? db.prepare("UPDATE skill_aliases SET object_id = ?, version_id = ? WHERE object_id = ?")
    : null;
  const insertLoserObjAliasStmt = hasAliasesTable
    ? db.prepare("INSERT OR IGNORE INTO skill_aliases (skill_id, object_id, version_id) VALUES (?, ?, ?)")
    : null;
  const deleteFtsStmt = hasFtsTable
    ? db.prepare("DELETE FROM objects_fts WHERE object_id = ?")
    : null;

  let mergedCount = 0;
  for (const key of dupKeys) {
    const members = selectGroupStmt.all(key.clean_package_sha256, key.skill_md) as {
      object_id: string;
      primary_version_id: string;
      downloads: number;
      stars: number;
      installs: number;
      source_count: number;
      first_seen: string;
    }[];
    if (members.length < 2) continue;

    const scored = members.map((m) => {
      const urls = (selectObjSrcUrlsStmt.all(m.object_id) as { url: string }[]).map((r) => r.url);
      const prov = classifyVersionProvenance(urls);
      const provRank = prov.isLowTrustMirror ? 0 : prov.isInstalledCopyMirror ? 1 : 2;
      return { m, provRank };
    });
    scored.sort((a, b) => {
      if (a.provRank !== b.provRank) return b.provRank - a.provRank;
      if (a.m.stars !== b.m.stars) return b.m.stars - a.m.stars;
      if (a.m.downloads !== b.m.downloads) return b.m.downloads - a.m.downloads;
      if (a.m.source_count !== b.m.source_count) return b.m.source_count - a.m.source_count;
      const fa = a.m.first_seen || "9999";
      const fb = b.m.first_seen || "9999";
      if (fa !== fb) return fa < fb ? -1 : 1;
      return a.m.object_id < b.m.object_id ? -1 : a.m.object_id > b.m.object_id ? 1 : 0;
    });

    const winner = scored[0].m;
    const winnerVers = selectWinnerVersStmt.all(winner.object_id) as {
      clean_package_sha256: string | null;
      skill_md: string | null;
    }[];
    const winnerShas = new Set(
      winnerVers.map((r) => r.clean_package_sha256).filter((x): x is string => Boolean(x)),
    );
    const winnerMdShas = new Set(
      winnerVers
        .filter((r) => Boolean(r.skill_md && r.skill_md.trim()))
        .map((r) => sha256Hex(normalizeForChecksum(r.skill_md ?? ""))),
    );

    for (let i = 1; i < scored.length; i += 1) {
      const loser = scored[i].m;
      mergedCount += 1;
      if (dryRun) continue;

      const loserVers = selectLoserVersStmt.all(loser.object_id) as {
        version_id: string;
        clean_package_sha256: string | null;
        skill_md: string | null;
      }[];
      const movedVerIds = new Set<string>();
      for (const lv of loserVers) {
        const isPrimaryDup = lv.version_id === loser.primary_version_id;
        const lvMdSha = lv.skill_md && lv.skill_md.trim() ? sha256Hex(normalizeForChecksum(lv.skill_md)) : null;
        const isDistinctSecondary =
          !isPrimaryDup &&
          ((lv.clean_package_sha256 && !winnerShas.has(lv.clean_package_sha256)) ||
            (!lv.clean_package_sha256 && lvMdSha !== null && !winnerMdShas.has(lvMdSha)));
        if (isDistinctSecondary) {
          moveSecondaryVerStmt.run(winner.object_id, lv.version_id);
          moveSourcesKeepVerStmt.run(winner.object_id, loser.object_id, lv.version_id);
          movedVerIds.add(lv.version_id);
          if (lv.clean_package_sha256) winnerShas.add(lv.clean_package_sha256);
          if (lvMdSha) winnerMdShas.add(lvMdSha);
        }
      }
      moveSourcesToPrimaryStmt.run(winner.object_id, winner.primary_version_id, loser.object_id, loser.primary_version_id);
      for (const lv of loserVers) {
        if (!movedVerIds.has(lv.version_id)) {
          moveSourcesToPrimaryStmt.run(winner.object_id, winner.primary_version_id, loser.object_id, lv.version_id);
          deleteVerStmt.run(lv.version_id);
        }
      }
      if (moveAliasesStmt) {
        moveAliasesStmt.run(winner.object_id, winner.primary_version_id, loser.object_id);
      }
      if (insertLoserObjAliasStmt) {
        insertLoserObjAliasStmt.run(loser.object_id, winner.object_id, winner.primary_version_id);
      }
      if (hasInstallsCol) {
        updateWinnerObjStmt.run(
          loser.downloads,
          loser.installs,
          loser.first_seen,
          loser.first_seen,
          loser.first_seen,
          winner.object_id,
        );
      } else {
        updateWinnerObjStmt.run(
          loser.downloads,
          loser.first_seen,
          loser.first_seen,
          loser.first_seen,
          winner.object_id,
        );
      }
      if (deleteFtsStmt) {
        deleteFtsStmt.run(loser.object_id);
      }
      deleteObjStmt.run(loser.object_id);
    }
  }
  return mergedCount;
}

export function repairV3Sources(
  db: DatabaseSync,
  opts: {
    dryRun?: boolean;
    clawhubHandles?: ReadonlyMap<string, { handle: string; slug: string; displayName?: string | null }>;
    skillhubNamespaces?: ReadonlyMap<string, string | SkillHubNamespaceInfo>;
    pinnedGithubUrls?: ReadonlyMap<number, string>;
  } = {},
): SourceRepairSummary {
  const dryRun = opts.dryRun ?? false;
  let inTx = false;
  if (!dryRun) {
    db.exec("BEGIN IMMEDIATE");
    inTx = true;
  }
  try {
    const exactDuplicateObjectsMerged = mergeExactDuplicateV4Objects(db, dryRun);
    const takedownUrls = loadTakedownUrls(db);
    const rows = db
      .prepare(
        "SELECT id, object_id, version_id, platform, url, author, raw_id, downloads, stars, fetched_at FROM object_sources ORDER BY id ASC",
      )
      .all() as unknown as SourceRow[];

    const nonClawhubAuthorsByObj = new Map<string, Set<string>>();
    for (const row of rows) {
      if (row.platform.trim().toLowerCase() === "clawhub") continue;
      const auth = row.author.trim().toLowerCase();
      if (!auth) continue;
      let set = nonClawhubAuthorsByObj.get(row.object_id);
      if (!set) {
        set = new Set();
        nonClawhubAuthorsByObj.set(row.object_id, set);
      }
      set.add(auth);
    }

    const summary: SourceRepairSummary = {
      skillhubUrlsFixed: 0,
      clawhubUrlsResolved: 0,
      githubUrlsPinned: 0,
      githubUrlsNormalized: 0,
      authorsFixed: 0,
      duplicatesRemoved: 0,
      sameRepoDuplicatesRemoved: 0,
      exactDuplicateObjectsMerged,
      orphanPrimariesFixed: 0,
      mirrorPrimariesDemoted: 0,
      primaryFlagsFixed: 0,
      sourceCountsSynced: 0,
      crawlTimestampsCleared: 0,
      objectsUpdated: 0,
    };

    const statMerges = new Map<number, { downloads: number; stars: number | null; fetchedAt: string }>();
    const seenCanonicalKeys = new Map<
      string,
      {
        id: number;
        objectId: string;
        versionId: string | null;
        platform: string;
        url: string;
        downloads: number;
        stars: number | null;
        fetchedAt: string;
      }
    >();
    const updates = new Map<number, { id: number; objectId: string; url: string; author: string; rawId?: string }>();
    const deleteIds = new Set<number>();
    const touchedObjects = new Set<string>();
    const survivingRows: {
      id: number;
      objectId: string;
      versionId: string | null;
      platform: string;
      url: string;
      downloads: number;
      stars: number | null;
      fetchedAt: string;
    }[] = [];

    for (const row of rows) {
      let nextUrl = row.url;
      let nextRawId: string | undefined;
      const plat = row.platform.trim().toLowerCase();
      let fixedSh = false;
      let resolvedCh = false;
      let pinnedGh = false;
      let normalizedGh = false;
      const isRowTakenDown = matchesTakedownUrl(row.url, takedownUrls);

      if (!isRowTakenDown && plat === "skillhub") {
        const canonicalSh = canonicalizeSkillHubUrl(row.url, row.raw_id, opts.skillhubNamespaces);
        if (canonicalSh && canonicalSh !== row.url && !matchesTakedownUrl(canonicalSh, takedownUrls)) {
          nextUrl = canonicalSh;
          fixedSh = true;
          const m = canonicalSh.match(/^https:\/\/skillhub\.cn\/skills\/([^/]+)\/([^/]+)$/i);
          const rawPair = row.raw_id ? parseSkillHubApiPair(row.raw_id) : null;
          if (m && rawPair && rawPair.slug.toLowerCase() === m[2].toLowerCase()) {
            nextRawId = `https://api.skillhub.cn/${m[1]}/${m[2]}`;
          }
        }
      } else if (!isRowTakenDown && plat === "clawhub" && opts.clawhubHandles) {
        const legacySlug = extractLegacyClawHubSlug(row.url);
        if (legacySlug) {
          const existingAuthor = row.author.trim().toLowerCase();
          const resolved =
            opts.clawhubHandles.get(`${legacySlug.toLowerCase()}|obj:${row.object_id}`) ??
            opts.clawhubHandles.get(legacySlug.toLowerCase());
          if (
            resolved &&
            SAFE_HANDLE_RE.test(resolved.handle) &&
            SAFE_SLUG_RE.test(resolved.slug) &&
            resolved.slug.toLowerCase() === legacySlug.toLowerCase()
          ) {
            const handleLower = resolved.handle.toLowerCase();
            const disp = (resolved.displayName ?? "").trim().toLowerCase();
            const fromOtherPlatform = nonClawhubAuthorsByObj.get(row.object_id)?.has(existingAuthor) ?? false;
            const prefixMatch =
              existingAuthor.length >= 4 &&
              (handleLower.startsWith(existingAuthor) || (disp.length > 0 && disp.startsWith(existingAuthor)));
            const slugOwnedByHandle = legacySlug.toLowerCase().startsWith(`${handleLower}-`);
            const authorSafe =
              !existingAuthor ||
              existingAuthor === "unknown" ||
              existingAuthor === handleLower ||
              (disp.length > 0 && existingAuthor === disp) ||
              fromOtherPlatform ||
              prefixMatch ||
              slugOwnedByHandle;
            const candidateUrl = `https://clawhub.ai/${resolved.handle}/${resolved.slug}`;
            if (authorSafe && !matchesTakedownUrl(candidateUrl, takedownUrls)) {
              nextUrl = candidateUrl;
              resolvedCh = true;
              if (row.raw_id && extractLegacyClawHubSlug(row.raw_id)?.toLowerCase() === legacySlug.toLowerCase()) {
                nextRawId = candidateUrl;
              }
            }
          }
        }
      } else if (!isRowTakenDown && (plat === "skillssh" || plat === "agentskill") && opts.pinnedGithubUrls) {
        const pinned = opts.pinnedGithubUrls.get(row.id);
        if (pinned && pinned !== row.url && !matchesTakedownUrl(pinned, takedownUrls)) {
          nextUrl = pinned;
          pinnedGh = true;
        }
      }

      if (!isRowTakenDown && (plat === "github" || plat === "skillssh" || plat === "agentskill" || plat === "skillsmp")) {
        const encodedGh = canonicalizeGitHubUrlPath(nextUrl);
        if (encodedGh && encodedGh !== nextUrl && !matchesTakedownUrl(encodedGh, takedownUrls)) {
          nextUrl = encodedGh;
          normalizedGh = true;
        }
      }

      const nextAuthor = deriveCanonicalSourceAuthor(plat, nextUrl, row.author);
      const authorChanged = nextAuthor !== row.author;

      const normStars =
        typeof row.stars === "number" && Number.isFinite(row.stars) && row.stars >= 0 ? row.stars : null;
      const rowDownloads = row.downloads || 0;
      const rowFetchedAt = row.fetched_at || "";

      const normUrl = normalizeDedupUrl(plat, nextUrl);
      const dedupKey = `${row.object_id}|${row.version_id ?? ""}|${plat}|${normUrl}`;
      const existingWinner = seenCanonicalKeys.get(dedupKey);
      if (existingWinner) {
        const mergedDownloads = Math.max(existingWinner.downloads, rowDownloads);
        const mergedStars = mergeNullableStars(existingWinner.stars, normStars);
        const mergedFetchedAt =
          parseIsoTimestampMs(rowFetchedAt) > parseIsoTimestampMs(existingWinner.fetchedAt)
            ? rowFetchedAt
            : existingWinner.fetchedAt;
        if (
          mergedDownloads !== existingWinner.downloads ||
          mergedStars !== existingWinner.stars ||
          mergedFetchedAt !== existingWinner.fetchedAt
        ) {
          existingWinner.downloads = mergedDownloads;
          existingWinner.stars = mergedStars;
          existingWinner.fetchedAt = mergedFetchedAt;
          statMerges.set(existingWinner.id, {
            downloads: mergedDownloads,
            stars: mergedStars,
            fetchedAt: mergedFetchedAt,
          });
        }
        summary.duplicatesRemoved += 1;
        deleteIds.add(row.id);
        touchedObjects.add(row.object_id);
        continue;
      }

      if (fixedSh) summary.skillhubUrlsFixed += 1;
      if (resolvedCh) summary.clawhubUrlsResolved += 1;
      if (pinnedGh) summary.githubUrlsPinned += 1;
      if (normalizedGh) summary.githubUrlsNormalized += 1;
      if (authorChanged) summary.authorsFixed += 1;

      if (nextUrl !== row.url || authorChanged || (nextRawId && nextRawId !== row.raw_id)) {
        updates.set(row.id, { id: row.id, objectId: row.object_id, url: nextUrl, author: nextAuthor, rawId: nextRawId });
        touchedObjects.add(row.object_id);
      }

      const entry = {
        id: row.id,
        objectId: row.object_id,
        versionId: row.version_id,
        platform: plat,
        url: nextUrl,
        downloads: rowDownloads,
        stars: normStars,
        fetchedAt: rowFetchedAt,
      };
      seenCanonicalKeys.set(dedupKey, entry);
      survivingRows.push(entry);
    }

    const ghGroups = new Map<
      string,
      {
        row: (typeof survivingRows)[number];
        meta: NonNullable<ReturnType<typeof extractGitHubRepoKey>>;
        installable: boolean;
      }[]
    >();
    for (const sr of survivingRows) {
      if (!GITHUB_HOSTED_SOURCE_PLATFORMS.has(sr.platform)) {
        continue;
      }
      const meta = extractGitHubRepoKey(sr.url);
      if (!meta) continue;
      const dedupKey = sr.versionId ? meta.repoKey : meta.targetKey;
      const key = `${sr.objectId}|${sr.versionId ?? ""}|${sr.platform}|${dedupKey}`;
      let list = ghGroups.get(key);
      if (!list) {
        list = [];
        ghGroups.set(key, list);
      }
      const installable = buildSourceInstallOptions([{ platform: sr.platform, url: sr.url }], null).some((o) =>
        Boolean(o.command),
      );
      list.push({ row: sr, meta, installable });
    }

    for (const list of ghGroups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) =>
        compareGitHubSourcePriority(
          { installable: a.installable, meta: a.meta, fetchedAt: a.row.fetchedAt, downloads: a.row.downloads, id: a.row.id },
          { installable: b.installable, meta: b.meta, fetchedAt: b.row.fetchedAt, downloads: b.row.downloads, id: b.row.id },
        ),
      );
      for (let i = 1; i < list.length; i += 1) {
        const loser = list[i].row;
        deleteIds.add(loser.id);
        updates.delete(loser.id);
        summary.sameRepoDuplicatesRemoved += 1;
        touchedObjects.add(loser.objectId);
      }
    }

    const skillhubGroups = new Map<
      string,
      {
        row: (typeof survivingRows)[number];
        pair: NonNullable<ReturnType<typeof extractSkillHubPair>>;
      }[]
    >();
    for (const sr of survivingRows) {
      if (deleteIds.has(sr.id) || sr.platform !== "skillhub") continue;
      if (matchesTakedownUrl(sr.url, takedownUrls)) continue;
      const pair = extractSkillHubPair(sr.url);
      if (!pair) continue;
      const key = `${sr.objectId}|${sr.versionId ?? ""}|${pair.baseNs.toLowerCase()}|${pair.slug.toLowerCase()}`;
      let list = skillhubGroups.get(key);
      if (!list) {
        list = [];
        skillhubGroups.set(key, list);
      }
      list.push({ row: sr, pair });
    }

    for (const list of skillhubGroups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        if (a.pair.isClawhubPrefixed !== b.pair.isClawhubPrefixed) {
          return a.pair.isClawhubPrefixed ? -1 : 1;
        }
        if (a.row.downloads !== b.row.downloads) return b.row.downloads - a.row.downloads;
        const fetchedCmp = parseIsoTimestampMs(b.row.fetchedAt) - parseIsoTimestampMs(a.row.fetchedAt);
        if (fetchedCmp !== 0) return fetchedCmp;
        return a.row.id - b.row.id;
      });
      const winner = list[0].row;
      let mergedDownloads = winner.downloads;
      let mergedStars: number | null = winner.stars;
      let mergedFetchedAt = winner.fetchedAt;
      for (let i = 1; i < list.length; i += 1) {
        const loser = list[i].row;
        if (loser.downloads > mergedDownloads) mergedDownloads = loser.downloads;
        mergedStars = mergeNullableStars(mergedStars, loser.stars);
        if (parseIsoTimestampMs(loser.fetchedAt) > parseIsoTimestampMs(mergedFetchedAt)) {
          mergedFetchedAt = loser.fetchedAt;
        }
        deleteIds.add(loser.id);
        updates.delete(loser.id);
        statMerges.delete(loser.id);
        summary.duplicatesRemoved += 1;
        touchedObjects.add(loser.objectId);
      }
      if (
        mergedDownloads !== winner.downloads ||
        mergedStars !== winner.stars ||
        mergedFetchedAt !== winner.fetchedAt
      ) {
        winner.downloads = mergedDownloads;
        winner.stars = mergedStars;
        winner.fetchedAt = mergedFetchedAt;
        statMerges.set(winner.id, {
          downloads: mergedDownloads,
          stars: mergedStars,
          fetchedAt: mergedFetchedAt,
        });
      }
    }

    const finalSurviving = survivingRows.filter((sr) => !deleteIds.has(sr.id));
    const sourcedVersionsByObj = new Map<string, Set<string>>();
    const distinctSourcesByObj = new Map<string, Set<string>>();
    const maxStarsByObjVer = new Map<string, number>();
    for (const sr of finalSurviving) {
      let distinctSet = distinctSourcesByObj.get(sr.objectId);
      if (!distinctSet) {
        distinctSet = new Set();
        distinctSourcesByObj.set(sr.objectId, distinctSet);
      }
      distinctSet.add(`${sr.platform}|${sr.url}`);
      if (sr.versionId) {
        let set = sourcedVersionsByObj.get(sr.objectId);
        if (!set) {
          set = new Set();
          sourcedVersionsByObj.set(sr.objectId, set);
        }
        set.add(sr.versionId);
        if (sr.stars !== null && sr.stars > 0 && !isLowTrustMirrorUrl(sr.url)) {
          const key = `${sr.objectId}|${sr.versionId}`;
          const prev = maxStarsByObjVer.get(key) ?? 0;
          if (sr.stars > prev) maxStarsByObjVer.set(key, sr.stars);
        }
      }
    }

    const objCols = new Set(
      (db.prepare("PRAGMA table_info(objects)").all() as { name: string }[]).map((c) => c.name),
    );
    const hasStarsCol = objCols.has("stars");
    const verCols = new Set(
      (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
    );
    const fileTreeCol = verCols.has("file_tree_json") ? "file_tree_json" : "file_tree";
    const secCol = verCols.has("security_status") ? "security_status" : "'clean' AS security_status";
    const implCol = verCols.has("implementation_quality") ? "implementation_quality" : "'' AS implementation_quality";
    const pipeMetaCol = verCols.has("pipeline_meta") ? "pipeline_meta" : "'{}' AS pipeline_meta";
    const objMetaRows = db
      .prepare(
        `SELECT object_id, name, summary, primary_version_id, source_count, version_count, last_updated${hasStarsCol ? ", stars" : ""}
         FROM objects`,
      )
      .all() as {
      object_id: string;
      name: string;
      summary: string;
      primary_version_id: string;
      source_count: number;
      version_count: number;
      last_updated: string;
      stars?: number;
    }[];
    const allVersions = db
      .prepare(
        `SELECT version_id, object_id, version_label, published_at, root_dir, downloads, is_primary,
                ${fileTreeCol} AS file_tree_json, ${secCol}, ${implCol}, ${pipeMetaCol}
         FROM object_versions`,
      )
      .all() as unknown as VersionCandidateRow[];
    const survivingByObj = new Map<string, { url: string; stars: number | null; platform: string }[]>();
    const urlsByObjVer = new Map<string, string[]>();
    const sourcesByVer = new Map<string, { platform: string; url: string; fetchedAt: string }[]>();
    const sourcesByObj = new Map<string, { platform: string; url: string; fetchedAt: string }[]>();
    for (const sr of finalSurviving) {
      let list = survivingByObj.get(sr.objectId);
      if (!list) {
        list = [];
        survivingByObj.set(sr.objectId, list);
      }
      list.push({ url: sr.url, stars: sr.stars !== null && sr.stars > 0 ? sr.stars : null, platform: sr.platform });
      const objSrcs = sourcesByObj.get(sr.objectId) ?? [];
      objSrcs.push({ platform: sr.platform, url: sr.url, fetchedAt: sr.fetchedAt });
      sourcesByObj.set(sr.objectId, objSrcs);
      if (sr.versionId) {
        const vKey = `${sr.objectId}|${sr.versionId}`;
        const vUrls = urlsByObjVer.get(vKey) ?? [];
        vUrls.push(sr.url);
        urlsByObjVer.set(vKey, vUrls);
        const vSrcs = sourcesByVer.get(sr.versionId) ?? [];
        vSrcs.push({ platform: sr.platform, url: sr.url, fetchedAt: sr.fetchedAt });
        sourcesByVer.set(sr.versionId, vSrcs);
      }
    }
    const clearVersionPublishedAts: string[] = [];
    const versionsByObj = new Map<string, VersionCandidateRow[]>();
    for (const v of allVersions) {
      const rawPub = (v.published_at || "").trim();
      if (rawPub.length > 0) {
        const verSrcs = sourcesByVer.get(v.version_id) ?? sourcesByObj.get(v.object_id) ?? [];
        if (resolveTrustedVersionPublishedAt(rawPub, verSrcs, v.root_dir) === null) {
          clearVersionPublishedAts.push(v.version_id);
          v.published_at = "";
          summary.crawlTimestampsCleared += 1;
          touchedObjects.add(v.object_id);
        }
      }
      let list = versionsByObj.get(v.object_id);
      if (!list) {
        list = [];
        versionsByObj.set(v.object_id, list);
      }
      list.push(v);
    }

    const primaryReassigns: { objectId: string; name: string; summary: string; newPrimaryVersionId: string }[] = [];
    const primaryFlagFixes: { objectId: string; primaryVersionId: string }[] = [];
    const countSyncs: { objectId: string; sourceCount: number; versionCount: number; stars?: number }[] = [];
    const lastUpdatedSyncs: { objectId: string; lastUpdated: string }[] = [];

    for (const obj of objMetaRows) {
      const vers = versionsByObj.get(obj.object_id) ?? [];
      const sourcedSet = sourcedVersionsByObj.get(obj.object_id);
      let effectivePrimaryId = obj.primary_version_id;

      const isOrphanPrimary = Boolean(sourcedSet && sourcedSet.size > 0 && !sourcedSet.has(effectivePrimaryId));
      const curPrimaryRow = vers.find((v) => v.version_id === effectivePrimaryId);
      const curProv = classifyVersionProvenance(urlsByObjVer.get(`${obj.object_id}|${effectivePrimaryId}`) ?? []);
      const isMirrorPrimaryWithAlternatives = Boolean(
        sourcedSet &&
          sourcedSet.size > 1 &&
          !isOrphanPrimary &&
          curPrimaryRow &&
          !isHiddenVersionRow(curPrimaryRow) &&
          (curProv.isLowTrustMirror || curProv.isInstalledCopyMirror),
      );
      if (sourcedSet && (isOrphanPrimary || isMirrorPrimaryWithAlternatives)) {
        const sourcedVers = vers.filter((v) => {
          if (!sourcedSet.has(v.version_id)) return false;
          if (!isOrphanPrimary && v.version_id !== effectivePrimaryId) {
            if (isHiddenVersionRow(v) || !hasExtractedMetadata(v.pipeline_meta)) return false;
          }
          return true;
        });
        if (sourcedVers.length > 0) {
          sourcedVers.sort((a, b) => {
            const aProv = classifyVersionProvenance(urlsByObjVer.get(`${obj.object_id}|${a.version_id}`) ?? []);
            const bProv = classifyVersionProvenance(urlsByObjVer.get(`${obj.object_id}|${b.version_id}`) ?? []);
            return comparePrimaryVersion(
              {
                versionLabel: a.version_label,
                authorFileCount: countAuthorFiles(a.file_tree_json),
                downloads: a.downloads,
                stars: maxStarsByObjVer.get(`${obj.object_id}|${a.version_id}`) ?? 0,
                publishedAt: a.published_at,
                isLowTrustMirror: aProv.isLowTrustMirror,
                isInstalledCopyMirror: aProv.isInstalledCopyMirror,
              },
              {
                versionLabel: b.version_label,
                authorFileCount: countAuthorFiles(b.file_tree_json),
                downloads: b.downloads,
                stars: maxStarsByObjVer.get(`${obj.object_id}|${b.version_id}`) ?? 0,
                publishedAt: b.published_at,
                isLowTrustMirror: bProv.isLowTrustMirror,
                isInstalledCopyMirror: bProv.isInstalledCopyMirror,
              },
            );
          });
          if (sourcedVers[0].version_id !== effectivePrimaryId) {
            effectivePrimaryId = sourcedVers[0].version_id;
            primaryReassigns.push({
              objectId: obj.object_id,
              name: obj.name,
              summary: obj.summary,
              newPrimaryVersionId: effectivePrimaryId,
            });
            if (isOrphanPrimary) summary.orphanPrimariesFixed += 1;
            else summary.mirrorPrimariesDemoted += 1;
            touchedObjects.add(obj.object_id);
          }
        }
      }

      const hasPrimaryRow = vers.some((v) => v.version_id === effectivePrimaryId);
      if (hasPrimaryRow) {
        const flagMismatch = vers.some(
          (v) =>
            (v.version_id === effectivePrimaryId && v.is_primary !== 1) ||
            (v.version_id !== effectivePrimaryId && v.is_primary !== 0),
        );
        if (flagMismatch) {
          primaryFlagFixes.push({ objectId: obj.object_id, primaryVersionId: effectivePrimaryId });
          if (effectivePrimaryId === obj.primary_version_id) {
            summary.primaryFlagsFixed += 1;
          }
          touchedObjects.add(obj.object_id);
        }
      }

      const actualSrcCount = distinctSourcesByObj.get(obj.object_id)?.size ?? 0;
      const actualVerCount = vers.length;
      const actualStars = hasStarsCol ? computeObjectStars(survivingByObj.get(obj.object_id) ?? []) : undefined;
      const starsDrift = hasStarsCol && actualStars !== undefined && (obj.stars ?? 0) !== actualStars;
      if (obj.source_count !== actualSrcCount || obj.version_count !== actualVerCount || starsDrift) {
        countSyncs.push({
          objectId: obj.object_id,
          sourceCount: actualSrcCount,
          versionCount: actualVerCount,
          ...(hasStarsCol ? { stars: actualStars } : {}),
        });
        if (obj.source_count !== actualSrcCount || obj.version_count !== actualVerCount) {
          summary.sourceCountsSynced += 1;
        }
        touchedObjects.add(obj.object_id);
      }

      const effectivePrimaryVer = vers.find((v) => v.version_id === effectivePrimaryId);
      const cleanedPrimaryPub = (effectivePrimaryVer?.published_at ?? "").trim();
      const rawObjLastUpdated = (obj.last_updated || "").trim();
      const effectivePrimarySrcs =
        sourcesByVer.get(effectivePrimaryId) ?? sourcesByObj.get(obj.object_id) ?? [];
      const objLastUpdatedIsInvalid =
        rawObjLastUpdated.length > 0 &&
        resolveTrustedVersionPublishedAt(
          rawObjLastUpdated,
          effectivePrimarySrcs,
          effectivePrimaryVer?.root_dir,
        ) === null;
      const primaryChanged = effectivePrimaryId !== obj.primary_version_id;
      const shouldSyncLastUpdated =
        rawObjLastUpdated !== cleanedPrimaryPub &&
        (cleanedPrimaryPub.length > 0 || objLastUpdatedIsInvalid || primaryChanged);
      if (shouldSyncLastUpdated) {
        lastUpdatedSyncs.push({ objectId: obj.object_id, lastUpdated: cleanedPrimaryPub });
        touchedObjects.add(obj.object_id);
      }
    }

    summary.objectsUpdated = touchedObjects.size;
    if (dryRun) {
      return summary;
    }

    if (
      updates.size > 0 ||
      deleteIds.size > 0 ||
      statMerges.size > 0 ||
      primaryReassigns.length > 0 ||
      primaryFlagFixes.length > 0 ||
      countSyncs.length > 0 ||
      clearVersionPublishedAts.length > 0 ||
      lastUpdatedSyncs.length > 0
    ) {
      const updStmt = db.prepare("UPDATE object_sources SET url = ?, author = ? WHERE id = ?");
      const updWithRawStmt = db.prepare("UPDATE object_sources SET url = ?, author = ?, raw_id = ? WHERE id = ?");
      const updStatMergeStmt = db.prepare(
        `UPDATE object_sources
         SET downloads = MAX(downloads, ?),
             stars = CASE WHEN ? IS NULL THEN stars WHEN stars IS NULL THEN ? ELSE MAX(stars, ?) END,
             fetched_at = ?
         WHERE id = ?`,
      );
      const delStmt = db.prepare("DELETE FROM object_sources WHERE id = ?");
      const updObjPrimaryStmt = db.prepare("UPDATE objects SET primary_version_id = ? WHERE object_id = ?");
      const resetPrimaryFlagsStmt = db.prepare("UPDATE object_versions SET is_primary = 0 WHERE object_id = ?");
      const setPrimaryFlagStmt = db.prepare(
        "UPDATE object_versions SET is_primary = 1 WHERE object_id = ? AND version_id = ?",
      );
      const updObjCountsStmt = hasStarsCol
        ? db.prepare("UPDATE objects SET source_count = ?, version_count = ?, stars = ? WHERE object_id = ?")
        : db.prepare("UPDATE objects SET source_count = ?, version_count = ? WHERE object_id = ?");
      const clearVerPublishedAtStmt = db.prepare(
        "UPDATE object_versions SET published_at = '' WHERE version_id = ?",
      );
      const updObjLastUpdatedStmt = db.prepare(
        "UPDATE objects SET last_updated = ? WHERE object_id = ?",
      );
      const getVerV4FtsStmt = db.prepare(
        "SELECT skill_md, capabilities, expected_input, credentials, config_env_vars, data_providers FROM object_versions WHERE version_id = ?",
      );
      const getSrcObjStmt = db.prepare("SELECT object_id FROM object_sources WHERE id = ?");
      const touchedObjectIds = new Set<string>();

      for (const id of deleteIds) {
        const srcRow = getSrcObjStmt.get(id) as { object_id?: string } | undefined;
        if (srcRow?.object_id) touchedObjectIds.add(srcRow.object_id);
        delStmt.run(id);
      }
      for (const u of updates.values()) {
        const srcRow = getSrcObjStmt.get(u.id) as { object_id?: string } | undefined;
        if (srcRow?.object_id) touchedObjectIds.add(srcRow.object_id);
        if (u.rawId) {
          updWithRawStmt.run(u.url, u.author, u.rawId, u.id);
        } else {
          updStmt.run(u.url, u.author, u.id);
        }
      }
      for (const [id, m] of statMerges.entries()) {
        if (deleteIds.has(id)) continue;
        const srcRow = getSrcObjStmt.get(id) as { object_id?: string } | undefined;
        if (srcRow?.object_id) touchedObjectIds.add(srcRow.object_id);
        updStatMergeStmt.run(m.downloads, m.stars, m.stars, m.stars, m.fetchedAt, id);
      }
      for (const r of primaryReassigns) {
        touchedObjectIds.add(r.objectId);
        updObjPrimaryStmt.run(r.newPrimaryVersionId, r.objectId);
        try {
          const verRow = getVerV4FtsStmt.get(r.newPrimaryVersionId) as
            | {
                skill_md?: string;
                capabilities?: string;
                expected_input?: string;
                credentials?: string;
                config_env_vars?: string;
                data_providers?: string;
              }
            | undefined;
          const envVars = [
            ...new Set([
              ...parseV4Credentials(verRow?.credentials)
                .map((c) => c.envVar)
                .filter((x): x is string => Boolean(x)),
              ...filterUserFacingConfigEnvVars(parseStringArray(verRow?.config_env_vars)),
            ]),
          ];
          upsertV4FtsRow(db, {
            objectId: r.objectId,
            name: r.name,
            summary: r.summary,
            capabilities: parseStringArray(verRow?.capabilities),
            expectedInput: verRow?.expected_input ?? "",
            envVars,
            dataProviders: normalizeDataProviders(parseStringArray(verRow?.data_providers)),
            skillMd: verRow?.skill_md ?? "",
          });
        } catch {
        }
      }
      for (const f of primaryFlagFixes) {
        touchedObjectIds.add(f.objectId);
        resetPrimaryFlagsStmt.run(f.objectId);
        setPrimaryFlagStmt.run(f.objectId, f.primaryVersionId);
      }
      for (const c of countSyncs) {
        touchedObjectIds.add(c.objectId);
        if (hasStarsCol) {
          updObjCountsStmt.run(c.sourceCount, c.versionCount, c.stars ?? 0, c.objectId);
        } else {
          updObjCountsStmt.run(c.sourceCount, c.versionCount, c.objectId);
        }
      }
      for (const verId of clearVersionPublishedAts) {
        clearVerPublishedAtStmt.run(verId);
      }
      for (const l of lastUpdatedSyncs) {
        touchedObjectIds.add(l.objectId);
        updObjLastUpdatedStmt.run(l.lastUpdated, l.objectId);
      }
    }

    if (inTx) {
      recomputeLinkedSkillCounts(db);
      clearSearchWarmupStamp(db);
      db.exec("COMMIT");
      inTx = false;
      ensureV4BrowseCoveringIndexes(db, { forceAnalyze: true });
    }
    return summary;
  } catch (e) {
    if (inTx) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
    }
    throw e;
  }
}

function parsePipelineMetaSafe(
  raw: string | null | undefined,
): { obj: Record<string, unknown>; malformedRaw: string | null } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { obj: {}, malformedRaw: null };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { obj: parsed as Record<string, unknown>, malformedRaw: null };
    }
    return { obj: {}, malformedRaw: trimmed.slice(0, 500) };
  } catch {
    return { obj: {}, malformedRaw: trimmed.slice(0, 500) };
  }
}

export function reconcileV4StaticFacts(
  db: DatabaseSync,
  opts: {
    dryRun?: boolean;
    force?: boolean;
    retryIncomplete?: boolean;
    packagesDir?: string;
    batchSize?: number;
    onBeforeWriteBatch?: () => void;
  } = {},
): StaticFactReconcileSummary {
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  const retryIncomplete = opts.retryIncomplete ?? false;
  const batchSize = Math.max(50, opts.batchSize ?? 500);
  const summary: StaticFactReconcileSummary = {
    scannerVersion: SKILL_CARD_SCANNER_VERSION,
    scanned: 0,
    updated: 0,
    providersAdded: 0,
    hostsAdded: 0,
    scriptsReconciled: 0,
    securityEscalated: 0,
    namesRepaired: 0,
    ftsRefreshed: 0,
    usedLocalZips: 0,
    incompleteZipScans: 0,
    skippedConcurrent: 0,
    skippedPublicOrDemo: false,
  };

  const distMeta = db
    .prepare("SELECT value FROM meta WHERE key = 'distribution_mode'")
    .get() as { value?: string } | undefined;
  if (distMeta?.value === "public-metadata-index") {
    summary.skippedPublicOrDemo = true;
    return summary;
  }

  const verCols = new Set(
    (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!verCols.has("pipeline_meta") || !verCols.has("data_providers") || !verCols.has("outbound_hosts")) {
    return summary;
  }

  const pkgDirRaw = opts.packagesDir ?? packagesDirPath();

  const staleTargets = db
    .prepare(
      force
        ? `SELECT o.object_id, o.primary_version_id
           FROM objects o
           JOIN object_versions v ON v.version_id = o.primary_version_id
           WHERE v.skill_md IS NOT NULL AND trim(v.skill_md) != ''
             AND (NOT json_valid(v.pipeline_meta) OR COALESCE(json_extract(v.pipeline_meta, '$.syntheticDemo'), 0) != 1)
           ORDER BY o.rowid ASC`
        : retryIncomplete
          ? `SELECT o.object_id, o.primary_version_id
             FROM objects o
             JOIN object_versions v ON v.version_id = o.primary_version_id
             WHERE v.skill_md IS NOT NULL AND trim(v.skill_md) != ''
               AND (
                 NOT json_valid(v.pipeline_meta)
                 OR (
                   COALESCE(json_extract(v.pipeline_meta, '$.syntheticDemo'), 0) != 1
                   AND (
                     COALESCE(json_extract(v.pipeline_meta, '$.scannerVersion'), '') != ?
                     OR json_extract(v.pipeline_meta, '$.staticReconcileIncomplete') IN (1, 'true')
                   )
                 )
               )
             ORDER BY o.rowid ASC`
          : `SELECT o.object_id, o.primary_version_id
             FROM objects o
             JOIN object_versions v ON v.version_id = o.primary_version_id
             WHERE v.skill_md IS NOT NULL AND trim(v.skill_md) != ''
               AND (
                 NOT json_valid(v.pipeline_meta)
                 OR (
                   COALESCE(json_extract(v.pipeline_meta, '$.syntheticDemo'), 0) != 1
                   AND (
                     COALESCE(json_extract(v.pipeline_meta, '$.scannerVersion'), '') != ?
                     OR json_extract(v.pipeline_meta, '$.staticReconcileIncomplete') IN (1, 'true')
                   )
                   AND NOT (
                     json_extract(v.pipeline_meta, '$.staticReconcileIncomplete') IN (1, 'true')
                     AND COALESCE(json_extract(v.pipeline_meta, '$.staticReconcilePartialVersion'), '') = ?
                     AND COALESCE(json_extract(v.pipeline_meta, '$.staticReconcileReason'), '') = 'oversized_zip_entries'
                   )
                 )
               )
             ORDER BY o.rowid ASC`,
    )
    .all(...(force ? [] : retryIncomplete ? [SKILL_CARD_SCANNER_VERSION] : [SKILL_CARD_SCANNER_VERSION, SKILL_CARD_SCANNER_VERSION])) as {
      object_id: string;
      primary_version_id: string;
    }[];

  if (staleTargets.length === 0) {
    const demoCheck = db
      .prepare(
        `SELECT count(*) AS total,
                sum(CASE WHEN json_valid(v.pipeline_meta) AND COALESCE(json_extract(v.pipeline_meta, '$.syntheticDemo'), 0) = 1 THEN 1 ELSE 0 END) AS demos
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE v.skill_md IS NOT NULL AND trim(v.skill_md) != ''`,
      )
      .get() as { total: number; demos: number | null };
    if (demoCheck.total > 0 && demoCheck.total === (demoCheck.demos ?? 0)) {
      summary.skippedPublicOrDemo = true;
    }
    return summary;
  }

  const primaryUrlByObj = new Map<string, string>();
  const verPrimaryMap = new Map(staleTargets.map((r) => [r.object_id, r.primary_version_id]));
  const srcRows = db
    .prepare("SELECT object_id, version_id, url FROM object_sources ORDER BY downloads DESC, id ASC")
    .all() as { object_id: string; version_id: string | null; url: string }[];
  for (const s of srcRows) {
    const targetVer = verPrimaryMap.get(s.object_id);
    if (!targetVer) continue;
    if (s.version_id === targetVer && !primaryUrlByObj.has(s.object_id)) {
      primaryUrlByObj.set(s.object_id, s.url);
    }
  }
  for (const s of srcRows) {
    if (verPrimaryMap.has(s.object_id) && !primaryUrlByObj.has(s.object_id)) {
      primaryUrlByObj.set(s.object_id, s.url);
    }
  }

  const selectLiveStmt = db.prepare(
    `SELECT o.primary_version_id, o.name, o.summary,
            v.skill_md, v.capabilities, v.expected_input,
            v.credentials, v.config_env_vars,
            v.data_providers, v.outbound_hosts, v.pipeline_meta,
            v.execution_mode, v.analysis_scope,
            v.scripts_count, v.script_runtimes, v.implementation_quality,
            v.security_status, v.security_note,
            v.mutation_scope, v.live_trading
     FROM objects o
     JOIN object_versions v ON v.version_id = o.primary_version_id
     WHERE o.object_id = ?`,
  );
  const updVerStmt = db.prepare(
    `UPDATE object_versions
     SET data_providers = ?, outbound_hosts = ?, pipeline_meta = ?,
         execution_mode = ?, analysis_scope = ?,
         scripts_count = ?, script_runtimes = ?, implementation_quality = ?,
         security_status = ?, security_note = ?,
         mutation_scope = ?, live_trading = ?
     WHERE version_id = ?
       AND data_providers = ?
       AND outbound_hosts = ?
       AND pipeline_meta = ?
       AND execution_mode = ?
       AND analysis_scope = ?
       AND scripts_count = ?
       AND script_runtimes = ?
       AND implementation_quality = ?
       AND security_status = ?
       AND security_note = ?
       AND mutation_scope = ?
       AND live_trading = ?`,
  );
  const updObjNameStmt = db.prepare(
    "UPDATE objects SET name = ? WHERE object_id = ? AND name = ? AND primary_version_id = ?",
  );
  const reconciledAt = new Date().toISOString();

  for (let start = 0; start < staleTargets.length; start += batchSize) {
    const targetSlice = staleTargets.slice(start, start + batchSize);
    const placeholders = targetSlice.map(() => "?").join(",");
    const hasCleanPkgShaCol = (
      db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]
    ).some((c) => c.name === "clean_package_sha256");
    const chunk = db
      .prepare(
        `SELECT o.object_id, o.primary_version_id, o.name, o.summary, o.language,
                v.entry_path, v.root_dir, v.zip_key, v.package_sha256,
                ${hasCleanPkgShaCol ? "v.clean_package_sha256" : "NULL AS clean_package_sha256"},
                v.package_source, v.skill_md, v.file_tree,
                v.capabilities, v.expected_input, v.credentials, v.config_env_vars,
                v.data_providers, v.outbound_hosts, v.pipeline_meta,
                v.execution_mode, v.analysis_scope,
                v.scripts_count, v.script_runtimes, v.implementation_quality,
                v.security_status, v.security_note,
                v.mutation_scope, v.live_trading
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE o.object_id IN (${placeholders})
         ORDER BY o.rowid ASC`,
      )
      .all(...targetSlice.map((t) => t.object_id)) as {
        object_id: string;
        primary_version_id: string;
        name: string;
        summary: string;
        language: string;
        entry_path: string;
        root_dir: string;
        zip_key: string | null;
        package_sha256: string | null;
        clean_package_sha256: string | null;
        package_source: string | null;
        skill_md: string;
        file_tree: string;
        capabilities: string;
        expected_input: string;
        credentials: string;
        config_env_vars: string;
        data_providers: string;
        outbound_hosts: string;
        pipeline_meta: string;
        execution_mode: string;
        analysis_scope: string;
        scripts_count: number;
        script_runtimes: string;
        implementation_quality: string;
        security_status: string;
        security_note: string;
        mutation_scope: string;
        live_trading: string;
      }[];

    const pending: {
      objectId: string;
      versionId: string;
      origName: string;
      name: string;
      repairedName: string | null;
      summary: string;
      origCapabilitiesJson: string;
      capabilities: string[];
      origExpectedInput: string;
      expectedInput: string;
      origCredentialsJson: string;
      origConfigEnvVarsJson: string;
      envVars: string[];
      origProvidersJson: string;
      origHostsJson: string;
      origPipelineMeta: string;
      origExecutionMode: string;
      origAnalysisScope: string;
      origScriptsCount: number;
      origScriptRuntimesJson: string;
      origImplQuality: string;
      origSecurityStatus: string;
      origSecurityNote: string;
      origMutationScope: string;
      origLiveTrading: string;
      nextProviders: string[];
      nextHosts: string[];
      nextPipelineMeta: string;
      nextExecutionMode: string;
      nextAnalysisScope: string;
      nextScriptsCount: number;
      nextScriptRuntimesJson: string;
      nextImplQuality: string;
      nextSecurityStatus: string;
      nextSecurityNote: string;
      nextMutationScope: string;
      nextLiveTrading: string;
      addedProvidersCount: number;
      addedHostsCount: number;
      scriptsChanged: boolean;
      securityEscalated: boolean;
      incompleteZip: boolean;
      skillMd: string;
    }[] = [];

    for (const r of chunk) {
      summary.scanned += 1;
      let hasCompanionFiles = true;
      try {
        const parsedTree = JSON.parse(r.file_tree) as unknown;
        if (Array.isArray(parsedTree) && parsedTree.length === 1) {
          const sole: unknown = parsedTree[0];
          const solePath =
            typeof sole === "string"
              ? sole.trim()
              : sole !== null &&
                  typeof sole === "object" &&
                  !Array.isArray(sole) &&
                  typeof (sole as { path?: unknown }).path === "string"
                ? (sole as { path: string }).path.trim()
                : "";
          const normSole = solePath ? cleanArchiveRelPath(solePath.replace(/^\.\//, "")) : null;
          const normEntry = cleanArchiveRelPath((r.entry_path || "SKILL.md").replace(/^\.\//, "")) ?? "SKILL.md";
          if (normSole && normSole.toLowerCase() === normEntry.toLowerCase()) {
            hasCompanionFiles = false;
          }
        }
      } catch {
      }
      const hasZipPackageSource = r.package_source === "zip";
      const requiresLocalZip = hasZipPackageSource && hasCompanionFiles && Boolean(r.zip_key);
      const tryLocalZip = hasCompanionFiles && Boolean(r.zip_key);
      const resolvedZip = tryLocalZip ? resolvePackageZipFile(r.zip_key, pkgDirRaw) : null;
      let zipEntries: PackageTextEntry[] | null = null;
      let zipScanComplete = false;
      let incompleteReason: string | null = null;
      if (resolvedZip) {
        const expectedSkillMdSha = r.package_sha256 ? null : sha256Hex(normalizeForChecksum(r.skill_md));
        const zipRes = readPackageForStaticReconcile(resolvedZip, {
          rootDir: r.root_dir || "",
          entryPath: r.entry_path,
          packageSha256: r.package_sha256,
          cleanPackageSha256: r.clean_package_sha256,
          skillMdSha256: expectedSkillMdSha,
          fileTreeJson: r.file_tree,
        });
        if (zipRes.integrityOk && zipRes.archiveOk && !zipRes.exceededTotal && zipRes.textEntries) {
          zipEntries = zipRes.textEntries;
          summary.usedLocalZips += 1;
        }
        zipScanComplete = zipRes.complete;
        if (!zipScanComplete) {
          const unextractedRels = new Set(
            (zipRes.textEntries ?? []).filter((e) => e.text === null).map((e) => e.rel),
          );
          const trulyMissing = zipRes.missingExpectedPaths.filter((p) => !unextractedRels.has(p));
          if (!zipRes.archiveOk) incompleteReason = "archive_unreadable";
          else if (!zipRes.integrityOk) incompleteReason = "zip_integrity_mismatch";
          else if (zipRes.exceededTotal) incompleteReason = "exceeded_total_bytes";
          else if (trulyMissing.length > 0) incompleteReason = "missing_expected_paths";
          else if (zipRes.hasUnextractedTextEntries) incompleteReason = "oversized_zip_entries";
          else incompleteReason = "incomplete_zip";
        }
      } else if (requiresLocalZip) {
        incompleteReason = "missing_local_zip";
      }
      const scanComplete = !requiresLocalZip || zipScanComplete;

      const { staticFacts } = extractStaticFacts({
        name: r.name,
        language: r.language || "en",
        skillMd: r.skill_md,
        entryPath: r.entry_path,
        fileTreeJson: r.file_tree,
        zipEntries,
      });

      const linkedIfaces = getLinkedInterfacesForVersion(db, r.primary_version_id);
      const linkedCanonicalNames = linkedIfaces.map((li) => li.name);
      const linkedNormKeys = new Set(
        linkedIfaces.flatMap((li) => [
          li.interfaceId.toLowerCase(),
          li.name.toLowerCase(),
          li.interfaceId.toLowerCase().replace(/[^a-z0-9]/g, ""),
          li.name.toLowerCase().replace(/[^a-z0-9]/g, ""),
        ]),
      );
      const filteredStaticProviders =
        linkedIfaces.length > 0
          ? staticFacts.dataProviders.filter((p) => {
              const low = p.trim().toLowerCase();
              const compact = low.replace(/[^a-z0-9]/g, "");
              return !linkedNormKeys.has(low) && !linkedNormKeys.has(compact);
            })
          : staticFacts.dataProviders;
      const existingProviders = normalizeDataProviders(parseStringArray(r.data_providers));
      const nextProviders = normalizeDataProviders([
        ...linkedCanonicalNames,
        ...existingProviders,
        ...filteredStaticProviders,
      ]);
      const addedProvidersCount = Math.max(0, nextProviders.length - existingProviders.length);

      const existingHosts = parseStringArray(r.outbound_hosts);
      const existingHostSet = new Set(existingHosts.map((h) => h.toLowerCase()));
      const nextHosts = [...new Set([...existingHosts, ...staticFacts.codeDomains])].sort((a, b) =>
        a.localeCompare(b),
      );
      const addedHostsCount = nextHosts.filter((h) => !existingHostSet.has(h.toLowerCase())).length;

      const existingRuntimes = parseStringArray(r.script_runtimes);
      const nextScriptsCount = zipScanComplete
        ? staticFacts.scriptsCount
        : Math.max(r.scripts_count, staticFacts.scriptsCount);
      const nextRuntimes = zipScanComplete
        ? staticFacts.engines
        : [...new Set([...existingRuntimes, ...staticFacts.engines])].sort();
      const nextScriptRuntimesJson = JSON.stringify(nextRuntimes);
      const discoveredNewScripts = nextScriptsCount > r.scripts_count;
      const nextExecutionMode = nextScriptsCount > 0 ? "runnable_script" : r.execution_mode;
      const nextAnalysisScope =
        r.scripts_count === 0 && nextScriptsCount > 0 && r.analysis_scope === "doc_only"
          ? "static_scripts_only"
          : r.analysis_scope;
      const nextImplQuality =
        r.scripts_count === 0 && nextScriptsCount > 0 && r.implementation_quality === "no_code"
          ? "uninspected"
          : r.implementation_quality;
      const discoveredFirstScripts = r.scripts_count === 0 && nextScriptsCount > 0;
      const nextLiveTrading =
        r.live_trading === "live_broker_order" || (discoveredFirstScripts && staticFacts.hasBrokerOrders)
          ? "live_broker_order"
          : discoveredFirstScripts
            ? "unverified"
            : r.live_trading;
      const nextMutationScope =
        r.mutation_scope === "external_mutation" ||
        nextLiveTrading === "live_broker_order" ||
        (discoveredFirstScripts && staticFacts.hasExternalMutations)
          ? "external_mutation"
          : discoveredFirstScripts
            ? "unverified"
            : r.mutation_scope;
      const scriptsChanged =
        nextScriptsCount !== r.scripts_count ||
        nextScriptRuntimesJson !== r.script_runtimes ||
        nextExecutionMode !== r.execution_mode ||
        nextAnalysisScope !== r.analysis_scope ||
        nextImplQuality !== r.implementation_quality ||
        nextMutationScope !== r.mutation_scope ||
        nextLiveTrading !== r.live_trading;

      const hardSignals = staticFacts.securitySignals.filter((s) => HARD_STATIC_SECURITY_SIGNALS.has(s));
      const hardSecurityEscalated =
        r.security_status !== "suspicious" && hasHardStaticSecuritySignal(staticFacts.securitySignals);
      const uninspectedSecurityEscalated =
        !hardSecurityEscalated && discoveredNewScripts && r.security_status === "clean";
      const securityEscalated = hardSecurityEscalated || uninspectedSecurityEscalated;
      const nextSecurityStatus = hardSecurityEscalated
        ? "suspicious"
        : uninspectedSecurityEscalated
          ? "uninspected"
          : r.security_status;
      const nextSecurityNote = hardSecurityEscalated
        ? sanitizeCardText(
            `Static scanner detected hard security signal(s): ${hardSignals.join(", ")}`,
            MAX_SECURITY_NOTE_CHARS,
          )
        : r.security_note;

      const repairedRaw = repairCorruptedSkillName(
        r.name,
        r.skill_md,
        null,
        r.entry_path,
        primaryUrlByObj.get(r.object_id) ?? null,
      );
      const cleanRepaired = sanitizeCardText(repairedRaw, MAX_OBJECT_NAME_CHARS);
      const nameChanged = cleanRepaired.length > 0 && cleanRepaired !== r.name;

      const { obj: meta, malformedRaw } = parsePipelineMetaSafe(r.pipeline_meta);
      const nextMeta: Record<string, unknown> = { ...meta };
      if (malformedRaw !== null && nextMeta.malformedPreviousPipelineMeta === undefined) {
        nextMeta.malformedPreviousPipelineMeta = malformedRaw;
      }
      if (scanComplete) {
        nextMeta.scannerVersion = SKILL_CARD_SCANNER_VERSION;
        delete nextMeta.staticReconcileIncomplete;
        delete nextMeta.staticReconcilePartialVersion;
        delete nextMeta.staticReconcileReason;
      } else {
        nextMeta.staticReconcileIncomplete = true;
        nextMeta.staticReconcilePartialVersion = SKILL_CARD_SCANNER_VERSION;
        if (incompleteReason) {
          nextMeta.staticReconcileReason = incompleteReason;
        }
      }
      if (addedProvidersCount > 0 || addedHostsCount > 0 || scriptsChanged || securityEscalated || nameChanged) {
        nextMeta.staticReconciledAt = reconciledAt;
      }

      const creds = parseV4Credentials(r.credentials);
      const envVars = [
        ...new Set([
          ...creds.map((c) => c.envVar).filter((x): x is string => typeof x === "string" && x.length > 0),
          ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
        ]),
      ];

      if (dryRun) {
        summary.updated += 1;
        summary.providersAdded += addedProvidersCount;
        summary.hostsAdded += addedHostsCount;
        if (scriptsChanged) summary.scriptsReconciled += 1;
        if (securityEscalated) summary.securityEscalated += 1;
        if (nameChanged) summary.namesRepaired += 1;
        if (!scanComplete) summary.incompleteZipScans += 1;
        summary.ftsRefreshed += 1;
        continue;
      }

      pending.push({
        objectId: r.object_id,
        versionId: r.primary_version_id,
        origName: r.name,
        name: nameChanged ? cleanRepaired : r.name,
        repairedName: nameChanged ? cleanRepaired : null,
        summary: r.summary,
        origCapabilitiesJson: r.capabilities,
        capabilities: parseStringArray(r.capabilities),
        origExpectedInput: r.expected_input,
        expectedInput: r.expected_input || "",
        origCredentialsJson: r.credentials,
        origConfigEnvVarsJson: r.config_env_vars,
        envVars,
        origProvidersJson: r.data_providers,
        origHostsJson: r.outbound_hosts,
        origPipelineMeta: r.pipeline_meta,
        origExecutionMode: r.execution_mode,
        origAnalysisScope: r.analysis_scope,
        origScriptsCount: r.scripts_count,
        origScriptRuntimesJson: r.script_runtimes,
        origImplQuality: r.implementation_quality,
        origSecurityStatus: r.security_status,
        origSecurityNote: r.security_note,
        origMutationScope: r.mutation_scope,
        origLiveTrading: r.live_trading,
        nextProviders,
        nextHosts,
        nextPipelineMeta: JSON.stringify(nextMeta),
        nextExecutionMode,
        nextAnalysisScope,
        nextScriptsCount,
        nextScriptRuntimesJson,
        nextImplQuality,
        nextSecurityStatus,
        nextSecurityNote,
        nextMutationScope,
        nextLiveTrading,
        addedProvidersCount,
        addedHostsCount,
        scriptsChanged,
        securityEscalated,
        incompleteZip: !scanComplete,
        skillMd: r.skill_md,
      });
    }

    if (dryRun || pending.length === 0) continue;
    opts.onBeforeWriteBatch?.();

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of pending) {
        const live = selectLiveStmt.get(item.objectId) as
          | {
              primary_version_id: string;
              name: string;
              summary: string;
              skill_md: string;
              capabilities: string;
              expected_input: string;
              credentials: string;
              config_env_vars: string;
              data_providers: string;
              outbound_hosts: string;
              pipeline_meta: string;
              execution_mode: string;
              analysis_scope: string;
              scripts_count: number;
              script_runtimes: string;
              implementation_quality: string;
              security_status: string;
              security_note: string;
              mutation_scope: string;
              live_trading: string;
            }
          | undefined;
        if (
          !live ||
          live.primary_version_id !== item.versionId ||
          live.name !== item.origName ||
          live.summary !== item.summary ||
          live.skill_md !== item.skillMd ||
          live.capabilities !== item.origCapabilitiesJson ||
          live.expected_input !== item.origExpectedInput ||
          live.credentials !== item.origCredentialsJson ||
          live.config_env_vars !== item.origConfigEnvVarsJson ||
          live.data_providers !== item.origProvidersJson ||
          live.outbound_hosts !== item.origHostsJson ||
          live.pipeline_meta !== item.origPipelineMeta ||
          live.execution_mode !== item.origExecutionMode ||
          live.analysis_scope !== item.origAnalysisScope ||
          live.scripts_count !== item.origScriptsCount ||
          live.script_runtimes !== item.origScriptRuntimesJson ||
          live.implementation_quality !== item.origImplQuality ||
          live.security_status !== item.origSecurityStatus ||
          live.security_note !== item.origSecurityNote ||
          live.mutation_scope !== item.origMutationScope ||
          live.live_trading !== item.origLiveTrading
        ) {
          summary.skippedConcurrent += 1;
          continue;
        }
        const res = updVerStmt.run(
          JSON.stringify(item.nextProviders),
          JSON.stringify(item.nextHosts),
          item.nextPipelineMeta,
          item.nextExecutionMode,
          item.nextAnalysisScope,
          item.nextScriptsCount,
          item.nextScriptRuntimesJson,
          item.nextImplQuality,
          item.nextSecurityStatus,
          item.nextSecurityNote,
          item.nextMutationScope,
          item.nextLiveTrading,
          item.versionId,
          item.origProvidersJson,
          item.origHostsJson,
          item.origPipelineMeta,
          item.origExecutionMode,
          item.origAnalysisScope,
          item.origScriptsCount,
          item.origScriptRuntimesJson,
          item.origImplQuality,
          item.origSecurityStatus,
          item.origSecurityNote,
          item.origMutationScope,
          item.origLiveTrading,
        );
        if (Number(res.changes) === 0) {
          summary.skippedConcurrent += 1;
          continue;
        }
        let appliedName = item.origName;
        if (item.repairedName) {
          const nameRes = updObjNameStmt.run(item.repairedName, item.objectId, item.origName, item.versionId);
          if (Number(nameRes.changes) > 0) {
            appliedName = item.repairedName;
            summary.namesRepaired += 1;
          }
        }
        upsertV4FtsRow(db, {
          objectId: item.objectId,
          name: appliedName,
          summary: item.summary,
          capabilities: item.capabilities,
          expectedInput: item.expectedInput,
          envVars: item.envVars,
          dataProviders: item.nextProviders,
          skillMd: item.skillMd,
        });
        summary.updated += 1;
        summary.providersAdded += item.addedProvidersCount;
        summary.hostsAdded += item.addedHostsCount;
        if (item.scriptsChanged) summary.scriptsReconciled += 1;
        if (item.securityEscalated) summary.securityEscalated += 1;
        if (item.incompleteZip) summary.incompleteZipScans += 1;
        summary.ftsRefreshed += 1;
      }
      recomputeLinkedSkillCounts(db);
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

  return summary;
}

function decodeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

async function resolveLegacyClawHubHandles(
  db: DatabaseSync,
): Promise<Map<string, { handle: string; slug: string; displayName: string | null }>> {
  const rows = db
    .prepare("SELECT object_id, url, author FROM object_sources WHERE platform = 'clawhub'")
    .all() as { object_id: string; url: string; author: string }[];
  const siblingSh = db
    .prepare("SELECT object_id, url FROM object_sources WHERE platform = 'skillhub' AND url LIKE '%/clawhub_%'")
    .all() as { object_id: string; url: string }[];
  const shClawOwnersByObj = new Map<string, Set<string>>();
  for (const s of siblingSh) {
    const m = s.url.match(/\/skills\/clawhub_([^/]+)\//i);
    if (!m?.[1]) continue;
    let set = shClawOwnersByObj.get(s.object_id);
    if (!set) {
      set = new Set();
      shClawOwnersByObj.set(s.object_id, set);
    }
    set.add(m[1].trim());
  }

  const tasks: { slug: string; author: string; objectId: string; candidates: string[] }[] = [];
  const seenTask = new Set<string>();
  for (const r of rows) {
    const slug = extractLegacyClawHubSlug(r.url);
    if (!slug) continue;
    const author = (r.author || "").trim();
    const candidates: string[] = [];
    const addCand = (raw: string | null | undefined) => {
      const val = (raw || "").trim();
      if (!val || val.toLowerCase() === "unknown" || !SAFE_HANDLE_RE.test(val)) return;
      if (!candidates.some((c) => c.toLowerCase() === val.toLowerCase())) candidates.push(val);
    };
    addCand(author);
    for (const shOwner of shClawOwnersByObj.get(r.object_id) ?? []) addCand(shOwner);
    const key = `${slug.toLowerCase()}|${author.toLowerCase()}|${r.object_id}`;
    if (seenTask.has(key)) continue;
    seenTask.add(key);
    tasks.push({ slug, author, objectId: r.object_id, candidates });
  }

  const out = new Map<string, { handle: string; slug: string; displayName: string | null }>();
  if (tasks.length === 0) return out;

  const headers = { Accept: "application/json", "User-Agent": "Skillplexity/1.0" };
  const fetchWithRetry = async (url: string): Promise<Response> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      return res;
    }
    return fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  };

  const probeSkill = async (
    slug: string,
    ownerHandle?: string,
  ): Promise<{ status: number; handle?: string; slug?: string; displayName?: string | null }> => {
    const qs = ownerHandle
      ? `slug=${encodeURIComponent(slug)}&ownerHandle=${encodeURIComponent(ownerHandle)}`
      : `slug=${encodeURIComponent(slug)}`;
    const res = await fetchWithRetry(`https://clawhub.ai/api/skill?${qs}`);
    if (!res.ok) return { status: res.status };
    const d = (await res.json()) as {
      skill?: { slug?: string };
      owner?: { handle?: string; displayName?: string };
    };
    const handle = d.owner?.handle?.trim();
    const displayName = d.owner?.displayName?.trim() || null;
    const canonicalSlug = d.skill?.slug?.trim() || slug;
    if (handle && SAFE_HANDLE_RE.test(handle) && SAFE_SLUG_RE.test(canonicalSlug)) {
      return { status: 200, handle, slug: canonicalSlug, displayName };
    }
    return { status: 200 };
  };

  await mapWithConcurrency(tasks, 2, async (task) => {
    try {
      if (task.candidates.length > 0) {
        const verifiedCands: { handle: string; slug: string; displayName: string | null }[] = [];
        for (const cand of task.candidates) {
          const hit = await probeSkill(task.slug, cand);
          if (hit.status === 200 && hit.handle && hit.slug) {
            verifiedCands.push({ handle: hit.handle, slug: hit.slug, displayName: hit.displayName ?? null });
          }
        }
        if (verifiedCands.length === 1) {
          out.set(`${task.slug.toLowerCase()}|obj:${task.objectId}`, verifiedCands[0]);
          return;
        }
        if (verifiedCands.length > 1 && task.author) {
          const exact = verifiedCands.find((c) => c.handle.toLowerCase() === task.author.toLowerCase());
          if (exact) {
            out.set(`${task.slug.toLowerCase()}|obj:${task.objectId}`, exact);
            return;
          }
        }
      }
      const bare = await probeSkill(task.slug);
      if (bare.status === 200 && bare.handle && bare.slug) {
        out.set(task.slug.toLowerCase(), {
          handle: bare.handle,
          slug: bare.slug,
          displayName: bare.displayName ?? null,
        });
        return;
      }
      if (bare.status !== 409) return;
      const v1 = await fetchWithRetry(`https://clawhub.ai/api/v1/skills/${encodeURIComponent(task.slug)}`);
      if (v1.status === 409) {
        const payload = (await v1.json()) as { matches?: { ownerHandle?: string; slug?: string }[] };
        const matches = Array.isArray(payload.matches) ? payload.matches : [];
        const slugLower = task.slug.toLowerCase();
        const authorLower = task.author.toLowerCase();
        const exactMatches = matches.filter((m) => {
          const h = (m.ownerHandle || "").trim().toLowerCase();
          if (!h) return false;
          if (authorLower && h === authorLower) return true;
          return !authorLower && slugLower.startsWith(`${h}-`);
        });
        if (exactMatches.length === 1 && exactMatches[0].ownerHandle && SAFE_HANDLE_RE.test(exactMatches[0].ownerHandle.trim())) {
          const hit = await probeSkill(task.slug, exactMatches[0].ownerHandle.trim());
          if (hit.status === 200 && hit.handle && hit.slug) {
            out.set(`${task.slug.toLowerCase()}|obj:${task.objectId}`, {
              handle: hit.handle,
              slug: hit.slug,
              displayName: hit.displayName ?? null,
            });
          }
        }
      }
    } catch {
    }
  });
  return out;
}

export async function resolveVerifiedGithubPins(
  db: DatabaseSync,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<number, string>> {
  const verCols = new Set(
    (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
  );
  const hasEntryPathCol = verCols.has("entry_path");
  const entrySelect = hasEntryPathCol ? "v.entry_path" : "NULL AS entry_path";
  const rows = (
    db
      .prepare(
        `SELECT s.id, s.url, v.skill_md, v.file_tree, ${entrySelect}
         FROM object_sources s
         JOIN object_versions v ON v.version_id = s.version_id
         WHERE s.platform IN ('skillssh', 'agentskill')
           AND v.skill_md IS NOT NULL
           AND trim(v.skill_md) != ''`,
      )
      .all() as {
      id: number;
      url: string;
      skill_md: string;
      file_tree: string;
      entry_path: string | null;
    }[]
  ).map((r) => ({
    id: r.id,
    url: r.url,
    expectedSkillMdSha: sha256Hex(normalizeForChecksum(r.skill_md)),
    fileTreeJson: r.file_tree,
    entryPath: (r.entry_path ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, ""),
  }));

  const shaCache = new Map<string, string | null>();
  const out = new Map<number, string>();

  const getSha = async (owner: string, repo: string, ref: string): Promise<string | null> => {
    const decodedRef = decodeOnce(ref);
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}@${decodedRef}`;
    if (shaCache.has(key)) return shaCache.get(key) ?? null;
    try {
      const res = await fetchImpl(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(decodedRef)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github.sha",
            "User-Agent": "Skillplexity/1.0",
          },
        },
      );
      if (!res.ok) {
        if (res.status === 404 || res.status === 422) shaCache.set(key, null);
        return null;
      }
      const sha = (await res.text()).trim();
      const valid = GH_SHA_RE.test(sha) ? sha : null;
      shaCache.set(key, valid);
      return valid;
    } catch {
      return null;
    }
  };

  await mapWithConcurrency(rows, 4, async (r) => {
    const m = r.url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
    if (!m) return;
    const [, owner, repo, ref, filePath] = m;
    if (GH_SHA_RE.test(ref)) return;
    const sha = await getSha(owner, repo, ref);
    if (!sha) return;
    try {
      const rawRes = await fetchImpl(`https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${filePath}`, {
        headers: { "User-Agent": "Skillplexity/1.0" },
      });
      if (!rawRes.ok) return;
      const text = await rawRes.text();
      if (sha256Hex(normalizeForChecksum(text)) !== r.expectedSkillMdSha) return;

      let treeFiles: { path?: string; sha256?: string }[] = [];
      try {
        const parsed = JSON.parse(r.fileTreeJson) as unknown;
        if (Array.isArray(parsed)) treeFiles = parsed as { path?: string; sha256?: string }[];
      } catch {
        return;
      }
      const dirPrefix = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/") + 1) : "";
      const urlEntryName = decodeOnce(filePath.includes("/") ? filePath.slice(filePath.lastIndexOf("/") + 1) : filePath);
      const exactEntryPath = (r.entryPath || urlEntryName).replace(/\\/g, "/").replace(/^\/+/, "");
      const companionFiles = treeFiles.filter((f) => {
        if (typeof f.path !== "string") return false;
        if (isPlatformWrapperFile(f.path)) return false;
        const cleanPath = f.path.replace(/\\/g, "/").replace(/^\/+/, "");
        if (cleanPath === exactEntryPath) return false;
        return true;
      });
      for (const cf of companionFiles) {
        if (!cf.path || !cf.sha256) return;
        const relEncoded = cf.path
          .split("/")
          .map((seg) => encodeURIComponent(seg))
          .join("/");
        const cRes = await fetchImpl(
          `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${dirPrefix}${relEncoded}`,
          { headers: { "User-Agent": "Skillplexity/1.0" } },
        );
        if (!cRes.ok) return;
        const cBuf = new Uint8Array(await cRes.arrayBuffer());
        if (sha256Hex(cBuf) !== cf.sha256) return;
      }

      out.set(r.id, `https://github.com/${owner}/${repo}/blob/${sha}/${filePath}`);
    } catch {
    }
  });

  return out;
}

async function resolveSkillHubNamespaces(
  db: DatabaseSync,
): Promise<Map<string, SkillHubNamespaceInfo>> {
  const rows = db
    .prepare("SELECT DISTINCT url FROM object_sources WHERE platform = 'skillhub'")
    .all() as { url: string }[];
  const slugs = new Set<string>();
  for (const r of rows) {
    const fromApi = parseSkillHubApiPair(r.url);
    if (fromApi) {
      const ns = fromApi.ns.toLowerCase();
      if (!ns.startsWith("clawhub_") && !ns.startsWith("user_") && !ns.startsWith("u_")) {
        slugs.add(fromApi.slug);
      }
      continue;
    }
    try {
      const u = new URL(r.url);
      const host = u.hostname.toLowerCase();
      if (host !== "skillhub.cn" && host !== "www.skillhub.cn") continue;
      const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (parts[0]?.toLowerCase() !== "skills") continue;
      if (parts.length === 2 && SAFE_SLUG_RE.test(parts[1])) {
        slugs.add(parts[1]);
      } else if (parts.length === 3 && SAFE_SLUG_RE.test(parts[2])) {
        const ns = parts[1].toLowerCase();
        if (!ns.startsWith("clawhub_") && !ns.startsWith("user_") && !ns.startsWith("u_")) {
          slugs.add(parts[2]);
        }
      }
    } catch {
    }
  }
  const out = new Map<string, SkillHubNamespaceInfo>();
  if (slugs.size === 0) return out;

  const headers = {
    Accept: "application/json",
    "User-Agent": "Skillplexity/1.0",
    Origin: "https://skillhub.cn",
    Referer: "https://skillhub.cn/",
  };

  await mapWithConcurrency([...slugs], 4, async (slug) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`https://api.skillhub.cn/api/v1/skills/${encodeURIComponent(slug)}`, {
          headers,
          signal: AbortSignal.timeout(8000),
        });
        if (res.status >= 500 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        if (!res.ok) return;
        const d = (await res.json()) as {
          namespace?: { handle?: string; publicSlug?: string };
          owner?: { handle?: string };
        };
        const handle = d.namespace?.handle?.trim();
        const canonicalSlug = d.namespace?.publicSlug?.trim() || slug;
        const ownerHandle = d.owner?.handle?.trim() || null;
        if (handle && SAFE_HANDLE_RE.test(handle) && SAFE_SLUG_RE.test(canonicalSlug)) {
          out.set(slug.toLowerCase(), { handle, slug: canonicalSlug, ownerHandle });
        }
        return;
      } catch {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    }
  });
  return out;
}

async function main() {
  loadEnv();
  const dbArg = process.argv.find((a) => a.startsWith("--db="));
  const dbPath = dbArg ? path.resolve(dbArg.split("=")[1]) : resolveV3DbPath();
  const dryRun = process.argv.includes("--dry-run");
  const resolveClaw = process.argv.includes("--resolve-clawhub");
  const resolveSh = process.argv.includes("--resolve-skillhub");
  const pinGithub = process.argv.includes("--pin-github");
  const reconcileStatic = process.argv.includes("--reconcile-static");
  const forceStatic = process.argv.includes("--force-static");
  const retryIncomplete = process.argv.includes("--retry-incomplete");

  const db = dryRun ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  if (!dryRun) {
    db.exec("PRAGMA busy_timeout = 15000");
  }
  try {
    const clawhubHandles = resolveClaw ? await resolveLegacyClawHubHandles(db) : undefined;
    const skillhubNamespaces = resolveSh ? await resolveSkillHubNamespaces(db) : undefined;
    let pinnedGithubUrls: Map<number, string> | undefined;
    if (pinGithub) {
      const token = process.env.GITHUB_TOKEN;
      if (!token) {
        console.error("GITHUB_TOKEN is required for --pin-github");
        process.exit(1);
      }
      pinnedGithubUrls = await resolveVerifiedGithubPins(db, token);
    }
    if (!dryRun) {
      invalidateSearchWarmupSnapshot(db, dbPath);
    }
    const summary = repairV3Sources(db, { dryRun, clawhubHandles, skillhubNamespaces, pinnedGithubUrls });
    const staticReconcile =
      reconcileStatic || forceStatic || retryIncomplete
        ? reconcileV4StaticFacts(db, { dryRun, force: forceStatic, retryIncomplete })
        : undefined;
    const warmupRebuilt = !dryRun ? await writeSearchWarmupSnapshot(db, dbPath) : null;
    console.log(
      JSON.stringify(
        {
          dbPath,
          dryRun,
          ...summary,
          ...(staticReconcile ? { staticReconcile } : {}),
          ...(warmupRebuilt ? { warmupRebuilt: { docsCount: warmupRebuilt.docsCount, bytes: warmupRebuilt.bytes } } : {}),
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
