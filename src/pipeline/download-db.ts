import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { DEFAULT_V3_DB_PATH } from "../core/db.js";

const DEFAULT_RELEASE_URL =
  "https://github.com/tonyyong/skillplexity/releases/download/data-latest/skills-public-index.db.gz";

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

export async function downloadDatabase(
  url = process.env.SKILLS_DB_RELEASE_URL?.trim() || DEFAULT_RELEASE_URL,
  outPath = DEFAULT_V3_DB_PATH,
): Promise<{ outPath: string; bytes: number }> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download database from ${url}: HTTP ${res.status}`);
  }
  const raw = Buffer.from(await res.arrayBuffer());
  const isGzip = raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const content = isGzip ? zlib.gunzipSync(raw) : raw;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, outPath);
  return { outPath, bytes: content.byteLength };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = readArg("--url");
  const out = readArg("--out");
  downloadDatabase(url, out)
    .then((r) => {
      console.log(`Downloaded database (${(r.bytes / (1024 * 1024)).toFixed(2)} MB) to ${r.outPath}`);
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
