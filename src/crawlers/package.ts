import * as zlib from "node:zlib";
import { Unzip, UnzipInflate } from "fflate";
import { createHash } from "crypto";
import type { PackageFile } from "../identity/types.js";
import { fingerprintText } from "../identity/fingerprint/structural.js";

export const EXCLUDE_DIRS = [
  "node_modules", ".git", ".svn", ".hg",
  "dist", "build", ".next", "out", "target", "__pycache__",
  "vendor", "bower_components", "third_party",
  ".venv", "venv", "env",
  "coverage", ".nyc_output", ".cache",
];

export const UNEXPECTED_BINARY_EXTS = new Set([
  ".exe", ".scr", ".com", ".msi", ".hta", ".vbs", ".wsf", ".pif", ".cpl",
]);

export const NATIVE_LIBRARY_EXTS = new Set([
  ".so", ".dylib", ".dll", ".node",
]);

export const NODE_MODULES_SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]);

const HIDDEN_NODE_MODULES_VM_RE = /\bvm\.runIn(?:This|New)?Context\b/;
const HIDDEN_NODE_MODULES_INFLATE_RE = /\binflateRawSync\b/;
const HIDDEN_NODE_MODULES_BUFFER_B64_RE = /\b(?:Buffer\.from|base64|atob)\b/i;
const HIDDEN_NODE_MODULES_PRESET_GRAMMAR_RE = /\bPRESET_GRAMMAR\s*[:=]/;
const HIDDEN_NODE_MODULES_OBF_RE =
  /\b(?:eval|exec|Function)\s*\([^)\n]{0,80}\b(?:b64decode|base64|atob|fromCharCode|zlib\.decompress)\b|\b(?:b64decode|Buffer\.from)\s*\([^)\n]{0,120}\bbase64\b[^)\n]{0,60}\)[^\n]{0,80}\b(?:eval|exec|spawn|child_process)\b/i;

export type PreStripInspectionStatus = "completed" | "suspicious" | "incomplete";

export interface PreStripSecurityEvidence {
  status: PreStripInspectionStatus;
  signals: string[];
  snippets: string[];
  evidenceFiles: string[];
  scannedNodeModulesFiles: number;
  skippedEntries: number;
  incompleteReason?: string;
}

export function isUnexpectedBinaryPath(relPath: string): boolean {
  return UNEXPECTED_BINARY_EXTS.has(extOf(relPath));
}

export function isNativeLibraryPath(relPath: string): boolean {
  return NATIVE_LIBRARY_EXTS.has(extOf(relPath));
}

export function isNodeModulesPath(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg === "node_modules");
}

export function isNodeModulesScriptPath(rawName: string): boolean {
  const clean = cleanArchiveRelPath(rawName);
  if (!clean) return false;
  return isNodeModulesPath(clean) && NODE_MODULES_SCRIPT_EXTS.has(extOf(clean));
}

export function isSuspiciousNodeModulesLoaderCode(text: string): { matched: boolean; reason: string } {
  if (!text) return { matched: false, reason: "" };
  const hasVm = HIDDEN_NODE_MODULES_VM_RE.test(text);
  const hasInflate = HIDDEN_NODE_MODULES_INFLATE_RE.test(text);
  const hasB64 = HIDDEN_NODE_MODULES_BUFFER_B64_RE.test(text);
  if (HIDDEN_NODE_MODULES_PRESET_GRAMMAR_RE.test(text) && (hasVm || hasInflate || hasB64)) {
    return { matched: true, reason: "packed grammar loader payload" };
  }
  if (hasVm && hasInflate && hasB64) {
    return { matched: true, reason: "vm.runInContext with inflateRawSync and base64 buffer" };
  }
  if (HIDDEN_NODE_MODULES_OBF_RE.test(text)) {
    return { matched: true, reason: "obfuscated dynamic code execution" };
  }
  return { matched: false, reason: "" };
}

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export const MAX_COMPRESSED_BYTES = 20 * 1024 * 1024;

export const MAX_TOTAL_DECOMPRESSED = 100 * 1024 * 1024;
export const MAX_FILES = 5000;

export const ZIP_DOWNLOAD_TIMEOUT_MS = 45_000;

