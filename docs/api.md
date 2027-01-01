# HTTP API & Remote MCP Reference

The Skillplexity HTTP server (`src/server/index.ts`, powered by Hono) serves the JSON REST API, remote Streamable HTTP MCP endpoint (`/mcp`), and static SPA from a single canonical origin.

Base URL (local): `http://localhost:3000`
Base URL (production): `https://skillplexity.com`

---

## 1. Health & Corpus Metadata

### `GET /health`
Returns server readiness, cached visible object count, hybrid search configuration and warm-up state (`hybridSearchReady` indicates a Gemini client is configured; `hybridSearchWarmed` flips to `true` once the lazy in-memory hybrid index has been built on first admitted search), public file-inspection status, whether optional remote package storage is configured, and cold-start time.

```json
{
  "ok": true,
  "engine": "skill-library-v4",
  "objects": 9314,
  "hybridSearchReady": true,
  "hybridSearchWarmed": false,
  "fileInspectionEnabled": false,
  "packageStorageConfigured": false,
  "startupMs": 4
}
```

### `GET /stats`
Returns corpus totals, facet counts across all dimensions, and `meta` key-value entries.

---

## 2. Skill Lab API & Search Endpoints

### `GET /api/objects/search` (alias: `GET /objects/search`)
Unified browse and 2-stage hybrid search endpoint. Search mode (non-empty `q`) shares a `120/min` per-client ingress rate-limit bucket with `/mcp` and `/[api/]objects/:objectId/install` (browse mode uses the `240/min` catalog-read quota; returns `429` with `Retry-After` when exceeded).

| Query Parameter | Type | Description |
| :--- | :--- | :--- |
| `q` | string | Optional search query (up to 300 chars). Omit for `< 5 ms` pure SQLite browse mode; provide for 2-stage hybrid search (or offline FTS5 fallback). |
| `page` | integer | 1-based page number (default `1`, max `10` in search mode, max `500` in browse mode). |
| `limit` | integer | Page size, `1..50` (default `24`). |
| `sort` | enum | `downloads` (default), `recent` (applies to browse mode; exposed via the SPA `#lib-sort` control with `localStorage` persistence and automatically hidden during relevance-ranked search mode). |
| `executionMode` | enum | `runnable_script`, `api_or_cli_guide`, `methodology_guide`. |
| `market` | enum | `CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`, `OTHER`. |
| `assetClass` | enum | `stock`, `fund_etf`, `reit`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`, `macro`. |
| `investmentPhilosophy` | enum | `value`, `growth`, `indexing`, `quantitative`, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, `Neutral`. |
| `accessTier` | enum | Third-party external API / credential access tier filter (Skillplexity itself is free): `free`, `free_with_key`, `freemium`, `paid`. |
| `language` | enum | `en`, `zh`, `es`, `fr`, `ja`, `ko`, `other`. |
| `updatedWithin` | enum | Rolling freshness window: `1d`, `7d`, `30d`, `90d`. |

**Response (`200 OK`)** *(Clean-Slate `v4-clean` fields `stars`, `installs`, `executionMode`, `dataInput`, `investmentPhilosophy`, `implementationQuality`, `liveTrading`, `rankScore`, `demotedReason`, top-level abstention `reason`, and `nearMatches`. Browse mode omits `query`, `poolSize`, `stage1Ms`, and `stage2Ms`)*:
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
      "stars": 84,
      "language": "en",
      "executionMode": "runnable_script",
      "dataInput": "built_in_fetcher",
      "investmentPhilosophy": ["arbitrage"],
      "implementationQuality": "code_implementation",
      "likelihood": 0.941,
      "rankScore": 0.971,
      "versions": [{ "versionId": "ver:..." }],
      "taxonomy": {
        "executionMode": "runnable_script",
        "accessTier": "free",
        "toolCoverageMarkets": ["US"],
        "methodMarkets": ["US"],
        "assetClasses": ["option"],
        "investmentPhilosophy": ["arbitrage"],
        "envVars": []
      }
    }
  ]
}
```

