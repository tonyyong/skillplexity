#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, mergeUpsertSkills, getExistingUrls, recomputeAggregatedStats } from "../corpus.js";
import { isMarkdownEntryPath } from "../package.js";
import { isInvestmentRelevant, loadDiscoveryQueries } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const BASE = "https://agentskill.sh";
const PAGE_LIMIT = 50;
const CATEGORY_PAGES = parseInt(process.env.AGENTSKILL_CATEGORY_PAGES ?? "10", 10);
const QUERY_PAGES = parseInt(process.env.AGENTSKILL_QUERY_PAGES ?? "2", 10);

export interface AgentSkillItem {
  slug?: string;
  name?: string;
  description?: string;
  githubOwner?: string;
  githubRepo?: string;
  githubBranch?: string;
  githubPath?: string;
  githubStars?: number;
  installCount?: number;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

interface AgentSkillListResp {
  data?: AgentSkillItem[];
  hasMore?: boolean;
}

export function buildAgentSkillCategoryUrl(category: string, page: number, limit = PAGE_LIMIT): string {
  return `${BASE}/api/skills?category=${encodeURIComponent(category)}&limit=${limit}&page=${page}`;
}

export function buildAgentSkillSearchUrl(query: string, page: number, limit = PAGE_LIMIT): string {
  return `${BASE}/api/skills?q=${encodeURIComponent(query)}&limit=${limit}&page=${page}`;
}

export function encodeGithubPath(filePath: string): string {
  return filePath.replace(/^\/+/, "").split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

export function resolveAgentSkillGithubUrls(item: AgentSkillItem): {
  repo: string;
  filePath: string;
  branch: string;
  blobUrl: string;
  rawUrl: string;
  listingUrl: string;
} | null {
  const owner = (item.githubOwner || "").trim();
  const repoName = (item.githubRepo || "").trim();
  const filePath = (item.githubPath || "").replace(/^\/+/, "").trim();
  if (!owner || !repoName || !filePath) return null;
  const branch = (item.githubBranch || "main").trim() || "main";
  const repo = `${owner}/${repoName}`;
  const encodedPath = encodeGithubPath(filePath);
  const encodedBranch = encodeURIComponent(branch);
  const slug = (item.slug || `${owner}/${repoName}`).replace(/^\/+/, "");
  return {
    repo,
    filePath,
    branch,
    blobUrl: `https://github.com/${repo}/blob/${encodedBranch}/${encodedPath}`,
    rawUrl: `https://raw.githubusercontent.com/${repo}/${encodedBranch}/${encodedPath}`,
    listingUrl: `${BASE}/${slug}`,
  };
}

export function parseValidIso(value?: string | null): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function isValidSkill(content: string, filePath?: string): boolean {
  if (filePath !== undefined && !isMarkdownEntryPath(filePath)) return false;
  if (!/^#{1,6}\s+/m.test(content)) return false;
  return content.length > 200;
}

async function fetchAgentSkillPage(url: string, attempt = 0): Promise<AgentSkillListResp | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "Skillplexity/1.0" },
    });
    if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < 3) {
      await new Promise((r) => setTimeout(r, (attempt + 1) * 1500));
      return fetchAgentSkillPage(url, attempt + 1);
    }
    if (!res.ok) return null;
    return (await res.json()) as AgentSkillListResp;
  } catch {
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, (attempt + 1) * 1500));
      return fetchAgentSkillPage(url, attempt + 1);
    }
    return null;
  }
}