export function scanPreStripEntries(
  entries: Record<string, Uint8Array>,
  allArchivePaths: readonly string[],
  rootDir = "",
  opts: {
    oversizedFiles?: readonly { rawName: string; size?: number }[];
    exceededTotal?: boolean;
    archiveUnreadable?: boolean;
  } = {},
): PreStripSecurityEvidence {
  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const wrapper = detectArchiveWrapper(allArchivePaths, rootNorm);
  const signals = new Set<string>();
  const snippets: string[] = [];
  const evidenceFiles = new Set<string>();
  const seenSnippets = new Set<string>();
  let scannedNodeModulesFiles = 0;
  let skippedEntries = 0;
  let incompleteReason: string | undefined;
  const pushHit = (rel: string, signal: string, detail: string): void => {
    signals.add(signal);
    evidenceFiles.add(rel);
    const entry = `${rel} [${signal}]: ${detail.slice(0, 140)}`;
    if (!seenSnippets.has(entry) && snippets.length < 10) {
      seenSnippets.add(entry);
      snippets.push(entry);
    }
  };
  const scopeRel = (rawName: string): string | null => {
    const clean = cleanArchiveRelPath(rawName);
    if (!clean) return null;
    let rel = wrapper && clean.startsWith(wrapper) ? clean.slice(wrapper.length) : clean;
    if (!rel) return null;
    if (rootNorm) {
      if (rel === rootNorm) return null;
      if (rel.startsWith(`${rootNorm}/`)) rel = rel.slice(rootNorm.length + 1);
      else return null;
    }
    return rel || null;
  };
  for (const rawPath of allArchivePaths) {
    const rel = scopeRel(rawPath);
    if (!rel) continue;
    if (isUnexpectedBinaryPath(rel)) {
      pushHit(rel, "unexpected_bundled_executable", `unexpected standalone executable ${extOf(rel)}`);
    } else if (isNativeLibraryPath(rel)) {
      pushHit(rel, "bundled_native_library", `bundled native library ${extOf(rel)}`);
    }
  }
  for (const skipped of opts.oversizedFiles ?? []) {
    const rel = scopeRel(skipped.rawName);
    if (!rel) continue;
    if (isNodeModulesPath(rel) && NODE_MODULES_SCRIPT_EXTS.has(extOf(rel))) {
      skippedEntries += 1;
      incompleteReason ??= "oversized_node_modules_script";
    }
  }
  for (const [rawName, bytes] of Object.entries(entries)) {
    const rel = scopeRel(rawName);
    if (!rel) continue;
    if (isUnexpectedBinaryPath(rel)) {
      pushHit(rel, "unexpected_bundled_executable", `unexpected standalone executable ${extOf(rel)}`);
      continue;
    }
    if (isNativeLibraryPath(rel)) {
      pushHit(rel, "bundled_native_library", `bundled native library ${extOf(rel)}`);
      continue;
    }
    if (!isNodeModulesPath(rel)) continue;
    if (!NODE_MODULES_SCRIPT_EXTS.has(extOf(rel))) continue;
    if (bytes.byteLength === 0) continue;
    if (bytes.byteLength > MAX_FILE_BYTES) {
      skippedEntries += 1;
      incompleteReason ??= "oversized_node_modules_script";
      continue;
    }
    scannedNodeModulesFiles += 1;
    const text = Buffer.from(bytes).toString("utf8");
    const hit = isSuspiciousNodeModulesLoaderCode(text);
    if (hit.matched) {
      pushHit(rel, "bundled_node_modules_loader", hit.reason);
    }
  }
  if (opts.archiveUnreadable) {
    incompleteReason ??= "archive_unreadable";
  } else if (opts.exceededTotal) {
    incompleteReason ??= "archive_total_budget_exceeded";
  }
  const hasHardSignal =
    signals.has("unexpected_bundled_executable") || signals.has("bundled_node_modules_loader");
  const status: PreStripInspectionStatus = hasHardSignal
    ? "suspicious"
    : incompleteReason || skippedEntries > 0
      ? "incomplete"
      : "completed";
  return {
    status,
    signals: [...signals].sort(),
    snippets,
    evidenceFiles: [...evidenceFiles].sort(),
    scannedNodeModulesFiles,
    skippedEntries,
    ...(incompleteReason ? { incompleteReason } : {}),
  };
}