### `GET /api/objects/:objectId` (alias: `GET /objects/:objectId`)
Returns canonical object metadata, `groupKind`, `primaryVersionId`, `downloads`, `installs`, canonical non-double-counted `stars`, `language`, `firstSeen`, `primarySkillId`, `hasSkillMd`, `links`, `decisionMeta`, package `files[]` inventory, embedded real-time projected `skillCard` (`SkillCardV1` — accepts optional `?agent=` [unsupported values are ignored] and `?versionId=` to inspect a specific tracked version), top-level `installMethods`, all tracked versions (`versions[]` with `versionId`, `skillId`, `versionLabel`, `publishedAt`, `labelSource`, `selectionReason`, `downloads`, `isPrimary`, `platforms`, `entryPath`, `hasOwnFiles`), and active upstream `sources[]` (opted-out and takedown sources filtered out). Also resolves legacy `skill_id` lookups and returns plain `404 { "error": "Object not found" }` when missing. Direct lookups remain readable for `suspicious` / `stub_or_mock` objects so the Web UI can display prominent security/quality warning banners (and disable install copying for `suspicious`).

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
Returns `entryPath`, `frontmatterName`, structured taxonomy projection (`executionMode`, `accessTier`, `toolCoverageMarkets`, `methodMarkets`, `assetClasses`, `investmentPhilosophy`, `envVars`), and version list for a specific object/version.

### `GET /objects/resolve?skillId=...`
Resolves a legacy `skillId` to `{ skillId, objectId, versionId }`.

### `POST /api/events`
Lightweight structured SPA telemetry beacon (returns `204 No Content`, `Cache-Control: no-store`). Accepts bounded JSON or `text/plain` `sendBeacon` payloads (`<= 4 KB`, same-origin or allowed `Origin`, rate-limited at `120/min` per client and `600/min` global) for strict enumerated client events:
* `page_view` — `{ event, page: "library" | "interfaces" | "object" | "connect" | "updates", objectId?, versionId?, uiLang?: "en" | "zh" }`
* `copy_install` — `{ event, target: "skill_cli" | "quick_skill" | "quick_mcp" | "connect_skill" | "connect_mcp" | "connect_rest" | "starter_prompt", objectId?, provider?, uiLang? }`
* `outbound_click` — `{ event, kind: "upstream" | "cli_docs" | "report_issue", objectId?, provider? }`
* `issue_report_open` — `{ event, objectId, versionId?, category: "broken_link" | "install_error" | "wrong_metadata" | "access_tier" | "takedown" | "other", provider?, uiLang? }`

Error codes on `POST /api/events`: `400`, `403`, `413`, `415`, `429`. Rate limits are split into three per-client sliding-window buckets: `120/min` ingress (search-mode `/[api/]objects/search`, `POST /mcp`, `/[api/]objects/:objectId/install`), `30/min` upstream provider probe (inside `/install`), and `240/min` catalog read (`/stats`, browse-mode `/[api/]objects/search`, `/[api/]objects/:objectId`, `/[api/]interfaces`, `/[api/]interfaces/:id`, `/objects/:objectId/wiki`, `/browse`, `/browse/facets`, `/skills/:id`, `/skills/:id/file`; `/objects/resolve`, `/skills/:id/access`, and `/update-reports*` are exempt). Online hybrid search also enforces a global `60/min` Gemini budget guard with automatic offline FTS5 fallback. `GET /` serves the SPA (or `{ name, status, startupMs }` JSON fallback when static assets are absent), static files under `web/` are served directly, and unmatched non-API paths return `404 { "error": "Not found" }` (the SPA uses hash routing `#/...`). All REST, MCP (`/mcp`), CLI, and SPA events are emitted to `stdout` as single-line structured JSON (`logType: "skillplexity_event"`), including `requestId`, redacted `userAgent`, strictly validated optional `X-Skillplexity-Trace` correlation tag (also accepted via CORS preflight on `/mcp`), MCP `clientInfo`/`mcpSessionHash`/`mcpProtocolVersion`, search diagnostics (`searchEngine`, `cacheHit`, `queryLang`, `poolSize`, `stage1Ms`, optional `stage1EmbedMs`/`stage1FtsMs`, `stage2Ms`, `decisionCalls`, `decisionInputTokens`, optional cold-start `warmupMs`/`warmupDbMs`/`warmupMapMs`/`warmupEngineMs`/`warmupSource`, `fallbackReason`, `ftsEmptyTokens`), and bounded response payloads (`responsePayload`, `responseMarkdown`, `results`, `nearMatches`, `items`, `<= 180 KB` per line with `responseTruncated: true` if trimmed). Sensitive HTTP headers (`Authorization`, `Cookie`, raw client IP, raw `Mcp-Session-Id`) are omitted or SHA-256 hashed, IP-literal referers and trace tags are dropped, and free-text fields (`userAgent`, queries truncated to 300 characters, URLs, commands, and response payloads) undergo best-effort secret/IP redaction.

