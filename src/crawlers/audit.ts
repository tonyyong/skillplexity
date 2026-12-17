import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computePackageHash, streamingUnzipBounded, zipStat } from "./package.js";
import { resolveStoredZipPath } from "./package-store.js";
import { assessPackageLoadability, entryPathOf, type PackageLoadability } from "./package-gate.js";
import { CURATION_DIR } from "./relevance.js";
import { runtimeDir } from "./removals.js";
import type {
  AuditDefect, AuditStage, AuditVerdict, CanonicalSkill, ContentType,
  EvidenceSource, SkillAudit, SkillClassification,
} from "../identity/types.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONFIG_FILE = path.join(MODULE_ROOT, "config", "audit.json");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function first<T>(items: readonly T[]): T | undefined {
  return items[0];
}

export type Complete = (systemPrompt: string, userPrompt: string) => Promise<string>;

interface OfflineScript {
  [skill: string]: { screen?: unknown; judge?: unknown; expectInJudgePrompt?: unknown };
}

export function offlineComplete(env: NodeJS.ProcessEnv = process.env): Complete | null {
  const file = env.SKILL_AUDIT_OFFLINE;
  if (!file) return null;
  let script: OfflineScript;
  try {
    script = JSON.parse(fs.readFileSync(file, "utf8")) as OfflineScript;
  } catch (e) {
    throw new Error(`SKILL_AUDIT_OFFLINE: cannot read ${file}`, { cause: e });
  }
  return (system, user): Promise<string> => {
    const name = user.match(/^(?:Skill name|Skill): (.*)$/mu)?.[1] ?? "";
    const judging = user.startsWith("Skill: ");
    const entry = Object.hasOwn(script, name) ? script[name] : undefined;
    const response = judging ? entry?.judge : entry?.screen;
    const expected = entry?.expectInJudgePrompt;
    const evidenced = !judging || typeof expected !== "string" || user.includes(expected);
    fs.appendFileSync(`${file}.log`, `${JSON.stringify({ at: Date.now(), skill: name, stage: judging ? "judge-from-evidence" : "screen", ok: typeof response === "string" && evidenced, systemChars: system.length, userChars: user.length })}\n`);
    if (typeof response === "string" && evidenced) return Promise.resolve(response);
    throw new Error(`offline model: no usable ${judging ? "judge" : "screen"} answer for "${name}"${judging && entry ? " (expected evidence missing from the prompt)" : ""}`);
  };
}

export interface AuditConfig {
  ruleVersion: number;

  rulebook: string;

  summaryChars: number;

  minSummaryChars: number;

  evidenceChars: number;
  concurrency: number;
  delayMs: number;
  checkpointEvery: number;
  maxJudgeAttempts: number;
  maxPackageAttempts: number;
}

export function parseAuditConfig(raw: unknown): AuditConfig {
  if (!isRecord(raw)) throw new Error("config/audit.json: expected a JSON object");
  const count = (key: string, min: number): number => {
    const v = raw[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min) {
      throw new Error(`config/audit.json: ${key} must be an integer ≥ ${min}`);
    }
    return v;
  };
  const rulebook = raw.rulebook;
  if (typeof rulebook !== "string" || !rulebook.trim()) {
    throw new Error("config/audit.json: rulebook must be a module-relative path");
  }
  return {
    ruleVersion: count("ruleVersion", 1),
    rulebook,
    summaryChars: count("summaryChars", 1),
    minSummaryChars: count("minSummaryChars", 1),
    evidenceChars: count("evidenceChars", 1),
    concurrency: count("concurrency", 1),
    delayMs: count("delayMs", 0),
    checkpointEvery: count("checkpointEvery", 1),
    maxJudgeAttempts: count("maxJudgeAttempts", 1),
    maxPackageAttempts: count("maxPackageAttempts", 1),
  };
}

