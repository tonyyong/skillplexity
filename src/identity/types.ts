export interface StructuralFingerprint {
  contentHash: string;
  structureHash: string;
  fuzzyHash: string;
  tokenCount: number;
}

export interface SemanticFingerprint {
  capabilityEmbedding: number[];
  declaredCapabilities: string[];
  domain: string;
  triggerFingerprint: string;
}

export interface ProvenanceFingerprint {
  source: {
    platform: Platform;
    repo: string | null;
    path: string;
    url: string;
    crawledAt: Date;
  };
  version: {
    declared: string | null;
    inferred: string | null;
    lastModified: Date | null;
  };
  lineage: {
    forkedFrom: string | null;
    derivedFrom: string | null;
    inspiredBy: string | null;
  };
  publisher: {
    id: string | null;
    verified: boolean;
    reputation: number;
  };
}

export interface SkillFingerprint {
  structural: StructuralFingerprint;
  semantic: SemanticFingerprint | null;
  provenance: ProvenanceFingerprint;
}

export type Platform =
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "kimi-cli"
  | "clawhub"
  | "skillsmp"
  | "skillhub"
  | "github"
  | "modelscope"
  | "skillssh"
  | "agentskill"
  | "other";

export type SkillFormat =
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "kimi-cli"
  | "generic";

export type SkillLayer = "universal" | "industry" | "enterprise";

export type EdgeType =
  | "prerequisite"
  | "composition"
  | "conflict"
  | "transfer"
  | "alternative"
  | "evolution";

export interface SkillAlias {
  skillId: string;
  source: Platform;
  name: string;
  url: string;
  fingerprint: StructuralFingerprint;
  crawledAt: Date;
}

export type VersionLabelSource =
  | "package-frontmatter"
  | "release-tag"
  | "platform-declared"
  | "placeholder"
  | "crawl-sequence"
  | "none";

export interface SkillVersion {
  versionId: string;
  contentHash: string;
  content: string;
  changes: string | null;
  publishedAt: Date | null;
  source: Platform;
  labelSource?: VersionLabelSource;
}

export interface PackageFile {
  path: string;
  size: number;

  sha256?: string;
}

export type PackageFetchMethod = "zip" | "github-subdir" | "modelscope-files";

export type PackageCompleteness = "complete" | "partial";

export interface SkillPackage {
  rootDir: string;
  source: {
    owner: string | null;
    repo: string | null;
    sha: string | null;
    platform: Platform;
    url: string | null;
  };
  fileCount: number;
  totalBytes: number;
  zipSize: number;
  zipPath: string;
  files: PackageFile[];
  packagedAt: Date;
  fetchMethod?: PackageFetchMethod;
  completeness?: PackageCompleteness;
  incompleteReason?: string | null;
  omittedFileCount?: number;
}

export interface ProvenanceChain {
  sources: ProvenanceSource[];
  derivatives: LineageRelation[];
  descendants: LineageRelation[];
}

export interface ProvenanceSource {
  platform: Platform;
  url: string;
  repo: string | null;
  path: string;
  crawledAt: Date;

  githubMeta?: GitHubMeta | null;

  safety?: SkillSafety;

  sourceEvaluation?: SourceEvaluation;

  rating?: SourceRating;

  downloadUrl?: string | null;

  files?: PackageFile[];

  skillMdSha256?: string | null;

  packageSha?: string | null;

  fuzzyHash?: string | null;

  tokenCount?: number | null;

  packageAttempts?: number;

  packageIncompleteReason?: string | null;

  upstreamUrl?: string | null;

  upstreamOwner?: string | null;

  origin?: string | null;

  tags?: string[];

  verified?: boolean | null;

  claimState?: string | null;
}

export interface GitHubMeta {
  stars: number;
  forks: number;
  watchers: number;
  openIssues: number;

  downloads?: number | null;
  installs?: number | null;
  favorites?: number | null;
  comments?: number | null;
  topics?: string[] | null;
  createdAt: string | null;
  pushedAt: string | null;
  updatedAt: string | null;
  license: string | null;
  language: string | null;
  sizeKb: number;
  defaultBranch: string | null;
  releaseCount: number;
  latestReleaseTag: string | null;
  latestReleaseAt: string | null;
  fetchedAt: string;
}

export interface ScoreEvidence {
  dimension: string;
  score: number;
  source: string;
  reason?: string;
  capturedAt: string;
}

export interface Trust {
  adoption: number | null;
  maintenance: number | null;
  maturity: number | null;
  quality: number | null;
  relevance: number | null;
  efficacy: number | null;
  security: number | null;
  obsolescence: number | null;
  composite: number | null;
  evidence: ScoreEvidence[];
}

export interface LineageRelation {
  type: "fork" | "derived" | "inspired";
  canonicalId: string;
  confidence: number;
  evidence: string;
}

export interface SimilarSkill {
  canonicalId: string;
  similarity: number;
  type: "semantic" | "structural" | "capability";
  sharedCapabilities: string[];
}

export interface CanonicalSkill {

  id: string;
  namespace: string;
  name: string;
  description: string;

  author?: string | null;

  aliases: SkillAlias[];

  versions: SkillVersion[];

  currentVersion: string;

  platformDeclaredVersion?: string | null;

  provenance: ProvenanceChain;

  domain: string;
  layer: SkillLayer;
  capabilities: string[];

  quality: {
    security: number | null;
    efficacy: number | null;
    tokenCount: number;
    signalDensity: number | null;
  };

  trust?: Trust | null;

  stats: {
    firstSeen: Date;
    lastUpdated: Date;
    sourceCount: number;
    totalDownloads: number;
    totalInstalls?: number;
  };

  package?: SkillPackage;

  dependencies?: string[];

  classification?: SkillClassification;

