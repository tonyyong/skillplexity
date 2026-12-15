import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";

const RUNTIME_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), "../../data/runtime");

const STATE_FILE = path.join(RUNTIME_DIR, "crawl-state.json");

export type RunKind = "discovery" | "refresh";

export interface SourceRun {
  lastDiscovery: string | null;
  lastRefresh: string | null;
  count: number;
}
export interface CrawlState {
  version: number;
  sources: Record<string, SourceRun>;
}

export function loadCrawlState(filePath = STATE_FILE): CrawlState {
  if (!fs.existsSync(filePath)) return { version: 1, sources: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<CrawlState>;
    return { version: raw.version ?? 1, sources: raw.sources ?? {} };
  } catch {
    return { version: 1, sources: {} };
  }
}

export function saveCrawlState(state: CrawlState, filePath = STATE_FILE): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2));
}

export function recordRun(state: CrawlState, source: string, kind: RunKind, count: number): CrawlState {
  const now = new Date().toISOString();
  const prev = state.sources[source] ?? { lastDiscovery: null, lastRefresh: null, count: 0 };
  const next: SourceRun = {
    lastDiscovery: kind === "discovery" ? now : prev.lastDiscovery,
    lastRefresh: kind === "refresh" ? now : prev.lastRefresh,
    count,
  };
  return { version: state.version, sources: { ...state.sources, [source]: next } };
}

const STATUS_FILE = path.join(RUNTIME_DIR, "pipeline-status.json");

export type StageName =
  | "crawl-skillhub"
  | "crawl-clawhub"
  | "crawl-skillsmp"
  | "crawl-investment"
  | "crawl-modelscope"
  | "crawl-skillssh"
  | "crawl-agentskill"
  | "refresh-metadata"
  | "backfill-packages"
  | "scan-access";

export type StageStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface StageError {
  at: string;
  code: string;
  msg: string;
}

export interface StageRun {
  status: StageStatus;
  startedAt: string | null;
  updatedAt: string | null;
  lastHeartbeat: string | null;
  processed: number;
  total: number | null;
  errors: StageError[];
  rateLimitHits: number;
  exitCode: number | null;
}

export interface PipelineStatus {
  runId: string;
  startedAt: string;
  updatedAt: string;
  stages: Partial<Record<StageName, StageRun>>;
}

function emptyStage(): StageRun {
  return { status: "pending", startedAt: null, updatedAt: null, lastHeartbeat: null, processed: 0, total: null, errors: [], rateLimitHits: 0, exitCode: null };
}

export function loadPipelineStatus(): PipelineStatus | null {
  if (!fs.existsSync(STATUS_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, "utf-8")) as PipelineStatus;
  } catch {
    return null;
  }
}

export function savePipelineStatus(status: PipelineStatus): void {
  fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
  status.updatedAt = new Date().toISOString();
  const tmp = `${STATUS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
  fs.renameSync(tmp, STATUS_FILE);
}

export function newPipelineStatus(stages: StageName[]): PipelineStatus {
  const now = new Date().toISOString();
  const s: PipelineStatus["stages"] = {};
  for (const name of stages) s[name] = emptyStage();
  return { runId: `run-${now.replace(/[:.]/g, "")}`, startedAt: now, updatedAt: now, stages: s };
}

function nowIso(): string { return new Date().toISOString(); }

export function stageStart(status: PipelineStatus, name: StageName, total: number | null = null): PipelineStatus {
  const sr = status.stages[name] ?? emptyStage();
  sr.status = "running";
  sr.startedAt = nowIso();
  sr.updatedAt = sr.startedAt;
  sr.lastHeartbeat = sr.startedAt;
  sr.total = total;
  status.stages[name] = sr;
  return status;
}

export function stageHeartbeat(status: PipelineStatus, name: StageName, processed?: number): PipelineStatus {
  const sr = status.stages[name] ?? emptyStage();
  sr.lastHeartbeat = nowIso();
  sr.updatedAt = sr.lastHeartbeat;
  if (typeof processed === "number") sr.processed = processed;
  status.stages[name] = sr;
  return status;
}

export function stageComplete(status: PipelineStatus, name: StageName, exitCode = 0, processed?: number): PipelineStatus {
  const sr = status.stages[name] ?? emptyStage();
  sr.status = exitCode === 0 ? "done" : "failed";
  sr.exitCode = exitCode;
  sr.updatedAt = nowIso();
  sr.lastHeartbeat = sr.updatedAt;
  if (typeof processed === "number") sr.processed = processed;
  status.stages[name] = sr;
  return status;
}

export function stageSkip(status: PipelineStatus, name: StageName, reason = ""): PipelineStatus {
  const sr = status.stages[name] ?? emptyStage();
  sr.status = "skipped";
  sr.updatedAt = nowIso();
  if (reason) sr.errors.push({ at: nowIso(), code: "skipped", msg: reason });
  status.stages[name] = sr;
  return status;
}

export function recordStageError(status: PipelineStatus, name: StageName, code: string, msg: string): PipelineStatus {
  const sr = status.stages[name] ?? emptyStage();
  sr.errors.push({ at: nowIso(), code, msg });
  sr.updatedAt = nowIso();
  status.stages[name] = sr;
  return status;
}

export function isStageStuck(sr: StageRun | undefined, stuckMs: number): boolean {
  if (!sr || sr.status !== "running" || !sr.lastHeartbeat) return false;
  return Date.now() - Date.parse(sr.lastHeartbeat) > stuckMs;
}