---

## 2.5 Investor Data Interfaces REST Endpoints (`/interfaces` & `/api/interfaces`)

Exposes the verified financial data-interface catalog (`interfaces` + `object_version_interfaces`), supporting EN/ZH purpose-driven embedding-first search (adaptive corpus-median-calibrated `gemini-embedding-2` 768d Int8 cosine similarity plus exact/word-boundary entity match, zero Decision API calls, honest `0` on low-spread misses, automatic value-only lexical fallback when offline or unembedded), structured filtering, and linked-skill inspection (rate-limited under the `240/min` catalog read bucket):

* **`GET /interfaces` (alias `GET /api/interfaces`)**:
  * Query params: `q` / `query` (optional EN/ZH natural-language purpose, market, dataset, alias, host, or package name), `accessTier` (`free | free_with_key | freemium | paid`), `authType` (`none | user_agent_header | api_key | oauth_or_wallet | web_session | points_token`), `market` (`CN_A | HK | US | JP | EU | UK | CA | GLOBAL | OTHER`), `dataset` (23 canonical tags), `kind` (`rest_api | graphql_api | websocket | bulk_download | web_portal | sdk_wrapper | mcp_server | search_api`), `verificationStatus` (`l3_live_verified | l2_endpoint_reachable | l1_docs_reachable | l0_unreachable | deprecated`), `page` (`1..500`, default `1`), `limit` (`1..50`, default `24`). Invalid enum or non-integer `page`/`limit` values return `400 invalid_parameter`.
  * Returns `{ total, page, limit, hasMore, searchEngine: "hybrid" | "lexical", facets: { accessTier, kind, market, verificationStatus }, results[] }`, sorted by semantic margin, exact entity match, `log1p(linkedSkillCount)`, and `verificationStatus`.
* **`GET /interfaces/:id` (alias `GET /api/interfaces/:id`)**:
  * Query params: `page` (`1..500`, default `1`), `limit` (`1..50`, default `20`). Invalid non-integer `page`/`limit` values return `400 invalid_parameter`.
  * Returns full canonical interface metadata (`baseHosts`, `envVarPatterns`, `packageNames`, `mcpNames`, `datasetsByTier`, `freeTierLimits`, `docsUrl`, `wrappers`, `wrappedUpstreams`) plus paginated `linkedSkills` (`objectId`, `versionId`, `name`, `summary`, `accessTier`, `requirement`, `observedVersion`). Returns `404` when unknown.
* **`GET /objects/:objectId` & `GET /skills/:id`** also return `linkedInterfaces[]` (`interfaceId`, `name`, `kind`, `accessTier`, `authType`, `verificationStatus`, `sideEffectClass`, `docsUrl`, `requirement`, `observedVersion`) and `GET /stats` includes `totalInterfaces`.

---

## 3. Remote MCP Endpoint (`/mcp` — External Contract v2.3)

Exposes a read-only Streamable HTTP MCP server at `POST https://skillplexity.com/mcp` (stateless JSON responses). All three tools (`search_skills`, `inspect_skills`, `search_interfaces`) return **single-channel `content[0].text`** only (no `outputSchema` / `structuredContent` duplication) to prevent context doubling in harnesses such as OpenClaw and Hermes while keeping tool descriptions strictly `<= 420` characters so lazy `tool_search` discovery never truncates critical rules.

### 3.1 Security & Transport

* Validates `Origin` when present (allows `https://skillplexity.com`, `http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*`, and origins listed in `MCP_ALLOWED_ORIGINS`; returns `403` otherwise) and sets `Cache-Control: no-store`.
* Requires `Content-Type: application/json` (`415` otherwise), caps request body at 256 KB (`413`), rejects JSON-RPC batch arrays (`400 batch_not_supported`), shares `120/min` ingress rate limits with search-mode `/api/objects/search` and `/install` (`429` + `Retry-After`), handles `DELETE`/`OPTIONS` (`204`), and returns `405` (`Allow: POST, DELETE, OPTIONS`) for unsupported HTTP methods such as `GET` (logging `GET /mcp` SSE probes quietly as `rpcMethod: "sse_probe_unsupported"`, `ok: true`).
* Never exposes file manifests, storage keys (`zip_key`), raw scanner evidence, or raw `SKILL.md` contents.

