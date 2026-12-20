# HTTP API & Remote MCP Reference

The Skillplexity HTTP server (`src/server/index.ts`, powered by Hono) serves the JSON REST API, remote Streamable HTTP MCP endpoint (`/mcp`), and static SPA from a single canonical origin.

Base URL (local): `http://localhost:3000`
Base URL (production): `https://skillplexity.com`

---

## 1. Health & Corpus Metadata

### `GET /health`
Returns server readiness, object count, hybrid search state, public file-inspection status, optional object-storage bucket name, and cold-start time.

```json
{
  "ok": true,
  "engine": "skill-library-v3",
  "objects": 9314,
  "hybridSearchReady": true,
  "fileInspectionEnabled": false,
  "gcsBucket": "",
  "startupMs": 42
}
```

### `GET /stats`
Returns corpus totals, facet counts across all dimensions, and `meta` key-value entries.

---

## 2. Skill Lab API & Search Endpoints

### `GET /api/objects/search` (alias: `GET /objects/search`)
Unified browse and 2-stage hybrid search endpoint. Shares an ingress rate-limit bucket with `/mcp` (returning `429` with `Retry-After` when exceeded).

| Query Parameter | Type | Description |
| :--- | :--- | :--- |
| `q` | string | Optional search query (up to 300 chars). Omit for `< 5 ms` pure SQLite browse mode; provide for 2-stage hybrid search (or offline FTS5 fallback). |
| `page` | integer | 1-based page number (default `1`, max `10` in search mode, max `500` in browse mode). |
| `limit` | integer | Page size, `1..50` (default `24`). |
| `sort` | enum | `downloads` (default), `quality`, `recent` (applies to browse mode). |
| `contentType` | enum | `tool`, `knowledge`, `hybrid`. |
| `market` | enum | `CN_A`, `HK`, `US`, `CA`, `GLOBAL`. |
| `assetClass` | enum | `stock`, `fund_etf`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`. |
| `family` | enum | `value`, `growth`, `indexing`, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, `Neutral`. |
| `accessTier` | enum | Third-party external API / credential access tier filter (Skillplexity itself is free): `free`, `free_with_key`, `freemium`, `paid`. |
| `authTier` | enum | Legacy/compat filter: `no`, `optional`, `yes`. |
| `language` | enum | `en`, `zh`, `es`, `fr`, `ja`, `ko`, `other`. |
| `updatedWithin` | enum | Rolling freshness window: `1d`, `7d`, `30d`, `90d`. |

**Response (`200 OK`)**:
```json
{
  "mode": "search",
  "query": "US options volatility",
  "page": 1,
  "limit": 24,
  "total": 18,
  "totalPages": 1,
  "hasMore": false,
  "abstained": false,
  "poolSize": 112,
  "stage1Ms": 4,
  "stage2Ms": 285,
  "data": [
    {
      "objectId": "obj:...",
      "primarySkillId": "...",
      "name": "Options Volatility Analyzer",
      "author": "example-author",
      "versionLabel": "1.2.0",
      "lastUpdated": "2026-11-20T00:00:00.000Z",
      "summary": "...",
      "downloads": 1420,
      "installs": 0,
      "language": "en",
      "qualityScore": 3,
      "likelihood": 0.941,
      "versions": [{ "versionId": "ver:..." }],
      "taxonomy": {
        "contentType": "hybrid",
        "authTier": "no",
        "authModes": ["none"],
        "costStatus": "free",
        "accessTier": "free",
        "toolCoverageMarkets": ["US"],
        "methodMarkets": ["US"],
        "assetClasses": ["option"],
        "families": ["arbitrage"],
        "envVars": []
      }
    }
  ]
}
```

### `GET /api/objects/:objectId` (alias: `GET /objects/:objectId`)
Returns canonical object metadata, all tracked versions (`versions[]` with `versionId`, `skillId`, `versionLabel`, `publishedAt`, `isPrimary`, `platforms`, `entryPath`, `hasOwnFiles`), and active upstream `sources[]` (opted-out and takedown sources filtered out).

### `GET /api/objects/:objectId/install` (alias: `GET /objects/:objectId/install`)
Read-only installation source resolver. Returns `Cache-Control: no-store`.

| Query Parameter | Required | Description |
| :--- | :--- | :--- |
| `versionId` | No | Exact `versionId` belonging to `objectId`. Defaults to `objects.primary_version_id`. |
| `agent` | No | Target local client: `codex`, `claude-code`, `gemini-cli`, `openclaw`, `antigravity`, `cursor`, `windsurf`, `opencode`, `github-copilot`, `hermes-agent`, or `pi`. Omit to receive a validated `link_only` page (`reason: "agent_required"`). |

Unknown, empty, or repeated query parameters are rejected with `400`.

**Response (`200 OK`)**:
```json
{
  "objectId": "obj:example",
  "versionId": "ver:example",
  "versionLabel": "1.0.0",
  "agent": "openclaw",
  "installation": {
    "status": "verified",
    "reason": null,
    "provider": "clawhub",
    "publisher": "example",
    "sourceUrl": "https://clawhub.ai/example/filing-reader",
    "license": null,
    "checkedAt": "2026-12-14T16:00:00.000Z",
    "argv": ["openclaw", "skills", "install", "@example/filing-reader", "--version", "1.0.0"]
  }
}
```

* `installation.status`:
  * `verified` — upstream identity and version were confirmed via fixed-origin metadata checks and `argv` contains shell-free validated arguments.
  * `link_only` — validated canonical `sourceUrl` with `argv: null` and `reason` (`agent_required`, `unsupported_agent`, `ambiguous_source`, `unpinned_version`, `check_failed`).
  * `unavailable` — no usable source (`no_source`, `version_missing`, `provider_removed`, `check_failed`), `sourceUrl: null`, `argv: null`.

**Errors**:
Structured JSON `{"error":{"code":"...","message":"..."}}`:
* `400` `invalid_parameter` — invalid `objectId`, unknown/empty/repeated query parameter, or unsupported `agent`.
* `404` `unknown_object` — canonical `objectId` not found or excluded by takedown records.
* `404` `unknown_version` — explicit `versionId` does not belong to `objectId`.
* `429` `rate_limited` — local ingress or provider-probe quota exceeded (includes `Retry-After`).
* `503` `service_unavailable` — local service outage.

### `GET /objects/:objectId/wiki?versionId=...`
Returns `entryPath`, `frontmatterName`, structured taxonomy projection (`contentType`, `accessTier`, `authTier`, `markets`, `assetClasses`, `families`, `envVars`), and version list for a specific object/version.

### `GET /objects/resolve?skillId=...`
Resolves a legacy `skillId` to `{ skillId, objectId, versionId }`.

### `POST /api/events`
Lightweight structured SPA telemetry beacon (returns `204 No Content`, `Cache-Control: no-store`). Accepts bounded JSON payloads (`<= 4 KB`, same-origin or allowed `Origin`, rate-limited) for strict enumerated client events:
* `page_view` — `{ event, page: "library" | "object" | "connect" | "updates", objectId?, versionId?, uiLang? }`
* `copy_install` — `{ event, target, objectId?, provider?, uiLang? }`
* `outbound_click` — `{ event, kind: "upstream" | "cli_docs" | "report_issue", objectId?, provider? }`
* `issue_report_open` — `{ event, objectId, versionId?, category, provider?, uiLang? }`

All REST, MCP (`/mcp`), CLI, and SPA events are emitted to `stdout` as single-line structured JSON (`logType: "skillplexity_event"`). Search queries (`q`) are sanitized and truncated to 200 characters for search/demand diagnostics; raw IP addresses (including IP-literal referers), cookies, and authorization tokens are never logged.

---

## 3. Remote MCP Endpoint (`/mcp` — External Contract v2.1)

Exposes a read-only Streamable HTTP MCP server at `POST https://skillplexity.com/mcp` (stateless JSON responses). Both tools return **single-channel `content[0].text`** only (no `outputSchema` / `structuredContent` duplication) to prevent context doubling in harnesses such as OpenClaw and Hermes while keeping tool descriptions strictly `<= 420` characters so lazy `tool_search` discovery never truncates critical rules.

