#!/usr/bin/env node
import "../../core/env.js";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, saveCorpus, getExistingUrls } from "../corpus.js";
import { isInvestmentRelevant as seedRelevant } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const TOKEN = process.env.GITHUB_TOKEN;

const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;
if (!TOKEN) {
  console.error("❌ GITHUB_TOKEN not set (put it in .env).");
  process.exit(1);
}
const GITHUB_API = "https://api.github.com";

const SEARCH_QUERIES = [
  'filename:SKILL.md stock',
  'filename:SKILL.md investment',
  'filename:SKILL.md portfolio',
  'filename:SKILL.md trading',
  'filename:SKILL.md finance',
  'filename:SKILL.md backtest',
  'filename:SKILL.md valuation',
  'filename:SKILL.md "market analysis"',
  'filename:SKILL.md "stock analysis"',
  'filename:SKILL.md "financial analysis"',
  'filename:SKILL.md equities',
  'filename:SKILL.md screener',
  'path:.claude/skills stock',
  'path:.claude/skills investment',
  'path:.claude/skills trading',
  'path:.claude/skills finance',
  'path:.claude/skills portfolio',
];

function isInvestmentRelevant(name: string, content: string): boolean {
  const head = content.slice(0, 3000);
  return seedRelevant(name) || seedRelevant(`${name} ${head}`);
}

function isValidSkill(content: string): boolean {
  if (!/^#{1,6}\s+/m.test(content)) return false;
  return content.length > 300;
}

interface SearchItem {
  name: string;
  path: string;
  html_url: string;
  repository: { full_name: string; html_url: string };
}

function toRawUrl(htmlUrl: string): string | null {
  const m = htmlUrl.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (!m) return null;
  return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`;
}

async function githubSearch(query: string, perPage: number, attempt = 0): Promise<SearchItem[]> {
  const url = `${GITHUB_API}/search/code?q=${encodeURIComponent(query)}&per_page=${perPage}&sort=indexed`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github.v3+json", "User-Agent": "Skillplexity/1.0" },
  });
  const isRateLimited =
    res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
  if (isRateLimited && attempt < 2) {
    const resetSec = Number(res.headers.get("x-ratelimit-reset") ?? "0");
    const rawWait = resetSec > 0 ? resetSec * 1000 - Date.now() + 1000 : 15_000;
    const wait = Math.max(1000, Math.min(rawWait, 65_000));
    console.log(`  ⏳ rate limited, waiting ${Math.round(wait / 1000)}s…`);
    await new Promise((r) => setTimeout(r, wait));
    return githubSearch(query, perPage, attempt + 1);
  }
  if (!res.ok) {
    console.log(`  ⚠️ search ${res.status} for "${query}"`);
    return [];
  }
  const data = (await res.json()) as { items?: SearchItem[] };
  return data.items || [];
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
  console.log("📈 Skillplexity Investment-Skill Crawl\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);
  console.log(`   existing corpus: ${existing.length} skills`);

  const knownRepoPath = new Set<string>();
  for (const s of existing) for (const src of (s.provenance?.sources ?? [])) {
    if (src.platform === "github" && src.repo && src.path) knownRepoPath.add(`${src.repo}|${src.path}`);
  }

  const seenUrls = new Set(known);
  const seenRepoPath = new Set(knownRepoPath);
  const rawSkills: RawSkill[] = [];
  let qIdx = 0;

  while (qIdx < SEARCH_QUERIES.length) {
    const q = SEARCH_QUERIES[qIdx++];
    console.log(`\n  query ${qIdx}/${SEARCH_QUERIES.length}: "${q}"`);
    const items = await githubSearch(q, 30);
    for (const item of items) {
      const rp = `${item.repository?.full_name ?? ""}|${item.path ?? ""}`;
      if (known.has(item.html_url) || knownRepoPath.has(rp)) continue;
      if (seenUrls.has(item.html_url) || seenRepoPath.has(rp)) continue;
      seenUrls.add(item.html_url);
      seenRepoPath.add(rp);
      const rawUrl = toRawUrl(item.html_url);
      const content = rawUrl ? await fetchContent(rawUrl) : null;
      if (!content || !isValidSkill(content) || !isInvestmentRelevant(item.name, content)) continue;
      rawSkills.push({
        url: item.html_url,
        content,
        metadata: { repo: item.repository?.full_name || "unknown", path: item.path, source: "github-investment" },
        crawledAt: new Date(),
        platform: "github" as Platform,
      });
      process.stdout.write(`\r    ✅ investment skills: ${rawSkills.length}`);
      await new Promise((r) => setTimeout(r, 150));
      if (SAMPLE && rawSkills.length >= SAMPLE) break;
    }
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
  }

  console.log(`\n\n   raw investment candidates: ${rawSkills.length}`);
  if (rawSkills.length === 0) {
    console.log("ℹ️  No new investment skills found (the inventory of investment agent-skills on GitHub is thin — a finding itself).");
    process.exit(0);
  }

  const fingerprinted: FingerprintedSkill[] = rawSkills.map((raw) => ({
    raw,
    fingerprint: {
      structural: computeStructuralFingerprint(raw),
      semantic: null,
      provenance: {
        source: { platform: raw.platform, repo: (raw.metadata.repo as string) || null, path: (raw.metadata.path as string) || "", url: raw.url, crawledAt: raw.crawledAt },
        version: { declared: null, inferred: null, lastModified: null },
        lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
        publisher: { id: null, verified: false, reputation: 0 },
      },
    },
  }));

  const deduped = deduplicate(fingerprinted);
  for (const s of deduped.canonicalSkills) {
    const rawContent = s.versions[0]?.content || "";
    const parsed = parseGenericSkill({ url: s.aliases[0]?.url || "", content: rawContent, metadata: {}, crawledAt: s.stats.firstSeen, platform: s.aliases[0]?.source || "github" });
    s.capabilities = parsed.capabilities;
    s.description = deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    const src = s.provenance.sources[0];
    const ownerMatch = src?.url ? src.url.match(/github\.com\/([^/]+)\//) : null;
    s.author = ownerMatch ? ownerMatch[1] : null;
  }

  const before = existing.length;
  const merged = [...existing, ...deduped.canonicalSkills];
  saveCorpus(merged);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`✅ Ingested ${deduped.canonicalSkills.length} investment skills (pre-reconcile — net-new shown by the reconcile stage)`);
  console.log(`   corpus: ${before} → ${merged.length}`);
  console.log(`${"=".repeat(60)}`);
}

main().catch((e) => {
  console.error("❌ Fatal:", e);
  process.exit(1);
});
