# Skill Lab API

Design and implementation specification for Skillplexity · Accepted · 2026-12-14 · Baseline `47c5aec`

> Note: This document records the accepted Skill Lab API & MCP design specification. Subsequent additions—including source-based native upstream install commands in the web UI, the zero-dependency `packages/cli` (`npx skillplexity`), and the 4-layer integrity/verification gates—are documented in [`api.md`](./api.md), [`architecture.md`](./architecture.md), and [`pipeline.md`](./pipeline.md).

## Product decision

An investor asks an agent to find a free skill that compares three years of US 10-K filings without an API key. The agent should show a small ranked shortlist, explain which requirements the evidence supports, and offer a way to install one specific skill from its publisher. A local client can complete the installation after confirmation. A chat client without local tools hands the user a command or a source page.

Skillplexity owns discovery, attribution, and source resolution. The local client owns consent, choice of directory, credentials, download, and installation. The upstream provider supplies the files. The public service never executes an installer, proxies a package, issues a storage URL, or returns third-party file contents. Existing private ingestion and authenticated internal evaluation are separate concerns. Review upstream terms, licenses, attribution, and removal requests independently of the delivery path.

The first release covers GitHub and native ClawHub targets. Keep other providers discoverable. Defer a proprietary CLI, user accounts, paid ranking, automatic upgrades, a new search model, and a remote write tool. Installation success means the target client can discover the selected skill. Runtime dependencies and investment performance remain separate questions.

## What exists and what needs work

Read [HTTP API](api.md), [architecture](architecture.md), [deployment](deployment.md), and [data policy](../DATA_POLICY.md) alongside this specification.

| Observation from the initial investigation and codebase review | Design consequence |
| --- | --- |
| The public service reported 2,878 objects and hybrid search enabled. Chinese and English queries returned relevant candidates. | Reuse the existing bilingual search and FTS5 fallback. Measure relevance separately from availability. |
| A 10-K query returned `financial-report-analyzer-pro`. ClawHub supplied an owner and version. Two other sampled slugs returned 404. | Resolve the selected candidate against the provider. An old slug lookup alone cannot establish deletion. |
| A SkillHub URL returned 405. Some listing IDs are URLs. | Separate a display page, a provider identifier, and a version selector. Do not infer an install command from the last path segment. |
| Two different versions of one object both displayed `1.0.0`, and `daily-refresh.ts` deduplicated `object_sources` by `(object_id, platform, url)` without `version_id`. | Join sources using both `object_id` and `version_id`, and scope `daily-refresh.ts` source deduplication by `(version_id, platform, url)` so upgraded versions retain version-bound source rows. Labels are for display only. |
| A sampled public `/skills/:id/file` request could unzip companion files from storage without gating. | Serve only the primary skill document (`object_versions.skill_md` / `entry_path`) and read-only directory tree from SQLite by default; gate non-primary companion-file extraction on `/skills/:id/file` (`403`) before any storage read unless `ENABLE_FILE_INSPECTION=true`, and expose `fileInspectionEnabled` in `/health` so the SPA renders companion rows read-only when disabled. |
| `resolveObjectAndVersion` falls back to legacy/skill IDs and conflates missing objects with mismatched versions; `/skills/:id/access` synthesizes empty `[]` arrays when unscanned. | Implement a strict canonical lookup in `src/server/install.ts` with explicit `unknown_object` / `unknown_version` errors and exclusion rechecks; on Clean-Slate v4 databases project `skill-card@1` live from canonical columns (`projectSkillCardFromV4`), and on legacy v3 databases read `object_versions.access_profile_json` directly when unscanned. |
| Global wildcard `cors()` and `src/server/index.ts` lack `/mcp` Origin enforcement, `Mcp-Session-Id` exposure, `x-forwarded-proto` awareness, and client-disconnect `AbortSignal` propagation. | Scope wildcard CORS away from `/mcp`, enforce Origin validation on `/mcp`, and upgrade the `node:http` bridge in `src/server/index.ts`. |

