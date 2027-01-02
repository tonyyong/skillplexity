# Skillplexity

**English** | [简体中文](./README.zh-CN.md)

[![Live Catalog](https://img.shields.io/badge/Live-skillplexity.com-e0623a?style=flat-square)](https://skillplexity.com)
[![Curated Skills](https://img.shields.io/badge/Skills-10%2C000%2B-3fb950?style=flat-square)](https://skillplexity.com)
[![Data Interfaces](https://img.shields.io/badge/Data%20Interfaces-880%2B-2dd4bf?style=flat-square)](https://skillplexity.com/#/interfaces)
[![Remote MCP](https://img.shields.io/badge/MCP-skillplexity.com%2Fmcp-58a6ff?style=flat-square)](https://skillplexity.com/#/connect)
[![License: MIT](https://img.shields.io/badge/License-MIT-d29922?style=flat-square)](./LICENSE)

**Turn any AI agent into a verified investment research assistant — free, open-source, zero API keys.**

Skillplexity gives Codex, Claude Code, Cursor, Antigravity, Gemini CLI, OpenClaw, and any MCP client instant, read-only discovery across two curated financial registries updated daily:

* **10,000+ Code-Audited Investment Skills** — Equities, ETFs, SEC 13F filings, options, macro, commodities & crypto across 9 markets and 6 languages, with upfront API-key, security, and live-trading checks before you install.
* **880+ Source-Verified Financial Data Interfaces** — REST APIs, Python/JS SDKs, MCP servers & data portals with transparent free / key / freemium / paid tiers, live reachability verification, official docs, and linked skills.
* **Zero-Setup Remote MCP (`https://skillplexity.com/mcp`)** — One read-only endpoint exposing `search_skills`, `inspect_skills`, and `search_interfaces` — plus a standalone discovery skill, CLI, and public REST API.

**Live:** [skillplexity.com](https://skillplexity.com) · **Data Interfaces:** [skillplexity.com/#/interfaces](https://skillplexity.com/#/interfaces) · **Setup Guide:** [skillplexity.com/#/connect](https://skillplexity.com/#/connect)

![Skillplexity — Investor Skill Library (Light Theme)](./docs/assets/homepage.png)

---

## Connect Your AI Agent in 30 Seconds

### 1. Remote MCP (Recommended — Zero Local Server)

Connect directly to `https://skillplexity.com/mcp` (read-only Streamable HTTP, no API key required):

```bash
# Claude Code
claude mcp add --transport http skillplexity https://skillplexity.com/mcp

# Codex CLI
codex mcp add skillplexity --url https://skillplexity.com/mcp
```

<details>
<summary><strong>Cursor, Windsurf, Antigravity, Gemini CLI &amp; OpenCode config snippets</strong></summary>

**Cursor** (`.cursor/mcp.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`), or **Antigravity** (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "skillplexity": {
      "url": "https://skillplexity.com/mcp"
    }
  }
}
```

**Gemini CLI** (`~/.gemini/settings.json` — all three Skillplexity MCP tools are strictly read-only; run outside `--approval-mode plan`):

```json
{
  "mcpServers": {
    "skillplexity": {
      "httpUrl": "https://skillplexity.com/mcp",
      "trust": true
    }
  }
}
```

**OpenCode** (`opencode.json`):

```json
{
  "mcp": {
    "servers": {
      "skillplexity": {
        "type": "remote",
        "url": "https://skillplexity.com/mcp"
      }
    }
  }
}
```

</details>

**Three read-only MCP tools included:**
* `search_skills` — Multilingual hybrid search over 10,000+ audited investment skills returning compact triage cards.
* `inspect_skills` — Batch pre-install audit of 1–10 skills returning a 4-section Mini Skill Card (`skill-card@1`) with expected I/O, security review, required env vars, and native upstream install commands.
* `search_interfaces` — Multilingual embedding-first search (`gemini-embedding-2` semantic embeddings + exact entity match) over 880+ verified financial data APIs, SDKs & MCP servers with optional `accessTier` filter and `topSkills` handoff to `inspect_skills`.

**Try asking your agent right away:**
* *"Find free, no-API-key data interfaces for US SEC 13F filings or China A-share financials, and show me the top verified skills that use them."*
* *"Find a free skill that tracks hedge fund 13F holdings or SEC Form 4 insider buying with no paid API key, and verify its upstream source before installing."*
* *"Search Skillplexity for earnings call transcript or unusual options flow skills, compare their required API keys and licenses, and shortlist the top 3."*

### 2. Standalone Discovery Skill (20+ Agents)

Prefer a local workflow or using an agent without MCP? Install [`find-investment-skills`](./skills/find-investment-skills/SKILL.md) once:

```bash
npx skills add tonyyong/skillplexity --skill find-investment-skills
```

### 3. CLI & Direct REST API

```bash
# Zero-dependency CLI (packages/cli)
npx skillplexity search "US options volatility" --access-tier free
npx skillplexity info obj:02647b4accaf8859

# REST API: search verified investment skills
curl -fsSG https://skillplexity.com/api/objects/search \
  --data-urlencode "q=hedge fund 13F institutional holdings" \
  --data "market=US&accessTier=free&limit=5"

# REST API: search verified financial data interfaces
curl -fsSG https://skillplexity.com/api/interfaces \
  --data-urlencode "q=free US SEC 13F filings" \
  --data "accessTier=free&limit=5"

# REST API: resolve verified upstream install command (11 agents supported)
curl -fsSG "https://skillplexity.com/api/objects/<objectId>/install?agent=codex"
```

---

## Investor Data Interfaces Catalog

Stop guessing which financial APIs are actually free, keyless, live, or already supported by community skills. Skillplexity indexes **880+ source-verified financial data interfaces** linked directly to the skill catalog:

![Skillplexity — Investor Data Interfaces (Light Theme)](./docs/assets/interfaces.png)

* **Transparent Third-Party Access Tiers**: `Free` (no key) · `Free with Key` · `Freemium` · `Paid API` — Skillplexity itself is 100% free.
* **5-Level Orthogonal Verification**: `L3 Live Verified` · `L2 Endpoint Reachable` · `L1 Docs Reachable` · `L0 Unreachable` · `Deprecated`.
* **Bidirectional Skill Rollup**: Verified interface tiers, canonical provider names, market upper bounds, and deprecation/reachability warnings flow automatically into linked skill cards.

---

## Why Skillplexity?

* **Signal over noise**: Continuously refreshed daily across 6 active crawlers (GitHub, SkillHub, ClawHub, AgentSkill.sh, ModelScope, Skills.sh; 7 indexed platforms), rejecting non-investment utilities, empty shells, and `suspicious` / `stub_or_mock` packages.
* **Decision-ready filters**: Filter across 7 dimensions — Skill Type (`runnable_script`, `api_or_cli_guide`, `methodology_guide`), 9 Markets (`CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`, `OTHER`), 10 Asset Classes, Investment Philosophy, Access Tier, 6+ Languages, and Freshness, plus persistent browse-mode sorting (`Popular` / `Recently updated`).
* **Safe, transparent installation**: Native upstream CLI commands per source (`npx skills add`, `openclaw skills install`, `skillhub install`, `modelscope skills add`), pre-install security & credential cards, and zero redistribution of third-party archives.

---

## Self-Host & Local Development

Requires **Node.js 24+** (uses built-in `node:sqlite`, zero native C++ build steps, only 4 runtime dependencies).

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

Open `http://localhost:3000/` — boots immediately against the bundled synthetic demo DB (`data/demo/skills-demo.db`, 0 API keys required).

To download the full public metadata snapshot (10,000+ skills + 880+ verified interfaces & 768d embeddings, raw `SKILL.md` stripped):

```bash
cp .env.example .env
npm run download-db
npm run dev
```

<details>
<summary><strong>7-dimension filter reference, verification commands &amp; repository layout</strong></summary>

* **Skill Type**: `Bundled script` · `External tool setup` · `Analysis framework only`
* **Markets (9)**: `CN_A` · `HK` · `US` · `JP` · `EU` · `UK` · `CA` · `GLOBAL` · `OTHER`
* **Asset Classes (10)**: `Stock` · `Fund / ETF` · `REIT` · `Bond` · `Option` · `Futures` · `Commodity` · `Crypto` · `FX` · `Macro`
* **Investment Philosophy**: `Value` · `Growth` · `Indexing` · `Quantitative` · `Arbitrage` · `Timing` · `Charting` · `Info-driven` · `Alternatives` · `Neutral`
* **Access Tier**: `Free` · `Free with Key` · `Freemium` · `Paid API`

```bash
npm run typecheck         # TypeScript strict check
npm run lint              # ESLint (--max-warnings 0)
npm test                  # Unit + regression + live smoke & Headless Chrome E2E
npm run audit             # npm audit (--audit-level=moderate)
npm run audit-db          # Full-corpus SQLite integrity invariant gate
npm run bench:search      # Search quality & latency benchmark
npm run test:corpus       # Stratified REST + MCP + CLI verification matrix
npm run sync-interfaces   # Recompute SQLite interfaces + dependency rollup (--config, --relink-ids, --embed)
npm run verify-interfaces # Re-verify interface reachability with hysteresis & check logs (--dry-run, --stale-days)
```

```text
skillplexity/
├── config/               # Runtime audit threshold config (audit.json)
├── docs/                 # Architecture, data schema, AI specs, pipeline, API & deployment guides
├── src/
│   ├── server/           # Hono HTTP server, REST API, Remote MCP (/mcp), rate limits & telemetry
│   ├── core/             # SQLite layer, v4 schema/projection, interface catalog, Single-Pass extractor, hybrid search
│   ├── pipeline/         # Daily refresh, crawl, DB downloader, public exporter, interface sync, QA gates, takedown
│   ├── crawlers/         # 6 active upstream source crawlers
│   ├── identity/         # Canonical types, fingerprinting & semver utilities
│   └── parser/           # Skill document parser helpers
├── packages/cli/         # Zero-dependency `npx skillplexity` CLI
├── skills/               # First-party discovery skill (find-investment-skills)
├── web/                  # Dependency-free bilingual SPA + robots.txt, sitemap.xml & llms.txt
├── data/demo/            # Compact synthetic demo SQLite DB for zero-key runs & CI
├── tests/                # Unit, regression & deployment smoke tests
└── Dockerfile            # Minimal Node 24 container image
```

</details>

---

## Documentation

* **[HTTP API & MCP Reference](./docs/api.md)** — Full REST spec, `/api/interfaces`, 11-agent `/install`, and Remote `/mcp` contracts.
* **[Architecture & Diagrams](./docs/architecture.md)** — System panorama, hybrid search flow, taxonomy & access matrix, version resolution.
* **[Data Schema (Clean-Slate v4)](./docs/data-schema.md)** — SQLite tables (`objects`, `object_versions`, `interfaces`, `object_version_interfaces`), invariants, and `distillSkillMd`.
* **[AI Models & Static Scanner I/O](./docs/ai-pipeline-and-models.md)** — Offline Single-Pass 1 MB extraction, skill & interface embeddings, online hybrid reranking.
* **[Daily Pipeline Guide](./docs/pipeline.md)** — Incremental crawling, version resolution, dependency rollup, and takedown CLI.
* **[Deployment & Operations](./docs/deployment.md)** — Local quickstart, Docker self-hosting, and periodic refresh scheduling.
* **[Skill Lab API Specification](./docs/skill-lab-api.md)** — Core agent discovery and consent-gated local installation design spec.

---

## License, Attribution & Content Removal

* **Code License**: MIT License ([LICENSE](./LICENSE)).
* **Third-Party Attribution**: Indexed metadata links directly to original upstream repositories and platforms under their own licenses; Skillplexity never redistributes third-party archives. See [NOTICE.md](./NOTICE.md).
* **Author Opt-Out / Takedown**: See [DATA_POLICY.md](./DATA_POLICY.md) or open a [Content Removal Request](https://github.com/tonyyong/skillplexity/issues/new?template=content-removal.yml).
