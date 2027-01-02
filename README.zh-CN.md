# Skillplexity

[English](./README.md) | **简体中文**

[![Live Catalog](https://img.shields.io/badge/Live-skillplexity.com-e0623a?style=flat-square)](https://skillplexity.com)
[![Curated Skills](https://img.shields.io/badge/Skills-10%2C000%2B-3fb950?style=flat-square)](https://skillplexity.com)
[![Data Interfaces](https://img.shields.io/badge/Data%20Interfaces-880%2B-2dd4bf?style=flat-square)](https://skillplexity.com/#/interfaces)
[![Remote MCP](https://img.shields.io/badge/MCP-skillplexity.com%2Fmcp-58a6ff?style=flat-square)](https://skillplexity.com/#/connect)
[![License: MIT](https://img.shields.io/badge/License-MIT-d29922?style=flat-square)](./LICENSE)

**30 秒把任意 AI Agent 升级为可审计的专业投研助手 —— 免费、开源、零 API Key。**

Skillplexity 为 Codex、Claude Code、Cursor、Antigravity、Gemini CLI、OpenClaw 及任意 MCP 客户端提供每日更新的只读投资能力底座：

* **10,000+ 代码审计投资 Skill**：覆盖美股、A 股、港股、日股、欧股、期权、宏观与加密等 9 大市场与 6 种语言；安装前先看清安全审计、所需环境变量与实盘下单风险。
* **880+ 源站核验金融数据接口**：收录上游行情、财报、SEC 13F、宏观与链上 REST API / SDK / MCP / 门户，清晰标明免 Key / 免费 Key / 增值 / 付费门槛、活测等级、官方文档与关联 Skill。
* **零配置只读 Remote MCP（`https://skillplexity.com/mcp`）**：一个端点同时提供 `search_skills`、`inspect_skills`、`search_interfaces` 三大工具，另配独立发现 Skill、CLI 与公开 REST API。

**在线体验：** [skillplexity.com](https://skillplexity.com) · **投资数据接口：** [skillplexity.com/#/interfaces](https://skillplexity.com/#/interfaces) · **接入指南：** [skillplexity.com/#/connect](https://skillplexity.com/#/connect)

![Skillplexity — 投资 Skill 库（浅色主题）](./docs/assets/homepage.png)

---

## 30 秒接入你的 AI Agent

### 1. 直连 Remote MCP（推荐 · 零本地部署）

直接接入只读 Streamable HTTP 端点 `https://skillplexity.com/mcp`（无需 API Key、无需 Docker）：

```bash
# Claude Code
claude mcp add --transport http skillplexity https://skillplexity.com/mcp

# Codex CLI
codex mcp add skillplexity --url https://skillplexity.com/mcp
```

<details>
<summary><strong>Cursor、Windsurf、Antigravity、Gemini CLI 与 OpenCode 配置片段</strong></summary>

**Cursor**（`.cursor/mcp.json`）、**Windsurf**（`~/.codeium/windsurf/mcp_config.json`）或 **Antigravity**（`~/.gemini/config/mcp_config.json`）：

```json
{
  "mcpServers": {
    "skillplexity": {
      "url": "https://skillplexity.com/mcp"
    }
  }
}
```

**Gemini CLI**（`~/.gemini/settings.json` —— 三个 MCP 工具均为严格只读；请在非 `--approval-mode plan` 模式下运行）：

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

**OpenCode**（`opencode.json`）：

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

</details>

**内置三大只读 MCP 工具：**
* `search_skills` — 跨 6 语种混合检索 10,000+ 投资 Skill，返回紧凑分流卡。
* `inspect_skills` — 安装前批量预检 1–10 个 Skill，返回四段式 Mini Skill Card（预期 I/O、安全审计、所需环境变量与精确上游安装命令）。
* `search_interfaces` — 基于 `gemini-embedding-2` 语义向量优先 + 精确实体匹配，中英文检索 880+ 源站核验金融数据 API/SDK/MCP（支持 `accessTier` 过滤），并返回关联 `topSkills` 直通 `inspect_skills`。

**接好后，马上这样问你的 Agent：**
* *“帮我找免费免 API Key 的美股 SEC 13F 或 A 股财报数据接口，并列出直接调用它们的高分投资 Skill。”*
* *“帮我找一个免费、不需要付费 API Key 的对冲基金 13F 持仓或 SEC Form 4 内部人买入追踪 Skill，核验上游来源后再问我是否安装。”*
* *“在 Skillplexity 上搜索财报电话会纪要或异动期权流 Skill，对比它们的 API Key 与开源协议，给出前 3 名推荐。”*

### 2. 安装独立发现 Skill（兼容 20+ 客户端）

如果暂未接 MCP 或想把完整安装前安全核验流程装进本机 Agent，运行一行安装 [`find-investment-skills`](./skills/find-investment-skills/SKILL.md)：

```bash
npx skills add tonyyong/skillplexity --skill find-investment-skills
```

### 3. CLI 与公开 REST API

```bash
# 零依赖 CLI（packages/cli）
npx skillplexity search "US options volatility" --access-tier free
npx skillplexity info obj:02647b4accaf8859

# REST API：搜索投资 Skill
curl -fsSG https://skillplexity.com/api/objects/search \
  --data-urlencode "q=hedge fund 13F institutional holdings" \
  --data "market=US&accessTier=free&limit=5"

# REST API：搜索金融数据接口
curl -fsSG https://skillplexity.com/api/interfaces \
  --data-urlencode "q=免费 A股 财报" \
  --data "accessTier=free&limit=5"

# REST API：解析可验证上游安装命令（支持 11 大 Agent）
curl -fsSG "https://skillplexity.com/api/objects/<objectId>/install?agent=codex"
```

---

## 投资数据接口库（Investor Data Interfaces）

不再靠猜哪个金融 API 真的免费、免 Key、活着，或已经被哪些开源 Skill 封装好。Skillplexity 独立收录 **880+ 经源站核验的金融与投资数据接口**，并与 Skill 库双向关联：

![Skillplexity — 投资数据接口库（浅色主题）](./docs/assets/interfaces.png)

* **使用门槛完全透明**：`免费`（免 Key）· `需免费 Key` · `免费+增值` · `需付费 API`（Skillplexity 本身 100% 免费）。
* **5 级正交验证体系**：`L3 活测通过` · `L2 端点可达` · `L1 文档可达` · `L0 暂不可达` · `已废弃`。
* **双向依赖推导**：核验后的接口门槛、标准数据源名、市场覆盖上界及废弃/不可达告警会自动同步回关联 Skill 卡片。

---

## 为什么选择 Skillplexity？

* **高信噪比，每日增量更新**：每日并行同步 6 大活跃抓取源（GitHub、SkillHub、ClawHub、AgentSkill.sh、ModelScope、Skills.sh；含历史 SkillsMP 共 7 平台），自动剔除非投资噪声、空壳包与 `suspicious` / `stub_or_mock` 风险项。
* **面向投资决策的 7 维筛选**：支持按 Skill 类型（`自带脚本` / `外接工具配置` / `纯分析框架`）、9 大市场（`CN_A` / `HK` / `US` / `JP` / `EU` / `UK` / `CA` / `GLOBAL` / `OTHER`）、10 类资产、投资理念、使用门槛、语言与更新时间精准筛选，并支持浏览模式持久化排序（`热门下载` / `最近更新`）。
* **安全透明的上游安装**：按上游平台展示原生安装命令（`npx skills add`、`openclaw skills install`、`skillhub install`、`modelscope skills add`），安装前先看代码审计与凭据清单，不二次分发第三方压缩包。

---

## 本地运行与自部署

需要 **Node.js 24+**（内置 `node:sqlite`，零 C++ 编译依赖，仅 4 个生产运行时依赖）。

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

访问 `http://localhost:3000/` —— 开箱自带轻量合成演示库（`data/demo/skills-demo.db`），零 API Key 即可完整体验。

如需加载全量公开元数据索引快照（含 10,000+ Skill 与 880+ 核验接口及 768d 向量，已剥离原始 `SKILL.md`）：

```bash
cp .env.example .env
npm run download-db
npm run dev
```

<details>
<summary><strong>7 维筛选完整枚举、本地验证命令与仓库目录结构</strong></summary>

* **Skill 类型**：`自带脚本` · `外接工具配置` · `纯分析框架`
* **适用市场（9）**：`CN_A` · `HK` · `US` · `JP` · `EU` · `UK` · `CA` · `GLOBAL` · `OTHER`
* **资产类别（10）**：`股票` · `基金 / ETF` · `REITs` · `债券` · `期权` · `期货` · `大宗商品` · `加密货币` · `外汇` · `宏观`
* **投资理念**：`价值投资` · `成长投资` · `指数化` · `量化投资` · `套利` · `择时` · `技术图表` · `信息驱动` · `另类投资` · `中性`
* **使用门槛**：`免费` · `需免费 Key` · `免费+增值` · `需付费 API`

```bash
npm run typecheck         # TypeScript 严格类型检查
npm run lint              # ESLint (--max-warnings 0)
npm test                  # 单元 + 回归 + 实时服务冒烟与无头 Chrome E2E
npm run audit             # npm audit (--audit-level=moderate)
npm run audit-db          # 全库 SQLite 完整性不变量门禁
npm run bench:search      # 搜索质量与延迟基准测试
npm run test:corpus       # 真实库分层 REST + MCP + CLI 回归矩阵
npm run sync-interfaces   # 重算 SQLite 接口表与依赖 Rollup（支持 --config、--relink-ids、--embed）
npm run verify-interfaces # 定期复核接口可达性与升降级状态机（支持 --dry-run、--stale-days）
```

```text
skillplexity/
├── config/               # 运行时审计阈值配置（audit.json）
├── docs/                 # 架构图、数据 Schema、AI 规范、管道、API 与部署文档
├── src/
│   ├── server/           # Hono HTTP 服务、REST API、远端 MCP (/mcp)、限流与日志
│   ├── core/             # SQLite 层、v4 Schema/投影、接口目录引擎、Single-Pass 提取器、混合搜索
│   ├── pipeline/         # 每日刷新、抓取、索引下载、公开导出、接口同步、质检门禁、下架 CLI
│   ├── crawlers/         # 6 大活跃上游抓取器
│   ├── identity/         # 规范化类型、指纹与 Semver 工具
│   └── parser/           # Skill 文档解析辅助模块
├── packages/cli/         # 零依赖 `npx skillplexity` CLI
├── skills/               # 官方发现 Skill（find-investment-skills）
├── web/                  # 零构建中英双语 SPA + robots.txt、sitemap.xml 与 llms.txt
├── data/demo/            # 轻量合成演示库（零 Key 本地运行与 CI）
├── tests/                # 单元测试、回归测试与部署冒烟测试
└── Dockerfile            # 极简 Node 24 容器镜像
```

</details>

---

## 文档导航

* **[HTTP API 与 Remote MCP 文档](./docs/api.md)** — 全量 REST 接口、`/api/interfaces`、11 大 Agent `/install` 与远端 `/mcp` 契约。
* **[系统架构与原理图](./docs/architecture.md)** — 系统全景、混合搜索流程、多维分类与访问门槛矩阵、跨平台版本归并。
* **[数据 Schema 规范（Clean-Slate v4）](./docs/data-schema.md)** — SQLite 核心表（`objects`、`object_versions`、`interfaces`、`object_version_interfaces`）、不变量与 `distillSkillMd`。
* **[AI 模型与静态扫描规范](./docs/ai-pipeline-and-models.md)** — 离线 Single-Pass 1 MB 提取、Skill/接口向量嵌入与在线混合排序契约。
* **[每日增量管道](./docs/pipeline.md)** — 增量抓取、版本归并、接口双向 Rollup 与下架工具。
* **[部署与运维指南](./docs/deployment.md)** — 本地启动、Docker 容器自部署与定时刷新说明。
* **[Skill Lab API 规范](./docs/skill-lab-api.md)** — 面向 Agent 的发现与授权确认本地安装设计规范。

---

## 开源协议、版权归属与内容下架

* **代码协议**：[MIT License](./LICENSE)。
* **第三方归属**：目录元数据均直接链接回原作者与上游平台并遵循原协议，不对外分发第三方代码包；详见 [NOTICE.md](./NOTICE.md)。
* **作者下架 / Opt-Out**：请参阅 [DATA_POLICY.md](./DATA_POLICY.md) 或提交 [Content Removal Request](https://github.com/tonyyong/skillplexity/issues/new?template=content-removal.yml)。