function assertRulebookVersion(cfg: AuditConfig, baseDir: string): void {
  const file = path.join(baseDir, cfg.rulebook);
  if (!fs.existsSync(file)) return;
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  const version = isRecord(raw) ? raw.version : undefined;
  if (version !== cfg.ruleVersion) {
    throw new Error(`config/audit.json ruleVersion ${cfg.ruleVersion} ≠ ${cfg.rulebook} version ${String(version)}`);
  }
}

export function loadAuditConfig(file = CONFIG_FILE, baseDir = MODULE_ROOT): AuditConfig {
  const cfg = parseAuditConfig(JSON.parse(fs.readFileSync(file, "utf8")) as unknown);
  assertRulebookVersion(cfg, baseDir);
  return cfg;
}

const INCLUDED_VERDICTS: readonly AuditVerdict[] = ["keep", "tool", "hybrid"];

const NEGATIVE_CODES: readonly string[] = ["non-investment", "watchlist-only"];
const GATE_CODES: readonly string[] = ["no-skill-md", "unloadable-package"];

export function hasIncludedVerdict(verdict: AuditVerdict): boolean {
  return INCLUDED_VERDICTS.includes(verdict);
}

export function isSoftHidden(skill: CanonicalSkill): boolean {
  return skill.audit?.verdict === "exclude";
}

export function isGateReason(code: string): boolean {
  return GATE_CODES.includes(code);
}

export type AuditDraft = Omit<SkillAudit, "included" | "softHidden" | "decidedAt">;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  return value;
}

export function finalizeAudit(draft: AuditDraft, at = new Date().toISOString()): SkillAudit {
  return {
    ...draft,
    included: hasIncludedVerdict(draft.verdict),
    softHidden: draft.verdict === "exclude",
    decidedAt: at,
  };
}

export function applyAudit(skill: CanonicalSkill, draft: AuditDraft, at = new Date().toISOString()): boolean {
  const prev = skill.audit;
  const next = finalizeAudit(draft, at);
  if (prev && JSON.stringify(canonical(prev)) === JSON.stringify(canonical(finalizeAudit(draft, prev.decidedAt)))) {
    return false;
  }
  skill.audit = next;
  return true;
}

export function auditFromClassification(c: SkillClassification | undefined, cfg: AuditConfig): SkillAudit | undefined {
  if (!c) return undefined;
  const base = {
    ruleVersion: cfg.ruleVersion, stage: "screen", evidenceSource: "summary", truncatedSummary: false,
    evidenceHash: null, decidedBy: c.classifiedBy,
  } as const;
  if (!c.isInvestment) {
    return finalizeAudit({
      ...base, verdict: "exclude-candidate", contentType: "knowledge",
      reason: { code: "inherited-non-investment", detail: `${c.aiSummary} (verdict inherited from a classification made before the package was read)` },
      retry: { retryable: true, attempts: 0, maxAttempts: cfg.maxJudgeAttempts },
    });
  }
  const toolOnly = c.function === "data-fetch" || c.automationDepth === "data-tool";
  return finalizeAudit({
    ...base, verdict: toolOnly ? "tool" : "keep", contentType: toolOnly ? "tool" : "knowledge",
    reason: { code: toolOnly ? "data-access" : "investment-method", detail: c.aiSummary },
    retry: { retryable: false, attempts: 0, maxAttempts: cfg.maxJudgeAttempts },
  });
}

export interface AuditLedgerEntry {
  id: string;
  name: string;
  stage: AuditStage;
  verdict: AuditVerdict;
  ruleVersion: number;
  contentType: ContentType;
  evidenceSource: EvidenceSource;

  reason: string;
  softHidden: boolean;
  retryable: boolean;
  limits: string[];
}

export function ledgerEntry(skill: CanonicalSkill): AuditLedgerEntry {
  const a = skill.audit;
  if (!a) throw new Error(`audit ledger: ${skill.id} has no audit record`);
  return {
    id: skill.id, name: skill.name, stage: a.stage, verdict: a.verdict, ruleVersion: a.ruleVersion,
    contentType: a.contentType, evidenceSource: a.evidenceSource,
    reason: `${a.reason.code}: ${a.reason.detail}`,
    softHidden: a.softHidden, retryable: a.retry.retryable, limits: a.limits ?? [],
  };
}

