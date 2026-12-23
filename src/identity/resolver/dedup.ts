import type {
  FingerprintedSkill,
  CanonicalSkill,
  SkillAlias,
  SkillVersion,
  VersionGroup,
  ProvenanceSource,
} from "../types.js";
import { computeFuzzySimilarity } from "../fingerprint/structural.js";
import { extractCleanSkillTitle } from "../../parser/formats/generic.js";
import { extractSkillHubPair } from "../../core/skill-card.js";

const FUZZY_DEDUP_THRESHOLD = 0.9;
const VERSION_DETECTION_MIN = 0.7;
const VERSION_DETECTION_MAX = 0.9;

const MIN_TOKENS_FOR_FUZZY = 20;

export interface DedupResult {
  canonicalSkills: CanonicalSkill[];
  stats: {
    totalInput: number;
    exactDuplicates: number;
    fuzzyDuplicates: number;
    versionDetections: number;
    uniqueSkills: number;
  };
}

export function deduplicate(skills: FingerprintedSkill[]): DedupResult {
  const stats = {
    totalInput: skills.length,
    exactDuplicates: 0,
    fuzzyDuplicates: 0,
    versionDetections: 0,
    uniqueSkills: 0,
  };

  const exactGroups = groupByContentHash(skills);
  stats.exactDuplicates = skills.length - exactGroups.size;

  const representatives: FingerprintedSkill[] = [];
  const aliasMap = new Map<FingerprintedSkill, FingerprintedSkill[]>();

  for (const [, group] of exactGroups) {
    representatives.push(group[0]);
    if (group.length > 1) {
      aliasMap.set(group[0], group.slice(1));
    }
  }

  const fuzzyGroups = groupByFuzzySimilarity(representatives);
  const merged = mergeFuzzyGroups(fuzzyGroups, aliasMap);
  stats.fuzzyDuplicates = representatives.length - merged.length;

  const versionGroups = detectVersions(merged);
  stats.versionDetections = versionGroups.reduce((sum, g) => sum + g.versions.length, 0);

  const canonicalSkills = merged.map((skill) =>
    createCanonicalSkill(skill, aliasMap.get(skill) || [], versionGroups)
  );

  stats.uniqueSkills = canonicalSkills.length;

  return { canonicalSkills, stats };
}

function groupByContentHash(
  skills: FingerprintedSkill[]
): Map<string, FingerprintedSkill[]> {
  const groups = new Map<string, FingerprintedSkill[]>();

  for (const skill of skills) {
    const hash = skill.fingerprint.structural.contentHash;
    const list = groups.get(hash) ?? [];
    list.push(skill);
    groups.set(hash, list);
  }

  return groups;
}

function groupByFuzzySimilarity(
  skills: FingerprintedSkill[]
): FingerprintedSkill[][] {
  const groups: FingerprintedSkill[][] = [];
  const assigned = new Set<number>();

  for (let i = 0; i < skills.length; i++) {
    if (assigned.has(i)) continue;

    const group: FingerprintedSkill[] = [skills[i]];
    assigned.add(i);

    const anchorTokens = skills[i].fingerprint.structural.tokenCount;
    if (anchorTokens < MIN_TOKENS_FOR_FUZZY) {
      groups.push(group);
      continue;
    }

    for (let j = i + 1; j < skills.length; j++) {
      if (assigned.has(j)) continue;

      if (skills[j].fingerprint.structural.tokenCount < MIN_TOKENS_FOR_FUZZY) {
        continue;
      }

      const similarity = computeFuzzySimilarity(
        skills[i].fingerprint.structural.fuzzyHash,
        skills[j].fingerprint.structural.fuzzyHash
      );

      if (similarity >= FUZZY_DEDUP_THRESHOLD) {
        group.push(skills[j]);
        assigned.add(j);
      }
    }

    groups.push(group);
  }

  return groups;
}

function mergeFuzzyGroups(
  groups: FingerprintedSkill[][],
  aliasMap: Map<FingerprintedSkill, FingerprintedSkill[]>
): FingerprintedSkill[] {
  return groups.map((group) => {
    const representative = group[0];

    if (group.length > 1) {
      const existingAliases = aliasMap.get(representative) || [];
      aliasMap.set(representative, [...existingAliases, ...group.slice(1)]);
    }

    return representative;
  });
}