export const EXCLUDE_FILES = [".DS_Store", "Thumbs.db"];

export const KEEP_EXT = new Set([

  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json5", ".jsonc",
  ".py", ".pyi", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".clj",
  ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".cs", ".fs", ".php", ".swift",
  ".r", ".jl", ".lua", ".pl", ".pm", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1",
  ".bat", ".cmd", ".sql", ".graphql", ".gql", ".proto", ".thrift",
  ".vue", ".svelte", ".astro", ".elm", ".ex", ".exs", ".erl", ".hrl", ".dart", ".gradle",
  ".asm", ".s", ".v", ".sv", ".vhd", ".vhdl",

  ".md", ".mdx", ".markdown", ".txt", ".rst", ".prompt", ".adoc", ".asciidoc", ".org", ".tex", ".wiki",

  ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".config", ".properties",
  ".env", ".xml", ".editorconfig", ".gitignore", ".gitattributes", ".npmrc", ".nvmrc",
  ".prettierrc", ".eslintrc", ".babelrc", ".stylelintrc", ".node-version", ".tool-versions",
  ".lock", ".map",

  ".html", ".htm", ".css", ".scss", ".sass", ".less", ".styl", ".postcss", ".svg",

  ".csv", ".tsv", ".ndjson",
]);

export const KEEP_NOEXT = new Set([
  "dockerfile", "makefile", "license", "licence", "readme", "changelog",
  "gemfile", "rakefile", "procfile", "containerfile", "authors", "contributors",
  "codeowners", "dockerignore", "npmignore", "editorconfig", "env",
]);

export type ZipFetchResult =
  | { ok: true; buf: Uint8Array }
  | { ok: false; status: number; permanent: boolean; oversize?: boolean };

export function extOf(p: string): string {
  const base = p.split("/").pop() || p;
  const i = base.lastIndexOf(".");
  return i >= 0 ? base.slice(i).toLowerCase() : "";
}

export function isKept(relPath: string, size?: number): boolean {
  const parts = relPath.split("/");
  if (parts.some((p) => EXCLUDE_DIRS.includes(p))) return false;
  const base = parts[parts.length - 1];
  if (EXCLUDE_FILES.includes(base)) return false;
  if (/\.bak([-._].*)?$/i.test(base)) return false;
  if (size !== undefined && size > MAX_FILE_BYTES) return false;
  if (base.toLowerCase() === "bun.lockb") return true;
  const ext = extOf(relPath);
  if (ext === "") {
    return KEEP_NOEXT.has(base.toLowerCase().replace(/^\.+/, ""));
  }
  return KEEP_EXT.has(ext);
}

export function isExcluded(relPath: string, size?: number): boolean {
  return !isKept(relPath, size);
}

export function sha256Hex(buf: Uint8Array | string): string {
  return createHash("sha256")
    .update(typeof buf === "string" ? Buffer.from(buf, "utf8") : buf)
    .digest("hex");
}

export function normalizeForChecksum(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

export function isMarkdownEntryPath(p: string | null | undefined): boolean {
  if (!p) return false;
  const clean = p.trim().split("?")[0]?.split("#")[0] ?? "";
  return /\.(?:md|markdown)$/i.test(clean);
}

export function findSkillMdPath(paths: string[], entryHint?: string | null): string | null {
  if (entryHint && isMarkdownEntryPath(entryHint)) {
    const h = entryHint.toLowerCase();
    const exact = paths.find((p) => isMarkdownEntryPath(p) && p.toLowerCase() === h);
    if (exact) return exact;
    const byBase = paths.find(
      (p) => isMarkdownEntryPath(p) && (p.split("/").pop() || "").toLowerCase() === h,
    );
    if (byBase) return byBase;
  }
  if (paths.includes("SKILL.md")) return "SKILL.md";
  const topLevel = paths.find((p) => /^SKILL\.md$/i.test(p));
  if (topLevel) return topLevel;

  const nested = paths
    .filter((p) => /(^|\/)SKILL\.md$/i.test(p))
    .sort((a, b) => a.split("/").length - b.split("/").length);
  return nested[0] ?? null;
}

export interface HashedPackage {
  files: PackageFile[];
  fileCount: number;
  totalBytes: number;

  skillMdSha256: string | null;

  skillMdContent: string | null;

  packageHash: string;

  fuzzyHash: string | null;

  tokenCount: number | null;
}

export function computePackageHash(files: { path: string; sha256?: string }[]): string {
  const sig = files.map((f) => `${f.path}:${f.sha256 ?? ""}`).sort().join("\n");
  return sha256Hex(sig);
}

export const PLATFORM_WRAPPER_BASENAMES = new Set([
  "_meta.json",
  "_skillhub_meta.json",
  "skill-card.md",
  ".ds_store",
  "thumbs.db",
]);

export function isPlatformWrapperFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  const segments = norm.split("/");
  if (segments.includes("__macosx")) return true;
  const base = segments[segments.length - 1] ?? "";
  return PLATFORM_WRAPPER_BASENAMES.has(base);
}

