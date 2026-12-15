# HTTP API Reference

The Skillplexity HTTP server (`src/server/index.ts`, powered by Hono) serves both the JSON API and the static SPA from a single origin.

Base URL (local): `http://localhost:3000`
Base URL (production): `https://skillplexity.com`

---

## 1. Health & Corpus Metadata

### `GET /health`
Returns server readiness, object count, hybrid search state, optional object-storage bucket name, and cold-start time.

```json
{
  "ok": true,
  "engine": "skill-library-v3",
  "objects": 2864,
  "hybridSearchReady": true,
  "gcsBucket": "",
  "startupMs": 42
}
```

### `GET /stats`
Returns corpus totals, facet counts across all dimensions, and `meta` key-value entries.

---

## 2. Search & Object Endpoints (Primary SPA API)

### `GET /objects/search`
Unified browse and hybrid search endpoint.

| Query Parameter | Type | Description |
| :--- | :--- | :--- |
| `q` | string | Optional search query. Omit for `< 5 ms` pure SQLite browse mode; provide for 2-stage hybrid search. |
| `page` | integer | 1-based page number (default `1`). |
| `limit` | integer | Page size, `1..50` (default `24`). |
| `sort` | enum | `downloads` (default), `quality`, `recent` (applies to browse mode). |
| `contentType` | enum | `tool`, `knowledge`, `hybrid`. |
| `market` | enum | `CN_A`, `HK`, `US`, `CA`, `GLOBAL`. |
| `assetClass` | enum | `stock`, `fund_etf`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`. |
| `family` | enum | `value`, `growth`, `indexing`, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, `Neutral`. |
| `accessPricing` | enum | Access model filter (API key / subscription constraints): `free`, `free_with_key`, `freemium`, `paid`. |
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
        "accessPricing": "free",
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

### `GET /objects/:objectId`
Returns canonical object metadata, all tracked versions (`versions[]` with `versionId`, `skillId`, `versionLabel`, `publishedAt`, `isPrimary`, `platforms`), and upstream `sources[]`.

### `GET /objects/:objectId/wiki?versionId=...`
Returns structured taxonomy projection (`contentType`, `accessPricing`, `authTier`, `markets`, `assetClasses`, `families`, `envVars`) and version list for a specific object/version.

### `GET /objects/resolve?skillId=...`
Resolves a legacy `skillId` to `{ skillId, objectId, versionId }`.

---

## 3. Downstream Service Endpoints

These endpoints preserve wire-format compatibility for downstream catalogs and evaluation integrations:

| Endpoint | Purpose |
| :--- | :--- |
| `GET /browse` | Paginated browse (`q`, `limit` 1..100, `page`, `market`, `contentType`, `authTier`, `accessPricing`). |
| `GET /browse/facets` | Aggregated facet counts (`markets`, `contentTypes`, `families`, `authTiers`, `accessPricings`, `assetClasses`). |
| `GET /skills/:id` | Detailed skill metadata record (accepts either `object_id` or a version-specific `skill_id`), including `classification`, `stats`, `versions`, file manifest, and version-scoped upstream `provenance.sources`. |
| `GET /skills/:id/access` | `skill-access@1` profile: `external_api.required` is strictly aligned with `auth_tier === "yes"`, combined with scanned `domains`, `data_sources`, `pip`, and `npm`. |

---

## 4. Indexed Documentation Inspection

### `GET /skills/:id/file?path=SKILL.md`
* When running a self-hosted corpus that includes indexed `SKILL.md` text, serves `SKILL.md` directly from SQLite (`< 1 ms`).
* On metadata-only public index snapshots (where third-party file bodies are stripped), returns `404` and directs clients to the upstream `provenance.sources[].url`. Path traversal (`..`) is rejected with `400`.

---

## 5. Daily Refresh Reports

* `GET /update-reports` — Lists the 90 most recent daily refresh summaries (`id`, `runAt`, `corpusBefore`, `corpusAfter`, `netDelta`, `addedCount`, `deletedCount`).
* `GET /update-report` — Returns the full JSON of the latest daily refresh report.
* `GET /update-reports/:id` — Returns the full JSON of a specific report by `run_date` key.
