#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { detectStaticSecurityEvidence, hasHardStaticSecuritySignal } from "../../core/skill-card.js";
import { loadCorpus, mergeUpsertSkills, getExistingUrls } from "../corpus.js";
import { isInvestmentRelevant, loadDiscoveryQueries } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const SITEMAP_INDEX_URL = "https://www.skills.sh/sitemap.xml";
const GITHUB_API = "https://api.github.com";
const MAX_CANDIDATES = parseInt(process.env.SKILLSSH_MAX_CANDIDATES ?? "1000", 10);

export interface SkillsshEntry {
  listingUrl: string;
  owner: string;
  repo: string;
  slug: string;
}

interface GitTreeEntry {
  path?: string;
  type?: string;
}

export function parseSitemapLocs(xml: string): string[] {
  const out: string[] = [];
  const re = /<loc>([^<]+)<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const loc = m[1].trim();
    if (loc) out.push(loc);
  }
  return out;
}

export function parseSkillsshUrl(url: string): SkillsshEntry | null {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host !== "skills.sh" && host !== "www.skills.sh") return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length !== 3) return null;
    return {
      listingUrl: `https://www.skills.sh/${parts[0]}/${parts[1]}/${parts[2]}`,
      owner: parts[0],
      repo: parts[1],
      slug: parts[2],
    };
  } catch {
    return null;
  }
}

