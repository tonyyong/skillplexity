import type { StageName } from "./state.js";

export const DAG: StageName[] = [
  "crawl-skillhub",
  "crawl-clawhub",
  "crawl-investment",
  "crawl-modelscope",
  "crawl-skillssh",
  "crawl-agentskill",
  "refresh-metadata",
  "backfill-packages",
  "scan-access",
];

export function stageArgs(name: StageName, limit = ""): string[] {
  if (name === "backfill-packages") return limit ? [`--limit=${limit}`] : ["--soft-purge"];
  return limit && name.startsWith("crawl-") ? [`--sample=${limit}`] : [];
}
