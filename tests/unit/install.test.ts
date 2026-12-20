import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { initV3Schema } from "../../src/core/db.js";
import {
  InstallResolver,
  validatePublicHttpsUrl,
  type ProviderProbeFetcher,
  type ProviderProbeRequest,
} from "../../src/server/install.js";
import {
  canonicalizeSkillHubUrl,
  deriveCanonicalSourceAuthor,
  repairV3Sources,
} from "../../src/pipeline/repair-sources.js";
import { shouldReplaceSkillhubUrl } from "../../src/crawlers/jobs/crawl-skillhub.js";
import { applySkillHubEnrichment, type SkillHubEnrichResult } from "../../src/crawlers/enrich.js";
import type { CanonicalSkill } from "../../src/identity/types.js";
import {
  extractClientKey,
  SlidingWindowRateLimiter,
} from "../../src/server/rate-limit.js";

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

function createFixtureDb(): { db: DatabaseSync; tmpDir: string; optOutPath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-install-unit-"));
  const dbPath = path.join(tmpDir, "fixture.db");
  const optOutPath = path.join(tmpDir, "opt-out.json");
  const db = new DatabaseSync(dbPath);
  initV3Schema(db);
  return { db, tmpDir, optOutPath };
}

function seedObject(
  db: DatabaseSync,
  opts: {
    objectId: string;
    primaryVersionId: string;
    name?: string;
    author?: string;
  },
): void {
  db.prepare(
    `INSERT INTO objects (
      object_id, name, author, summary, primary_version_id, group_kind,
      content_type, auth_tier, cost_status, access_pricing, verification_level,
      language, quality_score, downloads, installs, source_count, version_count,
      first_seen, last_updated, links_json, decision_meta_json, embedding
    ) VALUES (?, ?, ?, ?, ?, 'single', 'tool', 'no', 'free', 'free', 'code-inspected',
              'en', 3, 100, 0, 1, 1, '2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z', '[]', '{}', ?)`,
  ).run(
    opts.objectId,
    opts.name ?? "Demo Skill",
    opts.author ?? "alice",
    "Demo summary",
    opts.primaryVersionId,
    new Uint8Array(772),
  );
}

