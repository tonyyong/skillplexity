import * as crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  auditInterfaceCatalogDb,
  diffInterfacesState,
  snapshotInterfacesState,
  type InterfaceAccessTier,
  type InterfaceAuthType,
  type InterfaceStateDelta,
  type InterfaceVerificationStatus,
} from "./interface-catalog.js";
import {
  pinnedGetRequest,
  resolveSafePublicTargetResult,
  type SafeTargetResolution,
} from "./interface-discovery.js";
import { parseStringArray } from "./schema-v4.js";

export type InterfaceProbeErrorClass =
  | "ok_live_json"
  | "ok_auth_gate_401"
  | "ok_method_not_allowed_405"
  | "ok_html_docs"
  | "waf_403"
  | "rate_limit_429"
  | "timeout_5xx"
  | "tls_err"
  | "network_err"
  | "not_found_404_410"
  | "nxdomain"
  | "ssrf_blocked"
  | "no_url";

export interface InterfaceCheckLogRow {
  checked_at: string;
  probe_url: string;
  probe_key?: string;
  error_class: string;
  applied_status: string;
}

export interface InterfaceProbeOutcome {
  probeUrl: string;
  isBaseHostProbe: boolean;
  httpCode: number | null;
  latencyMs: number;
  errorClass: InterfaceProbeErrorClass;
  note: string;
}

export interface VerifiableInterfaceRow {
  interface_id: string;
  access_tier: InterfaceAccessTier;
  auth_type: InterfaceAuthType;
  verification_status: InterfaceVerificationStatus;
  docs_url: string;
  base_hosts: string;
  linked_skill_count: number;
  last_verified_at: string | null;
}

export interface InterfaceVerifyChange {
  interfaceId: string;
  prevStatus: InterfaceVerificationStatus;
  nextStatus: InterfaceVerificationStatus;
  errorClass: InterfaceProbeErrorClass;
  httpCode: number | null;
  direction: "upgraded" | "downgraded" | "deprecated";
}

export interface InterfaceVerifyReport {
  checked: number;
  skippedFresh: number;
  dryRun: boolean;
  countsByClass: Record<string, number>;
  upgraded: InterfaceVerifyChange[];
  downgraded: InterfaceVerifyChange[];
  deprecated: InterfaceVerifyChange[];
  pendingDeleteCandidates: string[];
  prunedIds: string[];
  delta: InterfaceStateDelta | null;
}

export interface VerifyInterfacesDeps {
  resolveTarget?: (rawUrl: string) => Promise<SafeTargetResolution>;
  request?: typeof pinnedGetRequest;
  now?: () => Date;
}

export interface VerifyInterfacesOptions {
  dryRun?: boolean;
  limit?: number;
  staleDays?: number;
  concurrency?: number;
  timeoutMs?: number;
  allowSameDay?: boolean;
  pruneConfirmed?: boolean;
  deps?: VerifyInterfacesDeps;
}

const DEFAULT_STALE_DAYS = 7;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_PROBE_BODY_BYTES = 16 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;
const DOWNGRADE_FAILURE_STREAK = 2;
const DEPRECATE_STRONG_DEAD_STREAK = 4;

const SUCCESS_CLASSES = new Set<InterfaceProbeErrorClass>([
  "ok_live_json",
  "ok_auth_gate_401",
  "ok_method_not_allowed_405",
  "ok_html_docs",
]);

const FAILURE_CLASSES = new Set<InterfaceProbeErrorClass>([
  "timeout_5xx",
  "tls_err",
  "network_err",
  "not_found_404_410",
  "nxdomain",
]);

const STRONG_DEAD_CLASSES = new Set<InterfaceProbeErrorClass>(["not_found_404_410", "nxdomain"]);

const CLASS_PRIORITY: Record<InterfaceProbeErrorClass, number> = {
  ok_live_json: 13,
  ok_auth_gate_401: 12,
  ok_method_not_allowed_405: 11,
  ok_html_docs: 10,
  waf_403: 9,
  rate_limit_429: 8,
  timeout_5xx: 7,
  tls_err: 6,
  network_err: 5,
  not_found_404_410: 4,
  nxdomain: 3,
  ssrf_blocked: 2,
  no_url: 1,
};