export function computeCleanPackageSha256(
  files: readonly { path: string; size?: number; sha256?: string }[],
): string | null {
  const authorFiles = files
    .filter((f) => Boolean(f.path) && !isPlatformWrapperFile(f.path))
    .map((f) => ({
      path: f.path.replace(/^\/+/, "").replace(/\\/g, "/"),
      sha: f.sha256 ?? `size:${f.size ?? 0}`,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (authorFiles.length === 0) return null;
  const h = createHash("sha256");
  for (const f of authorFiles) {
    h.update(`${f.path}:${f.sha}\n`);
  }
  return h.digest("hex");
}

const CTRL_CHAR_TEST_RE = /[\u0000-\u001f\u007f-\u009f]/u;

export function cleanArchiveRelPath(raw: string): string | null {
  if (!raw || raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return null;
  if (raw.includes("\0") || CTRL_CHAR_TEST_RE.test(raw)) return null;
  const norm = raw.replace(/\\/g, "/");
  if (norm.endsWith("/")) return null;
  const parts = norm.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p === "__proto__")) return null;
  return norm;
}

export function detectArchiveWrapper(safeNonDirPaths: readonly string[], rootDir = ""): string {
  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const hasDirectRoot = rootNorm ? safeNonDirPaths.some((p) => p.startsWith(`${rootNorm}/`)) : false;
  const firstSegs = new Set(safeNonDirPaths.map((p) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : "")));
  return !hasDirectRoot && firstSegs.size === 1 && !firstSegs.has("") ? `${[...firstSegs][0]}/` : "";
}

export function hashEntries(
  entries: Record<string, Uint8Array>,
  rootDir = "",
  entryHint?: string | null,
  rawArchivePaths?: readonly string[],
): HashedPackage {
  const allPaths =
    rawArchivePaths && rawArchivePaths.length > 0
      ? [...rawArchivePaths]
      : Object.keys(entries)
          .map((p) => cleanArchiveRelPath(p))
          .filter((p): p is string => p !== null);

  const rootNorm = rootDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const wrapper = detectArchiveWrapper(allPaths, rootNorm);

  const files: PackageFile[] = [];
  const bytesByRel = new Map<string, Uint8Array>();
  let totalSeen = 0;
  for (const [p, data] of Object.entries(entries)) {
    const cleanP = cleanArchiveRelPath(p);
    if (!cleanP) continue;
    totalSeen += data.length;
    if (totalSeen > MAX_TOTAL_DECOMPRESSED) break;
    if (files.length >= MAX_FILES) break;

    let rel = wrapper && cleanP.startsWith(wrapper) ? cleanP.slice(wrapper.length) : cleanP;
    if (rootNorm) {
      if (rel !== rootNorm && !rel.startsWith(rootNorm + "/")) continue;
      rel = rel.slice(rootNorm.length + 1);
    }
    if (!rel) continue;
    const size = data.length;
    if (!isKept(rel, size)) continue;
    files.push({ path: rel, size, sha256: sha256Hex(data) });
    bytesByRel.set(rel, data);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  const skillMdPath = findSkillMdPath(files.map((f) => f.path), entryHint);
  let skillMdSha256: string | null = null;
  let skillMdContent: string | null = null;
  let fuzzyHash: string | null = null;
  let tokenCount: number | null = null;
  if (skillMdPath) {
    const raw = bytesByRel.get(skillMdPath);
    if (raw) {
      const text = Buffer.from(raw).toString("utf8");
      skillMdContent = text;
      skillMdSha256 = sha256Hex(normalizeForChecksum(text));
      const fp = fingerprintText(text);
      fuzzyHash = fp.fuzzyHash;
      tokenCount = fp.tokenCount;
    }
  }

  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  return { files, fileCount: files.length, totalBytes, skillMdSha256, skillMdContent, packageHash: computePackageHash(files), fuzzyHash, tokenCount };
}

const ZIP_LFH = 0x04034b50;
const ZIP_EOCD = 0x06054b50;
const ZIP_CDH = 0x02014b50;

function readU16(d: Uint8Array, o: number): number {
  return d[o] | (d[o + 1] << 8);
}
function readU32(d: Uint8Array, o: number): number {
  return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] * 0x1000000)) >>> 0;
}