function detectVersions(skills: FingerprintedSkill[]): VersionGroup[] {
  const groups: VersionGroup[] = [];

  const byPlatform = new Map<string, FingerprintedSkill[]>();
  for (const skill of skills) {
    const platform = skill.raw.platform;
    const list = byPlatform.get(platform) ?? [];
    list.push(skill);
    byPlatform.set(platform, list);
  }

  for (const [, platformSkills] of byPlatform) {
    const sorted = [...platformSkills].sort(
      (a, b) => a.raw.crawledAt.getTime() - b.raw.crawledAt.getTime()
    );

    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const curr = sorted[i];

      const repo = prev.raw.metadata.repo;
      const path = prev.raw.metadata.path;
      const sameSource =
        typeof repo === "string" && repo !== "" &&
        typeof path === "string" && path !== "" &&
        repo === curr.raw.metadata.repo && path === curr.raw.metadata.path;

      if (!sameSource) continue;

      const similarity = computeFuzzySimilarity(
        prev.fingerprint.structural.fuzzyHash,
        curr.fingerprint.structural.fuzzyHash
      );

      if (similarity >= VERSION_DETECTION_MIN && similarity < VERSION_DETECTION_MAX) {
        groups.push({
          canonical: prev,
          versions: [prev, curr],
          type: "evolution",
        });
      }
    }
  }

  return groups;
}