const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function ensureInterfaceCheckLogsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS interface_check_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      interface_id TEXT NOT NULL,
      checked_at TEXT NOT NULL,
      probe_url TEXT NOT NULL,
      probe_key TEXT NOT NULL DEFAULT '',
      prev_status TEXT NOT NULL,
      http_code INTEGER,
      latency_ms INTEGER NOT NULL,
      error_class TEXT NOT NULL,
      applied_status TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_interface_check_logs_iface_time
      ON interface_check_logs(interface_id, checked_at DESC, id DESC);
  `);
  const cols = new Set(
    (db.prepare("PRAGMA table_info(interface_check_logs)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!cols.has("probe_key")) {
    db.exec("ALTER TABLE interface_check_logs ADD COLUMN probe_key TEXT NOT NULL DEFAULT ''");
  }
}

export function computeInterfaceProbeKey(probeUrls: readonly string[]): string {
  if (probeUrls.length === 0) return "";
  return crypto.createHash("sha256").update(probeUrls.join("|")).digest("hex").slice(0, 16);
}

export function sanitizeProbeUrlForLog(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.href;
  } catch {
    return "";
  }
}

export function buildInterfaceProbeUrls(row: Pick<VerifiableInterfaceRow, "docs_url" | "base_hosts">): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "https:" && u.protocol !== "http:") return;
      if (u.username || u.password) return;
      if (!seen.has(u.href)) {
        seen.add(u.href);
        urls.push(u.href);
      }
    } catch {
      return;
    }
  };

  add(row.docs_url);
  for (const host of parseStringArray(row.base_hosts)) {
    const clean = host.trim().toLowerCase().replace(/^https?:\/\//i, "").split("/")[0] ?? "";
    if (!VALID_HOST_RE.test(clean)) continue;
    add(`https://${clean}/`);
    if (urls.length >= 3) break;
  }
  return urls.slice(0, 3);
}

function extractMediaType(contentType: string): string {
  return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isErrorOnlyJsonPayload(body: string, mediaType: string, truncated: boolean): boolean {
  if (mediaType !== "application/json") return false;
  if (truncated) {
    const lead = body.trimStart();
    if (!lead.startsWith("{") && !lead.startsWith("[")) return true;
    if (/^\{\s*"(?:success"\s*:\s*false|error"\s*:|status"\s*:\s*"error")/i.test(lead)) return true;
    return false;
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) return true;
    if (rec.success === false) return true;
    if (keys.length <= 3 && ("error" in rec || rec.status === "error")) return true;
    return false;
  } catch {
    return true;
  }
}

export function classifyHttpProbeResult(
  status: number,
  contentType: string,
  bodyLength: number,
  bodySample = "",
  bodyTruncated = false,
  opts: { isBaseHostProbe?: boolean; allowHeader?: string | null } = {},
): InterfaceProbeErrorClass {
  const mediaType = extractMediaType(contentType);
  if (status === 401 || status === 407) return "ok_auth_gate_401";
  if (status === 405) {
    const allowsPost = (opts.allowHeader ?? "")
      .split(",")
      .some((token) => token.trim().toUpperCase() === "POST");
    if (opts.isBaseHostProbe === true && allowsPost) {
      return "ok_method_not_allowed_405";
    }
    return "network_err";
  }
  if (status === 403) return "waf_403";
  if (status === 429) return "rate_limit_429";
  if (status === 404 || status === 410) return "not_found_404_410";
  if (status >= 500 || status === 408) return "timeout_5xx";
  if (status >= 200 && status < 300) {
    if (
      (mediaType === "application/json" || mediaType === "application/xml" || mediaType === "text/csv") &&
      bodyLength > 0
    ) {
      if (bodySample && isErrorOnlyJsonPayload(bodySample, mediaType, bodyTruncated)) {
        return "network_err";
      }
      return "ok_live_json";
    }
    if (bodyLength > 0) return "ok_html_docs";
    return "timeout_5xx";
  }
  return "network_err";
}