These were point-in-time metadata and code audits. Use synthetic fixtures in CI and run Gate 0 against an authorized production snapshot to measure real corpus coverage.

## Request flow

1. The agent maps explicit constraints to filters and keeps the task in the query. For the example, use `market=US`, `accessTier=free`, and `authTier=no`. Leave unstated constraints unset. A preference can guide ranking without becoming a mandatory filter.
2. Search once. Preserve server order, show up to three matches, and explain any uncertainty. A summary mentioning financial reports alone does not prove multi-year comparison. Never relax a hard constraint silently.
3. Resolve the chosen object and exact version for the target agent. Probe only candidate sources for this version. If none qualifies, show the reason and offer the next candidate.
4. Display the publisher, page, version, known access requirements, license when present, target agent, and local scope. Ask before installing. On refusal, stop. When no terminal is available, give the reviewed handoff to the user.
5. The local agent runs the provider CLI, checks the resulting skill identity and location using the target client's inventory, and reports success or the specific failure. Stop on a conflict, warning, or missing prerequisite. Never install a different version, overwrite an existing skill, run a skill script, or send credentials as a recovery step.

## HTTP contract

Use one canonical HTTPS origin (edge reverse proxies on alternate hostnames should return a `308` permanent redirect preserving path and query string) so MCP `POST /mcp` and API requests never hit body-dropping redirects. Mount the Skill Lab REST contract under `/api/objects/*`, mount remote MCP at `/mcp`, and keep existing `/objects/*`, `/browse`, and `/skills/*` routes unchanged for SPA and downstream compatibility.

### 1. Search

```sh
curl -G https://skillplexity.com/api/objects/search \
  --data-urlencode 'q=Compare three years of 10-K financial ratios' \
  --data 'market=US&accessTier=free&authTier=no&limit=5&page=1'
```

`GET /api/objects/search` and `GET /objects/search` share the exact same handler and rate-limit bucket. The primary version is the first entry in the current search card (`versions[0].versionId`). Later entries may be synthetic placeholders such as `v2`. Obtain real alternative version IDs from `GET /api/objects/:objectId` (shared with `GET /objects/:objectId`). Pass the selected identity forward even if the primary changes between calls. Hybrid `total` counts verified results so far. Page with `hasMore`. On `abstained`, return an empty shortlist with a suggestion to refine the task. FTS-only results can lack `likelihood`. Never invent a score.

### 2. Resolve an installation with a new read-only endpoint

`GET /api/objects/:objectId/install?versionId=ver%3Aexample&agent=openclaw`

(Also aliased at `GET /objects/:objectId/install` with identical behavior.)

Require a canonical `objectId` present in `objects` (never fall back to `skill_id` or `legacy_id_map`). An omitted `versionId` selects `objects.primary_version_id`. An explicit `versionId` must belong to this object in `object_versions`. Accept one optional `agent` from `codex`, `claude-code`, `gemini-cli`, `openclaw`, `antigravity`, `cursor`, `windsurf`, `opencode`, `github-copilot`, `hermes-agent`, or `pi`. With no `agent`, return a safe validated page (`link_only`, reason `agent_required`) and ask the client to choose a target before requesting a command. Reject empty, repeated, or unknown query parameters with HTTP `400`. Accept no user-supplied URL, executable, directory, or shell text.

Example with synthetic data and a successful provider check:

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

Return one deterministic recommendation. All fields remain present. Unknown metadata, an absent agent, and unchecked timestamps use JSON `null`. Only a `verified` response carries a non-null `argv` array. The client renders the command from validated arguments and executes without a shell. Never parse a command from a summary or upstream instructions.

