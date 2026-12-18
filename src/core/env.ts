import fs from "node:fs";
import path from "node:path";

export function loadEnv(): void {
  if (process.env.SKILLPLEXITY_ENV_FILE) { process.loadEnvFile(process.env.SKILLPLEXITY_ENV_FILE); return; }
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, ".env");
    if (fs.existsSync(candidate)) {
      try {
        process.loadEnvFile(candidate);
      } catch {
      }
      return;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

loadEnv();
