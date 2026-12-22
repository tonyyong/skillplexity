#!/usr/bin/env node
import "../../core/env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computeStructuralFingerprint } from "../../identity/fingerprint/structural.js";
import { deduplicate } from "../../identity/resolver/dedup.js";
import { parseGenericSkill, deriveDescription } from "../../parser/formats/generic.js";
import { loadCorpus, upsertSkills, mergeUpsertSkills, getExistingUrls, epochMsToIso, recomputeAggregatedStats, syncDeclaredVersion } from "../corpus.js";
import { mapWithConcurrency } from "../../core/gemini-client.js";
import { isInvestmentRelevant, loadDiscoveryQueries } from "../relevance.js";
import {
  enrichSkillHub,
  applySkillHubEnrichment,
} from "../enrich.js";
import { extractSkillHubPair, parseIsoTimestampMs } from "../../core/skill-card.js";
import type { RawSkill, FingerprintedSkill, Platform, CanonicalSkill, GitHubMeta, ProvenanceSource } from "../../identity/types.js";

function extractRawSkillhubNs(rawUrl: string): { ns: string | null; baseNs: string | null; legacyUnnamespaced: boolean } {
  const trimmed = rawUrl.trim();
  const pageMatch = /^https:\/\/(?:www\.)?skillhub\.cn(\/[^?#]*)$/i.exec(trimmed);
  if (pageMatch) {
    const parts = pageMatch[1].split("/").filter(Boolean);
    if (parts.some((seg) => seg === "." || seg === "..")) {
      return { ns: null, baseNs: null, legacyUnnamespaced: false };
    }
    if (parts.length === 2 && parts[0].toLowerCase() === "skills") {
      return { ns: null, baseNs: null, legacyUnnamespaced: true };
    }
    if (parts.length === 3 && parts[0].toLowerCase() === "skills") {
      const ns = parts[1];
      const isPrefixed = /^clawhub_/i.test(ns) && ns.length > "clawhub_".length;
      return { ns, baseNs: isPrefixed ? ns.slice("clawhub_".length) : ns, legacyUnnamespaced: false };
    }
    return { ns: null, baseNs: null, legacyUnnamespaced: false };
  }
  const apiMatch = /^https:\/\/api\.skillhub\.cn(\/[^?#]*)$/i.exec(trimmed);
  if (apiMatch) {
    const parts = apiMatch[1].split("/").filter(Boolean);
    if (parts.length === 2 && !parts.some((seg) => seg === "." || seg === "..")) {
      const ns = parts[0];
      const nsLower = ns.toLowerCase();
      if (nsLower !== "api" && nsLower !== "skills") {
        const isPrefixed = /^clawhub_/i.test(ns) && ns.length > "clawhub_".length;
        return { ns, baseNs: isPrefixed ? ns.slice("clawhub_".length) : ns, legacyUnnamespaced: false };
      }
    }
  }
  return { ns: null, baseNs: null, legacyUnnamespaced: false };
}

const BASE = "https://api.skillhub.cn";
const PAGE_SIZE = 100;
const PRIMARY_MAX_PAGES = parseInt(process.env.MAX_PAGES ?? "15", 10);
const SECONDARY_MAX_PAGES = parseInt(process.env.SKILLHUB_SECONDARY_PAGES ?? "5", 10);
const KEYWORD_MAX_PAGES = parseInt(process.env.SKILLHUB_KEYWORD_PAGES ?? "3", 10);

interface SHItem { [k: string]: unknown; }
interface SHResp { code?: number; data?: { skills?: SHItem[]; total?: number }; }

const HEADERS = {
  Accept: "application/json",
  "User-Agent": "Skillplexity/1.0",
  Origin: "https://skillhub.cn",
  Referer: "https://skillhub.cn/",
};

export function resolveSkillhubCategories(envOverride = process.env.SKILLHUB_CATEGORIES): string[] {
  if (envOverride && envOverride.trim()) {
    return envOverride.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return loadDiscoveryQueries().skillhubCategories;
}

export function buildSkillhubListUrl(category: string, page: number, pageSize = PAGE_SIZE): string {
  return `${BASE}/api/skills?page=${page}&pageSize=${pageSize}&category=${encodeURIComponent(category)}&sortBy=score&order=desc`;
}

export function buildSkillhubKeywordUrl(keyword: string, page: number, pageSize = PAGE_SIZE): string {
  return `${BASE}/api/skills?page=${page}&pageSize=${pageSize}&keyword=${encodeURIComponent(keyword)}&sortBy=score&order=desc`;
}

async function getJSON(url: string): Promise<unknown> {
  try {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function itemId(it: SHItem): string {
  const s = (it.slug ?? it.id ?? it.skill_id) as string | undefined;
  return s || (it.homepage ? String(it.homepage).split("/").pop() ?? "" : "");
}

function itemName(it: SHItem): string {
  return ((it.name ?? it.title ?? it.displayName) as string | undefined) || itemId(it);
}

function refreshSkillhubMeta(src: ProvenanceSource, it: SHItem): boolean {
  const prev = (src.githubMeta ?? {}) as GitHubMeta;
  const newVer = (it.version as string) || null;
  const versionChanged = Boolean(newVer && prev.latestReleaseTag && newVer !== prev.latestReleaseTag);

  const listUpd = epochMsToIso(it.updated_at) ?? null;
  const releaseAt = versionChanged
    ? (listUpd ?? prev.latestReleaseAt ?? null)
    : (prev.latestReleaseAt ?? prev.pushedAt ?? listUpd ?? null);
  const next: GitHubMeta = {
    ...prev,
    stars: (it.stars as number) ?? prev.stars ?? 0,
    downloads: (it.downloads as number) ?? prev.downloads ?? null,
    installs: (it.installs as number) ?? prev.installs ?? null,
    pushedAt: releaseAt,
    updatedAt: releaseAt,
    latestReleaseAt: releaseAt,
    latestReleaseTag: newVer ?? prev.latestReleaseTag ?? null,
    releaseCount: newVer ? 1 : prev.releaseCount ?? 0,
    fetchedAt: new Date().toISOString(),
  } as GitHubMeta;
  const changed = JSON.stringify(prev) !== JSON.stringify(next);
  if (changed) src.githubMeta = next;
  return changed;
}

const SAFE_SKILLHUB_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeSkillhubSegment(seg: string): boolean {
  const s = seg.trim();
  if (!s || s === "." || s === ".." || s.includes("..")) return false;
  return SAFE_SKILLHUB_SEGMENT_RE.test(s);
}

export function extractSkillhubNamespace(it: SHItem): string | null {
  const nsObj = it.namespace as { handle?: unknown } | null | undefined;
  if (nsObj && typeof nsObj.handle === "string") {
    const handle = nsObj.handle.trim();
    if (isSafeSkillhubSegment(handle) && handle.toLowerCase() !== "skills" && handle.toLowerCase() !== "api") {
      return handle;
    }
  }
  if (typeof it.homepage === "string" && it.homepage.trim()) {
    try {
      const u = new URL(it.homepage.trim());
      const host = u.hostname.toLowerCase();
      const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (host === "api.skillhub.cn" && parts.length === 2) {
        const ns = decodeURIComponent(parts[0]).trim();
        if (isSafeSkillhubSegment(ns) && ns.toLowerCase() !== "skills" && ns.toLowerCase() !== "api") return ns;
      }
      if ((host === "skillhub.cn" || host === "www.skillhub.cn") && parts.length === 3 && parts[0].toLowerCase() === "skills") {
        const ns = decodeURIComponent(parts[1]).trim();
        if (isSafeSkillhubSegment(ns) && ns.toLowerCase() !== "skills" && ns.toLowerCase() !== "api") return ns;
      }
    } catch {
    }
  }
  return null;
}

export function canonicalSkillhubPageUrl(slug: string, namespace?: string | null): string {
  const cleanSlug = slug.trim();
  const cleanNs = (namespace ?? "").trim();
  if (isSafeSkillhubSegment(cleanNs) && cleanNs.toLowerCase() !== "skills" && cleanNs.toLowerCase() !== "api") {
    return `https://skillhub.cn/skills/${encodeURIComponent(cleanNs)}/${encodeURIComponent(cleanSlug)}`;
  }
  return `https://skillhub.cn/skills/${encodeURIComponent(cleanSlug)}`;
}

function hasSkillhubNamespaceUrl(rawUrl: string, slug: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host !== "skillhub.cn" && host !== "www.skillhub.cn") return false;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    return (
      parts.length === 3 &&
      parts[0].toLowerCase() === "skills" &&
      isSafeSkillhubSegment(decodeURIComponent(parts[1])) &&
      decodeURIComponent(parts[2]).toLowerCase() === slug.trim().toLowerCase()
    );
  } catch {
    return false;
  }
}

export function shouldReplaceSkillhubUrl(existingUrl: string, candidateUrl: string, slug: string, hasNamespace: boolean): boolean {
  if (existingUrl === candidateUrl) return false;
  if (!hasNamespace && hasSkillhubNamespaceUrl(existingUrl, slug)) return false;
  try {
    const cur = new URL(existingUrl);
    const next = new URL(candidateUrl);
    const curParts = cur.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    const nextParts = next.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (
      curParts.length === 3 &&
      nextParts.length === 3 &&
      curParts[0].toLowerCase() === "skills" &&
      nextParts[0].toLowerCase() === "skills" &&
      decodeURIComponent(curParts[2]).toLowerCase() === decodeURIComponent(nextParts[2]).toLowerCase()
    ) {
      const curNs = decodeURIComponent(curParts[1]).toLowerCase();
      const nextNs = decodeURIComponent(nextParts[1]).toLowerCase();
      if (curNs === `clawhub_${nextNs}`) return false;
    }
  } catch {
  }
  return true;
}

export function extractSkillhubSlugFromSource(src: Pick<ProvenanceSource, "url" | "path">): string | null {
  const fromPath = (src.path || "").replace(/^skillhub:/i, "").trim();
  if (fromPath) return fromPath.toLowerCase();
  try {
    const u = new URL(src.url);
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    const slug = parts[parts.length - 1];
    return slug ? decodeURIComponent(slug).toLowerCase() : null;
  } catch {
    return null;
  }
}

async function main() {
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const SAMPLE = sampleArg ? parseInt(sampleArg.split("=")[1], 10) : 0;

  console.log("SkillHub Investment-Skill Crawl (multi-category + full-site keyword search)\n");
  const existing: CanonicalSkill[] = loadCorpus();
  const known = getExistingUrls(existing);

  const shByUrl = new Map<string, { skill: CanonicalSkill; src: ProvenanceSource }>();
  const shBySlug = new Map<string, { skill: CanonicalSkill; src: ProvenanceSource }[]>();
  for (const skill of existing) {
    for (const src of skill.provenance?.sources ?? []) {
      if (src.platform === "skillhub" && src.url) {
        shByUrl.set(src.url, { skill, src });
        const slug = extractSkillhubSlugFromSource(src);
        if (slug) {
          const list = shBySlug.get(slug) ?? [];
          list.push({ skill, src });
          shBySlug.set(slug, list);
        }
      }
    }
  }
  const seen = new Map<string, number>();
  const candidates: SHItem[] = [];
  const categories = resolveSkillhubCategories();
  const keywords = loadDiscoveryQueries().skillhubKeywords;

  const collectItems = (items: SHItem[]): void => {
    for (const it of items) {
      const id = itemId(it);
      if (!id) continue;
      const itNs = extractSkillhubNamespace(it);
      const isPrefixed = Boolean(itNs && /^clawhub_/i.test(itNs) && itNs.length > "clawhub_".length);
      const baseNs = itNs && isPrefixed ? itNs.slice("clawhub_".length) : itNs;
      const dedupKey = `${(baseNs ?? "").toLowerCase()}/${id.toLowerCase()}`;
      const existingIdx = seen.get(dedupKey);
      if (existingIdx !== undefined) {
        const prev = candidates[existingIdx];
        const prevNs = extractSkillhubNamespace(prev);
        const prevPrefixed = Boolean(prevNs && /^clawhub_/i.test(prevNs) && prevNs.length > "clawhub_".length);
        const maxNum = (a: unknown, b: unknown): number | null => {
          const na = typeof a === "number" && Number.isFinite(a) ? a : null;
          const nb = typeof b === "number" && Number.isFinite(b) ? b : null;
          if (na === null) return nb;
          if (nb === null) return na;
          return Math.max(na, nb);
        };
        const base = isPrefixed && !prevPrefixed ? it : prev;
        const maxTimestampVal = (a: unknown, b: unknown): unknown => {
          const ta = parseIsoTimestampMs(epochMsToIso(a) ?? a);
          const tb = parseIsoTimestampMs(epochMsToIso(b) ?? b);
          if (tb > ta) return b;
          if (ta > tb) return a;
          return base.updated_at;
        };
        candidates[existingIdx] = {
          ...base,
          downloads: maxNum(prev.downloads, it.downloads) ?? base.downloads,
          installs: maxNum(prev.installs, it.installs) ?? base.installs,
          stars: maxNum(prev.stars, it.stars) ?? base.stars,
          updated_at: maxTimestampVal(prev.updated_at, it.updated_at),
        };
        continue;
      }
      const text = `${itemName(it)} ${it.description_zh || ""} ${it.description || ""}`;
      if (!isInvestmentRelevant(text)) continue;
      seen.set(dedupKey, candidates.length);
      candidates.push(it);
    }
  };

  const keywordList = SAMPLE > 0 && SAMPLE <= 10 ? keywords.slice(0, 4) : keywords;
  for (const kw of keywordList) {
    const maxPages = SAMPLE > 0 && SAMPLE <= 10 ? 1 : KEYWORD_MAX_PAGES;
    for (let p = 1; p <= maxPages; p++) {
      const resp = (await getJSON(buildSkillhubKeywordUrl(kw, p, PAGE_SIZE))) as SHResp | null;
      const items = resp?.data?.skills || [];
      if (!items.length) break;
      collectItems(items);
      process.stdout.write(`\r   keyword page=${p}: ${candidates.length} candidates   `);
      await new Promise((r) => setTimeout(r, 120));
      if (items.length < PAGE_SIZE) break;
    }
  }

  for (const category of categories) {
    const maxPages = SAMPLE > 0 && SAMPLE <= 10 ? 1 : (category === "professional" ? PRIMARY_MAX_PAGES : SECONDARY_MAX_PAGES);
    for (let p = 1; p <= maxPages; p++) {
      const resp = (await getJSON(buildSkillhubListUrl(category, p, PAGE_SIZE))) as SHResp | null;
      const items = resp?.data?.skills || [];
      if (!items.length) break;
      collectItems(items);
      process.stdout.write(`\r   category=${category} page=${p}: ${candidates.length} candidates   `);
      await new Promise((r) => setTimeout(r, 120));
      if (items.length < PAGE_SIZE) break;
    }
  }
  console.log(`\n\n   ${candidates.length} unique investment candidates from SkillHub`);

  const incomingSlugCounts = new Map<string, number>();
  for (const it of candidates) {
    const slugLower = itemId(it).toLowerCase();
    if (slugLower) incomingSlugCounts.set(slugLower, (incomingSlugCounts.get(slugLower) ?? 0) + 1);
  }
  const rawSkills: RawSkill[] = [];
  const refreshedSkills = new Map<string, CanonicalSkill>();
  let refreshed = 0;
  for (const it of candidates) {
    const id = itemId(it);
    const ns = extractSkillhubNamespace(it);
    const url = canonicalSkillhubPageUrl(id, ns);
    const incomingNsInfo = extractRawSkillhubNs(url);
    const slugMatches = shBySlug.get(id.toLowerCase()) ?? [];
    const found =
      shByUrl.get(url) ??
      (incomingNsInfo.baseNs
        ? slugMatches.find((entry) => {
            const entryNsInfo = extractRawSkillhubNs(entry.src.url);
            return Boolean(
              entryNsInfo.baseNs &&
                entryNsInfo.baseNs.toLowerCase() === incomingNsInfo.baseNs?.toLowerCase(),
            );
          })
        : undefined) ??
      (slugMatches.length === 1 &&
      (incomingSlugCounts.get(id.toLowerCase()) ?? 0) === 1 &&
      extractRawSkillhubNs(slugMatches[0].src.url).legacyUnnamespaced
        ? slugMatches[0]
        : undefined);
    if (found) {
      let urlChanged = false;
      const shouldUpdateUrl = shouldReplaceSkillhubUrl(found.src.url, url, id, Boolean(ns));
      if (shouldUpdateUrl) {
        const oldUrl = found.src.url;
        found.src.url = url;
        if (found.skill.package?.source.url === oldUrl) {
          found.skill.package.source.url = url;
        }
        urlChanged = true;
      }
      const metaChanged = refreshSkillhubMeta(found.src, it);
      if (metaChanged) recomputeAggregatedStats(found.skill);
      const verChanged = syncDeclaredVersion(found.skill, typeof it.version === "string" ? it.version : null);
      if (urlChanged || metaChanged || verChanged) refreshedSkills.set(found.skill.id, found.skill);
      refreshed++;
      continue;
    }
    if (known.has(url)) continue;
    const name = itemName(it);
    const summary = (typeof it.description_zh === "string" && it.description_zh) || (typeof it.description === "string" && it.description) || "";
    if (!name && !summary) continue;
    const content = `# ${name}\n\n${summary}`.trim();
    rawSkills.push({
      url,
      content,
      metadata: {
        source: "skillhub",
        slug: id,
        category: it.category || "professional",
        version: it.version ?? null,
        downloads: it.downloads ?? null,
        installs: it.installs ?? null,
        stars: it.stars ?? null,
        score: it.score ?? null,
        ownerName: it.ownerName ?? null,
        createdAt: it.created_at ?? null,
        updatedAt: it.updated_at ?? null,
      },
      crawledAt: new Date(),
      platform: "skillhub" as Platform,
    });
    if (SAMPLE && rawSkills.length >= SAMPLE) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  console.log(`\n   existing SkillHub skills metadata-refreshed from LIST: ${refreshed}`);
  if (rawSkills.length === 0) {
    if (refreshedSkills.size > 0) upsertSkills([...refreshedSkills.values()]);
    console.log("\nNo new SkillHub investment skills to ingest.");
    if (refreshed > 0) console.log(`SkillHub: refreshed ${refreshed} existing skills' metadata (no new skills)`);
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
          path: `skillhub:${raw.metadata.slug}`,
          url: raw.url,
          crawledAt: raw.crawledAt,
        },
        version: { declared: (raw.metadata.version as string) || null, inferred: null, lastModified: null },
        lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
        publisher: { id: (raw.metadata.ownerName as string) || null, verified: false, reputation: 0 },
      },
    },
  }));

  const deduped = deduplicate(fingerprinted);
  const metaByUrl = new Map<string, Record<string, unknown>>();
  for (const r of rawSkills) {
    metaByUrl.set(r.url, r.metadata);
    const pair = extractSkillHubPair(r.url);
    if (pair) metaByUrl.set(pair.canonicalUrl, r.metadata);
  }
  const metaByContent = new Map(
    rawSkills.map((r) => [computeStructuralFingerprint(r).contentHash, r.metadata]),
  );
  await mapWithConcurrency(deduped.canonicalSkills, 4, async (s) => {
    const ch = s.versions[0]?.contentHash;
    const src = s.provenance.sources[0];
    const md: Record<string, unknown> =
      (src && metaByUrl.get(src.url)) || (ch && metaByContent.get(ch)) || {};
    const rawContent = s.versions[0]?.content || "";
    const parsed = parseGenericSkill({
      url: s.aliases[0]?.url || "",
      content: rawContent,
      metadata: {},
      crawledAt: s.stats.firstSeen,
      platform: "skillhub",
    });
    s.capabilities = parsed.capabilities;
    s.description = (md.summary as string) || deriveDescription(rawContent) || s.description;
    s.quality.tokenCount = parsed.tokenCount;
    s.domain = "investment";
    s.author = null;
    s.currentVersion = (md.version as string) || s.currentVersion;
    for (const ps of s.provenance.sources) {
      if (ps.platform !== "skillhub") continue;
      const srcMd = metaByUrl.get(ps.url) ?? md;
      ps.githubMeta = {
        stars: (srcMd.stars as number) ?? 0,
        forks: 0,
        watchers: 0,
        openIssues: 0,
        downloads: (srcMd.downloads as number) ?? null,
        installs: (srcMd.installs as number) ?? null,
        createdAt: epochMsToIso(srcMd.createdAt),
        pushedAt: epochMsToIso(srcMd.updatedAt),
        updatedAt: epochMsToIso(srcMd.updatedAt),
        license: null,
        language: null,
        sizeKb: 0,
        defaultBranch: null,
        releaseCount: srcMd.version ? 1 : 0,
        latestReleaseTag: (srcMd.version as string) || null,
        latestReleaseAt: epochMsToIso(srcMd.updatedAt),
        fetchedAt: new Date().toISOString(),
      } as GitHubMeta;
    }

    const slug = (md.slug as string) || null;
    if (slug) {
      try {
        const enrich = await enrichSkillHub(slug);
        if (enrich) {
          applySkillHubEnrichment(s, enrich);
        } else {
          process.stdout.write(`\n   no detail for skillhub slug="${slug}" (skipped enrichment)`);
        }
      } catch (e) {
        process.stdout.write(`\n   enrichment error for skillhub slug="${slug}": ${(e as Error).message}`);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    const resolvedReleaseIso =
      s.provenance.sources[0]?.githubMeta?.latestReleaseAt ??
      s.provenance.sources[0]?.githubMeta?.pushedAt ??
      epochMsToIso(md.updatedAt);
    if (resolvedReleaseIso && s.versions[0]) {
      s.versions[0].publishedAt = new Date(resolvedReleaseIso);
    }
    recomputeAggregatedStats(s);
  });

  const before = existing.length;
  if (refreshedSkills.size > 0) upsertSkills([...refreshedSkills.values()]);
  mergeUpsertSkills(deduped.canonicalSkills);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`SkillHub: ingested ${deduped.canonicalSkills.length} new (pre-reconcile) | refreshed ${refreshed} existing (metadata)`);
  const withDl = deduped.canonicalSkills.filter(
    (s) => Boolean(s.provenance.sources[0]?.githubMeta?.downloads),
  ).length;
  const withSafety = deduped.canonicalSkills.filter((s) => s.provenance.sources[0]?.safety).length;
  const withEval = deduped.canonicalSkills.filter((s) => s.provenance.sources[0]?.sourceEvaluation).length;
  const withTags = deduped.canonicalSkills.filter((s) => (s.provenance.sources[0]?.tags?.length ?? 0) > 0).length;
  const withAuthor = deduped.canonicalSkills.filter((s) => s.author).length;
  const withGhSrc = deduped.canonicalSkills.filter((s) =>
    s.provenance.sources.some((x) => x.platform === "github")).length;
  console.log(`   corpus: ${before} -> ${before + deduped.canonicalSkills.length} | with downloads: ${withDl}`);
  console.log(`   enriched -- author: ${withAuthor} | tags: ${withTags} | safety: ${withSafety} | eval: ${withEval} | upstream-gh: ${withGhSrc}`);
  console.log(`${"=".repeat(60)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