  audit?: SkillAudit;
}

export type ObjectGroupKind = "single" | "definite" | "suspect";

export type ObjectLinkRelation =
  | "same-version"
  | "same-listing"
  | "version"
  | "mirror"
  | "upstream"
  | "renamed-or-variant"
  | "upstream-unconfirmed"
  | "same-directory";

export interface ObjectVersion {

  versionId: string;
  objectId: string;
  skillMdSha256: string | null;
  packageSha256: string | null;
  bodySha256: string | null;
  versionLabel: string | null;
  labelSource: VersionLabelSource;

  platformVersion: string | null;
  publishedAt: string | null;
  downloads: number;
  isPrimary: boolean;

  selectionReason: string | null;

  legacySkillIds: string[];

  current: boolean;
}

export interface ObjectSource {
  sourceKey: string;
  versionId: string;
  platform: Platform;
  url: string;
  publisher: string | null;
  listingId: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  downloads: number;
  installs: number;
}

export interface ObjectLink {

  a: string;
  b: string;
  relation: ObjectLinkRelation;
  kind: "definite" | "suspect";
  evidence: string[];
}

export interface SkillObject {

  objectId: string;
  name: string;
  groupKind: ObjectGroupKind;
  primaryVersionId: string;

  legacySkillIds: string[];
  versions: ObjectVersion[];
  sources: ObjectSource[];
  links: ObjectLink[];

  downloads: number;
  installs: number;
}

export type LegacyIdOrigin =
  | "current"
  | "provisional-id"
  | "merged-derivative"
  | "rekeyed-id"
  | "previous-build";

export interface LegacyIdEntry {
  skillId: string;
  objectId: string;

  versionId: string | null;
  current: boolean;
  origin: LegacyIdOrigin;
}

export type IndependentBranchKind =
  | "same-name-different-publisher"
  | "same-publisher-different-package"
  | "same-package-different-publisher";

export interface IndependentBranch {
  kind: IndependentBranchKind;
  a: string;
  b: string;
  detail: string;
}

export interface SafetyReport {
  lab: string;
  status: string | null;
  statusText: string | null;
  url: string | null;
}
export interface SkillSafety {
  rating: string | null;
  reports: SafetyReport[];
  capturedAt: string;
}

export interface SourceEvaluationDimension {
  reason?: string | null;
  score?: number | null;
  items?: Record<string, { reason?: string | null; score?: number | null }>;
}
export interface SourceEvaluation {
  source: string;
  overallScore?: number | null;
  overallMax?: number | null;
  overallLabel?: string | null;
  dimensions: Record<string, SourceEvaluationDimension>;
  capturedAt: string;
}

export interface SourceRating {
  score: number;
  max?: number | null;
  label?: string | null;
  capturedAt: string;
}

export interface SkillClassification {
  isInvestment: boolean;

  language: string;
  languageNote: string;

  assetClass: string;

  function: string;

  automationDepth: string;
  tags: string[];

  aiSummary: string;
  classifiedAt: string;
  classifiedBy: string;
}

export type AuditStage = "screen" | "fetch-package" | "judge-from-evidence" | "pending-review";

export type AuditVerdict = "keep" | "tool" | "hybrid" | "exclude" | "exclude-candidate" | "incomplete";

export type ContentType = "knowledge" | "tool" | "hybrid";

export type EvidenceSource = "package" | "summary" | "none";

export type AuditDefect =
  | "core-missing"
  | "aux-missing"
  | "truncated-summary"
  | "watchlist-only"
  | "unloadable-package"
  | "undeliverable"
  | "non-investment";

export interface AuditReason {

  code: string;

  detail: string;
}

export interface SkillAudit {
  ruleVersion: number;
  stage: AuditStage;
  verdict: AuditVerdict;
  contentType: ContentType;
  reason: AuditReason;
  defect?: AuditDefect;
  evidenceSource: EvidenceSource;

  truncatedSummary: boolean;

  evidenceHash: string | null;

  contributions?: { knowledge: string | null; tool: string | null };

  limits?: string[];
  included: boolean;

  softHidden: boolean;
  retry: { retryable: boolean; attempts: number; maxAttempts: number };

  priorAudit?: Omit<SkillAudit, "priorAudit">;
  decidedAt: string;
  decidedBy: string;
}

export interface RawSkill {
  url: string;
  content: string;
  metadata: Record<string, unknown>;
  crawledAt: Date;
  platform: Platform;
}

export interface FingerprintedSkill {
  raw: RawSkill;
  fingerprint: SkillFingerprint;
}

export interface SimilarPair {
  a: FingerprintedSkill;
  b: FingerprintedSkill;
  similarity: number;
  type: "structural" | "semantic" | "capability";
}

export interface VersionGroup {
  canonical: FingerprintedSkill;
  versions: FingerprintedSkill[];
  type: "evolution";
}

export interface CrawlOptions {
  since?: Date;
  limit?: number;
  categories?: string[];
}

export interface Crawler {
  source: Platform;
  crawl(options: CrawlOptions): AsyncIterable<RawSkill>;
}

export interface SkillsQuery {
  capability?: string;
  model?: string;
  domain?: string;
  layer?: SkillLayer;
  platform?: Platform;
  minSecurity?: number;
  minEfficacy?: number;
  sort?: "name" | "security" | "efficacy" | "created" | "updated" | "composite" | "adoption" | "maintenance" | "maturity" | "quality" | "relevance";
  order?: "asc" | "desc";
  page?: number;
  limit?: number;
}

export interface DedupStats {
  totalCrawled: number;
  canonicalSkills: number;
  duplicatesRemoved: number;
  duplicateRate: string;
  avgSourcesPerSkill: number;
  topDuplicated: Array<{
    name: string;
    count: number;
    sources: Platform[];
  }>;
}
