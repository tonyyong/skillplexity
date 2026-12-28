# Skillplexity

[English](./README.md) | **简体中文**

[![Live Catalog](https://img.shields.io/badge/Live-skillplexity.com-e0623a?style=flat-square)](https://skillplexity.com)
[![Curated Skills](https://img.shields.io/badge/Skills-10%2C000%2B-3fb950?style=flat-square)](https://skillplexity.com)
[![Remote MCP](https://img.shields.io/badge/MCP-skillplexity.com%2Fmcp-58a6ff?style=flat-square)](https://skillplexity.com/#/connect)
[![Platforms](https://img.shields.io/badge/Crawlers-6%20active%20(7%20platforms)-a371f7?style=flat-square)](https://skillplexity.com)
[![Languages](https://img.shields.io/badge/Languages-6-2dd4bf?style=flat-square)](https://skillplexity.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-d29922?style=flat-square)](./LICENSE)

**面向投资与金融研究领域的开源 Investor Skill Library、投资数据接口库（Investor Data Interfaces）与 AI Agent 搜索引擎。**

**10,000+ 精选投资 Skill** · **880+ 源站核验金融数据接口** · **6 大活跃抓取源（覆盖 7 平台）** · **6 语言跨语种发现** · **每日自动增量更新** · 在线体验：**[skillplexity.com](https://skillplexity.com)** · 投资数据接口：**[skillplexity.com/#/interfaces](https://skillplexity.com/#/interfaces)** · 接入指南：**[skillplexity.com/#/connect](https://skillplexity.com/#/connect)**

![Skillplexity — Investor Skill Library](./docs/assets/homepage.png)

---

## 30 秒接入你的 AI Agent

无需 API Key，无需本地部署服务器，直接接入 **Codex**、**Claude Code**、**Antigravity**、**Pi**、**Cursor**、**Windsurf** 或任意支持 MCP 的 Agent。

### 1. 一键安装官方发现 Skill（推荐）

将 [`find-investment-skills`](./skills/find-investment-skills/SKILL.md) 安装到你的 Agent 中。`npx skills` 会自动识别本机已安装的 Agent（支持 Codex、Claude Code、Antigravity、Cursor、Windsurf、Pi、OpenClaw 等 20+ 客户端），无需手动适配：

```bash
npx skills add tonyyong/skillplexity --skill find-investment-skills
```

安装完成后，可以直接这样对你的 Agent 说：
* *“帮我找一个免费、不需要付费 API Key 的对冲基金 13F 持仓或 SEC Form 4 内部人买入追踪 Skill，核验上游来源后再问我是否安装。”*
* *“在 Skillplexity 上搜索财报电话会纪要与业绩指引分析 Skill，对比它们需要的 API Key 并给出前 3 名推荐。”*
* *“找几个异动期权流（unusual options flow）或 Polymarket 预测市场套利 Skill，列出它们的访问限制与开源协议，安装前先问我。”*

### 2. 直连远端 Remote MCP（`https://skillplexity.com/mcp`）

只读 Streamable HTTP MCP 服务端点，提供 `search_skills`（精简初筛 JSON）、`inspect_skills`（基于 `skill-card@1` 实时动态投影的单通道四段式 Mini Skill Card Markdown）与 `search_interfaces`（支持中英文按目的、市场、数据集或名称检索 880+ 已验证金融数据 API/SDK/MCP，可选 `accessTier` 过滤并返回关联 Skill）三个工具，开箱即用：

```bash
# Claude Code（一行命令接入）
claude mcp add --transport http skillplexity https://skillplexity.com/mcp

# Codex CLI（一行命令接入）
codex mcp add skillplexity --url https://skillplexity.com/mcp
```

**Cursor**（`.cursor/mcp.json`）、**Windsurf**（`~/.codeium/windsurf/mcp_config.json`）或 **Antigravity**（`~/.gemini/config/mcp_config.json`）配置：

```json
{
  "mcpServers": {
    "skillplexity": {
      "url": "https://skillplexity.com/mcp"
    }
  }
}
```

**Gemini CLI**（`~/.gemini/settings.json`）使用 `httpUrl` 并建议配置 `"trust": true`（Skillplexity 的三个 MCP 工具均为严格只读；注意不要在 `--approval-mode plan` 下运行，Gemini CLI 的 Plan Mode 目前会隐藏 MCP 工具）：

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

**OpenCode** 配置：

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

### 3. 命令行工具（`npx skillplexity`）

直接在终端中搜索目录、查看所需环境变量与各平台原生安装命令（源码位于 [`packages/cli`](./packages/cli)）：

```bash
npx skillplexity search "US options volatility" --access-tier free
npx skillplexity info obj:02647b4accaf8859
```

### 4. 直接调用 REST API

```bash
# 搜索可信投资 Skill
curl -fsSG https://skillplexity.com/api/objects/search \
  --data-urlencode "q=hedge fund 13F institutional holdings" \
  --data "market=US&accessTier=free&limit=5"

# 解析可验证的上游安装命令（支持 11 个 Agent：codex, claude-code, gemini-cli, openclaw, antigravity, cursor, windsurf, opencode, github-copilot, hermes-agent, pi）
curl -fsSG "https://skillplexity.com/api/objects/<objectId>/install?agent=codex"

# 检索已验证上游投资数据接口（REST + MCP search_interfaces）
curl -fsSG https://skillplexity.com/api/interfaces \
  --data-urlencode "q=免费 A股 财报" \
  --data "accessTier=free&limit=5"
```

---

## 为什么做 Skillplexity？

AI Agent 正在深刻改变个人投资者、研究员与量化开发者的投研方式——从美股 SEC / 日本 EDINET / 韩国 DART 财报解读、多因子选股，到宏观跟踪、期权波动率分析、大宗商品与链上监控，GitHub、SkillHub、ClawHub、AgentSkill.sh、ModelScope、Skills.sh 等平台已经涌现出成千上万个可复用的 **AI Agent Skill**。

**但真正想找到好用的投资 Skill，痛点非常明显：**
* 优质 Skill 分散在各个平台，存在大量重复镜像与混乱的版本号；
* 通用目录里混杂着大量非投资类编程工具、空泛的营销介绍，以及缺少核心脚本或数据的空壳包；
* 缺乏投资者真正关心的筛选维度：*覆盖哪个市场？什么资产类别？是数据工具还是投资方法论？开箱即用、需要免费 API Key，还是受限于付费订阅/商业接口？*

**我们的目标**是打造一个完全开放、零门槛的 **Investor Skill Library**，让每位投资者与 Agent 开发者都能在几秒内找到可靠、可用的投资 Skill，清晰对比跨平台版本并一键核验安装；同时也为未来的自动化评估框架、MCP 服务和投研 Agent 工作流提供干净、结构化的底座。

---

## 核心功能一览

* **10,000+ 精选可信投资 Skill**：每日自动从 6 大活跃抓取源（GitHub、SkillHub、ClawHub、AgentSkill.sh、ModelScope、Skills.sh；含历史 SkillsMP 共 7 个已索引平台）并行增量更新，自动剔除非投资噪声、空壳与不可用占位包。
* **7 大投资维度精准筛选**：
  * **Skill 类型**（`executionMode`）：`自带脚本` · `外接工具配置` · `纯分析框架`
  * **市场**：`A股 (CN_A)` · `港股 (HK)` · `美股 (US)` · `日股 (JP)` · `欧股 (EU)` · `英股 (UK)` · `加股 (CA)` · `全球 (Global)`
  * **资产类别**：`股票` · `基金 / ETF` · `REITs` · `债券` · `期权` · `期货` · `大宗商品` · `加密货币` · `外汇` · `宏观`
  * **投资理念**：`价值投资` · `成长投资` · `指数化` · `量化投资` · `套利` · `择时` · `技术图表` · `信息驱动` · `另类投资` · `中性`
  * **使用门槛**：`免费`（免 Key 开箱即用）· `需免费 Key`（需免费 API Key）· `免费+增值`（含免费额度 + 付费升级）· `需付费 API`（需付费 API/订阅）
  * **语言**：`English` · `中文` · `Español` · `Français` · `日本語` · `한국어` · `其他`
  * **更新时间**：`24 小时内` · `7 天内` · `30 天内` · `近 3 个月`
* **6 语言高精度混合搜索（中 / 英 / 日 / 韩 / 西 / 法）**：同时理解跨语种金融语义与精确 API/代码标识符，并自动拦截跨资产类别的无关噪声；Web 端提供完整中英双语界面并按浏览器语言自动适配。
* **按来源透明展示原生安装命令**：每个 Skill 详情页直接按上游平台展示原生 CLI 安装命令（GitHub `npx skills add`、ClawHub `openclaw skills install` / `npx -y clawhub@latest install`、SkillHub `skillhub install`、ModelScope `modelscope skills add`）及多镜像切换标签，把安装器选择权交还给用户；SkillHub 的 `clawhub_<handle>` / `<handle>` 同源别名会自动合并为单一来源，多个发布者共用同一 SkillHub slug 时会在卡片与 CLI 中降级为仅链接模式（不再生成有歧义的纯 slug 安装命令）。同时保留 `/api/objects/:objectId/install` 供自动化 Agent 核验调用。
* **安装前 Skill 卡片、风险提示与主文档预览**：每个详情页默认展示四段式 **Skill 卡片**（核心能力、信任与安全、运行要求与凭据、快速上手），由全包与单调升级的去噪前（pre-strip）多归档静态安全扫描支撑（`suspicious` 与 `stub_or_mock` 在公开搜索、浏览与总量统计中硬隐藏，仅允许按 ID 直查并展示显著风险横幅且对 `suspicious` 禁用安装命令复制），并对纯文档技能区分附属文件清单与实际文本审查覆盖范围，同时可一键切换到 **`SKILL.md`** 标签页预览主入口文档与目录结构。
* **跨平台去重与版本追踪**：将同一 Skill 在不同平台的镜像与新旧版本归并成单一对象，完整保留版本脉络与原作者归属。
* **详情页一键报错与结构化访问日志**：每个 Skill 详情页内置中英双语**「反馈问题」**面板（覆盖失效链接、安装报错、元数据/使用门槛误差与作者下架申请）并自动预填 GitHub Issue；服务端同时提供零数据库、隐私脱敏的结构化 JSON 访问日志（全覆盖 Web、CLI、REST 与 MCP）。

---

## 本地运行与自部署

需要 **Node.js 24+**。

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

打开 `http://localhost:3000/` 即可体验——项目自带轻量演示库，零 API 密钥即可体验浏览、7 维筛选、接入指南与详情查看。

拉取完整 10,000+ 条公开元数据索引库，或启用语义混合搜索：

```bash
cp .env.example .env
npm run download-db   # 下载最新公开的 Metadata-only 索引库快照
npm run dev
```

运行本地测试与代码检查：

```bash
npm test
npm run typecheck
npm run lint
npm run audit
npm run audit-db          # 全库 SQLite 数据一致性门禁
npm run bench:search      # 搜索质量与延迟回归基准（FTS5 或混合检索）
npm run test:corpus       # 真实库分层 REST + MCP + CLI 回归矩阵
npm run test:e2e          # 无头 Chrome 浏览器 E2E 巡检（桌面 + 手机，中英双语）
```

---

## 技术架构简介

供希望二次开发或自部署的开发者参考：

* **极简轻量内核**：基于 Node 24 原生 `node:sqlite` 与 Hono 构建，生产运行时仅 4 个依赖（`hono`、`fflate`、`tsx`、`@modelcontextprotocol/sdk`）+ 零构建依赖的原生前端 SPA。
* **两阶段混合搜索与防刷护栏**：服务零冷启动阻塞，首次命中配额的搜索按需单飞预热轻量 768 维语义索引（基于 B-tree keyset 扫描与 `idx_v4_versions_search_lean` 覆盖索引，完全绕过主表大文本溢出页），并与 SQLite FTS5 BM25（支持中文双字短语与短缩写/代码）及实体命中进行 RRF 融合（含首窗保护槽位）；Stage 2 仅对 50 条候选窗口按需批量加载 `expected_input`、`capabilities`、`limitations`、`SKILL.md` 提炼摘要、查询锚定原文 KWIC 证据（带不可信文本隔离）与可安装状态（`rankScore` 叠加对称 `queryLanguageBoost`、单调 `githubStarsBoost`、质量/可安装惩罚、意图感知服务与同名技能家族多样性控制及分页锁保护，并支持 `nearMatches` 拒答；SQLite FTS5 同时作为离线兜底），内置页深与并发预算护栏，兼顾低冷启动、高精度与稳定性。
* **自动化并行增量管道**：每日并行完成 6 源增量发现、跨平台版本归并（含结构化镜像来源降权）、Single-Pass 1 MB 结构化提取、零 LLM 版本化静态事实回补、增量分批落盘与变更日报生成。

### 仓库目录结构

```text
skillplexity/
├── config/               # 运行时审计配置
├── docs/                 # 架构图、数据 Schema、AI 规范、管道文档、HTTP API 与部署文档
├── src/
│   ├── server/           # Hono HTTP 服务、Skill Lab REST API、远端 MCP (/mcp)、限流与日志
│   ├── core/             # SQLite 层、Clean-Slate v4 Schema/投影、Single-Pass 1 MB 提取、混合搜索、Gemini 客户端、版本归并
│   ├── pipeline/         # 每日增量刷新（v4）、并行抓取、索引下载、源修复、4 层验库、下架 CLI
│   ├── crawlers/         # 6 大活跃上游抓取器与 >20MB 子目录回退
│   ├── identity/         # 规范化类型、指纹与 Semver 工具
│   └── parser/           # Skill 文档解析辅助模块
├── packages/cli/         # 零依赖 `npx skillplexity` CLI（`search` 与 `info`）
├── skills/               # 官方发现 Skill（find-investment-skills）
├── data/curation/        # 6 语言本体相关性种子词、屏蔽词与发现查询词
├── web/                  # 原生零构建 SPA（投资 Skill 库、接入指南、详情页、每日更新）
├── data/demo/            # 轻量合成演示库（零 Key 本地启动与 CI）
├── tests/                # 单元测试、回归测试与部署冒烟测试
└── Dockerfile            # 极简 Node 24 容器镜像
```

---

## 文档导航

* **[系统架构与原理图](./docs/architecture.md)** — 系统全景、混合搜索流程、多维分类与访问门槛矩阵、跨平台版本归并及数据 Schema。
* **[AI 模型与静态扫描输入输出规范](./docs/ai-pipeline-and-models.md)** — 全量 ZIP 静态扫描器与全部 4 处活跃离线/在线模型调用（Single-Pass 大模型、文档 Embedding、查询 Embedding、Decision API，以及在线 0-LLM 卡片投影）的完整输入输出契约。
* **[数据 Schema 规范（Clean-Slate v4）](./docs/data-schema.md)** — SQLite 核心表、字段长度上限、下载/安装/Star 与上游时间戳口径、MECE 分类体系与 `distillSkillMd` 算法说明。
* **[每日增量管道](./docs/pipeline.md)** — 增量抓取、临时库到生产库同步、结构化分类与下架工具。
* **[HTTP API 与 Remote MCP 文档](./docs/api.md)** — 全量 REST 接口、11 大 Agent 安装解析、远端 `/mcp` 工具及下游服务契约。
* **[Skill Lab API 规范](./docs/skill-lab-api.md)** — 面向 Agent 的发现、来源核验、本地安装与 MCP 接入设计规范。
* **[部署与运维指南](./docs/deployment.md)** — 本地启动、Docker 容器自部署、反向代理最佳实践及定时刷新说明。

---

## 开源协议、第三方归属与内容下架

* **代码协议**：本项目源代码、数据库 Schema、分类体系与文档采用 **[MIT License](./LICENSE)** 开源。
* **第三方 Skill 版权声明**：本项目作为发现索引与元数据目录，每条记录均直接链接回原作者与上游平台；所有第三方 Skill 内容版权归原作者及上游协议所有，本项目不对外分发第三方代码包。详见 **[NOTICE.md](./NOTICE.md)**。
* **作者下架 / Opt-Out**：如您是 Skill 原作者或权利人，希望将您的 Skill 从 Skillplexity 移除并永久禁止后续抓取，请参阅 **[DATA_POLICY.md](./DATA_POLICY.md)** 或直接提交 **[Content Removal Request](https://github.com/tonyyong/skillplexity/issues/new?template=content-removal.yml)**。
