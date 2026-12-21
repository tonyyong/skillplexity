# Third-Party Content & Attribution Notice

## 1. License Scope Separation

The **MIT License** in [`LICENSE`](./LICENSE) covers **only** the original software, database schema, taxonomy definitions, search engine, pipeline code, frontend interface, and documentation created by the Skillplexity project.

Skillplexity is an **indexing, classification, and discovery engine** for publicly listed investment AI agent skills across public platforms (such as GitHub, SkillHub, ClawHub, ModelScope, Skills.sh, and AgentSkill.sh).

* **Ownership**: All third-party `SKILL.md` files, bundled scripts, assets, and upstream descriptions remain the intellectual property of their respective authors and are governed by their original upstream licenses.
* **No Sub-Licensing**: Indexing a skill in Skillplexity does **not** re-license that skill under the MIT License or claim any affiliation with, endorsement by, or ownership over the upstream project.
* **Upstream Attribution**: Every indexed skill preserves and links directly to its upstream source URL, platform, author handle, and declared license (when available).

## 2. Discovery Index & Upstream Links

* **Metadata Index Only (No Redistribution)**: Skillplexity operates as a search index and structured discovery catalog. Users who wish to install, download, fork, or redistribute a third-party skill are directed to the author's original upstream repository or listing URL.
* **Public Index Snapshots**: Official published SQLite index snapshots (`skills-public-index.db.gz`) contain structured metadata, taxonomy, AI summaries, search embeddings, and upstream links only — no third-party `SKILL.md` bodies or package files are redistributed.
* **Demo Corpus**: The bundled `data/demo/skills-demo.db` committed to this Git repository contains only lightweight synthetic sample records for local development and automated testing.

## 3. Content Removal & Opt-Out

If you are the author or copyright holder of an indexed skill and want it **removed**, **delisted**, or have its **attribution corrected**, please follow the procedure in [`DATA_POLICY.md`](./DATA_POLICY.md). Valid requests are processed promptly and permanently block the skill from future automated crawls.

## 4. Brand & Trademark Notice

The MIT License covers the project's original software, schema, taxonomy, interface, and documentation, and does not grant trademark or branding rights. The **Skillplexity** name, visual identity, logos, and `skillplexity.com` brand marks remain the property of the project author. If you self-host, fork, or redistribute modified versions publicly, please replace the brand name and visual marks so your deployment is clearly distinguished from the official `skillplexity.com` service.

---

*Disclaimer: This notice describes project policy and operational safeguards; it does not constitute formal legal advice.*