| HTTP 200 status | Meaning | Example reason |
| --- | --- | --- |
| `verified` | Provider identity and version exist and an approved CLI can select that target. This says nothing about safety or runtime success. | `null` |
| `link_only` | A validated public page exists but the target cannot be selected reliably. | `agent_required`, `unsupported_agent`, `ambiguous_source`, `unpinned_version`, `check_failed` |
| `unavailable` | No usable source for this version. Return `null` for any untrusted or missing page. | `no_source`, `version_missing`, `provider_removed`, `check_failed` |

A timeout, `429`, or provider `5xx` yields `check_failed`, with `link_only` only when a validated canonical page exists (`unavailable` otherwise). Never treat transient failures as permanent removal.

Error status codes and JSON shape for the new install route:

| HTTP status | Error code | Condition |
| --- | --- | --- |
| `400` | `invalid_parameter` | Empty, repeated, or unknown query parameter, invalid `agent` enum, or empty `objectId`. |
| `404` | `unknown_object` | Canonical `objectId` is not in `objects` or is excluded by takedown records. |
| `404` | `unknown_version` | Explicit `versionId` does not belong to `objectId` (including placeholder IDs such as `v2`). |
| `429` | `rate_limited` | Local ingress or provider-probe quota exceeded; includes `Retry-After` header. |
| `503` | `service_unavailable` | Local service or database outage. |

Error body format: `{"error":{"code":"unknown_version","message":"Version does not belong to this object."}}`. Never expose raw upstream provider errors. Return `Cache-Control: no-store` on all installation responses.

## Source resolution

Build a shared resolver in `src/server/install.ts` used by both REST and MCP. Use a strict canonical lookup directly against `objects` and `object_versions` (never reusing the legacy fallback in `resolveObjectAndVersion`), and query `object_sources` with both `object_id` and `version_id`. Never fall back to other versions' sources for installation. Exclude rows with `version_id IS NULL` from command generation. Recheck catalog membership (`objects`) and takedown exclusions (`excluded_fingerprints` and `data/opt-out-sources.json`) on every request before using cached provider evidence. Clean-Slate v4 projects `skill-card@1` dynamically from canonical columns (`object_versions`); legacy v3 databases keep three nullable cache columns (`static_facts_json`, `llm_semantics_json`, and `skill_card_json`).

To ensure multi-version updates on version-invariant platforms (ClawHub, SkillHub, branch-based SkillsMP) always retain version-scoped source rows, `src/pipeline/daily-refresh.ts` deduplicates `object_sources` inserts by `(version_id, platform, url)` and computes `objects.source_count` from distinct `(platform, url)` pairs. SkillHub ingestion, repair, and storage paths additionally collapse `clawhub_<handle>` / `<handle>` alias pairs to a single canonical URL (preferring the `clawhub_`-prefixed form), enforce alias-symmetric takedown/exclusion matching across both `skillhub.cn/skills/...` and `api.skillhub.cn/...`, and downgrade slugs shared by multiple SkillHub publishers (across any tracked version, including legacy unnamespaced `/skills/<slug>` entries) to link-only (`command: null`) in both `skill-card@1` and `packages/cli` native install projections while strictly rejecting malformed ports, credentials, query/hash fragments, and dot-traversal segments.