### 3.1 Security & Transport

* Validates `Origin` when present (allows `https://skillplexity.com`, `http://localhost:*`, `http://127.0.0.1:*`, and origins listed in `MCP_ALLOWED_ORIGINS`; returns `403` otherwise).
* Requires `Content-Type: application/json` (`415` otherwise), caps request body at 256 KB (`413`), shares ingress rate limits with `/api/objects/search` (`429` + `Retry-After`), and returns `405` for unsupported HTTP methods.
* Never exposes file manifests, storage keys (`zip_key`), raw scanner evidence, or raw `SKILL.md` contents.

### 3.2 Server Definition (`initialize` & `tools/list`)

#### `initialize` Response Metadata (`instructions`: 212 chars)

```json
{
  "serverInfo": {
    "name": "skillplexity",
    "version": "2.1.0"
  },
  "instructions": "Investment skill discovery & pre-install audit (skill-card@1). Always search_skills then inspect_skills first. Rely on indexed cards—never clone repos, web-fetch source URLs, or install without user confirmation."
}
```

#### Exposed `tools/list` Definition (`search_skills`: 394 chars, `inspect_skills`: 394 chars)

```json
{
  "tools": [
    {
      "name": "search_skills",
      "title": "Search Investment Skills",
      "description": "Search investment AI skills by a short core goal (market, asset, task; 3-12 words; never pack negative filters into query). Prefer 1-2 queries, then call inspect_skills on top 2-3 hits. Returns compact triage cards (markets, assetClasses, investmentPhilosophy, dataProviders, accessTier, executionMode, dataInput, installReadiness, liveTrading). On abstained=true, inspect nearMatches directly.",
      "annotations": {
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
      },
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["query"],
        "properties": {
          "query": {
            "type": "string",
            "minLength": 1,
            "maxLength": 300,
            "description": "Short core investing goal (market + asset class + task, 3-12 words; 1..300 chars). Do NOT pack negative filters (e.g. 'no API key', 'exclude docs') into query."
          },
          "page": {
            "type": "integer",
            "minimum": 1,
            "maximum": 10,
            "default": 1,
            "description": "1-based page number (integer 1..10, default 1)."
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 20,
            "default": 8,
            "description": "Results per page (integer 1..20, default 8)."
          }
        }
      }
    },
    {
      "name": "inspect_skills",
      "title": "Inspect Skills & Resolve Pre-Install Cards",
      "description": "Batch-inspect 1..5 skills by objectIds (prefer 2-3 per call) and pass your host agent id (codex, claude-code, gemini-cli, openclaw, antigravity, cursor, windsurf, opencode, github-copilot, hermes-agent, pi). Returns Markdown skill cards (purpose, expected/sample input, security, runtime/credentials, tailored install commands). Never web-fetch source URLs or install without user confirmation.",
      "annotations": {
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
      },
      "inputSchema": {
        "type": "object",
        "additionalProperties": false,
        "required": ["objectIds"],
        "properties": {
          "objectIds": {
            "type": "array",
            "minItems": 1,
            "maxItems": 5,
            "items": { "type": "string", "minLength": 1, "maxLength": 200 },
            "description": "1..5 canonical objectIds from search_skills (prefer 2-3 per call)."
          },
          "versionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200,
            "description": "Optional specific versionId (single objectId only)."
          },
          "agent": {
            "type": "string",
            "enum": [
              "codex", "claude-code", "gemini-cli", "openclaw", "antigravity",
              "cursor", "windsurf", "opencode", "github-copilot", "hermes-agent", "pi"
            ],
            "description": "Your host agent id for tailored install commands and skills directory."
          }
        }
      }
    }
  ]
}
```

