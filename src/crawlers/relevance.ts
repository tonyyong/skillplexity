import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";

export const CURATION_DIR = process.env.SKILLPLEXITY_CURATION_DIR || path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), "../../data/curation");

function loadTerms(file: string): string[] {
  const p = path.join(CURATION_DIR, file);
  if (!fs.existsSync(p)) return [];
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf-8")) as { terms?: string[] };
    return (j.terms ?? []).map((t) => t.toLowerCase());
  } catch {
    return [];
  }
}

export const INVESTMENT_SEEDS: string[] = loadTerms("relevance-seeds.json");

export const BLOCKLIST: string[] = loadTerms("relevance-blocklist.json");

export const PROTECTED: string[] = loadTerms("relevance-protected.json");

export function isBlocklisted(text: string): boolean {
  const t = (text || "").toLowerCase();
  return t !== "" && BLOCKLIST.some((b) => t.includes(b));
}

export function isInvestmentRelevant(text: string): boolean {
  const t = (text || "").toLowerCase();
  if (!t) return false;
  if (PROTECTED.some((p) => p !== "" && t.includes(p))) return true;
  if (BLOCKLIST.some((b) => t.includes(b))) return false;
  return INVESTMENT_SEEDS.some((s) => t.includes(s));
}