export function buildSlugMatcher(terms: readonly string[]): RegExp {
  const escaped = terms
    .map((t) => t.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter(Boolean);
  if (escaped.length === 0) return /(?!)/;
  return new RegExp(`(?:^|[-/_])(${escaped.join("|")})(?:$|[-/_])`, "i");
}

export function matchesSkillsshSlug(entry: SkillsshEntry, matcher: RegExp): boolean {
  return matcher.test(`${entry.repo}/${entry.slug}`);
}

export function candidateGithubPathsForSlug(slug: string): string[] {
  return [
    `skills/${slug}/SKILL.md`,
    `${slug}/SKILL.md`,
    `.claude/skills/${slug}/SKILL.md`,
    `.agents/skills/${slug}/SKILL.md`,
  ];
}

export function encodeGithubPath(filePath: string): string {
  return filePath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function isValidSkill(content: string): boolean {
  if (!/^#{1,6}\s+/m.test(content)) return false;
  return content.length > 200;
}

async function fetchSitemapXml(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Skillplexity/1.0" } });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length < 40 || text.length > 20_000_000) return null;
    return text;
  } catch {
    return null;
  }
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Skillplexity/1.0" } });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length < 80 || text.length > 120000) return null;
    if (text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) return null;
    return text;
  } catch {
    return null;
  }
}

const THROWAWAY_KIT_REPO_RE = /-(?:kit|skills?-pack)$/i;
const THROWAWAY_MAX_AGE_MS = 72 * 3_600_000;

export function isLikelyThrowawayKitRepo(meta: {
  repo: string;
  stars?: number | null;
  createdAt?: string | null;
  nowMs?: number;
}): boolean {
  if (!THROWAWAY_KIT_REPO_RE.test(meta.repo)) return false;
  if (typeof meta.stars !== "number" || !Number.isFinite(meta.stars) || meta.stars !== 0) return false;
  if (!meta.createdAt) return false;
  const createdMs = Date.parse(meta.createdAt);
  if (!Number.isFinite(createdMs)) return false;
  const ageMs = (meta.nowMs ?? Date.now()) - createdMs;
  return ageMs >= 0 && ageMs < THROWAWAY_MAX_AGE_MS;
}

export function shouldRejectSkillsshContent(content: string): { rejected: boolean; signals: string[] } {
  const ev = detectStaticSecurityEvidence(content, []);
  if (hasHardStaticSecuritySignal(ev.signals)) {
    return { rejected: true, signals: ev.signals };
  }
  return { rejected: false, signals: [] };
}

async function fetchRepoTreeSkillPaths(
  owner: string,
  repo: string,
  token: string,
  cache: Map<string, { branch: string; paths: string[] } | null>,
): Promise<{ branch: string; paths: string[] } | null> {
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Skillplexity/1.0",
    };
    const repoRes = await fetch(`${GITHUB_API}/repos/${owner}/${repo}`, { headers });
    if (repoRes.status === 403 || repoRes.status === 429) return null;
    if (!repoRes.ok) {
      cache.set(key, null);
      return null;
    }
    const repoMeta = (await repoRes.json()) as {
      default_branch?: string;
      stargazers_count?: number;
      created_at?: string;
    };
    if (
      isLikelyThrowawayKitRepo({
        repo,
        stars: repoMeta.stargazers_count ?? null,
        createdAt: repoMeta.created_at ?? null,
      })
    ) {
      cache.set(key, null);
      return null;
    }
    const branch = repoMeta.default_branch || "main";
    const treeRes = await fetch(
      `${GITHUB_API}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      { headers },
    );
    if (treeRes.status === 403 || treeRes.status === 429) return null;
    if (!treeRes.ok) {
      cache.set(key, null);
      return null;
    }
    const treeData = (await treeRes.json()) as { tree?: GitTreeEntry[] };
    const paths = (treeData.tree ?? [])
      .filter((e) => e.type === "blob" && typeof e.path === "string" && /(^|\/)SKILL\.md$/i.test(e.path))
      .map((e) => e.path as string);
    const val = { branch, paths };
    cache.set(key, val);
    return val;
  } catch {
    return null;
  }
}

const GH_SHA_RE = /^[0-9a-f]{40}$/i;

async function resolveGithubCommitSha(
  owner: string,
  repo: string,
  ref: string,
  token: string | undefined,
  shaCache: Map<string, string | null>,
): Promise<string | null> {
  if (GH_SHA_RE.test(ref)) return ref;
  const key = `${owner.toLowerCase()}/${repo.toLowerCase()}@${ref}`;
  if (shaCache.has(key)) return shaCache.get(key) ?? null;
  if (!token) return null;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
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
}

async function resolveSkillContent(
  entry: SkillsshEntry,
  token: string | undefined,
  treeCache: Map<string, { branch: string; paths: string[] } | null>,
  shaCache: Map<string, string | null>,
): Promise<{ branch: string; filePath: string; content: string } | null> {
  const pinnedHead = await resolveGithubCommitSha(entry.owner, entry.repo, "HEAD", token, shaCache);
  const headRef = pinnedHead ?? "HEAD";
  for (const cand of candidateGithubPathsForSlug(entry.slug)) {
    const rawUrl = `https://raw.githubusercontent.com/${entry.owner}/${entry.repo}/${encodeURIComponent(headRef)}/${encodeGithubPath(cand)}`;
    const text = await fetchText(rawUrl);
    if (text) return { branch: headRef, filePath: cand, content: text };
  }
  if (token) {
    const tree = await fetchRepoTreeSkillPaths(entry.owner, entry.repo, token, treeCache);
    if (tree && tree.paths.length > 0) {
      const slugLower = entry.slug.toLowerCase();
      const matched =
        tree.paths.find((p) => p.toLowerCase().includes(`/${slugLower}/skill.md`) || p.toLowerCase() === `${slugLower}/skill.md`) ??
        (tree.paths.length === 1 ? tree.paths[0] : null);
      if (matched) {
        const pinnedBranch =
          pinnedHead ?? (await resolveGithubCommitSha(entry.owner, entry.repo, tree.branch, token, shaCache)) ?? tree.branch;
        const rawUrl = `https://raw.githubusercontent.com/${entry.owner}/${entry.repo}/${encodeURIComponent(pinnedBranch)}/${encodeGithubPath(matched)}`;
        const text = await fetchText(rawUrl);
        if (text) return { branch: pinnedBranch, filePath: matched, content: text };
      }
      return null;
    }
  }
  if (entry.slug.toLowerCase() === entry.repo.toLowerCase()) {
    const rootUrl = `https://raw.githubusercontent.com/${entry.owner}/${entry.repo}/${encodeURIComponent(headRef)}/SKILL.md`;
    const rootText = await fetchText(rootUrl);
    if (rootText) return { branch: headRef, filePath: "SKILL.md", content: rootText };
  }
  return null;
}

