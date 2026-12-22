import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { streamingUnzipBounded } from "../crawlers/package.js";
import { resolveStoredZipPath } from "../crawlers/package-store.js";
import { entryPathOf } from "../crawlers/package-gate.js";
import type { CanonicalSkill, PackageFetchMethod, PackageFile } from "../identity/types.js";

const ENV_NAME_RE = /\b[A-Z][A-Z0-9_]{2,}_(?:API_?KEY|TOKEN|SECRET|ACCESS_KEY|APP_KEY|CLIENT_ID)\b/g;

export function extractEnvVarNames(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(ENV_NAME_RE)) {
    const token = match[0];
    if (token && !token.startsWith("EXAMPLE_") && !token.startsWith("YOUR_")) {
      seen.add(token);
    }
  }
  return [...seen].slice(0, 20);
}

const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;

export interface ExtractedSkillPackage {
  skillMd: string;
  skillMdSource: "zip" | "db-version" | "description" | "empty";
  entryPath: string | null;
  files: PackageFile[];
  zipPath: string | null;
  envVars: string[];
  packageFetchMethod: PackageFetchMethod | "none";
  packageCompleteness: "complete" | "partial" | "content-only";
  packageIncompleteReason: string | null;
  omittedFileCount: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function normalizeRel(p: string): string {
  return p.replace(/^\/+|\/+$/g, "").toLowerCase();
}

function readZipEntryText(
  zipPath: string,
  relPath: string,
  rootDir: string,
  expectedSha256?: string,
  expectedSize?: number,
): string | null {
  try {
    const abs = resolveStoredZipPath(zipPath);
    if (!fs.existsSync(abs)) return null;
    const buf = new Uint8Array(fs.readFileSync(abs));
    const relNorm = normalizeRel(relPath);
    const rootNorm = normalizeRel(rootDir);
    const scopedTarget = rootNorm ? `${rootNorm}/${relNorm}` : relNorm;

    const scoped = streamingUnzipBounded(buf, {
      maxFileBytes: MAX_SKILL_MD_BYTES,
      failOnFileOversize: true,
      filter: (name) => {
        const n = normalizeRel(name);
        if (rootNorm) {
          return n === scopedTarget || n.endsWith(`/${scopedTarget}`);
        }
        const parts = n.split("/");
        return n === relNorm || (parts.length === relNorm.split("/").length + 1 && n.endsWith(`/${relNorm}`));
      },
    });
    const scopedEntries = scoped.ok ? scoped.entries : {};

    const pickBest = (entries: Record<string, Uint8Array>): string | null => {
      const pairs = Object.entries(entries);
      if (pairs.length === 0) return null;
      if (expectedSha256) {
        for (const [, bytes] of pairs) {
          if (sha256Hex(bytes) === expectedSha256) {
            return Buffer.from(bytes).toString("utf8");
          }
        }

        return null;
      }
      if (expectedSize !== undefined) {
        for (const [, bytes] of pairs) {
          if (bytes.byteLength === expectedSize) {
            return Buffer.from(bytes).toString("utf8");
          }
        }
      }

      pairs.sort((a, b) => a[0].length - b[0].length);
      return Buffer.from(pairs[0][1]).toString("utf8");
    };

    const scopedHit = pickBest(scopedEntries);
    if (scopedHit !== null) return scopedHit;

    if (expectedSha256) {
      const fallback = streamingUnzipBounded(buf, {
        maxFileBytes: MAX_SKILL_MD_BYTES,
        failOnFileOversize: true,
        filter: (name) => {
          const n = normalizeRel(name);
          return n === relNorm || n.endsWith(`/${relNorm}`);
        },
      });
      if (fallback.ok) {
        for (const [, bytes] of Object.entries(fallback.entries)) {
          if (sha256Hex(bytes) === expectedSha256) {
            return Buffer.from(bytes).toString("utf8");
          }
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

export function extractSkillPackage(skill: CanonicalSkill): ExtractedSkillPackage {
  const pkg = skill.package;
  const files = pkg?.files ?? [];
  const zipPath = pkg?.zipPath ?? null;
  const rootDir = pkg?.rootDir ?? "";
  const entryPath = pkg && files.length > 0 ? entryPathOf(pkg) : null;

  const metaEntry = entryPath
    ? files.find((f) => normalizeRel(f.path) === normalizeRel(entryPath))
    : undefined;

  let skillMd = "";
  let skillMdSource: ExtractedSkillPackage["skillMdSource"] = "empty";

  if (zipPath && entryPath) {
    const fromZip = readZipEntryText(zipPath, entryPath, rootDir, metaEntry?.sha256, metaEntry?.size);
    if (fromZip && fromZip.trim().length > 0) {
      skillMd = fromZip;
      skillMdSource = "zip";
    }
  }

  if (!skillMd && zipPath && !entryPath) {
    const direct = readZipEntryText(zipPath, "SKILL.md", rootDir);
    if (direct && direct.trim().length > 0) {
      skillMd = direct;
      skillMdSource = "zip";
    }
  }

  if (!skillMd) {
    const versionContent = skill.versions[0]?.content ?? "";
    if (versionContent.trim().length > 0) {
      skillMd = versionContent;
      skillMdSource = "db-version";
    } else if (skill.description.trim().length > 0) {
      skillMd = skill.description;
      skillMdSource = "description";
    }
  }

  const envVars = extractEnvVarNames(`${skill.description}\n${skillMd}`);
  const primaryIncompleteReason =
    skill.provenance.sources.find((s) => s.packageIncompleteReason)?.packageIncompleteReason ?? null;
  const hasZip = skillMdSource === "zip" && !!pkg;
  const packageFetchMethod: ExtractedSkillPackage["packageFetchMethod"] = hasZip
    ? (pkg.fetchMethod ?? "zip")
    : "none";
  const packageCompleteness: ExtractedSkillPackage["packageCompleteness"] = hasZip
    ? (pkg.completeness ?? "complete")
    : "content-only";
  const packageIncompleteReason = hasZip
    ? (pkg.incompleteReason ?? null)
    : primaryIncompleteReason;
  const omittedFileCount = hasZip ? (pkg.omittedFileCount ?? 0) : 0;

  return {
    skillMd,
    skillMdSource,
    entryPath,
    files,
    zipPath,
    envVars,
    packageFetchMethod,
    packageCompleteness,
    packageIncompleteReason,
    omittedFileCount,
  };
}
