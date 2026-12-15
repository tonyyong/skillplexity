#!/usr/bin/env node
import "../core/env.js";
import * as child from "child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type StageName, type PipelineStatus,
  loadPipelineStatus, savePipelineStatus, newPipelineStatus,
  stageStart, stageComplete, stageSkip, recordStageError,
} from "../crawlers/state.js";
import { DAG, stageArgs } from "../crawlers/pipeline.js";

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const argv = process.argv.slice(2);
const LIMIT = (argv.find((a) => a.startsWith("--limit="))?.split("=")[1]) || "";
const RESUME = argv.includes("--resume");
const FROM = argv.find((a) => a.startsWith("--from="))?.split("=")[1];
const ONLY = argv.find((a) => a.startsWith("--only="))?.split("=")[1];

function runStage(status: PipelineStatus, name: StageName): Promise<number> {
  return new Promise((resolve) => {
    const script = `src/crawlers/jobs/${name}.ts`;
    const args = ["tsx", script, ...stageArgs(name, LIMIT)];
    stageStart(status, name);
    savePipelineStatus(status);
    console.log(`\n▶ ${name}  (npx ${args.join(" ")})`);

    const proc = child.spawn("npx", args, { stdio: "inherit", cwd: MODULE_ROOT });
    const heartbeat = setInterval(() => {
      const sr = status.stages[name];
      if (!sr) return;
      sr.lastHeartbeat = new Date().toISOString();
      sr.updatedAt = sr.lastHeartbeat;
      savePipelineStatus(status);
    }, 15000);

    proc.on("exit", (code) => {
      clearInterval(heartbeat);
      const exit = code ?? 1;
      stageComplete(status, name, exit);
      savePipelineStatus(status);
      console.log(`  ${exit === 0 ? "✓" : "✗"} ${name} exit=${exit}`);
      resolve(exit);
    });
    proc.on("error", (e) => {
      clearInterval(heartbeat);
      recordStageError(status, name, "spawn-error", e.message);
      stageComplete(status, name, 1);
      savePipelineStatus(status);
      resolve(1);
    });
  });
}

async function main(): Promise<void> {
  console.log("🧭 daily-crawl orchestrator");
  const allowed = ONLY ? (ONLY.split(",") as StageName[]) : DAG;
  const startIdx = FROM ? Math.max(0, DAG.indexOf(FROM as StageName)) : 0;

  let status: PipelineStatus;
  if (RESUME) {
    const prev = loadPipelineStatus();
    status = prev ?? newPipelineStatus(DAG);
    console.log(`   --resume: continuing run ${status.runId}`);
  } else {
    status = newPipelineStatus(DAG);
  }
  savePipelineStatus(status);

  for (let i = 0; i < DAG.length; i++) {
    const name = DAG[i];
    if (i < startIdx) { stageSkip(status, name, "before --from"); savePipelineStatus(status); continue; }
    if (!allowed.includes(name)) { stageSkip(status, name, "not in --only"); savePipelineStatus(status); continue; }
    if (RESUME) {
      const sr = status.stages[name];
      if (sr && (sr.status === "done" || sr.status === "skipped")) {
        console.log(`  · ${name}: already ${sr.status}, skipping`);
        continue;
      }
    }
    const exit = await runStage(status, name);
    if (exit !== 0) {

      recordStageError(status, name, "stage-failed", `non-zero exit ${exit}`);
      savePipelineStatus(status);
      console.log(`\n⚠️  stage ${name} failed (exit ${exit}) — logged + skipped, continuing.`);
      continue;
    }
  }

  const failed = DAG.filter((n) => status.stages[n]?.status === "failed");
  console.log(`\n✅ daily-crawl complete. status: data/runtime/pipeline-status.json (run ${status.runId})`);
  if (failed.length) console.log(`   ⚠️  failed stages (skipped, continued): ${failed.join(", ")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => { console.error("❌ Fatal:", e); process.exit(1); });
}