function classifyNetworkFailure(err: unknown): InterfaceProbeErrorClass {
  const rec = (err && typeof err === "object" ? err : {}) as { code?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.toUpperCase() : "";
  const msg = typeof rec.message === "string" ? rec.message.toLowerCase() : "";
  if (code === "ENOTFOUND" || code === "ENODATA") return "nxdomain";
  if (code.startsWith("ERR_TLS") || code.startsWith("CERT_") || code.includes("UNABLE_TO_VERIFY")) {
    return "tls_err";
  }
  if (msg.includes("timeout") || code === "ETIMEDOUT" || code === "ECONNABORTED") {
    return "timeout_5xx";
  }
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "EPIPE") {
    return "network_err";
  }
  return "network_err";
}

function stepDownStatus(status: InterfaceVerificationStatus): InterfaceVerificationStatus {
  if (status === "l3_live_verified") return "l2_endpoint_reachable";
  if (status === "l2_endpoint_reachable") return "l1_docs_reachable";
  if (status === "l1_docs_reachable") return "l0_unreachable";
  return status;
}

export function getVerificationCeiling(
  accessTier: InterfaceAccessTier,
  authType: InterfaceAuthType,
): InterfaceVerificationStatus {
  if (accessTier === "free" && (authType === "none" || authType === "user_agent_header")) {
    return "l3_live_verified";
  }
  return "l2_endpoint_reachable";
}

function dedupeRecentLogsByDay(
  recentLogs: readonly InterfaceCheckLogRow[],
  allowSameDay: boolean,
): InterfaceCheckLogRow[] {
  if (allowSameDay) return [...recentLogs];
  const seenDays = new Set<string>();
  const out: InterfaceCheckLogRow[] = [];
  for (const row of recentLogs) {
    const day = row.checked_at.slice(0, 10);
    if (seenDays.has(day)) continue;
    seenDays.add(day);
    out.push(row);
  }
  return out;
}

export function computeNextVerificationStatus(input: {
  prevStatus: InterfaceVerificationStatus;
  accessTier: InterfaceAccessTier;
  authType: InterfaceAuthType;
  probeClass: InterfaceProbeErrorClass;
  checkedAt: string;
  recentLogs: readonly InterfaceCheckLogRow[];
  isBaseHostProbe?: boolean;
  allowSameDay?: boolean;
}): {
  nextStatus: InterfaceVerificationStatus;
  updateLastVerified: boolean;
  note: string;
} {
  const { prevStatus, accessTier, authType, probeClass, checkedAt } = input;
  const ceiling = getVerificationCeiling(accessTier, authType);
  const allowLivePromote = input.isBaseHostProbe !== false;

  if (SUCCESS_CLASSES.has(probeClass)) {
    let target: InterfaceVerificationStatus = prevStatus;
    if (probeClass === "ok_live_json") {
      if (allowLivePromote && ceiling === "l3_live_verified") {
        if (prevStatus !== "l3_live_verified") target = "l3_live_verified";
      } else if (prevStatus === "l0_unreachable" || prevStatus === "l1_docs_reachable" || prevStatus === "deprecated") {
        target = "l2_endpoint_reachable";
      }
    } else if (probeClass === "ok_auth_gate_401") {
      if (prevStatus === "l0_unreachable" || prevStatus === "l1_docs_reachable" || prevStatus === "deprecated") {
        target = "l2_endpoint_reachable";
      }
    } else if (probeClass === "ok_method_not_allowed_405" && allowLivePromote) {
      if (prevStatus === "l0_unreachable" || prevStatus === "l1_docs_reachable" || prevStatus === "deprecated") {
        target = "l2_endpoint_reachable";
      }
    } else if (probeClass === "ok_html_docs") {
      if (prevStatus === "l0_unreachable" || prevStatus === "deprecated") {
        target = "l1_docs_reachable";
      }
    }
    if (target === "l3_live_verified" && ceiling !== "l3_live_verified") {
      target = "l2_endpoint_reachable";
    }
    return {
      nextStatus: target,
      updateLastVerified: true,
      note: target !== prevStatus ? `upgrade:${probeClass}` : `ok:${probeClass}`,
    };
  }

  if (!FAILURE_CLASSES.has(probeClass)) {
    return {
      nextStatus: prevStatus,
      updateLastVerified: false,
      note: `hold:${probeClass}`,
    };
  }

  const todayUtc = checkedAt.slice(0, 10);
  const alreadyFailedToday =
    !input.allowSameDay &&
    input.recentLogs.some(
      (l) => l.checked_at.slice(0, 10) === todayUtc && FAILURE_CLASSES.has(l.error_class as InterfaceProbeErrorClass),
    );
  if (alreadyFailedToday) {
    return {
      nextStatus: prevStatus,
      updateLastVerified: false,
      note: "same_day_hold",
    };
  }

  const combined = dedupeRecentLogsByDay(
    [{ checked_at: checkedAt, probe_url: "", error_class: probeClass, applied_status: prevStatus }, ...input.recentLogs],
    Boolean(input.allowSameDay),
  );

  let strongDeadStreak = 0;
  for (const row of combined) {
    if (STRONG_DEAD_CLASSES.has(row.error_class as InterfaceProbeErrorClass)) strongDeadStreak += 1;
    else break;
  }

  let failureStreak = 0;
  for (const row of combined) {
    if (FAILURE_CLASSES.has(row.error_class as InterfaceProbeErrorClass)) failureStreak += 1;
    else break;
  }

  if (strongDeadStreak >= DEPRECATE_STRONG_DEAD_STREAK) {
    return {
      nextStatus: "deprecated",
      updateLastVerified: false,
      note: `strong_dead_streak:${strongDeadStreak}`,
    };
  }
  if (failureStreak >= DOWNGRADE_FAILURE_STREAK && prevStatus !== "deprecated") {
    const stepped = stepDownStatus(prevStatus);
    return {
      nextStatus: stepped,
      updateLastVerified: false,
      note: `failure_streak:${failureStreak}`,
    };
  }
  return {
    nextStatus: prevStatus,
    updateLastVerified: false,
    note: `pending_streak:${failureStreak}`,
  };
}

