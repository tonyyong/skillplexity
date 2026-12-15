import type {
  CanonicalSkill,
  ObjectLink,
  ObjectLinkRelation,
  Platform,
  ProvenanceSource,
  SkillVersion,
  VersionLabelSource,
} from "../types.js";

export type ObjectHost = "skillhub" | "clawhub" | "github";

export const MARKET_HOSTS: readonly ObjectHost[] = ["skillhub", "clawhub"];

export const PLACEHOLDER_VERSION_ID = "v1.0.0";
const SEQUENCE_ID = /^v[1-9]\d*\.0\.0$/;

export const hasGeneratedShape = (versionId: string): boolean => SEQUENCE_ID.test(versionId);

export function normalizeVersion(label: string): string {
  return label.trim().replace(/^[vV](?=\d)/u, "");
}

export function platformDeclaredVersion(skill: CanonicalSkill): string | null {
  for (const src of skill.provenance.sources) {
    const tag = src.githubMeta?.latestReleaseTag?.trim();
    if (tag) return tag;
  }
  const explicit = skill.platformDeclaredVersion;
  if (explicit !== undefined) return explicit;
  const legacy = skill.currentVersion.trim();
  return legacy && legacy !== PLACEHOLDER_VERSION_ID ? legacy : null;
}

export function syntheticLabelOf(versionId: string, declared: string | null): "placeholder" | "crawl-sequence" | null {
  if (!SEQUENCE_ID.test(versionId)) return null;
  if (declared !== null && normalizeVersion(versionId) === normalizeVersion(declared)) return null;
  return versionId === PLACEHOLDER_VERSION_ID ? "placeholder" : "crawl-sequence";
}

const SYNTHETIC_LABELS: ReadonlySet<VersionLabelSource> = new Set(["placeholder", "crawl-sequence"]);

export function hasStoredVersion(skill: CanonicalSkill, versionId: string): boolean {
  const declared = platformDeclaredVersion(skill);
  return skill.versions.some((v) => v.versionId === versionId && !SYNTHETIC_LABELS.has(labelSourceOf(v, declared)));
}

export function labelSourceOf(entry: SkillVersion, declared: string | null): VersionLabelSource {
  if (entry.labelSource) return entry.labelSource;
  const synthetic = syntheticLabelOf(entry.versionId, declared);
  if (synthetic) return synthetic;
  return declared !== null && normalizeVersion(entry.versionId) === normalizeVersion(declared)
    ? "platform-declared"
    : "release-tag";
}