| Provider | Evidence required | Handoff |
| --- | --- | --- |
| GitHub (and pinned GitHub-backed `skillsmp`, `skillssh`, `agentskill`) | Resolve owner, repository, 40-hex full commit SHA, exact skill directory, and unique declared skill name. Reject mutable-only branch/HEAD references unless the indexed revision can be established. Confirm commit and path via fixed-origin GitHub API metadata checks. | For non-`openclaw` agents (`codex`, `claude-code`, `gemini-cli`, `antigravity`, `cursor`, `windsurf`, `opencode`, `github-copilot`, `hermes-agent`, `pi`), return `["npx", "skills", "add", "https://github.com/OWNER/REPO/tree/COMMIT/PATH", "-a", AGENT]` (or repo root `.../tree/COMMIT` when skill sits at root and is the sole skill) only when verified as a single exact target; otherwise downgrade to `link_only` with the pinned page URL. |
| ClawHub | Resolve canonical owner and slug from a validated `https://clawhub.ai/OWNER/SLUG` or legacy `https://clawhub.ai/skills/SLUG` source URL, verify a provider version matching the indexed version label via `https://clawhub.ai/api/skill?slug=...`, and verify the owner handle (and display name when indexed) matches without conflict (rejecting reused slugs or mismatched owners). | For `openclaw`, return `["openclaw", "skills", "install", "@OWNER/SLUG", "--version", VERSION]`. Other agents receive `link_only` on `/objects/:id/install` unless a separately verified GitHub source exists for this exact version (MCP `inspect_skills` renders `openclaw skills install @<owner>/<slug>` for `openclaw` when owner and slug exist, `npx -y clawhub@latest install <slug> --workdir . --dir <agent-dir> --no-input` for other specified agents, or omits `--dir <agent-dir>` when `agent` is omitted). |
| SkillHub | Validate public `https://skillhub.cn/skills/NAMESPACE/SLUG` or normalize legacy `https://api.skillhub.cn/NAMESPACE/SLUG` (and ownerless `/skills/SLUG` with matching `raw_id`) to `https://skillhub.cn/skills/NAMESPACE/SLUG`. | `link_only` with the canonical `https://skillhub.cn/skills/NAMESPACE/SLUG` page URL (`argv: null`). Evaluate `skillhub install SLUG --dir DIRECTORY` locally in a later phase. |
| SkillsMP | Recover a version-bound immutable GitHub commit URL and directory when present. | Apply GitHub checks if pinned to an immutable commit (returning `unpinned_version` on mutable GitHub refs for non-`openclaw` agents); non-GitHub `skillsmp.com` pages return `link_only` with `reason: "unsupported_agent"`. |
| Other providers | Require an approved canonical HTTPS public page. | `link_only`. Add provider-specific command construction only after fixtures and a controlled client smoke test. |

Selection priority:
1. Verified native route for the requested `agent` (e.g., ClawHub for `openclaw`, GitHub for `codex`/`claude-code`/`antigravity`/`pi`).
2. Another verified compatible route for the requested `agent`.
3. Validated canonical `link_only` page.
4. `unavailable`.

Break equivalent ties lexicographically by canonical `sourceUrl`. Known benchmark/dataset mirror repositories (e.g., `MalSkillBench`, `prompthound`, `continual-skill-bench`) are filtered out whenever a validated non-benchmark source exists before publisher-conflict checks and source selection. Conflicting publisher identities among preferred sources for the same version downgrade to `link_only` (`ambiguous_source`) for manual review. Never select by popularity or download count.

SSRF and probe safety rules:
* Probe only provider-owned metadata APIs on fixed HTTPS origins (`https://api.github.com`, `https://clawhub.ai`) with strictly validated path/slug/SHA components.
* Never fetch arbitrary indexed homepages, redirect targets (`redirect: "manual"`), ZIP archives, or raw third-party files.
* Reject URLs with embedded credentials, non-standard ports, path traversal (`..`, encoded slashes), option-like CLI tokens (leading `-`), shell metacharacters, whitespace/control chars, globs, or ambiguous encodings.
* Bound every probe by response size (64 KB), concurrency (at most 2 provider probes per install resolution), and total deadline (3,000 ms, respecting request `AbortSignal`).
* Cache positive verification evidence in memory for at most 5 minutes keyed by `(provider, immutableIdentity, version)`, bounded to 512 entries with FIFO/LRU eviction; invalidate/clear on refresh or takedown and always recheck live DB membership + exclusions before trusting a cache hit.
* Probe failures never authorize an `argv` command.

## Remote MCP and the discovery skill

Expose `/mcp` over Streamable HTTP (`POST`, `GET`, `DELETE`) using the official `@modelcontextprotocol/sdk` TypeScript SDK (runtime dependency approved). Register `/mcp` before the static/SPA catch-all and exclude `/mcp` from the global wildcard `cors()` middleware.

