import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { resolveV3DbPath } from "../core/db.js";
import { formatInterfaceDeltaLogLine } from "../core/interface-catalog.js";
import { verifyInterfacesInDb } from "../core/interface-verifier.js";

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function readIntArg(flag: string, fallback: number): number {
  const raw = readArg(flag);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

async function main(): Promise<void> {
  const dbPath = readArg("--db") ?? resolveV3DbPath();
  const dryRun = process.argv.includes("--dry-run");
  const jsonOutput = process.argv.includes("--json");
  const allowSameDay = process.argv.includes("--allow-same-day");
  const pruneConfirmed = process.argv.includes("--prune-confirmed");
  const staleDays = readIntArg("--stale-days", 7);
  const concurrency = readIntArg("--concurrency", 8);
  const timeoutMs = readIntArg("--timeout-ms", 8_000);
  const limitRaw = readArg("--limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;

  const db = new DatabaseSync(dbPath, { readOnly: dryRun });
  try {
    const report = await verifyInterfacesInDb(db, {
      dryRun,
      staleDays,
      concurrency,
      timeoutMs,
      limit: limit && Number.isFinite(limit) && limit > 0 ? limit : undefined,
      allowSameDay,
      pruneConfirmed,
    });

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    const modeTag = dryRun ? "dry-run" : "apply";
    console.log(
      `[verify-interfaces] mode=${modeTag} checked=${report.checked} skippedFresh=${report.skippedFresh} ` +
        `upgraded=${report.upgraded.length} downgraded=${report.downgraded.length} ` +
        `deprecated=${report.deprecated.length} pendingDelete=${report.pendingDeleteCandidates.length} pruned=${report.prunedIds.length}`,
    );
    console.log(`[verify-interfaces] classes=${JSON.stringify(report.countsByClass)}`);
    if (report.upgraded.length > 0) {
      console.log(
        `[verify-interfaces] upgraded: ${report.upgraded.slice(0, 15).map((c) => `${c.interfaceId}:${c.prevStatus}->${c.nextStatus}(${c.errorClass})`).join(", ")}`,
      );
    }
    if (report.downgraded.length > 0) {
      console.log(
        `[verify-interfaces] downgraded: ${report.downgraded.slice(0, 15).map((c) => `${c.interfaceId}:${c.prevStatus}->${c.nextStatus}(${c.errorClass})`).join(", ")}`,
      );
    }
    if (report.deprecated.length > 0) {
      console.log(
        `[verify-interfaces] deprecated: ${report.deprecated.map((c) => `${c.interfaceId}(${c.errorClass})`).join(", ")}`,
      );
    }
    if (report.pendingDeleteCandidates.length > 0) {
      console.log(
        `[verify-interfaces] pending-delete (4+ strong dead): ${report.pendingDeleteCandidates.join(", ")}`,
      );
    }
    if (report.delta) {
      console.log(formatInterfaceDeltaLogLine(report.delta));
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(`[verify-interfaces] failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