### 3.3 `search_skills` Output Data Schema (Single-Channel Compact JSON)

Returns `{ content: [{ type: "text", text: JSON.stringify(payload) }] }` (typically ~3.5–4.5 KB for 8 hits). Excludes `security_status = 'suspicious'` and `implementation_quality = 'stub_or_mock'`; deprioritizes `doc_code_mismatch` (`-0.10`) and `uninspected` (`-0.03`). Intentionally omits `language` (doc authoring language does not constrain agent compatibility) and `scriptsCount` (`executionMode` already separates scripts from guides) so host agents focus on goal-refinement dimensions.

#### Field-by-Field Definition & Source Mapping

| Path | Type | Presence | DB / Engine Source | Purpose (Triage & Clarification) |
| :--- | :--- | :--- | :--- | :--- |
| `results[]` | `SearchItem[]` | Always | Stage 2 survivors | Ranked relevant candidates (`[]` when `abstained: true`). |
| `nearMatches[]` | `SearchItem[]` | Only when `abstained: true` | Top sub-threshold Stage 2 hits (`<= 5`) | Closest partial matches so agents avoid blind re-queries. |
| `abstentionHint` | `string` | Only when `abstained: true` and `nearMatches` non-empty | Deterministic constant | Instructs the agent to review/inspect `nearMatches` directly. |
| `page`, `hasMore`, `abstained` | `int`, `bool`, `bool` | Always | `HybridSearchEngine` | Pagination & precision-gate status. |
| `item.objectId` | `string` | Always | `objects.object_id` | Canonical ID passed to `inspect_skills`. |
| `item.name` | `string` | Always | `objects.name` (cleaned) | Display name. |
| `item.summary` | `string` | Always | `objects.summary` (`<= 260` chars) | Canonical 1-sentence English description. |
| `item.markets` | `string[]` | Always | `object_versions.markets` | Target market scope (`CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`). |
| `item.assetClasses` | `string[]` | Always | `object_versions.asset_classes` | Covered asset classes (`stock`, `fund_etf`, `reit`, `bond`, `option`, etc.). |
| `item.accessTier` | `string` | Always | `object_versions.access_tier` | Third-party API/key requirement (`free`, `free_with_key`, `freemium`, `paid`). |
| `item.likelihood` | `number` | Online search | Stage 2 `gemini-decision-2` `noul` (`0..1`) | Calibrated relevance probability (raw unpenalized score). |
| `item.card.executionMode` | `enum` | Always | `object_versions.execution_mode` | `runnable_script` \| `api_or_cli_guide` \| `methodology_guide`. |
| `item.card.dataInput` | `enum` | Always | `object_versions.data_input` | `built_in_fetcher` \| `requires_user_data` \| `hybrid` \| `none`. |
| `item.card.installReadiness` | `enum` | Always | Live `deriveInstallSummaryFromSources` | `direct_git` \| `npx_zero_install` \| `needs_cli_bootstrap` \| `unavailable`. |
| `item.card.investmentPhilosophy` | `string[]` | Only if non-`Neutral` | `object_versions.investment_philosophy` | Style triage (`indexing`, `value`, `quantitative`, `charting`, etc.). |
| `item.card.dataProviders` | `string[]` | Only if non-empty (`<= 4`) | `object_versions.data_providers` | Key upstream data sources (`Yahoo Finance`, `AkShare / EastMoney`, `SEC EDGAR`, `Tushare Pro`). |
| `item.card.liveTrading` | `enum` | Only if `!== "none"` | `object_versions.live_trading` | `paper_or_backtest` \| `live_broker_order` \| `unverified`. |
| `item.card.implementationQuality` | `enum` | Only if abnormal | `object_versions.implementation_quality` | `doc_code_mismatch` \| `uninspected` (omitted for `code_implementation` / `no_code`). |
| `item.card.systemRequirements` | `string[]` | Only if non-empty | `object_versions.package_dependencies.systemRequirements` | Hard OS/terminal constraints (e.g., Windows/MT5). |

