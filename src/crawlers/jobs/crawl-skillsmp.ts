#!/usr/bin/env node
import "../../core/env.js";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, saveCorpus, getExistingUrls, epochMsToIso } from "../corpus.js";
import { isMarkdownEntryPath } from "../package.js";
import { isInvestmentRelevant } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const MAX_PAGES = 12;
const CONCURRENCY = 6;

const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;

interface SMPItem {
  id: string; name: string; author?: string; description?: string;
  githubUrl?: string; path?: string; branch?: string;
  stars?: number; forks?: number; updatedAt?: string;
}

function rawFromItem(it: SMPItem): { url: string; owner: string; repo: string } | null {
  const u = it.githubUrl || "";
  const m = u.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)\/(.+))?([/?].*)?$/);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2];
  const branch = m[3] || it.branch || "main";
  const sub = m[4] ? m[4] + "/" : "";
  const file = it.path || "SKILL.md";
  if (!isMarkdownEntryPath(file)) return null;
  return { url: `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${sub}${file}`, owner, repo };
}

async function fetchRaw(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Skillplexity/1.0" } });
    if (!res.ok) return null;
    const t = await res.text();
    if (t.length < 80 || t.trimStart().startsWith("<")) return null;
    return t;
  } catch { return null; }
}

async function main() {
  console.log("🛒 SkillsMP Investment-Skill Crawl\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const seen = new Set<string>();
  const candidates: SMPItem[] = [];
  for (let p = 1; p <= MAX_PAGES; p++) {
    let items: SMPItem[] = [];
    try {
      const res = await fetch(`https://skillsmp.com/api/skills?limit=100&page=${p}`, { headers: { Accept: "application/json", "User-Agent": "Skillplexity/1.0" } });
      if (!res.ok) break;
      const d = (await res.json()) as { skills?: SMPItem[] } | SMPItem[];
      items = Array.isArray(d) ? d : d.skills || [];
    } catch { break; }
    if (items.length === 0) break;
    for (const it of items) {
      if (!it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      const text = `${it.name || ""} ${it.description || ""}`;
      if (isInvestmentRelevant(text)) candidates.push(it);
    }
    process.stdout.write(`\r   page ${p}: ${candidates.length} investment candidates   `);
    if (items.length < 100) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  console.log(`\n\n   ${candidates.length} investment candidates from SkillsMP`);

  const withContent: Array<{ it: SMPItem; content: string; raw: { url: string; owner: string; repo: string } }> = [];
  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    const batch = candidates.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (it) => {
      const raw = rawFromItem(it);
      if (!raw) return null;

      if (known.has(it.githubUrl || raw.url)) return null;
      const content = await fetchRaw(raw.url);
      if (!content) return null;
      return { it, content, raw };
    }));
    for (const r of results) if (r) {
      withContent.push(r);
      if (SAMPLE && withContent.length >= SAMPLE) break;
    }
    process.stdout.write(`\r   fetched content: ${withContent.length}/${candidates.length}   `);
    if (SAMPLE && withContent.length >= SAMPLE) break;
  }

  if (withContent.length === 0) {
    console.log("\nℹ️  No SkillsMP investment skills with fetchable content.");
    process.exit(0);
  }

  const rawSkills: RawSkill[] = withContent.map(({ it, content, raw }) => ({
    url: it.githubUrl || raw.url,
    content,
    metadata: { source: "skillsmp", smpId: it.id, author: it.author || null, stars: it.stars || 0, forks: it.forks || 0, updatedAt: it.updatedAt || null, owner: raw.owner, repo: raw.repo },
    crawledAt: new Date(),
    platform: "skillsmp" as Platform,
  }));

  const fingerprinted: FingerprintedSkill[] = rawSkills.map((raw) => ({
    raw,
    fingerprint: {
      structural: computeStructuralFingerprint(raw),
      semantic: null,
      provenance: {
        source: { platform: raw.platform, repo: `${raw.metadata.owner}/${raw.metadata.repo}`, path: "SKILL.md", url: raw.url, crawledAt: raw.crawledAt },
        version: { declared: null, inferred: null, lastModified: epochMsToIso(raw.metadata.updatedAt) ? new Date(epochMsToIso(raw.metadata.updatedAt) as unknown as string) : null },
        lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
        publisher: { id: (raw.metadata.author as string) || null, verified: false, reputation: 0 },
      },
    },
  }));

  const deduped = deduplicate(fingerprinted);
  const metaByContent = new Map(rawSkills.map((r) => [computeStructuralFingerprint(r).contentHash, r.metadata]));
  for (const s of deduped.canonicalSkills) {
    const ch = s.versions[0]?.contentHash;
    const md = (ch && metaByContent.get(ch)) || {};
    const rawContent = s.versions[0]?.content || "";
    const parsed = parseGenericSkill({ url: s.aliases[0]?.url || "", content: rawContent, metadata: {}, crawledAt: s.stats.firstSeen, platform: s.aliases[0]?.source || "skillsmp" });
    s.capabilities = parsed.capabilities;
    s.description = deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    s.author = (md.author as string) || null;
    const src = s.provenance.sources[0];
    if (src) {
      src.githubMeta = {
        stars: (md.stars as number) || 0, forks: (md.forks as number) || 0, watchers: 0, openIssues: 0,
        createdAt: null, pushedAt: epochMsToIso(md.updatedAt), updatedAt: epochMsToIso(md.updatedAt),
        license: null, language: null, sizeKb: 0, defaultBranch: null,
        releaseCount: 0, latestReleaseTag: null, latestReleaseAt: null, fetchedAt: new Date().toISOString(),
      };
    }
  }

  const before = existing.length;
  const merged = [...existing, ...deduped.canonicalSkills];
  saveCorpus(merged);
  console.log(`\n${"=".repeat(60)}`);
  console.log(`✅ SkillsMP: ingested ${deduped.canonicalSkills.length} new (pre-reconcile)`);
  console.log(`   corpus: ${before} → ${merged.length}`);
  console.log(`${"=".repeat(60)}`);
}

main().catch((e) => { console.error("❌ Fatal:", e); process.exit(1); });