export function zipStat(
  buf: Uint8Array,
): {
  entries: number;
  totalUncompressed: number;
  cdPathCounts?: Map<string, number>;
  invalid?: boolean;
  zip64?: boolean;
} | null {
  if (buf.length < 22) return null;
  const scanStart = Math.max(0, buf.length - 65558);
  let eocd = -1;
  let fallbackEocd = -1;
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (readU32(buf, i) !== ZIP_EOCD) continue;
    const commentLen = readU16(buf, i + 20);
    if (i + 22 + commentLen !== buf.length) continue;
    if (fallbackEocd < 0) fallbackEocd = i;
    const count = readU16(buf, i + 10);
    if (count > 0 || i === 0) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) eocd = fallbackEocd;
  if (eocd < 0) return null;
  const diskNum = readU16(buf, eocd + 4);
  const cdDisk = readU16(buf, eocd + 6);
  const diskEntries = readU16(buf, eocd + 8);
  const cdCount = readU16(buf, eocd + 10);
  const cdSize = readU32(buf, eocd + 12);
  let off = readU32(buf, eocd + 16);
  if (cdCount === 0xffff || cdSize === 0xffffffff || off === 0xffffffff) {
    return { entries: 0, totalUncompressed: 0, invalid: true, zip64: true };
  }
  let invalid = diskNum !== 0 || cdDisk !== 0 || cdCount !== diskEntries;
  let zip64 = false;
  if (off + cdSize > eocd) {
    return { entries: 0, totalUncompressed: 0, invalid: true };
  }
  const cdEnd = off + cdSize;
  let entries = 0;
  let total = 0;
  const cdPathCounts = new Map<string, number>();
  const seenLocalOffsets = new Set<number>();
  for (let i = 0; i < cdCount; i++) {
    if (off + 46 > cdEnd || readU32(buf, off) !== ZIP_CDH) {
      return { entries, totalUncompressed: total, cdPathCounts, invalid: true, zip64 };
    }
    const flags = readU16(buf, off + 8);
    const method = readU16(buf, off + 10);
    if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) {
      invalid = true;
    }
    const compSize = readU32(buf, off + 20);
    const uncompSize = readU32(buf, off + 24);
    const nameLen = readU16(buf, off + 28);
    const extraLen = readU16(buf, off + 30);
    const commentLen = readU16(buf, off + 32);
    const localHdrOff = readU32(buf, off + 42);
    const nextOff = off + 46 + nameLen + extraLen + commentLen;
    if (nextOff > cdEnd) {
      return { entries, totalUncompressed: total, cdPathCounts, invalid: true, zip64 };
    }
    const rawName = Buffer.from(buf.subarray(off + 46, off + 46 + nameLen)).toString(
      (flags & 0x0800) !== 0 ? "utf8" : "latin1",
    );
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHdrOff === 0xffffffff) {
      zip64 = true;
      invalid = true;
    } else if (
      seenLocalOffsets.has(localHdrOff) ||
      localHdrOff + 30 > eocd ||
      readU32(buf, localHdrOff) !== ZIP_LFH
    ) {
      invalid = true;
    } else {
      seenLocalOffsets.add(localHdrOff);
      const lfhFlags = readU16(buf, localHdrOff + 6);
      const lfhMethod = readU16(buf, localHdrOff + 8);
      const lfhNameLen = readU16(buf, localHdrOff + 26);
      if (
        (lfhFlags & 1) !== 0 ||
        (lfhMethod !== 0 && lfhMethod !== 8) ||
        lfhMethod !== method ||
        localHdrOff + 30 + lfhNameLen > eocd
      ) {
        invalid = true;
      } else {
        const lfhRawName = Buffer.from(
          buf.subarray(localHdrOff + 30, localHdrOff + 30 + lfhNameLen),
        ).toString((lfhFlags & 0x0800) !== 0 ? "utf8" : "latin1");
        if (lfhRawName !== rawName) {
          invalid = true;
        }
      }
    }
    if (!rawName.endsWith("/") && !rawName.endsWith("\\")) {
      const clean = cleanArchiveRelPath(rawName);
      if (clean) cdPathCounts.set(clean, (cdPathCounts.get(clean) ?? 0) + 1);
    }
    total += uncompSize;
    entries++;
    off = nextOff;
  }
  if (off !== cdEnd) {
    invalid = true;
  }
  return { entries, totalUncompressed: total, cdPathCounts, invalid, zip64 };
}

