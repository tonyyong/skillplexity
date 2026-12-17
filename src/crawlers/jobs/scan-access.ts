#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCorpus } from "../corpus.js";
import { isCanonicalSkillExcluded, loadExcludedCatalogLookup } from "../exclusions.js";
import { resolveStoredZipPath } from "../package-store.js";
import { safeUnzip } from "../package.js";
import {
  loadDataSourceMap, scanAccessProfile, scannableFilesFromZip,
  SCANNER_VERSION, type AccessProfile,
} from "../../access/scanner.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SIDECAR_PATH = path.join(MODULE_ROOT, "data", "corpus", "skill-access.json");
const CHECKPOINT_EVERY = 100;

const argv = process.argv.slice(2);
const LIMIT = parseInt(argv.find((a) => a.startsWith("--limit="))?.split("=")[1] ?? "0", 10);
const ONLY = argv.find((a) => a.startsWith("--only="))?.split("=")[1] ?? null;
const FORCE = argv.includes("--force");
const DRY = argv.includes("--dry-run");

interface Sidecar {
  schema_version: "skill-access-sidecar@1";
  profiles: Record<string, AccessProfile>;
}

function loadSidecar(): Sidecar {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(SIDECAR_PATH, "utf8"));
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const s = raw as Record<string, unknown>;
      if (s.schema_version === "skill-access-sidecar@1"
        && typeof s.profiles === "object" && s.profiles !== null) {
        return { schema_version: "skill-access-sidecar@1", profiles: s.profiles as Record<string, AccessProfile> };
      }
    }
  } catch {
  }
  return { schema_version: "skill-access-sidecar@1", profiles: {} };
}

function saveSidecar(sidecar: Sidecar): void {
  fs.mkdirSync(path.dirname(SIDECAR_PATH), { recursive: true });
  const tmp = `${SIDECAR_PATH}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sidecar, null, 2)}\n`);
  fs.renameSync(tmp, SIDECAR_PATH);
}

function main(): void {
  const map = loadDataSourceMap();
  const skills = loadCorpus();
  const excludedLookup = loadExcludedCatalogLookup();
  const sidecar = loadSidecar();
  console.log(`🛰  access scanner (${SCANNER_VERSION}) — ${skills.length} corpus skills, map: ${Object.keys(map.modules).length} modules / ${map.gated_domains.length} gated domains`);

  let excludedSkipped = 0;
  const targets = skills.filter((s) => {
    if (!s.package?.zipPath) return false;
    if (!FORCE && isCanonicalSkillExcluded(s, excludedLookup)) {
      excludedSkipped += 1;
      return false;
    }
    if (ONLY !== null && !s.id.includes(ONLY) && !s.name.includes(ONLY)) return false;
    return true;
  });

  const queue = FORCE
    ? targets
    : targets.filter((s) => {
      const existing = sidecar.profiles[s.id] as { scanned_by?: string } | undefined;
      return existing === undefined || existing.scanned_by !== SCANNER_VERSION;
    });

  console.log(`   ${targets.length} with packages (${excludedSkipped} excluded skipped) · ${queue.length} to scan${FORCE ? " (--force)" : ""}${DRY ? " (dry-run)" : ""}`);
  let done = 0;
  let skipped = 0;
  let noZip = 0;
  let sinceCheckpoint = 0;
  let requiredCount = 0;
  const domainFreq = new Map<string, number>();

  for (const skill of queue) {
    if (LIMIT > 0 && done >= LIMIT) break;
    let bytes: Uint8Array;
    try {
      const abs = resolveStoredZipPath(skill.package?.zipPath ?? "");
      bytes = new Uint8Array(fs.readFileSync(abs));
    } catch {
      noZip += 1;
      skipped += 1;
      continue;
    }
    const entries = safeUnzip(bytes);
    if (entries === null) {
      noZip += 1;
      skipped += 1;
      continue;
    }
    const profile = scanAccessProfile(scannableFilesFromZip(entries, skill.package?.rootDir ?? ""), map);
    if (!DRY) sidecar.profiles[skill.id] = profile;
    done += 1;
    sinceCheckpoint += 1;
    if (profile.external_api.required) requiredCount += 1;
    for (const d of profile.domains) domainFreq.set(d, (domainFreq.get(d) ?? 0) + 1);
    if (sinceCheckpoint >= CHECKPOINT_EVERY && !DRY) {
      saveSidecar(sidecar);
      sinceCheckpoint = 0;
      console.log(`   … ${done}/${queue.length} scanned (checkpoint written)`);
    }
  }

  if (!DRY) saveSidecar(sidecar);
  console.log(`\n✅ scanned ${done}, skipped ${skipped} (${noZip} unreadable/missing zips)`);
  console.log(`   external_api.required = true: ${requiredCount}/${done}`);
  const top = [...domainFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  console.log(`   top domains: ${top.map(([d, n]) => `${d}(${n})`).join(", ") || "—"}`);
  if (DRY) console.log(`   (dry-run — sidecar NOT written: ${SIDECAR_PATH})`);
  else console.log(`   sidecar: ${SIDECAR_PATH} (${Object.keys(sidecar.profiles).length} profiles)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error("❌ Fatal:", e);
    process.exit(1);
  }
}