#### Concrete Examples (`search_skills`)

**Example A — Normal Goal Query (`query: "US ETF retirement"`)**

```json
{
  "results": [
    {
      "objectId": "obj:1bed20edf6c9b858",
      "name": "BlackRock-Style Portfolio Construction Model",
      "summary": "Builds custom multi-asset institutional portfolios with asset allocation strategies and ETF recommendations based on investor profiles.",
      "markets": ["GLOBAL"],
      "assetClasses": ["fund_etf"],
      "accessTier": "free",
      "likelihood": 0.91,
      "card": {
        "executionMode": "methodology_guide",
        "dataInput": "none",
        "installReadiness": "direct_git",
        "investmentPhilosophy": ["indexing"],
        "liveTrading": "unverified"
      }
    },
    {
      "objectId": "obj:eec743b755025518",
      "name": "personal-cfo",
      "summary": "Analyzes bank statements and generates three-statement financial reports and retirement glide path diagnoses using a CLI.",
      "markets": ["GLOBAL"],
      "assetClasses": [],
      "accessTier": "free",
      "likelihood": 0.84,
      "card": {
        "executionMode": "runnable_script",
        "dataInput": "hybrid",
        "installReadiness": "direct_git",
        "dataProviders": ["Yahoo Finance"]
      }
    }
  ],
  "page": 1,
  "hasMore": false,
  "abstained": false
}
```