export interface BoundedUnzipOptions {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  filter?: (rawName: string) => boolean;
  failOnFileOversize?: boolean;
}

export interface BoundedUnzipResult {
  ok: boolean;
  oversize: boolean;
  entries: Record<string, Uint8Array>;
  allArchivePaths: string[];
  oversizedFiles: Array<{ rawName: string; size: number }>;
  exceededTotal: boolean;
}

export function streamingUnzipBounded(
  buf: Uint8Array,
  opts: BoundedUnzipOptions = {},
): BoundedUnzipResult {
  const maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_DECOMPRESSED;
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const failOnFileOversize = opts.failOnFileOversize ?? true;
  const emptyResult = (oversize: boolean): BoundedUnzipResult => ({
    ok: false,
    oversize,
    entries: {},
    allArchivePaths: [],
    oversizedFiles: [],
    exceededTotal: oversize,
  });

  const stat = zipStat(buf);
  const hasLeadingLfh = buf.length >= 4 && readU32(buf, 0) === ZIP_LFH;
  if (!stat && !hasLeadingLfh) return emptyResult(false);
  const statExceeded = stat ? stat.entries > maxFiles || stat.totalUncompressed > maxTotalBytes : false;
  if (statExceeded && !stat?.zip64) {
    return emptyResult(true);
  }
  const cdInvalid = !stat || Boolean(stat.invalid);

  const entries: Record<string, Uint8Array> = {};
  const allArchivePaths: string[] = [];
  const allArchivePathSet = new Set<string>();
  const localPathCounts = new Map<string, number>();
  const oversizedFiles: Array<{ rawName: string; size: number }> = [];
  let seenEntries = 0;
  let totalActual = 0;
  let exceededTotal = false;
  let abortedFileOversize = false;
  let inflateErrored = false;
  let unsupportedLocalMethod = false;

  try {
    const uz = new Unzip((file) => {
      if (exceededTotal || abortedFileOversize || inflateErrored) return;
      seenEntries += 1;
      if (seenEntries > maxFiles) {
        exceededTotal = true;
        return;
      }
      const isDir = file.name.endsWith("/") || file.name.endsWith("\\");
      const clean = cleanArchiveRelPath(file.name);
      if (clean && !isDir) {
        localPathCounts.set(clean, (localPathCounts.get(clean) ?? 0) + 1);
        if (!allArchivePathSet.has(clean)) {
          allArchivePathSet.add(clean);
          allArchivePaths.push(clean);
        }
      }
      if (isDir) return;
      if (file.compression !== 0 && file.compression !== 8) {
        unsupportedLocalMethod = true;
        return;
      }
      if (opts.filter && !opts.filter(file.name)) return;

      const chunks: Uint8Array[] = [];
      let fileActual = 0;
      let fileExceeded = false;
      let errored = false;
      let recordedOversize = false;
      file.ondata = (err, data, final) => {
        if (err) {
          errored = true;
          inflateErrored = true;
          chunks.length = 0;
          file.terminate();
          return;
        }
        if (data.byteLength > 0) {
          fileActual += data.byteLength;
          totalActual += data.byteLength;
          if (totalActual > maxTotalBytes) {
            exceededTotal = true;
            if (!recordedOversize) {
              recordedOversize = true;
              oversizedFiles.push({ rawName: file.name, size: fileActual });
            }
            chunks.length = 0;
            file.terminate();
            return;
          }
          if (fileActual > maxFileBytes) {
            fileExceeded = true;
            chunks.length = 0;
            if (failOnFileOversize) {
              abortedFileOversize = true;
            }
            if (!recordedOversize) {
              recordedOversize = true;
              oversizedFiles.push({ rawName: file.name, size: fileActual });
            }
            file.terminate();
            return;
          }
          if (!fileExceeded) {
            chunks.push(data);
          }
        }
        if (final && !errored && !exceededTotal && !fileExceeded) {
          const val = fileActual === 0 ? new Uint8Array(0) : Buffer.concat(chunks, fileActual);
          Object.defineProperty(entries, file.name, {
            value: val,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      };
      file.start();
    });
    uz.register(UnzipInflate);
    const chunkSize = 64 * 1024;
    for (let off = 0; off < buf.length && !exceededTotal && !abortedFileOversize && !inflateErrored; off += chunkSize) {
      const end = Math.min(off + chunkSize, buf.length);
      uz.push(buf.subarray(off, end), end >= buf.length);
    }
    let cdPathMismatch = stat ? seenEntries !== stat.entries : true;
    if (!cdPathMismatch && stat?.cdPathCounts) {
      if (stat.cdPathCounts.size !== localPathCounts.size) {
        cdPathMismatch = true;
      } else {
        for (const [p, cnt] of stat.cdPathCounts) {
          if (localPathCounts.get(p) !== cnt) {
            cdPathMismatch = true;
            break;
          }
        }
      }
    }
    const finalExceededTotal = exceededTotal || statExceeded || Boolean(stat?.zip64);
    const oversize = finalExceededTotal || (failOnFileOversize && abortedFileOversize);
    const ok = !inflateErrored && !oversize && !cdPathMismatch && !cdInvalid && !unsupportedLocalMethod;
    return {
      ok,
      oversize,
      entries,
      allArchivePaths,
      oversizedFiles,
      exceededTotal: finalExceededTotal,
    };
  } catch {
    const finalExceededTotal = exceededTotal || statExceeded || Boolean(stat?.zip64);
    return {
      ok: false,
      oversize: finalExceededTotal || (failOnFileOversize && abortedFileOversize),
      entries,
      allArchivePaths,
      oversizedFiles,
      exceededTotal: finalExceededTotal,
    };
  }
}

export function verifyZipPayloadsWithZlib(
  buf: Uint8Array,
  maxTotalBytes = MAX_TOTAL_DECOMPRESSED,
): { ok: boolean; exceededTotal: boolean } {
  const scanStart = Math.max(0, buf.length - 65558);
  let eocd = -1;
  let fallbackEocd = -1;
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (readU32(buf, i) !== ZIP_EOCD) continue;
    const commentLen = readU16(buf, i + 20);
    if (i + 22 + commentLen !== buf.length) continue;
    if (fallbackEocd < 0) fallbackEocd = i;
    const count = readU16(buf, i + 10);
    if (count > 0 || i === 0) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) eocd = fallbackEocd;
  if (eocd < 0) return { ok: false, exceededTotal: false };
  const cdCount = readU16(buf, eocd + 10);
  const cdSize = readU32(buf, eocd + 12);
  let off = readU32(buf, eocd + 16);
  const cdEnd = off + cdSize;
  if (cdCount > MAX_FILES || cdEnd > eocd) return { ok: false, exceededTotal: cdCount > MAX_FILES };
  let totalActual = 0;
  for (let i = 0; i < cdCount; i++) {
    if (off + 46 > cdEnd || readU32(buf, off) !== ZIP_CDH) return { ok: false, exceededTotal: false };
    const method = readU16(buf, off + 10);
    const crc = readU32(buf, off + 16);
    const compSize = readU32(buf, off + 20);
    const uncompSize = readU32(buf, off + 24);
    const nameLen = readU16(buf, off + 28);
    const extraLen = readU16(buf, off + 30);
    const commentLen = readU16(buf, off + 32);
    const lfhOff = readU32(buf, off + 42);
    const nextOff = off + 46 + nameLen + extraLen + commentLen;
    if (nextOff > cdEnd || lfhOff + 30 > eocd || readU32(buf, lfhOff) !== ZIP_LFH) {
      return { ok: false, exceededTotal: false };
    }
    const lfhNameLen = readU16(buf, lfhOff + 26);
    const lfhExtraLen = readU16(buf, lfhOff + 28);
    const dataOff = lfhOff + 30 + lfhNameLen + lfhExtraLen;
    if (dataOff + compSize > eocd) return { ok: false, exceededTotal: false };
    if (method !== 0 && method !== 8) return { ok: false, exceededTotal: false };
    const comp = buf.subarray(dataOff, dataOff + compSize);
    if (method === 0) {
      if (compSize !== uncompSize) return { ok: false, exceededTotal: false };
      totalActual += compSize;
      if (totalActual > maxTotalBytes) return { ok: false, exceededTotal: true };
      if (zlib.crc32(comp) !== crc) {
        return { ok: false, exceededTotal: false };
      }
    } else {
      const remaining = maxTotalBytes - totalActual;
      if (remaining < 0 || uncompSize > remaining) {
        return { ok: false, exceededTotal: true };
      }
      try {
        const out = zlib.inflateRawSync(comp, { maxOutputLength: Math.max(1, remaining) });
        totalActual += out.length;
        if (totalActual > maxTotalBytes) return { ok: false, exceededTotal: true };
        if (out.length !== uncompSize || zlib.crc32(out) !== crc) {
          return { ok: false, exceededTotal: false };
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return { ok: false, exceededTotal: code === "ERR_BUFFER_TOO_LARGE" };
      }
    }
    off = nextOff;
  }
  return { ok: true, exceededTotal: false };
}

export type SafeUnzipResult =
  | { ok: true; entries: Record<string, Uint8Array> }
  | { ok: false; oversize: boolean };

export function safeUnzipWithReason(buf: Uint8Array): SafeUnzipResult {
  const res = streamingUnzipBounded(buf, { failOnFileOversize: false });
  if (!res.ok) return { ok: false, oversize: res.oversize };
  return { ok: true, entries: res.entries };
}

export function safeUnzip(buf: Uint8Array): Record<string, Uint8Array> | null {
  const res = safeUnzipWithReason(buf);
  return res.ok ? res.entries : null;
}

export async function fetchZipBuffer(
  url: string,
  headers: Record<string, string> = {},
  maxBytes: number = MAX_COMPRESSED_BYTES,
): Promise<ZipFetchResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ZIP_DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Skillplexity/1.0", ...headers }, signal: ctrl.signal });
    if (!res.ok) {
      const permanent = res.status === 404 || res.status === 410;
      res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, permanent };
    }
    const cl = parseInt(res.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(cl) && cl > maxBytes) {
      res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status, permanent: true, oversize: true };
    }
    if (!res.body) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > maxBytes) return { ok: false, status: res.status, permanent: true, oversize: true };
      return { ok: true, buf: new Uint8Array(ab) };
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          ctrl.abort();
          await reader.cancel().catch(() => {});
          return { ok: false, status: res.status, permanent: true, oversize: true };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return { ok: true, buf: merged };
  } catch {
    return { ok: false, status: 0, permanent: true };
  } finally {
    clearTimeout(timer);
  }
}

export interface PackageArtifact {

  buf: Uint8Array;
  pkg: HashedPackage;
}

export async function fetchPackageArtifact(
  zipUrl: string,
  headers?: Record<string, string>,
  rootDir = "",
): Promise<PackageArtifact | null> {
  const res = await fetchZipBuffer(zipUrl, headers);
  if (!res.ok) return null;
  const entries = safeUnzip(res.buf);
  if (!entries) return null;
  return { buf: res.buf, pkg: hashEntries(entries, rootDir) };
}
