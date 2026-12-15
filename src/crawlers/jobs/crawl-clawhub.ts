#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, mergeUpsertSkills, getExistingUrls, recomputeAggregatedStats } from "../corpus.js";
import { deriveClawHubOwner, deriveClawHubSlug } from "../enrich.js";
import { mapWithConcurrency } from "../../core/gemini-client.js";
import { isInvestmentRelevant, loadDiscoveryQueries } from "../relevance.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill } from "../../identity/types.js";

const BASE = "https://clawhub.ai";
const MAX_CURSOR_PAGES = parseInt(process.env.CLAWHUB_MAX_CURSOR_PAGES ?? "15", 10);

interface SearchResult {
  slug: string;
  displayName?: string;
  summary?: string;
  version?: string | null;
  updatedAt?: number;
  ownerHandle?: string | null;
  owner?: { handle?: string | null } | null;
}

interface CursorListResp {
  items?: SearchResult[];
  nextCursor?: string | null;
}

interface SkillDetail {
  skill?: {
    slug?: string;
    displayName?: string;
    summary?: string;
    tags?: unknown;
    stats?: Record<string, number>;
    createdAt?: number;
    updatedAt?: number;
  };
  latestVersion?: { version?: string | null; createdAt?: number; changelog?: string | null };
  owner?: { handle?: string | null; displayName?: string | null };
}

export function buildClawhubCursorUrl(category: string, limit = 100, cursor?: string | null): string {
  const base = `${BASE}/api/v1/skills?limit=${limit}&category=${encodeURIComponent(category)}&sort=downloads`;
  return cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base;
}

export function buildClawhubSearchUrl(term: string, limit = 30): string {
  return `${BASE}/api/v1/search?q=${encodeURIComponent(term)}&limit=${limit}&nonSuspiciousOnly=true`;
}