**Example B — Abstention with `nearMatches` & `abstentionHint`**

```json
{
  "results": [],
  "nearMatches": [
    {
      "objectId": "obj:774d220e8742f57e",
      "name": "semiconductor-investment-expert",
      "summary": "Acts as a semiconductor value investment analysis expert using industry chain profit pool frameworks and valuation discipline to deliver long-term research judgments.",
      "markets": ["GLOBAL"],
      "assetClasses": ["stock"],
      "accessTier": "free",
      "likelihood": 0.61,
      "card": {
        "executionMode": "methodology_guide",
        "dataInput": "none",
        "installReadiness": "npx_zero_install",
        "investmentPhilosophy": ["value"]
      }
    }
  ],
  "abstentionHint": "No exact match passed the precision threshold. Review nearMatches above and inspect 1-2 closest candidates instead of re-querying.",
  "page": 1,
  "hasMore": false,
  "abstained": true
}
```

### 3.4 `inspect_skills` Output Contract (Single-Channel Mini Skill Card Markdown)

Returns `{ content: [{ type: "text", text: markdownCards.join("\n\n---\n\n") }] }` projected dynamically in memory (~2.2 KB/card median, ~2.9 KB p95). Multiple inspected skills are separated by `---`; partial lookup errors are appended under `## Inspection Errors`. Catalog object, version, access, and install metadata JSON remains available via REST endpoints (`GET /api/objects/:objectId`, `GET /api/objects/:objectId/wiki`, `GET /api/objects/:objectId/install`, `GET /skills/:id`, `GET /skills/:id/access`).

#### Section-by-Section Field Mapping & Limits

| Section | Rendered Line | DB / Projection Source | Cap / Disclosure Rule |
| :--- | :--- | :--- | :--- |
| **Header** | `# Name (\`objectId\`)` + `> summary` | `objects.{name, object_id, summary}` | `summary <= 260` chars (word-boundary) |
| **§1 Capability & Fit** | `Type` | `execution_mode`, `data_input`, `scripts_count`, `has_manifest` | Always shown |
| | `Scope` | `markets`, `asset_classes` | Always shown |
| | `Investment philosophy` | `investment_philosophy` | Shown only when non-`Neutral` |
| | `Data sources` | `data_providers` + `outbound_hosts` | Displays up to `8` hosts + `(+N more)` |
| | `Expected input` | `expected_input` (`<= 200` chars) | Omitted when empty |
| | `Sample input` | `sample_input` (`<= 260` chars) | Omitted when empty |
| | `Expected output` | `expected_output` (`<= 200` chars) | Omitted when empty (never guessed) |
| | `What it does` | `capabilities` | Up to `5` bullets × `<= 200` chars (word-boundary) |
| | `Known limitations` | `limitations` | Up to `3` bullets × `<= 200` chars (word-boundary) |
| **§2 Trust & Safety** | `Security` | `security_status` + `security_note` | Always shown; loud banner if `suspicious` |
| | `Implementation` | `implementation_quality` + `doc_code_drift_note` | Always shown |
| | `Analyzed` | `analysis_scope` | Includes single `(not runtime-tested or security-certified)` notice |
| | `Mutation scope & live trading` | `mutation_scope` + `live_trading` | Always shown |
| | `Caveats` | `warnings` | Omitted when empty |
| **§3 Requirements & Credentials** | `External API access` | `access_tier` | Always shown `(per docs)` |
| | `Credentials` | `credentials` | Up to `15` (`required` prioritized) + `(+N more)` |
| | `Configuration` | `config_env_vars` | Up to `20` + `(+N more)`; omitted when empty |
| | `External dependencies` | `external_dependencies.{mcps, skills, cliTools}` | Omitted when empty |
| | `Script runtimes` & `package dependencies` | `script_runtimes`, `package_dependencies.{pip, npm}` | Displays up to `20` packages + `(+N more)` |
| | `System requirements (non-pip)` | `package_dependencies.systemRequirements` | Omitted when empty |
| **§4 Install & Source** | Native install methods | Live `object_sources` tailored by `agent` | Up to `3` active non-benchmark sources; includes `Source` URL and `Prerequisite` when applicable |
| | `Quick start` | `quick_start_hints` | Up to `2` sanitized CLI commands (`<= 240` chars) |
| | `Source info` | `version_label`, `license`, `author`, `source_count`, `version_count`, `downloads`, `stars`, `upstreamUpdatedAt`, `indexedAt` | Shows `downloads` and `stars` only (`installs` hidden) |

