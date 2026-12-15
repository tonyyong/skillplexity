import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("Could not allocate port"));
      });
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not become healthy at ${baseUrl} within ${timeoutMs}ms`);
}

describe("deployment smoke tests", () => {
  let proc: ChildProcess | null = null;
  let baseUrl = "";

  beforeAll(async () => {
    const port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const tsxBin = path.join(PROJECT_ROOT, "node_modules/.bin/tsx");
    proc = spawn(tsxBin, ["src/server/index.ts"], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        SKILLS_DB_PATH: path.join(PROJECT_ROOT, "data/demo/skills-demo.db"),
        ENABLE_PACKAGE_DOWNLOAD: "false",
        GEMINI_API_KEY: "",
      },
      stdio: "ignore",
    });
    await waitForHealth(baseUrl);
  });

  afterAll(() => {
    if (proc && !proc.killed) {
      proc.kill("SIGTERM");
    }
  });

  it("boots standalone server against demo DB and passes live HTTP smoke checks", async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; objects: number; hybridSearchReady: boolean };
    expect(health.ok).toBe(true);
    expect(health.objects).toBe(15);
    expect(health.hybridSearchReady).toBe(false);

    const indexRes = await fetch(`${baseUrl}/`);
    expect(indexRes.status).toBe(200);
    const html = await indexRes.text();
    expect(html).toContain("Skillplexity");
    expect(html).not.toContain("cytoscape");
    expect(html).not.toContain("#/eval");

    const jsRes = await fetch(`${baseUrl}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("javascript");

    const browseRes = await fetch(`${baseUrl}/objects/search?limit=5`);
    expect(browseRes.status).toBe(200);
    const browse = (await browseRes.json()) as { total: number; data: { primarySkillId: string }[] };
    expect(browse.total).toBe(15);
    expect(browse.data.length).toBe(5);

    const skillId = browse.data[0].primarySkillId;
    const accessRes = await fetch(`${baseUrl}/skills/${encodeURIComponent(skillId)}/access`);
    expect(accessRes.status).toBe(200);

    const zipBlocked = await fetch(`${baseUrl}/skills/${encodeURIComponent(skillId)}/package.zip`);
    expect(zipBlocked.status).toBe(403);
  });

  it("ships required open-source packaging, docs, and hygiene guarantees", () => {
    const requiredFiles = [
      "README.md",
      "README.zh-CN.md",
      "LICENSE",
      "NOTICE.md",
      "DATA_POLICY.md",
      "Dockerfile",
      ".dockerignore",
      ".gitignore",
      ".env.example",
      "data/demo/skills-demo.db",
      "data/opt-out-sources.json",
      "docs/architecture.md",
      "docs/pipeline.md",
      "docs/api.md",
      "docs/deployment.md",
      "deploy/com.skillplexity.daily-refresh.plist.example",
      ".github/ISSUE_TEMPLATE/content-removal.yml",
    ];
    for (const rel of requiredFiles) {
      expect(fs.existsSync(path.join(PROJECT_ROOT, rel)), `missing ${rel}`).toBe(true);
    }

    const demoSize = fs.statSync(path.join(PROJECT_ROOT, "data/demo/skills-demo.db")).size;
    expect(demoSize).toBeLessThan(500 * 1024);

    const dockerfile = fs.readFileSync(path.join(PROJECT_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM node:24-bookworm-slim");
    expect(dockerfile).toContain("ENABLE_PACKAGE_DOWNLOAD=false");
    expect(dockerfile).not.toContain("atlas-builder");
  });
});
