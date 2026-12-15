import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";

export type RemovalKind = "gate" | "purged" | "merged" | "hidden";

export interface RemovalEntry {
  id: string;
  name: string;

  reason: string;
}

const RUNTIME_DIR = process.env.SKILLPLEXITY_RUNTIME_DIR || path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), "../../data/runtime");

export function runtimeDir(): string {
  return RUNTIME_DIR;
}

const FILE: Record<RemovalKind, string> = {
  gate: "removed-gate.json",
  purged: "removed-purged.json",
  merged: "removed-merged.json",
  hidden: "removed-hidden.json",
};

export function writeRemovals(kind: RemovalKind, entries: RemovalEntry[], at = new Date().toISOString()): void {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(RUNTIME_DIR, FILE[kind]),
    JSON.stringify({ at, count: entries.length, skills: entries }, null, 2),
  );
}

export interface RemovalsFile {
  at: string;
  count: number;
  skills: RemovalEntry[];
}

export function readRemovals(kind: RemovalKind): RemovalsFile | null {
  const p = path.join(RUNTIME_DIR, FILE[kind]);
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as RemovalsFile;
  } catch {
    return null;
  }
}

export function loadAllRemovals(): Map<string, RemovalEntry> {
  const out = new Map<string, RemovalEntry>();
  for (const kind of Object.keys(FILE) as RemovalKind[]) {
    for (const s of readRemovals(kind)?.skills ?? []) out.set(s.id, s);
  }
  try {
    const batch = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, "deleted-batch.json"), "utf8")) as {
      skills?: { id?: string; name?: string }[];
    };
    for (const s of batch.skills ?? []) {
      if (typeof s.id === "string") {
        out.set(s.id, { id: s.id, name: s.name ?? "", reason: "non-investment (classifier verdict)" });
      }
    }
  } catch {
  }
  return out;
}
