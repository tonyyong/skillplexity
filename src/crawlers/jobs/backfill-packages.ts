#!/usr/bin/env node
import "../../core/env.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCorpus, saveCorpus, upsertSkills } from "../corpus.js";
import { backfillPackages } from "../backfill.js";
import { loadExcludedCatalogLookup } from "../exclusions.js";
import { writeRemovals } from "../removals.js";
import type { CanonicalSkill, Platform } from "../../identity/types.js";

const AUDIT_CONFIG_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../config/audit.json");

function loadAuditDefaults(): { ruleVersion: number; maxPackageAttempts: number } {
  try {
    const raw = JSON.parse(fs.readFileSync(AUDIT_CONFIG_FILE, "utf8")) as {
      ruleVersion?: unknown;
      maxPackageAttempts?: unknown;
    };
    return {
      ruleVersion: typeof raw.ruleVersion === "number" && Number.isInteger(raw.ruleVersion) ? raw.ruleVersion : 9,
      maxPackageAttempts:
        typeof raw.maxPackageAttempts === "number" && Number.isInteger(raw.maxPackageAttempts) && raw.maxPackageAttempts >= 1
          ? raw.maxPackageAttempts
          : 3,
    };
  } catch {
    return { ruleVersion: 9, maxPackageAttempts: 3 };
  }
}

function parkUndeliverable(
  skills: CanonicalSkill[],
  purgedIds: string[],
  cfg: { ruleVersion: number; maxPackageAttempts: number },
): number {
  const gone = new Set(purgedIds);
  const now = new Date().toISOString();
  let parked = 0;
  for (const skill of skills) {
    if (!gone.has(skill.id)) continue;
    skill.audit = {
      ruleVersion: cfg.ruleVersion,
      stage: "pending-review",
      verdict: "incomplete",
      reason: {
        code: "evidence-unavailable",
        detail: `every source struck out ×${cfg.maxPackageAttempts}; never delivered a package — parked for review (rerun backfill with --force to retry)`,
      },
      defect: "undeliverable",
      evidenceSource: "summary",
      truncatedSummary: skill.audit?.truncatedSummary ?? false,
      evidenceHash: null,
      retry: { retryable: false, attempts: cfg.maxPackageAttempts, maxAttempts: cfg.maxPackageAttempts },
      decidedBy: "rule",
      included: false,
      softHidden: true,
      decidedAt: now,
    };
    parked += 1;
  }
  return parked;
}

const onlyArg = process.argv.find((a) => a.startsWith("--source="));
const ONLY = onlyArg ? (onlyArg.split("=")[1] as Platform) : null;
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const LIMIT = limitArg ? parseInt(limitArg.split("=")[1], 10) : 0;
const FORCE = process.argv.includes("--force");

const SOFT_PURGE = process.argv.includes("--soft-purge");
const PURGE_GONE = process.argv.includes("--purge-gone");

async function main() {
  const config = loadAuditDefaults();
  console.log("📦 Package backfill\n");
  const purgeFlag = SOFT_PURGE ? " --soft-purge" : PURGE_GONE ? " --purge-gone" : "";
  if (ONLY || LIMIT || FORCE || purgeFlag) {
    console.log(`   (scoped to --source=${ONLY ?? "all"}${LIMIT ? ` --limit=${LIMIT}` : ""}${FORCE ? " --force" : ""}${purgeFlag})\n`);
  }

  const skills = loadCorpus();
  const excludedLookup = loadExcludedCatalogLookup();

  const { counts, processed, excludedSkipped, purgedIds, unflushedDirtySkills } = await backfillPackages(skills, {
    force: FORCE,
    only: ONLY,
    limit: LIMIT,
    maxAttempts: config.maxPackageAttempts,
    purgeGone: SOFT_PURGE || PURGE_GONE,
    excludedLookup,
    onCheckpoint: (n, dirty) => {
      upsertSkills(dirty);
      if (n % 100 === 0) {
        console.log(`   [backfill] checkpoint ${n} processed`);
      }
    },
  });

  let working = skills;
  if (purgedIds.length > 0) {
    if (SOFT_PURGE) {
      parkUndeliverable(skills, purgedIds, config);
      console.log(`   parked ${purgedIds.length} undeliverable skill(s) for review (rows kept -- P1 soft purge)`);
    } else {
      const kill = new Set(purgedIds);
      working = skills.filter((s) => !kill.has(s.id));
      writeRemovals("purged", skills.filter((s) => kill.has(s.id))
        .map((s) => ({ id: s.id, name: s.name, reason: "undeliverable: every source struck out x3, never delivered a package" })));
      console.log(`   purged ${purgedIds.length} undeliverable skills (all sources struck out x3, never downloadable)`);
    }
  }

  if (working !== skills) {
    saveCorpus(working);
  } else if (purgedIds.length > 0) {
    const parkedIds = new Set(purgedIds);
    const toSave = new Map<string, (typeof skills)[number]>();
    for (const s of unflushedDirtySkills) toSave.set(s.id, s);
    for (const s of skills) {
      if (parkedIds.has(s.id)) toSave.set(s.id, s);
    }
    upsertSkills([...toSave.values()]);
  } else if (unflushedDirtySkills.length > 0) {
    upsertSkills(unflushedDirtySkills);
  }

  console.log(`\n\n${"=".repeat(60)}`);
  console.log(`✅ backfill-packages: ${processed} processed, ${excludedSkipped} skipped (excluded)${processed > 0 || purgedIds.length > 0 ? " (saved)" : " (no changes)"}`);
  console.log(`   (✓=zip persisted  ✗gone=upstream deleted(404/410)  ≈=transient fail(retried next run)  ≈≈=content-hash only  ∔=skipped/kept/capped  🗑=purged)`);
  for (const [k, v] of Object.entries(counts)) {
    console.log(`   ${k.padEnd(10)} persisted=${v.ok} gone=${v.gone} transientFail=${v.fail} contentOnly=${v.contentOnly} skipped=${v.skip} purged=${v.purged}`);
  }
  console.log(`${"=".repeat(60)}`);
}

main().catch((e) => { console.error("❌ Fatal:", e); process.exit(1); });
