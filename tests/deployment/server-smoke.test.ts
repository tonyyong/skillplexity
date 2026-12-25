import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChromeBinary, runBrowserE2E } from "../../src/pipeline/e2e-browser.js";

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
        ENABLE_FILE_INSPECTION: "false",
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
    const health = (await healthRes.json()) as {
      ok: boolean;
      objects: number;
      hybridSearchReady: boolean;
      hybridSearchWarmed: boolean;
      fileInspectionEnabled: boolean;
      packageStorageConfigured: boolean;
      gcsBucket?: unknown;
    };
    expect(health.ok).toBe(true);
    expect(typeof health.packageStorageConfigured).toBe("boolean");
    expect("gcsBucket" in health).toBe(false);
    expect(JSON.stringify(health)).not.toContain("/");
    expect(health.objects).toBe(15);
    expect(health.hybridSearchReady).toBe(false);
    expect(health.hybridSearchWarmed).toBe(false);
    expect(health.fileInspectionEnabled).toBe(false);

    const indexRes = await fetch(`${baseUrl}/`);
    expect(indexRes.status).toBe(200);
    const html = await indexRes.text();
    expect(html).toContain("Skillplexity");
    expect(html).toContain("Investor Skill Library");
    expect(html).toContain("#/connect");
    expect(html).not.toContain("cytoscape");
    expect(html).not.toContain("#/eval");

    const jsRes = await fetch(`${baseUrl}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("javascript");
    const jsText = await jsRes.text();
    expect(jsText).toContain("renderConnect");
    expect(jsText).toContain("serverMethodsToInstallOptions");
    expect(jsText).not.toContain("buildSourceInstallOptions");
    expect(jsText).toContain("/api/objects/");
    expect(jsText).not.toContain("INSTALL_AGENTS");

    const i18nRes = await fetch(`${baseUrl}/i18n/zh.json`);
    expect(i18nRes.status).toBe(200);
    expect(i18nRes.headers.get("content-type")).toContain("application/json");
    const zhDict = (await i18nRes.json()) as { navLibrary?: string; navConnect?: string };
    expect(typeof zhDict.navLibrary).toBe("string");
    expect(typeof zhDict.navConnect).toBe("string");

    const browseRes = await fetch(`${baseUrl}/api/objects/search?limit=5`);
    expect(browseRes.status).toBe(200);
    const browse = (await browseRes.json()) as {
      total: number;
      data: { objectId: string; primarySkillId: string; versions: { versionId: string }[] }[];
    };
    expect(browse.total).toBe(15);
    expect(browse.data.length).toBe(5);

    const first = browse.data[0];
    const skillId = first.primarySkillId;
    const accessRes = await fetch(`${baseUrl}/skills/${encodeURIComponent(skillId)}/access`);
    expect(accessRes.status).toBe(200);

    const primaryDocAllowed = await fetch(`${baseUrl}/skills/${encodeURIComponent(skillId)}/file?path=SKILL.md`);
    expect(primaryDocAllowed.status).toBe(200);
    expect((await primaryDocAllowed.text()).length).toBeGreaterThan(0);

    const companionBlocked = await fetch(
      `${baseUrl}/skills/${encodeURIComponent(skillId)}/file?path=scripts/not-primary.py`,
    );
    expect(companionBlocked.status).toBe(403);

    const zipBlocked = await fetch(`${baseUrl}/skills/${encodeURIComponent(skillId)}/package.zip`);
    expect(zipBlocked.status).toBe(403);

    const verZipBlocked = await fetch(
      `${baseUrl}/objects/${encodeURIComponent(first.objectId)}/versions/${encodeURIComponent(first.versions[0].versionId)}/package.zip`,
    );
    expect(verZipBlocked.status).toBe(403);

    const installRes = await fetch(`${baseUrl}/api/objects/${encodeURIComponent(first.objectId)}/install`);
    expect(installRes.status).toBe(200);
    expect(installRes.headers.get("cache-control")).toBe("no-store");
    const installJson = (await installRes.json()) as { installation: { status: string; reason: string } };
    expect(installJson.installation.status).toBe("link_only");
    expect(installJson.installation.reason).toBe("agent_required");

    const mcpInit = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "smoke", version: "1.0.0" },
        },
      }),
    });
    expect(mcpInit.status).toBe(200);
    expect(mcpInit.headers.get("content-type")).toContain("application/json");

    const mcpGet = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "inspect_skills", arguments: { objectIds: [first.objectId] } },
      }),
    });
    expect(mcpGet.status).toBe(200);
    const mcpGetRaw = await mcpGet.text();
    expect(mcpGetRaw).not.toContain("zip_key");
    expect(mcpGetRaw).not.toContain("file_tree_json");

    const mcpBadOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Origin: "https://untrusted.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(mcpBadOrigin.status).toBe(403);

    const mcpUnsupported = await fetch(`${baseUrl}/mcp`, { method: "PUT" });
    expect(mcpUnsupported.status).toBe(405);

    const oversized = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { pad: "x".repeat(300_000) } }),
    });
    expect(oversized.status).toBe(413);

    const faviconSvg = await fetch(`${baseUrl}/favicon.svg`);
    expect(faviconSvg.status).toBe(200);
    expect(faviconSvg.headers.get("content-type")).toContain("image/svg+xml");
    expect(await faviconSvg.text()).toContain("<svg");

    const faviconIco = await fetch(`${baseUrl}/favicon.ico`);
    expect(faviconIco.status).toBe(200);
    expect(faviconIco.headers.get("content-type")).toContain("image/x-icon");
    const icoBytes = new Uint8Array(await faviconIco.arrayBuffer());
    expect(Array.from(icoBytes.slice(0, 4))).toEqual([0, 0, 1, 0]);

    const robotsTxt = await fetch(`${baseUrl}/robots.txt`);
    expect(robotsTxt.status).toBe(200);
    expect(robotsTxt.headers.get("content-type")).toContain("text/plain");
    expect(await robotsTxt.text()).toContain("User-agent: *");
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
      "docs/skill-lab-api.md",
      "skills/find-investment-skills/SKILL.md",
      ".github/ISSUE_TEMPLATE/content-removal.yml",
    ];
    for (const rel of requiredFiles) {
      expect(fs.existsSync(path.join(PROJECT_ROOT, rel)), `missing ${rel}`).toBe(true);
    }

    const demoSize = fs.statSync(path.join(PROJECT_ROOT, "data/demo/skills-demo.db")).size;
    expect(demoSize).toBeLessThan(500 * 1024);

    const dockerfile = fs.readFileSync(path.join(PROJECT_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("FROM node:24-bookworm-slim");
    expect(dockerfile).toContain("npm run build");
    expect(dockerfile).toContain("dist/server/index.js");
    expect(dockerfile).not.toContain("ENABLE_PACKAGE_DOWNLOAD");
    expect(dockerfile).toContain("ENABLE_FILE_INSPECTION=false");
    expect(dockerfile).not.toContain("atlas-builder");
  });

  const chromeBin = findChromeBinary();
  it.skipIf(!chromeBin)(
    "passes real headless Chrome Layer 4 E2E against live demo server",
    async () => {
      const report = await runBrowserE2E({
        targetUrl: baseUrl,
        chromePath: chromeBin ?? undefined,
        perLang: 1,
        maxDetails: 4,
        seed: 42,
      });
      expect(report.pageErrors).toEqual([]);
      expect(report.consoleErrors).toEqual([]);
      expect(report.httpErrors).toEqual([]);
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.ok).toBe(true);
    },
    45_000,
  );
});