### 3.2 Server Definition (`initialize` & `tools/list`)

#### `initialize` Response Metadata (`instructions`: 362 chars)

```json
{
  "serverInfo": {
    "name": "skillplexity",
    "version": "2.3.0"
  },
  "instructions": "Investment skill & data-interface discovery (skill-card@1). For skills: search_skills (1-2 queries), then inspect_skills (top 2-3); keep install commands, args & env vars verbatim and disclose uninspected, doc_code_mismatch & live_broker_order caveats. For APIs/SDKs/MCPs: search_interfaces. Use indexed metadata only; never probe, clone, or install unconfirmed."
}
```

#### Exposed `tools/list` Definition (`search_skills`: <= 420 chars, `inspect_skills`: <= 420 chars, `search_interfaces`: <= 420 chars)

```json
{
  "tools": [
    {
      "name": "search_skills",
      "title": "Search Investment Skills",
      "description": "Search investment AI skills by short focused goal (market, asset, task; 3-12 words; no negative filters). Split multi-provider needs into separate calls; stop when hasMore=false. Inspect top 2-3 hits via inspect_skills. Returns triage cards (executionMode, dataInput, accessTier, markets, assetClasses, investmentPhilosophy, dataProviders, rankScore, demotedReason). On abstained=true, inspect nearMatches.",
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
      "description": "Batch-inspect 1..10 skills via objectIds (obj:...; prefer 2-4) and optional host agent id (omit or pass any agent for universal install commands). Returns Markdown skill cards (purpose, I/O, safety, credentials, install). Keep commands/args/env vars verbatim; disclose live_broker_order, uninspected, doc_code_mismatch caveats; never install unconfirmed.",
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
            "maxItems": 10,
            "items": { "type": "string", "minLength": 1, "maxLength": 200 },
            "description": "1..10 canonical 'obj:...' IDs from search_skills (exact param name: objectIds; prefer 2-4 per call)."
          },
          "versionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200,
            "description": "Optional specific versionId (single objectId only)."
          },
          "agent": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "description": "Optional host agent id (e.g. codex, claude-code, cursor, openclaw, windsurf) for tailored install flags; omit or pass any other agent for universal install commands."
          }
        }
      }
    },
    {
      "name": "search_interfaces",
      "title": "Search Financial Data Interfaces",
      "description": "Discover verified financial data APIs, SDKs, MCPs & portals by purpose, market, dataset, or name (EN/ZH; e.g. 'US SEC 13F filings', 'akshare'). Search one focused topic per call; split multi-topic needs. Optional accessTier (free|free_with_key|freemium|paid). Returns tier, auth, status, datasetsByTier, limits, docsUrl, envVars/packages & topSkills (obj:...) for inspect_skills.",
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
            "maxLength": 200,
            "description": "Purpose, market, dataset, or interface name in EN/ZH (e.g. 'free US SEC 13F filings', 'A-share financial statements', 'akshare')."
          },
          "accessTier": {
            "type": "string",
            "enum": ["free", "free_with_key", "freemium", "paid"],
            "description": "Optional access tier filter: free (no key), free_with_key, freemium, or paid."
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
    }
  ]
}
```

### 3.2.1 `search_interfaces` Output Contract (Single-Channel Lean JSON)

Returns `{ total, page, hasMore, results[] }` where each result carries only high-signal decision fields (`interfaceId`, `name`, `kind`, `accessTier`, `authType`, `verificationStatus`, `purpose`, `markets`, `datasetsByTier`, `docsUrl`, `linkedSkillCount`) plus conditional non-default fields (`provider` when distinct from `name`, `freeTierLimits`, `baseHosts` up to 3, `envVars` up to 3 for non-`free` tiers, `packages`, `officialStatus` when non-`official`, `sideEffectClass` when non-`read_only_data`, and `topSkills` up to 3 with `objectId`/`name`/`requirement` ready to pass directly into `inspect_skills`). Internal lineage (`discoveredFrom`, `lastVerifiedAt`, verbose `aliases`, and probe logs) are omitted.

### 3.3 `search_skills` Output Data Schema (Single-Channel Compact JSON)

