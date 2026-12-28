import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { isIP } from "node:net";
import * as path from "node:path";

export type TelemetryChannel = "web" | "mcp" | "cli" | "api";

export type TelemetryClientFamily =
  | "skillplexity-cli"
  | "browser"
  | "mcp-client"
  | "curl"
  | "python"
  | "node"
  | "bot"
  | "other";

export type TelemetryEventName =
  | "page_entry"
  | "page_view"
  | "api_search"
  | "api_browse"
  | "api_interfaces"
  | "interface_view"
  | "skill_view"
  | "install_resolve"
  | "mcp_search"
  | "mcp_inspect_skills"
  | "mcp_search_interfaces"
  | "mcp_rpc"
  | "catalog_meta"
  | "copy_install"
  | "outbound_click"
  | "issue_report_open";

export interface TelemetryRecord {
  severity: "INFO";
  logType: "skillplexity_event";
  ts: string;
  event: TelemetryEventName;
  channel: TelemetryChannel;
  client: TelemetryClientFamily;
  clientVersion?: string;
  userAgent?: string;
  requestId?: string;
  traceTag?: string;
  mcpSessionHash?: string;
  mcpProtocolVersion?: string;
  refererHost?: string;
  status?: number;
  latencyMs?: number;
  responseTruncated?: boolean;
  [key: string]: unknown;
}

export interface TelemetryOptions {
  enabled?: boolean;
  logPath?: string;
  sink?: (record: TelemetryRecord) => void;
}

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const MULTILINE_CTRL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CLI_UA_PREFIX_RE = /^skillplexity-cli(?:\/([^\s]{1,48}))?/i;
const SEMVER_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,24})?(?:\+[0-9A-Za-z.-]{1,24})?$/;
const BOT_UA_RE =
  /\b(?:bot|crawler|spider|slurp|googlebot|bingbot|gptbot|claudebot|anthropic-ai|headlesschrome|lighthouse|uptime|monitor|checkly|pingdom)\b/i;
const CURL_UA_RE = /\b(?:curl|wget|httpie)\b/i;
const PYTHON_UA_RE = /\b(?:python-requests|python-httpx|python-urllib|aiohttp|python\/)\b/i;
const NODE_UA_RE = /\b(?:undici|node-fetch|axios|got\/|node)\b/i;
const POWERSHELL_UA_RE = /\bwindowspowershell\b/i;
const MCP_UA_RE = /\b(?:modelcontextprotocol|mcp|claude|codex|gemini(?:-?cli)?|cline|roo(?:-?code)?|cursor|windsurf|opencode|openclaw|antigravity|hermes|google-agent)\b/i;
const BROWSER_UA_RE = /\b(?:mozilla\/|chrome\/|safari\/|firefox\/|edg\/)\b/i;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const SAFE_PROVIDER_RE = /^[a-z0-9._-]{1,32}$/;
const SAFE_TRACE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_RESPONSE_TEXT_CHARS = 120_000;
export const MAX_LOG_LINE_BYTES = 180_000;
const MAX_QUEUED_LOG_BYTES = 4 * 1024 * 1024;
const MAX_STDOUT_BUFFER_BYTES = 4 * 1024 * 1024;
const RESERVED_RECORD_KEYS = new Set([
  "severity",
  "logType",
  "ts",
  "event",
  "channel",
  "client",
  "clientVersion",
  "userAgent",
  "requestId",
  "traceTag",
  "mcpSessionHash",
  "mcpProtocolVersion",
  "refererHost",
  "status",
  "latencyMs",
  "responseTruncated",
]);
const SENSITIVE_KEY_RE =
  /^(?:authorization|cookie|set-cookie|token|access_?token|refresh_?token|api_?key|x-api-key|secret|client_?secret|password|passwd|private_?key|session_?id|mcp-session-id)$/i;