#### Concrete Examples (`inspect_skills`, `agent: "openclaw"`)

**Example A — Runnable Script Skill (`Yahoo Finance CLI`)**

```markdown
# Yahoo Finance CLI (`obj:2e2cb75f0293d076`)

> Fetches stock prices, fundamentals, earnings, options, and historical data from Yahoo Finance using the yfinance library.

## 1. Capability & Fit
- **Type**: Runnable script (fetches live data directly; 1 script, no dependency manifest)
- **Scope**: Market: US - Assets: stock
- **Data sources**: Yahoo Finance
- **Expected input**: US stock/ETF ticker and optional command with flags
- **Sample input**: AAPL.US --output json
- **Expected output**: JSON history or terminal table
- **What it does**:
  - Fetch stock prices, quotes, fundamentals, and earnings data
  - Retrieve options chains, dividends, and analyst ratings
  - Query historical price bars with custom date ranges
- **Known limitations**:
  - Requires Python 3.11+ and uv package manager
  - Subject to Yahoo Finance rate limits and availability

## 2. Trust & Safety
- **Security**: no exfiltration or prompt-injection signals detected
- **Implementation**: code implementation
- **Analyzed**: Static scan + AI summary of bundled scripts & SKILL.md (not runtime-tested or security-certified)
- **Mutation scope & live trading**: read-only; no trade/order execution
- **Caveats**: imports third-party packages without requirements.txt/package.json (install manually)

## 3. Requirements & Credentials
- **External API access**: free / no API key required (per docs)
- **Credentials**: None required
- **External dependencies**: CLI: uv
- **Script runtimes**: python; package dependencies: yfinance

## 4. Install & Source
- **github** (by 24mlight, pinned commit): `npx skills add https://github.com/24mlight/StockClaw/tree/7872331ced59376688b2e5622246ae997e047c9b/skills/yahoo-finance -a openclaw`
- **clawhub** (by ajanraj, differs from indexed version): `openclaw skills install @ajanraj/yahoo-finance`
  - Source: https://clawhub.ai/ajanraj/yahoo-finance
- **Quick start**:
  - `uv run yf.py price AAPL --output json`
  - `uv run yf.py history AAPL.US --start 2026-03-09 --end 2026-03-12 --output json`
- **Source info**: version v1.0.0; license MIT; author 24mlight; 2 sources; 2 versions; 22949 downloads; 104 stars; indexed 2026-01-07
```

**Example B — Methodology Guide Skill (`investment-advisor`)**

```markdown
# investment-advisor (`obj:9e873345f64db6ea`)

> Provides educational investment guidance using Bogleheads passive index strategies, age-based asset allocation, and retirement planning frameworks.

## 1. Capability & Fit
- **Type**: Methodology guide (no executable code) (offline / conceptual; SKILL.md only, no executable scripts)
- **Scope**: Market: GLOBAL - Assets: fund/ETF
- **Investment philosophy**: indexing
- **Data sources**: None detected statically
- **Expected input**: User age, investment timeline, risk tolerance, and current financial situation
- **Sample input**: How should I allocate my retirement portfolio as a 30-year-old with a moderate risk tolerance?
- **Expected output**: Educational investment guidance and personalized action plan
- **What it does**:
  - Teaches Bogleheads passive index investing and low-cost diversification principles
  - Explains age-based asset allocation and risk tolerance assessment
  - Compares retirement account types and tax implications
  - Guides emergency fund sizing and debt prioritization before investing
- **Known limitations**:
  - Does not constitute professional financial advice, specific stock picks, or tax guidance
  - Requires user input regarding age, timeline, and current financial status

## 2. Trust & Safety
- **Security**: no exfiltration or prompt-injection signals detected
- **Implementation**: no bundled code (SKILL.md only)
- **Analyzed**: SKILL.md only (no bundled scripts)
- **Mutation scope & live trading**: read-only; no trade/order execution

