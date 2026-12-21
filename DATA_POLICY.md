# Data Indexing, Attribution & Takedown Policy

Skillplexity operates as a public search index and structured catalog for investment-domain AI agent skills. We respect the rights of skill authors, open-source maintainers, and upstream platforms.

## 1. What Skillplexity Indexes

When running the daily ingestion pipeline, Skillplexity collects publicly accessible listings from supported sources (GitHub, SkillHub, ClawHub, ModelScope, Skills.sh, AgentSkill.sh) to:

1. **Deduplicate & Track Versions**: Group mirror listings and version updates across platforms into a single canonical Skill Object.
2. **Classify & Enrich**: Generate structured, multi-dimensional investment metadata (Execution Mode, Data Input, Market, Asset Class, Investment Philosophy, Access Tier, Language, Environment Variables) and semantic embeddings for search.
3. **Link Back to Upstream**: Surface the author's name, upstream platform, declared license, and direct source URL on every skill page.

## 2. Safeguards Against Unauthorized Redistribution

* **Attribution First**: Every skill detail page prominently displays the upstream platform link(s), author, and license metadata where available.
* **Discovery Links Only (No Redistribution)**: Skillplexity does not redistribute third-party packages; every listing links directly to the original upstream repository or platform.
* **Empty-Husk & Paywall Exclusion**: Paid-only shells or packages missing their advertised files are automatically excluded rather than mirrored.
* **Metadata-Only Public Index Option**: When distributing prebuilt SQLite index snapshots publicly (e.g., via GitHub Releases), operators can export a metadata-only snapshot (`npm run export-public-db`) that strips raw third-party `SKILL.md` bodies while retaining full search embeddings, structured taxonomy, AI summaries, and direct upstream links.

## 3. Author Opt-Out & Content Removal (Takedown) Process

If you own or represent a skill, repository, or platform listing and wish to have it removed from `skillplexity.com` (or any official Skillplexity index snapshot), you have two fast paths:

### Option A — GitHub Issue (Fastest)
Open a **Content Removal / Opt-Out Request** using our dedicated issue form:
`https://github.com/tonyyong/skillplexity/issues/new?template=content-removal.yml`

### Option B — Email
Send a removal request to **`takedown@skillplexity.com`** (or the maintainer contact listed in the repository profile) with:
1. The **Skillplexity URL or Object ID** (e.g., `obj:...`) and/or the **upstream source URL** (e.g., GitHub repo URL).
2. A brief statement confirming you are the author, copyright holder, or authorized representative.
3. Whether you want **complete removal & permanent crawl opt-out**, or an **attribution / license correction**.

## 4. What Happens Upon a Removal Request

1. **Prompt Purge**: Within 48 hours of verification, the maintainer runs the built-in takedown tool:
   ```bash
   npm run takedown -- --id <objectId-or-url> --reason "author-opt-out"
   ```
2. **Complete Deletion**: The command immediately deletes:
   * All catalog records, version entries, source listings, and search index entries for that skill in SQLite;
   * Any associated local or self-hosted object-storage artifacts (if configured by the operator).
3. **Permanent Re-Crawl Block**: The skill's content fingerprints, canonical object ID, and canonical source URL are recorded in the exclusion list (`data/opt-out-sources.json` and the local SQLite exclusion table) so future daily crawls will **never** re-ingest that skill or repository.
4. **Live Redeploy**: The updated database is deployed to production and reflected in the next public index release.