export function exclusionReason(skill: CanonicalSkill): string {
  const a = skill.audit;
  if (!a) return "excluded (no audit record)";
  return `excluded (rule v${a.ruleVersion}, ${a.stage}, ${a.evidenceSource} evidence): ${a.reason.code} — ${a.reason.detail}`;
}

export interface DanglingRef {

  path: string;

  line: string;
}

export interface EvidencePack {

  source: EvidenceSource;
  truncatedSummary: boolean;
  summaryChars: number;

  unloadable: string | null;
  entryPath: string | null;
  files: string[];

  entryText: string;
  entryTruncated: boolean;

  dangling: DanglingRef[];

  evidenceHash: string | null;
}

const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_DANGLING = 20;
const FILE_EXT = /\.(?:adoc|asciidoc|csv|html?|ini|ipynb|j[sl]|jsx?|markdown|md|m[ct]js|pdf|php|py|rb|rs|sh|sql|toml|tsx?|txt|xlsx?|ya?ml)$/iu;

function readZipEntry(zipPath: string, relPath: string): Uint8Array | null {
  try {
    const buf = new Uint8Array(fs.readFileSync(resolveStoredZipPath(zipPath)));
    if (!zipStat(buf)) return null;
    const matches = (name: string): boolean => name === relPath || name.endsWith(`/${relPath}`);
    const res = streamingUnzipBounded(buf, {
      maxFileBytes: MAX_ENTRY_BYTES,
      failOnFileOversize: true,
      filter: matches,
    });
    if (!res.ok) return null;
    const bytes = first(Object.values(res.entries));
    return bytes ?? null;
  } catch {
    return null;
  }
}

function resolveRef(raw: string, baseDir: string): string | null {
  let ref = raw;
  try {
    ref = decodeURIComponent(raw);
  } catch {
    return null;
  }
  ref = ref.split("#")[0].split("?")[0];

  if (!ref || /^[a-z][a-z0-9+.-]*:/iu.test(ref) || ref.startsWith("/") || /[\s<>{}*$…]|(\.\.\.)/u.test(ref)) {
    return null;
  }
  const stack: string[] = [];
  for (const part of [...baseDir.split("/"), ...ref.split("/")]) {
    if (part === "" || part === ".") continue;

    if (part === "..") { stack.pop(); continue; }
    stack.push(part);
  }
  return stack.join("/");
}

