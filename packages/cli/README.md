# skillplexity

Zero-dependency CLI for searching and inspecting investment AI agent skills on [Skillplexity](https://skillplexity.com).

## Quick Start

```bash
npx skillplexity search "US options volatility" --access-tier free
npx skillplexity info obj:02647b4accaf8859
```

Or install globally:

```bash
npm install -g skillplexity
skillplexity search "SEC 10-K earnings" --market US --limit 5
```

## Commands

### `skillplexity search [query...] [options]`

Search the 10,000+ verified investment AI agent skills catalog with natural language or browse by structured filters.

```bash
skillplexity search "A-share fundamental analysis" --market CN_A --lang zh
skillplexity search --market US --asset option --access-tier free --sort downloads
skillplexity search "DCF valuation" --json
```

Options:

- `--market <CN_A|HK|US|JP|EU|UK|CA|GLOBAL>`
- `--asset <stock|fund_etf|reit|bond|option|futures|commodity|crypto|fx|macro>`
- `--execution-mode <runnable_script|api_or_cli_guide|methodology_guide>`
- `--type <tool|knowledge|hybrid>` (legacy alias)
- `--family <value|growth|indexing|quantitative|arbitrage|market-timing|charting|information|alternatives|Neutral>`
- `--access-tier <free|free_with_key|freemium|paid>`
- `--lang <en|zh|es|fr|ja|ko|other>`
- `--updated <1d|7d|30d|90d>`
- `--sort <downloads|recent>`
- `--limit <1..50>` (default `10`)
- `--page <n>` (default `1`; `1..10` in search mode, `1..500` in browse mode)
- `--json` (output raw JSON)
- `--base-url <url>` (override API base URL; defaults to `SKILLPLEXITY_API_BASE` or `https://skillplexity.com`)

### `skillplexity info <objectId> [options]`

Inspect canonical metadata, access tier, required environment variables (`envVars`), upstream source links, and transparent native upstream CLI install commands (`npx skills add`, `openclaw skills install`, `skillhub install`, `modelscope skills add`). SkillHub `clawhub_<handle>` / `<handle>` aliases collapse to one canonical listing, and ambiguous multi-publisher SkillHub slugs degrade to `[link-only]` upstream URLs instead of emitting an ambiguous slug-only `skillhub install` command. When `--version` is passed, only version-pinned install commands are shown.

```bash
skillplexity info obj:3cbeeba64e7c1800
skillplexity info obj:02647b4accaf8859 --json
```

Options:

- `--version <versionId>` (inspect a specific tracked version)
- `--json` (output `{ object, wiki, installOptions }`)
- `--base-url <url>`

## Remote MCP & Discovery Skill

- **Remote MCP**: `https://skillplexity.com/mcp`
- **Agent Discovery Skill**: `npx skills add tonyyong/skillplexity --skill find-investment-skills`
- **Web Catalog**: `https://skillplexity.com`
- **Source Code**: `https://github.com/tonyyong/skillplexity`

## License

MIT