async function main() {
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;
  const token = process.env.GITHUB_TOKEN;

  console.log("skills.sh Sitemap Investment-Skill Crawl\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const knownRepoPath = new Set<string>();
  const knownRepoSlug = new Set<string>();
  const knownUpstream = new Set<string>();
  for (const s of existing) {
    for (const src of s.provenance?.sources ?? []) {
      if (src.repo && src.path) {
        const repoLow = src.repo.toLowerCase();
        const pathLow = src.path.toLowerCase();
        knownRepoPath.add(`${repoLow}|${pathLow}`);
        const segs = pathLow.replace(/\/skill\.md$/i, "").split("/").filter(Boolean);
        const dirSlug = segs[segs.length - 1];
        if (dirSlug) knownRepoSlug.add(`${repoLow}|${dirSlug}`);
      }
      if (src.upstreamUrl) knownUpstream.add(src.upstreamUrl.toLowerCase());
    }
  }

  const indexXml = await fetchSitemapXml(SITEMAP_INDEX_URL);
  if (!indexXml) {
    console.log("Failed to fetch skills.sh sitemap index.");
    process.exit(0);
  }
  const childSitemaps = parseSitemapLocs(indexXml).filter((u) => /sitemap-skills-\d+\.xml/i.test(u));
  console.log(`   found ${childSitemaps.length} skill sitemaps`);

  const matcher = buildSlugMatcher(loadDiscoveryQueries().skillsshSlugTerms);
  const seenListings = new Set<string>();
  const candidates: SkillsshEntry[] = [];

  for (const smUrl of childSitemaps) {
    const xml = await fetchSitemapXml(smUrl);
    if (!xml) continue;
    for (const loc of parseSitemapLocs(xml)) {
      const entry = parseSkillsshUrl(loc);
      if (!entry) continue;
      const key = entry.listingUrl.toLowerCase();
      const rsKey = `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}|${entry.slug.toLowerCase()}`;
      if (seenListings.has(key) || knownUpstream.has(key) || knownRepoSlug.has(rsKey)) continue;
      if (!matchesSkillsshSlug(entry, matcher)) continue;
      seenListings.add(key);
      candidates.push(entry);
      if (candidates.length >= MAX_CANDIDATES) break;
    }
    if (candidates.length >= MAX_CANDIDATES) break;
  }

  console.log(`   ${candidates.length} slug-matched investment candidates from skills.sh`);

  const treeCache = new Map<string, { branch: string; paths: string[] } | null>();
  const shaCache = new Map<string, string | null>();
  const rawSkills: RawSkill[] = [];
  for (const c of candidates) {
    const resolved = await resolveSkillContent(c, token, treeCache, shaCache);
    await new Promise((r) => setTimeout(r, 80));
    if (!resolved) continue;
    const repoFull = `${c.owner}/${c.repo}`;
    const rpKey = `${repoFull.toLowerCase()}|${resolved.filePath.toLowerCase()}`;
    const githubUrl = `https://github.com/${repoFull}/blob/${encodeURIComponent(resolved.branch)}/${encodeGithubPath(resolved.filePath)}`;
    if (known.has(githubUrl) || knownRepoPath.has(rpKey)) continue;
    if (!isValidSkill(resolved.content)) continue;
    const secCheck = shouldRejectSkillsshContent(resolved.content);
    if (secCheck.rejected) continue;
    if (!isInvestmentRelevant(`${c.slug} ${resolved.content.slice(0, 3000)}`)) continue;

    knownRepoPath.add(rpKey);
    rawSkills.push({
      url: githubUrl,
      content: resolved.content,
      metadata: {
        source: "skillssh",
        repo: repoFull,
        path: resolved.filePath,
        owner: c.owner,
        slug: c.slug,
        listingUrl: c.listingUrl,
      },
      crawledAt: new Date(),
      platform: "skillssh" as Platform,
    });
    process.stdout.write(`\r   resolved skills.sh skills: ${rawSkills.length}/${candidates.length}   `);
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
  }

  if (rawSkills.length === 0) {
    console.log("\nNo new skills.sh investment skills ingested.");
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
          repo: (raw.metadata.repo as string) || null,
          path: (raw.metadata.path as string) || "",
          url: raw.url,
          crawledAt: raw.crawledAt,
        },
        version: { declared: null, inferred: null, lastModified: null },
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
      platform: "skillssh",
    });
    s.capabilities = parsed.capabilities;
    s.description = deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    s.author = (md.owner as string) || null;
    const src = s.provenance.sources[0];
    if (src && typeof md.listingUrl === "string") {
      src.upstreamUrl = md.listingUrl;
      src.upstreamOwner = (md.owner as string) || null;
    }
  }

  const before = existing.length;
  mergeUpsertSkills(deduped.canonicalSkills);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`skills.sh: ingested ${deduped.canonicalSkills.length} new (pre-reconcile)`);
  console.log(`   corpus: ${before} -> ${before + deduped.canonicalSkills.length}`);
  console.log(`${"=".repeat(60)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