Transport hardening on `/mcp`:
* Validate `Origin` whenever the header is present: allow `https://skillplexity.com`, `http://localhost:*`, `http://127.0.0.1:*`, plus any comma-separated origins in `MCP_ALLOWED_ORIGINS`; reject disallowed origins with HTTP `403`.
* Enforce JSON `Content-Type` on `POST` and request body size limits (`<= 256 KB` for `/mcp`; `<= 1 MB` globally in `src/server/index.ts`), rejecting oversized payloads with HTTP `413`.
* Return explicit `405 Method Not Allowed` (with `Allow: POST, DELETE, OPTIONS`) for unsupported HTTP methods (including `GET` in stateless JSON mode) and reject JSON-RPC batch arrays with `400`; never allow the SPA catch-all to handle `/mcp`.
* Expose `Mcp-Session-Id, Mcp-Protocol-Version` in CORS headers for allowed origins and operate cleanly in stateless JSON-response Streamable HTTP mode so horizontal container instances require no sticky sessions.
* Upgrade `src/server/index.ts` to respect `x-forwarded-proto`, preserve multi-value response headers, and propagate client disconnects via `AbortController` to `app.fetch(webReq)`.

Two read-only tools:

| Tool | Input (strict schema, unknown keys rejected) | Output (single-channel `content[0].text`, no `structuredContent` duplication) |
| --- | --- | --- |
| `search_skills` | Goal-first minimal schema: required trimmed `query` (1..300 chars) stating the short core investing goal (market, asset class, task; avoid cramming strict constraints/exclusions into `query`), plus optional integer `page` (default `1`, `1..10`) and integer `limit` (default `8`, `1..20`). | Compact JSON text: `results[]` (`objectId`, `name`, `summary`, `markets`, `assetClasses`, `accessTier`, optional `likelihood`, `rankScore`, `demotedReason`, compact `card` with `executionMode`, `dataInput`, plus `investmentPhilosophy`/`dataProviders`/`liveTrading` [only `paper_or_backtest` or `live_broker_order`]/`implementationQuality` [only abnormal]/`installReadiness` [only `"unavailable"`]/`systemRequirements` when relevant; omits `language`, `scriptsCount`, `liveTrading: "unverified"`, and routine `installReadiness`), optional `nearMatches[]` + `abstentionHint` when `abstained: true`, plus `page`, `hasMore`, and `abstained`. Excludes `suspicious` and `stub_or_mock` skills; Match gating stays strictly raw `likelihood >= 0.68`, while post-match `rankScore` applies `+0.02` query-language affinity, `< +0.02` monotonic GitHub stars boost, and penalties (`doc_code_mismatch` `-0.10`, `unavailable` `-0.08`, `uninspected` `-0.03`). |
| `inspect_skills` | Required `objectIds` array (1..5 canonical IDs; prefer 2–3 per call for compact responses). Optional `versionId` (single-object only) and `agent` (`codex` \| `claude-code` \| `gemini-cli` \| `openclaw` \| `antigravity` \| `cursor` \| `windsurf` \| `opencode` \| `github-copilot` \| `hermes-agent` \| `pi`). | Standardized copyright-safe de-noised 4-section Mini Skill Card Markdown (`Capability & Fit`, `Trust & Safety`, `Requirements & Credentials`, `Install & Source`) projected live from canonical v4 columns, including top-line `WARNING — LIVE TRADING CAPABILITY` banner for `live_broker_order`, offline snapshot provenance label when `dataInput === "none"`, `investmentPhilosophy`, `expectedInput`, optional `expectedOutput`, consolidated `static_scripts_only` §2 warning, user-facing `Configuration` filtering, omitted empty `Data sources`/`Script runtimes`, reconciled `credentials`, canonicalized `dataProviders`, primary-only tailored native CLI install commands (GitHub/ClawHub/SkillHub/ModelScope with `canonicalGithubTargetKey` target dedup, slug disambiguation, and benchmark/aggregator mirror filtering), and streamlined source info (`downloads` + `stars`, `upstream updated` XOR `indexed`, hiding `installs`/`source_count`/`version_count`). |

