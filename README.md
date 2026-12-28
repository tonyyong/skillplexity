# Skillplexity

**English** | [简体中文](./README.zh-CN.md)

[![Live Catalog](https://img.shields.io/badge/Live-skillplexity.com-e0623a?style=flat-square)](https://skillplexity.com)
[![Curated Skills](https://img.shields.io/badge/Skills-10%2C000%2B-3fb950?style=flat-square)](https://skillplexity.com)
[![Remote MCP](https://img.shields.io/badge/MCP-skillplexity.com%2Fmcp-58a6ff?style=flat-square)](https://skillplexity.com/#/connect)
[![Platforms](https://img.shields.io/badge/Crawlers-6%20active%20(7%20platforms)-a371f7?style=flat-square)](https://skillplexity.com)
[![Languages](https://img.shields.io/badge/Languages-6-2dd4bf?style=flat-square)](https://skillplexity.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-d29922?style=flat-square)](./LICENSE)

**The open-source Investor Skill Library, Investor Data Interfaces catalog, and discovery engine for investment-domain AI agents.**

**10,000+ curated investment skills** · **880+ verified financial data interfaces** · **6 active crawlers (7 indexed platforms)** · **6-language discovery** · **Updated daily** · Live at **[skillplexity.com](https://skillplexity.com)** · Data Interfaces at **[skillplexity.com/#/interfaces](https://skillplexity.com/#/interfaces)** · Setup guide at **[skillplexity.com/#/connect](https://skillplexity.com/#/connect)**

![Skillplexity — Investor Skill Library](./docs/assets/homepage.png)

---

## Use With Your AI Agent (30 Seconds)

Plug Skillplexity into **Codex**, **Claude Code**, **Antigravity**, **Pi**, **Cursor**, **Windsurf**, or any MCP-compatible agent — zero API keys and zero local servers required.

### 1. Install the Discovery Skill (Recommended)

Gives your agent the [`find-investment-skills`](./skills/find-investment-skills/SKILL.md) workflow to search with strict market/asset/access filters and inspect required API keys. `npx skills` automatically detects your installed agent (Codex, Claude Code, Antigravity, Cursor, Windsurf, Pi, OpenClaw, and 20+ more):

```bash
npx skills add tonyyong/skillplexity --skill find-investment-skills
```

Then ask your agent naturally:
* *"Find a free skill that tracks hedge fund 13F holdings or SEC Form 4 insider buying with no paid API key, and verify its upstream source before installing."*
* *"Search Skillplexity for earnings call transcript and guidance analysis skills, compare their required API keys, and shortlist the top 3."*
* *"Find skills for unusual options flow or Polymarket prediction market arbitrage, show their access constraints and licenses, and ask before installing."*

### 2. Connect Remote MCP (`https://skillplexity.com/mcp`)

Read-only Streamable HTTP MCP server exposing `search_skills` (compact triage JSON), `inspect_skills` (single-channel 4-section Mini Skill Card Markdown projected live from `skill-card@1`), and `search_interfaces` (EN/ZH purpose-driven discovery over 880+ verified financial data APIs, SDKs, MCP servers & portals with optional `accessTier` filter and linked skill handoff):

```bash
# Claude Code (one-liner)
claude mcp add --transport http skillplexity https://skillplexity.com/mcp

# Codex CLI (one-liner)
codex mcp add skillplexity --url https://skillplexity.com/mcp
```

For **Cursor** (`.cursor/mcp.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`), or **Antigravity** (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "skillplexity": {
      "url": "https://skillplexity.com/mcp"
    }
  }
}
```

For **Gemini CLI** (`~/.gemini/settings.json`), use `httpUrl` with `"trust": true` (all three Skillplexity MCP tools are strictly read-only; run outside `--approval-mode plan`, as Gemini CLI Plan Mode currently hides MCP tools):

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

For **OpenCode**:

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

### 3. CLI (`npx skillplexity`)

Search the catalog and inspect upstream sources and native install commands directly from your terminal (package source in [`packages/cli`](./packages/cli)):

```bash
npx skillplexity search "US options volatility" --access-tier free
npx skillplexity info obj:02647b4accaf8859
```

### 4. Direct REST API

```bash
# Search verified investment skills
curl -fsSG https://skillplexity.com/api/objects/search \
  --data-urlencode "q=hedge fund 13F institutional holdings" \
  --data "market=US&accessTier=free&limit=5"

# Resolve a verified upstream install command (supports 11 agents: codex, claude-code, gemini-cli, openclaw, antigravity, cursor, windsurf, opencode, github-copilot, hermes-agent, pi)
curl -fsSG "https://skillplexity.com/api/objects/<objectId>/install?agent=codex"

# Search verified upstream financial data interfaces (REST + MCP search_interfaces)
curl -fsSG https://skillplexity.com/api/interfaces \
  --data-urlencode "q=free US SEC 13F filings" \
  --data "accessTier=free&limit=5"
```

---

## Why Skillplexity?

AI agents are rapidly changing how self-directed investors, analysts, and quants research markets — from reading SEC, EDINET, and DART filings and screening equities to monitoring macro indicators, options volatility, commodities, and crypto flows. Thousands of reusable **AI agent skills** are already shared across GitHub, SkillHub, ClawHub, AgentSkill.sh, ModelScope, and Skills.sh.

**The problem is discovery and signal-to-noise:**
* Useful investment skills are scattered across fragmented platforms with duplicate mirrors and inconsistent version numbers.
* General skill directories mix real investing tools with unrelated coding helpers, thin marketing blurbs, and broken stubs missing their scripts or data.
* Investors cannot filter by what actually matters to a decision: *Which market? Which asset class? Tool or investing methodology? Runs out of the box, requires an API key, or sits behind a paid subscription?*

**Our goal** is to maintain an open, barrier-free **Investor Skill Library** so anyone building or using investing agents can discover trustworthy skills in seconds, compare versions across platforms, and install safely from the author's original source — while providing a clean, structured API and MCP foundation for downstream evaluation frameworks and agent workflows.

---

## What You Can Do With Skillplexity

* **Explore 10,000+ Verified Investment Skills**: Continuously refreshed every day from 6 active crawlers (GitHub, SkillHub, ClawHub, AgentSkill.sh, ModelScope, and Skills.sh; 7 indexed platforms including historical SkillsMP entries), automatically filtering out non-investment noise, broken stubs, and incomplete shells.
* **Filter Across 7 Investing Dimensions**:
  * **Skill Type** (`executionMode`): `Bundled script` · `External tool setup` · `Analysis framework only`
  * **Market**: `CN_A` · `HK` · `US` · `JP` · `EU` · `UK` · `CA` · `Global`
  * **Asset Class**: `Stock` · `Fund / ETF` · `REIT` · `Bond` · `Option` · `Futures` · `Commodity` · `Crypto` · `FX` · `Macro`
  * **Investment Philosophy**: `Value` · `Growth` · `Indexing` · `Quantitative` · `Arbitrage` · `Timing` · `Charting` · `Info-driven` · `Alternatives` · `Neutral`
  * **Access tier**: `Free` (no key required) · `Free with Key` (free API key) · `Freemium` (free tier + paid upgrades) · `Paid API` (paid API/subscription)
  * **Language**: `English` · `Chinese` · `Spanish` · `French` · `Japanese` · `Korean` · `Other`
  * **Freshness**: `Last 24 hours` · `Last 7 days` · `Last 30 days` · `Past 3 months`
* **Cross-Lingual High-Precision Search (EN, ZH, JA, KO, ES, FR)**: Understands multilingual investing queries as well as exact API names and technical identifiers, filtering out off-topic asset classes instead of flooding later pages with keyword noise. The web UI is fully bilingual (EN / ZH) with automatic browser-language detection.
* **Transparent Source-Based Native Install Commands**: Every skill detail page shows instant, native upstream CLI commands per source (`npx skills add` for GitHub, `openclaw skills install` / `npx -y clawhub@latest install` for ClawHub, `skillhub install` for SkillHub, `modelscope skills add` for ModelScope) with multi-mirror source tabs — letting you choose the publisher and CLI you trust, while SkillHub `clawhub_<handle>` / `<handle>` aliases collapse to one canonical listing and ambiguous multi-publisher SkillHub slugs degrade to link-only upstream pages (across both `skill-card@1` and CLI) rather than emitting an ambiguous slug-only command. `/api/objects/:objectId/install` continues to serve verified `argv` resolution for automated agents.
* **Pre-Install Skill Card, Risk Banners & Primary Docs**: Every detail page defaults to a structured 4-section **Skill Card** tab (`Capability & Fit`, `Trust & Safety`, `Requirements & Credentials`, `Quick Start`) backed by full-package & monotonic pre-strip static security inspection across all bound archives (`suspicious` and `stub_or_mock` objects stay hard-hidden from public browse/search/catalog counts while displaying prominent risk banners and disabled install copying on direct lookup) and separate companion-file inventory vs. reviewed-content disclosure for documentation-only packages, paired with a **`SKILL.md`** tab to inspect the primary entry document and package directory structure directly in the web UI.
* **Track Cross-Platform Mirrors & Versions**: Consolidates identical packages and cross-platform upgrades into one canonical skill record while preserving version history and direct upstream attribution.
* **Built-In Issue Reporting & Structured Telemetry**: Every skill detail page includes a one-click bilingual **Report issue** panel (broken links, install errors, metadata/access mismatches, or author takedown) that opens a pre-filled GitHub Issue form, backed by zero-DB, privacy-safe structured JSON access logging across Web, CLI, REST, and MCP.

---

## Self-Host & Local Development

Requires **Node.js 24+**.

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

Open `http://localhost:3000/` — the server boots immediately with a bundled demo catalog so you can try search, filters, install handoffs, and detail views with zero API keys.

To load the full 10,000+ skill metadata index snapshot or enable semantic hybrid search:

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
npm run audit
npm run audit-db          # Full-corpus SQLite integrity invariant gate
npm run bench:search      # Search quality & latency benchmark (FTS5 or hybrid)
npm run test:corpus       # Stratified REST + MCP + CLI verification matrix
npm run test:e2e          # Headless Chrome E2E audit (desktop + mobile, EN + ZH)
```

---

## Under the Hood

For contributors and self-hosters who want to extend or deploy Skillplexity:

* **Lightweight Single-SQLite Core**: Built on Node 24's built-in `node:sqlite` and Hono with minimal runtime dependencies (`hono`, `fflate`, `tsx`, `@modelcontextprotocol/sdk`) and a dependency-free vanilla web UI.
* **Two-Stage Hybrid Search**: Lazily warms a lean in-memory 768-dimensional semantic index (via B-tree keyset seeks and the index-only `idx_v4_versions_search_lean` covering index) fused via Reciprocal Rank Fusion (`RRF`) with SQLite FTS5 BM25 (quoted CJK bigram phrases + short acronyms/codes) and exact entity matches plus protected first-window slots, then batch-hydrates `expected_input`, `capabilities`, `limitations`, `SKILL.md` distillation, sanitized query-anchored KWIC evidence, and install readiness strictly for the 50-candidate precision verification window (`rankScore` with symmetric `queryLanguageBoost`, monotonic `githubStarsBoost`, quality/readiness penalties, intent-aware service and skill-family diversification with atomic pagination locking, and `nearMatches` abstention; SQLite FTS5 also serves offline fallback) with page-depth/concurrency budget guardrails.
* **Automated Daily Pipeline**: Runs parallel discovery, cross-platform version consolidation with structural mirror provenance demotion, Single-Pass 1 MB structured extraction, zero-LLM versioned static fact reconciliation, batched checkpoint commits, and daily change reporting.

### Repository Layout

```text
skillplexity/
├── config/               # Runtime audit configuration
├── docs/                 # Architecture diagrams, data schema, AI specs, pipeline guide, HTTP API & deployment docs
├── src/
│   ├── server/           # Hono HTTP server, Skill Lab REST API, remote MCP (/mcp), rate limits & telemetry
│   ├── core/             # SQLite DB layer, Clean-Slate v4 schema/projection, Single-Pass 1 MB extractor, hybrid search, Gemini client, version resolver
│   ├── pipeline/         # Daily refresh (v4 Single-Pass), parallel crawl, DB downloader, source repair, 4-layer QA gates, takedown CLI
│   ├── crawlers/         # 6 active upstream source crawlers and >20MB subdir fallback
│   ├── identity/         # Canonical types, fingerprinting, and semver utilities
│   └── parser/           # Skill document parser helpers
├── packages/cli/         # Zero-dependency `npx skillplexity` CLI (`search` & `info`)
├── skills/               # First-party discovery skill (find-investment-skills)
├── data/curation/        # 6-language ontology relevance seeds, blocklist, and discovery queries
├── web/                  # Vanilla SPA (Investor Skill Library, Connect & Install, Detail, Daily Refresh)
├── data/demo/            # Compact synthetic demo database for zero-key local runs & CI
├── tests/                # Unit, regression, and deployment smoke tests
└── Dockerfile            # Minimal Node 24 container image
```

---

## Documentation

* **[Architecture & Diagrams](./docs/architecture.md)** — System panorama, hybrid search flow, taxonomy & access-model matrix, version resolution, and data schema.
* **[AI Models & Static Scanner I/O Spec](./docs/ai-pipeline-and-models.md)** — Complete input/output contracts for the full-ZIP static scanner and all 4 active offline/online AI call sites (Single-Pass LLM, Document Embedding, Query Embedding, Decision API, plus 0-LLM card projection).
* **[Data Schema (Clean-Slate v4)](./docs/data-schema.md)** — Canonical SQLite tables, length/truncation caps, popularity & upstream timestamp hygiene rules, MECE taxonomy, and `distillSkillMd` specification.
* **[Daily Pipeline Guide](./docs/pipeline.md)** — Incremental crawling, staging-to-production sync, structured classification, and takedown CLI.
* **[HTTP API & MCP Reference](./docs/api.md)** — Full REST specification, 11-agent `/api/objects/:objectId/install` resolution, remote `/mcp` tools, and downstream service contracts.
* **[Skill Lab API Specification](./docs/skill-lab-api.md)** — Design specification for agent discovery, source resolution, consent-gated local installation, and MCP delivery.
* **[Deployment & Operations](./docs/deployment.md)** — Local quickstart, Docker self-hosting, reverse-proxy best practices, and periodic refresh scheduling.

---

## License, Attribution & Content Removal

* **Code License**: The Skillplexity codebase, schema, taxonomy, and documentation are licensed under the **[MIT License](./LICENSE)**.
* **Third-Party Skills**: Indexed metadata links directly to original upstream repositories and platforms. All third-party skill content remains the property of its respective authors under their original upstream licenses, and Skillplexity does not redistribute third-party packages. See **[NOTICE.md](./NOTICE.md)**.
* **Author Opt-Out / Takedown**: If you are a skill author or rights holder and want your skill removed from Skillplexity (and permanently excluded from future crawls), see **[DATA_POLICY.md](./DATA_POLICY.md)** or submit a **[Content Removal Request](https://github.com/tonyyong/skillplexity/issues/new?template=content-removal.yml)**.