async function probeSingleUrl(
  initialUrl: string,
  baseHostSet: ReadonlySet<string>,
  timeoutMs: number,
  deps: VerifyInterfacesDeps,
): Promise<InterfaceProbeOutcome> {
  const resolveTarget = deps.resolveTarget ?? resolveSafePublicTargetResult;
  const request = deps.request ?? pinnedGetRequest;
  const start = Date.now();
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= DEFAULT_MAX_REDIRECTS; hop += 1) {
    const resolution = await resolveTarget(currentUrl);
    if (!resolution.ok) {
      const errClass: InterfaceProbeErrorClass =
        resolution.reason === "nxdomain"
          ? "nxdomain"
          : resolution.reason === "dns_temp_err"
            ? "timeout_5xx"
            : "ssrf_blocked";
      return {
        probeUrl: sanitizeProbeUrlForLog(currentUrl),
        isBaseHostProbe: false,
        httpCode: null,
        latencyMs: Date.now() - start,
        errorClass: errClass,
        note: resolution.reason,
      };
    }

    const safeUrl = sanitizeProbeUrlForLog(resolution.target.url.href);
    const isBaseHostProbe = baseHostSet.has(resolution.target.url.hostname.toLowerCase());
    let res: Awaited<ReturnType<typeof pinnedGetRequest>>;
    try {
      res = await request(resolution.target, {
        timeoutMs,
        maxBodyBytes: DEFAULT_MAX_PROBE_BODY_BYTES,
      });
    } catch (err) {
      const errClass = classifyNetworkFailure(err);
      return {
        probeUrl: safeUrl,
        isBaseHostProbe,
        httpCode: null,
        latencyMs: Date.now() - start,
        errorClass: errClass,
        note: errClass,
      };
    }

    if (res.status >= 300 && res.status < 400) {
      if (!res.location || hop === DEFAULT_MAX_REDIRECTS) {
        return {
          probeUrl: safeUrl,
          isBaseHostProbe,
          httpCode: res.status,
          latencyMs: Date.now() - start,
          errorClass: "network_err",
          note: "redirect_limit",
        };
      }
      try {
        currentUrl = new URL(res.location, resolution.target.url.href).href;
      } catch {
        return {
          probeUrl: safeUrl,
          isBaseHostProbe,
          httpCode: res.status,
          latencyMs: Date.now() - start,
          errorClass: "network_err",
          note: "bad_redirect",
        };
      }
      continue;
    }

    const errClass = classifyHttpProbeResult(
      res.status,
      res.contentType,
      res.body.length,
      res.body,
      Boolean(res.truncated),
      { isBaseHostProbe, allowHeader: res.allow },
    );
    return {
      probeUrl: safeUrl,
      isBaseHostProbe,
      httpCode: res.status,
      latencyMs: Date.now() - start,
      errorClass: errClass,
      note: `http_${res.status}`,
    };
  }

  return {
    probeUrl: sanitizeProbeUrlForLog(initialUrl),
    isBaseHostProbe: false,
    httpCode: null,
    latencyMs: Date.now() - start,
    errorClass: "network_err",
    note: "redirect_limit",
  };
}