async function fetchRawSkill(rawUrl: string): Promise<string | null> {
  try {
    const res = await fetch(rawUrl, { headers: { "User-Agent": "Skillplexity/1.0" } });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length < 80 || text.length > 120000) return null;
    if (text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) return null;
    return text;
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

async function main() {
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;
  const token = process.env.GITHUB_TOKEN;

  console.log("agentskill.sh Investment-Skill Crawl (finance-accounting + keyword search)\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const knownRepoPath = new Set<string>();
  const knownUpstream = new Set<string>();
  for (const s of existing) {
    for (const src of s.provenance?.sources ?? []) {
      if (src.repo && src.path) knownRepoPath.add(`${src.repo.toLowerCase()}|${src.path.toLowerCase()}`);
      if (src.upstreamUrl) knownUpstream.add(src.upstreamUrl.toLowerCase());
    }
  }

  const seenRp = new Set<string>();
  const candidates: AgentSkillItem[] = [];

  const collectItems = (items: AgentSkillItem[]): void => {
    for (const it of items) {
      const gh = resolveAgentSkillGithubUrls(it);
      if (!gh || !isMarkdownEntryPath(gh.filePath)) continue;
      const rp = `${gh.repo.toLowerCase()}|${gh.filePath.toLowerCase()}`;
      if (seenRp.has(rp) || knownRepoPath.has(rp)) continue;
      if (known.has(gh.blobUrl) || knownUpstream.has(gh.listingUrl.toLowerCase())) continue;
      const text = `${it.name || ""} ${it.description || ""} ${it.slug || ""}`;
      if (!isInvestmentRelevant(text)) continue;
      seenRp.add(rp);
      candidates.push(it);
    }
  };

  const catPages = SAMPLE > 0 && SAMPLE <= 10 ? Math.min(CATEGORY_PAGES, 5) : CATEGORY_PAGES;
  for (let p = 1; p <= catPages; p++) {
    const resp = await fetchAgentSkillPage(buildAgentSkillCategoryUrl("finance-accounting", p, PAGE_LIMIT));
    const items = resp?.data ?? [];
    if (items.length === 0) break;
    collectItems(items);
    process.stdout.write(`\r   category=finance-accounting page=${p}: ${candidates.length} candidates   `);
    await new Promise((r) => setTimeout(r, 250));
    if (resp?.hasMore === false || items.length < PAGE_LIMIT) break;
    if (SAMPLE && candidates.length >= SAMPLE * 2) break;
  }

  const queries = loadDiscoveryQueries().agentskillQueries;
  const activeQueries = SAMPLE > 0 && SAMPLE <= 10 ? queries.slice(0, 6) : queries;
  const qPages = SAMPLE > 0 && SAMPLE <= 10 ? 1 : QUERY_PAGES;
  for (const q of activeQueries) {
    if (SAMPLE && candidates.length >= SAMPLE * 3) break;
    for (let p = 1; p <= qPages; p++) {
      const resp = await fetchAgentSkillPage(buildAgentSkillSearchUrl(q, p, PAGE_LIMIT));
      const items = resp?.data ?? [];
      if (items.length === 0) break;
      collectItems(items);
      process.stdout.write(`\r   query page=${p}: ${candidates.length} candidates   `);
      await new Promise((r) => setTimeout(r, 250));
      if (resp?.hasMore === false || items.length < PAGE_LIMIT) break;
    }
  }

  console.log(`\n\n   ${candidates.length} unique investment candidates from agentskill.sh`);

  const shaCache = new Map<string, string | null>();
  const rawSkills: RawSkill[] = [];
  for (const it of candidates) {
    const gh = resolveAgentSkillGithubUrls(it);
    if (!gh) continue;
    const owner = (it.githubOwner || "").trim();
    const repoName = (it.githubRepo || "").trim();
    const pinnedSha =
      owner && repoName
        ? await resolveGithubCommitSha(owner, repoName, gh.branch, token, shaCache)
        : null;
    const encodedPath = gh.filePath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
    const effectiveRef = pinnedSha ?? gh.branch;
    const effectiveRawUrl = `https://raw.githubusercontent.com/${gh.repo}/${encodeURIComponent(effectiveRef)}/${encodedPath}`;
    const effectiveBlobUrl = `https://github.com/${gh.repo}/blob/${encodeURIComponent(effectiveRef)}/${encodedPath}`;
    const content = await fetchRawSkill(effectiveRawUrl);
    await new Promise((r) => setTimeout(r, 80));
    if (!content || !isValidSkill(content, gh.filePath)) continue;
    if (!isInvestmentRelevant(`${it.name || ""} ${it.description || ""} ${content.slice(0, 3000)}`)) continue;

    rawSkills.push({
      url: effectiveBlobUrl,
      content,
      metadata: {
        source: "agentskill",
        repo: gh.repo,
        path: gh.filePath,
        owner: (it.githubOwner || "").trim() || null,
        name: it.name || null,
        summary: it.description || "",
        listingUrl: gh.listingUrl,
        stars: it.githubStars ?? 0,
        installs: it.installCount ?? 0,
        tags: Array.isArray(it.tags) ? it.tags : [],
        createdAt: it.createdAt || null,
        updatedAt: it.updatedAt || null,
      },
      crawledAt: new Date(),
      platform: "agentskill" as Platform,
    });
    process.stdout.write(`\r   fetched agentskill.sh SKILL.md: ${rawSkills.length}/${candidates.length}   `);
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
  }

  if (rawSkills.length === 0) {
    console.log("\nNo new agentskill.sh investment skills ingested.");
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
        version: {
          declared: null,
          inferred: null,
          lastModified: parseValidIso(raw.metadata.createdAt as string | null)
            ? new Date(parseValidIso(raw.metadata.createdAt as string | null) as string)
            : null,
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
      platform: "agentskill",
    });
    s.name = (md.name as string) || s.name;
    s.capabilities = parsed.capabilities;
    s.description = (md.summary as string) || deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    s.author = (md.owner as string) || null;
    const src = s.provenance.sources[0];
    if (src) {
      src.tags = Array.isArray(md.tags) ? (md.tags as string[]) : [];
      if (typeof md.listingUrl === "string") src.upstreamUrl = md.listingUrl;
      src.upstreamOwner = (md.owner as string) || null;
      const createdIso = parseValidIso(md.createdAt as string | null);
      if (createdIso && s.versions[0]) {
        s.versions[0].publishedAt = new Date(createdIso);
      }
      if (typeof md.installs === "number" && md.installs > 0) {
        s.stats.totalInstalls = md.installs;
      }
      recomputeAggregatedStats(s);
    }
  }

  const before = existing.length;
  mergeUpsertSkills(deduped.canonicalSkills);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`agentskill.sh: ingested ${deduped.canonicalSkills.length} new (pre-reconcile)`);
  console.log(`   corpus: ${before} -> ${before + deduped.canonicalSkills.length}`);
  console.log(`${"=".repeat(60)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
