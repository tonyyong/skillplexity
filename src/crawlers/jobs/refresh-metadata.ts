#!/usr/bin/env node
import "../../core/env.js";
import { loadCorpus, saveCorpus, recomputeAggregatedStats } from "../corpus.js";
import type { GitHubMeta, ProvenanceSource } from "../../identity/types.js";
import { recordRun, loadCrawlState, saveCrawlState } from "../state.js";

const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) { console.error("❌ GITHUB_TOKEN unset"); process.exit(1); }
const GITHUB_API = "https://api.github.com";
const GH = { Authorization: `Bearer ${TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "Skillplexity/1.0" };
const force = process.argv.includes("--force");
const TTL_MS = 20 * 3600 * 1000;

function ownerRepo(url: string): { owner: string; repo: string } | null {
  const m = url.match(/github\.com\/([^/]+)\/([^/]+?)(?:\/blob\/|\/tree\/|\.git|$|[?#])/);
  return m ? { owner: m[1], repo: m[2] } : null;
}
async function ghJSON(url: string, attempt = 0): Promise<unknown> {
  try {
    const res = await fetch(url, { headers: GH });
    const isRateLimited =
      res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
    if (isRateLimited && attempt < 2) {
      const resetSec = Number(res.headers.get("x-ratelimit-reset") ?? "0");
      const rawWait = resetSec > 0 ? resetSec * 1000 - Date.now() + 1000 : 15_000;
      const w = Math.max(1000, Math.min(rawWait, 65_000));
      console.log(`\n  ⏳ GH rate limited ${Math.round(w / 1000)}s`);
      await new Promise((r) => setTimeout(r, w));
      return ghJSON(url, attempt + 1);
    }
    return res.ok ? await res.json() : null;
  } catch { return null; }
}
async function getJSON(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  try { const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "Skillplexity/1.0", ...headers } }); return res.ok ? await res.json() : null; } catch { return null; }
}

interface GhRepoMeta {
  stargazers_count?: number;
  forks_count?: number;
  topics?: unknown;
  subscribers_count?: number;
  watchers_count?: number;
  open_issues_count?: number;
  created_at?: string;
  pushed_at?: string;
  updated_at?: string;
  license?: { spdx_id?: string } | null;
  language?: string;
  size?: number;
  default_branch?: string;
}

interface GhRelease {
  tag_name?: string;
  published_at?: string;
}

interface ClawhubResponse {
  skill?: {
    updatedAt?: number;
    stats?: {
      stars?: number;
      comments?: number;
      downloads?: number;
      installsAllTime?: number;
      installsCurrent?: number;
      versions?: number;
    };
  };
  latestVersion?: { version?: string; createdAt?: number };
}

async function refreshGithub(src: ProvenanceSource): Promise<boolean> {
  const or = ownerRepo(src.url); if (!or) return false;
  const meta = (await ghJSON(`${GITHUB_API}/repos/${or.owner}/${or.repo}`)) as GhRepoMeta | null; if (!meta) return false;
  const rels = (await ghJSON(`${GITHUB_API}/repos/${or.owner}/${or.repo}/releases?per_page=100`)) as GhRelease[] | null;
  const prev = (src.githubMeta || {}) as GitHubMeta;
  src.githubMeta = {
    ...prev,
    stars: meta.stargazers_count ?? prev.stars ?? 0, forks: meta.forks_count ?? prev.forks ?? 0,
    topics: Array.isArray(meta.topics) ? meta.topics : prev.topics ?? null,
    watchers: meta.subscribers_count ?? meta.watchers_count ?? prev.watchers ?? 0,
    openIssues: meta.open_issues_count ?? prev.openIssues ?? 0,
    createdAt: meta.created_at ?? prev.createdAt ?? null, pushedAt: meta.pushed_at ?? prev.pushedAt ?? null, updatedAt: meta.updated_at ?? prev.updatedAt ?? null,
    license: meta.license?.spdx_id ?? prev.license ?? null, language: meta.language ?? prev.language ?? null,
    sizeKb: meta.size ?? prev.sizeKb ?? 0, defaultBranch: meta.default_branch ?? prev.defaultBranch ?? null,
    releaseCount: Array.isArray(rels) ? rels.length : prev.releaseCount ?? 0,
    latestReleaseTag: Array.isArray(rels) && rels[0]?.tag_name ? rels[0].tag_name : prev.latestReleaseTag ?? null,
    latestReleaseAt: Array.isArray(rels) && rels[0]?.published_at ? rels[0].published_at : prev.latestReleaseAt ?? null,
    fetchedAt: new Date().toISOString(),
  } as GitHubMeta;
  return true;
}
async function refreshClawhub(src: ProvenanceSource): Promise<boolean> {

  const raw = (src.path || "").replace(/^clawhub:/, "") || src.url || "";
  const slug = raw.split(/[?#]/)[0].split("/").filter(Boolean).pop();
  if (!slug) return false;
  const d = (await getJSON(`https://clawhub.ai/api/skill?slug=${encodeURIComponent(slug)}`)) as ClawhubResponse | null; if (!d?.skill) return false;
  const st = d.skill.stats || {}; const lv = d.latestVersion || {};
  const prev = (src.githubMeta || {}) as GitHubMeta;
  const toIso = (n?: number) => (n ? new Date(n).toISOString() : prev.pushedAt ?? null);
  const releaseIso = lv.createdAt ? new Date(lv.createdAt).toISOString() : toIso(d.skill.updatedAt);
  src.githubMeta = {
    ...prev,
    stars: st.stars ?? prev.stars ?? 0, openIssues: st.comments ?? prev.openIssues ?? 0,
    downloads: st.downloads ?? prev.downloads ?? null, installs: st.installsAllTime ?? st.installsCurrent ?? prev.installs ?? null,
    pushedAt: releaseIso, updatedAt: releaseIso,
    releaseCount: st.versions ?? prev.releaseCount ?? 0,
    latestReleaseTag: lv.version ?? prev.latestReleaseTag ?? null, latestReleaseAt: releaseIso,
    fetchedAt: new Date().toISOString(),
  } as GitHubMeta;
  return true;
}

