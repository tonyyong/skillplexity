# Skillplexity

**English** | [简体中文](./README.zh-CN.md)

**The open discovery catalog and search engine for investment-domain AI agent skills.**

**9,300+ curated investment skills** · **6 upstream platforms** · **6-language discovery** · **7 structured investing dimensions** · **Updated daily** · Live at **[skillplexity.com](https://skillplexity.com)**

![Skillplexity — Investment Skill Library](./docs/assets/homepage.png)

---

## Why Skillplexity?

AI agents are rapidly changing how self-directed investors, analysts, and quants research markets — from reading SEC, EDINET, and DART filings and screening equities to monitoring macro indicators, options volatility, commodities, and crypto flows. Thousands of reusable **AI agent skills** are already shared across GitHub, SkillHub, ClawHub, AgentSkill.sh, ModelScope, and Skills.sh.

**The problem is discovery and signal-to-noise:**
* Useful investment skills are scattered across fragmented platforms with duplicate mirrors and inconsistent version numbers.
* General skill directories mix real investing tools with unrelated coding helpers, thin marketing blurbs, and broken stubs missing their scripts or data.
* Investors cannot filter by what actually matters to a decision: *Which market? Which asset class? Tool or investing methodology? Runs out of the box, requires an API key, or sits behind a paid subscription?*

**Our goal** is to maintain an open, barrier-free **Investment Skill Library** so anyone building or using investing agents can discover trustworthy skills in seconds, compare versions across platforms, and go straight to the author's original source — while providing a clean, structured API foundation for downstream evaluation frameworks, MCP servers, and agent workflows.

---

## What You Can Do With Skillplexity

* **Explore 9,300+ Verified Investment Skills**: Continuously refreshed every day from GitHub, SkillHub, ClawHub, AgentSkill.sh, ModelScope, and Skills.sh, automatically filtering out non-investment noise, broken stubs, and incomplete shells.
* **Filter Across 7 Investing Dimensions**:
  * **Skill Category**: `Tools` · `Methodology` · `Hybrid`
  * **Market**: `CN_A` · `HK` · `US` · `CA` · `Global`
  * **Asset Class**: `Stock` · `Fund / ETF` · `Bond` · `Option` · `Futures` · `Commodity` · `Crypto` · `FX`
  * **Investment Philosophy**: `Value` · `Growth` · `Indexing` · `Arbitrage` · `Timing` · `Charting` · `Info-driven` · `Alternatives` · `Neutral`
  * **Access Model**: `Free` (no key required) · `Free with Key` (free API key) · `Freemium` (free tier + paid upgrades) · `Paid` (paid API/subscription)
  * **Language**: `English` · `Chinese` · `Spanish` · `French` · `Japanese` · `Korean` · `Other`
  * **Freshness**: `Last 24 hours` · `Last 7 days` · `Last 30 days` · `Past 3 months`
* **Cross-Lingual High-Precision Search (EN, ZH, JA, KO, ES, FR)**: Understands multilingual investing queries as well as exact API names and technical identifiers, filtering out off-topic asset classes instead of flooding later pages with keyword noise.
* **Inspect Primary Skill Docs & Directory Structure**: Preview each skill's primary entry document (`SKILL.md` or custom entry doc) and package directory structure directly in the web UI, with direct links to upstream publishers.
* **Track Cross-Platform Mirrors & Versions**: Consolidates identical packages and cross-platform upgrades into one canonical skill record while preserving version history and direct upstream attribution.
* **Integrate via REST API, Remote MCP, or First-Party Discovery Skill**: Search via `GET https://skillplexity.com/api/objects/search`, resolve verified upstream install handoffs for **5 agents** (`codex`, `claude-code`, `openclaw`, `antigravity`, `pi`) via `GET https://skillplexity.com/api/objects/:objectId/install`, connect remote MCP clients to `https://skillplexity.com/mcp` (`search_skills`, `get_skill`), or use the bundled [`skills/find-investment-skills/SKILL.md`](./skills/find-investment-skills/SKILL.md) workflow.

---

## Quickstart

Requires **Node.js 24+**.

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

Open `http://localhost:3000/` — the server boots immediately with a bundled demo catalog so you can try search, filters, and detail views with zero API keys.

To load the full 9,300+ skill metadata index snapshot or enable semantic hybrid search:

```bash
cp .env.example .env
npm run download-db   # Pull the latest published metadata-only SQLite index
npm run dev
```

To run tests and code checks locally:

```bash
npm test
npm run typecheck
npm run lint
```

---

## Under the Hood

For contributors and self-hosters who want to extend or deploy Skillplexity:

* **Lightweight Single-SQLite Core**: Built on Node 24's built-in `node:sqlite` and Hono with minimal runtime dependencies (`hono`, `fflate`, `tsx`, `@modelcontextprotocol/sdk`) and a dependency-free vanilla web UI.
* **Two-Stage Hybrid Search**: Combines bilingual SQLite FTS5 full-text search with 768-dimensional semantic recall and lazy per-page precision verification.
* **Automated Daily Pipeline**: Runs incremental discovery, cross-platform version consolidation, single-pass structured classification, and daily change reporting.

### Repository Layout

```text
skillplexity/
├── docs/                 # Architecture diagrams, pipeline guide, HTTP API & deployment docs
├── src/
│   ├── server/           # Hono HTTP server, Skill Lab REST API, remote MCP (/mcp), rate limits
│   ├── core/             # SQLite DB layer, hybrid search, Gemini v3.5 client, taxonomy, version resolver
│   ├── pipeline/         # Daily refresh orchestrator, parallel crawl runner, DB downloader, source repair, takedown CLI
│   ├── crawlers/         # 6 active upstream source crawlers, >20MB subdir fallback & static access scanner
│   ├── access/           # External-API & dependency scanner (skill-access@1)
│   └── identity/         # Canonical types, fingerprinting, and semver utilities
├── skills/               # First-party discovery skill (find-investment-skills)
├── data/curation/        # 6-language ontology relevance seeds, blocklist, and discovery queries
├── web/                  # Vanilla SPA (Skill Library, Detail, Daily Refresh Reports)
├── data/demo/            # Compact synthetic demo database for zero-key local runs & CI
├── deploy/               # macOS launchd daily-refresh template
├── tests/                # Unit, regression, and deployment smoke tests
└── Dockerfile            # Minimal Node 24 container image
```

---

## Documentation

* **[Architecture & Diagrams](./docs/architecture.md)** — System panorama, hybrid search flow, taxonomy & access-model matrix, version resolution, and data schema.
* **[Daily Pipeline Guide](./docs/pipeline.md)** — Incremental crawling, staging-to-production sync, structured classification, and takedown CLI.
* **[HTTP API & MCP Reference](./docs/api.md)** — Full REST specification, `/api/objects/:objectId/install` contract, remote `/mcp` tools, and downstream service contracts.
* **[Skill Lab API Specification](./docs/skill-lab-api.md)** — Design specification for agent discovery, source resolution, consent-gated local installation, and MCP delivery.
* **[Deployment & Operations](./docs/deployment.md)** — Local quickstart, Docker, Google Cloud Run, and macOS `launchd` automation.

---

## License, Attribution & Content Removal

* **Code License**: The Skillplexity codebase, schema, taxonomy, and documentation are licensed under the **[MIT License](./LICENSE)**.
* **Third-Party Skills**: Indexed metadata links directly to original upstream repositories and platforms. All third-party skill content remains the property of its respective authors under their original upstream licenses, and Skillplexity does not redistribute third-party packages. See **[NOTICE.md](./NOTICE.md)**.
* **Author Opt-Out / Takedown**: If you are a skill author or rights holder and want your skill removed from Skillplexity (and permanently excluded from future crawls), see **[DATA_POLICY.md](./DATA_POLICY.md)** or submit a **[Content Removal Request](https://github.com/tonyyong/skillplexity/issues/new?template=content-removal.yml)**.