## 3. Requirements & Credentials
- **External API access**: free / no API key required (per docs)
- **Credentials**: None required
- **Script runtimes**: none; package dependencies: none

## 4. Install & Source
- **github** (by FerroxLabs, pinned commit): `npx skills add https://github.com/FerroxLabs/wayland/tree/f0c3958574e73cfccbcf4794dbbdd5c421591f74/src/process/resources/skills-library/bodies/skills/personal-finance/investment-advisor -a openclaw`
- **Quick start**:
  - `Share your age, investment timeline, and retirement goals to receive a personalized asset allocation framework.`
- **Source info**: version v1.0.0; license AGPL-3.0; author FerroxLabs; 622 stars; upstream updated 2026-06-15 (indexed 2026-06-05)
```

### 3.5 Host Client Notes

* **Gemini CLI**: Configure `"trust": true` on the `skillplexity` server entry in `~/.gemini/settings.json` and run outside `--approval-mode plan` (Gemini CLI Plan Mode currently suppresses MCP tool execution even for `readOnlyHint: true` tools).
* **Single-channel efficiency**: Returning `content[0].text` only (omitting `structuredContent`) cuts OpenClaw and Hermes context usage by ~58% (~2.2 KB/card vs. ~5.2 KB/card), keeping typical 3-card inspections under 9 KB across all 7 tested harnesses (Codex, Claude Code, Antigravity, Gemini CLI, OpenClaw, Hermes, Pi).

---

## 4. Downstream Service Endpoints

These endpoints preserve wire-format compatibility for downstream catalogs and evaluation integrations (`skill-eval`):

| Endpoint | Purpose |
| :--- | :--- |
| `GET /browse` | Paginated browse (`q`, `limit` 1..100, `page`, `market`, `contentType`, `authTier`, `accessTier`). |
| `GET /browse/facets` | Aggregated facet counts (`markets`, `contentTypes`, `families`, `authTiers`, `accessTiers`, `assetClasses`). |
| `GET /skills/:id` | Detailed skill metadata record (accepts either `object_id` or a version-specific `skill_id`), including `classification`, `stats`, `versions`, file manifest, and version-scoped upstream `provenance.sources`. |
| `GET /skills/:id/access` | `skill-access@1` profile: `external_api.required` is strictly aligned with `auth_tier === "yes"`, combined with scanned `domains`, `data_sources`, `pip`, and `npm`. |

---

## 5. Primary Document & Optional Companion File Inspection

### `GET /skills/:id/file?path=SKILL.md`
* **Primary entry document (`SKILL.md` or version-specific `entryPath`)**: served directly from SQLite (`object_versions.skill_md`) without reading or unzipping package storage. Returns `404` when not bundled in a metadata-only snapshot.
* **Companion files (any non-primary path in the package)**: **disabled by default (`403`)** on public deployments before any storage read or ZIP extraction. Enabled when `ENABLE_FILE_INSPECTION=true`.
* Path traversal segments (`..`) are rejected with `400`.

---

## 6. Daily Refresh Reports

* `GET /update-reports` — Lists the 90 most recent daily refresh summaries (`id`, `runAt`, `corpusBefore`, `corpusAfter`, `netDelta`, `newCount`, `updatedCount`, `addedCount`, `deletedCount`, `removedRealCount`, `churnedCount`).
* `GET /update-report` — Returns the full JSON of the latest daily refresh report (with `daily-refresh-v3` gate rejections excluded from `deleted` / `deletedCount`).
* `GET /update-reports/:id` — Returns the full JSON of a specific report by `run_date` key (with `daily-refresh-v3` gate rejections excluded from `deleted` / `deletedCount`).

---

## 7. Official CLI (`packages/cli`)

The zero-dependency `skillplexity` CLI (`packages/cli`) calls `GET /api/objects/search`, `GET /objects/:objectId`, and `GET /objects/:objectId/wiki`.

* **`SKILLPLEXITY_API_BASE`** (optional env var, default `https://skillplexity.com`): overrides the target API origin for `skillplexity search` and `skillplexity info` (also configurable per call via `--base-url`; requires `https://`, or `http://localhost` / `http://127.0.0.1` for local testing).