function seedVersion(
  db: DatabaseSync,
  opts: {
    versionId: string;
    objectId: string;
    skillId?: string;
    versionLabel?: string;
    isPrimary?: number;
    rootDir?: string;
    fileTree?: { path: string; size: number }[];
    frontmatterName?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO object_versions (
      version_id, object_id, skill_id, version_label, label_source, published_at,
      selection_reason, is_primary, downloads, skill_md, entry_path, root_dir,
      file_tree_json, fingerprint_json, zip_key, package_sha256, clean_package_sha256,
      skill_md_sha256, frontmatter_name, access_profile_json
    ) VALUES (?, ?, ?, ?, 'package-frontmatter', '2026-12-01T00:00:00Z',
              'sole-version', ?, 100, '# Skill', 'SKILL.md', ?, ?, '{}', NULL, NULL, NULL, NULL, ?, NULL)`,
  ).run(
    opts.versionId,
    opts.objectId,
    opts.skillId ?? `skill:${opts.versionId}`,
    opts.versionLabel ?? "1.0.0",
    opts.isPrimary ?? 1,
    opts.rootDir ?? "",
    JSON.stringify(opts.fileTree ?? [{ path: "SKILL.md", size: 120 }]),
    opts.frontmatterName === undefined ? "filing-reader" : opts.frontmatterName,
  );
}

function seedSource(
  db: DatabaseSync,
  opts: {
    objectId: string;
    versionId: string | null;
    platform: string;
    url: string;
    author?: string;
    license?: string | null;
    downloads?: number;
  },
): void {
  db.prepare(
    `INSERT INTO object_sources (
      object_id, version_id, platform, url, raw_id, author, downloads,
      stars, forks, license, safety_json, ai_eval_json, fetched_at
    ) VALUES (?, ?, ?, ?, '', ?, ?, NULL, NULL, ?, NULL, NULL, '2026-12-01T00:00:00Z')`,
  ).run(
    opts.objectId,
    opts.versionId,
    opts.platform,
    opts.url,
    opts.author ?? "alice",
    opts.downloads ?? 100,
    opts.license ?? "MIT",
  );
}

describe("unit: install resolver, URL safety, and rate limiter", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("rejects unsafe or hostile URLs during public HTTPS validation", () => {
    expect(validatePublicHttpsUrl("http://github.com/alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://user:pass@github.com/alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com:8443/alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://localhost/alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://localhost./alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://metadata.google.internal./v1")).toBeNull();
    expect(validatePublicHttpsUrl("https://127.0.0.1/alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://127.0.0.1./alice/repo")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com/alice/../bob")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com/alice/%2e%2e/bob")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com/alice/repo;rm")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com/alice/repo*")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com/alice/repo?foo=bar")).toBeNull();
    expect(validatePublicHttpsUrl("https://github.com/alice/repo")?.href).toBe("https://github.com/alice/repo");
  });

  it("verifies pinned GitHub commit subdir for codex and claude-code and rejects mutable refs", async () => {
    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    seedObject(db, { objectId: "obj:gh-pinned", primaryVersionId: "ver:gh1" });
    seedVersion(db, {
      versionId: "ver:gh1",
      objectId: "obj:gh-pinned",
      rootDir: "skills/sec-10k",
      frontmatterName: "sec-10k",
    });
    seedSource(db, {
      objectId: "obj:gh-pinned",
      versionId: "ver:gh1",
      platform: "github",
      url: `https://github.com/alice/fin-skills/blob/${COMMIT_A}/skills/sec-10k/SKILL.md`,
      author: "alice",
      license: "Apache-2.0",
    });

    seedObject(db, { objectId: "obj:gh-mutable", primaryVersionId: "ver:gh2" });
    seedVersion(db, { versionId: "ver:gh2", objectId: "obj:gh-mutable", frontmatterName: "sec-10k" });
    seedSource(db, {
      objectId: "obj:gh-mutable",
      versionId: "ver:gh2",
      platform: "github",
      url: "https://github.com/alice/fin-skills/blob/main/skills/sec-10k/SKILL.md",
      author: "alice",
    });

    const seenUrls: string[] = [];
    const fetchProvider: ProviderProbeFetcher = (req: ProviderProbeRequest) => {
      seenUrls.push(req.url);
      return Promise.resolve({
        status: 200,
        bodyText: JSON.stringify([{ name: "SKILL.md", type: "file" }]),
      });
    };

    const resolver = new InstallResolver({ fetchProvider, optOutPath, now: () => 1_700_000_000_000 });

    const codex = await resolver.resolve(db, { objectId: "obj:gh-pinned", agent: "codex" });
    expect(codex.ok).toBe(true);
    if (!codex.ok) return;
    expect(codex.response.installation.status).toBe("verified");
    expect(codex.response.installation.argv).toEqual([
      "npx",
      "skills",
      "add",
      `https://github.com/alice/fin-skills/tree/${COMMIT_A}/skills/sec-10k`,
      "-a",
      "codex",
    ]);
    expect(codex.response.installation.license).toBe("Apache-2.0");
    expect(seenUrls).toHaveLength(1);

    const claude = await resolver.resolve(db, { objectId: "obj:gh-pinned", agent: "claude-code" });
    expect(claude.ok).toBe(true);
    if (!claude.ok) return;
    expect(claude.response.installation.status).toBe("verified");
    expect(claude.response.installation.argv?.[5]).toBe("claude-code");
    expect(seenUrls).toHaveLength(1);

    const mutable = await resolver.resolve(db, { objectId: "obj:gh-mutable", agent: "codex" });
    expect(mutable.ok).toBe(true);
    if (!mutable.ok) return;
    expect(mutable.response.installation.status).toBe("link_only");
    expect(mutable.response.installation.reason).toBe("unpinned_version");
    expect(mutable.response.installation.argv).toBeNull();
    expect(seenUrls).toHaveLength(1);
  });

  it("downgrades multi-skill root repos and missing paths", async () => {
    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    seedObject(db, { objectId: "obj:multi", primaryVersionId: "ver:m1" });
    seedVersion(db, {
      versionId: "ver:m1",
      objectId: "obj:multi",
      rootDir: "",
      fileTree: [
        { path: "a/SKILL.md", size: 100 },
        { path: "b/SKILL.md", size: 100 },
      ],
      frontmatterName: "multi-a",
    });
    seedSource(db, {
      objectId: "obj:multi",
      versionId: "ver:m1",
      platform: "github",
      url: `https://github.com/alice/monorepo/tree/${COMMIT_A}`,
      author: "alice",
    });

    seedObject(db, { objectId: "obj:gone", primaryVersionId: "ver:g1" });
    seedVersion(db, { versionId: "ver:g1", objectId: "obj:gone", rootDir: "missing", frontmatterName: "gone-skill" });
    seedSource(db, {
      objectId: "obj:gone",
      versionId: "ver:g1",
      platform: "github",
      url: `https://github.com/alice/repo/blob/${COMMIT_A}/missing/SKILL.md`,
      author: "alice",
    });

    const fetchProvider: ProviderProbeFetcher = () => Promise.resolve({ status: 404, bodyText: "" });
    const resolver = new InstallResolver({ fetchProvider, optOutPath });

    const multi = await resolver.resolve(db, { objectId: "obj:multi", agent: "codex" });
    expect(multi.ok).toBe(true);
    if (!multi.ok) return;
    expect(multi.response.installation.status).toBe("link_only");
    expect(multi.response.installation.reason).toBe("ambiguous_source");
    expect(multi.response.installation.argv).toBeNull();

    const gone = await resolver.resolve(db, { objectId: "obj:gone", agent: "codex" });
    expect(gone.ok).toBe(true);
    if (!gone.ok) return;
    expect(gone.response.installation.status).toBe("unavailable");
    expect(gone.response.installation.reason).toBe("provider_removed");
    expect(gone.response.installation.sourceUrl).toBeNull();
    expect(gone.response.installation.argv).toBeNull();
  });

  it("verifies ClawHub for openclaw and rejects renamed slugs, mismatched owners, and hostile tokens", async () => {
    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    seedObject(db, { objectId: "obj:ch-ok", primaryVersionId: "ver:ch1" });
    seedVersion(db, { versionId: "ver:ch1", objectId: "obj:ch-ok", versionLabel: "1.2.3" });
    seedSource(db, {
      objectId: "obj:ch-ok",
      versionId: "ver:ch1",
      platform: "clawhub",
      url: "https://clawhub.ai/alice/filing-reader",
      author: "alice",
    });

    seedObject(db, { objectId: "obj:ch-renamed", primaryVersionId: "ver:ch2" });
    seedVersion(db, { versionId: "ver:ch2", objectId: "obj:ch-renamed", versionLabel: "1.0.0" });
    seedSource(db, {
      objectId: "obj:ch-renamed",
      versionId: "ver:ch2",
      platform: "clawhub",
      url: "https://clawhub.ai/alice/old-slug",
      author: "alice",
    });

    seedObject(db, { objectId: "obj:ch-owner-mismatch", primaryVersionId: "ver:ch3" });
    seedVersion(db, { versionId: "ver:ch3", objectId: "obj:ch-owner-mismatch", versionLabel: "1.0.0" });
    seedSource(db, {
      objectId: "obj:ch-owner-mismatch",
      versionId: "ver:ch3",
      platform: "clawhub",
      url: "https://clawhub.ai/alice/hijacked",
      author: "alice",
    });

    seedObject(db, { objectId: "obj:ch-hostile", primaryVersionId: "ver:ch4" });
    seedVersion(db, { versionId: "ver:ch4", objectId: "obj:ch-hostile", versionLabel: "--global" });
    seedSource(db, {
      objectId: "obj:ch-hostile",
      versionId: "ver:ch4",
      platform: "clawhub",
      url: "https://clawhub.ai/alice/safe-slug",
      author: "alice",
    });

    const seenClawUrls: string[] = [];
    const fetchProvider: ProviderProbeFetcher = (req) => {
      seenClawUrls.push(req.url);
      if (req.url.includes("slug=filing-reader") && req.url.includes("ownerHandle=alice")) {
        return Promise.resolve({
          status: 200,
          bodyText: JSON.stringify({
            skill: { slug: "filing-reader" },
            owner: { handle: "alice" },
            latestVersion: { version: "1.2.3" },
          }),
        });
      }
      if (req.url.includes("slug=old-slug")) {
        return Promise.resolve({
          status: 200,
          bodyText: JSON.stringify({
            skill: { slug: "different-slug" },
            owner: { handle: "alice" },
            latestVersion: { version: "1.0.0" },
          }),
        });
      }
      if (req.url.includes("slug=hijacked")) {
        return Promise.resolve({
          status: 200,
          bodyText: JSON.stringify({
            skill: { slug: "hijacked" },
            owner: { handle: "mallory" },
            latestVersion: { version: "1.0.0" },
          }),
        });
      }
      return Promise.resolve({ status: 404, bodyText: "" });
    };

    const resolver = new InstallResolver({ fetchProvider, optOutPath });

    const ok = await resolver.resolve(db, { objectId: "obj:ch-ok", agent: "openclaw" });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.response.installation.status).toBe("verified");
    expect(seenClawUrls.some((u) => u.includes("slug=filing-reader") && u.includes("ownerHandle=alice"))).toBe(true);
    expect(ok.response.installation.argv).toEqual([
      "openclaw",
      "skills",
      "install",
      "@alice/filing-reader",
      "--version",
      "1.2.3",
    ]);

    const codexFallback = await resolver.resolve(db, { objectId: "obj:ch-ok", agent: "codex" });
    expect(codexFallback.ok).toBe(true);
    if (!codexFallback.ok) return;
    expect(codexFallback.response.installation.status).toBe("link_only");
    expect(codexFallback.response.installation.reason).toBe("unsupported_agent");
    expect(codexFallback.response.installation.argv).toBeNull();

    const renamed = await resolver.resolve(db, { objectId: "obj:ch-renamed", agent: "openclaw" });
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(renamed.response.installation.status).toBe("link_only");
    expect(renamed.response.installation.reason).toBe("ambiguous_source");
    expect(renamed.response.installation.argv).toBeNull();

    const mismatch = await resolver.resolve(db, { objectId: "obj:ch-owner-mismatch", agent: "openclaw" });
    expect(mismatch.ok).toBe(true);
    if (!mismatch.ok) return;
    expect(mismatch.response.installation.status).toBe("link_only");
    expect(mismatch.response.installation.reason).toBe("ambiguous_source");

    const hostile = await resolver.resolve(db, { objectId: "obj:ch-hostile", agent: "openclaw" });
    expect(hostile.ok).toBe(true);
    if (!hostile.ok) return;
    expect(hostile.response.installation.status).toBe("link_only");
    expect(hostile.response.installation.reason).toBe("unpinned_version");
    expect(hostile.response.installation.argv).toBeNull();
  });

  it("handles duplicate version labels, tie-breaking by canonical URL, cache TTL, and transient check failures", async () => {
    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    seedObject(db, { objectId: "obj:dup-label", primaryVersionId: "ver:v1" });
    seedVersion(db, {
      versionId: "ver:v1",
      objectId: "obj:dup-label",
      versionLabel: "1.0.0",
      isPrimary: 1,
      rootDir: "alpha",
      frontmatterName: "dup-skill",
    });
    seedVersion(db, {
      versionId: "ver:v2",
      objectId: "obj:dup-label",
      versionLabel: "1.0.0",
      isPrimary: 0,
      rootDir: "beta",
      frontmatterName: "dup-skill",
    });
    seedSource(db, {
      objectId: "obj:dup-label",
      versionId: "ver:v1",
      platform: "github",
      url: `https://github.com/alice/z-repo/blob/${COMMIT_A}/alpha/SKILL.md`,
      downloads: 9999,
    });
    seedSource(db, {
      objectId: "obj:dup-label",
      versionId: "ver:v1",
      platform: "github",
      url: `https://github.com/alice/a-repo/blob/${COMMIT_A}/alpha/SKILL.md`,
      downloads: 1,
    });
    seedSource(db, {
      objectId: "obj:dup-label",
      versionId: "ver:v2",
      platform: "github",
      url: `https://github.com/alice/b-repo/blob/${COMMIT_B}/beta/SKILL.md`,
      downloads: 5,
    });

    let nowMs = 1_700_000_000_000;
    let calls = 0;
    let force503 = false;
    const fetchProvider: ProviderProbeFetcher = () => {
      calls += 1;
      if (force503) return Promise.resolve({ status: 503, bodyText: "unavailable" });
      return Promise.resolve({
        status: 200,
        bodyText: JSON.stringify([{ name: "SKILL.md", type: "file" }]),
      });
    };

    const resolver = new InstallResolver({
      fetchProvider,
      optOutPath,
      now: () => nowMs,
      cacheTtlMs: 300_000,
    });

    const noAgent = await resolver.resolve(db, { objectId: "obj:dup-label", versionId: "ver:v1", agent: null });
    expect(noAgent.ok).toBe(true);
    if (!noAgent.ok) return;
    expect(noAgent.response.installation.status).toBe("link_only");
    expect(noAgent.response.installation.reason).toBe("agent_required");
    expect(noAgent.response.installation.sourceUrl).toBe(
      `https://github.com/alice/a-repo/tree/${COMMIT_A}/alpha`,
    );
    expect(calls).toBe(0);

    const v2 = await resolver.resolve(db, { objectId: "obj:dup-label", versionId: "ver:v2", agent: "codex" });
    expect(v2.ok).toBe(true);
    if (!v2.ok) return;
    expect(v2.response.versionId).toBe("ver:v2");
    expect(v2.response.installation.status).toBe("verified");
    expect(v2.response.installation.sourceUrl).toBe(
      `https://github.com/alice/b-repo/tree/${COMMIT_B}/beta`,
    );
    expect(calls).toBe(1);

    const v2Cached = await resolver.resolve(db, { objectId: "obj:dup-label", versionId: "ver:v2", agent: "codex" });
    expect(v2Cached.ok).toBe(true);
    expect(calls).toBe(1);

    nowMs += 300_001;
    force503 = true;
    const v2Failed = await resolver.resolve(db, { objectId: "obj:dup-label", versionId: "ver:v2", agent: "codex" });
    expect(v2Failed.ok).toBe(true);
    if (!v2Failed.ok) return;
    expect(v2Failed.response.installation.status).toBe("link_only");
    expect(v2Failed.response.installation.reason).toBe("check_failed");
    expect(v2Failed.response.installation.argv).toBeNull();
    expect(calls).toBe(2);
  });

  it("enforces sliding-window rate limits with Retry-After recovery and hardened client key extraction", () => {
    let nowMs = 10_000;
    const limiter = new SlidingWindowRateLimiter({
      maxRequests: 2,
      windowMs: 10_000,
      now: () => nowMs,
    });

    expect(limiter.check("client-1").allowed).toBe(true);
    expect(limiter.check("client-1").allowed).toBe(true);
    const blocked = limiter.check("client-1");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    nowMs += 10_001;
    expect(limiter.check("client-1").allowed).toBe(true);

    expect(
      extractClientKey(
        new Headers({
          "x-forwarded-for": "1.2.3.4, 198.51.100.42",
        }),
      ),
    ).toBe("198.51.100.42");
    expect(
      extractClientKey(
        new Headers({
          "x-forwarded-for": "1.2.3.4, 198.51.100.42",
          "cf-connecting-ip": "203.0.113.55",
        }),
      ),
    ).toBe("203.0.113.55");
  });

  it("handles malformed ClawHub payloads, cross-platform GitHub owner conflicts, and non-takedown exclusions safely", async () => {
    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    seedObject(db, { objectId: "obj:ch-malformed", primaryVersionId: "ver:cm1" });
    seedVersion(db, { versionId: "ver:cm1", objectId: "obj:ch-malformed", versionLabel: "1.0.0" });
    seedSource(db, {
      objectId: "obj:ch-malformed",
      versionId: "ver:cm1",
      platform: "clawhub",
      url: "https://clawhub.ai/alice/malformed-resp",
      author: "alice",
    });

    seedObject(db, { objectId: "obj:gh-smp-conflict", primaryVersionId: "ver:gc1" });
    seedVersion(db, { versionId: "ver:gc1", objectId: "obj:gh-smp-conflict", rootDir: "s", frontmatterName: "s" });
    seedSource(db, {
      objectId: "obj:gh-smp-conflict",
      versionId: "ver:gc1",
      platform: "github",
      url: `https://github.com/alice/repo/blob/${COMMIT_A}/s/SKILL.md`,
      author: "alice",
    });
    seedSource(db, {
      objectId: "obj:gh-smp-conflict",
      versionId: "ver:gc1",
      platform: "skillsmp",
      url: `https://github.com/mallory/repo/blob/${COMMIT_A}/s/SKILL.md`,
      author: "mallory",
    });

    seedObject(db, { objectId: "obj:non-td-ok", primaryVersionId: "ver:nt1" });
    seedVersion(db, { versionId: "ver:nt1", objectId: "obj:non-td-ok", rootDir: "good", frontmatterName: "good" });
    seedSource(db, {
      objectId: "obj:non-td-ok",
      versionId: "ver:nt1",
      platform: "github",
      url: `https://github.com/org/monorepo/blob/${COMMIT_A}/good/SKILL.md`,
      author: "org",
    });
    db.prepare(
      `INSERT INTO excluded_fingerprints (
        fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
      ) VALUES ('fp-non-inv', 'obj:other', 's:other', 'Noise', 'https://github.com/org/monorepo', 'non-investment (p=0.10)', 0.1, 0.2, '2026-12-01T00:00:00Z')`,
    ).run();

    const fetchProvider: ProviderProbeFetcher = (req) => {
      if (req.provider === "clawhub") {
        return Promise.resolve({ status: 200, bodyText: "null" });
      }
      return Promise.resolve({
        status: 200,
        bodyText: JSON.stringify([{ name: "SKILL.md", type: "file" }]),
      });
    };

    const resolver = new InstallResolver({ fetchProvider, optOutPath });

    const malformed = await resolver.resolve(db, { objectId: "obj:ch-malformed", agent: "openclaw" });
    expect(malformed.ok).toBe(true);
    if (!malformed.ok) return;
    expect(malformed.response.installation.status).toBe("link_only");
    expect(malformed.response.installation.reason).toBe("check_failed");

    const conflict = await resolver.resolve(db, { objectId: "obj:gh-smp-conflict", agent: "codex" });
    expect(conflict.ok).toBe(true);
    if (!conflict.ok) return;
    expect(conflict.response.installation.status).toBe("link_only");
    expect(conflict.response.installation.reason).toBe("ambiguous_source");

    const notBlocked = await resolver.resolve(db, { objectId: "obj:non-td-ok", agent: "codex" });
    expect(notBlocked.ok).toBe(true);
    if (!notBlocked.ok) return;
    expect(notBlocked.response.installation.status).toBe("verified");
  });

  it("handles ownerless ClawHub /skills/<slug>, display-name authors, api.skillhub.cn normalization, antigravity/pi agents, and source repair", async () => {
    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    seedObject(db, { objectId: "obj:ch-skills-empty", primaryVersionId: "ver:cse1" });
    seedVersion(db, { versionId: "ver:cse1", objectId: "obj:ch-skills-empty", versionLabel: "2.0.4" });
    seedSource(db, {
      objectId: "obj:ch-skills-empty",
      versionId: "ver:cse1",
      platform: "clawhub",
      url: "https://clawhub.ai/skills/sec",
      author: "",
    });

    seedObject(db, { objectId: "obj:ch-skills-display", primaryVersionId: "ver:csd1" });
    seedVersion(db, { versionId: "ver:csd1", objectId: "obj:ch-skills-display", versionLabel: "1.1.0" });
    seedSource(db, {
      objectId: "obj:ch-skills-display",
      versionId: "ver:csd1",
      platform: "clawhub",
      url: "https://clawhub.ai/skills/valuation-analysis",
      author: "Frankski",
    });

    seedObject(db, { objectId: "obj:ch-skills-mismatch", primaryVersionId: "ver:csm1" });
    seedVersion(db, { versionId: "ver:csm1", objectId: "obj:ch-skills-mismatch", versionLabel: "2.0.4" });
    seedSource(db, {
      objectId: "obj:ch-skills-mismatch",
      versionId: "ver:csm1",
      platform: "clawhub",
      url: "https://clawhub.ai/skills/sec",
      author: "wrong-author",
    });

    seedObject(db, { objectId: "obj:ch-owner-display", primaryVersionId: "ver:cod1" });
    seedVersion(db, { versionId: "ver:cod1", objectId: "obj:ch-owner-display", versionLabel: "1.0.0" });
    seedSource(db, {
      objectId: "obj:ch-owner-display",
      versionId: "ver:cod1",
      platform: "clawhub",
      url: "https://clawhub.ai/westock-skills/westock-data",
      author: "galeqin(\u79e6\u4f73)",
    });

    seedObject(db, { objectId: "obj:sh-api", primaryVersionId: "ver:sha1" });
    seedVersion(db, { versionId: "ver:sha1", objectId: "obj:sh-api", versionLabel: "1.0.0" });
    seedSource(db, {
      objectId: "obj:sh-api",
      versionId: "ver:sha1",
      platform: "skillhub",
      url: "https://api.skillhub.cn/mysteel/mysteel-datasearch",
      author: "mysteel",
    });

    seedObject(db, { objectId: "obj:ssh-pinned", primaryVersionId: "ver:ssp1" });
    seedVersion(db, {
      versionId: "ver:ssp1",
      objectId: "obj:ssh-pinned",
      rootDir: "skills/okx-dex",
      frontmatterName: "okx-dex",
    });
    seedSource(db, {
      objectId: "obj:ssh-pinned",
      versionId: "ver:ssp1",
      platform: "skillssh",
      url: `https://github.com/okx/onchainos-skills/blob/${COMMIT_A}/skills/okx-dex/SKILL.md`,
      author: "okx",
    });

    const fetchProvider: ProviderProbeFetcher = (req) => {
      if (req.provider === "clawhub") {
        if (req.url.includes("slug=sec")) {
          return Promise.resolve({
            status: 200,
            bodyText: JSON.stringify({
              skill: { slug: "sec" },
              owner: { handle: "lkcair", displayName: "lkcair" },
              latestVersion: { version: "2.0.4" },
            }),
          });
        }
        if (req.url.includes("slug=valuation-analysis")) {
          return Promise.resolve({
            status: 200,
            bodyText: JSON.stringify({
              skill: { slug: "valuation-analysis" },
              owner: { handle: "frankski-dev", displayName: "Frankski" },
              latestVersion: { version: "1.1.0" },
            }),
          });
        }
        if (req.url.includes("slug=westock-data")) {
          return Promise.resolve({
            status: 200,
            bodyText: JSON.stringify({
              skill: { slug: "westock-data" },
              owner: { handle: "westock-skills", displayName: "galeqin(\u79e6\u4f73)" },
              latestVersion: { version: "1.0.0" },
            }),
          });
        }
      }
      if (req.provider === "github") {
        return Promise.resolve({
          status: 200,
          bodyText: JSON.stringify([{ name: "SKILL.md", type: "file" }]),
        });
      }
      return Promise.resolve({ status: 404, bodyText: "" });
    };

    const resolver = new InstallResolver({ fetchProvider, optOutPath });

    const secOk = await resolver.resolve(db, { objectId: "obj:ch-skills-empty", agent: "openclaw" });
    expect(secOk.ok).toBe(true);
    if (!secOk.ok) return;
    expect(secOk.response.installation.status).toBe("verified");
    expect(secOk.response.installation.publisher).toBe("lkcair");
    expect(secOk.response.installation.sourceUrl).toBe("https://clawhub.ai/lkcair/sec");
    expect(secOk.response.installation.argv).toEqual([
      "openclaw",
      "skills",
      "install",
      "@lkcair/sec",
      "--version",
      "2.0.4",
    ]);

    const valOk = await resolver.resolve(db, { objectId: "obj:ch-skills-display", agent: "openclaw" });
    expect(valOk.ok).toBe(true);
    if (!valOk.ok) return;
    expect(valOk.response.installation.status).toBe("verified");
    expect(valOk.response.installation.publisher).toBe("frankski-dev");
    expect(valOk.response.installation.argv).toEqual([
      "openclaw",
      "skills",
      "install",
      "@frankski-dev/valuation-analysis",
      "--version",
      "1.1.0",
    ]);

    const mismatch = await resolver.resolve(db, { objectId: "obj:ch-skills-mismatch", agent: "openclaw" });
    expect(mismatch.ok).toBe(true);
    if (!mismatch.ok) return;
    expect(mismatch.response.installation.status).toBe("link_only");
    expect(mismatch.response.installation.reason).toBe("ambiguous_source");
    expect(mismatch.response.installation.argv).toBeNull();

    const displayOk = await resolver.resolve(db, { objectId: "obj:ch-owner-display", agent: "openclaw" });
    expect(displayOk.ok).toBe(true);
    if (!displayOk.ok) return;
    expect(displayOk.response.installation.status).toBe("verified");
    expect(displayOk.response.installation.publisher).toBe("westock-skills");

    const shRes = await resolver.resolve(db, { objectId: "obj:sh-api", agent: "codex" });
    expect(shRes.ok).toBe(true);
    if (!shRes.ok) return;
    expect(shRes.response.installation.status).toBe("link_only");
    expect(shRes.response.installation.sourceUrl).toBe("https://skillhub.cn/skills/mysteel/mysteel-datasearch");
    expect(shRes.response.installation.argv).toBeNull();

    const agRes = await resolver.resolve(db, { objectId: "obj:ssh-pinned", agent: "antigravity" });
    expect(agRes.ok).toBe(true);
    if (!agRes.ok) return;
    expect(agRes.response.installation.status).toBe("verified");
    expect(agRes.response.installation.argv).toEqual([
      "npx",
      "skills",
      "add",
      `https://github.com/okx/onchainos-skills/tree/${COMMIT_A}/skills/okx-dex`,
      "-a",
      "antigravity",
    ]);

    const piRes = await resolver.resolve(db, { objectId: "obj:ssh-pinned", agent: "pi" });
    expect(piRes.ok).toBe(true);
    if (!piRes.ok) return;
    expect(piRes.response.installation.status).toBe("verified");
    expect(piRes.response.installation.argv?.[5]).toBe("pi");

    expect(canonicalizeSkillHubUrl("https://api.skillhub.cn/mysteel/mysteel-datasearch")).toBe(
      "https://skillhub.cn/skills/mysteel/mysteel-datasearch",
    );
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/mysteel-datasearch",
        "https://api.skillhub.cn/mysteel/mysteel-datasearch",
      ),
    ).toBe("https://skillhub.cn/skills/mysteel/mysteel-datasearch");
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/mysteel-datasearch",
        "skillhub:mysteel-datasearch",
        new Map([["mysteel-datasearch", "mysteel"]]),
      ),
    ).toBe("https://skillhub.cn/skills/mysteel/mysteel-datasearch");
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/mysteel-datasearch",
        "https://api.skillhub.cn/mysteel/other-slug",
      ),
    ).toBeNull();
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/kys42/stock-market-pro",
        "https://api.skillhub.cn/kys42/stock-market-pro",
        new Map([["stock-market-pro", { handle: "clawhub_kys42", slug: "stock-market-pro", ownerHandle: "kys42" }]]),
      ),
    ).toBe("https://skillhub.cn/skills/clawhub_kys42/stock-market-pro");
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/kys42/stock-market-pro",
        "https://api.skillhub.cn/kys42/stock-market-pro",
        new Map([["stock-market-pro", { handle: "other-org", slug: "stock-market-pro", ownerHandle: "someone-else" }]]),
      ),
    ).toBeNull();
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/stock-market-pro",
        "https://api.skillhub.cn/alice/stock-market-pro",
        new Map([["stock-market-pro", { handle: "bob", slug: "stock-market-pro", ownerHandle: "bob" }]]),
      ),
    ).toBe("https://skillhub.cn/skills/alice/stock-market-pro");
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/stock-market-pro",
        "https://api.skillhub.cn/kys42/stock-market-pro",
        new Map([["stock-market-pro", { handle: "clawhub_kys42", slug: "stock-market-pro", ownerHandle: "kys42" }]]),
      ),
    ).toBe("https://skillhub.cn/skills/clawhub_kys42/stock-market-pro");
    expect(
      shouldReplaceSkillhubUrl(
        "https://skillhub.cn/skills/clawhub_kys42/stock-market-pro",
        "https://skillhub.cn/skills/kys42/stock-market-pro",
        "stock-market-pro",
        true,
      ),
    ).toBe(false);
    const mockSkill = {
      author: "alice",
      provenance: { sources: [{ platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo", path: "skillhub:demo", repo: null, crawledAt: new Date(), githubMeta: null }] },
      versions: [],
      package: { source: { url: "https://skillhub.cn/skills/alice/demo" } },
    } as unknown as CanonicalSkill;
    const baseEnrich: SkillHubEnrichResult = {
      author: null,
      tags: [],
      githubMeta: {},
      safety: { rating: "benign", reports: [], capturedAt: "2026-12-15T00:00:00Z" },
      sourceEvaluation: null,
      versionChanges: null,
      canonicalPageUrl: "https://skillhub.cn/skills/bob/demo",
      canonicalNamespace: "bob",
      canonicalSlug: "demo",
      ownerHandle: "bob",
      upstreamUrl: null,
      upstreamOwner: null,
      githubProvenance: null,
    };
    applySkillHubEnrichment(mockSkill, baseEnrich);
    expect(mockSkill.provenance.sources[0].url).toBe("https://skillhub.cn/skills/alice/demo");
    applySkillHubEnrichment(mockSkill, {
      ...baseEnrich,
      canonicalPageUrl: "https://skillhub.cn/skills/clawhub_alice/demo",
      canonicalNamespace: "clawhub_alice",
      ownerHandle: "alice",
    });
    expect(mockSkill.provenance.sources[0].url).toBe("https://skillhub.cn/skills/clawhub_alice/demo");
    expect(deriveCanonicalSourceAuthor("clawhub", "https://clawhub.ai/westock-skills/westock-data", "galeqin(\u79e6\u4f73)")).toBe(
      "westock-skills",
    );
    const repaired = repairV3Sources(db, {
      clawhubHandles: new Map([
        ["sec", { handle: "lkcair", slug: "sec", displayName: "lkcair" }],
      ]),
    });
    expect(repaired.skillhubUrlsFixed).toBe(1);
    expect(repaired.clawhubUrlsResolved).toBe(1);
    expect(repaired.authorsFixed).toBeGreaterThanOrEqual(2);

    seedObject(db, { objectId: "obj:ch-ambig-a", primaryVersionId: "ver:cha1" });
    seedVersion(db, { versionId: "ver:cha1", objectId: "obj:ch-ambig-a" });
    seedSource(db, {
      objectId: "obj:ch-ambig-a",
      versionId: "ver:cha1",
      platform: "clawhub",
      url: "https://clawhub.ai/skills/finance",
      author: "anton-roos",
    });
    db.prepare("UPDATE object_sources SET raw_id = 'https://clawhub.ai/skills/finance' WHERE object_id = 'obj:ch-ambig-a'").run();
    seedObject(db, { objectId: "obj:ch-ambig-b", primaryVersionId: "ver:chb1" });
    seedVersion(db, { versionId: "ver:chb1", objectId: "obj:ch-ambig-b" });
    seedSource(db, {
      objectId: "obj:ch-ambig-b",
      versionId: "ver:chb1",
      platform: "clawhub",
      url: "https://clawhub.ai/skills/finance",
      author: "other-user",
    });
    const ambigRepaired = repairV3Sources(db, {
      clawhubHandles: new Map([
        ["finance|obj:obj:ch-ambig-a", { handle: "anton-roos", slug: "finance", displayName: "anton-roos" }],
      ]),
    });
    expect(ambigRepaired.clawhubUrlsResolved).toBe(1);
    const fixedAmbigA = db
      .prepare("SELECT url, raw_id FROM object_sources WHERE object_id = 'obj:ch-ambig-a'")
      .get() as { url: string; raw_id: string };
    expect(fixedAmbigA).toEqual({
      url: "https://clawhub.ai/anton-roos/finance",
      raw_id: "https://clawhub.ai/anton-roos/finance",
    });
    const untouchedAmbigB = db
      .prepare("SELECT url FROM object_sources WHERE object_id = 'obj:ch-ambig-b'")
      .get() as { url: string };
    expect(untouchedAmbigB.url).toBe("https://clawhub.ai/skills/finance");
    const untouchedHijack = db
      .prepare("SELECT url, author FROM object_sources WHERE object_id = 'obj:ch-skills-mismatch'")
      .get() as { url: string; author: string };
    expect(untouchedHijack).toEqual({
      url: "https://clawhub.ai/skills/sec",
      author: "wrong-author",
    });
    const repairedSh = db
      .prepare("SELECT url FROM object_sources WHERE object_id = 'obj:sh-api'")
      .get() as { url: string };
    expect(repairedSh.url).toBe("https://skillhub.cn/skills/mysteel/mysteel-datasearch");
    const repairedCh = db
      .prepare("SELECT url, author FROM object_sources WHERE object_id = 'obj:ch-owner-display'")
      .get() as { url: string; author: string };
    expect(repairedCh).toEqual({
      url: "https://clawhub.ai/westock-skills/westock-data",
      author: "westock-skills",
    });

    db.prepare(
      `INSERT INTO excluded_fingerprints (
        fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
      ) VALUES ('fp-td-ch', 'obj:ch-td', 's:td', 'Taken Down', 'https://clawhub.ai/lkcair/sec', 'takedown: author-opt-out', NULL, NULL, '2026-12-01T00:00:00Z')`,
    ).run();
    const blockedAfterCanon = await resolver.resolve(db, { objectId: "obj:ch-skills-empty", agent: "openclaw" });
    expect(blockedAfterCanon.ok).toBe(true);
    if (!blockedAfterCanon.ok) return;
    expect(blockedAfterCanon.response.installation.status).toBe("unavailable");

    seedObject(db, { objectId: "obj:gh-root-td", primaryVersionId: "ver:grt1" });
    seedVersion(db, {
      versionId: "ver:grt1",
      objectId: "obj:gh-root-td",
      rootDir: "skills/taken-down",
      frontmatterName: "taken-down",
    });
    seedSource(db, {
      objectId: "obj:gh-root-td",
      versionId: "ver:grt1",
      platform: "github",
      url: `https://github.com/okx/onchainos-skills/tree/${COMMIT_A}`,
      author: "okx",
    });
    db.prepare(
      `INSERT INTO excluded_fingerprints (
        fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
      ) VALUES ('fp-td-gh-sub', 'obj:gh-td', 's:gh-td', 'Taken Down Subdir', ?, 'takedown: author-opt-out', NULL, NULL, '2026-12-01T00:00:00Z')`,
    ).run(`https://github.com/okx/onchainos-skills/tree/${COMMIT_A}/skills/taken-down`);
    const blockedSubdir = await resolver.resolve(db, { objectId: "obj:gh-root-td", agent: "codex" });
    expect(blockedSubdir.ok).toBe(true);
    if (!blockedSubdir.ok) return;
    expect(blockedSubdir.response.installation.status).toBe("unavailable");

    seedObject(db, { objectId: "obj:gh-bench-conflict", primaryVersionId: "ver:gbc1" });
    seedVersion(db, {
      versionId: "ver:gbc1",
      objectId: "obj:gh-bench-conflict",
      rootDir: "skills/okx-dex",
      frontmatterName: "okx-dex",
    });
    seedSource(db, {
      objectId: "obj:gh-bench-conflict",
      versionId: "ver:gbc1",
      platform: "github",
      url: `https://github.com/lxyeternal/MalSkillBench/blob/${COMMIT_A}/Dataset/Skills/benign/okx-dex/SKILL.md`,
      author: "lxyeternal",
    });
    seedSource(db, {
      objectId: "obj:gh-bench-conflict",
      versionId: "ver:gbc1",
      platform: "github",
      url: `https://github.com/okx/onchainos-skills/blob/${COMMIT_A}/skills/okx-dex/SKILL.md`,
      author: "okx",
    });
    const noAgentBench = await resolver.resolve(db, { objectId: "obj:gh-bench-conflict" });
    expect(noAgentBench.ok).toBe(true);
    if (!noAgentBench.ok) return;
    expect(noAgentBench.response.installation.reason).toBe("agent_required");
    expect(noAgentBench.response.installation.sourceUrl).toContain("github.com/okx/onchainos-skills");

    const geminiBench = await resolver.resolve(db, { objectId: "obj:gh-bench-conflict", agent: "gemini-cli" });
    expect(geminiBench.ok).toBe(true);
    if (!geminiBench.ok) return;
    expect(geminiBench.response.installation.status).toBe("verified");
    expect(geminiBench.response.installation.argv).toEqual([
      "npx",
      "skills",
      "add",
      `https://github.com/okx/onchainos-skills/tree/${COMMIT_A}/skills/okx-dex`,
      "-a",
      "gemini-cli",
    ]);

    const hermesBench = await resolver.resolve(db, { objectId: "obj:gh-bench-conflict", agent: "hermes-agent" });
    expect(hermesBench.ok).toBe(true);
    if (!hermesBench.ok) return;
    expect(hermesBench.response.installation.status).toBe("verified");
    expect(hermesBench.response.installation.argv?.[5]).toBe("hermes-agent");
  });
});
