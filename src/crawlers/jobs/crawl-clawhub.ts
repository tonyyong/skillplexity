#!/usr/bin/env node
import "../../core/env.js";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, saveCorpus, getExistingUrls } from "../corpus.js";
import { isInvestmentRelevant } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const BASE = "https://clawhub.ai";

const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;

const TERMS = [
  "stock", "stocks", "investment", "investing", "portfolio", "trading", "trader",
  "finance", "financial", "backtest", "valuation", "ETF", "equity", "equities",
  "screener", "market analysis", "quant", "SEC", "EDGAR", "dividend", "broker",
  "crypto trading", "candlestick", "stock analysis", "financial analysis",
];

interface SearchResult {
  slug: string;
  displayName: string;
  summary: string;
  version: string | null;
  updatedAt?: number;
}
interface SkillDetail {
  skill?: { slug?: string; displayName?: string; summary?: string; tags?: unknown; stats?: Record<string, number>; createdAt?: number; updatedAt?: number };
  latestVersion?: { version?: string | null; createdAt?: number; changelog?: string | null };
  owner?: { handle?: string | null; displayName?: string | null };
}

async function getJSON(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "Skillplexity/1.0" } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function main() {
  console.log("🦞 ClawHub Investment-Skill Crawl\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const knownClawSlugs = new Set<string>();
  for (const s of existing) for (const so of s.provenance?.sources ?? []) {
    if (so.platform === "clawhub") { const m = so.url.match(/\/([^/]+)$/); if (m) knownClawSlugs.add(m[1]); }
  }
  const seenSlugs = new Set<string>();
  const candidates: { slug: string; search: SearchResult }[] = [];

  for (const term of TERMS) {
    const data = (await getJSON(`${BASE}/api/search?q=${encodeURIComponent(term)}&limit=30`)) as { results?: SearchResult[] } | null;
    const results = data?.results || [];
    for (const r of results) {
      if (!r.slug || seenSlugs.has(r.slug)) continue;

      const text = `${r.displayName} ${r.summary}`;
      if (!isInvestmentRelevant(text)) continue;
      seenSlugs.add(r.slug);
      candidates.push({ slug: r.slug, search: r });
    }
    process.stdout.write(`\r   search "${term}": ${candidates.length} unique candidates so far   `);
    await new Promise((r) => setTimeout(r, 120));
  }

  console.log(`\n\n   ${candidates.length} unique investment candidates from ClawHub`);

  const rawSkills: RawSkill[] = [];
  for (const c of candidates) {
    if (knownClawSlugs.has(c.slug)) continue;
    const detail = (await getJSON(`${BASE}/api/skill?slug=${encodeURIComponent(c.slug)}`)) as SkillDetail | null;
    if (!detail?.skill) continue;
    const sk = detail.skill;
    const owner = detail.owner?.handle || "unknown";
    const skillUrl = `${BASE}/${owner}/${c.slug}`;
    if (known.has(skillUrl)) continue;
    const summary = sk.summary || c.search.summary || "";
    const name = sk.displayName || c.search.displayName || c.slug;
    if (!summary && !name) continue;
    const changelog = detail.latestVersion?.changelog || "";
    const content = `# ${name}\n\n${summary}\n\n${changelog ? "## Changelog\n" + changelog : ""}`.trim();
    rawSkills.push({
      url: skillUrl,
      content,
      metadata: {
        source: "clawhub",
        slug: c.slug,
        owner: detail.owner?.handle || null,
        ownerName: detail.owner?.displayName || null,
        stats: sk.stats || {},
        tags: Array.isArray(sk.tags) ? sk.tags : [],
        comments: (sk.stats as Record<string, number> | undefined)?.comments ?? 0,
        changelog: detail.latestVersion?.changelog || null,
        version: detail.latestVersion?.version || null,
        updatedAt: sk.updatedAt || c.search.updatedAt || null,
        createdAt: sk.createdAt || null,
      },
      crawledAt: new Date(),
      platform: "clawhub" as Platform,
    });
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
    process.stdout.write(`\r   🦞 fetched detail: ${rawSkills.length}/${candidates.length}   `);
    await new Promise((r) => setTimeout(r, 100));
  }

  if (rawSkills.length === 0) {
    console.log("\nℹ️  No ClawHub investment skills ingested.");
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
          repo: null,
          path: `clawhub:${(raw.metadata.slug as string) || ""}`,
          url: raw.url,
          crawledAt: raw.crawledAt,
        },
        version: { declared: (raw.metadata.version as string) || null, inferred: null, lastModified: raw.metadata.updatedAt ? new Date(raw.metadata.updatedAt as number) : null },
        lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
        publisher: { id: (raw.metadata.owner as string) || null, verified: false, reputation: 0 },
      },
    },
  }));

  const deduped = deduplicate(fingerprinted);
  const stats = (s: Record<string, number>) => s || {};

  const metaByContent = new Map(rawSkills.map((r) => [computeStructuralFingerprint(r).contentHash, r.metadata]));
  for (const s of deduped.canonicalSkills) {
    const ch = s.versions[0]?.contentHash;
    const md = (ch && metaByContent.get(ch)) || {};
    const st = stats((md.stats as Record<string, number>) || {});
    const rawContent = s.versions[0]?.content || "";
    const parsed = parseGenericSkill({ url: s.aliases[0]?.url || "", content: rawContent, metadata: {}, crawledAt: s.stats.firstSeen, platform: s.aliases[0]?.source || "clawhub" });
    s.capabilities = parsed.capabilities;
    s.description = (md.summary as string) || deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    s.author = (md.owner as string) || (md.ownerName as string) || null;
    s.currentVersion = (md.version as string) || s.currentVersion;
    if (s.provenance.sources[0]) s.provenance.sources[0].tags = Array.isArray(md.tags) ? (md.tags as string[]) : [];
    s.dependencies = [];

    if (md.changelog && s.versions[0]) s.versions[0].changes = md.changelog as string;

    const src = s.provenance.sources[0];
    if (src) {
      src.githubMeta = {
        stars: st.stars ?? 0,
        forks: 0,
        watchers: 0,
        openIssues: st.comments ?? 0,
        comments: (md.comments as number) ?? null,
        downloads: st.downloads ?? null,
        installs: st.installsAllTime ?? st.installsCurrent ?? null,
        createdAt: md.createdAt ? new Date(md.createdAt as number).toISOString() : null,
        pushedAt: md.updatedAt ? new Date(md.updatedAt as number).toISOString() : null,
        updatedAt: md.updatedAt ? new Date(md.updatedAt as number).toISOString() : null,
        license: null,
        language: null,
        sizeKb: 0,
        defaultBranch: null,
        releaseCount: st.versions ?? (md.version ? 1 : 0),
        latestReleaseTag: (md.version as string) || null,
        latestReleaseAt: md.updatedAt ? new Date(md.updatedAt as number).toISOString() : null,
        fetchedAt: new Date().toISOString(),
      };
    }
  }

  const before = existing.length;
  const merged = [...existing, ...deduped.canonicalSkills];
  saveCorpus(merged);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`✅ ClawHub: ingested ${deduped.canonicalSkills.length} new (pre-reconcile)`);
  console.log(`   corpus: ${before} → ${merged.length}`);
  const withInstalls = deduped.canonicalSkills.filter((s) => (s.provenance.sources[0]?.githubMeta?.installs ?? 0) > 0).length;
  console.log(`   with install signals: ${withInstalls}`);
  console.log(`${"=".repeat(60)}`);
}

main().catch((e) => { console.error("❌ Fatal:", e); process.exit(1); });