function createCanonicalSkill(
  representative: FingerprintedSkill,
  aliases: FingerprintedSkill[],
  versionGroups: VersionGroup[]
): CanonicalSkill {
  const raw = representative.raw;
  const repo = (raw.metadata.repo as string) || null;
  const entryPath = (raw.metadata.path as string) || null;
  const name = extractName(raw.content, entryPath, raw.url);
  const domain = (raw.metadata.domain as string) || "general";
  const capabilities = (raw.metadata.capabilities as string[]) || [];

  const declared = representative.fingerprint.provenance.version.declared;

  const namespace = buildNamespace(raw.platform, repo, name);

  const versions = findVersions(representative, versionGroups);

  const skillAliases: SkillAlias[] = aliases.map((a) => ({
    skillId: a.raw.url,
    source: a.raw.platform,
    name: extractName(a.raw.content, (a.raw.metadata.path as string) || null, a.raw.url),
    url: a.raw.url,
    fingerprint: a.fingerprint.structural,
    crawledAt: a.raw.crawledAt,
  }));

  skillAliases.unshift({
    skillId: raw.url,
    source: raw.platform,
    name,
    url: raw.url,
    fingerprint: representative.fingerprint.structural,
    crawledAt: raw.crawledAt,
  });

  const provenanceSources: ProvenanceSource[] = [];
  const sourceDownloads: number[] = [];
  const srcSeen = new Set<string>();
  const shByPairIdx = new Map<string, number>();
  const parseTs = (v: unknown): number => {
    if (v instanceof Date) {
      const t = v.getTime();
      return Number.isFinite(t) ? t : 0;
    }
    if (typeof v === "string" || typeof v === "number") {
      const parsed = Date.parse(String(v));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  };
  for (const fp of [representative, ...aliases]) {
    const r = fp.raw;
    const dl = (r.metadata.downloads as number) || 0;
    if (r.platform.toLowerCase() === "skillhub") {
      const pair = extractSkillHubPair(r.url);
      if (pair) {
        const pairKey = `${pair.baseNs.toLowerCase()}/${pair.slug.toLowerCase()}`;
        const prevIdx = shByPairIdx.get(pairKey);
        if (prevIdx !== undefined) {
          const prev = provenanceSources[prevIdx];
          const prevPair = extractSkillHubPair(prev.url);
          const preferIncoming = Boolean(pair.isClawhubPrefixed && prevPair && !prevPair.isClawhubPrefixed);
          const chosenUrl = preferIncoming ? pair.canonicalUrl : (prevPair?.canonicalUrl ?? prev.url);
          provenanceSources[prevIdx] = {
            ...prev,
            url: chosenUrl,
            repo: prev.repo ?? ((r.metadata.repo as string) || null),
            crawledAt: parseTs(r.crawledAt) > parseTs(prev.crawledAt) ? r.crawledAt : prev.crawledAt,
          };
          sourceDownloads[prevIdx] = Math.max(sourceDownloads[prevIdx] ?? 0, dl);
          srcSeen.add(`${r.platform}:${chosenUrl}`);
          srcSeen.add(`${r.platform}:${r.url}`);
          continue;
        }
        shByPairIdx.set(pairKey, provenanceSources.length);
        provenanceSources.push({
          platform: r.platform,
          url: pair.canonicalUrl,
          repo: (r.metadata.repo as string) || null,
          path: (r.metadata.path as string) || r.url,
          crawledAt: r.crawledAt,
        });
        sourceDownloads.push(dl);
        srcSeen.add(`${r.platform}:${pair.canonicalUrl}`);
        srcSeen.add(`${r.platform}:${r.url}`);
        continue;
      }
    }
    const key = `${r.platform}:${r.url}`;
    if (srcSeen.has(key)) continue;
    srcSeen.add(key);
    provenanceSources.push({
      platform: r.platform,
      url: r.url,
      repo: (r.metadata.repo as string) || null,
      path: (r.metadata.path as string) || r.url,
      crawledAt: r.crawledAt,
    });
    sourceDownloads.push(dl);
  }
  const allFp = [representative, ...aliases];
  const totalDownloads = sourceDownloads.reduce((n, d) => n + (d > 0 ? d : 0), 0);
  const firstSeen = allFp
    .map((fp) => (fp.raw.crawledAt instanceof Date ? fp.raw.crawledAt.getTime() : Date.parse(String(fp.raw.crawledAt))))
    .reduce((min, t) => (Number.isFinite(t) && t < min ? t : min), Date.parse(String(raw.crawledAt)));

  return {
    id: `skill:canonical:${representative.fingerprint.structural.contentHash.slice(0, 12)}`,
    namespace,
    name,
    description: extractDescription(raw.content),
    aliases: skillAliases,
    versions,

    currentVersion: declared ?? (versions.length > 0 ? versions[versions.length - 1].versionId : "v1.0.0"),
    platformDeclaredVersion: declared,
    provenance: {
      sources: provenanceSources,
      derivatives: [],
      descendants: [],
    },
    domain,
    layer: classifyLayer(capabilities),
    capabilities,
    quality: {
      security: null,
      efficacy: null,
      tokenCount: estimateTokens(raw.content),
      signalDensity: null,
    },
    stats: {
      firstSeen: new Date(firstSeen) as unknown as Date,
      lastUpdated: raw.crawledAt,
      sourceCount: provenanceSources.length,
      totalDownloads,
    },
  };
}

function extractName(content: string, entryPath: string | null, sourceUrl?: string | null): string {
  const filename = (entryPath || "").split("/").pop() || "";
  const fallback = filename ? filename.replace(/\.md$/i, "").replace(/[-_]/g, " ") : "";
  return extractCleanSkillTitle(content, fallback || null, entryPath, sourceUrl) ?? (fallback || "Unnamed Skill");
}

function extractDescription(content: string): string {

  const match = content.match(/^#.+\n\n(.+?)(?:\n\n|\n#)/ms);
  if (match) {
    return match[1].trim().slice(0, 500);
  }

  const lines = content.split("\n").filter((l) => l.trim() && !l.startsWith("#"));
  return (lines[0] || "").trim().slice(0, 500);
}

function buildNamespace(platform: string, repo: string | null, name: string): string {
  const org = repo ? repo.split("/")[0] : platform;
  const cleanName = name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  return `@${org}/${cleanName}`;
}

function findVersions(
  skill: FingerprintedSkill,
  versionGroups: VersionGroup[]
): SkillVersion[] {
  const versions: SkillVersion[] = [];

  for (const group of versionGroups) {
    const isInGroup = group.versions.some(
      (v) => v.fingerprint.structural.contentHash === skill.fingerprint.structural.contentHash
    );

    if (isInGroup) {
      group.versions.forEach((v, i) => {
        versions.push({
          versionId: `v${i + 1}.0.0`,
          contentHash: v.fingerprint.structural.contentHash,
          content: v.raw.content,
          changes: i > 0 ? `Updated from v${i}.0.0` : null,
          publishedAt: v.raw.crawledAt,
          source: v.raw.platform,
          labelSource: "crawl-sequence",
        });
      });
      break;
    }
  }

  if (versions.length === 0) {
    versions.push({
      versionId: "v1.0.0",
      contentHash: skill.fingerprint.structural.contentHash,
      content: skill.raw.content,
      changes: null,
      publishedAt: skill.raw.crawledAt,
      source: skill.raw.platform,
      labelSource: "placeholder",
    });
  }

  return versions;
}

function classifyLayer(capabilities: string[]): "universal" | "industry" | "enterprise" {

  const universalKeywords = ["code", "text", "file", "data", "api", "search", "format"];
  const industryKeywords = ["medical", "finance", "legal", "healthcare", "security"];

  const lower = capabilities.map((c) => c.toLowerCase()).join(" ");

  if (industryKeywords.some((k) => lower.includes(k))) {
    return "industry";
  }

  if (universalKeywords.some((k) => lower.includes(k))) {
    return "universal";
  }

  return "universal";
}

function estimateTokens(content: string): number {

  return Math.ceil(content.length / 4);
}