export function compareVersionLabels(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const pa = normalizeVersion(a).split(".");
  const pb = normalizeVersion(b).split(".");
  if (!pa.every((p) => /^\d+$/u.test(p)) || !pb.every((p) => /^\d+$/u.test(p))) return null;
  const width = Math.max(pa.length, pb.length);
  for (let i = 0; i < width; i++) {
    const diff = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export type VersionEvidence =
  | "agree"
  | "platform-ahead"
  | "package-ahead"
  | "package-unknown"
  | "declared-unknown"
  | "uncomparable"
  | "none";

export function classifyVersionEvidence(declared: string | null, packageVersion: string | null): VersionEvidence {
  if (!declared && !packageVersion) return "none";
  if (!declared) return "declared-unknown";
  if (!packageVersion) return "package-unknown";
  const cmp = compareVersionLabels(declared, packageVersion);
  if (cmp === null) return normalizeVersion(declared) === normalizeVersion(packageVersion) ? "agree" : "uncomparable";
  return cmp === 0 ? "agree" : cmp > 0 ? "platform-ahead" : "package-ahead";
}

export function frontmatterField(text: string, key: string): string | null {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text);
  if (!block) return null;
  const m = new RegExp(`^${key}:[ \\t]*(.+)$`, "mu").exec(block[1]);
  if (!m) return null;
  const value = m[1].trim().replace(/^["']|["']$/gu, "").trim();
  return value || null;
}

export interface SourceLocation {
  host: ObjectHost;
  platform: Platform;
  url: string;

  publisher: string | null;

  publisherSource: "url" | "path" | "author" | null;

  listingId: string | null;
}

const hostOf = (platform: Platform, hostname: string): ObjectHost | null => {
  if (platform === "skillhub" || hostname === "skillhub.cn" || hostname.endsWith(".skillhub.cn")) return "skillhub";
  if (platform === "clawhub" || hostname === "clawhub.ai" || hostname.endsWith(".clawhub.ai")) return "clawhub";
  if (platform === "github" || platform === "skillsmp" || hostname.endsWith("github.com")) return "github";
  return null;
};

function urlParts(url: string): { hostname: string; segments: string[] } | null {
  try {
    const u = new URL(url);
    return {
      hostname: u.hostname.toLowerCase(),
      segments: u.pathname.split("/").filter(Boolean).map((s) => {
        try { return decodeURIComponent(s); } catch { return s; }
      }),
    };
  } catch {
    return null;
  }
}

export function urlKey(url: string): string | null {
  const parts = urlParts(url);
  if (!parts) return null;
  const host = parts.hostname.replace(/^(api|www)\./u, "");
  return `${host}/${parts.segments.join("/").toLowerCase()}`;
}

export function parseSourceLocation(src: ProvenanceSource, author: string | null = null): SourceLocation | null {
  const parts = src.url ? urlParts(src.url) : null;
  const host = parts ? hostOf(src.platform, parts.hostname) : null;
  if (!parts || !host) return null;
  const seg = parts.segments;

  if (host === "github") {
    const raw = parts.hostname.endsWith("raw.githubusercontent.com");
    const kind = raw ? "" : seg[2];
    if (!raw && kind !== "blob" && kind !== "tree") return null;
    const path = seg.slice(raw ? 3 : 4);
    if (seg.length < 2 || path.length === 0) return null;
    return {
      host, platform: src.platform, url: src.url,
      publisher: `${seg[0]}/${seg[1]}`.toLowerCase(), publisherSource: "url",
      listingId: path.join("/"),
    };
  }

  const [first, slug] = seg;
  if (!slug) return null;
  const ownerForm = first.toLowerCase() !== "skills";
  if (host === "skillhub" || ownerForm) {
    return {
      host, platform: src.platform, url: src.url,
      publisher: ownerForm ? first : null, publisherSource: ownerForm ? "url" : null,
      listingId: slug,
    };
  }

  const fromPath = src.path && src.path !== src.url ? parseSourceLocation({ ...src, url: src.path }) : null;
  const authorHandle = author && author.trim() ? author.trim() : null;
  const publisher = fromPath?.publisher ?? authorHandle;
  return {
    host, platform: src.platform, url: src.url,
    publisher,
    publisherSource: fromPath?.publisher ? "path" : authorHandle ? "author" : null,
    listingId: slug,
  };
}

export interface SkillEvidence {
  id: string;

  nameKey: string;
  locations: SourceLocation[];

  shas: Set<string>;

  packageIds: Partial<Record<ObjectHost, string>>;

  upstreamUrls: string[];

  skillMdText: string | null;
}

export function normalizeName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}_]+/gu, "");
}

export interface PackageSighting {
  host: ObjectHost;
  handle: string;
  packageId: string;
  strong: boolean;
}

export function packageSightings(ev: SkillEvidence): PackageSighting[] {
  const out: PackageSighting[] = [];
  for (const l of ev.locations) {
    if (l.host === "github" || !l.publisher || !l.listingId) continue;
    out.push({
      host: l.host,
      handle: l.publisher.toLowerCase(),
      packageId: ev.packageIds[l.host] ?? l.listingId.toLowerCase(),
      strong: l.publisherSource !== null && l.publisherSource !== "author",
    });
  }
  return out;
}

const strongPublisher = (l: SourceLocation): boolean => l.publisherSource !== null && l.publisherSource !== "author";

export function strongPublishers(ev: SkillEvidence): string[] {
  const handles = ev.locations.filter(strongPublisher).map((l) => l.publisher?.toLowerCase() ?? "");
  return [...new Set(handles.filter((h) => h !== ""))];
}

function sharedKey(a: string[], b: string[]): string | null {
  const other = new Set(b);
  return a.find((k) => other.has(k)) ?? null;
}

const listingKeys = (ev: SkillEvidence): string[] => {
  const out: string[] = [];
  for (const l of ev.locations) {
    if (l.publisher && l.listingId && strongPublisher(l)) {
      out.push(`${l.host}|${l.publisher.toLowerCase()}|${l.listingId.toLowerCase()}`);
    }
  }
  return out;
};

const urlKeys = (ev: SkillEvidence): string[] =>
  ev.locations.map((l) => urlKey(l.url)).filter((k): k is string => k !== null);

const skillDirectory = (listingId: string): string => listingId.split("/").slice(-2, -1)[0] ?? "";

const directoryKeys = (ev: SkillEvidence): string[] => {
  const out: string[] = [];
  for (const l of ev.locations) {
    const dir = l.publisher && l.listingId && l.host === "github" ? skillDirectory(l.listingId) : "";
    if (dir) out.push(`${l.publisher}|${dir.toLowerCase()}`);
  }
  return out;
};

