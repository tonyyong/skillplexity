import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AccessProfile } from "./scanner.js";

const SIDECAR_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), "../../data/corpus/skill-access.json",
);

interface SidecarFile {
  schema_version: string;
  profiles: Record<string, AccessProfile>;
}

let cache: { mtimeMs: number; file: SidecarFile | null } | null = null;

function readSidecar(): SidecarFile | null {
  try {
    const stat = fs.statSync(SIDECAR_PATH);
    if (cache !== null && cache.mtimeMs === stat.mtimeMs) return cache.file;
    const raw: unknown = JSON.parse(fs.readFileSync(SIDECAR_PATH, "utf8"));
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const s = raw as Record<string, unknown>;
      if (s.schema_version === "skill-access-sidecar@1"
        && typeof s.profiles === "object" && s.profiles !== null) {
        const file = { schema_version: "skill-access-sidecar@1", profiles: s.profiles as Record<string, AccessProfile> };
        cache = { mtimeMs: stat.mtimeMs, file };
        return file;
      }
    }
  } catch {
  }
  cache = { mtimeMs: -1, file: null };
  return null;
}

export function accessProfileFor(id: string): AccessProfile | null {
  return readSidecar()?.profiles[id] ?? null;
}

export function accessProfileCount(): number {
  return Object.keys(readSidecar()?.profiles ?? {}).length;
}
