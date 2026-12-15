import { createHash } from "crypto";
import type { StructuralFingerprint, RawSkill } from "../types.js";

export function computeStructuralFingerprint(skill: RawSkill): StructuralFingerprint {
  const normalized = normalizeContent(skill.content);

  return {
    contentHash: computeSHA256(normalized),
    structureHash: computeStructureHash(skill.content),
    fuzzyHash: computeSimHash(normalized),
    tokenCount: new Set(tokenize(normalized)).size,
  };
}

export function fingerprintText(text: string): { fuzzyHash: string; tokenCount: number } {
  return { fuzzyHash: computeSimHash(text), tokenCount: new Set(tokenize(text)).size };
}

function normalizeContent(content: string): string {
  return content
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/<!--.*?-->/gs, "")
    .replace(/\/\/.*$/gm, "")
    .trim();
}

function computeSHA256(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

function computeStructureHash(content: string): string {
  const structure = content
    .replace(/^#+ .+$/gm, "#")
    .replace(/^- .+$/gm, "-")
    .replace(/^```[\s\S]*?```/gm, "```")
    .replace(/\s+/g, " ")
    .trim();

  return createHash("sha256").update(structure, "utf-8").digest("hex");
}

function computeSimHash(content: string, hashBits: number = 64): string {
  const tokens = tokenize(content);
  const shingles = createShingles(tokens, 3);

  const vector = new Array(hashBits).fill(0);

  for (const shingle of shingles) {
    const hash = simpleHash(shingle, hashBits);
    for (let i = 0; i < hashBits; i++) {
      if ((hash >>> i) & 1) {
        vector[i] += 1;
      } else {
        vector[i] -= 1;
      }
    }
  }

  let fingerprint = 0n;
  for (let i = 0; i < hashBits; i++) {
    if (vector[i] > 0) {
      fingerprint |= 1n << BigInt(i);
    }
  }

  return fingerprint.toString(16).padStart(hashBits / 4, "0");
}

export function tokenize(content: string): string[] {
  return content
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function createShingles(tokens: string[], n: number): string[] {
  const shingles: string[] = [];
  for (let i = 0; i <= tokens.length - n; i++) {
    shingles.push(tokens.slice(i, i + n).join(" "));
  }
  return shingles;
}

function simpleHash(str: string, bits: number): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash + char) | 0;
  }
  return Math.abs(hash) % (2 ** bits);
}

const DEGENERATE_FUZZY_RE = /^0+$/;

export function computeFuzzySimilarity(hash1: string, hash2: string): number {
  if (DEGENERATE_FUZZY_RE.test(hash1) || DEGENERATE_FUZZY_RE.test(hash2)) {
    return 0;
  }
  const bigInt1 = BigInt(`0x${hash1}`);
  const bigInt2 = BigInt(`0x${hash2}`);

  let xor = bigInt1 ^ bigInt2;

  let hammingDistance = 0;
  while (xor > 0n) {
    hammingDistance += Number(xor & 1n);
    xor >>= 1n;
  }

  const totalBits = hash1.length * 4;
  return 1 - hammingDistance / totalBits;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {

    const maxLen = Math.max(a.length, b.length);
    while (a.length < maxLen) a.push(0);
    while (b.length < maxLen) b.push(0);
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return 0;

  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}