export function candidateKeys(ev: SkillEvidence): string[] {
  const keys = new Set<string>();
  for (const sha of ev.shas) keys.add(`sha:${sha}`);
  for (const l of ev.locations) {
    const url = urlKey(l.url);
    if (url) keys.add(`url:${url}`);
    if (l.publisher && l.listingId) {
      const handle = l.publisher.toLowerCase();
      const id = l.listingId.toLowerCase();
      if (strongPublisher(l)) keys.add(`list:${l.host}|${handle}|${id}`);
      const dir = l.host === "github" ? skillDirectory(l.listingId) : "";
      if (dir) keys.add(`dir:${handle}|${dir.toLowerCase()}`);
    }
  }
  for (const u of ev.upstreamUrls) keys.add(`url:${u}`);
  for (const s of packageSightings(ev)) {
    keys.add(`pkg:${s.host}|${s.handle}|${s.packageId}`);
    keys.add(`pkgx:${s.handle}|${s.packageId}`);
  }
  return [...keys].sort();
}

export function lineJaccard(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const lines = (t: string) => new Set(t.split(/\r?\n/u).map((l) => l.trim().replace(/\s+/gu, " ")).filter(Boolean));
  const la = lines(a);
  const lb = lines(b);
  if (la.size === 0 || lb.size === 0) return null;
  let both = 0;
  for (const l of la) if (lb.has(l)) both++;
  return both / (la.size + lb.size - both);
}

const SIMILAR_DEFINITE = 0.5;

function confirmation(a: SkillEvidence, b: SkillEvidence): { ok: boolean; evidence: string } {
  if (a.nameKey && a.nameKey === b.nameKey) return { ok: true, evidence: "same display name" };
  const sim = lineJaccard(a.skillMdText, b.skillMdText);
  if (sim !== null && sim >= SIMILAR_DEFINITE) return { ok: true, evidence: `body similarity ${sim.toFixed(2)}` };
  return { ok: false, evidence: sim === null ? "names differ, body not comparable" : `names differ, body similarity ${sim.toFixed(2)}` };
}

function makeLink(a: SkillEvidence, b: SkillEvidence, relation: ObjectLinkRelation, kind: ObjectLink["kind"], evidence: string[]): ObjectLink {
  return { a: a.id < b.id ? a.id : b.id, b: a.id < b.id ? b.id : a.id, relation, kind, evidence };
}

export function linkEvidence(a: SkillEvidence, b: SkillEvidence): ObjectLink | null {

  if ([...a.shas].some((sha) => b.shas.has(sha))) {
    return makeLink(a, b, "same-version", "definite", ["identical SKILL.md (skillMdSha256)"]);
  }

  const listing = sharedKey(listingKeys(a), listingKeys(b));
  if (listing) return makeLink(a, b, "same-listing", "definite", [`same listing ${listing}`]);

  const sa = packageSightings(a);
  const sb = packageSightings(b);

  const sameHost = sa.find((x) => sb.some((y) => y.host === x.host && y.handle === x.handle && y.packageId === x.packageId));
  if (sameHost) {
    const peer = sb.find((y) => y.host === sameHost.host && y.handle === sameHost.handle && y.packageId === sameHost.packageId);
    const c = confirmation(a, b);
    const confirmed = c.ok && sameHost.strong && peer !== undefined && peer.strong;
    return makeLink(a, b, c.ok ? "version" : "renamed-or-variant", confirmed ? "definite" : "suspect",
      [`publisher ${sameHost.handle}`, `package ${sameHost.packageId}`, c.evidence]);
  }

  const upstream = sharedKey(a.upstreamUrls, urlKeys(b)) ?? sharedKey(b.upstreamUrls, urlKeys(a));
  if (upstream) {
    const samePackage = sa.some((x) => sb.some((y) => y.host !== x.host && y.packageId === x.packageId));
    const c = confirmation(a, b);
    const confirmed = samePackage || c.ok;
    return makeLink(a, b, confirmed ? "upstream" : "upstream-unconfirmed", confirmed ? "definite" : "suspect",
      [`upstream link ${upstream}`, samePackage ? "same package identity" : c.evidence]);
  }

  const across = sa.find((x) => sb.some((y) => y.host !== x.host && y.handle === x.handle && y.packageId === x.packageId && x.strong && y.strong));
  if (across) {
    const c = confirmation(a, b);
    return makeLink(a, b, c.ok ? "mirror" : "renamed-or-variant", c.ok ? "definite" : "suspect",
      [`publisher ${across.handle}`, `package ${across.packageId}`, "across hosts", c.evidence]);
  }

  const dir = sharedKey(directoryKeys(a), directoryKeys(b));
  if (dir) return makeLink(a, b, "same-directory", "suspect", [`same directory ${dir}`]);

  return null;
}