const URL_USERINFO_RE = /(https?:\/\/)[^/?#\s@]+@/gi;
const URL_PARAM_RE = /([?&#])([^?&#=\s"'`<>]+)=([^&#\s"'`<>]+)/g;
const URL_SECRET_PARAM_KEY_RE =
  /^(?:token|key|api[_-]?key|secret|password|passwd|auth|access[_-]?token|refresh[_-]?token|session|session[_-]?id|sig|signature)$/i;
const FAIL_CLOSED_QUOTED_SRC = String.raw`(?:"(?:\\.|[^"\\\r\n])*(?:"|\\?(?=\r|\n|$))|'(?:\\.|[^'\\\r\n])*(?:'|\\?(?=\r|\n|$)))`;
const COOKIE_ITEM_SRC = String.raw`[A-Za-z0-9!#$%&'*+.^_\x60|~-]+=(?:${FAIL_CLOSED_QUOTED_SRC}|[^\s;,\r\n"'}\]]*)`;
const COOKIE_HEADER_RE = new RegExp(
  String.raw`\b(cookie|set-cookie)\s*:(?!\s*\[REDACTED\])\s*(?:${COOKIE_ITEM_SRC}(?:\s*;\s*(?:${COOKIE_ITEM_SRC}|[A-Za-z0-9._/-]+))*|[^\r\n"'}\]]+)`,
  "gi",
);
const AUTH_PARAM_SRC = String.raw`[A-Za-z0-9._-]+=(?:${FAIL_CLOSED_QUOTED_SRC}|[^\s;,\r\n"'}\]]*)`;
const AUTH_HEADER_RE = new RegExp(
  String.raw`\b(authorization)\s*:(?!\s*\[REDACTED\])\s*(?:(?:Bearer|Basic|Digest|Token|ApiKey|OAuth|AWS4-HMAC-SHA256)\s+(?:${AUTH_PARAM_SRC}(?:\s*,\s*${AUTH_PARAM_SRC})*|${FAIL_CLOSED_QUOTED_SRC}|[^\s,;'"}\]\r\n]+)|${FAIL_CLOSED_QUOTED_SRC}|[^\s,;'"}\]\r\n]+)`,
  "gi",
);
const QUOTED_SENSITIVE_KV_RE = new RegExp(
  String.raw`(["']?)\b(authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|private[_-]?key|session[_-]?id|token)\1\s*([:=])\s*${FAIL_CLOSED_QUOTED_SRC}`,
  "gi",
);
const AUTH_SCHEME_RE = /\b(Bearer|Basic)(?!\s+\[REDACTED\])\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KNOWN_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g;
const SENSITIVE_KV_RE =
  /\b(authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|client_?secret|token)\s*[:=](?!\s*\[REDACTED\])\s*[^\s,;'"}\]]+/gi;
const IPV4_CANDIDATE_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const BRACKETED_IPV6_RE = /\[([0-9a-fA-F:]+)\]/g;
const UNBRACKETED_IPV6_RE = /(?<![0-9a-fA-F:])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![0-9a-fA-F:])/g;

export function redactSensitiveText(text: string): string {
  return text
    .replace(URL_USERINFO_RE, "$1[REDACTED]@")
    .replace(URL_PARAM_RE, (full, sep: string, rawKey: string) => {
      let decoded = rawKey;
      try {
        decoded = decodeURIComponent(rawKey);
      } catch {
        decoded = rawKey;
      }
      return URL_SECRET_PARAM_KEY_RE.test(decoded) ? `${sep}${rawKey}=[REDACTED]` : full;
    })
    .replace(QUOTED_SENSITIVE_KV_RE, '$1$2$1$3"[REDACTED]"')
    .replace(COOKIE_HEADER_RE, "$1: [REDACTED]")
    .replace(AUTH_HEADER_RE, "$1: [REDACTED]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(KNOWN_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(SENSITIVE_KV_RE, "$1=[REDACTED]")
    .replace(IPV4_CANDIDATE_RE, (m) => (isIP(m) === 4 ? "[REDACTED_IP]" : m))
    .replace(BRACKETED_IPV6_RE, (m, inner: string) => (isIP(inner) === 6 ? "[[REDACTED_IP]]" : m))
    .replace(UNBRACKETED_IPV6_RE, (m) => (m.includes(":") && isIP(m) === 6 ? "[REDACTED_IP]" : m));
}

export function sanitizeLogStringWithFlag(
  value: unknown,
  maxLen: number,
): { text: string | undefined; truncated: boolean } {
  if (typeof value !== "string") return { text: undefined, truncated: false };
  const maxScanChars = Math.max(maxLen * 8, 4096);
  let scanInput = value;
  let preTruncated = false;
  if (scanInput.length > maxScanChars) {
    let scanEnd = maxScanChars;
    const scanCode = scanInput.charCodeAt(scanEnd - 1);
    if (scanCode >= 0xd800 && scanCode <= 0xdbff) scanEnd -= 1;
    scanInput = scanInput.slice(0, scanEnd);
    preTruncated = true;
  }
  const cleaned = redactSensitiveText(
    scanInput
      .replace(LONE_SURROGATE_RE, "")
      .replace(CTRL_CHARS_RE, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (!cleaned) return { text: undefined, truncated: false };
  if (cleaned.length <= maxLen) return { text: cleaned, truncated: preTruncated };
  let end = maxLen;
  const code = cleaned.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: cleaned.slice(0, end), truncated: true };
}

export function sanitizeLogString(value: unknown, maxLen: number): string | undefined {
  return sanitizeLogStringWithFlag(value, maxLen).text;
}

export function sanitizeMultilineLogString(value: unknown, maxLen: number): { text: string | undefined; truncated: boolean } {
  if (typeof value !== "string") return { text: undefined, truncated: false };
  const maxScanChars = maxLen + 8192;
  let scanInput = value;
  let preTruncated = false;
  if (scanInput.length > maxScanChars) {
    let scanEnd = maxScanChars;
    const scanCode = scanInput.charCodeAt(scanEnd - 1);
    if (scanCode >= 0xd800 && scanCode <= 0xdbff) scanEnd -= 1;
    scanInput = scanInput.slice(0, scanEnd);
    preTruncated = true;
  }
  const cleaned = redactSensitiveText(
    scanInput
      .replace(LONE_SURROGATE_RE, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(MULTILINE_CTRL_CHARS_RE, " ")
      .trim(),
  );
  if (!cleaned) return { text: undefined, truncated: false };
  if (cleaned.length <= maxLen) return { text: cleaned, truncated: preTruncated };
  let end = maxLen;
  const code = cleaned.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: cleaned.slice(0, end), truncated: true };
}

function sanitizeLogValue(
  value: unknown,
  key = "",
  depth = 0,
  state: { truncated: boolean } = { truncated: false },
): unknown {
  if (depth > 8) {
    state.truncated = true;
    return "[TRUNCATED_DEPTH]";
  }
  if (value === null || value === undefined) return value;
  if (SENSITIVE_KEY_RE.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    const maxLen =
      key === "command" ||
      key === "sourceUrl" ||
      key === "url" ||
      key === "reason" ||
      key === "query" ||
      key === "fallbackReason" ||
      key === "summary" ||
      key === "description" ||
      key === "abstentionHint"
        ? 300
        : 240;
    const res = sanitizeLogStringWithFlag(value, maxLen);
    if (res.truncated) state.truncated = true;
    return res.text ?? "";
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const maxItems = key === "results" || key === "nearMatches" || key === "items" ? 200 : 50;
    if (value.length > maxItems) state.truncated = true;
    return value.slice(0, maxItems).map((item) => sanitizeLogValue(item, key, depth + 1, state));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = sanitizeLogValue(v, k, depth + 1, state);
    }
    return out;
  }
  return undefined;
}

export function extractTraceTag(headers: Headers): string | undefined {
  const raw = headers.get("x-skillplexity-trace");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_TRACE_TAG_RE.test(trimmed)) return undefined;
  if (isIP(trimmed) !== 0) return undefined;
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && isIP(trimmed.slice(1, -1)) !== 0) {
    return undefined;
  }
  if (redactSensitiveText(trimmed) !== trimmed) return undefined;
  return trimmed;
}

export function hashMcpSessionId(raw: string | null | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  return crypto.createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 16);
}

function binarySearchPrefix<T>(
  list: readonly T[],
  apply: (slice: T[]) => void,
  record: TelemetryRecord,
  maxBytes: number,
): boolean {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    apply(list.slice(0, mid));
    if (Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  apply(list.slice(0, lo));
  return Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8") <= maxBytes;
}

function truncateStringToFitBytes(
  record: TelemetryRecord,
  key: "responseMarkdown" | "responseText",
  maxBytes: number,
): void {
  const raw = record[key];
  if (typeof raw !== "string") return;
  let lo = 0;
  let hi = raw.length;
  record.responseTruncated = true;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let end = mid;
    const code = raw.charCodeAt(end - 1);
    if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
    record[key] = raw.slice(0, end);
    const bytes = Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8");
    if (bytes <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  record[key] = raw.slice(0, end);
}

function serializeBoundedRecord(record: TelemetryRecord, maxBytes = MAX_LOG_LINE_BYTES): string {
  let line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  record.responseTruncated = true;
  if (typeof record.responseMarkdown === "string") {
    truncateStringToFitBytes(record, "responseMarkdown", maxBytes);
    line = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  }
  if (typeof record.responseText === "string") {
    truncateStringToFitBytes(record, "responseText", maxBytes);
    line = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  }
  if (record.responsePayload && typeof record.responsePayload === "object") {
    const cloned = { ...(record.responsePayload as Record<string, unknown>) };
    record.responsePayload = cloned;
    for (const listKey of ["nearMatches", "results"] as const) {
      if (Array.isArray(cloned[listKey])) {
        const orig = cloned[listKey] as unknown[];
        if (binarySearchPrefix(orig, (s) => { cloned[listKey] = s; }, record, maxBytes)) {
          return `${JSON.stringify(record)}\n`;
        }
      }
    }
    delete record.responsePayload;
    line = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  }
  for (const listKey of ["nearMatches", "results"] as const) {
    if (Array.isArray(record[listKey])) {
      const orig = record[listKey] as unknown[];
      if (binarySearchPrefix(orig, (s) => { record[listKey] = s; }, record, maxBytes)) {
        return `${JSON.stringify(record)}\n`;
      }
    }
  }
  const dropSteps: (() => void)[] = [
    () => { delete record.responseMarkdown; },
    () => { delete record.responseText; },
    () => { delete record.responsePayload; },
    () => { delete record.nearMatches; },
    () => { delete record.results; },
    () => { delete record.installMethods; },
    () => { delete record.items; },
    () => { delete record.errors; },
    () => { delete record.argv; },
    () => { delete record.clientInfo; },
    () => { delete record.rpcArgSummary; },
  ];
  for (const drop of dropSteps) {
    drop();
    line = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  }
  const minimal: TelemetryRecord = {
    severity: "INFO",
    logType: "skillplexity_event",
    ts: record.ts,
    event: record.event,
    channel: record.channel,
    client: record.client,
    ...(typeof record.requestId === "string" ? { requestId: record.requestId } : {}),
    ...(typeof record.traceTag === "string" ? { traceTag: record.traceTag } : {}),
    ...(typeof record.status === "number" && Number.isFinite(record.status) ? { status: record.status } : {}),
    ...(typeof record.latencyMs === "number" && Number.isFinite(record.latencyMs)
      ? { latencyMs: record.latencyMs }
      : {}),
    responseTruncated: true,
  };
  let minimalLine = `${JSON.stringify(minimal)}\n`;
  if (Buffer.byteLength(minimalLine, "utf8") > maxBytes) {
    delete minimal.traceTag;
    delete minimal.requestId;
    minimalLine = `${JSON.stringify(minimal)}\n`;
  }
  return minimalLine;
}

const ALLOWED_CLIENT_EVENTS = new Set([
  "page_view",
  "copy_install",
  "outbound_click",
  "issue_report_open",
]);
const ALLOWED_PAGES = new Set(["library", "interfaces", "object", "connect", "updates"]);
const ALLOWED_UI_LANGS = new Set(["en", "zh"]);
const ALLOWED_COPY_TARGETS = new Set([
  "skill_cli",
  "quick_skill",
  "quick_mcp",
  "connect_skill",
  "connect_mcp",
  "connect_rest",
  "starter_prompt",
]);
const ALLOWED_OUTBOUND_KINDS = new Set(["upstream", "cli_docs", "report_issue"]);
const ALLOWED_ISSUE_CATEGORIES = new Set([
  "broken_link",
  "install_error",
  "wrong_metadata",
  "access_tier",
  "takedown",
  "other",
]);

export function classifyClient(
  userAgent: string | null | undefined,
  channel?: TelemetryChannel,
): {
  client: TelemetryClientFamily;
  clientVersion?: string;
} {
  const ua = (userAgent ?? "").trim();
  if (!ua) return { client: "other" };
  const cliMatch = CLI_UA_PREFIX_RE.exec(ua);
  if (cliMatch) {
    const rawVersion = cliMatch[1];
    const safeVersion =
      rawVersion && SEMVER_VERSION_RE.test(rawVersion) && redactSensitiveText(rawVersion) === rawVersion
        ? rawVersion
        : undefined;
    return safeVersion
      ? { client: "skillplexity-cli", clientVersion: safeVersion }
      : { client: "skillplexity-cli" };
  }
  if (BOT_UA_RE.test(ua)) return { client: "bot" };
  if (CURL_UA_RE.test(ua)) return { client: "curl" };
  if (PYTHON_UA_RE.test(ua)) return { client: "python" };
  if (MCP_UA_RE.test(ua) || (channel === "mcp" && /^google$/i.test(ua))) {
    return { client: "mcp-client" };
  }
  if (POWERSHELL_UA_RE.test(ua)) return { client: "other" };
  if (BROWSER_UA_RE.test(ua)) return { client: "browser" };
  if (NODE_UA_RE.test(ua)) return { client: "node" };
  return { client: "other" };
}

export function extractRefererHost(referer: string | null | undefined): string | undefined {
  if (!referer) return undefined;
  try {
    const parsed = new URL(referer);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const rawHost = parsed.hostname.toLowerCase();
    const unbracketed = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    if (!unbracketed || isIP(unbracketed) !== 0) return undefined;
    return sanitizeLogString(unbracketed, 120);
  } catch {
    return undefined;
  }
}

export function detectChannel(headers: Headers, forcedChannel?: TelemetryChannel): TelemetryChannel {
  if (forcedChannel) return forcedChannel;
  if (headers.get("x-skillplexity-channel")?.trim().toLowerCase() === "web") {
    return "web";
  }
  if (classifyClient(headers.get("user-agent")).client === "skillplexity-cli") {
    return "cli";
  }
  return "api";
}

export function compactFilters(
  filters: Record<string, string | undefined>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(filters)) {
    const clean = sanitizeLogString(v, 64);
    if (clean) out[k] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface ParsedClientEvent {
  event: "page_view" | "copy_install" | "outbound_click" | "issue_report_open";
  fields: Record<string, unknown>;
}

function parseSafeOptionalId(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (!SAFE_ID_RE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

function parseSafeOptionalProvider(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim().toLowerCase();
  if (!SAFE_PROVIDER_RE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

export function parseClientEventPayload(
  raw: unknown,
): { ok: true; value: ParsedClientEvent } | { ok: false; message: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "Event payload must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const event = typeof obj.event === "string" ? obj.event.trim() : "";
  if (!ALLOWED_CLIENT_EVENTS.has(event)) {
    return { ok: false, message: "Unsupported telemetry event type." };
  }

  const objectId = parseSafeOptionalId(obj.objectId);
  if (!objectId.ok) return { ok: false, message: "Invalid objectId." };
  const versionId = parseSafeOptionalId(obj.versionId);
  if (!versionId.ok) return { ok: false, message: "Invalid versionId." };
  const provider = parseSafeOptionalProvider(obj.provider);
  if (!provider.ok) return { ok: false, message: "Invalid provider." };

  let uiLangRaw: string | undefined;
  if (obj.uiLang !== undefined && obj.uiLang !== null && obj.uiLang !== "") {
    if (typeof obj.uiLang !== "string") {
      return { ok: false, message: "Invalid uiLang." };
    }
    uiLangRaw = obj.uiLang.trim().toLowerCase();
    if (!ALLOWED_UI_LANGS.has(uiLangRaw)) {
      return { ok: false, message: "Invalid uiLang." };
    }
  }

  if (event === "page_view") {
    const page = typeof obj.page === "string" ? obj.page.trim() : "";
    if (!ALLOWED_PAGES.has(page)) {
      return { ok: false, message: "Invalid page value for page_view." };
    }
    return {
      ok: true,
      value: {
        event: "page_view",
        fields: {
          page,
          ...(objectId.value ? { objectId: objectId.value } : {}),
          ...(versionId.value ? { versionId: versionId.value } : {}),
          ...(uiLangRaw ? { uiLang: uiLangRaw } : {}),
        },
      },
    };
  }

  if (event === "copy_install") {
    const target = typeof obj.target === "string" ? obj.target.trim() : "";
    if (!ALLOWED_COPY_TARGETS.has(target)) {
      return { ok: false, message: "Invalid target value for copy_install." };
    }
    return {
      ok: true,
      value: {
        event: "copy_install",
        fields: {
          target,
          ...(objectId.value ? { objectId: objectId.value } : {}),
          ...(provider.value ? { provider: provider.value } : {}),
          ...(uiLangRaw ? { uiLang: uiLangRaw } : {}),
        },
      },
    };
  }

  if (event === "outbound_click") {
    const kind = typeof obj.kind === "string" ? obj.kind.trim() : "";
    if (!ALLOWED_OUTBOUND_KINDS.has(kind)) {
      return { ok: false, message: "Invalid kind value for outbound_click." };
    }
    return {
      ok: true,
      value: {
        event: "outbound_click",
        fields: {
          kind,
          ...(objectId.value ? { objectId: objectId.value } : {}),
          ...(provider.value ? { provider: provider.value } : {}),
        },
      },
    };
  }

  const category = typeof obj.category === "string" ? obj.category.trim() : "";
  if (!ALLOWED_ISSUE_CATEGORIES.has(category)) {
    return { ok: false, message: "Invalid category value for issue_report_open." };
  }
  if (!objectId.value) {
    return { ok: false, message: "objectId is required for issue_report_open." };
  }
  return {
    ok: true,
    value: {
      event: "issue_report_open",
      fields: {
        category,
        objectId: objectId.value,
        ...(versionId.value ? { versionId: versionId.value } : {}),
        ...(provider.value ? { provider: provider.value } : {}),
        ...(uiLangRaw ? { uiLang: uiLangRaw } : {}),
      },
    },
  };
}

const MAX_QUEUED_LOG_LINES = 500;
let stdoutPipeGuardInstalled = false;

function ensureStdoutPipeGuard(): void {
  if (stdoutPipeGuardInstalled) return;
  stdoutPipeGuardInstalled = true;
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") return;
  });
}

export class TelemetryLogger {
  private readonly enabled: boolean;
  private readonly logPath: string | null;
  private readonly sink: ((record: TelemetryRecord) => void) | null;
  private dirReadyPromise: Promise<void> | null = null;
  private readonly pendingLines: string[] = [];
  private pendingBytes = 0;
  private flushing = false;

  constructor(opts: TelemetryOptions = {}) {
    const envEnabled = process.env.TELEMETRY_ENABLED?.trim().toLowerCase();
    this.enabled = opts.enabled ?? (envEnabled !== "false");
    const rawPath = (opts.logPath ?? process.env.TELEMETRY_LOG_PATH ?? "").trim();
    this.logPath = rawPath ? path.resolve(rawPath) : null;
    this.sink = opts.sink ?? null;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private enqueueFileWrite(line: string): void {
    if (!this.logPath) return;
    const bytes = Buffer.byteLength(line, "utf8");
    if (this.pendingLines.length >= MAX_QUEUED_LOG_LINES || this.pendingBytes + bytes > MAX_QUEUED_LOG_BYTES) {
      return;
    }
    this.pendingLines.push(line);
    this.pendingBytes += bytes;
    if (this.flushing) return;
    this.flushing = true;
    void this.flushFileQueue();
  }

  private async flushFileQueue(): Promise<void> {
    if (!this.logPath) {
      this.flushing = false;
      return;
    }
    try {
      this.dirReadyPromise ??= fs.promises
        .mkdir(path.dirname(this.logPath), { recursive: true })
        .then(() => undefined);
      await this.dirReadyPromise;
      while (this.pendingLines.length > 0) {
        const spliced = this.pendingLines.splice(0, 64);
        const batch = spliced.join("");
        this.pendingBytes = Math.max(0, this.pendingBytes - Buffer.byteLength(batch, "utf8"));
        await fs.promises.appendFile(this.logPath, batch, "utf8");
      }
    } catch {
      this.pendingLines.length = 0;
      this.pendingBytes = 0;
    } finally {
      this.flushing = false;
    }
  }

  emitFromHeaders(
    event: TelemetryEventName,
    headers: Headers,
    fields: Record<string, unknown> = {},
    opts: { channel?: TelemetryChannel; status?: number; latencyMs?: number; requestId?: string } = {},
  ): void {
    if (!this.enabled) return;
    try {
      const channel = detectChannel(headers, opts.channel);
      const rawUa = headers.get("user-agent");
      const { client, clientVersion: rawClientVersion } = classifyClient(rawUa, channel);
      const clientVersion = sanitizeLogString(rawClientVersion, 48);
      const userAgent = sanitizeLogString(rawUa, 200);
      const traceTag = extractTraceTag(headers);
      const refererHost = extractRefererHost(headers.get("referer"));
      const mcpSessionHash =
        channel === "mcp" ? hashMcpSessionId(headers.get("mcp-session-id")) : undefined;
      const mcpProtocolVersion =
        channel === "mcp" ? sanitizeLogString(headers.get("mcp-protocol-version"), 32) : undefined;
      const requestId = sanitizeLogString(opts.requestId, 80) ?? crypto.randomUUID();
      const record: TelemetryRecord = {
        severity: "INFO",
        logType: "skillplexity_event",
        ts: new Date().toISOString(),
        event,
        channel,
        client,
        requestId,
        ...(clientVersion ? { clientVersion } : {}),
        ...(userAgent ? { userAgent } : {}),
        ...(traceTag ? { traceTag } : {}),
        ...(mcpSessionHash ? { mcpSessionHash } : {}),
        ...(mcpProtocolVersion ? { mcpProtocolVersion } : {}),
        ...(refererHost ? { refererHost } : {}),
        ...(opts.status !== undefined ? { status: opts.status } : {}),
        ...(opts.latencyMs !== undefined ? { latencyMs: Math.max(0, Math.round(opts.latencyMs)) } : {}),
      };
      const valueState = { truncated: false };
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined || RESERVED_RECORD_KEYS.has(k)) continue;
        if (SENSITIVE_KEY_RE.test(k)) {
          record[k] = "[REDACTED]";
          continue;
        }
        if (typeof v === "string") {
          if (k === "responseMarkdown" || k === "responseText") {
            const res = sanitizeMultilineLogString(v, MAX_RESPONSE_TEXT_CHARS);
            if (res.text !== undefined) record[k] = res.text;
            if (res.truncated) record.responseTruncated = true;
          } else if (k === "query") {
            const clean = sanitizeLogString(v, 300);
            if (clean !== undefined) record[k] = clean;
          } else if (k === "reason" || k === "command" || k === "sourceUrl" || k === "fallbackReason") {
            const res = sanitizeLogStringWithFlag(v, 300);
            if (res.text !== undefined) record[k] = res.text;
            if (res.truncated) record.responseTruncated = true;
          } else {
            const res = sanitizeLogStringWithFlag(v, 160);
            if (res.text !== undefined) record[k] = res.text;
            if (res.truncated) record.responseTruncated = true;
          }
        } else {
          record[k] = sanitizeLogValue(v, k, 0, valueState);
        }
      }
      if (valueState.truncated) {
        record.responseTruncated = true;
      }
      const line = serializeBoundedRecord(record, MAX_LOG_LINE_BYTES);
      if (this.sink) {
        this.sink(JSON.parse(line) as TelemetryRecord);
        return;
      }
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (
        process.stdout.writable &&
        !process.stdout.destroyed &&
        process.stdout.writableLength + lineBytes <= MAX_STDOUT_BUFFER_BYTES
      ) {
        ensureStdoutPipeGuard();
        process.stdout.write(line, () => undefined);
      }
      if (this.logPath) {
        this.enqueueFileWrite(line);
      }
    } catch {
    }
  }
}
