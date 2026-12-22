# Contributing to Skillplexity

Thank you for contributing to Skillplexity!

## Workflow

1. Fork the repository and create a topic branch (`feat/...`, `fix/...`, `docs/...`).
2. Install dependencies with Node.js 24+: `npm install`.
3. Run all checks locally (zero API keys needed — tests run against `data/demo/skills-demo.db`):
   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run audit
   ```
4. Open a Pull Request against `main`. PRs are merged via **Squash and Merge** once CI passes and a maintainer approves.

## Code Standards

* **English-only code**: All source, test, and config files must be in English (`README.zh-CN.md` and `web/i18n/*.json` are the only localized files, plus the language-switch link in `README.md`).
* **Zero code comments**: Keep `src/`, `web/`, `tests/`, `packages/cli/`, and `config/` free of inline comments; document architecture, APIs, and pipeline behavior in `docs/`.
* **Docs parity & public naming**: Update `README.md`, `README.zh-CN.md`, `docs/`, `AGENTS.md`, and `.env.example` in the same PR whenever routes, CLI flags, UI labels, env vars, scripts, or schema change. Use `accessTier` / `--access-tier` ("Access tier") in all public surfaces.
* **Minimal runtime dependencies**: Avoid adding runtime npm packages unless strictly necessary.
* **Third-party content respect**: Never commit third-party `SKILL.md` bodies, credentials, personal paths, or production databases (`data/corpus/`) to Git. See [`NOTICE.md`](./NOTICE.md) and [`DATA_POLICY.md`](./DATA_POLICY.md).