export function findDanglingReferences(text: string, files: string[], baseDir = ""): DanglingRef[] {
  const have = new Set(files.map((f) => f.toLowerCase()));
  const dirs = new Set(files.flatMap((f) => {
    const parts = f.toLowerCase().split("/").slice(0, -1);
    return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  }));
  const out: DanglingRef[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    const links = [...line.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/gu)].map((m) => m[1]);
    const spans = [...line.matchAll(/`([^`\n]+)`/gu)].map((m) => m[1]).filter((s) => FILE_EXT.test(s));
    for (const ref of [...links, ...spans]) {
      const resolved = resolveRef(ref, baseDir);
      const key = resolved?.toLowerCase();
      if (!resolved || !key || seen.has(resolved) || have.has(key) || dirs.has(key)) continue;
      seen.add(resolved);
      if (out.length < MAX_DANGLING) out.push({ path: resolved, line: line.slice(0, 200) });
    }
  }
  return out;
}

export function packageEvidenceHash(skill: CanonicalSkill): string | null {
  const pkg = skill.package;
  return pkg?.zipPath && pkg.files.length > 0 ? computePackageHash(pkg.files) : null;
}

export function buildEvidencePack(skill: CanonicalSkill, cfg: AuditConfig): EvidencePack {
  const summary = first(skill.versions)?.content ?? "";
  const head = { truncatedSummary: summary.length > cfg.summaryChars, summaryChars: summary.length };
  const summaryOnly: EvidencePack = {
    ...head, source: summary ? "summary" : "none", unloadable: null, entryPath: null,
    files: [], entryText: "", entryTruncated: false, dangling: [], evidenceHash: null,
  };
  const pkg = skill.package;
  if (!pkg?.zipPath || pkg.files.length === 0) return summaryOnly;

  const files = pkg.files.map((f) => f.path);
  const evidenceHash = packageEvidenceHash(skill);
  const entryPath = entryPathOf(pkg);
  if (!entryPath) return { ...summaryOnly, unloadable: assessPackageLoadability(pkg).reason, files, evidenceHash };
  const bytes = readZipEntry(pkg.zipPath, entryPath);
  if (!bytes) return { ...summaryOnly, entryPath, files, evidenceHash };
  const text = Buffer.from(bytes).toString("utf8");
  return {
    ...head, source: "package", unloadable: null, entryPath, files,
    entryText: text.slice(0, cfg.evidenceChars), entryTruncated: text.length > cfg.evidenceChars,
    dangling: findDanglingReferences(text, files, path.posix.dirname(entryPath)), evidenceHash,
  };
}

export type GateCode = "no-skill-md" | "unloadable-package";

function withoutPrior(audit: SkillAudit): Omit<SkillAudit, "priorAudit"> {
  const copy: SkillAudit = { ...audit, priorAudit: undefined };
  return copy;
}

export function gateExclude(skill: CanonicalSkill, code: GateCode, detail: string, evidenceHash: string | null, cfg: AuditConfig, at = new Date().toISOString()): boolean {
  const prev = skill.audit;
  return applyAudit(skill, {
    ruleVersion: cfg.ruleVersion, stage: "fetch-package", verdict: "exclude", contentType: "knowledge",
    reason: { code, detail },
    defect: code === "no-skill-md" ? "core-missing" : "unloadable-package",
    evidenceSource: code === "no-skill-md" ? "none" : "package", truncatedSummary: false, evidenceHash,
    retry: { retryable: true, attempts: 0, maxAttempts: 1 }, decidedBy: "rule",

    priorAudit: prev && !isGateReason(prev.reason.code) ? withoutPrior(prev) : prev?.priorAudit,
  }, at);
}

export function markUndeliverable(skill: CanonicalSkill, attempts: number, cfg: AuditConfig, detail: string, at = new Date().toISOString()): boolean {
  const prev = skill.audit;
  return applyAudit(skill, {
    ruleVersion: cfg.ruleVersion, stage: "pending-review", verdict: "incomplete",
    contentType: prev?.contentType ?? "knowledge",
    reason: { code: "evidence-unavailable", detail },
    defect: "undeliverable", evidenceSource: "summary", truncatedSummary: prev?.truncatedSummary ?? false, evidenceHash: null,
    retry: { retryable: false, attempts, maxAttempts: cfg.maxPackageAttempts }, decidedBy: "rule",
  }, at);
}

export function parkUndeliverable(skills: CanonicalSkill[], purgedIds: string[], cfg: AuditConfig): number {
  const gone = new Set(purgedIds);
  let parked = 0;
  for (const skill of skills) {
    if (gone.has(skill.id) && markUndeliverable(skill, cfg.maxPackageAttempts, cfg,
      `every source struck out ×${cfg.maxPackageAttempts}; never delivered a package — parked for review (rerun backfill with --force to retry)`)) {
      parked++;
    }
  }
  return parked;
}

const LOADABLE: PackageLoadability = { loadable: true, reason: "" };

export interface QualityGateResult {
  hidden: AuditLedgerEntry[];
  restored: { id: string; name: string }[];
}

export function applyQualityGate(skills: CanonicalSkill[], cfg: AuditConfig, at = new Date().toISOString()): QualityGateResult {
  const hidden: AuditLedgerEntry[] = [];
  const restored: { id: string; name: string }[] = [];
  for (const skill of skills) {
    const sources = skill.provenance.sources;
    const pkg = skill.package;
    const loadability = pkg && pkg.files.length > 0 ? assessPackageLoadability(pkg) : LOADABLE;
    if (!sources.some((s) => s.skillMdSha256 != null)) {
      const platform = first(sources)?.platform ?? "?";
      if (gateExclude(skill, "no-skill-md", `no retrievable SKILL.md on any source (${platform})`, null, cfg, at)) {
        hidden.push(ledgerEntry(skill));
      }
    } else if (pkg && !loadability.loadable) {
      if (gateExclude(skill, "unloadable-package", loadability.reason, computePackageHash(pkg.files), cfg, at)) {
        hidden.push(ledgerEntry(skill));
      }
    } else if (skill.audit && isGateReason(skill.audit.reason.code)) {

      skill.audit = skill.audit.priorAudit ?? auditFromClassification(skill.classification, cfg);
      restored.push({ id: skill.id, name: skill.name });
    }
  }
  return { hidden, restored };
}

export interface OwnerOverride {
  verdict: "keep" | "tool" | "hybrid" | "exclude";
  at?: string;
  note?: string;
}

export type OwnerOverrides = ReadonlyMap<string, OwnerOverride>;

function isOverrideVerdict(v: unknown): v is OwnerOverride["verdict"] {
  return v === "keep" || v === "tool" || v === "hybrid" || v === "exclude";
}

export function parseOwnerOverrides(raw: unknown): Map<string, OwnerOverride> {
  const out = new Map<string, OwnerOverride>();
  if (!isRecord(raw) || !Array.isArray(raw.overrides)) return out;
  for (const o of raw.overrides) {
    if (!isRecord(o)) continue;
    const key = [o.id, o.url].find((k): k is string => typeof k === "string" && k !== "");
    if (key && isOverrideVerdict(o.verdict)) {
      out.set(key, {
        verdict: o.verdict,
        at: typeof o.at === "string" ? o.at : undefined,
        note: typeof o.note === "string" ? o.note : undefined,
      });
    }
  }
  return out;
}

export function loadOwnerOverrides(file = path.join(CURATION_DIR, "audit-overrides.json")): OwnerOverrides {
  if (!fs.existsSync(file)) return new Map();
  return parseOwnerOverrides(JSON.parse(fs.readFileSync(file, "utf8")) as unknown);
}

export function ownerOverrideFor(skill: CanonicalSkill, overrides: OwnerOverrides): OwnerOverride | null {
  for (const key of [skill.id, ...skill.provenance.sources.map((s) => s.url)]) {
    const o = overrides.get(key);
    if (o) return o;
  }
  return null;
}

export function feedbackNegatives(skills: CanonicalSkill[]): { name: string; description: string }[] {
  const out: { name: string; description: string }[] = [];
  for (const s of skills) {
    if (isSoftHidden(s) && s.audit && NEGATIVE_CODES.includes(s.audit.reason.code)) {
      out.push({ name: s.name, description: s.description });
    }
  }
  return out;
}

export function defectForReason(code: string): AuditDefect | undefined {
  switch (code) {
    case "core-missing": return "core-missing";
    case "aux-missing": return "aux-missing";
    case "watchlist-only": return "watchlist-only";
    case "non-investment": return "non-investment";
    default: return undefined;
  }
}

export function writeStageSummary(name: string, body: unknown, dir: string = runtimeDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(body, null, 2));
}

export function readStageSummary(name: string, since: string, dir: string = runtimeDir()): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    if (!isRecord(raw) || typeof raw.at !== "string" || Date.parse(raw.at) < Date.parse(since)) return null;
    return raw;
  } catch {
    return null;
  }
}

export interface AuditReportEntry extends AuditLedgerEntry {

  previous: AuditVerdict | null;
}

export interface AuditReport {
  ruleVersion: number | null;

  hidden: AuditReportEntry[];

  pendingReview: AuditReportEntry[];

  flipped: AuditReportEntry[];

  restored: { id: string; name: string }[];
}

function toReportEntry(value: unknown): AuditReportEntry | null {
  if (!isRecord(value)) return null;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const id = str(value.id);
  const name = str(value.name);
  const stage = str(value.stage);
  const verdict = str(value.verdict);
  const reason = str(value.reason);
  if (!id || !name || !stage || !verdict || !reason) return null;
  const previous = str(value.previous);
  return {
    id, name, reason, stage: stage as AuditStage, verdict: verdict as AuditVerdict,
    ruleVersion: typeof value.ruleVersion === "number" ? value.ruleVersion : 0,
    contentType: (str(value.contentType) ?? "knowledge") as ContentType,
    evidenceSource: (str(value.evidenceSource) ?? "none") as EvidenceSource,
    softHidden: value.softHidden === true, retryable: value.retryable === true,
    limits: Array.isArray(value.limits) ? value.limits.filter((l): l is string => typeof l === "string") : [],
    previous: previous ? (previous as AuditVerdict) : null,
  };
}

export function auditReport(auditSummary: Record<string, unknown> | null, gateSummary: Record<string, unknown> | null): AuditReport {
  const rows = (summary: Record<string, unknown> | null, key: string): AuditReportEntry[] => {
    const list: unknown = summary?.[key];
    if (!Array.isArray(list)) return [];
    return list.flatMap((v) => { const e = toReportEntry(v); return e ? [e] : []; });
  };
  const decisions = rows(auditSummary, "decisions");
  const wasIncluded = (e: AuditReportEntry): boolean => e.previous !== null && hasIncludedVerdict(e.previous);
  return {
    ruleVersion: typeof auditSummary?.ruleVersion === "number" ? auditSummary.ruleVersion : null,
    hidden: [...decisions.filter((d) => d.softHidden), ...rows(gateSummary, "hidden")],
    pendingReview: decisions.filter((d) => d.stage === "pending-review"),
    flipped: decisions.filter((d) => hasIncludedVerdict(d.verdict) && !wasIncluded(d)),
    restored: rows(gateSummary, "restored").map((e) => ({ id: e.id, name: e.name })),
  };
}

export function auditDelta(before: CanonicalSkill[], after: CanonicalSkill[]): AuditReport {
  const start = new Map(before.map((s) => [s.id, s.audit ? ledgerEntry(s) : null]));
  const hidden: AuditReportEntry[] = [];
  const pendingReview: AuditReportEntry[] = [];
  const flipped: AuditReportEntry[] = [];
  const restored: { id: string; name: string }[] = [];
  for (const skill of after) {
    const was = start.get(skill.id) ?? null;
    const wasHidden = was?.softHidden === true;
    const a = skill.audit;
    if (!a) {
      if (wasHidden) restored.push({ id: skill.id, name: skill.name });
      continue;
    }
    const now: AuditReportEntry = { ...ledgerEntry(skill), previous: was?.verdict ?? null };
    if (a.softHidden && !wasHidden) hidden.push(now);
    if (!a.softHidden && wasHidden) restored.push({ id: now.id, name: now.name });
    if (a.stage === "pending-review" && was?.stage !== "pending-review") pendingReview.push(now);

    const wasIncluded = was !== null && hasIncludedVerdict(was.verdict);
    const screenedOut = skill.classification?.isInvestment === false;
    if (hasIncludedVerdict(a.verdict) && !wasIncluded && (was !== null || screenedOut)) flipped.push(now);
  }
  return { ruleVersion: null, hidden, pendingReview, flipped, restored };
}

export function mergeReports(reported: AuditReport, observed: AuditReport): AuditReport {
  const complete = <T extends { id: string }>(mine: T[], extra: T[]): T[] => {
    const listed = new Set(mine.map((e) => e.id));
    return [...mine, ...extra.filter((e) => !listed.has(e.id))];
  };
  return {
    ruleVersion: reported.ruleVersion ?? observed.ruleVersion,
    hidden: complete(reported.hidden, observed.hidden),
    pendingReview: complete(reported.pendingReview, observed.pendingReview),
    flipped: complete(reported.flipped, observed.flipped),
    restored: complete(reported.restored, observed.restored),
  };
}
