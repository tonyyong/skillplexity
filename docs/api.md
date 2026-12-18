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
| `agent` | No | Target local client: `codex`, `claude-code`, `openclaw`, `antigravity`, or `pi`. Omit to receive a validated `link_only` page (`reason: "agent_required"`). |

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

## 3. Remote MCP Endpoint (`/mcp`)

Exposes a read-only Streamable HTTP MCP server at `POST https://skillplexity.com/mcp` (stateless JSON responses).

* **Security & Transport**:
  * Validates `Origin` when present (allows `https://skillplexity.com`, `http://localhost:*`, `http://127.0.0.1:*`, and origins listed in `MCP_ALLOWED_ORIGINS`; returns `403` otherwise).
  * Requires `Content-Type: application/json` (`415` otherwise), caps body size at 256 KB (`413`), shares ingress rate limits with `/api/objects/search` (`429` + `Retry-After`), and returns `405` for unsupported HTTP methods.
* **Tools (MCP v2 / `skill-card@1` dual-content)**:
  * `search_skills` — input `{ query, market?, assetClass?, contentType?, family?, authTier?, accessTier?, language?, updatedWithin?, mode?, dataInput?, maxSideEffects?, maxExecutionRisk?, excludeOsBlockers?, page?, limit? }` (`limit` 1..20, default 5, strict schema rejecting unknown keys); output `{ results[], page, hasMore, abstained, zeroHitDiagnostics? }` matching REST search IDs and order, with a compact 4-pillar `card` summary per candidate.
  * `inspect_skills` — input `{ objectIds: string[] (1..5), versionId?, agent? }` (strict schema; `versionId` allowed only for single-object inspection); returns dual-content: `structuredContent` (`{ skills[], errors[] }` with full `skill-card@1` JSON, `objectClassification`, `versionScan.dependencies` strictly `null` when unscanned, `catalogStats` author/downloads/installs/versionCount/sourceCount/freshness timestamps, and verified `installation`) plus a standardized copyright-safe Mini Skill Card Markdown rendering in `content[0].text`. Never exposes file manifests, storage keys, raw scanner evidence, or raw `SKILL.md` contents.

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