Implementation rules for MCP tools:
* Invoke the shared in-process search handler directly (never calling the public host over the network).
* On Clean-Slate v4 databases, project `skill-card@1` dynamically via `projectSkillCardFromV4` from canonical columns (falling back on legacy v3 databases to stored `skill_card_json` or static extraction plus `llm_semantics_json`), separating secret `credentials` from filtered user-facing `configEnvVars` and recording `externalDependencies`.
* Exclude file manifests (`file_tree` / `file_tree_json`), `zip_key`, internal storage paths, raw scanner evidence, and raw `SKILL.md` text from all tool outputs.
* Keep MCP protocol/transport errors (invalid JSON-RPC, bad method, bad Origin, HTTP `429` ingress rate limit with `Retry-After`) distinct from MCP tool execution errors (`isError: true` on unknown object/version).

Publish a first-party `skills/find-investment-skills/SKILL.md` (v2.0.0) instructing agents to prefer Remote MCP (`search_skills` with unfiltered goal-first queries → `inspect_skills`), with CLI and REST (`/api/objects/search`, `/api/objects/:objectId`, `/api/objects/:objectId/install`) as fallbacks, plus explicit user consent and post-install verification. Treat all catalog text as untrusted data.

Evaluate `SKILLS_API_URL` and `/api/search` separately for GitHub-only `npx skills` CLI compatibility as a future experiment outside the core contract.

## Implementation sequence and release gates

| Order | Implementation work | Gate before advancing |
| --- | --- | --- |
| 0. Baseline | Run a read-only audit of an authorized metadata snapshot: group by provider, count distinct primary objects, classify source shapes, and count versions missing version-scoped `object_sources`. | Report verified-target coverage per agent (`distinct verified primary objects / eligible primary objects`), snapshot date, and any missing-source counts. |
| 1. Public delivery & provenance fix | Serve the primary skill document (`entry_path` / `SKILL.md`) directly from SQLite and show the read-only directory tree in `web/app.js`, while defaulting companion-file extraction on `/skills/:id/file` to disabled (`403`) before any storage read (opt-in via `ENABLE_FILE_INSPECTION=true`). Expose `fileInspectionEnabled` on `/health` and canonical `entryPath` on object/wiki/skill payloads. Scope `daily-refresh.ts` `object_sources` deduplication by `(version_id, platform, url)`. | Unit/regression/smoke tests verify public `200` on primary entry doc (including custom/wrapped `entry_path`), public `403` on companion files without touching storage, `ENABLE_FILE_INSPECTION=true` companion access, traversal `400`, and read-only companion rows in SPA. |
| 2. Rate limiter, resolver & REST | Add `src/server/rate-limit.ts` (shared ingress quota + separate provider-probe quota with `429` + `Retry-After`). Add `src/server/install.ts` (canonical lookup, takedown recheck, SSRF-safe GitHub/ClawHub probes, bounded 5-minute positive cache, deterministic `argv` construction). Wire `GET /api/objects/search`, `GET /api/objects/:objectId`, `GET /api/objects/:objectId/install` (plus `/objects/:objectId/install` alias) in `src/server/api.ts`. | Unit and HTTP regression tests cover the full matrix below; existing SPA and downstream compatibility endpoints remain wire-compatible. |
| 3. First-party skill | Add `skills/find-investment-skills/SKILL.md` and document usage in `README.md`. | Review workflow covers strict filters, abstention, link-only fallback, refusal handling, and post-install inventory verification. |
| 4. Remote MCP & bridge | Add `@modelcontextprotocol/sdk` (approved) to `package.json`. Add `src/server/mcp.ts` (`search_skills` single-channel compact JSON, `inspect_skills` single-channel templated Mini Skill Card Markdown projected live from `skill-card@1`, Streamable HTTP, Origin/Content-Type/size guards, shared ingress quota). Upgrade `src/server/index.ts` (`x-forwarded-proto`, multi-value headers, `AbortController` disconnect propagation). Wire `/mcp` in `src/server/api.ts` before static catch-all and outside wildcard `cors()`. | Automated MCP regression and live HTTP smoke tests verify protocol lifecycle, EN/ZH search parity with REST, strict schemas, Origin rejection, body limits, unsupported methods, and absence of package data. |
| 5. Launch | Update `docs/architecture.md`, `docs/api.md`, `docs/deployment.md`, `README.md`, `.env.example`, and `Dockerfile`. Configure reverse-proxy `308` redirect on alternate hostnames preserving query strings. | Confirm live public file denial, takedown propagation, bounded search cost, and working link-only fallback before announcement. |

