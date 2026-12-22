import * as crypto from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import type { CanonicalSkill } from "../identity/types.js";
import { entryPathOf } from "./package-gate.js";
import {
  hashEntries,
  MAX_FILE_BYTES,
  MAX_TOTAL_DECOMPRESSED,
  streamingUnzipBounded,
} from "./package.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function packagesDir(): string {
  return process.env.SKILL_PACKAGES_DIR || path.join(MODULE_ROOT, "data/corpus/packages");
}

export function packagesDirPath(): string {
  return packagesDir();
}

export function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export interface PersistedZip {

  zipPath: string;
  zipSize: number;
}

export function persistZip(id: string, buf: Uint8Array): PersistedZip {
  fs.mkdirSync(packagesDir(), { recursive: true });
  const sha12 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const name = `${safeId(id)}-${sha12}.zip`;
  const abs = path.join(packagesDir(), name);
  fs.writeFileSync(abs, buf);
  return { zipPath: `data/corpus/packages/${name}`, zipSize: buf.byteLength };
}

export function resolveStoredZipPath(zipPath: string): string {
  const trimmed = zipPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid package zip path");
  }
  const baseDir = path.resolve(packagesDir());
  let candidate: string;
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    const normalizedSlashes = trimmed.replace(/\\/g, "/");
    const norm = normalizedSlashes.replace(/^(?:data\/(?:corpus\/)?)?packages\//, "");
    if (!norm || norm.startsWith("/") || norm.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
      throw new Error("Unsafe package zip path");
    }
    candidate = path.resolve(baseDir, norm);
  }
  if (candidate !== baseDir && !candidate.startsWith(`${baseDir}${path.sep}`)) {
    throw new Error("Unsafe package zip path outside packages dir");
  }
  if (fs.existsSync(candidate) && fs.existsSync(baseDir)) {
    const realBase = fs.realpathSync(baseDir);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(`${realBase}${path.sep}`)) {
      throw new Error("Unsafe symlink package zip path");
    }
  }
  return candidate;
}

export function hasPersistedPackage(skill: CanonicalSkill): boolean {
  const zp = skill.package?.zipPath;
  if (!zp) return false;
  let fd: number | null = null;
  let fullPath = "";
  let fileSize = 0;
  let framingOk = false;
  try {
    fullPath = resolveStoredZipPath(zp);
    const st = fs.statSync(fullPath);
    fileSize = st.size;
    if (!st.isFile() || st.size < 22) return false;
    if (typeof skill.package?.zipSize === "number" && skill.package.zipSize > 0 && st.size !== skill.package.zipSize) {
      return false;
    }
    fd = fs.openSync(fullPath, "r");
    const header = Buffer.alloc(4);
    if (fs.readSync(fd, header, 0, 4, 0) !== 4) return false;
    if (header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04) {
      return false;
    }
    const tailLen = Math.min(st.size, 65557);
    const tail = Buffer.alloc(tailLen);
    if (fs.readSync(fd, tail, 0, tailLen, st.size - tailLen) !== tailLen) return false;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen !== tailLen) continue;
        const cdSize = tail.readUInt32LE(i + 12);
        const cdOffset = tail.readUInt32LE(i + 16);
        const eocdAbsOffset = st.size - tailLen + i;
        if (cdSize === 0 || cdOffset + cdSize > eocdAbsOffset) return false;
        const cdHeader = Buffer.alloc(4);
        if (fs.readSync(fd, cdHeader, 0, 4, cdOffset) !== 4) return false;
        framingOk = cdHeader[0] === 0x50 && cdHeader[1] === 0x4b && cdHeader[2] === 0x01 && cdHeader[3] === 0x02;
        break;
      }
    }
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
  if (!framingOk || fileSize === 0) return false;
  try {
    const buf = fs.readFileSync(fullPath);
    const shaSuffixMatch = /-([0-9a-f]{12})\.zip$/i.exec(path.basename(fullPath));
    if (shaSuffixMatch) {
      const actualSha12 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
      if (actualSha12 !== shaSuffixMatch[1].toLowerCase()) return false;
      return true;
    }
    const sources = skill.provenance?.sources ?? [];
    const pkgSource = skill.package?.source;
    const matchedSrc = pkgSource
      ? sources.find((s) => s.platform === pkgSource.platform && (!pkgSource.url || s.url === pkgSource.url))
      : undefined;
    const expectedPkgSha = matchedSrc?.packageSha ?? sources.find((s) => s.packageSha)?.packageSha ?? null;
    const expectedMdSha = matchedSrc?.skillMdSha256 ?? sources.find((s) => s.skillMdSha256)?.skillMdSha256 ?? null;
    if (expectedPkgSha || expectedMdSha) {
      const res = streamingUnzipBounded(new Uint8Array(buf), {
        maxFileBytes: MAX_FILE_BYTES,
        maxTotalBytes: MAX_TOTAL_DECOMPRESSED,
        failOnFileOversize: false,
      });
      if (!res.ok || res.exceededTotal) return false;
      const hashed = hashEntries(
        res.entries,
        skill.package?.rootDir ?? "",
        skill.package ? entryPathOf(skill.package) : null,
        res.allArchivePaths,
      );
      if (expectedPkgSha && hashed.packageHash !== expectedPkgSha) return false;
      if (expectedMdSha && hashed.skillMdSha256 !== expectedMdSha) return false;
    }
    return true;
  } catch {
    return false;
  }
}
