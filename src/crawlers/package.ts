import { unzipSync } from "fflate";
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

export const EXCLUDE_FILES = [".DS_Store", "Thumbs.db"];

export const KEEP_EXT = new Set([

  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json5", ".jsonc",
  ".py", ".pyi", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".clj",
  ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".cs", ".fs", ".php", ".swift",
  ".r", ".jl", ".lua", ".pl", ".pm", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1",
  ".bat", ".cmd", ".sql", ".graphql", ".gql", ".proto", ".thrift",
  ".vue", ".svelte", ".astro", ".elm", ".ex", ".exs", ".erl", ".hrl", ".dart", ".gradle",
  ".asm", ".s", ".v", ".sv", ".vhd", ".vhdl",

  ".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc", ".asciidoc", ".org", ".tex", ".wiki",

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

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export const MAX_COMPRESSED_BYTES = 20 * 1024 * 1024;

export const MAX_TOTAL_DECOMPRESSED = 100 * 1024 * 1024;
export const MAX_FILES = 5000;

export const ZIP_DOWNLOAD_TIMEOUT_MS = 45_000;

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

export function findSkillMdPath(paths: string[], entryHint?: string | null): string | null {
  if (entryHint) {
    const h = entryHint.toLowerCase();
    const exact = paths.find((p) => p.toLowerCase() === h);
    if (exact) return exact;
    const byBase = paths.find((p) => (p.split("/").pop() || "").toLowerCase() === h);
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

export function hashEntries(entries: Record<string, Uint8Array>, rootDir = "", entryHint?: string | null): HashedPackage {
  const allPaths = Object.keys(entries).filter((p) => !p.endsWith("/"));

  const firstSegs = new Set(allPaths.map((p) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : "")));
  const wrapper = firstSegs.size === 1 && !firstSegs.has("") ? [...firstSegs][0] + "/" : "";

  const files: PackageFile[] = [];
  const bytesByRel = new Map<string, Uint8Array>();
  let totalSeen = 0;
  for (const [p, data] of Object.entries(entries)) {
    if (p.endsWith("/")) continue;
    totalSeen += data.length;
    if (totalSeen > MAX_TOTAL_DECOMPRESSED) break;
    if (files.length >= MAX_FILES) break;

    let rel = wrapper && p.startsWith(wrapper) ? p.slice(wrapper.length) : p;
    if (rootDir) {
      if (rel !== rootDir && !rel.startsWith(rootDir + "/")) continue;
      rel = rel.slice(rootDir.length + 1);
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

const ZIP_EOCD = 0x06054b50;
const ZIP_CDH = 0x02014b50;

function readU16(d: Uint8Array, o: number): number {
  return d[o] | (d[o + 1] << 8);
}
function readU32(d: Uint8Array, o: number): number {
  return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] * 0x1000000)) >>> 0;
}

export function zipStat(buf: Uint8Array): { entries: number; totalUncompressed: number } | null {
  if (buf.length < 22) return null;
  const scanStart = Math.max(0, buf.length - 65536);
  let eocd = -1;
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (readU32(buf, i) === ZIP_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const cdCount = readU16(buf, eocd + 10);
  let off = readU32(buf, eocd + 16);
  if (cdCount === 0xffff || off === 0xffffffff) {
    return { entries: MAX_FILES + 1, totalUncompressed: MAX_TOTAL_DECOMPRESSED + 1 };
  }
  let entries = 0;
  let total = 0;
  for (let i = 0; i < cdCount; i++) {
    if (off + 46 > buf.length) break;
    if (readU32(buf, off) !== ZIP_CDH) break;
    total += readU32(buf, off + 24);
    entries++;
    off += 46 + readU16(buf, off + 28) + readU16(buf, off + 30) + readU16(buf, off + 32);
  }
  return { entries, totalUncompressed: total };
}

export type SafeUnzipResult =
  | { ok: true; entries: Record<string, Uint8Array> }
  | { ok: false; oversize: boolean };

export function safeUnzipWithReason(buf: Uint8Array): SafeUnzipResult {
  const stat = zipStat(buf);
  if (!stat) return { ok: false, oversize: false };
  if (stat.entries > MAX_FILES || stat.totalUncompressed > MAX_TOTAL_DECOMPRESSED) {
    return { ok: false, oversize: true };
  }
  try {
    return { ok: true, entries: unzipSync(buf) };
  } catch {
    return { ok: false, oversize: false };
  }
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