function refreshSkillhub(): Promise<boolean> {
  return Promise.resolve(false);
}

async function main() {
  const skills = loadCorpus();
  const counts = { github: 0, clawhub: 0, skillhub: 0, skillssh: 0, agentskill: 0, modelscope: 0, skipped: 0, failed: 0 };
  const now = Date.now();
  let i = 0;
  for (const s of skills) {
    for (const src of s.provenance?.sources ?? []) {
      const gm = src.githubMeta as (GitHubMeta & { fetchedAt?: string }) | null;
      if (!force && gm?.fetchedAt && now - new Date(gm.fetchedAt).getTime() < TTL_MS) { counts.skipped++; continue; }
      if (src.platform === "skillhub" || src.platform === "modelscope") {
        await refreshSkillhub();
        counts.skipped++;
        continue;
      }
      let ok = false;
      try {
        if (src.platform === "github" || src.platform === "skillssh" || src.platform === "agentskill" || ownerRepo(src.url)) ok = await refreshGithub(src);
        else if (src.platform === "clawhub") ok = await refreshClawhub(src);
      } catch { ok = false; }
      if (ok) {
        if (
          src.platform === "github" ||
          src.platform === "clawhub" ||
          src.platform === "skillssh" ||
          src.platform === "agentskill"
        ) {
          counts[src.platform] += 1;
        }
        recomputeAggregatedStats(s);
      }
      else counts.failed++;
    }
    i++;
    process.stdout.write(`\r   ${i}/${skills.length}  gh:${counts.github} claw:${counts.clawhub} ssh:${counts.skillssh} as:${counts.agentskill} skip:${counts.skipped} fail:${counts.failed}   `);
    if (i % 25 === 0) saveCorpus(skills);
  }
  saveCorpus(skills);
  let state = loadCrawlState();
  for (const k of ["github", "clawhub", "skillssh", "agentskill"] as const) state = recordRun(state, k, "refresh", counts[k]);
  saveCrawlState(state);
  console.log(`\nrefresh-metadata: gh ${counts.github} | claw ${counts.clawhub} | ssh ${counts.skillssh} | as ${counts.agentskill} | skip ${counts.skipped} | fail ${counts.failed}`);
}
main().catch((e) => { console.error("❌ Fatal:", e); process.exit(1); });