export function resolveClawhubPublishedAt(
  latestVersionCreatedAt?: number | null,
  skillUpdatedAt?: number | null,
  fallbackUpdatedAt?: number | null,
): number | null {
  if (typeof latestVersionCreatedAt === "number" && Number.isFinite(latestVersionCreatedAt) && latestVersionCreatedAt > 0) {
    return latestVersionCreatedAt;
  }
  if (typeof skillUpdatedAt === "number" && Number.isFinite(skillUpdatedAt) && skillUpdatedAt > 0) {
    return skillUpdatedAt;
  }
  if (typeof fallbackUpdatedAt === "number" && Number.isFinite(fallbackUpdatedAt) && fallbackUpdatedAt > 0) {
    return fallbackUpdatedAt;
  }
  return null;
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
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;

  console.log("ClawHub Investment-Skill Crawl (cursor finance walk + expanded v1 search)\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const knownClawKeys = new Set<string>();
  const knownLegacySlugs = new Set<string>();
  for (const s of existing) {
    for (const so of s.provenance?.sources ?? []) {
      if (so.platform === "clawhub") {
        const slug = deriveClawHubSlug(so)?.toLowerCase();
        const owner = deriveClawHubOwner(so)?.toLowerCase();
        if (owner && slug) knownClawKeys.add(`${owner}/${slug}`);
        else if (slug) knownLegacySlugs.add(slug);
      }
    }
  }

  const seenKeys = new Set<string>();
  const candidates: { slug: string; ownerHandle: string | null; search: SearchResult }[] = [];

  const collectResults = (items: SearchResult[]): void => {
    for (const r of items) {
      if (!r.slug) continue;
      const rawOwner = (r.ownerHandle || r.owner?.handle || "").trim();
      const ownerLow = rawOwner.toLowerCase();
      const ownerHandle =
        rawOwner && ownerLow !== "unknown" && ownerLow !== "skills" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(rawOwner)
          ? rawOwner
          : null;
      const dedupKey = ownerHandle ? `${ownerHandle.toLowerCase()}/${r.slug.toLowerCase()}` : r.slug.toLowerCase();
      if (seenKeys.has(dedupKey)) continue;
      const text = `${r.displayName ?? r.slug} ${r.summary ?? ""}`;
      if (!isInvestmentRelevant(text)) continue;
      seenKeys.add(dedupKey);
      candidates.push({ slug: r.slug, ownerHandle, search: r });
    }
  };

  let cursor: string | null = null;
  const cursorPages = SAMPLE > 0 && SAMPLE <= 10 ? 2 : MAX_CURSOR_PAGES;
  for (let p = 1; p <= cursorPages; p++) {
    const pageData = (await getJSON(buildClawhubCursorUrl("finance", 100, cursor))) as CursorListResp | null;
    const items = pageData?.items || [];
    collectResults(items);
    process.stdout.write(`\r   finance cursor page ${p}: ${candidates.length} unique candidates   `);
    cursor = pageData?.nextCursor ?? null;
    if (!cursor || items.length === 0) break;
    await new Promise((r) => setTimeout(r, 120));
  }

  const terms = loadDiscoveryQueries().clawhubTerms;
  const termList = SAMPLE > 0 && SAMPLE <= 10 ? terms.slice(0, 5) : terms;
  for (const term of termList) {
    const data = (await getJSON(buildClawhubSearchUrl(term, 30))) as { results?: SearchResult[] } | null;
    collectResults(data?.results || []);
    process.stdout.write(`\r   search "${term}": ${candidates.length} unique candidates so far   `);
    await new Promise((r) => setTimeout(r, 120));
  }

  console.log(`\n\n   ${candidates.length} unique investment candidates from ClawHub`);

  const pending = candidates.filter((c) => {
    const slugLow = c.slug.toLowerCase();
    if (c.ownerHandle) return !knownClawKeys.has(`${c.ownerHandle.toLowerCase()}/${slugLow}`);
    return !knownLegacySlugs.has(slugLow);
  });
  const detailConcurrency = SAMPLE ? Math.min(4, SAMPLE) : 4;
  const rawSkills: RawSkill[] = [];
  await mapWithConcurrency(pending, detailConcurrency, async (c) => {
    if (SAMPLE && rawSkills.length >= SAMPLE) return;
    const detailQs = c.ownerHandle
      ? `slug=${encodeURIComponent(c.slug)}&ownerHandle=${encodeURIComponent(c.ownerHandle)}`
      : `slug=${encodeURIComponent(c.slug)}`;
    const detail = (await getJSON(`${BASE}/api/skill?${detailQs}`)) as SkillDetail | null;
    if (!detail?.skill) return;
    if (SAMPLE && rawSkills.length >= SAMPLE) return;
    const sk = detail.skill;
    const ownerHandle = detail.owner?.handle?.trim() || null;
    const skillUrl = ownerHandle && ownerHandle.toLowerCase() !== "unknown"
      ? `${BASE}/${ownerHandle}/${c.slug}`
      : `${BASE}/skills/${c.slug}`;
    if (known.has(skillUrl)) return;
    const summary = sk.summary || c.search.summary || "";
    const name = sk.displayName || c.search.displayName || c.slug;
    if (!summary && !name) return;
    const changelog = detail.latestVersion?.changelog || "";
    const content = `# ${name}\n\n${summary}\n\n${changelog ? "## Changelog\n" + changelog : ""}`.trim();
    const publishedAt = resolveClawhubPublishedAt(
      detail.latestVersion?.createdAt,
      sk.updatedAt,
      c.search.updatedAt,
    );
    if (SAMPLE && rawSkills.length >= SAMPLE) return;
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
        updatedAt: publishedAt,
        createdAt: sk.createdAt || null,
      },
      crawledAt: new Date(),
      platform: "clawhub" as Platform,
    });
    process.stdout.write(`\r   fetched detail: ${rawSkills.length}/${pending.length}   `);
    await new Promise((r) => setTimeout(r, 80));
  });

  if (rawSkills.length === 0) {
    console.log("\nNo ClawHub investment skills ingested.");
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
        version: {
          declared: (raw.metadata.version as string) || null,
          inferred: null,
          lastModified: raw.metadata.updatedAt ? new Date(raw.metadata.updatedAt as number) : null,
        },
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
    const parsed = parseGenericSkill({
      url: s.aliases[0]?.url || "",
      content: rawContent,
      metadata: {},
      crawledAt: s.stats.firstSeen,
      platform: s.aliases[0]?.source || "clawhub",
    });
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
      const pubIso = md.updatedAt ? new Date(md.updatedAt as number).toISOString() : null;
      src.githubMeta = {
        stars: st.stars ?? 0,
        forks: 0,
        watchers: 0,
        openIssues: st.comments ?? 0,
        comments: (md.comments as number) ?? null,
        downloads: st.downloads ?? null,
        installs: st.installsAllTime ?? st.installsCurrent ?? null,
        createdAt: md.createdAt ? new Date(md.createdAt as number).toISOString() : null,
        pushedAt: pubIso,
        updatedAt: pubIso,
        license: null,
        language: null,
        sizeKb: 0,
        defaultBranch: null,
        releaseCount: st.versions ?? (md.version ? 1 : 0),
        latestReleaseTag: (md.version as string) || null,
        latestReleaseAt: pubIso,
        fetchedAt: new Date().toISOString(),
      };
      if (pubIso && s.versions[0]) {
        s.versions[0].publishedAt = new Date(pubIso);
      }
      recomputeAggregatedStats(s);
    }
  }

  const before = existing.length;
  mergeUpsertSkills(deduped.canonicalSkills);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`ClawHub: ingested ${deduped.canonicalSkills.length} new (pre-reconcile)`);
  console.log(`   corpus: ${before} -> ${before + deduped.canonicalSkills.length}`);
  const withInstalls = deduped.canonicalSkills.filter((s) => (s.provenance.sources[0]?.githubMeta?.installs ?? 0) > 0).length;
  console.log(`   with install signals: ${withInstalls}`);
  console.log(`${"=".repeat(60)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
