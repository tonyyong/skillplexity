#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadEnv } from "../core/env.js";
import { resolveV3DbPath } from "../core/db.js";
import { mapWithConcurrency } from "../core/gemini-client.js";
import { normalizeForChecksum, sha256Hex } from "../crawlers/package.js";
import { isPlatformWrapperFile } from "../core/version-resolver.js";

const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,63})$/;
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
  authorsFixed: number;
  duplicatesRemoved: number;
  objectsUpdated: number;
}

function parseSkillHubApiPair(raw: string): { ns: string; slug: string } | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "api.skillhub.cn") return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    const [ns, slug] = parts;
    if (!SAFE_HANDLE_RE.test(ns) || !SAFE_SLUG_RE.test(slug)) return null;
    const nsLower = ns.toLowerCase();
    if (nsLower === "api" || nsLower === "skills") return null;
    return { ns, slug };
  } catch {
    return null;
  }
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
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || (host !== "skillhub.cn" && host !== "www.skillhub.cn")) return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() !== "skills") return null;
    if (parts.length === 2) {
      const slug = parts[1];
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
    if (parts.length === 3) {
      const curNs = parts[1];
      const slug = parts[2];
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
  } catch {
    return null;
  }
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
      if (norm) out.add(norm);
    }
  } catch {
  }
  return out;
}

function matchesTakedownUrl(rawUrl: string, takedownUrls: ReadonlySet<string>): boolean {
  const norm = rawUrl.trim().replace(/\/+$/, "").toLowerCase();
  if (!norm) return false;
  if (takedownUrls.has(norm)) return true;
  for (const ex of takedownUrls) {
    if (norm.startsWith(`${ex}/`)) return true;
  }
  return false;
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
  const takedownUrls = loadTakedownUrls(db);
  const rows = db
    .prepare("SELECT id, object_id, version_id, platform, url, author, raw_id FROM object_sources ORDER BY id ASC")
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
    authorsFixed: 0,
    duplicatesRemoved: 0,
    objectsUpdated: 0,
  };

  const seenCanonicalKeys = new Set<string>();
  const updates: { id: number; objectId: string; url: string; author: string; rawId?: string }[] = [];
  const deletes: { id: number; objectId: string }[] = [];
  const touchedObjects = new Set<string>();

  for (const row of rows) {
    let nextUrl = row.url;
    let nextRawId: string | undefined;
    const plat = row.platform.trim().toLowerCase();
    let fixedSh = false;
    let resolvedCh = false;
    let pinnedGh = false;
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
      if (pinned && pinned !== row.url) {
        nextUrl = pinned;
        pinnedGh = true;
      }
    }

    const nextAuthor = deriveCanonicalSourceAuthor(plat, nextUrl, row.author);
    const authorChanged = nextAuthor !== row.author;

    const normUrl = normalizeDedupUrl(plat, nextUrl);
    const dedupKey = `${row.object_id}|${row.version_id ?? ""}|${plat}|${normUrl}`;
    if (seenCanonicalKeys.has(dedupKey)) {
      summary.duplicatesRemoved += 1;
      deletes.push({ id: row.id, objectId: row.object_id });
      touchedObjects.add(row.object_id);
      continue;
    }
    seenCanonicalKeys.add(dedupKey);

    if (fixedSh) summary.skillhubUrlsFixed += 1;
    if (resolvedCh) summary.clawhubUrlsResolved += 1;
    if (pinnedGh) summary.githubUrlsPinned += 1;
    if (authorChanged) summary.authorsFixed += 1;

    if (nextUrl !== row.url || authorChanged || (nextRawId && nextRawId !== row.raw_id)) {
      updates.push({ id: row.id, objectId: row.object_id, url: nextUrl, author: nextAuthor, rawId: nextRawId });
      touchedObjects.add(row.object_id);
    }
  }

  summary.objectsUpdated = touchedObjects.size;
  if (dryRun || (updates.length === 0 && deletes.length === 0)) {
    return summary;
  }

  const updStmt = db.prepare("UPDATE object_sources SET url = ?, author = ? WHERE id = ?");
  const updWithRawStmt = db.prepare("UPDATE object_sources SET url = ?, author = ?, raw_id = ? WHERE id = ?");
  const delStmt = db.prepare("DELETE FROM object_sources WHERE id = ?");
  const cntStmt = db.prepare(
    "SELECT COUNT(DISTINCT platform || '|' || url) AS c FROM object_sources WHERE object_id = ?",
  );
  const updObjCnt = db.prepare("UPDATE objects SET source_count = ? WHERE object_id = ?");

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const d of deletes) {
      delStmt.run(d.id);
    }
    for (const u of updates) {
      if (u.rawId) {
        updWithRawStmt.run(u.url, u.author, u.rawId, u.id);
      } else {
        updStmt.run(u.url, u.author, u.id);
      }
    }
    for (const objId of touchedObjects) {
      const row = cntStmt.get(objId) as { c: number } | undefined;
      updObjCnt.run(row?.c ?? 0, objId);
    }
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
    }
    throw e;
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
        }
        return;
      }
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

async function resolveVerifiedGithubPins(db: DatabaseSync, token: string): Promise<Map<number, string>> {
  const rows = db
    .prepare(
      `SELECT s.id, s.url, v.skill_md_sha256, v.file_tree_json
       FROM object_sources s
       JOIN object_versions v ON v.version_id = s.version_id
       WHERE s.platform IN ('skillssh', 'agentskill')
         AND v.skill_md_sha256 IS NOT NULL`,
    )
    .all() as { id: number; url: string; skill_md_sha256: string; file_tree_json: string }[];

  const shaCache = new Map<string, string | null>();
  const out = new Map<number, string>();

  const getSha = async (owner: string, repo: string, ref: string): Promise<string | null> => {
    const decodedRef = decodeOnce(ref);
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}@${decodedRef}`;
    if (shaCache.has(key)) return shaCache.get(key) ?? null;
    try {
      const res = await fetch(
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
      const rawRes = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${filePath}`, {
        headers: { "User-Agent": "Skillplexity/1.0" },
      });
      if (!rawRes.ok) return;
      const text = await rawRes.text();
      if (sha256Hex(normalizeForChecksum(text)) !== r.skill_md_sha256) return;

      let treeFiles: { path?: string; sha256?: string }[] = [];
      try {
        const parsed = JSON.parse(r.file_tree_json) as unknown;
        if (Array.isArray(parsed)) treeFiles = parsed as { path?: string; sha256?: string }[];
      } catch {
        return;
      }
      const dirPrefix = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/") + 1) : "";
      const companionFiles = treeFiles.filter(
        (f) =>
          typeof f.path === "string" &&
          !isPlatformWrapperFile(f.path) &&
          !/(^|\/)SKILL\.md$/i.test(f.path),
      );
      for (const cf of companionFiles) {
        if (!cf.path || !cf.sha256) return;
        const relEncoded = cf.path
          .split("/")
          .map((seg) => encodeURIComponent(seg))
          .join("/");
        const cRes = await fetch(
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

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 15000");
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
    const summary = repairV3Sources(db, { dryRun, clawhubHandles, skillhubNamespaces, pinnedGithubUrls });
    console.log(JSON.stringify({ dbPath, dryRun, ...summary }, null, 2));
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