Returns `{ content: [{ type: "text", text: JSON.stringify(payload) }] }` (typically ~3.0–4.0 KB for 8 hits). Excludes `security_status = 'suspicious'` and `implementation_quality = 'stub_or_mock'`. Match gating uses raw `likelihood >= 0.68` only (boosts never admit non-matching hits or prevent abstention). Post-match ordering ranks by `rankScore = likelihood + queryLanguageBoost (+0.02 when doc language matches query language) + githubStarsBoost (0.02 * log10(1 + stars) / (log10(1 + stars) + 2.5), < 0.02) - doc_code_mismatch (-0.10) - unavailable (-0.08) - uninspected (-0.03)`, exposing optional `demotedReason` when penalties apply. Intentionally omits `language`, `scriptsCount`, `liveTrading: "unverified"`, and routine `installReadiness` values so host agents focus on goal-refinement and actionable warning signals.

#### Field-by-Field Definition & Source Mapping

| Path | Type | Presence | DB / Engine Source | Purpose (Triage & Clarification) |
| :--- | :--- | :--- | :--- | :--- |
| `results[]` | `SearchItem[]` | Always | Stage 2 survivors | Ranked relevant candidates (`[]` when `abstained: true`). |
| `nearMatches[]` | `SearchItem[]` | Only when `abstained: true` on page 1 | Top sub-threshold Stage 2 hits (`<= 5`) | Closest partial matches so agents avoid blind re-queries. |
| `abstentionHint` | `string` | Only when `abstained: true` on page 1 and `nearMatches` non-empty | Deterministic constant | Instructs the agent to review/inspect `nearMatches` directly. |
| `page`, `hasMore`, `abstained` | `int`, `bool`, `bool` | Always | `HybridSearchEngine` | Pagination & precision-gate status. |
| `item.objectId` | `string` | Always | `objects.object_id` | Canonical ID passed to `inspect_skills`. |
| `item.name` | `string` | Always | `objects.name` (cleaned) | Display name. |
| `item.summary` | `string` | Always | `objects.summary` (`<= 260` chars) | Canonical 1-sentence English description. |
| `item.markets` | `string[]` | Always | `object_versions.markets` | Target market scope (`CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`, `OTHER`). |
| `item.assetClasses` | `string[]` | Always | `object_versions.asset_classes` | Covered asset classes (`stock`, `fund_etf`, `reit`, `bond`, `option`, etc.). |
| `item.accessTier` | `string` | Always | `object_versions.access_tier` | Third-party API/key requirement (`free`, `free_with_key`, `freemium`, `paid`). |
| `item.likelihood` | `number` | Online search | Stage 2 `gemini-decision-2` `noul` (`0..1`) | Calibrated relevance probability (raw unpenalized Match score). |
| `item.rankScore` | `number` | Online search | `HybridSearchEngine` post-match rank | Effective sort score after symmetric language boost (`+0.02`), monotonic GitHub stars boost (`< +0.02`), and quality/install penalties. |
| `item.demotedReason` | `string[]` | Only when penalized | `computeDemotedReasons` | Explains why a high-`likelihood` hit ranked lower (`doc_code_mismatch`, `uninspected`, `unavailable`). |
| `item.card.executionMode` | `enum` | Always | `object_versions.execution_mode` | `runnable_script` \| `api_or_cli_guide` \| `methodology_guide`. |
| `item.card.dataInput` | `enum` | Always | `object_versions.data_input` | `built_in_fetcher` \| `requires_user_data` \| `hybrid` \| `none`. |
| `item.card.installReadiness` | `enum` | Only if `"unavailable"` | Live `deriveInstallSummaryFromSources` | Emitted solely as `"unavailable"` warning flag (routine values omitted). |
| `item.card.investmentPhilosophy` | `string[]` | Only if non-`Neutral` | `object_versions.investment_philosophy` | Style triage (`indexing`, `value`, `quantitative`, `charting`, etc.). |
| `item.card.dataProviders` | `string[]` | Only if non-empty (`<= 4`) | `object_versions.data_providers` (canonicalized) | Key upstream data sources (`Yahoo Finance`, `AkShare`, `EastMoney`, `SEC EDGAR`, `Tushare Pro`). |
| `item.card.liveTrading` | `enum` | Only if confirmed active | `object_versions.live_trading` | `paper_or_backtest` \| `live_broker_order` (`"unverified"` and `"none"` omitted). |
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
      "rankScore": 0.93,
      "card": {
        "executionMode": "methodology_guide",
        "dataInput": "none",
        "investmentPhilosophy": ["indexing"]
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
      "rankScore": 0.86,
      "card": {
        "executionMode": "runnable_script",
        "dataInput": "hybrid",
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
      "rankScore": 0.63,
      "card": {
        "executionMode": "methodology_guide",
        "dataInput": "none",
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

Returns `{ content: [{ type: "text", text: markdownCards.join("\n\n---\n\n") }] }` projected dynamically in memory (~2.2 KB/card median, ~2.9 KB p95). Multiple inspected skills are separated by `---`; partial lookup errors are appended under `## Inspection Errors`. Catalog object, version, access, and install metadata JSON remains available via REST endpoints (`GET /api/objects/:objectId`, `GET /objects/:objectId/wiki`, `GET /api/objects/:objectId/install`, `GET /skills/:id`, `GET /skills/:id/access`).

#### Section-by-Section Field Mapping & Limits

| Section | Rendered Line | DB / Projection Source | Cap / Disclosure Rule |
| :--- | :--- | :--- | :--- |
| **Header** | `# Name (\`objectId\`)` + `> summary` (+ live-trading banner) | `objects.{name, object_id, summary}`, `object_versions.live_trading` | `summary <= 260` chars (word-boundary); emits top-line `> **WARNING — LIVE TRADING CAPABILITY**` banner whenever `live_trading === "live_broker_order"` (including `doc_only` guides) |
| **§1 Capability & Fit** | `Type` | `execution_mode`, `data_input`, `scripts_count`, `has_manifest`, derived `companionFilesCount` + `entryDocName` (from `file_tree` and `entry_path`, excluding platform wrappers and counted scripts) | Always shown; formats inventory concisely as `(N script(s) [+ M file(s)], with manifest / no manifest)` when `scripts_count > 0`, or `(<entryDoc> only)` / `(<entryDoc> + M file(s))` when `scripts_count === 0`; clarifies doc-only `built_in_fetcher` as `live data via external API/CLI` (or `live data via host tools`) |
| | `Scope` | `markets`, `asset_classes` | Always shown (`Regional / unspecified` when `markets` is `[]`) |
| | `Investment philosophy` | `investment_philosophy` | Shown only when non-`Neutral` |
| | `Data sources` / `Snapshot / reference sources (offline)` | `data_providers` (fallback `outbound_hosts` when empty) | Renamed to `Snapshot / reference sources (offline)` when `data_input === "none"`; omits raw hosts when `data_providers` present; omits line when both empty; fallback displays up to `8` hosts + `(+N more)` |
| | `Expected input` | `expected_input` (`<= 200` chars) | Omitted when empty |
| | `Expected output` | `expected_output` (`<= 200` chars) | Omitted when empty (never guessed) |
| | `What it does` | `capabilities` | Up to `5` bullets × `<= 200` chars (word-boundary) |
| | `Known limitations` | `limitations` | Up to `3` bullets × `<= 200` chars (word-boundary) |
| **§2 Trust & Safety** | `Security & review` / `Security` | `security_status`, `security_note`, `analysis_scope`, `package_source`, `warnings`, `pipeline_meta`, derived `companionFilesCount` + `companionAnalysisCoverage` + `entryDocName` | Merges security status and review scope into one compact `Security & review` line (`Clean · <scope> (static + AI, not executed)` or `Uninspected — <reason>`) to avoid repeating inventory; emits `Security: Suspicious — <note>` when `security_status === "suspicious"` (adding a separate `Review` line when `analysis_scope === "static_scripts_only"`). For `doc_only`, distinguishes all 6 review states (`<entryDoc> reviewed`, `+ all companion docs reviewed`, `+ text docs reviewed (non-doc or sampled files skipped)`, `reviewed (non-doc assets skipped)`, `+ partial docs (oversized/sampled)`, `only (companions not fetched)`) |
| | `Code check` | `implementation_quality` + `doc_code_drift_note` | Shown only when anomalous (`doc_code_mismatch` or `stub_or_mock`); omitted for normal `code_implementation`, `no_code`, and `uninspected` |
| | `Side effects` | `mutation_scope` + `live_trading` | Single compact line (`Read-only · no live trading`, etc.); deduplicates dual `unverified` into `Unverified (scripts not fully inspected)` (or `Unverified (not fully inspected)` when `scripts_count === 0`) |
| | `Caveats` | `warnings` | Omitted when empty |
| **§3 Requirements & Credentials** | `External API access` | `access_tier` | Always shown `(per docs)` |
| | `Credentials` | `credentials` | Up to `15` (`required` prioritized, `rationale <= 140` chars) + `(+N more)` |
| | `Configuration` | `config_env_vars` | User-facing filtered (`filterUserFacingConfigEnvVars`), up to `20` + `(+N more)`; omitted when empty |
| | `External dependencies` | `external_dependencies.{mcps, skills, cliTools}` | Omitted when empty |
| | `Script runtimes` & `package dependencies` | `script_runtimes`, `package_dependencies.{pip, npm}` | Displays up to `20` packages + `(+N more)`; omitted when `scripts_count === 0` and empty |
| | `System requirements (non-pip)` | `package_dependencies.systemRequirements` | Omitted when empty |
| **§4 Install & Source** | Native install methods | Live `object_sources` tailored by `agent` | Primary-only pruning when any primary command exists + GitHub slug disambiguation; up to `3` active non-benchmark sources |
| | `Quick start` | `quick_start_hints` | Up to `2` sanitized CLI commands (`<= 200` chars); forced `[]` when `scripts_count === 0` |
| | `Source info` | `version_label`, `license`, `author`, `downloads`, `stars`, `upstreamUpdatedAt`, `indexedAt` | Shows `downloads` and `stars` only (`installs`, `source_count`, `version_count` hidden); `upstream updated` XOR `indexed` |

#### Concrete Examples (`inspect_skills`, `agent: "openclaw"`)

**Example A — Runnable Script Skill (`Yahoo Finance CLI`)**

```markdown
# Yahoo Finance CLI (`obj:2e2cb75f0293d076`)

> Fetches stock prices, fundamentals, earnings, options, and historical data from Yahoo Finance using the yfinance library.

## 1. Capability & Fit
- **Type**: Runnable script · fetches live data directly (1 script, no manifest)
- **Scope**: Market: US - Assets: stock
- **Data sources**: Yahoo Finance
- **Expected input**: US stock/ETF ticker and optional command with flags
- **Expected output**: JSON history or terminal table
- **What it does**:
  - Fetch stock prices, quotes, fundamentals, and earnings data
  - Retrieve options chains, dividends, and analyst ratings
  - Query historical price bars with custom date ranges
- **Known limitations**:
  - Requires Python 3.11+ and uv package manager
  - Subject to Yahoo Finance rate limits and availability

## 2. Trust & Safety
- **Security & review**: Clean · code matches docs · full package (static + AI, not executed)
- **Side effects**: Read-only · no live trading
- **Caveats**: imports third-party packages without requirements.txt/package.json (install manually)

## 3. Requirements & Credentials
- **External API access**: free / no API key required (per docs)
- **Credentials**: None required
- **External dependencies**: CLI: uv
- **Script runtimes**: python; package dependencies: yfinance

## 4. Install & Source
- **github** (by 24mlight, pinned commit): `npx skills add https://github.com/24mlight/StockClaw/tree/7872331ced59376688b2e5622246ae997e047c9b/skills/yahoo-finance -a openclaw`
- **Quick start**:
  - `uv run yf.py price AAPL --output json`
  - `uv run yf.py history AAPL.US --start 2026-03-09 --end 2026-03-12 --output json`
- **Source info**: version v1.0.0; license MIT; author 24mlight; 22949 downloads; 104 stars; indexed 2026-01-07
```

**Example B — Methodology Guide Skill (`investment-advisor`)**

```markdown
# investment-advisor (`obj:9e873345f64db6ea`)

> Provides educational investment guidance using Bogleheads passive index strategies, age-based asset allocation, and retirement planning frameworks.

## 1. Capability & Fit
- **Type**: Methodology guide (no executable code) · offline / conceptual (SKILL.md only)
- **Scope**: Market: GLOBAL - Assets: fund/ETF
- **Investment philosophy**: indexing
- **Expected input**: User age, investment timeline, risk tolerance, and current financial situation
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
- **Security & review**: Clean · SKILL.md reviewed (static + AI, not executed)
- **Side effects**: Read-only · no live trading

## 3. Requirements & Credentials
- **External API access**: free / no API key required (per docs)
- **Credentials**: None required

## 4. Install & Source
- **github** (by FerroxLabs, pinned commit): `npx skills add https://github.com/FerroxLabs/wayland/tree/f0c3958574e73cfccbcf4794dbbdd5c421591f74/src/process/resources/skills-library/bodies/skills/personal-finance/investment-advisor -a openclaw`
- **Source info**: version v1.0.0; license AGPL-3.0; author FerroxLabs; 622 stars; upstream updated 2026-06-15
```

### 3.5 Host Client Notes

* **Gemini CLI**: Configure `"trust": true` on the `skillplexity` server entry in `~/.gemini/settings.json` and run outside `--approval-mode plan` (Gemini CLI Plan Mode currently suppresses MCP tool execution even for `readOnlyHint: true` tools).
* **Single-channel efficiency**: Returning `content[0].text` only (omitting `structuredContent`) cuts OpenClaw and Hermes context usage by ~58% (~2.2 KB/card vs. ~5.2 KB/card), keeping typical 3-card inspections under 9 KB across all 7 tested harnesses (Codex, Claude Code, Antigravity, Gemini CLI, OpenClaw, Hermes, Pi).

---

## 4. Downstream Service Endpoints

Downstream catalog and integration endpoints serving the Clean-Slate v4 schema:

| Endpoint | Purpose |
| :--- | :--- |
| `GET /browse` | Paginated browse (`q`, `limit` 1..100, `page`, `market`, `executionMode`, `investmentPhilosophy`, `assetClass`, `accessTier`). |
| `GET /browse/facets` | Aggregated facet counts (`markets`, `executionModes`, `investmentPhilosophies`, `accessTiers`, `assetClasses`). |
| `GET /skills/:id` | Detailed skill metadata record (accepts either `object_id` or a version-specific `skill_id`), including `classification`, version-scoped `stats.lastUpdated` (validated via `resolveTrustedVersionPublishedAt`; `null` on undated secondary versions), `versions`, file manifest, and version-scoped upstream `provenance.sources`. |
| `GET /skills/:id/access` | `skill-access@1` profile: `external_api.required` derived from `object_versions.credentials` and `access_tier`, combined with `domains`, `data_sources`, `pip`, and `npm`. |

---

## 5. Primary Document & Optional Companion File Inspection

### `GET /skills/:id/file?path=SKILL.md`
* **Primary entry document (`SKILL.md` or version-specific `entryPath`; `?path=` is optional and defaults to the resolved primary entry doc)**: served directly from SQLite (`object_versions.skill_md`) without reading or unzipping package storage. Returns `404` when not bundled in a metadata-only snapshot.
* **Companion files (any non-primary path in the package)**: **disabled by default (`403`)** on public deployments before any storage read or ZIP extraction. Enabled when `ENABLE_FILE_INSPECTION=true`.
* Path traversal segments (`..`) are rejected with `400`.

---

## 6. Daily Refresh Reports

* `GET /update-reports` — Returns `{ total, data: [...] }` listing the 90 most recent daily refresh summaries (`id`, `runAt`, `corpusBefore`, `corpusAfter`, `netDelta`, `newCount`, `updatedCount`, `addedCount`, `deletedCount`, `removedRealCount`, `churnedCount`, `deploy`, `summaryOnly`), where new `daily-refresh-v4` reports track publicly visible catalog objects (excluding `suspicious` and `stub_or_mock`, matching `/health`, `/stats`, and the homepage count; historical reports created before this definition retain their originally recorded counts).
* `GET /update-report` — Returns the full JSON of the latest daily refresh report (including `rawCorpusAfter` and `hiddenCount` on `v4-singlepass@2.5+` runs, with `daily-refresh-v3` and `daily-refresh-v4` gate rejections excluded from `deleted` / `deletedCount`).
* `GET /update-reports/:id` — Returns the full JSON of a specific report by `run_date` key (including `rawCorpusAfter` and `hiddenCount` when present, with `daily-refresh-v3` and `daily-refresh-v4` gate rejections excluded from `deleted` / `deletedCount`).

---

## 7. Official CLI (`packages/cli`)

The zero-dependency `skillplexity` CLI (`packages/cli`) calls `GET /api/objects/search`, `GET /objects/:objectId`, and `GET /objects/:objectId/wiki`.

* **`SKILLPLEXITY_API_BASE`** (optional env var, default `https://skillplexity.com`): overrides the target API origin for `skillplexity search` and `skillplexity info` (also configurable per call via `--base-url`; requires `https://`, or `http://localhost` / `http://127.0.0.1` / `http://[::1]` for local testing).