export async function probeInterfaceUrls(
  urls: readonly string[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deps: VerifyInterfacesDeps = {},
  baseHosts: readonly string[] = [],
): Promise<InterfaceProbeOutcome> {
  if (urls.length === 0) {
    return {
      probeUrl: "",
      isBaseHostProbe: false,
      httpCode: null,
      latencyMs: 0,
      errorClass: "no_url",
      note: "no_probe_url",
    };
  }

  const baseHostSet = new Set(baseHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
  let best: InterfaceProbeOutcome | null = null;
  for (const url of urls) {
    const out = await probeSingleUrl(url, baseHostSet, timeoutMs, deps);
    if (!best || CLASS_PRIORITY[out.errorClass] > CLASS_PRIORITY[best.errorClass]) {
      best = out;
    }
    if (out.errorClass === "ok_live_json" || out.errorClass === "ok_auth_gate_401") {
      return out;
    }
  }
  return (
    best ?? {
      probeUrl: "",
      isBaseHostProbe: false,
      httpCode: null,
      latencyMs: 0,
      errorClass: "no_url",
      note: "no_probe_url",
    }
  );
}

function getRecentLogs(
  db: DatabaseSync,
  interfaceId: string,
  hasProbeKeyCol: boolean,
): InterfaceCheckLogRow[] {
  const probeKeyExpr = hasProbeKeyCol ? "probe_key" : "'' AS probe_key";
  return db
    .prepare(
      `SELECT checked_at, probe_url, ${probeKeyExpr}, error_class, applied_status
       FROM interface_check_logs
       WHERE interface_id = ?
       ORDER BY checked_at DESC, id DESC
       LIMIT 32`,
    )
    .all(interfaceId) as unknown as InterfaceCheckLogRow[];
}

function filterLogsMatchingProbeKey(
  logs: readonly InterfaceCheckLogRow[],
  currentProbeKey: string,
): InterfaceCheckLogRow[] {
  if (!currentProbeKey) return [];
  return logs.filter((l) => l.probe_key === currentProbeKey);
}

function isConfirmedStrongDead(
  logs: readonly InterfaceCheckLogRow[],
  currentProbeKey: string,
  allowSameDay: boolean,
): boolean {
  const matching = filterLogsMatchingProbeKey(logs, currentProbeKey);
  const deduped = dedupeRecentLogsByDay(matching, allowSameDay);
  if (deduped.length < DEPRECATE_STRONG_DEAD_STREAK) return false;
  return deduped
    .slice(0, DEPRECATE_STRONG_DEAD_STREAK)
    .every((l) => STRONG_DEAD_CLASSES.has(l.error_class as InterfaceProbeErrorClass));
}

export async function verifyInterfacesInDb(
  db: DatabaseSync,
  opts: VerifyInterfacesOptions = {},
): Promise<InterfaceVerifyReport> {
  const dryRun = Boolean(opts.dryRun);
  const staleDays = Math.max(0, opts.staleDays ?? DEFAULT_STALE_DAYS);
  const concurrency = Math.max(1, Math.min(24, opts.concurrency ?? DEFAULT_CONCURRENCY));
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const allowSameDay = Boolean(opts.allowSameDay);
  const deps = opts.deps ?? {};
  const now = (deps.now ?? (() => new Date()))();
  const checkedAt = now.toISOString();
  const staleCutoffMs = now.getTime() - staleDays * 86_400_000;

  if (!dryRun) {
    ensureInterfaceCheckLogsTable(db);
  }
  const hasLogsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'interface_check_logs'").get(),
  );
  const hasProbeKeyCol =
    hasLogsTable &&
    (db.prepare("PRAGMA table_info(interface_check_logs)").all() as { name: string }[]).some(
      (c) => c.name === "probe_key",
    );

  const beforeState = snapshotInterfacesState(db);
  const allRows = db
    .prepare(
      `SELECT interface_id, access_tier, auth_type, verification_status, docs_url, base_hosts, linked_skill_count, last_verified_at
       FROM interfaces
       ORDER BY interface_id ASC`,
    )
    .all() as unknown as VerifiableInterfaceRow[];

  const lastLogCheckStmt = hasLogsTable
    ? db.prepare("SELECT checked_at FROM interface_check_logs WHERE interface_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1")
    : null;

  const toCheck: VerifiableInterfaceRow[] = [];
  let skippedFresh = 0;
  for (const row of allRows) {
    if (staleDays > 0) {
      const logRow = lastLogCheckStmt?.get(row.interface_id) as { checked_at: string } | undefined;
      const latestCheck = logRow?.checked_at ?? row.last_verified_at ?? "";
      const parsedMs = latestCheck ? Date.parse(latestCheck) : NaN;
      if (Number.isFinite(parsedMs) && parsedMs > staleCutoffMs) {
        skippedFresh += 1;
        continue;
      }
    }
    toCheck.push(row);
    if (opts.limit && opts.limit > 0 && toCheck.length >= opts.limit) break;
  }

  const results = Array.from<{ row: VerifiableInterfaceRow; outcome: InterfaceProbeOutcome } | undefined>({
    length: toCheck.length,
  });
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, toCheck.length) }, async () => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= toCheck.length) return;
      const row = toCheck[idx];
      const urls = buildInterfaceProbeUrls(row);
      const baseHosts = parseStringArray(row.base_hosts);
      const outcome = await probeInterfaceUrls(urls, timeoutMs, deps, baseHosts);
      results[idx] = { row, outcome };
    }
  });
  await Promise.all(workers);
  const completedResults = results.filter(
    (x): x is { row: VerifiableInterfaceRow; outcome: InterfaceProbeOutcome } => x !== undefined,
  );

  const report: InterfaceVerifyReport = {
    checked: completedResults.length,
    skippedFresh,
    dryRun,
    countsByClass: {},
    upgraded: [],
    downgraded: [],
    deprecated: [],
    pendingDeleteCandidates: [],
    prunedIds: [],
    delta: null,
  };

  const insertLogStmt = !dryRun
    ? db.prepare(
        `INSERT INTO interface_check_logs (
          interface_id, checked_at, probe_url, probe_key, prev_status, http_code, latency_ms, error_class, applied_status, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
    : null;
  const updateStatusStmt = !dryRun
    ? db.prepare("UPDATE interfaces SET verification_status = ?, last_verified_at = ? WHERE interface_id = ?")
    : null;
  const updateVerifiedAtStmt = !dryRun
    ? db.prepare("UPDATE interfaces SET last_verified_at = ? WHERE interface_id = ?")
    : null;

  const selectLiveRowStmt = !dryRun
    ? db.prepare(
        `SELECT interface_id, access_tier, auth_type, verification_status, docs_url, base_hosts, linked_skill_count, last_verified_at
         FROM interfaces WHERE interface_id = ?`,
      )
    : null;
  const countActualLinksStmt = db.prepare(
    "SELECT COUNT(*) c FROM object_version_interfaces WHERE interface_id = ?",
  );
  const checkedIds = new Set<string>();

  const currentStrongDeadIds = new Set<string>();

  if (!dryRun) db.exec("BEGIN");
  try {
    for (const item of completedResults) {
      const { outcome } = item;
      const liveRow = selectLiveRowStmt
        ? (selectLiveRowStmt.get(item.row.interface_id) as unknown as VerifiableInterfaceRow | undefined)
        : item.row;
      if (!liveRow) continue;
      const initialProbeUrls = buildInterfaceProbeUrls(item.row);
      const liveProbeUrls = buildInterfaceProbeUrls(liveRow);
      if (initialProbeUrls.join("|") !== liveProbeUrls.join("|")) continue;
      const currentProbeKey = computeInterfaceProbeKey(liveProbeUrls);

      checkedIds.add(liveRow.interface_id);
      if (STRONG_DEAD_CLASSES.has(outcome.errorClass)) {
        currentStrongDeadIds.add(liveRow.interface_id);
      }
      report.countsByClass[outcome.errorClass] = (report.countsByClass[outcome.errorClass] ?? 0) + 1;
      const rawLogs = hasLogsTable ? getRecentLogs(db, liveRow.interface_id, hasProbeKeyCol) : [];
      const matchingLogs = filterLogsMatchingProbeKey(rawLogs, currentProbeKey);
      const decision = computeNextVerificationStatus({
        prevStatus: liveRow.verification_status,
        accessTier: liveRow.access_tier,
        authType: liveRow.auth_type,
        probeClass: outcome.errorClass,
        checkedAt,
        recentLogs: matchingLogs,
        isBaseHostProbe: outcome.isBaseHostProbe,
        allowSameDay,
      });

      if (decision.nextStatus !== liveRow.verification_status) {
        const change: InterfaceVerifyChange = {
          interfaceId: liveRow.interface_id,
          prevStatus: liveRow.verification_status,
          nextStatus: decision.nextStatus,
          errorClass: outcome.errorClass,
          httpCode: outcome.httpCode,
          direction:
            decision.nextStatus === "deprecated"
              ? "deprecated"
              : SUCCESS_CLASSES.has(outcome.errorClass)
                ? "upgraded"
                : "downgraded",
        };
        if (change.direction === "upgraded") report.upgraded.push(change);
        else if (change.direction === "deprecated") report.deprecated.push(change);
        else report.downgraded.push(change);
      }

      if (!dryRun) {
        if (decision.nextStatus !== liveRow.verification_status) {
          updateStatusStmt?.run(
            decision.nextStatus,
            decision.updateLastVerified ? checkedAt : (liveRow.last_verified_at ?? checkedAt),
            liveRow.interface_id,
          );
        } else if (decision.updateLastVerified) {
          updateVerifiedAtStmt?.run(checkedAt, liveRow.interface_id);
        }
        insertLogStmt?.run(
          liveRow.interface_id,
          checkedAt,
          sanitizeProbeUrlForLog(outcome.probeUrl),
          currentProbeKey,
          liveRow.verification_status,
          outcome.httpCode,
          outcome.latencyMs,
          outcome.errorClass,
          decision.nextStatus,
          decision.note,
        );
      }
    }

    if (hasLogsTable) {
      const deprecatedRows = db
        .prepare(
          "SELECT interface_id, docs_url, base_hosts, linked_skill_count FROM interfaces WHERE verification_status = 'deprecated'",
        )
        .all() as { interface_id: string; docs_url: string; base_hosts: string; linked_skill_count: number }[];
      const delIfaceStmt = !dryRun && opts.pruneConfirmed
        ? db.prepare("DELETE FROM interfaces WHERE interface_id = ?")
        : null;
      for (const dep of deprecatedRows) {
        const logs = getRecentLogs(db, dep.interface_id, hasProbeKeyCol);
        const currentProbeKey = computeInterfaceProbeKey(buildInterfaceProbeUrls(dep));
        if (!isConfirmedStrongDead(logs, currentProbeKey, allowSameDay)) continue;
        report.pendingDeleteCandidates.push(dep.interface_id);
        if (delIfaceStmt && checkedIds.has(dep.interface_id) && currentStrongDeadIds.has(dep.interface_id)) {
          const actualLinks = (countActualLinksStmt.get(dep.interface_id) as { c: number }).c;
          if (actualLinks === 0 && dep.linked_skill_count === 0) {
            delIfaceStmt.run(dep.interface_id);
            report.prunedIds.push(dep.interface_id);
          }
        }
      }
    }

    if (!dryRun) {
      const errors = auditInterfaceCatalogDb(db).filter((c) => c.severity === "error" && c.count > 0);
      if (errors.length > 0) {
        throw new Error(`interface_verify_audit_failed:${errors.map((e) => `${e.id}=${e.count}`).join(",")}`);
      }
      db.exec("COMMIT");
      const afterState = snapshotInterfacesState(db);
      report.delta = diffInterfacesState(beforeState, afterState);
    }
  } catch (err) {
    if (!dryRun) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
    }
    throw err;
  }

  return report;
}
