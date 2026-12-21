import * as crypto from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import type { CanonicalSkill } from "../identity/types.js";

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
  try {
    return fs.statSync(resolveStoredZipPath(zp)).isFile();
  } catch {
    return false;
  }
}
