import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { initV3Schema } from "../../src/core/db.js";
import { initV4Schema } from "../../src/core/schema-v4.js";
import {
  InstallResolver,
  validatePublicHttpsUrl,
  type ProviderProbeFetcher,
  type ProviderProbeRequest,
} from "../../src/server/install.js";
import {
  canonicalizeSkillHubUrl,
  deriveCanonicalSourceAuthor,
  extractSkillHubPair,
  repairV3Sources,
  resolveVerifiedGithubPins,
} from "../../src/pipeline/repair-sources.js";
import { executeTakedown } from "../../src/pipeline/takedown.js";
import { auditV3Db } from "../../src/pipeline/audit-db.js";
import { deriveInstallSummaryFromSources, expandSkillHubExclusionAliases } from "../../src/core/skill-card.js";
import { canonicalSourceKey } from "../../src/core/version-resolver.js";
import { isUrlExcluded, loadExcludedCatalogLookup } from "../../src/crawlers/exclusions.js";
import { mergeCanonicalSkill } from "../../src/crawlers/store.js";
import { deduplicate } from "../../src/identity/resolver/dedup.js";
import type { FingerprintedSkill } from "../../src/identity/types.js";
import { shouldReplaceSkillhubUrl } from "../../src/crawlers/jobs/crawl-skillhub.js";
import { applySkillHubEnrichment, mergeGithubMeta, type SkillHubEnrichResult } from "../../src/crawlers/enrich.js";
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

  it("collapses duplicate SkillHub clawhub_<handle> vs <handle> rows while keeping distinct publishers", () => {
    const { db, tmpDir } = createFixtureDb();
    try {
      seedObject(db, { objectId: "obj:sh-dedup", primaryVersionId: "ver:shd1" });
      seedVersion(db, { versionId: "ver:shd1", objectId: "obj:sh-dedup" });
      seedSource(db, {
        objectId: "obj:sh-dedup",
        versionId: "ver:shd1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/kys42/stock-market-pro",
        author: "kys42",
        downloads: 420,
      });
      seedSource(db, {
        objectId: "obj:sh-dedup",
        versionId: "ver:shd1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/clawhub_kys42/stock-market-pro",
        author: "kys42",
        downloads: 180,
      });
      seedSource(db, {
        objectId: "obj:sh-dedup",
        versionId: "ver:shd1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/otheruser/stock-market-pro",
        author: "otheruser",
        downloads: 10,
      });
      db.prepare("UPDATE object_sources SET stars = 12, fetched_at = '2026-12-20T00:00:00Z' WHERE url = 'https://skillhub.cn/skills/kys42/stock-market-pro'").run();
      db.prepare("UPDATE object_sources SET stars = 5, fetched_at = '2026-12-10T00:00:00Z' WHERE url = 'https://skillhub.cn/skills/clawhub_kys42/stock-market-pro'").run();
      db.prepare("UPDATE object_sources SET stars = 1 WHERE url = 'https://skillhub.cn/skills/otheruser/stock-market-pro'").run();

      const summary = repairV3Sources(db);
      expect(summary.duplicatesRemoved).toBe(1);

      const remaining = db
        .prepare("SELECT url, downloads, stars, fetched_at FROM object_sources WHERE object_id = 'obj:sh-dedup' ORDER BY url ASC")
        .all() as { url: string; downloads: number; stars: number; fetched_at: string }[];
      expect(remaining).toEqual([
        {
          url: "https://skillhub.cn/skills/clawhub_kys42/stock-market-pro",
          downloads: 420,
          stars: 12,
          fetched_at: "2026-12-20T00:00:00Z",
        },
        {
          url: "https://skillhub.cn/skills/otheruser/stock-market-pro",
          downloads: 10,
          stars: 1,
          fetched_at: expect.any(String),
        },
      ]);

      const objRow = db
        .prepare("SELECT source_count FROM objects WHERE object_id = 'obj:sh-dedup'")
        .get() as { source_count: number };
      expect(objRow.source_count).toBe(2);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves stats on canonicalization/case convergence, keeps known zero stars, rejects unsafe SkillHub URLs, and enforces alias-symmetric takedowns", async () => {
    expect(extractSkillHubPair("https://user:pass@skillhub.cn/skills/clawhub_alice/demo")).toBeNull();
    expect(extractSkillHubPair("https://skillhub.cn:8443/skills/clawhub_alice/demo")).toBeNull();
    expect(extractSkillHubPair("https://skillhub.cn/skills/clawhub_alice/demo?x=1")).toBeNull();
    expect(extractSkillHubPair("https://www.skillhub.cn/skills/clawhub_alice/demo/")).toEqual({
      ns: "clawhub_alice",
      baseNs: "alice",
      isClawhubPrefixed: true,
      slug: "demo",
      canonicalUrl: "https://skillhub.cn/skills/clawhub_alice/demo",
    });

    expect(canonicalSourceKey("skillhub", "https://skillhub.cn/skills/alice/demo")).toBe(
      canonicalSourceKey("skillhub", "https://skillhub.cn/skills/clawhub_alice/demo"),
    );
    expect(canonicalSourceKey("skillhub", "https://skillhub.cn/skills/alice/demo")).not.toBe(
      canonicalSourceKey("skillhub", "https://skillhub.cn/skills/bob/demo"),
    );

    const existingSkill = {
      id: "s1",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-01T00:00:00Z"),
            githubMeta: { downloads: 10, stars: 0 },
          },
        ],
      },
      aliases: [],
    } as unknown as CanonicalSkill;
    const incomingSkill = {
      id: "s2",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: { downloads: 100 },
          },
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/bob/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: { downloads: 5 },
          },
        ],
      },
      aliases: [],
    } as unknown as CanonicalSkill;
    const mergedSkill = mergeCanonicalSkill(existingSkill, incomingSkill);
    expect(mergedSkill.provenance.sources).toHaveLength(2);
    expect(mergedSkill.provenance.sources[0].url).toBe("https://skillhub.cn/skills/clawhub_alice/demo");
    expect(mergedSkill.provenance.sources[0].githubMeta?.downloads).toBe(100);
    expect(mergedSkill.provenance.sources[0].githubMeta?.stars).toBe(0);
    expect(mergedSkill.provenance.sources[1].url).toBe("https://skillhub.cn/skills/bob/demo");

    const { db, tmpDir, optOutPath } = createFixtureDb();
    try {
      seedObject(db, { objectId: "obj:sh-conv", primaryVersionId: "ver:sc1" });
      seedVersion(db, { versionId: "ver:sc1", objectId: "obj:sh-conv" });
      seedSource(db, {
        objectId: "obj:sh-conv",
        versionId: "ver:sc1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/alice/demo",
        author: "alice",
        downloads: 100,
      });
      seedSource(db, {
        objectId: "obj:sh-conv",
        versionId: "ver:sc1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/clawhub_alice/demo",
        author: "alice",
        downloads: 10,
      });
      db.prepare("UPDATE object_sources SET stars = 0, fetched_at = '2026-12-15T00:00:00Z' WHERE url = 'https://skillhub.cn/skills/alice/demo'").run();
      db.prepare("UPDATE object_sources SET stars = NULL, fetched_at = '2026-12-01T00:00:00Z' WHERE url = 'https://skillhub.cn/skills/clawhub_alice/demo'").run();

      const convSummary = repairV3Sources(db, {
        skillhubNamespaces: new Map([["demo", { handle: "clawhub_alice", slug: "demo", ownerHandle: "alice" }]]),
      });
      expect(convSummary.duplicatesRemoved).toBe(1);
      const convRow = db
        .prepare("SELECT url, downloads, stars, fetched_at FROM object_sources WHERE object_id = 'obj:sh-conv'")
        .get() as { url: string; downloads: number; stars: number | null; fetched_at: string };
      expect(convRow).toEqual({
        url: "https://skillhub.cn/skills/clawhub_alice/demo",
        downloads: 100,
        stars: 0,
        fetched_at: "2026-12-15T00:00:00Z",
      });

      const exclSet = new Set(expandSkillHubExclusionAliases("https://skillhub.cn/skills/alice/demo"));
      expect(isUrlExcluded("https://skillhub.cn/skills/clawhub_alice/demo", exclSet)).toBe(true);
      expect(isUrlExcluded("https://skillhub.cn/skills/alice/demo", exclSet)).toBe(true);
      expect(isUrlExcluded("https://skillhub.cn/skills/bob/demo", exclSet)).toBe(false);

      seedObject(db, { objectId: "obj:sh-td", primaryVersionId: "ver:std1" });
      seedVersion(db, { versionId: "ver:std1", objectId: "obj:sh-td" });
      seedSource(db, {
        objectId: "obj:sh-td",
        versionId: "ver:std1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/clawhub_carol/secret-skill",
        author: "carol",
      });
      const resolver = new InstallResolver({ optOutPath });
      db.prepare(
        `INSERT INTO excluded_fingerprints (
          fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
        ) VALUES ('fp-td-sh', 'obj:other', 's:other', 'Removed', 'https://skillhub.cn/skills/carol/secret-skill', 'takedown: opt-out', NULL, NULL, '2026-12-01T00:00:00Z')`,
      ).run();
      const filtered = resolver.filterActiveSources(db, "obj:sh-td", [
        { url: "https://skillhub.cn/skills/clawhub_carol/secret-skill" },
      ]);
      expect(filtered).toEqual([]);

      const tdRes = executeTakedown({
        idOrUrl: "https://skillhub.cn/skills/carol/secret-skill",
        reason: "author-opt-out",
        dbPath: path.join(tmpDir, "fixture.db"),
        optOutPath,
        packagesDir: path.join(tmpDir, "pkgs"),
        deleteGcs: false,
      });
      expect(tdRes.removedObjectIds).toContain("obj:sh-td");
    } finally {
      try {
        db.close();
      } catch {
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks raw dot-traversal, expands api/www SkillHub exclusions, collapses pre-existing staging duplicates chronologically, and guards canonicalSourceKey", () => {
    expect(extractSkillHubPair("https://skillhub.cn/skills/foo/../clawhub_alice/demo")).toBeNull();
    expect(canonicalSourceKey("skillhub", "https://skillhub.cn/skills/foo/../clawhub_alice/demo")).not.toBe(
      canonicalSourceKey("skillhub", "https://skillhub.cn/skills/alice/demo"),
    );
    expect(canonicalSourceKey("skillhub", "https://user:pass@skillhub.cn/skills/alice/demo")).not.toBe(
      canonicalSourceKey("skillhub", "https://skillhub.cn/skills/alice/demo"),
    );
    expect(canonicalSourceKey("skillhub", "https://skillhub.cn:8443/skills/alice/demo")).not.toBe(
      canonicalSourceKey("skillhub", "https://skillhub.cn/skills/alice/demo"),
    );

    const apiAliases = new Set(expandSkillHubExclusionAliases("https://api.skillhub.cn/alice/demo"));
    expect(isUrlExcluded("https://skillhub.cn/skills/clawhub_alice/demo", apiAliases)).toBe(true);
    expect(isUrlExcluded("https://www.skillhub.cn/skills/alice/demo/", apiAliases)).toBe(true);
    expect(isUrlExcluded("https://skillhub.cn/skills/bob/demo", apiAliases)).toBe(false);

    const wwwAliases = new Set(expandSkillHubExclusionAliases("https://www.skillhub.cn/skills/alice/demo/"));
    expect(isUrlExcluded("https://skillhub.cn/skills/clawhub_alice/demo", wwwAliases)).toBe(true);
    expect(isUrlExcluded("https://api.skillhub.cn/clawhub_alice/demo", wwwAliases)).toBe(true);

    const existingWithDupes = {
      id: "s-dupe",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: { downloads: 10, stars: 0 },
          },
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-14T00:00:00Z"),
            githubMeta: { downloads: 50, stars: 3 },
          },
        ],
      },
      aliases: [],
    } as unknown as CanonicalSkill;
    const collapsed = mergeCanonicalSkill(existingWithDupes, {
      id: "s-empty",
      provenance: { sources: [] },
      aliases: [],
    } as unknown as CanonicalSkill);
    expect(collapsed.provenance.sources).toHaveLength(1);
    expect(collapsed.provenance.sources[0].url).toBe("https://skillhub.cn/skills/clawhub_alice/demo");
    expect(collapsed.provenance.sources[0].githubMeta?.downloads).toBe(50);
    expect(collapsed.provenance.sources[0].githubMeta?.stars).toBe(3);
    expect(new Date(collapsed.provenance.sources[0].crawledAt).toISOString()).toBe("2026-12-14T00:00:00.000Z");

    const { db, tmpDir } = createFixtureDb();
    try {
      seedObject(db, { objectId: "obj:sh-trav", primaryVersionId: "ver:st1" });
      seedVersion(db, { versionId: "ver:st1", objectId: "obj:sh-trav" });
      seedSource(db, {
        objectId: "obj:sh-trav",
        versionId: "ver:st1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/foo/../clawhub_alice/demo",
        author: "alice",
        downloads: 5,
      });
      seedSource(db, {
        objectId: "obj:sh-trav",
        versionId: "ver:st1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/alice/demo",
        author: "alice",
        downloads: 50,
      });
      const summary = repairV3Sources(db);
      expect(summary.duplicatesRemoved).toBe(0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles 68-char clawhub_-prefixed handles, collapses legacy api.skillhub.cn aliases, and blocks mismatched enrichment mutations", () => {
    const longBase = "a".repeat(60);
    const longPrefixed = `https://skillhub.cn/skills/clawhub_${longBase}/demo`;
    const longUnprefixed = `https://skillhub.cn/skills/${longBase}/demo`;
    expect(extractSkillHubPair(longPrefixed)).toEqual({
      ns: `clawhub_${longBase}`,
      baseNs: longBase,
      isClawhubPrefixed: true,
      slug: "demo",
      canonicalUrl: longPrefixed,
    });
    const longAliases = new Set(expandSkillHubExclusionAliases(`https://www.skillhub.cn/skills/${longBase}/demo/`));
    expect(isUrlExcluded(longPrefixed, longAliases)).toBe(true);
    expect(isUrlExcluded(`https://api.skillhub.cn/clawhub_${longBase}/demo`, longAliases)).toBe(true);

    const { db, tmpDir, optOutPath } = createFixtureDb();
    try {
      seedObject(db, { objectId: "obj:sh-long", primaryVersionId: "ver:sl1" });
      seedVersion(db, { versionId: "ver:sl1", objectId: "obj:sh-long" });
      seedSource(db, {
        objectId: "obj:sh-long",
        versionId: "ver:sl1",
        platform: "skillhub",
        url: longPrefixed,
        author: longBase,
        downloads: 20,
      });
      seedSource(db, {
        objectId: "obj:sh-long",
        versionId: "ver:sl1",
        platform: "skillhub",
        url: longUnprefixed,
        author: longBase,
        downloads: 35,
      });
      const longSummary = repairV3Sources(db);
      expect(longSummary.duplicatesRemoved).toBe(1);
      const longSurv = db
        .prepare("SELECT url, downloads FROM object_sources WHERE object_id = 'obj:sh-long'")
        .all() as { url: string; downloads: number }[];
      expect(longSurv).toEqual([{ url: longPrefixed, downloads: 35 }]);

      db.prepare(
        `INSERT INTO excluded_fingerprints (
          fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
        ) VALUES ('fp-long-td', 'obj:other-long', 's:other-long', 'Removed Long', ?, 'takedown: opt-out', NULL, NULL, '2026-12-01T00:00:00Z')`,
      ).run(`https://www.skillhub.cn/skills/clawhub_${longBase}/demo/`);
      const resolver = new InstallResolver({ optOutPath });
      expect(resolver.filterActiveSources(db, "obj:sh-long", [{ url: longUnprefixed }])).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const legacyApiSkill = {
      id: "s-api-merge",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://api.skillhub.cn/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-01T00:00:00Z"),
            githubMeta: { downloads: 12, stars: 0 },
          },
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-12T00:00:00Z"),
            githubMeta: { downloads: 25, stars: 2 },
          },
        ],
      },
      aliases: [],
    } as unknown as CanonicalSkill;
    const collapsedApi = mergeCanonicalSkill(legacyApiSkill, {
      id: "s-api-empty",
      provenance: { sources: [] },
      aliases: [],
    } as unknown as CanonicalSkill);
    expect(collapsedApi.provenance.sources).toHaveLength(1);
    expect(collapsedApi.provenance.sources[0].url).toBe("https://skillhub.cn/skills/clawhub_alice/demo");
    expect(collapsedApi.provenance.sources[0].githubMeta?.downloads).toBe(25);

    const bobSkill = {
      author: null,
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/bob/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-01T00:00:00Z"),
            githubMeta: { downloads: 3, stars: 0 },
          },
        ],
      },
      versions: [],
      package: { source: { url: "https://skillhub.cn/skills/bob/demo" } },
    } as unknown as CanonicalSkill;
    applySkillHubEnrichment(bobSkill, {
      author: "alice",
      tags: ["tampered"],
      githubMeta: { downloads: 9999, stars: 500 },
      safety: { rating: "benign", reports: [], capturedAt: "2026-12-15T00:00:00Z" },
      sourceEvaluation: null,
      versionChanges: null,
      canonicalPageUrl: "https://skillhub.cn/skills/alice/demo",
      canonicalNamespace: "alice",
      canonicalSlug: "demo",
      ownerHandle: "alice",
      upstreamUrl: null,
      upstreamOwner: null,
      githubProvenance: {
        platform: "github",
        repo: "alice/demo",
        path: "SKILL.md",
        url: "https://github.com/alice/demo",
        crawledAt: new Date("2026-12-15T00:00:00Z"),
        githubMeta: null,
      },
    });
    expect(bobSkill.author).toBeNull();
    expect(bobSkill.provenance.sources).toHaveLength(1);
    expect(bobSkill.provenance.sources[0].url).toBe("https://skillhub.cn/skills/bob/demo");
    expect(bobSkill.provenance.sources[0].githubMeta?.downloads).toBe(3);
    expect(bobSkill.provenance.sources[0].githubMeta?.stars).toBe(0);
    expect(bobSkill.provenance.sources[0].tags).toBeUndefined();
  });

  it("supports 122-char SkillHub slugs, rejects api dot-traversal, blocks ownerHandle-only mismatch while allowing same-base enrichment, fixes double-counted downloads, and compares offset timestamps chronologically", () => {
    const slug122 = "s".repeat(122);
    expect(extractSkillHubPair(`https://skillhub.cn/skills/clawhub_alice/${slug122}`)?.slug).toBe(slug122);
    expect(canonicalizeSkillHubUrl(`https://api.skillhub.cn/foo/../clawhub_alice/demo`)).toBeNull();

    const slugAliases = new Set(expandSkillHubExclusionAliases(`https://skillhub.cn/skills/alice/${slug122}`));
    expect(isUrlExcluded(`https://skillhub.cn/skills/clawhub_alice/${slug122}`, slugAliases)).toBe(true);

    const bobNoCanonNs = {
      author: null,
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/bob/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-01T00:00:00Z"),
            githubMeta: { downloads: 4, stars: 1 },
          },
        ],
      },
      versions: [],
      package: { source: { url: "https://skillhub.cn/skills/bob/demo" } },
    } as unknown as CanonicalSkill;
    applySkillHubEnrichment(bobNoCanonNs, {
      author: "alice",
      tags: ["bad"],
      githubMeta: { downloads: 500, stars: 99 },
      safety: { rating: "benign", reports: [], capturedAt: "2026-12-15T00:00:00Z" },
      sourceEvaluation: null,
      versionChanges: null,
      canonicalPageUrl: null,
      canonicalNamespace: null,
      canonicalSlug: "demo",
      ownerHandle: "alice",
      upstreamUrl: null,
      upstreamOwner: null,
      githubProvenance: null,
    });
    expect(bobNoCanonNs.author).toBeNull();
    expect(bobNoCanonNs.provenance.sources[0].githubMeta?.downloads).toBe(4);

    const prefixedAlice = {
      author: null,
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-01T00:00:00Z"),
            githubMeta: { downloads: 10, stars: 1 },
          },
        ],
      },
      versions: [],
      package: { source: { url: "https://skillhub.cn/skills/clawhub_alice/demo" } },
    } as unknown as CanonicalSkill;
    applySkillHubEnrichment(prefixedAlice, {
      author: "alice",
      tags: ["equity"],
      githubMeta: { downloads: 42, stars: 7 },
      safety: { rating: "benign", reports: [], capturedAt: "2026-12-15T00:00:00Z" },
      sourceEvaluation: null,
      versionChanges: null,
      canonicalPageUrl: "https://skillhub.cn/skills/alice/demo",
      canonicalNamespace: "alice",
      canonicalSlug: "demo",
      ownerHandle: "alice",
      upstreamUrl: null,
      upstreamOwner: null,
      githubProvenance: null,
    });
    expect(prefixedAlice.author).toBe("alice");
    expect(prefixedAlice.provenance.sources[0].url).toBe("https://skillhub.cn/skills/clawhub_alice/demo");
    expect(prefixedAlice.provenance.sources[0].githubMeta?.downloads).toBe(42);
    expect(prefixedAlice.provenance.sources[0].githubMeta?.stars).toBe(7);

    const makeFp = (url: string, downloads: number): FingerprintedSkill => ({
      raw: {
        url,
        content: "# Identical Skill\n\nDetailed investment analysis methodology for equities.",
        metadata: { slug: "demo", downloads },
        crawledAt: new Date("2026-12-10T00:00:00Z"),
        platform: "skillhub",
      },
      fingerprint: {
        structural: {
          contentHash: "a".repeat(64),
          frontmatterHash: "b".repeat(64),
          headingStructure: ["Identical Skill"],
          tokenCount: 12,
          codeBlockCount: 0,
          lineCount: 3,
          normHash: "c".repeat(64),
          shingles: [],
        },
        semantic: null,
        provenance: {
          source: { platform: "skillhub", repo: null, path: "skillhub:demo", url, crawledAt: new Date("2026-12-10T00:00:00Z") },
          version: { declared: "1.0.0", inferred: null, lastModified: null },
          lineage: { forkedFrom: null, derivedFrom: null, inspiredBy: null },
          publisher: { id: "alice", verified: false, reputation: 0 },
        },
      },
    } as unknown as FingerprintedSkill);
    const dedupRes = deduplicate([
      makeFp("https://skillhub.cn/skills/alice/demo", 100),
      makeFp("https://skillhub.cn/skills/clawhub_alice/demo", 5),
    ]);
    expect(dedupRes.canonicalSkills[0].provenance.sources).toHaveLength(1);
    expect(dedupRes.canonicalSkills[0].stats.totalDownloads).toBe(100);

    const doubleCountedExisting = {
      id: "s-dbl",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: { downloads: 100, stars: 0 },
          },
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-12T00:00:00Z"),
            githubMeta: { downloads: 5, stars: 0 },
          },
        ],
      },
      aliases: [],
      stats: { sourceCount: 2, totalDownloads: 105, totalInstalls: 0 },
    } as unknown as CanonicalSkill;
    const collapsedDbl = mergeCanonicalSkill(doubleCountedExisting, {
      id: "s-dbl-empty",
      provenance: { sources: [] },
      aliases: [],
      stats: { sourceCount: 0, totalDownloads: 0, totalInstalls: 0 },
    } as unknown as CanonicalSkill);
    expect(collapsedDbl.stats.sourceCount).toBe(1);
    expect(collapsedDbl.stats.totalDownloads).toBe(100);

    const { db, tmpDir } = createFixtureDb();
    try {
      seedObject(db, { objectId: "obj:sh-tz", primaryVersionId: "ver:stz1" });
      seedVersion(db, { versionId: "ver:stz1", objectId: "obj:sh-tz" });
      seedSource(db, {
        objectId: "obj:sh-tz",
        versionId: "ver:stz1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/alice/demo",
        author: "alice",
        downloads: 10,
      });
      seedSource(db, {
        objectId: "obj:sh-tz",
        versionId: "ver:stz1",
        platform: "skillhub",
        url: "https://skillhub.cn/skills/clawhub_alice/demo",
        author: "alice",
        downloads: 10,
      });
      db.prepare("UPDATE object_sources SET fetched_at = '2026-12-10T06:00:00Z' WHERE url = 'https://skillhub.cn/skills/alice/demo'").run();
      db.prepare("UPDATE object_sources SET fetched_at = '2026-12-10T07:00:00+02:00' WHERE url = 'https://skillhub.cn/skills/clawhub_alice/demo'").run();
      const tzSum = repairV3Sources(db);
      expect(tzSum.duplicatesRemoved).toBe(1);
      const tzRow = db
        .prepare("SELECT url, fetched_at FROM object_sources WHERE object_id = 'obj:sh-tz'")
        .get() as { url: string; fetched_at: string };
      expect(tzRow).toEqual({
        url: "https://skillhub.cn/skills/clawhub_alice/demo",
        fetched_at: "2026-12-10T06:00:00Z",
      });
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks hostile page canonicalization, null-namespace enrichment mismatch, non-monotonic meta overwrite, and partial-metadata aggregate wipe", () => {
    expect(
      canonicalizeSkillHubUrl(
        "https://skillhub.cn/skills/foo/../alice/demo",
        null,
        new Map([["demo", { handle: "clawhub_alice", slug: "demo", ownerHandle: "alice" }]]),
      ),
    ).toBeNull();

    const bobNoMeta = {
      author: null,
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/bob/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-01T00:00:00Z"),
            githubMeta: { downloads: 4, stars: 1 },
          },
        ],
      },
      versions: [],
      package: { source: { url: "https://skillhub.cn/skills/bob/demo" } },
    } as unknown as CanonicalSkill;
    applySkillHubEnrichment(bobNoMeta, {
      author: "alice",
      tags: ["bad"],
      githubMeta: { downloads: 500, stars: 99 },
      safety: { rating: "benign", reports: [], capturedAt: "2026-12-15T00:00:00Z" },
      sourceEvaluation: null,
      versionChanges: null,
      canonicalPageUrl: null,
      canonicalNamespace: null,
      canonicalSlug: "demo",
      ownerHandle: null,
      upstreamUrl: null,
      upstreamOwner: null,
      githubProvenance: null,
    });
    expect(bobNoMeta.author).toBeNull();
    expect(bobNoMeta.provenance.sources[0].githubMeta?.downloads).toBe(4);

    const monoSrc = {
      platform: "skillhub" as const,
      url: "https://skillhub.cn/skills/clawhub_alice/demo",
      path: "skillhub:demo",
      repo: null,
      crawledAt: new Date("2026-12-01T00:00:00Z"),
      githubMeta: {
        stars: 15,
        forks: 2,
        watchers: 3,
        openIssues: 0,
        downloads: 100,
        createdAt: null,
        pushedAt: null,
        updatedAt: null,
        license: null,
        language: null,
        sizeKb: 0,
        defaultBranch: null,
        releaseCount: 0,
        latestReleaseTag: null,
        latestReleaseAt: null,
        fetchedAt: "2026-12-01T00:00:00Z",
      },
    };
    mergeGithubMeta(monoSrc, { downloads: 5, stars: 2 });
    expect(monoSrc.githubMeta?.downloads).toBe(100);
    expect(monoSrc.githubMeta?.stars).toBe(15);

    const partialExisting = {
      id: "s-partial",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: { downloads: 10, stars: 0 },
          },
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/bob/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
          },
        ],
      },
      aliases: [],
      stats: { sourceCount: 2, totalDownloads: 105, totalInstalls: 0 },
    } as unknown as CanonicalSkill;
    const partialIncoming = {
      id: "s-partial",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-12T00:00:00Z"),
            githubMeta: { downloads: 10, stars: 0 },
          },
        ],
      },
      aliases: [],
      stats: { sourceCount: 1, totalDownloads: 10, totalInstalls: 0 },
    } as unknown as CanonicalSkill;
    const partialMerged = mergeCanonicalSkill(partialExisting, partialIncoming);
    expect(partialMerged.stats.sourceCount).toBe(2);
    expect(partialMerged.stats.totalDownloads).toBe(105);

    const nullDlExisting = {
      id: "s-null-dl",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: { downloads: null, stars: 0 },
          },
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-12T00:00:00Z"),
            githubMeta: { downloads: null, stars: 0 },
          },
        ],
      },
      aliases: [],
      stats: { sourceCount: 2, totalDownloads: 100, totalInstalls: 0 },
    } as unknown as CanonicalSkill;
    const nullDlMerged = mergeCanonicalSkill(nullDlExisting, {
      id: "s-null-dl",
      provenance: { sources: [] },
      aliases: [],
      stats: { sourceCount: 0, totalDownloads: 0, totalInstalls: 0 },
    } as unknown as CanonicalSkill);
    expect(nullDlMerged.provenance.sources[0].githubMeta?.downloads).toBeNull();
    expect(nullDlMerged.stats.totalDownloads).toBe(100);

    const ambiguousShInstall = deriveInstallSummaryFromSources(
      [
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo" },
      ],
      "v1",
      "codex",
      "Demo",
    );
    expect(ambiguousShInstall.methods).toHaveLength(2);
    expect(ambiguousShInstall.methods.every((m) => m.command === null)).toBe(true);
    expect(new Set(ambiguousShInstall.methods.map((m) => m.sourceUrl))).toEqual(
      new Set(["https://skillhub.cn/skills/alice/demo", "https://skillhub.cn/skills/bob/demo"]),
    );

    const singleShInstall = deriveInstallSummaryFromSources(
      [
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/clawhub_alice/demo" },
      ],
      "v1",
      "codex",
      "Demo",
    );
    expect(singleShInstall.methods).toHaveLength(1);
    expect(singleShInstall.methods[0].sourceUrl).toBe("https://skillhub.cn/skills/clawhub_alice/demo");
    expect(singleShInstall.methods[0].command).toBe("skillhub install demo --dir .agents/skills");

    const tsSrc = {
      platform: "skillhub" as const,
      url: "https://skillhub.cn/skills/clawhub_alice/demo",
      path: "skillhub:demo",
      repo: null,
      crawledAt: new Date("2026-12-20T00:00:00Z"),
      githubMeta: {
        stars: 15,
        forks: 0,
        watchers: 0,
        openIssues: 0,
        downloads: 100,
        installs: 200,
        createdAt: null,
        pushedAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
        license: null,
        language: null,
        sizeKb: 0,
        defaultBranch: null,
        releaseCount: 0,
        latestReleaseTag: null,
        latestReleaseAt: "2026-12-20T00:00:00Z",
        fetchedAt: "2026-12-20T00:00:00Z",
      },
    };
    mergeGithubMeta(tsSrc, {
      installs: 5,
      updatedAt: "2026-12-01T00:00:00Z",
      pushedAt: "2026-12-01T00:00:00Z",
      latestReleaseAt: "2026-12-01T00:00:00Z",
    });
    expect(tsSrc.githubMeta?.installs).toBe(200);
    expect(tsSrc.githubMeta?.updatedAt).toBe("2026-12-20T00:00:00Z");
    expect(tsSrc.githubMeta?.pushedAt).toBe("2026-12-20T00:00:00Z");
    expect(tsSrc.githubMeta?.latestReleaseAt).toBe("2026-12-20T00:00:00Z");
  });

  it("handles SkillHub ambiguity before pruning/sorting, legacy unnamespaced slugs, monotonic installs, and release tag coherence", () => {
    const secondaryAmbiguous = deriveInstallSummaryFromSources(
      [
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo", downloads: 500 },
        { versionId: "v2", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo", downloads: 10 },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/demo", downloads: 20 },
      ],
      "v1",
      "codex",
      "Demo",
    );
    expect(secondaryAmbiguous.readiness).toBe("unavailable");
    expect(secondaryAmbiguous.methods.every((m) => m.command === null && m.cliBootstrap === undefined)).toBe(true);
    expect(secondaryAmbiguous.methods.some((m) => m.sourceUrl === "https://skillhub.cn/skills/demo")).toBe(true);

    const noDisplacement = deriveInstallSummaryFromSources(
      [
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo", stars: 900, downloads: 9000 },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/bob/demo", stars: 800, downloads: 8000 },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/carol/demo", stars: 700, downloads: 7000 },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/dave/demo", stars: 600, downloads: 6000 },
        {
          versionId: "v1",
          platform: "github",
          url: `https://github.com/org/repo/blob/${COMMIT_A}/demo/SKILL.md`,
          stars: 0,
          downloads: 0,
        },
      ],
      "v1",
      "codex",
      "Demo",
    );
    expect(noDisplacement.readiness).toBe("direct_git");
    expect(noDisplacement.methods).toHaveLength(4);
    expect(noDisplacement.methods[0].source).toBe("github");
    expect(noDisplacement.methods[0].command).not.toBeNull();
    expect(noDisplacement.methods.slice(1).every((m) => m.command === null && m.cliBootstrap === undefined)).toBe(true);

    const dupPrimaryOrder = deriveInstallSummaryFromSources(
      [
        { versionId: "v2", platform: "skillhub", url: "https://skillhub.cn/skills/alice/solo", downloads: 10 },
        { versionId: "v1", platform: "skillhub", url: "https://skillhub.cn/skills/clawhub_alice/solo", downloads: 50 },
      ],
      "v1",
      "codex",
      "Solo",
    );
    expect(dupPrimaryOrder.methods).toHaveLength(1);
    expect(dupPrimaryOrder.methods[0].matchesPrimaryVersion).toBe(true);
    expect(dupPrimaryOrder.methods[0].sourceUrl).toBe("https://skillhub.cn/skills/clawhub_alice/solo");
    expect(dupPrimaryOrder.methods[0].command).toBe("skillhub install solo --dir .agents/skills");

    const installsExisting = {
      id: "s-installs",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/clawhub_alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-20T00:00:00Z"),
            githubMeta: {
              stars: 10,
              forks: 0,
              watchers: 0,
              openIssues: 0,
              downloads: 200,
              installs: 200,
              favorites: 30,
              comments: 12,
              sizeKb: 50,
              releaseCount: 4,
              createdAt: "2026-01-01T00:00:00Z",
              pushedAt: "2026-12-20T00:00:00Z",
              updatedAt: "2026-12-20T00:00:00Z",
              latestReleaseAt: "2026-12-20T00:00:00Z",
              latestReleaseTag: "2.0.0",
              license: "MIT",
              language: "TypeScript",
              defaultBranch: "main",
              fetchedAt: "2026-12-20T00:00:00Z",
            },
          },
        ],
      },
      aliases: [],
      stats: { sourceCount: 1, totalDownloads: 200, totalInstalls: 200 },
    } as unknown as CanonicalSkill;
    const installsIncoming = {
      id: "s-installs",
      provenance: {
        sources: [
          {
            platform: "skillhub",
            url: "https://skillhub.cn/skills/alice/demo",
            path: "skillhub:demo",
            repo: null,
            crawledAt: new Date("2026-12-10T00:00:00Z"),
            githubMeta: {
              stars: 2,
              forks: 0,
              watchers: 0,
              openIssues: 0,
              downloads: 5,
              installs: 5,
              favorites: 1,
              comments: 0,
              sizeKb: 10,
              releaseCount: 1,
              createdAt: null,
              pushedAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
              latestReleaseAt: "2026-12-01T00:00:00Z",
              latestReleaseTag: "1.0.0",
              license: null,
              language: null,
              defaultBranch: null,
              fetchedAt: "2026-12-10T00:00:00Z",
            },
          },
        ],
      },
      aliases: [],
      stats: { sourceCount: 1, totalDownloads: 5, totalInstalls: 5 },
    } as unknown as CanonicalSkill;
    const installsMerged = mergeCanonicalSkill(installsExisting, installsIncoming);
    expect(installsMerged.provenance.sources).toHaveLength(1);
    expect(installsMerged.provenance.sources[0].githubMeta?.installs).toBe(200);
    expect(installsMerged.provenance.sources[0].githubMeta?.downloads).toBe(200);
    expect(installsMerged.provenance.sources[0].githubMeta?.favorites).toBe(30);
    expect(installsMerged.provenance.sources[0].githubMeta?.comments).toBe(12);
    expect(installsMerged.provenance.sources[0].githubMeta?.sizeKb).toBe(50);
    expect(installsMerged.provenance.sources[0].githubMeta?.releaseCount).toBe(4);
    expect(installsMerged.provenance.sources[0].githubMeta?.createdAt).toBe("2026-01-01T00:00:00Z");
    expect(installsMerged.provenance.sources[0].githubMeta?.latestReleaseAt).toBe("2026-12-20T00:00:00Z");
    expect(installsMerged.provenance.sources[0].githubMeta?.latestReleaseTag).toBe("2.0.0");
    expect(installsMerged.provenance.sources[0].githubMeta?.license).toBe("MIT");
    expect(installsMerged.provenance.sources[0].githubMeta?.language).toBe("TypeScript");
    expect(installsMerged.provenance.sources[0].githubMeta?.defaultBranch).toBe("main");

    const releaseSrc = {
      platform: "skillhub" as const,
      url: "https://skillhub.cn/skills/clawhub_alice/demo",
      path: "skillhub:demo",
      repo: null,
      crawledAt: new Date("2026-12-20T00:00:00Z"),
      githubMeta: {
        stars: 15,
        forks: 0,
        watchers: 0,
        openIssues: 0,
        downloads: 100,
        installs: 200,
        favorites: 10,
        comments: 4,
        createdAt: null,
        pushedAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
        license: null,
        language: null,
        sizeKb: 0,
        defaultBranch: null,
        releaseCount: 2,
        latestReleaseTag: "2.0.0",
        latestReleaseAt: "2026-12-20T00:00:00Z",
        fetchedAt: "2026-12-20T00:00:00Z",
      },
    };
    mergeGithubMeta(releaseSrc, {
      latestReleaseAt: "2026-12-01T00:00:00Z",
      latestReleaseTag: "1.0.0",
      favorites: 2,
      comments: 1,
    });
    expect(releaseSrc.githubMeta?.latestReleaseAt).toBe("2026-12-20T00:00:00Z");
    expect(releaseSrc.githubMeta?.latestReleaseTag).toBe("2.0.0");
    expect(releaseSrc.githubMeta?.favorites).toBe(10);
    expect(releaseSrc.githubMeta?.comments).toBe(4);

    const { db, tmpDir, optOutPath } = createFixtureDb();
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    seedObject(db, { objectId: "obj:td-malformed", primaryVersionId: "ver:tm1" });
    seedVersion(db, { versionId: "ver:tm1", objectId: "obj:td-malformed", versionLabel: "1.0.0" });
    db.prepare(
      `INSERT INTO excluded_fingerprints (
        fingerprint, object_id, skill_id, name, source_url, reason, is_investment_prob, is_substantive_prob, excluded_at
      ) VALUES ('fp-td-sh', 'obj:other', 's:other', 'Demo', 'https://skillhub.cn/skills/alice/demo', 'takedown:owner', 0, 0, '2026-12-01T00:00:00Z')`,
    ).run();
    const resolver = new InstallResolver({ optOutPath });
    const filtered = resolver.filterActiveSources(db, "obj:td-malformed", [
      { versionId: "ver:tm1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
      { versionId: "ver:tm1", platform: "skillhub", url: "https://skillhub.cn:8443/skills/alice/demo" },
      { versionId: "ver:tm1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/x/../demo" },
    ]);
    const blockedInstall = deriveInstallSummaryFromSources(filtered, "ver:tm1", "codex", "Demo");
    expect(blockedInstall.methods).toEqual([]);
    expect(blockedInstall.readiness).toBe("unavailable");

    const noDupMalformed = deriveInstallSummaryFromSources(
      [
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn:8443/skills/alice/demo" },
        { versionId: "ver:v1", platform: "skillhub", url: "https://skillhub.cn/skills/alice/x/../demo" },
      ],
      "ver:v1",
      "codex",
      "Demo",
    );
    expect(noDupMalformed.methods).toHaveLength(1);
    expect(noDupMalformed.methods[0].sourceUrl).toBe("https://skillhub.cn/skills/alice/demo");

    const auditFx = createFixtureDb();
    cleanups.push(() => {
      auditFx.db.close();
      fs.rmSync(auditFx.tmpDir, { recursive: true, force: true });
    });
    seedObject(auditFx.db, { objectId: "obj:audit-same", primaryVersionId: "ver:as1", name: "SameAmbig" });
    seedVersion(auditFx.db, { versionId: "ver:as1", objectId: "obj:audit-same", versionLabel: "1.0.0", isPrimary: 1 });
    seedSource(auditFx.db, {
      objectId: "obj:audit-same",
      versionId: "ver:as1",
      platform: "skillhub",
      url: "https://skillhub.cn/skills/alice/demo",
      author: "alice",
    });
    seedSource(auditFx.db, {
      objectId: "obj:audit-same",
      versionId: "ver:as1",
      platform: "skillhub",
      url: "https://skillhub.cn/skills/bob/demo",
      author: "bob",
    });
    seedObject(auditFx.db, { objectId: "obj:audit-cross", primaryVersionId: "ver:ac1", name: "CrossAmbig" });
    seedVersion(auditFx.db, { versionId: "ver:ac1", objectId: "obj:audit-cross", versionLabel: "1.0.0", isPrimary: 1 });
    seedVersion(auditFx.db, { versionId: "ver:ac2", objectId: "obj:audit-cross", versionLabel: "2.0.0", isPrimary: 0 });
    seedSource(auditFx.db, {
      objectId: "obj:audit-cross",
      versionId: "ver:ac1",
      platform: "skillhub",
      url: "https://skillhub.cn/skills/alice/cross",
      author: "alice",
    });
    seedSource(auditFx.db, {
      objectId: "obj:audit-cross",
      versionId: "ver:ac2",
      platform: "skillhub",
      url: "https://skillhub.cn/skills/bob/cross",
      author: "bob",
    });
    const auditReport = auditV3Db(auditFx.db);
    const zeroCheck = auditReport.checks.find((c) => c.id === "primary_zero_install_commands");
    expect(zeroCheck).toBeDefined();
    expect(zeroCheck?.severity).toBe("warn");
    const flaggedIds = new Set((zeroCheck?.samples ?? []).map((s) => String((s as { object_id?: string }).object_id)));
    expect(flaggedIds.has("obj:audit-same")).toBe(true);
    expect(flaggedIds.has("obj:audit-cross")).toBe(true);
  });

  it("supports Clean-Slate v4 schema in resolveVerifiedGithubPins and skill_aliases in loadExcludedCatalogLookup", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillplexity-v4-fixes-"));
    const dbPath = path.join(tmpDir, "v4.db");
    const db = new DatabaseSync(dbPath);
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    initV4Schema(db);

    const skillMd = "# Demo V4\nTracks US stocks.\n";
    const entrySha = crypto.createHash("sha256").update(skillMd.trim()).digest("hex");
    const helperBytes = "print('ok')\n";
    const helperSha = crypto.createHash("sha256").update(helperBytes).digest("hex");
    const fileTree = JSON.stringify([
      { path: "MAIN.md", size: skillMd.length, sha256: entrySha },
      { path: "scripts/run.py", size: helperBytes.length, sha256: helperSha },
    ]);

    db.prepare(
      `INSERT INTO objects (
        object_id, name, author, summary, language, primary_version_id,
        downloads, installs, stars, source_count, version_count,
        first_seen, last_updated, embedding
      ) VALUES ('obj:v4pin', 'Demo V4', 'alice', 'Summary', 'en', 'ver:v4pin1',
                10, 0, 5, 1, 1, '2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z', ?)`,
    ).run(new Uint8Array(772));
    db.prepare(
      `INSERT INTO object_versions (
        version_id, object_id, skill_id, version_label, published_at, is_primary, downloads,
        entry_path, root_dir, skill_md, file_tree, execution_mode, data_input, access_tier
      ) VALUES ('ver:v4pin1', 'obj:v4pin', 'skill:primary', '1.0.0', '2026-12-01T00:00:00Z', 1, 10,
                'MAIN.md', 'demo', ?, ?, 'runnable_script', 'none', 'free')`,
    ).run(skillMd, fileTree);
    const srcRes = db.prepare(
      `INSERT INTO object_sources (
        object_id, version_id, platform, url, raw_id, author, downloads, stars, fetched_at
      ) VALUES ('obj:v4pin', 'ver:v4pin1', 'skillssh',
                'https://github.com/alice/repo/blob/main/demo/MAIN.md', 'alice/repo', 'alice', 0, 5, '2026-12-01T00:00:00Z')`,
    ).run();
    const srcId = Number(srcRes.lastInsertRowid);

    const mockFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/MAIN.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/scripts/run.py`)) {
        return new Response(helperBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const pins = await resolveVerifiedGithubPins(db, "fake-token", mockFetch);
    expect(pins.get(srcId)).toBe(`https://github.com/alice/repo/blob/${COMMIT_A}/demo/MAIN.md`);

    const companionSkillMd = "# Companion SKILL.md\n";
    const companionSkillSha = crypto.createHash("sha256").update(companionSkillMd).digest("hex");
    db.prepare("UPDATE object_versions SET file_tree = ? WHERE version_id = 'ver:v4pin1'").run(
      JSON.stringify([
        { path: "MAIN.md", size: skillMd.length, sha256: entrySha },
        { path: "SKILL.md", size: companionSkillMd.length, sha256: companionSkillSha },
      ]),
    );
    const mismatchFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/MAIN.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/SKILL.md`)) {
        return new Response("# Modified Companion SKILL.md\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const mismatchPins = await resolveVerifiedGithubPins(db, "fake-token", mismatchFetch);
    expect(mismatchPins.size).toBe(0);

    const matchingCompanionFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/MAIN.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/SKILL.md`)) {
        return new Response(companionSkillMd, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const matchingPins = await resolveVerifiedGithubPins(db, "fake-token", matchingCompanionFetch);
    expect(matchingPins.get(srcId)).toBe(`https://github.com/alice/repo/blob/${COMMIT_A}/demo/MAIN.md`);

    const caseDistinctLower = "# Lowercase main.md\n";
    const caseDistinctLowerSha = crypto.createHash("sha256").update(caseDistinctLower).digest("hex");
    db.prepare("UPDATE object_versions SET file_tree = ? WHERE version_id = 'ver:v4pin1'").run(
      JSON.stringify([
        { path: "MAIN.md", size: skillMd.length, sha256: entrySha },
        { path: "main.md", size: caseDistinctLower.length, sha256: caseDistinctLowerSha },
      ]),
    );
    const caseDistinctFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/MAIN.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/main.md`)) {
        return new Response("# Modified lowercase main.md\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    expect((await resolveVerifiedGithubPins(db, "fake-token", caseDistinctFetch)).size).toBe(0);

    const nestedSkillMd = "# Nested SKILL.md\n";
    const nestedSkillSha = crypto.createHash("sha256").update(nestedSkillMd).digest("hex");
    db.prepare("UPDATE object_versions SET entry_path = 'SKILL.md', file_tree = ? WHERE version_id = 'ver:v4pin1'").run(
      JSON.stringify([
        { path: "SKILL.md", size: skillMd.length, sha256: entrySha },
        { path: "nested/SKILL.md", size: nestedSkillMd.length, sha256: nestedSkillSha },
      ]),
    );
    db.prepare(
      "UPDATE object_sources SET url = 'https://github.com/alice/repo/blob/main/demo/SKILL.md' WHERE id = ?",
    ).run(srcId);
    const nestedMismatchFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/SKILL.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/nested/SKILL.md`)) {
        return new Response("# Modified nested SKILL.md\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    expect((await resolveVerifiedGithubPins(db, "fake-token", nestedMismatchFetch)).size).toBe(0);

    const v3DbPath = path.join(tmpDir, "v3-pin.db");
    const v3Db = new DatabaseSync(v3DbPath);
    cleanups.push(() => {
      v3Db.close();
    });
    initV3Schema(v3Db);
    seedObject(v3Db, { objectId: "obj:v3pin", primaryVersionId: "ver:v3pin1", name: "Demo V3", author: "alice" });
    seedVersion(v3Db, { versionId: "ver:v3pin1", objectId: "obj:v3pin", skillId: "skill:v3p", rootDir: "demo" });
    v3Db
      .prepare(
        "UPDATE object_versions SET entry_path = 'CUSTOM.md', skill_md = ?, skill_md_sha256 = ?, file_tree_json = ? WHERE version_id = 'ver:v3pin1'",
      )
      .run(
        skillMd,
        entrySha,
        JSON.stringify([
          { path: "CUSTOM.md", size: skillMd.length, sha256: entrySha },
          { path: "SKILL.md", size: companionSkillMd.length, sha256: companionSkillSha },
        ]),
      );
    const v3SrcRes = v3Db.prepare(
      `INSERT INTO object_sources (
        object_id, version_id, platform, url, raw_id, author, downloads, stars, fetched_at
      ) VALUES ('obj:v3pin', 'ver:v3pin1', 'skillssh',
                'https://github.com/alice/repo/blob/main/demo/CUSTOM.md', 'alice/repo', 'alice', 0, 5, '2026-12-01T00:00:00Z')`,
    ).run();
    const v3SrcId = Number(v3SrcRes.lastInsertRowid);
    const v3MismatchFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/CUSTOM.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/SKILL.md`)) {
        return new Response("# Modified companion SKILL.md\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    expect((await resolveVerifiedGithubPins(v3Db, "fake-token", v3MismatchFetch)).size).toBe(0);
    const v3MatchFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("api.github.com/repos/alice/repo/commits/main")) {
        return new Response(COMMIT_A, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/CUSTOM.md`)) {
        return new Response(skillMd, { status: 200 });
      }
      if (s.includes(`raw.githubusercontent.com/alice/repo/${COMMIT_A}/demo/SKILL.md`)) {
        return new Response(companionSkillMd, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    expect((await resolveVerifiedGithubPins(v3Db, "fake-token", v3MatchFetch)).get(v3SrcId)).toBe(
      `https://github.com/alice/repo/blob/${COMMIT_A}/demo/CUSTOM.md`,
    );

    db.prepare(
      `INSERT INTO skill_aliases (skill_id, object_id, version_id)
       VALUES ('skill:historical-alias', 'obj:v4pin', 'ver:v4pin1')`,
    ).run();
    const optOutPath = path.join(tmpDir, "opt-out.json");
    fs.writeFileSync(optOutPath, "[]");
    executeTakedown({
      idOrUrl: "obj:v4pin",
      reason: "owner_request",
      dbPath,
      optOutPath,
      deleteGcs: false,
    });
    const remainingObjs = db.prepare("SELECT COUNT(*) AS n FROM objects WHERE object_id = 'obj:v4pin'").get() as { n: number };
    const remainingAliases = db.prepare("SELECT COUNT(*) AS n FROM skill_aliases WHERE object_id = 'obj:v4pin'").get() as { n: number };
    expect(remainingObjs.n).toBe(0);
    expect(remainingAliases.n).toBe(0);
    const lookup = loadExcludedCatalogLookup({ v3DbPath: dbPath, optOutPath });
    expect(lookup.optedOutSkillIds.has("skill:historical-alias")).toBe(true);
    expect(lookup.optedOutSkillIds.has("skill:primary")).toBe(true);
    const jsonOnlyLookup = loadExcludedCatalogLookup({ v3DbPath: path.join(tmpDir, "missing.db"), optOutPath });
    expect(jsonOnlyLookup.optedOutSkillIds.has("skill:historical-alias")).toBe(true);
    expect(jsonOnlyLookup.optedOutSkillIds.has("skill:primary")).toBe(true);
  });
});