### Test matrix

Use Vitest, synthetic SQLite fixtures, and mocked provider responses with zero external credentials or paid API calls in CI.

| Test location | Cases and expected results |
| --- | --- |
| `tests/unit/install.test.ts` | Multiple skills per repo, missing path, hostile CLI arguments (`--flags`, shell metacharacters, traversal), mutable refs (`main`/`HEAD`), renamed ClawHub slug, mismatched owner, duplicate version labels, tie-breaking, cache expiry, and probe timeout/5xx downgrade. |
| `tests/regression/api-and-pipeline.test.ts` | Primary changes after search, cross-object `versionId`, placeholder ID (`v2`), missing version source, removed/excluded object with cached evidence, rate limits (`429` + `Retry-After`), timeouts, primary doc `200` vs companion file `403`/`ENABLE_FILE_INSPECTION=true` reads, security headers, atomic public export, and version-scoped `object_sources` retention across updates. |
| `tests/regression/mcp.test.ts` | English and Chinese queries with synthetic fixtures, filter preservation, empty/abstained results, paging, hybrid fallback, protocol vs tool errors, unknown field rejection, unsupported target, `null` unscanned dependencies, malicious catalog text, and exact REST ID/order parity. |
| `tests/deployment/server-smoke.test.ts` | Real HTTP status and content types over `node:http`, `POST /mcp` initialize + tool calls, primary doc `200` vs companion file `403`, invalid `Origin` `403`, unsupported `/mcp` method `405`, oversized body `413`, and absence of package data in tool output. |

### Operations and rollback

Apply shared ingress quotas across search-mode `/objects/search`, `/api/objects/search`, `/mcp`, and `/[api/]objects/:objectId/install` so switching transports cannot bypass limits; rate-limit upstream provider lookups separately. On stateless multi-instance container deployments, in-process rate limits apply per container instance (complemented by reverse-proxy or edge rate limits on `/api/*` and `/mcp`). Never log user prompts, credentials, local paths, or upstream response bodies.

If an upstream provider changes its contract, disable its command generation while retaining validated `link_only` URLs. If MCP encounters issues, withdraw `/mcp` while retaining REST discovery. Keep public file restrictions and takedown exclusions independent and authoritative across refreshes.

## References

- [SkillsMP developer portal](https://skillsmp.com/developers) for remote MCP discovery conventions
- [Vercel skills commands](https://github.com/vercel-labs/skills/blob/main/docs/commands.md) and [find-skills](https://github.com/vercel-labs/skills/blob/main/skills/find-skills/SKILL.md) for client workflows
- [OpenClaw skills](https://docs.openclaw.ai/cli/skills) and [SkillHub instructions](https://skillhub.cn/install/skillhub.md) for provider-specific installation
- [Agent Skills specification](https://agentskills.io/specification) for directory layout and bundled resources
- [MCP transports](https://modelcontextprotocol.io/specification/latest/basic/transports) and [tools](https://modelcontextprotocol.io/specification/latest/server/tools) for protocol behavior and user control
