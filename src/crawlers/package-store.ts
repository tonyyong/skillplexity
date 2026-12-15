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
  const name = `${safeId(id)}.zip`;
  const abs = path.join(packagesDir(), name);
  fs.writeFileSync(abs, buf);
  return { zipPath: `data/corpus/packages/${name}`, zipSize: buf.byteLength };
}

export function resolveStoredZipPath(zipPath: string): string {
  const normalized = zipPath.replace(/^data[/\\]packages[/\\]/, "data/corpus/packages/");
  if (path.isAbsolute(normalized)) return normalized;
  const m = normalized.match(/^data[/\\]corpus[/\\]packages[/\\](.+)$/);
  return path.join(packagesDir(), m ? m[1] : normalized);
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
