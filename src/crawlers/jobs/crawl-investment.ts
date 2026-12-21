#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, mergeUpsertSkills, getExistingUrls } from "../corpus.js";
import { isMarkdownEntryPath } from "../package.js";
import { isInvestmentRelevant as seedRelevant, loadDiscoveryQueries } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const GITHUB_API = "https://api.github.com";
const CODE_PER_PAGE = 100;
const CODE_MAX_PAGES = parseInt(process.env.GITHUB_MAX_PAGES ?? "3", 10);
const TOPIC_REPOS_PER_QUERY = parseInt(process.env.GITHUB_TOPIC_REPOS ?? "40", 10);
const CODE_DELAY_MS = parseInt(process.env.GITHUB_CODE_DELAY_MS ?? "6200", 10);

function isInvestmentRelevant(name: string, content: string): boolean {
  const head = content.slice(0, 3000);
  return seedRelevant(`${name} ${head}`);
}

export function encodeGithubPath(filePath: string): string {
  return filePath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function isValidSkill(content: string, filePath?: string): boolean {
  if (filePath !== undefined && !isMarkdownEntryPath(filePath)) return false;
  if (/^\s*(?:from\s+[\w.]+\s+import\s+|import\s+[\w.]+|def\s+\w+\s*\(|class\s+\w+\s*[:(])/m.test(content)) {
    const hasFrontmatter = /^\s*---\r?\n[\s\S]*?\r?\n---/.test(content);
    if (!hasFrontmatter) return false;
  }
  if (!/^#{1,6}\s+/m.test(content)) return false;
  return content.length > 300;
}

interface SearchItem {
  name: string;
  path: string;
  html_url: string;
  repository: { full_name: string; html_url: string };
}

interface RepoSearchItem {
  full_name: string;
  default_branch?: string;
  description?: string | null;
  topics?: string[];
}

interface GitTreeEntry {
  path?: string;
  type?: string;
}

export function buildGithubCodeSearchUrl(query: string, perPage = CODE_PER_PAGE, page = 1): string {
  return `${GITHUB_API}/search/code?q=${encodeURIComponent(query)}&per_page=${perPage}&page=${page}&sort=indexed`;
}

export function buildGithubRepoSearchUrl(query: string, perPage = TOPIC_REPOS_PER_QUERY, page = 1): string {
  return `${GITHUB_API}/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${perPage}&page=${page}`;
}

export function extractSkillMdPathsFromTree(entries: readonly GitTreeEntry[]): string[] {
  return entries
    .filter((e) => e.type === "blob" && typeof e.path === "string" && /(^|\/)SKILL\.md$/i.test(e.path))
    .map((e) => e.path as string);
}

export function toRawUrl(htmlUrl: string): string | null {
  const m = htmlUrl.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (!m) return null;
  return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`;
}

async function githubFetchJson(url: string, token: string, attempt = 0): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "Skillplexity/1.0",
      },
    });
    const isSecondary =
      res.status === 403 &&
      (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"));
    let bodyText: string | null = null;
    let secondaryInBody = false;
    if (res.status === 403 && !isSecondary) {
      bodyText = await res.text();
      secondaryInBody = /rate limit/i.test(bodyText);
    }
    if ((res.status === 429 || isSecondary || secondaryInBody) && attempt < 2) {
      const retryAfterSec = Number(res.headers.get("retry-after") ?? "0");
      const resetSec = Number(res.headers.get("x-ratelimit-reset") ?? "0");
      const rawWait = retryAfterSec > 0
        ? retryAfterSec * 1000
        : (resetSec > 0 ? resetSec * 1000 - Date.now() + 1000 : 20_000);
      const wait = Math.max(2000, Math.min(rawWait, 65_000));
      console.log(`  rate limited, waiting ${Math.round(wait / 1000)}s...`);
      await new Promise((r) => setTimeout(r, wait));
      return githubFetchJson(url, token, attempt + 1);
    }
    if (!res.ok) return null;
    return bodyText !== null ? JSON.parse(bodyText) : await res.json();
  } catch {
    return null;
  }
}

async function fetchContent(rawUrl: string): Promise<string | null> {
  try {
    const res = await fetch(rawUrl, { headers: { "User-Agent": "Skillplexity/1.0" } });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length < 100 || text.length > 100000) return null;
    if (text.trimStart().startsWith("<!DOCTYPE") || text.trimStart().startsWith("<html")) return null;
    return text;
  } catch {
    return null;
  }
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;
  if (!token) {
    console.error("GITHUB_TOKEN not set (put it in .env).");
    process.exit(1);
  }

  console.log("Skillplexity GitHub Investment-Skill Crawl (paginated bilingual code search + topic repo discovery)\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);
  console.log(`   existing corpus: ${existing.length} skills`);

  const knownRepoPath = new Set<string>();
  for (const s of existing) {
    for (const src of (s.provenance?.sources ?? [])) {
      if ((src.platform === "github" || src.platform === "skillssh" || src.platform === "agentskill") && src.repo && src.path) {
        knownRepoPath.add(`${src.repo.toLowerCase()}|${src.path.toLowerCase()}`);
      }
    }
  }

  const seenUrls = new Set(known);
  const seenRepoPath = new Set(knownRepoPath);
  const rawSkills: RawSkill[] = [];
  const discovery = loadDiscoveryQueries();

  const tryIngest = async (repoFullName: string, filePath: string, htmlUrl: string, itemName: string): Promise<boolean> => {
    if (!isMarkdownEntryPath(filePath)) return false;
    const rp = `${repoFullName.toLowerCase()}|${filePath.toLowerCase()}`;
    if (known.has(htmlUrl) || knownRepoPath.has(rp)) return false;
    if (seenUrls.has(htmlUrl) || seenRepoPath.has(rp)) return false;
    seenUrls.add(htmlUrl);
    seenRepoPath.add(rp);
    const rawUrl = toRawUrl(htmlUrl);
    const content = rawUrl ? await fetchContent(rawUrl) : null;
    if (!content || !isValidSkill(content, filePath) || !isInvestmentRelevant(itemName, content)) return false;
    rawSkills.push({
      url: htmlUrl,
      content,
      metadata: { repo: repoFullName || "unknown", path: filePath, source: "github-investment" },
      crawledAt: new Date(),
      platform: "github" as Platform,
    });
    process.stdout.write(`\r    investment skills: ${rawSkills.length}`);
    await new Promise((r) => setTimeout(r, 120));
    return true;
  };

  const codeQueries = SAMPLE > 0 && SAMPLE <= 10 ? discovery.githubCodeQueries.slice(0, 4) : discovery.githubCodeQueries;
  const maxCodePages = SAMPLE > 0 && SAMPLE <= 10 ? 1 : CODE_MAX_PAGES;
  const codeDelay = SAMPLE > 0 && SAMPLE <= 10 ? 300 : CODE_DELAY_MS;
  for (let i = 0; i < codeQueries.length; i++) {
    const q = codeQueries[i];
    console.log(`\n  code query ${i + 1}/${codeQueries.length}: "${q}"`);
    for (let page = 1; page <= maxCodePages; page++) {
      const data = (await githubFetchJson(buildGithubCodeSearchUrl(q, CODE_PER_PAGE, page), token)) as { items?: SearchItem[] } | null;
      const items = data?.items || [];
      for (const item of items) {
        await tryIngest(item.repository?.full_name ?? "", item.path ?? "", item.html_url, item.name);
        if (SAMPLE && rawSkills.length >= SAMPLE) break;
      }
      await new Promise((r) => setTimeout(r, codeDelay));
      if ((SAMPLE && rawSkills.length >= SAMPLE) || items.length < CODE_PER_PAGE) break;
    }
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
  }

  const seenRepos = new Set<string>();
  const topicQueries = SAMPLE > 0 && SAMPLE <= 10 ? discovery.githubTopicQueries.slice(0, 2) : discovery.githubTopicQueries;
  for (let i = 0; i < topicQueries.length; i++) {
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
    const tq = topicQueries[i];
    console.log(`\n  topic query ${i + 1}/${topicQueries.length}: "${tq}"`);
    const repoLimit = SAMPLE ? 10 : TOPIC_REPOS_PER_QUERY;
    const data = (await githubFetchJson(buildGithubRepoSearchUrl(tq, repoLimit, 1), token)) as { items?: RepoSearchItem[] } | null;
    const repos = data?.items || [];
    for (const repo of repos) {
      if (SAMPLE && rawSkills.length >= SAMPLE) break;
      if (!repo.full_name || seenRepos.has(repo.full_name)) continue;
      seenRepos.add(repo.full_name);
      const branch = repo.default_branch || "main";
      const treeData = (await githubFetchJson(
        `${GITHUB_API}/repos/${repo.full_name}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
        token,
      )) as { tree?: GitTreeEntry[] } | null;
      const skillPaths = extractSkillMdPathsFromTree(treeData?.tree || []);
      for (const skillPath of skillPaths) {
        const htmlUrl = `https://github.com/${repo.full_name}/blob/${encodeURIComponent(branch)}/${encodeGithubPath(skillPath)}`;
        const label = skillPath.includes("/") ? skillPath.split("/").slice(-2, -1)[0] : repo.full_name;
        await tryIngest(repo.full_name, skillPath, htmlUrl, label);
        if (SAMPLE && rawSkills.length >= SAMPLE) break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  console.log(`\n\n   raw investment candidates: ${rawSkills.length}`);
  if (rawSkills.length === 0) {
    console.log("No new GitHub investment skills found.");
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
        publisher: { id: null, verified: false, reputation: 0 },
      },
    },
  }));

  const deduped = deduplicate(fingerprinted);
  for (const s of deduped.canonicalSkills) {
    const rawContent = s.versions[0]?.content || "";
    const parsed = parseGenericSkill({
      url: s.aliases[0]?.url || "",
      content: rawContent,
      metadata: {},
      crawledAt: s.stats.firstSeen,
      platform: s.aliases[0]?.source || "github",
    });
    s.capabilities = parsed.capabilities;
    s.description = deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    const src = s.provenance.sources[0];
    const ownerMatch = src?.url ? src.url.match(/github\.com\/([^/]+)\//) : null;
    s.author = ownerMatch ? ownerMatch[1] : null;
  }

  const before = existing.length;
  mergeUpsertSkills(deduped.canonicalSkills);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`GitHub: ingested ${deduped.canonicalSkills.length} investment skills (pre-reconcile)`);
  console.log(`   corpus: ${before} -> ${before + deduped.canonicalSkills.length}`);
  console.log(`${"=".repeat(60)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
