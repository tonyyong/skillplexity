const API = "";
const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");

const fmt = (n) => {
  n = +n || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
};

const esc = (s) => {
  const raw = s === null || s === undefined || typeof s === "object" || typeof s === "symbol" ? "" : String(s);
  return raw.replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[m]));
};

const safeUrl = (u) => (/^https?:\/\//i.test(String(u ?? "")) ? String(u) : null);

const srcClass = (p) =>
  ({
    skillhub: "b-skillhub",
    clawhub: "b-clawhub",
    github: "b-github",
    skillsmp: "b-skillsmp",
    modelscope: "b-modelscope",
    skillssh: "b-skillssh",
    agentskill: "b-agentskill",
  }[p] || "");

const go = (h) => {
  location.hash = h;
};

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
  }
}

async function getJSON(url) {
  try {
    const r = await fetch(url, { headers: { "X-Skillplexity-Channel": "web" } });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

function trackEvent(event, fields = {}) {
  try {
    const payload = JSON.stringify({ event, ...fields });
    void fetch(`${API}/api/events`, {
      method: "POST",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        "X-Skillplexity-Channel": "web",
      },
      body: payload,
    }).catch(() => undefined);
  } catch {
  }
}

function fmtDate(d) {
  if (!d) return "—";
  try {
    return new Date(d).toISOString().slice(0, 10);
  } catch {
    return "—";
  }
}

function md(text) {
  if (!text) return "";
  const lines = esc(text).replace(/\r\n?/g, "\n").split("\n");
  let html = "";
  let inCode = false;
  const listStack = [];
  let inTable = false;
  let inQuote = false;
  let tableRows = [];

  const closeListsTo = (targetDepth) => {
    while (listStack.length > targetDepth) {
      const top = listStack.pop();
      html += `</${top.tag}>`;
      if (listStack.length > 0) html += "</li>";
    }
  };
  const closeLists = () => closeListsTo(0);
  const closeQuote = () => {
    if (inQuote) {
      html += "</blockquote>";
      inQuote = false;
    }
  };
  const inline = (s) => {
    const codeTokens = [];
    const linkTokens = [];
    const formatText = (str) =>
      str
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\\([*_])/g, "$1");
    const withoutCode = s.replace(/`([^`]+)`/g, (_m, code) => {
      const idx = codeTokens.push(`<code>${code}</code>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    const withoutLinks = withoutCode.replace(
      /\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
      (_m, label, href) => {
        const idx = linkTokens.push(
          `<a href="${href}" target="_blank" rel="noopener noreferrer">${formatText(label)}</a>`,
        ) - 1;
        return `\u0000LINK${idx}\u0000`;
      },
    );
    return formatText(withoutLinks)
      .replace(/\u0000LINK(\d+)\u0000/g, (_m, idx) => linkTokens[Number(idx)] ?? "")
      .replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] ?? "");
  };
  const closeTable = () => {
    if (!inTable) return;
    inTable = false;
    html +=
      "<table>" +
      tableRows
        .map(
          (row) =>
            "<tr>" +
            row.cells
              .map((c) => `<${row.header ? "th" : "td"}>${inline(c)}</${row.header ? "th" : "td"}>`)
              .join("") +
            "</tr>",
        )
        .join("") +
      "</table>";
    tableRows = [];
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (line.startsWith("```")) {
      closeLists();
      closeTable();
      closeQuote();
      if (inCode) {
        html += "</code></pre>";
        inCode = false;
      } else {
        html += "<pre><code>";
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      html += line + "\n";
      continue;
    }
    if (/^###\s+/.test(line)) {
      closeLists();
      closeTable();
      closeQuote();
      html += `<h3>${inline(line.replace(/^###\s+/, ""))}</h3>`;
      continue;
    }
    if (/^##\s+/.test(line)) {
      closeLists();
      closeTable();
      closeQuote();
      html += `<h2>${inline(line.replace(/^##\s+/, ""))}</h2>`;
      continue;
    }
    if (/^#\s+/.test(line)) {
      closeLists();
      closeTable();
      closeQuote();
      html += `<h1>${inline(line.replace(/^#\s+/, ""))}</h1>`;
      continue;
    }
    if (/^---+\s*$/.test(line) || /^\*\*\*+\s*$/.test(line)) {
      closeLists();
      closeTable();
      closeQuote();
      html += "<hr>";
      continue;
    }
    const listMatch = line.match(/^([ \t]*)([-*]|\d+\.)\s+(.*)$/);
    if (listMatch) {
      closeTable();
      closeQuote();
      const indent = listMatch[1].replace(/\t/g, "  ").length;
      const tag = listMatch[2].endsWith(".") ? "ol" : "ul";
      const content = listMatch[3];
      while (listStack.length > 0 && indent < listStack[listStack.length - 1].indent) {
        const top = listStack.pop();
        html += `</${top.tag}>`;
        if (listStack.length > 0) html += "</li>";
      }
      if (listStack.length === 0) {
        html += `<${tag}>`;
        listStack.push({ tag, indent });
      } else if (indent > listStack[listStack.length - 1].indent) {
        if (html.endsWith("</li>")) html = html.slice(0, -5);
        else html += "<li>";
        html += `<${tag}>`;
        listStack.push({ tag, indent });
      } else if (listStack[listStack.length - 1].tag !== tag) {
        const top = listStack.pop();
        html += `</${top.tag}><${tag}>`;
        listStack.push({ tag, indent });
      }
      html += `<li>${inline(content)}</li>`;
      continue;
    }
    if (/^&gt;\s?/.test(line)) {
      closeLists();
      closeTable();
      if (!inQuote) {
        html += "<blockquote>";
        inQuote = true;
      }
      html += `<p>${inline(line.replace(/^&gt;\s?/, ""))}</p>`;
      continue;
    }
    if (/^\|/.test(line)) {
      if (inTable && /^\|[\s:|-]+\|?$/.test(line)) {
        if (tableRows.length === 1 && !tableRows[0].header) tableRows[0].header = true;
        continue;
      }
      inTable = true;
      tableRows.push({
        cells: line
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim()),
        header: false,
      });
      continue;
    }
    if (line.trim() === "") {
      closeLists();
      closeTable();
      closeQuote();
      continue;
    }
    closeLists();
    closeTable();
    closeQuote();
    html += `<p>${inline(line)}</p>`;
  }
  if (inCode) html += "</code></pre>";
  closeLists();
  closeTable();
  closeQuote();
  return html;
}

const SUPPORTED_CATALOG_LANGS = new Set(["en", "zh", "es", "fr", "ja", "ko"]);

const EN_DICT = {
  langToggleLabel: "EN",
  langToggleTitle: "Switch to Chinese",
  mobileFiltersBtn: "Filters",
  mobileQuickBtn: "CLI / MCP",
  filteredLangNote: "{n} {lang} skills (of {total})",
  filteredMatchNote: "{n} matching skills (of {total})",
  title: "Skillplexity — Investor Skill Library",
  navLibrary: "Investor Skill Library",
  navInterfaces: "Investor Data Interfaces",
  navConnect: "Connect & Install",
  themeTitle: "Toggle theme",
  footerTagline: "Skillplexity — Open-Source Investor Skill Library",
  footerConnect: "Connect & Install",
  footerUpdates: "Daily Refresh",
  footerAttribution: "Attribution",
  footerRemoval: "Content Removal / Opt-Out",
  heroTitle: "Investor Skill Library",
  heroMetaSuffix: "open-source investment skills for AI agents · Updated daily",
  searchPlaceholder: "Search by investing task, indicator, strategy, or API…",
  searchBtn: "Search",
  clearSearch: "Clear search",
  tryLabel: "Try:",
  searchSamples: [
    "hedge fund 13F institutional holdings",
    "earnings call transcript & guidance analysis",
    "unusual options flow & implied volatility",
    "Polymarket prediction market arbitrage",
  ],
  quickSkill: "Skill",
  quickMcp: "MCP",
  quickGuide: "Guide →",
  copy: "Copy",
  copied: "Copied ✓",
  copyFailed: "Copy failed",
  copyPrompt: "Copy prompt",
  dailyReportLink: "Daily refresh report →",
  loadingSkills: "Loading skills…",
  searchUnavailable: "Search is unavailable. Is the API running?",
  noMatches: "No highly relevant investment skills found for ",
  nothingToShow: "Nothing to show.",
  skillsUnit: "skills",
  moreAvailable: " (more available)",
  endOfMatches: "End of relevant matches",
  firstPage: "« First",
  prevPage: "‹ Prev",
  nextPage: "Next ›",
  lastPage: "Last »",
  pageLabel: "Page",
  ofLabel: "of",
  pagesUnit: "",
  highLikelihoodZero: "0 high-likelihood matches for ",
  highLikelihoodMatch: "high-likelihood matches for ",
  backToLibrary: "‹ Back to Investor Skill Library",
  loadingSkill: "Loading skill…",
  skillNotFound: "Skill not found.",
  installPanelTitle: "Install",
  installNotes: {
    githubUniversal: "Auto-detects 20+ agents",
    githubUnpinned: "Mutable branch — review source first",
    skillhubNative: "Requires SkillHub CLI ↗",
    modelscopeNative: "Requires ModelScope CLI ↗",
  },
  installPinnedBadge: "pinned commit",
  installUnpinnedBadge: "branch ref",
  installNoCli: "No native CLI command is available for this version. Inspect and install from the upstream source links below.",
  installCopyDisabled: "Copy disabled due to detected security risk.",
  viewUpstream: "View upstream source ↗",
  openUpstream: "Open Upstream Source ↗",
  publisherLabel: "publisher",
  docTabCard: "Skill Card",
  packageFiles: "Package files",
  metadata: "Metadata",
  noMetadata: "No detailed metadata available.",
  sourcesTitle: "Sources",
  sourcesForVersion: "Sources for {ver}",
  noSources: "No upstream source links available for this version.",
  primaryNotBundled: "Primary skill document is not bundled in this index snapshot. Visit the upstream source link below.",
  primaryNotStored: "Primary skill document not stored locally. See the upstream source links below.",
  noFileTree: "No file tree.",
  readonlyTreeNote: "Only the primary document is previewed publicly; companion files are listed for structure only. Visit the upstream source link below to inspect full files.",
  versionLabel: "Version",
  sourcesUnit: "sources",
  downloadsUnit: "downloads",
  starsUnit: "stars",
  loading: "Loading…",
  snapshotLabel: "snapshot",
  quickInstallAria: "Quick install method",
  pageNumAria: "Page number",
  selectSourceAria: "Select upstream source",
  sortAria: "Sort skills",
  types: {
    "": "All skill types",
    runnable_script: "Bundled script",
    api_or_cli_guide: "External tool setup",
    methodology_guide: "Analysis framework only",
  },
  card: {
    title: "Pre-install Skill Card",
    s1: "1. Capability & Fit",
    s2: "2. Trust & Safety",
    s3: "3. Requirements & Credentials",
    s4: "4. Quick Start",
    type: "Type",
    dataInput: "Data input",
    scope: "Scope",
    philosophy: "Investment philosophy",
    dataSources: "Data sources",
    dataSourcesOffline: "Snapshot / reference sources (offline)",
    expectedInput: "Expected input",
    expectedOutput: "Expected output",
    capabilities: "Capabilities",
    limitations: "Limitations",
    security: "Security",
    securityAndReview: "Security & review",
    codeCheck: "Code check",
    review: "Review",
    sideEffects: "Side effects",
    caveats: "Caveats",
    access: "External API access",
    credentials: "Credentials",
    configEnv: "Configuration",
    externalDeps: "External dependencies",
    runtimes: "Script runtimes",
    packages: "Package dependencies",
    systemReqs: "System requirements",
    quickStart: "Quick start",
    required: "required",
    optional: "optional",
    scriptSingular: "script",
    scripts: "scripts",
    oneFile: "1 file",
    manyFiles: "{n} files",
    entryDocOnly: "{entry} only",
    entryDocWithOneCompanion: "{entry} + 1 file",
    entryDocWithCompanions: "{entry} + {n} files",
    manifestYes: "with manifest",
    manifestNo: "no manifest",
    noneRequired: "None required",
    credsNonFreeStaticMissing: "No credential env var named statically — verify provider key/account requirements",
    moreCount: "(+{n} more)",
    liveTradingBanner: "WARNING — LIVE TRADING CAPABILITY: This skill documents or executes live brokerage/exchange orders (live_broker_order). Verify credentials and safety controls before use.",
    suspiciousBanner: "Security warning: Static scan or review detected suspicious risk signals. Hidden from search listings; one-click install copy is disabled.",
    stubBanner: "Stub / mock warning: Bundled scripts were classified as stub or mock code and hidden from search listings.",
    mismatchBanner: "Doc/code mismatch: Bundled files or scripts differ materially from SKILL.md claims. Review upstream source before installing.",
    dataInputs: {
      built_in_fetcher: "fetches live data directly",
      built_in_fetcher_api: "live data via external API/CLI",
      built_in_fetcher_host: "live data via host tools",
      requires_user_data: "uses user-supplied files/data",
      hybrid: "fetches live data + uses user input",
      not_applicable: "methodology / no fixed data flow",
      none: "offline / conceptual",
    },
    securityStatuses: {
      clean: "Clean",
      suspicious: "Suspicious",
      suspiciousDefault: "security risk signals detected",
      uninspected: "Uninspected",
      uninspectedScriptsCap: "bundled scripts exceeded review cap or not AI-reviewed — audit code before running",
      uninspectedPreStrip: "archive pre-scan or upstream fetch incomplete — audit before running",
      uninspectedUnfetchedScripts: "package archive not fetched locally — scripts not AI-reviewed",
      uninspectedUnfetchedDocs: "companion files not fetched — only {entry} reviewed",
      uninspectedOversizedDocsWithScripts: "oversized companion doc skipped (bundled scripts reviewed)",
      uninspectedOversizedDocs: "oversized companion doc exceeded extraction cap",
    },
    implQualities: {
      code_implementation: "code matches docs",
      doc_code_mismatch: "Doc/code mismatch",
      stub_or_mock: "Stub/mock code",
      no_code: "no bundled scripts",
      uninspected: "uninspected code",
    },
    reviewTemplates: {
      staticAndAiTag: "(static + AI, not executed)",
      fullPackage: "full package",
      docOnlyEntry: "{entry} reviewed",
      docOnlyFull: "{entry} + all companion docs reviewed",
      docOnlyTextOnly: "{entry} + text docs reviewed (non-doc or sampled files skipped)",
      docOnlyNotText: "{entry} reviewed (non-doc assets skipped)",
      docOnlyPartial: "{entry} + partial docs (oversized/sampled)",
      docOnlyUnfetched: "{entry} only (companions not fetched)",
    },
    mutationScopes: {
      read_only: "Read-only",
      local_write: "Writes local files",
      external_mutation: "External API/webhook writes",
      unverified: "Unverified",
    },
    liveTradings: {
      none: "no live trading",
      paper_or_backtest: "paper/backtest only",
      live_broker_order: "live broker/exchange orders",
      unverified: "live trading unverified",
    },
    sideEffectsUnverified: "Unverified (scripts not fully inspected)",
    sideEffectsUnverifiedDoc: "Unverified (not fully inspected)",
    warningLabels: {
      no_manifest_with_third_party_imports: "imports third-party packages without requirements.txt/package.json (install manually)",
      mirror_missing_scripts: "upstream mirror differs from indexed primary version",
      oversized_or_unextracted_scripts: "contains oversized or unextracted scripts",
      oversized_or_unextracted_docs: "contains oversized or unextracted companion docs",
      incomplete_pre_strip_inspection: "bounded pre-strip archive scan or upstream fetch was incomplete",
      invalid_frontmatter_yaml: "SKILL.md YAML frontmatter has syntax issues (e.g. unquoted ': ') that may fail strict installers",
      vendored_unused_broker_code: "bundles vendored library with broker adapters not imported by the skill entrypoint",
      pinned_hash_requirements_risk: "requirements use hash pinning",
      references_hardcoded_local_path: "references hardcoded local file path",
      self_installs_packages_at_runtime: "auto-installs Python packages at runtime via pip",
      secondary_version_uninspected: "secondary version not AI-reviewed",
    },
  },
  markets: {
    "": "Any market",
    CN_A: "CN_A",
    HK: "HK",
    US: "US",
    JP: "JP",
    EU: "EU",
    UK: "UK",
    CA: "CA",
    GLOBAL: "Global",
    OTHER: "Other Market",
  },
  assets: {
    "": "Any asset class",
    stock: "Stock",
    fund_etf: "Fund / ETF",
    reit: "REIT",
    bond: "Bond",
    option: "Option",
    futures: "Futures",
    commodity: "Commodity",
    crypto: "Crypto",
    fx: "FX",
    macro: "Macro",
  },
  investmentPhilosophies: {
    "": "Any investment philosophy",
    value: "Value",
    growth: "Growth",
    indexing: "Indexing",
    quantitative: "Quantitative",
    arbitrage: "Arbitrage",
    "market-timing": "Timing",
    charting: "Charting",
    information: "Info-driven",
    alternatives: "Alternatives",
    Neutral: "Neutral",
  },
  accessTiers: {
    "": "Any access tier",
    free: "Free",
    free_with_key: "Free with Key",
    freemium: "Freemium",
    paid: "Paid API",
  },
  languages: {
    "": "Any language",
    en: "English",
    zh: "Chinese",
    es: "Spanish",
    fr: "French",
    ja: "Japanese",
    ko: "Korean",
    other: "Other",
  },
  updated: {
    "": "Any updated",
    "1d": "Last 24 hours",
    "7d": "Last 7 days",
    "30d": "Last 30 days",
    "90d": "Past 3 months",
  },
  sortOptions: {
    downloads: "Sort: Popular",
    recent: "Sort: Recently updated",
  },
  connect: {
    eyebrow: "Turn Any AI Agent Into an Investment Research Powerhouse",
    title: "Connect Skillplexity in 30 Seconds",
    subtitle: "Give Codex, Claude Code, Cursor, Antigravity, or any MCP agent instant access to 10,000+ code-audited investment skills and 880+ source-verified financial data interfaces -- free, read-only, zero API keys required.",
    valuePillars: [
      [
        "10,000+ Audited Investment Skills",
        "Equities, ETFs, SEC 13F, options, macro, and crypto workflows -- statically scanned for API keys, script safety, and doc-vs-code drift.",
      ],
      [
        "880+ Verified Financial Data Interfaces",
        "Source-verified APIs, SDKs, MCP servers & portals with free/key/paid tiers, live-probe status, and linked skills.",
      ],
      [
        "Zero-Setup Read-Only Remote MCP",
        "Connect one URL with no local server, no Docker, and no credentials. Inspect exact requirements before installing anything.",
      ],
    ],
    mcpStep: "Step 1 \u00b7 Recommended",
    mcpTitle: "Connect Remote MCP",
    mcpBadge: "Zero local setup",
    mcpDesc: "Plug Skillplexity directly into your AI agent via one read-only Streamable HTTP endpoint. Your agent can immediately search investment skills, pre-check safety & API keys, and discover verified financial data APIs.",
    mcpNotes: {
      "claude-code": "Run once in your terminal. Works immediately with zero local server setup.",
      codex: "Registers the streamable HTTP endpoint in your Codex MCP config.",
      json: "Add to .cursor/mcp.json (Cursor), ~/.codeium/windsurf/mcp_config.json (Windsurf), or ~/.gemini/config/mcp_config.json (Antigravity).",
      "gemini-cli": "Add to ~/.gemini/settings.json (with trust: true) and run outside --approval-mode plan.",
      opencode: "Add to opencode.json (OpenCode v2 uses mcp.servers; v1 places entries directly under mcp).",
    },
    toolSearchDesc: "Find the right investment skill by goal across 6 languages. Returns compact triage cards with execution mode, data input, access tier, markets, data providers, and safety warnings.",
    toolGetDesc: "Batch-inspect 1-10 skills before installing. Returns a 4-section Mini Skill Card with expected I/O, security review, required env vars, and exact upstream install commands.",
    toolInterfacesDesc: "Discover verified financial APIs, SDKs, MCP servers & portals by purpose, market, or dataset (EN/ZH, optional accessTier filter), with free/paid limits, docs links, and linked skills.",
    promptsStep: "Recommended Prompts",
    promptsTitle: "Try Asking Your Agent Right Away",
    promptsDesc: "Once connected, ask your agent in plain English or Chinese -- click any prompt below to copy:",
    starterPrompts: [
      [
        "Free Data APIs & Skills",
        "Find free, no-API-key data interfaces for US SEC 13F filings or China A-share financials, and show me the top verified skills that use them.",
      ],
      [
        "Smart Money \u00b7 13F & Form 4",
        "Find a free skill that tracks hedge fund 13F holdings or SEC Form 4 insider buying with no paid API key, and verify its upstream source before installing.",
      ],
      [
        "Earnings Intelligence",
        "Search Skillplexity for earnings call transcript and guidance analysis skills, compare their required API keys, and shortlist the top 3.",
      ],
      [
        "Options & Event-Driven",
        "Find skills for unusual options flow or Polymarket prediction market arbitrage, show their access constraints and licenses, and ask before installing.",
      ],
    ],
    skillStep: "Option 2 \u00b7 Standalone Agent Skill",
    skillTitle: "Install the Discovery Skill",
    skillBadge: "Works with 20+ agents",
    skillDesc: "Prefer a local workflow or using an agent without MCP? Install find-investment-skills once via npx skills -- it auto-detects Codex, Claude Code, Antigravity, Cursor, Windsurf, Pi, OpenClaw, and 20+ agents with built-in pre-install safety gates.",
    skillNote: "Requires Node.js (npx). Works alongside Remote MCP or via the Skillplexity CLI / REST API.",
    restStep: "Option 3 \u00b7 Scripts, Pipelines & Evals",
    restTitle: "Direct REST API",
    restLink: "Full API Reference \u2192",
    restDesc: "Query both the 10,000+ skill library and the 880+ financial data interface catalog directly from scripts, research pipelines, or evaluation harnesses.",
    trustEyebrow: "Trust & Transparency",
    trustTitle: "Built for Safe, Auditable Agent Discovery",
    trustCards: [
      [
        "Code-Inspected Skills",
        "Packages are statically scanned (with AI review where available) for API keys, env vars, and script dependencies, surfacing uninspected or doc-code mismatch caveats upfront.",
      ],
      [
        "Source-Verified Data Interfaces",
        "Upstream financial APIs, SDKs, and MCPs are verified against official docs and live reachability probes with transparent free/key/paid tiers.",
      ],
      [
        "Verified Publishers & Refs",
        "Install handoffs verify the upstream publisher and surface exact version or ref details (pinning commits or versions when resolved) before installation.",
      ],
      [
        "Clear API & Cost Labels",
        "Skillplexity is 100% free; every skill and interface labels upfront whether third-party data is free, free-with-key, freemium, or paid.",
      ],
    ],
  },
  linkedInterfacesTitle: "Verified Data Interfaces",
  interfaces: {
    title: "Investor Data Interfaces",
    subtitleSuffix: "verified upstream APIs, SDKs, MCP servers & data portals for investing",
    searchPlaceholder: "Search by purpose, market, dataset, or name (e.g. free SEC 13F, A-share financials, akshare)\u2026",
    samples: [
      "free US SEC 13F",
      "A-share financials",
      "macro FRED",
      "crypto DeFi TVL",
    ],
    unit: "interfaces",
    loading: "Loading data interfaces\u2026",
    empty: "No matching data interfaces found.",
    skillsLinked: "{n} skills",
    docsLink: "Official Docs \u2197",
    detailsBtn: "Details",
    hideBtn: "Hide",
    limitsLabel: "Access & Limits",
    envVarsLabel: "Env Vars",
    packagesLabel: "Packages",
    hostsLabel: "Hosts",
    topSkillsLabel: "Linked Skills",
    noLinkedSkills: "No linked skills yet (curated from open financial interface registries)",
    focusedMeta: "Showing 1 verified interface",
    showAllBtn: "View all interfaces \u2192",
    allKinds: "Any kind",
    allVerification: "Any status",
    kinds: {
      rest_api: "REST API",
      graphql_api: "GraphQL API",
      websocket: "WebSocket",
      bulk_download: "Bulk Download",
      web_portal: "Web Portal",
      sdk_wrapper: "SDK Wrapper",
      mcp_server: "MCP Server",
      search_api: "Search API",
    },
    authTypes: {
      none: "No auth",
      user_agent_header: "User-Agent header",
      api_key: "API key",
      oauth_or_wallet: "OAuth / Wallet",
      web_session: "Login / Cookie",
      points_token: "Points token",
    },
    verificationStatuses: {
      l3_live_verified: "L3 Live Verified",
      l2_endpoint_reachable: "L2 Reachable",
      l1_docs_reachable: "L1 Docs OK",
      l0_unreachable: "L0 Unreachable",
      deprecated: "Deprecated",
    },
    sideEffects: {
      order_execution: "Order execution",
      account_mutation: "Account / On-chain write",
    },
  },
  metaKeys: {
    id: "ID",
    objectId: "Object ID",
    category: "Skill category",
    language: "Language",
    philosophy: "Investment philosophy",
    markets: "Markets",
    assetClasses: "Asset classes",
    accessTier: "Access tier",
    requiredKeys: "Env vars",
    version: "Version",
    totalSources: "Total sources",
    totalDownloads: "Total downloads",
    stars: "Stars",
    versions: "Versions",
    firstSeen: "First seen",
    lastUpdated: "Last updated",
  },
  sourceMetaKeys: {
    platform: "platform",
    url: "url",
    publisher: "publisher",
    repo: "repo",
    stars: "stars",
    forks: "forks",
    downloads: "downloads",
    license: "license",
    files: "files",
    lastSeen: "last seen",
  },
  fileUnavailable: "“{file}” is not available in local storage. Visit the upstream repository to view full source files.",
  fileLoadFailed: "Failed to load “{file}”.",
  safetyLabel: "safety",
  aiEvalLabel: "AI eval",
  report: {
    btn: "Report issue",
    title: "Report an issue with this skill",
    subtitle: "Pick the issue type below. We log the report category and open a pre-filled GitHub issue form:",
    categories: {
      broken_link: "Broken or 404 upstream link",
      install_error: "Install command does not work",
      wrong_metadata: "Wrong category, market, or language",
      access_tier: "Access tier or API key requirement mismatch",
      takedown: "Author takedown / opt-out request",
      other: "Other catalog issue",
    },
    openIssue: "Open pre-filled GitHub Issue ↗",
    cancel: "Cancel",
    recordedHint: "Issue category recorded. Opening pre-filled GitHub form in a new tab.",
    policyNote: "Prefer email for takedown requests? See DATA_POLICY.md.",
  },
  updates: {
    title: "Daily refresh report",
    loadingHistory: "Loading refresh history…",
    noReport: "No refresh report yet — it appears after the first scheduled refresh.",
    runHistory: "Run history",
    loadingReport: "Loading report…",
    unavailable: "Report unavailable.",
    archivedMeta: "{n} scheduled runs archived · newest first · click a row to inspect",
    liveCatalogDrift: "Live catalog: {live} visible skills ({delta} since last scheduled refresh via maintenance).",
    colRunAt: "run at (UTC)",
    colNet: "net",
    colCorpus: "corpus",
    colDelta: "changes",
    colStatus: "status",
    deployedLabel: "deployed",
    summaryLabel: "summary",
    evaluatedLabel: "evaluated",
    newCountLabel: "new",
    updatedCountLabel: "updated",
    removedCountLabel: "removed",
    reportPrefix: "Report — ",
    addedHeading: "Added",
    noneThisRun: "none this run",
    summaryOnlyNote: "Historical run archived as summary only.",
    autoGenerated: "Auto-generated by the daily incremental refresh pipeline.",
  },
};

function detectBrowserDefaults() {
  const savedUi = storageGet("ss-ui-lang");
  if (savedUi === "en" || savedUi === "zh") {
    return { uiLang: savedUi, catalogLang: savedUi };
  }
  const rawList =
    Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || "en"];
  for (const raw of rawList) {
    const code = String(raw || "").toLowerCase().split(/[-_]/)[0];
    if (code === "zh") return { uiLang: "zh", catalogLang: "zh" };
    if (SUPPORTED_CATALOG_LANGS.has(code)) return { uiLang: "en", catalogLang: code };
  }
  return { uiLang: "en", catalogLang: "en" };
}

const initialLocale = detectBrowserDefaults();
let uiLang = initialLocale.uiLang;
let zhDict = null;
let zhDictPromise = null;
let autoLanguageDefault = true;

function loadZhDict() {
  if (zhDict) return Promise.resolve(zhDict);
  if (!zhDictPromise) {
    zhDictPromise = getJSON(`${API}/i18n/zh.json?v=124`)
      .then((d) => {
        if (d && typeof d === "object") {
          zhDict = d;
          return d;
        }
        zhDictPromise = null;
        return null;
      })
      .catch(() => {
        zhDictPromise = null;
        return null;
      });
  }
  return zhDictPromise;
}

function L() {
  return uiLang === "zh" && zhDict ? zhDict : EN_DICT;
}

const savedLibSort = storageGet("ss-lib-sort");
const lib = {
  q: "",
  market: "",
  assetClass: "",
  executionMode: "",
  investmentPhilosophy: "",
  accessTier: "",
  language: initialLocale.catalogLang,
  updatedWithin: "",
  sort: savedLibSort === "recent" ? "recent" : "downloads",
  page: 1,
};

const LIB_SORT_KEYS = ["downloads", "recent"];
const LIB_MARKET_KEYS = ["", "CN_A", "HK", "US", "JP", "EU", "UK", "CA", "GLOBAL", "OTHER"];
const IFACE_KIND_KEYS = ["", "rest_api", "sdk_wrapper", "mcp_server", "web_portal", "websocket", "graphql_api", "bulk_download", "search_api"];
const IFACE_STATUS_KEYS = ["", "l3_live_verified", "l2_endpoint_reachable", "l1_docs_reachable", "l0_unreachable"];
const ifaceState = {
  q: "",
  accessTier: "",
  market: "",
  kind: "",
  verificationStatus: "",
  page: 1,
};
let ifaceRequest = 0;
const LIB_ASSET_KEYS = ["", "stock", "fund_etf", "reit", "bond", "option", "futures", "commodity", "crypto", "fx", "macro"];
const LIB_TYPE_KEYS = ["", "runnable_script", "api_or_cli_guide", "methodology_guide"];
const LIB_PHILOSOPHY_KEYS = ["", "value", "growth", "indexing", "quantitative", "arbitrage", "market-timing", "charting", "information", "alternatives", "Neutral"];
const LIB_ACCESS_TIER_KEYS = ["", "free", "free_with_key", "freemium", "paid"];
const LIB_LANGUAGE_KEYS = ["", "en", "zh", "es", "fr", "ja", "ko", "other"];
const LIB_UPDATED_KEYS = ["", "1d", "7d", "30d", "90d"];

const accessTierOf = (t) => {
  const explicit = t?.accessTier;
  if (explicit && EN_DICT.accessTiers[explicit]) return explicit;
  return "free";
};

const labelOf = (group, key) => L()[group]?.[key] ?? EN_DICT[group]?.[key] ?? key;

const objectHref = (id) => `#/object/${encodeURIComponent(id)}`;
const DISCOVERY_SKILL_CMD = "npx skills add tonyyong/skillplexity --skill find-investment-skills";
const QUICK_COMMANDS = {
  skill: DISCOVERY_SKILL_CMD,
  mcp: "claude mcp add --transport http skillplexity https://skillplexity.com/mcp",
};
const CONNECT_MCP_TABS = [
  [
    "claude-code",
    "Claude Code",
    "claude mcp add --transport http skillplexity https://skillplexity.com/mcp",
  ],
  [
    "codex",
    "Codex",
    "codex mcp add skillplexity --url https://skillplexity.com/mcp",
  ],
  [
    "json",
    "Cursor / Windsurf / Antigravity",
    JSON.stringify(
      {
        mcpServers: {
          skillplexity: {
            url: "https://skillplexity.com/mcp",
          },
        },
      },
      null,
      2,
    ),
  ],
  [
    "gemini-cli",
    "Gemini CLI",
    JSON.stringify(
      {
        mcpServers: {
          skillplexity: {
            httpUrl: "https://skillplexity.com/mcp",
            trust: true,
          },
        },
      },
      null,
      2,
    ),
  ],
  [
    "opencode",
    "OpenCode",
    JSON.stringify(
      {
        mcp: {
          servers: {
            skillplexity: {
              type: "remote",
              url: "https://skillplexity.com/mcp",
            },
          },
        },
      },
      null,
      2,
    ),
  ],
];

let libRequest = 0;
let objRequest = 0;
let mdRequest = 0;
let updRequest = 0;
let updDetailRequest = 0;
let langSwitchSeq = 0;
let quickMode = "skill";
let mobileFiltersOpen = false;
let mobileQuickOpen = false;
let healthPromise = null;
let liveCatalogTotal = null;

function applyStaticChrome() {
  const d = L();
  document.documentElement.lang = uiLang === "zh" ? "zh-CN" : "en";
  document.title = d.title;
  const setText = (sel, txt) => {
    const el = $(sel);
    if (el && txt != null) el.textContent = txt;
  };
  setText("#nav-library", d.navLibrary);
  setText("#nav-interfaces", d.navInterfaces || EN_DICT.navInterfaces);
  setText("#nav-connect", d.navConnect);
  setText("#footer-tagline", d.footerTagline);
  setText("#footer-connect", d.footerConnect);
  setText("#footer-updates", d.footerUpdates);
  setText("#footer-attribution", d.footerAttribution);
  setText("#footer-removal", d.footerRemoval);
  const themeBtn = $("#theme-toggle");
  if (themeBtn) {
    themeBtn.title = d.themeTitle;
    themeBtn.setAttribute("aria-label", d.themeTitle);
  }
  const langBtn = $("#lang-toggle");
  if (langBtn) {
    langBtn.textContent = d.langToggleLabel || (uiLang === "zh" ? "ZH" : "EN");
    langBtn.dataset.uiLang = uiLang;
    const toggleTitle = d.langToggleTitle || EN_DICT.langToggleTitle;
    langBtn.title = toggleTitle;
    langBtn.setAttribute("aria-label", toggleTitle);
  }
}

async function setUiLang(nextLang) {
  if (nextLang !== "en" && nextLang !== "zh") return;
  const seq = ++langSwitchSeq;
  if (nextLang === "zh") {
    const loaded = await loadZhDict();
    if (seq !== langSwitchSeq) return;
    if (!loaded) {
      applyStaticChrome();
      return;
    }
  } else if (seq !== langSwitchSeq) {
    return;
  }
  uiLang = nextLang;
  storageSet("ss-ui-lang", nextLang);
  lib.language = nextLang;
  lib.page = 1;
  autoLanguageDefault = true;
  applyStaticChrome();
  route();
}

function bindTablistKeyboard(root) {
  if (!root) return;
  const tabs = [...root.querySelectorAll('[role="tab"]')];
  if (tabs.length < 2) return;
  tabs.forEach((tab, idx) => {
    tab.addEventListener("keydown", (e) => {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        tabs[nextIdx].focus();
        tabs[nextIdx].click();
      }
    });
  });
}

function getHealth() {
  if (!healthPromise) {
    healthPromise = getJSON(`${API}/health`)
      .then((h) => {
        if (!h) healthPromise = null;
        return h;
      })
      .catch(() => {
        healthPromise = null;
        return null;
      });
  }
  return healthPromise;
}

function isFileInspectionEnabled() {
  return getHealth().then((h) => Boolean(h && h.fileInspectionEnabled === true));
}

function syncNav(active) {
  document.querySelectorAll(".nav-links a[data-nav]").forEach((a) => {
    a.classList.toggle("active", a.dataset.nav === active);
  });
}

function formatCountBadge(n) {
  const num = Number(n) || 0;
  return num > 0 ? num.toLocaleString("en-US") : "10,000+";
}

function copyText(text, btn) {
  const d = L();
  const showState = (label, isSuccess) => {
    if (!btn) return;
    if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent || d.copy;
    btn.textContent = label;
    btn.classList.toggle("copied", isSuccess);
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.textContent = btn.dataset.origLabel || d.copy;
      btn.classList.remove("copied");
    }, 1800);
  };
  const markCopied = () => showState(d.copied, true);
  const markFailed = () => showState(d.copyFailed, false);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard
      .writeText(text)
      .then(markCopied)
      .catch(() => fallbackCopy(text, markCopied, markFailed));
  } else {
    fallbackCopy(text, markCopied, markFailed);
  }
}

function fallbackCopy(text, onDone, onFail) {
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let ta = null;
  let ok = false;
  try {
    ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
    if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus({ preventScroll: true });
  }
  if (ok) {
    if (onDone) onDone();
  } else if (onFail) {
    onFail();
  }
}

async function renderLibrary() {
  syncNav("library");
  trackEvent("page_view", { page: "library", uiLang });
  const d = L();
  const initialCmd = QUICK_COMMANDS[quickMode] || QUICK_COMMANDS.skill;
  const samples = d.searchSamples || EN_DICT.searchSamples;
  const optHtml = (keys, group, cur) =>
    keys.map((k) => `<option value="${esc(k)}" ${cur === k ? "selected" : ""}>${esc(labelOf(group, k))}</option>`).join("");
  app.innerHTML = `<div class="wrap">
    <div class="lib-hero">
      <h1 class="hero-title">${esc(d.heroTitle)}</h1>
      <p class="hero-meta"><strong id="hero-skill-count">${esc(liveCatalogTotal ? formatCountBadge(liveCatalogTotal) : "10,000+")}</strong> ${esc(d.heroMetaSuffix)}</p>
      <form id="lib-form" class="lib-search-box">
        <input id="lib-q" type="search" placeholder="${esc(d.searchPlaceholder)}" value="${esc(lib.q)}" autocomplete="off" />
        <button type="button" id="lib-clear-q" class="lib-clear-btn" aria-label="${esc(d.clearSearch)}"${lib.q ? "" : " hidden"}>✕</button>
        <button type="submit">${esc(d.searchBtn)}</button>
      </form>
      <div class="hero-samples" aria-label="${esc(d.tryLabel)}">
        <span class="hero-samples-label">${esc(d.tryLabel)}</span>
        ${samples.map((q) => `<button type="button" class="sample-chip" data-sample-q="${esc(q)}">${esc(q)}</button>`).join("")}
      </div>
      <div class="lib-mobile-toggles">
        <button type="button" id="lib-filters-toggle" class="mobile-pill-btn" aria-expanded="${mobileFiltersOpen ? "true" : "false"}" aria-controls="lib-filters-panel"></button>
        <button type="button" id="lib-quick-toggle" class="mobile-pill-btn" aria-expanded="${mobileQuickOpen ? "true" : "false"}" aria-controls="lib-quick-strip">${esc(d.mobileQuickBtn || EN_DICT.mobileQuickBtn)} ${mobileQuickOpen ? "▴" : "▾"}</button>
      </div>
      <div class="quick-strip${mobileQuickOpen ? " mobile-open" : ""}" id="lib-quick-strip">
        <div class="quick-tabs" role="tablist" aria-label="${esc(d.quickInstallAria || EN_DICT.quickInstallAria)}">
          <button type="button" role="tab" aria-selected="${quickMode === "skill" ? "true" : "false"}" class="quick-tab${quickMode === "skill" ? " active" : ""}" data-quick="skill">${esc(d.quickSkill)}</button>
          <button type="button" role="tab" aria-selected="${quickMode === "mcp" ? "true" : "false"}" class="quick-tab${quickMode === "mcp" ? " active" : ""}" data-quick="mcp">${esc(d.quickMcp)}</button>
        </div>
        <code id="quick-cmd">${esc(initialCmd)}</code>
        <button type="button" id="quick-copy" class="copy-btn">${esc(d.copy)}</button>
        <a class="quick-guide-link" href="#/connect">${esc(d.quickGuide)}</a>
      </div>
    </div>
    <div class="lib-filters${mobileFiltersOpen ? " mobile-open" : ""}" id="lib-filters-panel">
      <select id="lib-type" class="sort">${optHtml(LIB_TYPE_KEYS, "types", lib.executionMode)}</select>
      <select id="lib-market" class="sort">${optHtml(LIB_MARKET_KEYS, "markets", lib.market)}</select>
      <select id="lib-asset" class="sort">${optHtml(LIB_ASSET_KEYS, "assets", lib.assetClass)}</select>
      <select id="lib-philosophy" class="sort">${optHtml(LIB_PHILOSOPHY_KEYS, "investmentPhilosophies", lib.investmentPhilosophy)}</select>
      <select id="lib-access-tier" class="sort">${optHtml(LIB_ACCESS_TIER_KEYS, "accessTiers", lib.accessTier)}</select>
      <select id="lib-lang" class="sort">${optHtml(LIB_LANGUAGE_KEYS, "languages", lib.language)}</select>
      <select id="lib-updated" class="sort">${optHtml(LIB_UPDATED_KEYS, "updated", lib.updatedWithin)}</select>
    </div>
    <div class="lib-meta-row">
      <span id="lib-note"></span>
      <div class="lib-meta-actions">
        <select id="lib-sort" class="sort sort-compact" aria-label="${esc(d.sortAria || EN_DICT.sortAria)}"${lib.q ? " hidden" : ""}>${optHtml(LIB_SORT_KEYS, "sortOptions", lib.sort)}</select>
        <a href="#/updates">${esc(d.dailyReportLink)}</a>
      </div>
    </div>
    <div id="lib-results"></div>
    <div id="lib-pager" class="pager"></div>
  </div>`;

  syncMobileToggleLabels();

  $("#lib-filters-toggle")?.addEventListener("click", () => {
    mobileFiltersOpen = !mobileFiltersOpen;
    $("#lib-filters-panel")?.classList.toggle("mobile-open", mobileFiltersOpen);
    syncMobileToggleLabels();
  });
  $("#lib-quick-toggle")?.addEventListener("click", () => {
    mobileQuickOpen = !mobileQuickOpen;
    $("#lib-quick-strip")?.classList.toggle("mobile-open", mobileQuickOpen);
    syncMobileToggleLabels();
  });

  getHealth().then((h) => {
    const countEl = $("#hero-skill-count");
    if (h && typeof h.objects === "number" && h.objects > 0) {
      liveCatalogTotal = h.objects;
      if (countEl) countEl.textContent = formatCountBadge(h.objects);
      const noteEl = $("#lib-note");
      if (noteEl && noteEl.dataset.browseTotal) {
        updateBrowseNote(noteEl, Number(noteEl.dataset.browseTotal));
      }
    }
  });

  document.querySelectorAll(".sample-chip[data-sample-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = btn.dataset.sampleQ || "";
      lib.q = q;
      const qEl = $("#lib-q");
      if (qEl) qEl.value = q;
      const clr = $("#lib-clear-q");
      if (clr) clr.hidden = !q;
      resetLoad();
    });
  });

  bindTablistKeyboard($(".quick-tabs"));
  document.querySelectorAll(".quick-tab[data-quick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.quick;
      if (!QUICK_COMMANDS[mode]) return;
      quickMode = mode;
      document.querySelectorAll(".quick-tab[data-quick]").forEach((b) => {
        const isActive = b.dataset.quick === mode;
        b.classList.toggle("active", isActive);
        b.setAttribute("aria-selected", isActive ? "true" : "false");
      });
      const codeEl = $("#quick-cmd");
      if (codeEl) codeEl.textContent = QUICK_COMMANDS[mode];
    });
  });
  $("#quick-copy")?.addEventListener("click", (e) => {
    const mode = quickMode === "mcp" ? "quick_mcp" : "quick_skill";
    trackEvent("copy_install", { target: mode, uiLang });
    copyText(QUICK_COMMANDS[quickMode] || QUICK_COMMANDS.skill, e.currentTarget);
  });

  const resetLoad = () => {
    lib.page = 1;
    syncMobileToggleLabels();
    loadLibrary();
  };
  $("#lib-form").addEventListener("submit", (e) => {
    e.preventDefault();
    lib.q = ($("#lib-q")?.value || "").trim();
    const clr = $("#lib-clear-q");
    if (clr) clr.hidden = !lib.q;
    resetLoad();
  });
  $("#lib-clear-q")?.addEventListener("click", () => {
    lib.q = "";
    const qEl = $("#lib-q");
    if (qEl) qEl.value = "";
    const clr = $("#lib-clear-q");
    if (clr) clr.hidden = true;
    resetLoad();
  });
  $("#lib-market").addEventListener("change", (e) => { lib.market = e.target.value; resetLoad(); });
  $("#lib-asset").addEventListener("change", (e) => { lib.assetClass = e.target.value; resetLoad(); });
  $("#lib-type").addEventListener("change", (e) => { lib.executionMode = e.target.value; resetLoad(); });
  $("#lib-philosophy").addEventListener("change", (e) => { lib.investmentPhilosophy = e.target.value; resetLoad(); });
  $("#lib-access-tier").addEventListener("change", (e) => { lib.accessTier = e.target.value; resetLoad(); });
  $("#lib-lang").addEventListener("change", (e) => {
    autoLanguageDefault = false;
    lib.language = e.target.value;
    resetLoad();
  });
  $("#lib-updated").addEventListener("change", (e) => { lib.updatedWithin = e.target.value; resetLoad(); });
  $("#lib-sort")?.addEventListener("change", (e) => {
    lib.sort = e.target.value === "recent" ? "recent" : "downloads";
    storageSet("ss-lib-sort", lib.sort);
    resetLoad();
  });
  await loadLibrary();
}

async function loadLibrary() {
  const mine = ++libRequest;
  const expectedHash = location.hash;
  const d = L();
  const sortEl = $("#lib-sort");
  if (sortEl) sortEl.hidden = Boolean(lib.q);
  const p = new URLSearchParams({ page: String(lib.page), limit: "24" });
  if (lib.q) p.set("q", lib.q);
  else p.set("sort", lib.sort);
  if (lib.market) p.set("market", lib.market);
  if (lib.assetClass) p.set("assetClass", lib.assetClass);
  if (lib.executionMode) p.set("executionMode", lib.executionMode);
  if (lib.investmentPhilosophy) p.set("investmentPhilosophy", lib.investmentPhilosophy);
  if (lib.accessTier) p.set("accessTier", lib.accessTier);
  if (lib.language) p.set("language", lib.language);
  if (lib.updatedWithin) p.set("updatedWithin", lib.updatedWithin);

  $("#lib-results").innerHTML = `<div class="loading">${esc(d.loadingSkills)}</div>`;
  const res = await getJSON(`${API}/objects/search?${p}`);
  if (mine !== libRequest || location.hash !== expectedHash) return;
  const el = $("#lib-results");
  const note = $("#lib-note");
  const pager = $("#lib-pager");
  if (!el || !note) return;
  if (!res) {
    el.innerHTML = `<div class="empty">${esc(d.searchUnavailable)}</div>`;
    return;
  }

  const shouldRelaxAutoLang =
    autoLanguageDefault &&
    Boolean(lib.language) &&
    !lib.market &&
    !lib.assetClass &&
    !lib.executionMode &&
    !lib.investmentPhilosophy &&
    !lib.accessTier &&
    !lib.updatedWithin &&
    (!res.data || res.data.length === 0);
  if (shouldRelaxAutoLang) {
    autoLanguageDefault = false;
    lib.language = "";
    const langSel = $("#lib-lang");
    if (langSel) langSel.value = "";
    syncMobileToggleLabels();
    await loadLibrary();
    return;
  }

  const isSearchMode = res.mode === "search" || Boolean(lib.q);
  const settledSortEl = $("#lib-sort");
  if (settledSortEl) settledSortEl.hidden = isSearchMode;
  if (isSearchMode) {
    delete note.dataset.browseTotal;
    note.textContent = res.abstained
      ? `${d.highLikelihoodZero}“${lib.q}”`
      : `${d.pageLabel} ${res.page}${d.pagesUnit} · ${fmt(res.data.length)} ${d.highLikelihoodMatch}“${lib.q}”${res.hasMore ? d.moreAvailable : ""}`;
  } else {
    note.dataset.browseTotal = String(res.total);
    updateBrowseNote(note, res.total);
  }

  if (!res.data.length) {
    el.innerHTML = `<div class="empty">${esc(res.reason || (lib.q ? `${d.noMatches}“${lib.q}”.` : d.nothingToShow))}</div>`;
    if (pager) pager.innerHTML = "";
    return;
  }

  el.innerHTML = `<div class="grid">${res.data.map(libCard).join("")}</div>`;
  el.querySelectorAll(".card[data-object-id]").forEach((cardEl) => {
    cardEl.addEventListener("click", () => go(objectHref(cardEl.dataset.objectId)));
  });

  if (pager) {
    if (isSearchMode) {
      const hasPrev = res.page > 1;
      const hasMore = Boolean(res.hasMore);
      pager.innerHTML =
        hasPrev || hasMore
          ? `<button id="lib-prev" ${!hasPrev ? "disabled" : ""}>${esc(d.prevPage)}</button><span>${esc(d.pageLabel)} ${res.page}${esc(d.pagesUnit)}${hasMore ? "" : ` · ${esc(d.endOfMatches)}`}</span><button id="lib-next" ${!hasMore ? "disabled" : ""}>${esc(d.nextPage)}</button>`
          : `<span>${esc(d.endOfMatches)}</span>`;
      $("#lib-prev")?.addEventListener("click", () => {
        if (lib.page <= 1) return;
        lib.page -= 1;
        loadLibrary();
        window.scrollTo(0, 0);
      });
      $("#lib-next")?.addEventListener("click", () => {
        if (!hasMore) return;
        lib.page += 1;
        loadLibrary();
        window.scrollTo(0, 0);
      });
    } else {
      const totalPages = Math.max(1, res.totalPages || 1);
      pager.innerHTML =
        totalPages > 1
          ? `<button id="lib-first" ${res.page <= 1 ? "disabled" : ""}>${esc(d.firstPage)}</button><button id="lib-prev" ${res.page <= 1 ? "disabled" : ""}>${esc(d.prevPage)}</button><span>${esc(d.pageLabel)} <input id="lib-page-jump" class="pager-jump" type="number" min="1" max="${totalPages}" value="${res.page}" aria-label="${esc(d.pageNumAria || EN_DICT.pageNumAria)}" /> ${esc(d.ofLabel)} ${fmt(totalPages)}${esc(d.pagesUnit)}</span><button id="lib-next" ${res.page >= totalPages ? "disabled" : ""}>${esc(d.nextPage)}</button><button id="lib-last" ${res.page >= totalPages ? "disabled" : ""}>${esc(d.lastPage)}</button>`
          : `<span>${fmt(res.total)} ${esc(d.skillsUnit)}</span>`;
      const goPage = (n) => {
        const target = Math.max(1, Math.min(totalPages, Number(n) || 1));
        if (target === lib.page) return;
        lib.page = target;
        loadLibrary();
        window.scrollTo(0, 0);
      };
      $("#lib-first")?.addEventListener("click", () => goPage(1));
      $("#lib-prev")?.addEventListener("click", () => goPage(lib.page - 1));
      $("#lib-next")?.addEventListener("click", () => goPage(lib.page + 1));
      $("#lib-last")?.addEventListener("click", () => goPage(totalPages));
      $("#lib-page-jump")?.addEventListener("change", (e) => goPage(e.target.value));
    }
  }
}

function libCard(h) {
  const t = h.taxonomy || {};
  const markets = [...new Set([...(t.toolCoverageMarkets || []), ...(t.methodMarkets || [])])].filter(
    (m) => m && m !== "UNKNOWN" && m !== "CROSS_MARKET" && m !== "CRYPTO",
  );
  const assets = [...new Set(t.assetClasses || [])].filter((a) => a && a !== "n/a");
  const accessTier = accessTierOf(t);
  const accessTierBadge = `<span class="badge-access-tier p-${esc(accessTier)}">${esc(labelOf("accessTiers", accessTier))}</span>`;
  const execMode = h.executionMode || t.executionMode || "";
  const typeBadge = execMode
    ? `<span class="badge-cat">${esc(labelOf("types", execMode))}</span>`
    : "";
  const marketBadge = markets.length
    ? `<span class="badge-mkt">${esc(markets.map((m) => labelOf("markets", m)).join(" · "))}</span>`
    : "";
  const assetBadge = assets.length
    ? `<span class="badge-ast">${esc(assets.slice(0, 2).map((a) => labelOf("assets", a)).join(" · "))}</span>`
    : "";
  const desc = h.summary || "";
  const starsCount = typeof h.stars === "number" && h.stars > 0 ? h.stars : 0;
  const dlCount = typeof h.downloads === "number" && h.downloads > 0 ? h.downloads : 0;
  const verRaw = String(h.versionLabel || "").trim();
  const verText = verRaw ? (/^v/i.test(verRaw) ? verRaw : `v${verRaw}`) : "";
  const updatedText = h.lastUpdated ? fmtDate(h.lastUpdated) : "";
  const metaParts = [h.author ? `@${h.author}` : "", verText, updatedText].filter(Boolean);

  return `<div class="card" data-object-id="${esc(h.objectId)}">
    <div class="card-top">
      <div class="card-title-row">
        <div class="card-name">${esc(h.name)}</div>
        ${accessTierBadge}
      </div>
      ${metaParts.length ? `<div class="card-sub">${metaParts.map((p) => `<span>${esc(p)}</span>`).join('<span class="dot">·</span>')}</div>` : ""}
    </div>
    <div class="card-desc">${esc(desc)}</div>
    <div class="card-foot">
      ${typeBadge}${marketBadge}${assetBadge}
      ${starsCount ? `<span class="stat">★ ${fmt(starsCount)}</span>` : ""}
      ${dlCount ? `<span class="stat">↓ ${fmt(dlCount)}</span>` : ""}
    </div>
  </div>`;
}

async function renderDetail(id) {
  const mine = ++objRequest;
  const expectedHash = location.hash;
  const d = L();
  app.innerHTML = `<div class="detail"><div class="loading">${esc(d.loadingSkill)}</div></div>`;
  const s = await getJSON(`${API}/skills/${encodeURIComponent(id)}`);
  if (mine !== objRequest || location.hash !== expectedHash) return;
  if (!s || s.error) {
    app.innerHTML = `<div class="detail"><a class="back" href="#/">${esc(d.backToLibrary)}</a><div class="empty">${esc(d.skillNotFound)}</div></div>`;
    return;
  }
  const object = await getJSON(`${API}/objects/resolve?skillId=${encodeURIComponent(s.id)}`);
  if (mine !== objRequest || location.hash !== expectedHash) return;
  const oid = object && object.objectId ? object.objectId : null;
  const [v, o, allowFiles] = oid
    ? await Promise.all([
        getJSON(`${API}/objects/${encodeURIComponent(oid)}/wiki`),
        getJSON(`${API}/objects/${encodeURIComponent(oid)}`),
        isFileInspectionEnabled(),
      ])
    : [null, null, await isFileInspectionEnabled()];
  if (mine !== objRequest || location.hash !== expectedHash) return;
  renderEnrichedDetail(s, v && !v.error ? v : null, o && !o.error ? o : null, allowFiles);
}

async function renderObject(objectId, versionId) {
  const mine = ++objRequest;
  const expectedHash = location.hash;
  const d = L();
  app.innerHTML = `<div class="detail"><div class="loading">${esc(d.loadingSkill)}</div></div>`;
  const [o, allowFiles] = await Promise.all([
    getJSON(
      `${API}/objects/${encodeURIComponent(objectId)}${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`,
    ),
    isFileInspectionEnabled(),
  ]);
  if (mine !== objRequest || location.hash !== expectedHash) return;
  if (!o || o.error) {
    app.innerHTML = `<div class="detail"><a class="back" href="#/">${esc(d.backToLibrary)}</a><div class="empty">${esc(d.skillNotFound)}</div></div>`;
    return;
  }
  const activeVerId = versionId || o.primaryVersionId;
  const canUseEmbeddedCard = Boolean(o.skillCard && (!versionId || o.skillCard.versionId === activeVerId));
  if (canUseEmbeddedCard) {
    renderEnrichedDetail(null, null, o, allowFiles, activeVerId);
    return;
  }
  const v = await getJSON(
    `${API}/objects/${encodeURIComponent(objectId)}/wiki${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`,
  );
  if (mine !== objRequest || location.hash !== expectedHash) return;
  if (!v || v.error) {
    app.innerHTML = `<div class="detail"><a class="back" href="#/">${esc(d.backToLibrary)}</a><div class="empty">${esc(d.skillNotFound)}</div></div>`;
    return;
  }
  const verMatch = (v.versions || []).find((x) => x.versionId === v.versionId);
  const skillId = v.primarySkillId || verMatch?.skillId || null;
  const s = skillId ? await getJSON(`${API}/skills/${encodeURIComponent(skillId)}`) : null;
  if (mine !== objRequest || location.hash !== expectedHash) return;
  renderEnrichedDetail(s && !s.error ? s : null, v, o, allowFiles, v.versionId);
}

function githubRepoUrl(repoOrUrl) {
  const raw = String(repoOrUrl || "").trim();
  const slugMatch = raw.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
  if (slugMatch) {
    return { repo: `${slugMatch[1]}/${slugMatch[2]}`, href: `https://github.com/${slugMatch[1]}/${slugMatch[2]}` };
  }
  const urlMatch = raw.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/|$)/i);
  if (urlMatch) {
    return { repo: `${urlMatch[1]}/${urlMatch[2]}`, href: `https://github.com/${urlMatch[1]}/${urlMatch[2]}` };
  }
  return null;
}

function objectSourceCard(os) {
  const sm = L().sourceMetaKeys || EN_DICT.sourceMetaKeys;
  const safe = safeUrl(os.url);
  const ghRepo = os.platform === "github" || os.platform === "agentskill" || os.platform === "skillssh" || os.platform === "skillsmp" ? githubRepoUrl(os.url) : null;
  const metaRows = [
    [sm.platform, os.platform],
    [sm.url, os.url, safe],
    ghRepo ? [sm.repo, ghRepo.repo, ghRepo.href] : null,
    [sm.publisher, os.publisher],
    [sm.stars, os.stars != null && os.stars > 0 ? fmt(os.stars) : null],
    [sm.downloads, os.downloads != null && os.downloads > 0 ? fmt(os.downloads) : null],
    [sm.lastSeen, os.lastSeen ? fmtDate(os.lastSeen) : null],
  ]
    .filter((row) => row && row[1] != null && row[1] !== "" && row[1] !== "—")
    .map(
      ([k, val, href]) =>
        `<tr><td class="k">${esc(k)}</td><td class="v ${!href && typeof val === "string" && val.length > 20 ? "mono" : ""}">${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" data-outbound-kind="upstream" data-outbound-provider="${esc(os.platform || "")}">${esc(String(val).slice(0, 80))}</a>` : esc(val)}</td></tr>`,
    )
    .join("");
  return `<div class="source-card">
    <div class="sh"><span class="badge-src ${srcClass(os.platform)}">${esc(os.platform)}</span>
      ${safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer" style="font-size:13px" data-outbound-kind="upstream" data-outbound-provider="${esc(os.platform || "")}">${esc(os.listingId || os.url)}</a>` : ""}</div>
    <table class="meta">${metaRows}</table>
  </div>`;
}

const PLACEHOLDER_LICENSES = new Set(["noassertion", "none", "unknown", "other", "n/a", "na", "unspecified", "null"]);

function normalizeLicenseValue(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || PLACEHOLDER_LICENSES.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function sourceCard(src) {
  const sm = L().sourceMetaKeys || EN_DICT.sourceMetaKeys;
  const gm = src.githubMeta ?? {};
  const ghRepo = githubRepoUrl(src.repo) || githubRepoUrl(src.url);
  const license = normalizeLicenseValue(gm.license);
  const meta = [
    [sm.platform, src.platform],
    [sm.url, src.url, safeUrl(src.url)],
    [sm.repo, src.repo || ghRepo?.repo, ghRepo?.href],
    [sm.stars, gm.stars != null ? gm.stars : "—"],
    [sm.forks, gm.forks != null ? gm.forks : "—"],
    [sm.downloads, gm.downloads != null ? fmt(gm.downloads) : "—"],
    [sm.license, license || "—"],
    [sm.files, (src.files ?? []).length],
  ];
  const metaHtml = meta
    .filter(([, v]) => v != null && v !== "" && v !== "—")
    .map(([k, v, href]) => {
      const val = String(v).slice(0, 80);
      const safe = safeUrl(href);
      return `<tr><td class="k">${esc(k)}</td><td class="v ${!safe && typeof v === "string" && v.length > 20 ? "mono" : ""}">${safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer" data-outbound-kind="upstream" data-outbound-provider="${esc(src.platform || "")}">${esc(val)}</a>` : esc(val)}</td></tr>`;
    })
    .join("");

  const d = L();
  const safety = src.safety
    ? `<div style="margin-top:8px"><span class="pill ${src.safety.rating === "benign" ? "ok" : ""}">${esc(d.safetyLabel || "safety")}: ${esc(src.safety.rating)}</span>${(src.safety.reports || [])
        .map((r) => {
          const ru = safeUrl(r.url);
          const label = `${esc(r.lab)}:${esc(r.status || r.statusText || "?")}`;
          return ru
            ? `<a class="pill" href="${esc(ru)}" target="_blank" rel="noopener noreferrer">${label}</a>`
            : `<span class="pill">${label}</span>`;
        })
        .join("")}</div>`
    : "";

  const evalDims = src.sourceEvaluation?.dimensions;
  const evalHtml = evalDims
    ? `<div style="margin-top:8px"><div class="faint" style="font-size:12px;margin-bottom:4px">${esc(d.aiEvalLabel || "AI eval")} (${esc(src.sourceEvaluation.source)}):</div>${Object.entries(evalDims).map(([k, item]) => `<span class="pill" title="${esc(item.reason || "")}">${esc(k)}</span>`).join("")}</div>`
    : "";

  return `<div class="source-card">
    <div class="sh"><span class="badge-src ${srcClass(src.platform)}">${esc(src.platform)}</span>
      ${safeUrl(src.url) ? `<a href="${esc(safeUrl(src.url))}" target="_blank" rel="noopener noreferrer" style="font-size:13px" data-outbound-kind="upstream" data-outbound-provider="${esc(src.platform || "")}">${esc(src.repo || src.url)}</a>` : ""}</div>
    <table class="meta">${metaHtml}</table>
    ${safety}${evalHtml}
  </div>`;
}

const REPORT_CATEGORY_KEYS = [
  "broken_link",
  "install_error",
  "wrong_metadata",
  "access_tier",
  "takedown",
  "other",
];

const GITHUB_ISSUE_CATEGORY_LABELS = {
  broken_link: "Broken or 404 upstream link",
  install_error: "Install command does not work",
  wrong_metadata: "Wrong category, market, or language",
  access_tier: "Access tier or API key requirement mismatch",
  other: "Other catalog issue",
};

function sanitizePublicUpstreamUrl(raw) {
  const s = safeUrl(raw);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return `${u.origin}${u.pathname}`.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 500);
  } catch {
    return "";
  }
}

function buildIssueReportUrl(category, ctx) {
  const cleanText = (v, maxLen) => String(v || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLen);
  const safeUpstream = sanitizePublicUpstreamUrl(ctx.upstreamUrl);
  const safeName = cleanText(ctx.name || ctx.objectId || "skill", 120);
  const safeCmd = cleanText(ctx.installCommand, 500);
  const skillPageUrl = ctx.objectId
    ? `https://skillplexity.com/#/object/${encodeURIComponent(ctx.objectId)}${ctx.versionId ? `/${encodeURIComponent(ctx.versionId)}` : ""}`
    : location.href;
  const skillRef = ctx.objectId ? `${skillPageUrl} (${ctx.objectId})` : skillPageUrl;
  const params = new URLSearchParams();
  if (category === "takedown") {
    params.set("template", "content-removal.yml");
    params.set("title", `[Takedown] ${safeName}`);
    params.set("skill_url", skillRef);
    if (safeUpstream) params.set("upstream_url", safeUpstream);
    return `https://github.com/tonyyong/skillplexity/issues/new?${params.toString()}`;
  }
  const catLabel = GITHUB_ISSUE_CATEGORY_LABELS[category] || GITHUB_ISSUE_CATEGORY_LABELS.other;
  params.set("template", "skill-issue.yml");
  params.set("title", `[Skill Issue] ${safeName} — ${catLabel}`);
  params.set("category", catLabel);
  params.set("skill_url", skillRef);
  if (safeUpstream) params.set("upstream_url", safeUpstream);
  if (safeCmd) params.set("install_command", safeCmd);
  const metaLines = [
    ctx.versionId ? `- Version: ${cleanText(ctx.versionId, 160)}` : "",
    ctx.language ? `- Language: ${cleanText(ctx.language, 32)}` : "",
    ctx.accessTier ? `- Access tier: ${cleanText(ctx.accessTier, 32)}` : "",
  ].filter(Boolean);
  if (metaLines.length) {
    params.set("details", `Catalog snapshot:\n${metaLines.join("\n")}\n\nWhat happened:\n`);
  }
  return `https://github.com/tonyyong/skillplexity/issues/new?${params.toString()}`;
}

function extractGithubRepoAndSubpath(sourceUrl) {
  try {
    const u = new URL(String(sourceUrl || ""));
    if (!/^(?:www\.)?github\.com$/i.test(u.hostname)) return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length < 2) return null;
    const isRefPath = segs[2] === "tree" || segs[2] === "blob";
    return {
      repo: segs[1].replace(/\.git$/i, ""),
      ref: isRefPath ? (segs[3] || "") : "",
      subpath: isRefPath && segs.length > 4 ? segs.slice(4).join("/") : "",
    };
  } catch {
    return null;
  }
}

function nonGithubPathTail(sourceUrl) {
  try {
    const u = new URL(String(sourceUrl || ""));
    const clean = u.pathname.replace(/^\/+|\/+$/g, "");
    if (clean) return clean;
  } catch {
  }
  return String(sourceUrl || "").replace(/\/+$/, "").split("/").slice(-2).join("/");
}

function serverMethodsToInstallOptions(methods) {
  if (!Array.isArray(methods) || methods.length === 0) return [];
  const raw = methods
    .filter((m) => m && (m.command || m.sourceUrl))
    .map((m) => {
      const platform = String(m.source || "github").toLowerCase();
      const noteKey =
        platform === "clawhub"
          ? null
          : platform === "skillhub"
            ? (m.command ? "skillhubNative" : null)
            : platform === "modelscope"
              ? (m.command ? "modelscopeNative" : null)
              : m.pinned
                ? "githubUniversal"
                : "githubUnpinned";
      const prefix =
        platform === "clawhub"
          ? "ClawHub"
          : platform === "skillhub"
            ? "SkillHub"
            : platform === "modelscope"
              ? "ModelScope"
              : "GitHub";
      const label = m.publisher ? `${prefix} · @${m.publisher}` : prefix;
      return {
        platform,
        label,
        baseLabel: label,
        publisher: m.publisher || null,
        command: m.command || null,
        pinned: Boolean(m.pinned),
        unpinnedGithub: platform === "github" && !m.pinned,
        sourceUrl: m.sourceUrl || null,
        docsUrl:
          !m.command
            ? null
            : platform === "skillhub"
              ? "https://skillhub.cn/install/skillhub.md"
              : platform === "modelscope"
                ? "https://modelscope.cn/skills"
                : null,
        noteKey,
      };
    });
  const baseCounts = new Map();
  for (const opt of raw) baseCounts.set(opt.baseLabel, (baseCounts.get(opt.baseLabel) || 0) + 1);
  const pass1 = raw.map((opt) => {
    if (baseCounts.get(opt.baseLabel) > 1 && opt.sourceUrl) {
      const gh = extractGithubRepoAndSubpath(opt.sourceUrl);
      const detail = gh && gh.repo ? gh.repo : nonGithubPathTail(opt.sourceUrl);
      return { ...opt, label: `${opt.baseLabel} (${detail})`, gh };
    }
    return { ...opt, gh: null };
  });
  const pass1Counts = new Map();
  for (const opt of pass1) pass1Counts.set(opt.label, (pass1Counts.get(opt.label) || 0) + 1);
  const pass2 = pass1.map((opt) => {
    if (pass1Counts.get(opt.label) > 1 && opt.gh && opt.gh.repo) {
      if (opt.gh.subpath) {
        return { ...opt, label: `${opt.baseLabel} (${opt.gh.repo}/${opt.gh.subpath})` };
      }
      if (opt.gh.ref) {
        return { ...opt, label: `${opt.baseLabel} (${opt.gh.repo}@${opt.gh.ref.slice(0, 7)})` };
      }
    }
    return opt;
  });
  const usedLabels = new Set();
  return pass2.map(({ baseLabel: _baseLabel, gh: _gh, ...opt }) => {
    let candidate = opt.label;
    if (usedLabels.has(candidate)) {
      let suffix = 2;
      while (usedLabels.has(`${opt.label} #${suffix}`)) suffix += 1;
      candidate = `${opt.label} #${suffix}`;
    }
    usedLabels.add(candidate);
    return candidate === opt.label ? opt : { ...opt, label: candidate };
  });
}

function buildSkillCardMarkdown(card, d) {
  if (!card) return "";
  const cl = d.card || EN_DICT.card;
  const enCl = EN_DICT.card;
  const purpose = card.purpose || {};
  const comp = card.completeness || {};
  const rt = card.runtime || {};
  const dom = (card.domain && card.domain.finance) || {};
  const install = card.install || {};
  const modeLabel = purpose.executionMode ? labelOf("types", purpose.executionMode) : "";
  const scriptsCount = Number.isInteger(comp.scriptsCount) && comp.scriptsCount > 0 ? comp.scriptsCount : 0;
  const dataInputLabel =
    purpose.dataInput === "built_in_fetcher" && scriptsCount === 0
      ? purpose.executionMode === "api_or_cli_guide"
        ? cl.dataInputs?.built_in_fetcher_api || enCl.dataInputs.built_in_fetcher_api
        : cl.dataInputs?.built_in_fetcher_host || enCl.dataInputs.built_in_fetcher_host
      : cl.dataInputs?.[purpose.dataInput] || enCl.dataInputs?.[purpose.dataInput] || purpose.dataInput || "";
  const entryLabel = typeof comp.entryDocName === "string" && comp.entryDocName.trim() ? comp.entryDocName.trim() : "SKILL.md";
  const companionCount = Number.isInteger(comp.companionFilesCount) && comp.companionFilesCount > 0 ? comp.companionFilesCount : 0;
  const companionPhrase =
    companionCount === 1
      ? cl.oneFile || enCl.oneFile
      : (cl.manyFiles || enCl.manyFiles).replace("{n}", String(companionCount));
  const docFilesText =
    companionCount === 0
      ? (cl.entryDocOnly || enCl.entryDocOnly).replace("{entry}", entryLabel)
      : companionCount === 1
        ? (cl.entryDocWithOneCompanion || enCl.entryDocWithOneCompanion).replace("{entry}", entryLabel)
        : (cl.entryDocWithCompanions || enCl.entryDocWithCompanions)
            .replace("{entry}", entryLabel)
            .replace("{n}", String(companionCount));
  const scriptWord = scriptsCount === 1 ? cl.scriptSingular || enCl.scriptSingular : cl.scripts || enCl.scripts;
  const scriptInfo =
    scriptsCount === 0
      ? docFilesText
      : `${scriptsCount} ${scriptWord}${companionCount > 0 ? ` + ${companionPhrase}` : ""}, ${comp.hasManifest ? cl.manifestYes || enCl.manifestYes : cl.manifestNo || enCl.manifestNo}`;
  const marketText = (dom.markets || []).map((m) => labelOf("markets", m)).join(", ");
  const assetText = (dom.assetClasses || []).map((a) => labelOf("assets", a)).join(", ");
  const philList = (dom.investmentPhilosophy || []).filter((p) => p && p !== "Neutral");
  const philText = philList.map((p) => labelOf("investmentPhilosophies", p)).join(", ");
  const moreFmt = (n) => (cl.moreCount || enCl.moreCount).replace("{n}", String(n));
  const rawHosts = Array.isArray(rt.outboundHosts) ? rt.outboundHosts : [];
  const dataSrcText = (dom.dataProviders || []).length > 0
    ? dom.dataProviders.join(", ")
    : rawHosts.length > 0
      ? rawHosts.slice(0, 8).join(", ") + (rawHosts.length > 8 ? ` ${moreFmt(rawHosts.length - 8)}` : "")
      : "";
  const dataSrcLabel = purpose.dataInput === "none" ? cl.dataSourcesOffline || enCl.dataSourcesOffline : cl.dataSources;
  const caps = Array.isArray(purpose.capabilities) ? purpose.capabilities : [];
  const lims = Array.isArray(purpose.limitations) ? purpose.limitations : [];
  const warnings = Array.isArray(comp.warnings) ? comp.warnings : [];
  const secStatus = comp.securityStatus || (comp.analysisScope === "static_scripts_only" ? "uninspected" : "clean");
  const implQ = comp.implementationQuality || "no_code";
  const hasCodeIssue = implQ === "doc_code_mismatch" || implQ === "stub_or_mock";
  const implLabel = cl.implQualities?.[implQ] || enCl.implQualities?.[implQ] || implQ;
  const secLabels = cl.securityStatuses || enCl.securityStatuses;
  const revLabels = cl.reviewTemplates || enCl.reviewTemplates;
  const hasPartialWarning =
    warnings.includes("oversized_or_unextracted_docs") || warnings.includes("incomplete_pre_strip_inspection");
  const companionCoverage =
    comp.companionAnalysisCoverage ||
    (companionCount <= 0 ? "none" : comp.packageSource !== "zip" ? "unfetched" : "partial");
  const docCoverageText =
    companionCount <= 0 || companionCoverage === "none"
      ? (revLabels.docOnlyEntry || enCl.reviewTemplates.docOnlyEntry).replace("{entry}", entryLabel)
      : companionCoverage === "unfetched" || comp.packageSource !== "zip"
        ? (revLabels.docOnlyUnfetched || enCl.reviewTemplates.docOnlyUnfetched).replace("{entry}", entryLabel)
        : companionCoverage === "not_text"
          ? (revLabels.docOnlyNotText || enCl.reviewTemplates.docOnlyNotText).replace("{entry}", entryLabel)
          : hasPartialWarning
            ? (revLabels.docOnlyPartial || enCl.reviewTemplates.docOnlyPartial).replace("{entry}", entryLabel)
            : companionCoverage === "full"
              ? (revLabels.docOnlyFull || enCl.reviewTemplates.docOnlyFull).replace("{entry}", entryLabel)
              : (revLabels.docOnlyTextOnly || enCl.reviewTemplates.docOnlyTextOnly).replace("{entry}", entryLabel);
  const uninspectedReason = warnings.includes("incomplete_pre_strip_inspection")
    ? secLabels.uninspectedPreStrip || enCl.securityStatuses.uninspectedPreStrip
    : warnings.includes("oversized_or_unextracted_docs") && !warnings.includes("oversized_or_unextracted_scripts")
      ? comp.packageSource === "db_metadata_only"
        ? scriptsCount > 0
          ? secLabels.uninspectedUnfetchedScripts || enCl.securityStatuses.uninspectedUnfetchedScripts
          : (secLabels.uninspectedUnfetchedDocs || enCl.securityStatuses.uninspectedUnfetchedDocs).replace("{entry}", entryLabel)
        : scriptsCount > 0 && comp.analysisScope === "static_and_ai"
          ? secLabels.uninspectedOversizedDocsWithScripts || enCl.securityStatuses.uninspectedOversizedDocsWithScripts
          : secLabels.uninspectedOversizedDocs || enCl.securityStatuses.uninspectedOversizedDocs
      : comp.packageSource === "db_metadata_only"
        ? scriptsCount > 0
          ? secLabels.uninspectedUnfetchedScripts || enCl.securityStatuses.uninspectedUnfetchedScripts
          : (secLabels.uninspectedUnfetchedDocs || enCl.securityStatuses.uninspectedUnfetchedDocs).replace("{entry}", entryLabel)
        : secLabels.uninspectedScriptsCap || enCl.securityStatuses.uninspectedScriptsCap;
  const mutText = cl.mutationScopes?.[rt.mutationScope] || enCl.mutationScopes?.[rt.mutationScope] || rt.mutationScope || "";
  const liveText = cl.liveTradings?.[dom.liveTrading] || enCl.liveTradings?.[dom.liveTrading] || dom.liveTrading || "";
  const sideEffectsText =
    rt.mutationScope === "unverified" && dom.liveTrading === "unverified"
      ? scriptsCount > 0
        ? cl.sideEffectsUnverified || enCl.sideEffectsUnverified
        : cl.sideEffectsUnverifiedDoc || enCl.sideEffectsUnverifiedDoc
      : [mutText, liveText].filter(Boolean).join(" · ");
  const creds = Array.isArray(rt.credentials) ? rt.credentials : [];
  const cfgVars = Array.isArray(rt.configEnvVars) ? rt.configEnvVars : [];
  const extDeps = rt.externalDependencies || {};
  const extParts = [];
  if ((extDeps.mcps || []).length) extParts.push(`MCP: ${extDeps.mcps.join(", ")}`);
  if ((extDeps.skills || []).length) extParts.push(`Skills: ${extDeps.skills.join(", ")}`);
  if ((extDeps.cliTools || []).length) extParts.push(`CLI: ${extDeps.cliTools.join(", ")}`);
  const pkgs = [...(rt.packageDependencies?.pip || []), ...(rt.packageDependencies?.npm || [])];
  const sysReqs = rt.packageDependencies?.systemRequirements || [];
  const hints = Array.isArray(install.quickStartHints) ? install.quickStartHints : [];
  const accessText = labelOf("accessTiers", rt.accessTier || "free");
  const visibleWarnings = warnings.filter(
    (w) =>
      w !== "source_zip_missing_locally" &&
      w !== "stub_or_mock_script" &&
      w !== "partial_or_hardcoded_script" &&
      w !== "doc_code_mismatch",
  );
  const warningText = visibleWarnings.map((w) => cl.warningLabels?.[w] || enCl.warningLabels[w] || w).join("; ");

  const mdText = (val) => String(val ?? "").replace(/[\r\n]+/g, " ").replace(/`/g, "'").replace(/\*\*/g, "\\*\\*").trim();
  const mdCode = (val) => `\`${String(val ?? "").replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim()}\``;
  const lines = [
    `## ${mdText(cl.s1)}`,
    `- **${mdText(cl.type)}**: ${mdText(modeLabel)}${dataInputLabel ? ` · ${mdText(dataInputLabel)}` : ""} (${mdText(scriptInfo)})`,
  ];
  const scopeVal = [marketText, assetText].filter(Boolean).join(" · ");
  if (scopeVal) lines.push(`- **${mdText(cl.scope)}**: ${mdText(scopeVal)}`);
  if (philText) lines.push(`- **${mdText(cl.philosophy)}**: ${mdText(philText)}`);
  if (dataSrcText) lines.push(`- **${mdText(dataSrcLabel)}**: ${mdText(dataSrcText)}`);
  if (purpose.expectedInput) lines.push(`- **${mdText(cl.expectedInput)}**: ${mdText(purpose.expectedInput)}`);
  if (purpose.expectedOutput) lines.push(`- **${mdText(cl.expectedOutput)}**: ${mdText(purpose.expectedOutput)}`);
  if (caps.length) {
    lines.push(`- **${mdText(cl.capabilities)}**:`);
    for (const c of caps) lines.push(`  - ${mdText(c)}`);
  }
  if (lims.length) {
    lines.push(`- **${mdText(cl.limitations)}**:`);
    for (const l of lims) lines.push(`  - ${mdText(l)}`);
  }

  const cleanWord = secLabels.clean || enCl.securityStatuses.clean;
  const reviewTag = revLabels.staticAndAiTag || enCl.reviewTemplates.staticAndAiTag;
  const reviewSuffix = reviewTag.startsWith("\uff08") ? mdText(reviewTag) : ` ${mdText(reviewTag)}`;
  const fullPkgWord = revLabels.fullPackage || enCl.reviewTemplates.fullPackage;
  lines.push("", `## ${mdText(cl.s2)}`);
  if (secStatus === "suspicious") {
    const susWord = secLabels.suspicious || enCl.securityStatuses.suspicious;
    const susDetail = comp.securityNote ? mdText(comp.securityNote) : mdText(secLabels.suspiciousDefault || enCl.securityStatuses.suspiciousDefault);
    lines.push(`- **${mdText(cl.security || enCl.security)}**: ${mdText(susWord)} — ${susDetail}`);
    if (hasCodeIssue) {
      lines.push(`- **${mdText(cl.codeCheck || enCl.codeCheck)}**: ${mdText(implLabel)}${comp.docCodeDriftNote ? ` — ${mdText(comp.docCodeDriftNote)}` : ""}`);
    }
    if (comp.analysisScope === "static_scripts_only") {
      lines.push(`- **${mdText(cl.review || enCl.review)}**: ${mdText(uninspectedReason)}`);
    }
  } else if (secStatus === "uninspected" || comp.analysisScope === "static_scripts_only") {
    const unWord = secLabels.uninspected || enCl.securityStatuses.uninspected;
    lines.push(`- **${mdText(cl.securityAndReview || enCl.securityAndReview)}**: ${mdText(unWord)} — ${mdText(uninspectedReason)}`);
    if (hasCodeIssue) {
      lines.push(`- **${mdText(cl.codeCheck || enCl.codeCheck)}**: ${mdText(implLabel)}${comp.docCodeDriftNote ? ` — ${mdText(comp.docCodeDriftNote)}` : ""}`);
    }
  } else if (comp.analysisScope === "doc_only") {
    lines.push(`- **${mdText(cl.securityAndReview || enCl.securityAndReview)}**: ${mdText(cleanWord)} · ${mdText(docCoverageText)}${reviewSuffix}`);
    if (hasCodeIssue) {
      lines.push(`- **${mdText(cl.codeCheck || enCl.codeCheck)}**: ${mdText(implLabel)}${comp.docCodeDriftNote ? ` — ${mdText(comp.docCodeDriftNote)}` : ""}`);
    }
  } else if (implQ === "code_implementation") {
    lines.push(`- **${mdText(cl.securityAndReview || enCl.securityAndReview)}**: ${mdText(cleanWord)} · ${mdText(implLabel)} · ${mdText(fullPkgWord)}${reviewSuffix}`);
  } else {
    lines.push(`- **${mdText(cl.securityAndReview || enCl.securityAndReview)}**: ${mdText(cleanWord)} · ${mdText(fullPkgWord)}${reviewSuffix}`);
    if (hasCodeIssue) {
      lines.push(`- **${mdText(cl.codeCheck || enCl.codeCheck)}**: ${mdText(implLabel)}${comp.docCodeDriftNote ? ` — ${mdText(comp.docCodeDriftNote)}` : ""}`);
    }
  }
  if (sideEffectsText) lines.push(`- **${mdText(cl.sideEffects || enCl.sideEffects)}**: ${mdText(sideEffectsText)}`);
  if (visibleWarnings.length) lines.push(`- **${mdText(cl.caveats)}**: ${mdText(warningText)}`);

  const credLine = creds.length
    ? creds
        .map((c) => `${mdText(c.provider)} (${c.envVar ? mdCode(c.envVar) : mdText(c.authMechanism)}, ${mdText(c.required ? cl.required : cl.optional)}${c.rationale ? `, ${mdText(c.rationale)}` : ""})`)
        .join("; ")
    : rt.accessTier === "free"
      ? mdText(cl.noneRequired)
      : mdText(cl.credsNonFreeStaticMissing || enCl.credsNonFreeStaticMissing);
  lines.push("", `## ${mdText(cl.s3)}`);
  lines.push(`- **${mdText(cl.access)}**: ${mdText(accessText)}`);
  lines.push(`- **${mdText(cl.credentials)}**: ${credLine}`);
  if (cfgVars.length) lines.push(`- **${mdText(cl.configEnv)}**: ${cfgVars.map((v) => mdCode(v)).join(" ")}`);
  if (extParts.length) lines.push(`- **${mdText(cl.externalDeps)}**: ${mdText(extParts.join("; "))}`);
  if ((rt.scriptRuntimes || []).length) lines.push(`- **${mdText(cl.runtimes)}**: ${mdText(rt.scriptRuntimes.join(", "))}`);
  if (pkgs.length) {
    const shownPkgs = pkgs.slice(0, 20);
    const pkgStr = shownPkgs.join(", ") + (pkgs.length > 20 ? ` ${moreFmt(pkgs.length - 20)}` : "");
    lines.push(`- **${mdText(cl.packages)}**: ${mdText(pkgStr)}`);
  }
  if (sysReqs.length) lines.push(`- **${mdText(cl.systemReqs)}**: ${mdText(sysReqs.join("; "))}`);

  if (hints.length) {
    lines.push("", `## ${mdText(cl.s4)}`);
    for (const h of hints) lines.push(`- ${mdCode(h)}`);
  }
  return lines.join("\n");
}

function renderEnrichedDetail(s, v, o, allowFiles = false, explicitVersionId = null) {
  const d = L();
  const mk = d.metaKeys || EN_DICT.metaKeys;
  const cl = d.card || EN_DICT.card;
  const snapLabel = d.snapshotLabel || EN_DICT.snapshotLabel;
  const objVersionsById = new Map((o?.versions || []).map((ov) => [ov.versionId, ov]));
  const rawVersions = (v?.versions && v.versions.length ? v.versions : o?.versions) || [];
  const versions = rawVersions.map((ver) => {
    const ov = objVersionsById.get(ver.versionId) || ver;
    const rawLabel = (ver.versionLabel || ov.versionLabel || "").trim();
    const cleanLabel = rawLabel && !rawLabel.startsWith("ver:") ? rawLabel : "";
    const platforms = ov.platforms || [];
    const displayLabel = cleanLabel
      ? [cleanLabel, platforms.length ? platforms.join(", ") : null, ov.publishedAt ? fmtDate(ov.publishedAt) : null]
          .filter(Boolean)
          .join(" · ")
      : [platforms.length ? platforms.join(", ") : snapLabel, ov.publishedAt ? fmtDate(ov.publishedAt) : null]
          .filter(Boolean)
          .join(" · ");
    return {
      versionId: ver.versionId,
      versionLabel: cleanLabel,
      displayLabel,
      shortLabel: cleanLabel ? (/^v/i.test(cleanLabel) ? cleanLabel : `v${cleanLabel}`) : platforms[0] || snapLabel,
      platforms,
      publishedAt: ov.publishedAt || null,
      isPrimary: Boolean(ver.isPrimary ?? ov.isPrimary),
      entryPath: ver.entryPath ?? ov.entryPath ?? null,
      hasOwnFiles: ver.hasOwnFiles ?? ov.hasOwnFiles,
      skillId: ver.skillId ?? ov.skillId ?? null,
    };
  });

  const activeVersionId = explicitVersionId || v?.versionId || o?.primaryVersionId || versions[0]?.versionId || null;
  const activeVersion = versions.find((ver) => ver.versionId === activeVersionId) || versions[0] || null;
  const embeddedCard =
    o?.skillCard && (!activeVersionId || o.skillCard.versionId === activeVersionId) ? o.skillCard : null;
  const srcs = s?.provenance?.sources ?? [];
  const first = srcs[0] ?? {};
  const normUrl = (u) => String(u || "").replace(/\/+$/, "").toLowerCase();
  const seenUrls = new Set(srcs.map((src) => normUrl(src.url)).filter(Boolean));
  const versionObjSources = (o?.sources || []).filter((os) => !os.versionId || os.versionId === activeVersionId);
  const extraObjSources = versionObjSources.filter((os) => !seenUrls.has(normUrl(os.url)));
  const sourcesHtml = srcs.map((src) => sourceCard(src)).join("") + extraObjSources.map((os) => objectSourceCard(os)).join("");
  const activeSourcesCount = srcs.length + extraObjSources.length;
  const totalObjectSources = (o?.sources || []).length || activeSourcesCount;

  const t = v?.taxonomy || {};
  const dom = embeddedCard?.domain?.finance || null;
  const marketsMethod = (t.methodMarkets || []).filter((m) => m && m !== "UNKNOWN" && m !== "CROSS_MARKET" && m !== "CRYPTO");
  const marketsTool = (t.toolCoverageMarkets || []).filter((m) => m && m !== "UNKNOWN" && m !== "CROSS_MARKET" && m !== "CRYPTO");
  const allMarkets = dom ? [...new Set(dom.markets || [])] : [...new Set([...marketsTool, ...marketsMethod])];
  const philosophies = dom ? (dom.investmentPhilosophy || []).filter((f) => f && f !== "Unknown") : (t.investmentPhilosophy || []).filter((f) => f && f !== "Unknown");
  const philosophyText = philosophies.length ? philosophies.map((f) => labelOf("investmentPhilosophies", f)).join(", ") : labelOf("investmentPhilosophies", "Neutral");
  const assetClasses = dom
    ? [...new Set(dom.assetClasses || [])]
    : [
        ...new Set([
          ...(t.assetClasses || []).filter((a) => a && a !== "n/a"),
          ...(s?.classification?.assetClass && s.classification.assetClass !== "n/a" ? [s.classification.assetClass] : []),
        ]),
      ];
  const envVars = embeddedCard
    ? [
        ...new Set([
          ...(embeddedCard.runtime?.credentials || []).map((c) => c.envVar).filter(Boolean),
          ...(embeddedCard.runtime?.configEnvVars || []),
        ]),
      ]
    : (t.envVars || []).filter(Boolean);
  const verSummary = activeVersion ? activeVersion.displayLabel : s?.currentVersion || null;
  const marketText = allMarkets.map((m) => labelOf("markets", m)).join(", ");
  const assetText = assetClasses.map((a) => labelOf("assets", a)).join(", ");
  const accessTier = embeddedCard?.runtime?.accessTier || accessTierOf(t);
  const totalDownloads = o?.downloads ?? s?.stats?.totalDownloads;
  const totalStars = o?.stars ?? 0;
  const execModeRaw = embeddedCard?.purpose?.executionMode || t.executionMode;
  const langRaw = embeddedCard?.language || o?.language || s?.classification?.language;
  const primarySkillId = activeVersion?.skillId || o?.primarySkillId || s?.id || "";
  const firstSeenIso = o?.firstSeen || s?.stats?.firstSeen || null;
  const lastUpdatedIso = activeVersion?.publishedAt || embeddedCard?.upstreamUpdatedAt || s?.stats?.lastUpdated || null;

  const metaRows = [
    [mk.id, primarySkillId, true],
    [mk.objectId, o?.objectId || v?.objectId, true],
    [mk.category, execModeRaw ? labelOf("types", execModeRaw) : null, false],
    [mk.language, langRaw ? labelOf("languages", langRaw) : null, false],
    [mk.philosophy, philosophyText, false],
    [mk.markets, marketText, false],
    [mk.assetClasses, assetText, false],
    [mk.accessTier, labelOf("accessTiers", accessTier), false],
    [mk.requiredKeys, envVars.join(", "), true],
    [mk.version, verSummary, false],
    [mk.totalSources, totalObjectSources > 0 ? totalObjectSources : null, false],
    [mk.stars, totalStars > 0 ? fmt(totalStars) : null, false],
    [mk.totalDownloads, totalDownloads != null && totalDownloads > 0 ? fmt(totalDownloads) : null, false],
    [mk.versions, versions.length || (s?.versions ?? []).length || null, false],
    [mk.firstSeen, firstSeenIso ? fmtDate(firstSeenIso) : null, false],
    [mk.lastUpdated, lastUpdatedIso ? fmtDate(lastUpdatedIso) : null, false],
  ]
    .filter(([, val]) => val != null && val !== "" && val !== "—")
    .map(([k, val, mono]) => `<tr><td class="k">${esc(k)}</td><td class="v ${mono ? "mono" : ""}">${esc(val)}</td></tr>`)
    .join("");

  const rawTags = [...new Set((s?.classification?.tags || []).map((x) => String(x || "").trim().replace(/^#+/, "")).filter(Boolean))];
  const tagsHtml = rawTags.length
    ? `<div class="tag-row">${rawTags.map((tag) => `<span class="tag-chip"><span class="tag-hash">#</span>${esc(tag)}</span>`).join("")}</div>`
    : "";

  const author = s?.author || v?.author || o?.author || o?.sources?.find((x) => x.publisher)?.publisher;
  const primaryPlatform = first.platform || activeVersion?.platforms?.[0] || o?.sources?.[0]?.platform;
  const verControl =
    versions.length > 1
      ? `<label>${esc(d.versionLabel)} <select id="obj-version" class="sort">${versions.map((x) => `<option value="${esc(x.versionId)}" ${x.versionId === activeVersionId ? "selected" : ""}>${esc(x.displayLabel)}</option>`).join("")}</select></label>`
      : activeVersion
        ? `<span class="pill">${esc(activeVersion.displayLabel)}</span>`
        : "";

  const entryPath = activeVersion?.entryPath || v?.entryPath || s?.package?.entryPath || "SKILL.md";
  const showPrimaryDoc =
    activeVersion?.hasOwnFiles !== undefined
      ? activeVersion.hasOwnFiles !== false
      : v
        ? v.hasOwnFiles !== false
        : Boolean(o?.hasSkillMd ?? true);
  const sourcesTitle =
    activeVersion && versions.length > 1
      ? `${d.sourcesForVersion.replace("{ver}", activeVersion.shortLabel)} (${activeSourcesCount})`
      : `${d.sourcesTitle} (${activeSourcesCount})`;
  const hasCardTab = Boolean(embeddedCard);
  const sourceDocHtml = `<div class="doc-file-bar"><span id="active-file-path">${esc(entryPath)}</span></div>
        <div id="md" class="mdview">${primarySkillId && showPrimaryDoc ? esc(d.loadingSkill) : primarySkillId ? `<p class="faint">${esc(d.primaryNotBundled)}</p>` : `<p class="faint">${esc(d.primaryNotStored)}</p>`}</div>
        <div class="section"><h2>${esc(d.packageFiles)}</h2><div id="tree" class="tree"></div></div>`;
  const primaryColumnHtml = hasCardTab
    ? `<div class="detail-doc-tabs" role="tablist" aria-label="${esc(cl.title)}">
        <button type="button" role="tab" aria-selected="true" aria-controls="doc-panel-card" class="doc-tab active" data-doc-tab="card">${esc(d.docTabCard || EN_DICT.docTabCard)}</button>
        <button type="button" role="tab" aria-selected="false" aria-controls="doc-panel-source" class="doc-tab" data-doc-tab="source">${esc(entryPath)}</button>
      </div>
      <div id="doc-panel-card" class="doc-panel" role="tabpanel">
        <div id="card-md" class="mdview skill-card-md">${md(buildSkillCardMarkdown(embeddedCard, d))}</div>
      </div>
      <div id="doc-panel-source" class="doc-panel" role="tabpanel" hidden>${sourceDocHtml}</div>`
    : `<div class="section"><h2>${esc(entryPath)}</h2>${sourceDocHtml}</div>`;

  const objId = v?.objectId || o?.objectId;
  trackEvent("page_view", {
    page: "object",
    ...(objId ? { objectId: objId } : {}),
    ...(activeVersionId ? { versionId: activeVersionId } : {}),
    uiLang,
  });
  const isSuspicious = embeddedCard?.completeness?.securityStatus === "suspicious";
  const isStub = embeddedCard?.completeness?.implementationQuality === "stub_or_mock";
  const isMismatch = embeddedCard?.completeness?.implementationQuality === "doc_code_mismatch";
  const isLiveTrading = embeddedCard?.domain?.finance?.liveTrading === "live_broker_order";
  const bannerParts = [];
  if (isSuspicious) {
    bannerParts.push(`<div class="risk-banner suspicious" role="alert"><strong>${esc(cl.suspiciousBanner)}</strong>${embeddedCard.completeness.securityNote ? `<div>${esc(embeddedCard.completeness.securityNote)}</div>` : ""}</div>`);
  } else if (isStub) {
    bannerParts.push(`<div class="risk-banner warning" role="alert"><strong>${esc(cl.stubBanner)}</strong>${embeddedCard.completeness.docCodeDriftNote ? `<div>${esc(embeddedCard.completeness.docCodeDriftNote)}</div>` : ""}</div>`);
  } else if (isMismatch) {
    bannerParts.push(`<div class="risk-banner warning" role="alert"><strong>${esc(cl.mismatchBanner)}</strong>${embeddedCard.completeness.docCodeDriftNote ? `<div>${esc(embeddedCard.completeness.docCodeDriftNote)}</div>` : ""}</div>`);
  }
  if (isLiveTrading) {
    bannerParts.push(`<div class="risk-banner warning" role="alert"><strong>${esc(cl.liveTradingBanner || EN_DICT.card.liveTradingBanner)}</strong></div>`);
  }
  const riskBannerHtml = bannerParts.join("");

  const rawInstallMethods = embeddedCard?.install?.methods || o?.installMethods || [];
  const installOptions = serverMethodsToInstallOptions(rawInstallMethods);
  const firstFallbackUrl = safeUrl((o ? versionObjSources[0]?.url : first.url) || extraObjSources[0]?.url);
  const rep = d.report || EN_DICT.report;
  const repCats = rep.categories || EN_DICT.report.categories;
  const reportBtnHtml = objId
    ? `<button type="button" id="report-issue-btn" class="report-btn" aria-expanded="false" aria-controls="report-panel">⚑ ${esc(rep.btn)}</button>`
    : "";
  const reportPanelHtml = objId
    ? `<div id="report-panel" class="report-panel" hidden>
      <div class="report-panel-head">
        <span class="report-panel-title">${esc(rep.title)}</span>
      </div>
      <p class="report-panel-sub">${esc(rep.subtitle)}</p>
      <div class="report-cats" role="radiogroup" aria-label="${esc(rep.title)}">
        ${REPORT_CATEGORY_KEYS.map((cat, idx) => `<button type="button" role="radio" aria-checked="${idx === 0 ? "true" : "false"}" class="report-cat${idx === 0 ? " active" : ""}" data-report-cat="${esc(cat)}">${esc(repCats[cat] || EN_DICT.report.categories[cat])}</button>`).join("")}
      </div>
      <div class="report-actions">
        <button type="button" id="report-submit-btn" class="report-submit">${esc(rep.openIssue)}</button>
        <button type="button" id="report-cancel-btn" class="report-cancel">${esc(rep.cancel)}</button>
        <span id="report-status" class="report-status" aria-live="polite"></span>
      </div>
      <div class="report-note"><a href="https://github.com/tonyyong/skillplexity/blob/main/DATA_POLICY.md" target="_blank" rel="noopener noreferrer">${esc(rep.policyNote)}</a></div>
    </div>`
    : "";
  const installPanelHtml = objId
    ? `<div class="install-panel" id="install-panel">
      <div class="install-panel-head">
        <span class="install-panel-title">${esc(d.installPanelTitle)}</span>
        ${
          installOptions.length > 1
            ? `<div class="agent-tabs" role="tablist" aria-label="${esc(d.selectSourceAria || EN_DICT.selectSourceAria)}">
          ${installOptions.map((opt, idx) => `<button type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" class="agent-tab${idx === 0 ? " active" : ""}" data-install-idx="${idx}">${esc(opt.label)}</button>`).join("")}
        </div>`
            : ""
        }
      </div>
      <div class="install-body" id="install-body">
        ${
          installOptions.length > 0
            ? renderInstallOptionBody(installOptions[0], d, isSuspicious)
            : firstFallbackUrl
              ? `<div class="install-link-row">
                  <span class="install-hint">${esc(d.installNoCli || EN_DICT.installNoCli)}</span>
                  <a class="install-link-btn" href="${esc(firstFallbackUrl)}" target="_blank" rel="noopener noreferrer" data-outbound-kind="upstream" data-outbound-provider="${esc(primaryPlatform || "")}">${esc(d.openUpstream)}</a>
                </div>`
              : `<div class="install-hint">${esc(d.installNoCli || EN_DICT.installNoCli)}</div>`
        }
      </div>
    </div>`
    : "";

  const linkedInterfacesList = Array.isArray(o?.linkedInterfaces)
    ? o.linkedInterfaces
    : Array.isArray(s?.linkedInterfaces)
      ? s.linkedInterfaces
      : [];
  const linkedIfacesHtml = linkedInterfacesList.length
    ? `<div class="section">
        <h2>${esc(d.linkedInterfacesTitle || EN_DICT.linkedInterfacesTitle)} (${linkedInterfacesList.length})</h2>
        <table class="meta linked-ifaces-table">
          ${linkedInterfacesList
            .map((li) => {
              const reqLabel = li.requirement === "optional" ? cl.optional : cl.required;
              return `<tr><td><a class="linked-iface-link" href="#/interfaces?id=${encodeURIComponent(li.interfaceId)}">${esc(li.name)}</a> <span class="faint">\u2014 ${esc(reqLabel)}${li.observedVersion ? ` (${esc(li.observedVersion)})` : ""}</span></td></tr>`;
            })
            .join("")}
        </table>
      </div>`
    : "";

  app.innerHTML = `<div class="detail">
    <div class="detail-top-bar">
      <a class="back" href="#/">${esc(d.backToLibrary)}</a>
      ${reportBtnHtml}
    </div>
    ${reportPanelHtml}
    ${riskBannerHtml}
    <div class="detail-head">
      <h1 class="detail-name">${esc(embeddedCard?.name || s?.name || v?.name || o?.name || "")}</h1>
      <div class="detail-sub">
        ${author ? `<span>@${esc(author)}</span>` : ""}
        ${primaryPlatform ? `<span class="badge-src ${srcClass(primaryPlatform)}">${esc(primaryPlatform)}</span>` : ""}
        ${totalObjectSources > 1 ? `<span class="badge-multi">${totalObjectSources} ${esc(d.sourcesUnit)}</span>` : ""}
        ${totalStars > 0 ? `<span class="stat">★ ${fmt(totalStars)} ${esc(d.starsUnit)}</span>` : ""}
        ${totalDownloads != null && totalDownloads > 0 ? `<span class="stat">↓ ${fmt(totalDownloads)} ${esc(d.downloadsUnit)}</span>` : ""}
        ${verControl}
      </div>
    </div>
    <div class="detail-desc">${esc(embeddedCard?.purpose?.summary || s?.classification?.aiSummary || s?.description || v?.description || "")}</div>
    ${tagsHtml}
    ${installPanelHtml}
    <div class="detail-grid">
      <div>
        ${primaryColumnHtml}
      </div>
      <div>
        <div class="section"><h2>${esc(d.metadata)}</h2>${metaRows ? `<table class="meta">${metaRows}</table>` : `<p class="faint">${esc(d.noMetadata)}</p>`}</div>
        ${linkedIfacesHtml}
      </div>
    </div>
    <div class="section"><h2>${esc(sourcesTitle)}</h2>${activeSourcesCount ? sourcesHtml : `<p class="faint">${esc(d.noSources)}</p>`}</div>
  </div>`;

  const verSel = $("#obj-version");
  if (verSel && objId) {
    verSel.addEventListener("change", (e) => go(`#/object/${encodeURIComponent(objId)}/${encodeURIComponent(e.target.value)}`));
  }
  let selectedInstallOpt = installOptions[0] || null;
  if (objId) {
    let selectedReportCat = REPORT_CATEGORY_KEYS[0];
    const reportBtn = $("#report-issue-btn");
    const reportPanel = $("#report-panel");
    const toggleReport = (open) => {
      if (!reportBtn || !reportPanel) return;
      reportPanel.hidden = !open;
      reportBtn.setAttribute("aria-expanded", open ? "true" : "false");
    };
    reportBtn?.addEventListener("click", () => toggleReport(Boolean(reportPanel?.hidden)));
    $("#report-cancel-btn")?.addEventListener("click", () => toggleReport(false));
    document.querySelectorAll(".report-cat[data-report-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cat = btn.dataset.reportCat;
        if (!cat) return;
        selectedReportCat = cat;
        document.querySelectorAll(".report-cat[data-report-cat]").forEach((b) => {
          const isActive = b.dataset.reportCat === cat;
          b.classList.toggle("active", isActive);
          b.setAttribute("aria-checked", isActive ? "true" : "false");
        });
      });
    });
    $("#report-submit-btn")?.addEventListener("click", () => {
      const provider = (selectedInstallOpt?.platform || primaryPlatform || "").toLowerCase() || undefined;
      trackEvent("issue_report_open", {
        objectId: objId,
        ...(activeVersionId ? { versionId: activeVersionId } : {}),
        category: selectedReportCat,
        ...(provider ? { provider } : {}),
        uiLang,
      });
      const issueUrl = buildIssueReportUrl(selectedReportCat, {
        objectId: objId,
        versionId: activeVersionId,
        name: s?.name || v?.name || o?.name || "",
        upstreamUrl: selectedInstallOpt?.sourceUrl || firstFallbackUrl || "",
        installCommand: selectedInstallOpt?.command || "",
        language: langRaw || "",
        accessTier: accessTier || "",
      });
      const statusEl = $("#report-status");
      if (statusEl) statusEl.textContent = rep.recordedHint || EN_DICT.report.recordedHint;
      window.open(issueUrl, "_blank", "noopener,noreferrer");
    });
  }
  const bindOutboundClicks = (root) => {
    root?.querySelectorAll("a[data-outbound-kind]").forEach((a) => {
      a.addEventListener("click", () => {
        const kind = a.dataset.outboundKind;
        const provider = (a.dataset.outboundProvider || "").toLowerCase() || undefined;
        if (kind) {
          trackEvent("outbound_click", {
            kind,
            ...(objId ? { objectId: objId } : {}),
            ...(provider ? { provider } : {}),
          });
        }
      });
    });
  };
  bindOutboundClicks($(".detail"));
  if (installOptions.length > 0) {
    const bindCopy = (opt) => {
      $("#install-copy-btn")?.addEventListener("click", (e) => {
        if (isSuspicious || !opt.command) return;
        trackEvent("copy_install", {
          target: "skill_cli",
          ...(objId ? { objectId: objId } : {}),
          ...(opt.platform ? { provider: String(opt.platform).toLowerCase() } : {}),
          uiLang,
        });
        copyText(opt.command, e.currentTarget);
      });
    };
    bindCopy(installOptions[0]);
    if (installOptions.length > 1) {
      bindTablistKeyboard($(".agent-tabs[role=\"tablist\"]"));
      document.querySelectorAll(".agent-tab[data-install-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.installIdx);
          const opt = installOptions[idx];
          if (!opt) return;
          selectedInstallOpt = opt;
          document.querySelectorAll(".agent-tab[data-install-idx]").forEach((b) => {
            const isActive = Number(b.dataset.installIdx) === idx;
            b.classList.toggle("active", isActive);
            b.setAttribute("aria-selected", isActive ? "true" : "false");
          });
          const bodyEl = $("#install-body");
          if (bodyEl) {
            bodyEl.innerHTML = renderInstallOptionBody(opt, d, isSuspicious);
            bindCopy(opt);
            bindOutboundClicks(bodyEl);
          }
        });
      });
    }
  }

  if (hasCardTab) {
    bindTablistKeyboard($('.detail-doc-tabs[role="tablist"]'));
    document.querySelectorAll(".doc-tab[data-doc-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.docTab;
        document.querySelectorAll(".doc-tab[data-doc-tab]").forEach((b) => {
          const isActive = b.dataset.docTab === target;
          b.classList.toggle("active", isActive);
          b.setAttribute("aria-selected", isActive ? "true" : "false");
        });
        const cardPanel = $("#doc-panel-card");
        const srcPanel = $("#doc-panel-source");
        if (cardPanel) cardPanel.hidden = target !== "card";
        if (srcPanel) srcPanel.hidden = target !== "source";
      });
    });
  }

  ++mdRequest;
  const treeFiles = (o?.files && o.files.length ? o.files : s?.package?.files && s.package.files.length ? s.package.files : first.files) ?? [];
  if (primarySkillId && showPrimaryDoc) {
    renderSkillMd(primarySkillId, entryPath);
  }
  renderTree(primarySkillId || "", treeFiles, entryPath, allowFiles);
}

function renderInstallOptionBody(opt, d, disabled = false) {
  const notes = d.installNotes || EN_DICT.installNotes;
  const noteText = opt.noteKey ? (notes[opt.noteKey] || EN_DICT.installNotes[opt.noteKey] || "") : "";
  const safeSrc = safeUrl(opt.sourceUrl);
  const safeDocs = safeUrl(opt.docsUrl);
  const pillHtml = opt.pinned
    ? `<span class="pill ok">${esc(d.installPinnedBadge || "pinned commit")}</span>`
    : opt.unpinnedGithub
      ? `<span class="pill warn">${esc(d.installUnpinnedBadge || "branch ref")}</span>`
      : `<span class="badge-src ${srcClass(opt.platform)}">${esc(opt.platform)}</span>`;
  const inlineNoteHtml = disabled
    ? `<span class="install-note-danger">${esc(d.installCopyDisabled || EN_DICT.installCopyDisabled)}</span>`
    : safeDocs && noteText
      ? `<a href="${esc(safeDocs)}" target="_blank" rel="noopener noreferrer" data-outbound-kind="cli_docs" data-outbound-provider="${esc(opt.platform || "")}">${esc(noteText)}</a>`
      : opt.unpinnedGithub && noteText
        ? `<span class="install-inline-note warn">${esc(noteText)}</span>`
        : noteText
          ? `<span class="install-inline-note">${esc(noteText)}</span>`
          : "";
  return `${
    opt.command
      ? `<div class="code-bar">
      <code id="install-cmd">${esc(opt.command)}</code>
      <button type="button" id="install-copy-btn" class="copy-btn"${disabled ? ` disabled title="${esc(d.installCopyDisabled || EN_DICT.installCopyDisabled)}"` : ""}>${esc(d.copy)}</button>
    </div>`
      : safeSrc
        ? `<div class="install-link-row">
      <span class="install-hint">${esc(d.installNoCli || EN_DICT.installNoCli)}</span>
      <a class="install-link-btn" href="${esc(safeSrc)}" target="_blank" rel="noopener noreferrer" data-outbound-kind="upstream" data-outbound-provider="${esc(opt.platform || "")}">${esc(d.openUpstream)}</a>
    </div>`
        : `<div class="install-hint">${esc(d.installNoCli || EN_DICT.installNoCli)}</div>`
  }
    <div class="install-meta">
      ${pillHtml}
      ${opt.publisher ? `<span>${esc(d.publisherLabel)}: @${esc(opt.publisher)}</span>` : ""}
      ${safeSrc ? `<a href="${esc(safeSrc)}" target="_blank" rel="noopener noreferrer" data-outbound-kind="upstream" data-outbound-provider="${esc(opt.platform || "")}">${esc(d.viewUpstream)}</a>` : ""}
      ${inlineNoteHtml}
    </div>`;
}

async function renderSkillMd(id, filePath) {
  const mine = ++mdRequest;
  const expectedHash = location.hash;
  const d = L();
  const initialEl = $("#md");
  if (initialEl) initialEl.dataset.loading = "1";
  try {
    const r = await fetch(`${API}/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`, {
      headers: { "X-Skillplexity-Channel": "web" },
    });
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const el = $("#md");
    if (!el) return;
    if (r.ok) {
      const txt = await r.text();
      if (mine !== mdRequest || location.hash !== expectedHash) return;
      el.innerHTML = md(txt);
      const pathEl = $("#active-file-path");
      if (pathEl) pathEl.textContent = filePath;
      delete el.dataset.loading;
    } else {
      el.innerHTML = `<p class="faint">${esc(d.primaryNotStored)}</p>`;
      delete el.dataset.loading;
    }
  } catch {
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const el = $("#md");
    if (el) {
      delete el.dataset.loading;
      el.innerHTML = `<p class="faint">${esc(d.primaryNotStored)}</p>`;
    }
  }
}

function isPrimaryTreeFile(filePath, entryPath) {
  const norm = (p) => String(p || "").trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const fp = norm(filePath);
  const ep = norm(entryPath || "SKILL.md");
  return fp === ep || (ep === "skill.md" && fp === "skill.md");
}

function renderTree(id, files, entryPath = "SKILL.md", allowCompanionFiles = false) {
  const el = $("#tree");
  const d = L();
  if (!el) return;
  if (!files || !files.length) {
    el.innerHTML = `<div class="faint" style="padding:12px">${esc(d.noFileTree)}</div>`;
    return;
  }
  let hasReadonlyCompanion = false;
  el.innerHTML = files
    .map((f) => {
      const isPrimary = isPrimaryTreeFile(f.path, entryPath);
      const clickable = isPrimary || allowCompanionFiles;
      if (!clickable) hasReadonlyCompanion = true;
      const cls = clickable ? `tree-file${isPrimary ? " active" : ""}` : "tree-file readonly";
      const titleAttr = clickable ? "" : ` title="${esc(d.readonlyTreeNote)}"`;
      return `<div class="${cls}"${clickable ? ` data-file-id="${esc(id)}" data-file-path="${esc(f.path)}"` : ""}${titleAttr}>
       <span class="path">${esc(f.path)}</span>
       <span class="sz">${fmt(f.size)}b</span>
       <span class="sha">${f.sha256 ? esc(f.sha256.slice(0, 10)) : ""}</span>
     </div>`;
    })
    .join("");
  if (hasReadonlyCompanion) {
    el.insertAdjacentHTML(
      "beforeend",
      `<div class="tree-note">${esc(d.readonlyTreeNote)}</div>`,
    );
  }
  el.querySelectorAll(".tree-file[data-file-path]").forEach((row) => {
    row.addEventListener("click", () => viewFile(row.dataset.fileId, row.dataset.filePath, row, entryPath));
  });
}

async function viewFile(id, filePath, rowEl, entryPath = "SKILL.md") {
  const mine = ++mdRequest;
  const expectedHash = location.hash;
  document.querySelectorAll(".tree-file.active").forEach((e) => e.classList.remove("active"));
  rowEl.classList.add("active");
  const mdEl = $("#md");
  if (!mdEl) return;
  const d = L();
  const initialPathEl = $("#active-file-path");
  if (initialPathEl) initialPathEl.textContent = filePath;
  mdEl.dataset.loading = "1";
  mdEl.innerHTML = esc(d.loading || EN_DICT.loading);
  try {
    const r = await fetch(`${API}/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`, {
      headers: { "X-Skillplexity-Channel": "web" },
    });
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const target = $("#md");
    if (!target) return;
    if (r.ok) {
      const txt = await r.text();
      if (mine !== mdRequest || location.hash !== expectedHash) return;
      const isMd = /\.md$/i.test(filePath) || isPrimaryTreeFile(filePath, entryPath);
      target.innerHTML = isMd ? md(txt) : `<pre><code>${esc(txt)}</code></pre>`;
      const pathEl = $("#active-file-path");
      if (pathEl) pathEl.textContent = filePath;
      delete target.dataset.loading;
    } else {
      target.innerHTML = `<p class="faint">${esc((d.fileUnavailable || EN_DICT.fileUnavailable).replace("{file}", filePath))}</p>`;
      delete target.dataset.loading;
    }
  } catch {
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const target = $("#md");
    if (target) {
      delete target.dataset.loading;
      target.innerHTML = `<p class="faint">${esc((d.fileLoadFailed || EN_DICT.fileLoadFailed).replace("{file}", filePath))}</p>`;
    }
  }
}

const updState = { id: null };

async function renderUpdates() {
  trackEvent("page_view", { page: "updates", uiLang });
  const mine = ++updRequest;
  const expectedHash = location.hash;
  const u = L().updates || EN_DICT.updates;
  app.innerHTML = `<div class="wrap"><div class="loading">${esc(u.loadingHistory)}</div></div>`;
  const [list, health] = await Promise.all([getJSON(`${API}/update-reports`), getHealth()]);
  if (mine !== updRequest || location.hash !== expectedHash) return;
  if (!list || list.error || !list.data?.length) {
    app.innerHTML = `<div class="wrap"><div class="empty">${esc(u.noReport)}</div></div>`;
    return;
  }
  const rows = list.data;
  const latestAfter = typeof rows[0]?.corpusAfter === "number" ? rows[0].corpusAfter : null;
  const liveObjects = health && typeof health.objects === "number" && health.objects > 0 ? health.objects : null;
  const liveDelta =
    latestAfter !== null && liveObjects !== null && liveObjects !== latestAfter
      ? liveObjects - latestAfter
      : null;
  const liveDriftHtml =
    liveDelta !== null
      ? `<div class="rep-live-note">${esc(
          (u.liveCatalogDrift || EN_DICT.updates.liveCatalogDrift)
            .replace("{live}", formatCountBadge(liveObjects))
            .replace("{delta}", `${liveDelta > 0 ? "+" : "-"}${formatCountBadge(Math.abs(liveDelta))}`),
        )}</div>`
      : "";
  if (!updState.id || !rows.some((r) => r.id === updState.id)) updState.id = rows[0].id;
  const formatChanges = (r) => {
    const newCount = typeof r.newCount === "number" ? r.newCount : (r.addedCount ?? 0);
    const updatedCount = typeof r.updatedCount === "number" ? r.updatedCount : 0;
    const removedCount =
      typeof r.removedRealCount === "number"
        ? r.removedRealCount
        : (typeof r.deletedCount === "number" ? r.deletedCount : 0);
    const parts = [`+${esc(newCount)} ${esc(u.newCountLabel || "new")}`];
    if (updatedCount > 0) {
      parts.push(`<span class="faint">${esc(updatedCount)} ${esc(u.updatedCountLabel || "updated")}</span>`);
    }
    if (removedCount > 0) {
      parts.push(`<span class="bad-t">-${esc(removedCount)} ${esc(u.removedCountLabel || "removed")}</span>`);
    }
    return parts.join(' <span class="faint">·</span> ');
  };
  const rowHtml = rows
    .map(
      (r) => `
    <tr class="upd-row${r.id === updState.id ? " sel" : ""}" data-upd="${esc(r.id)}">
      <td>${esc(String(r.runAt || r.id || "").replace("T", " ").slice(0, 19))}</td>
      <td class="${(r.netDelta ?? 0) >= 0 ? "ok-t" : "bad-t"}">${r.netDelta >= 0 ? "+" : ""}${esc(r.netDelta ?? "—")}</td>
      <td>${esc(r.corpusBefore ?? "—")} → ${esc(r.corpusAfter ?? "—")}</td>
      <td>${formatChanges(r)}</td>
      <td>${r.deploy === "deployed" ? `<span class="pill ok">${esc(u.deployedLabel || "deployed")}</span>` : `<span class="pill">${esc(r.deploy || "—")}</span>`}${r.summaryOnly ? ` <span class="faint">${esc(u.summaryLabel || "summary")}</span>` : ""}</td>
    </tr>`,
    )
    .join("");
  app.innerHTML = `<div class="wrap rep">
    <h1 class="page-h">${esc(u.title)}</h1>
    <div class="rep-meta">${esc(u.archivedMeta.replace("{n}", String(list.total)))}</div>
    ${liveDriftHtml}
    <div class="rep-section">
      <h2>${esc(u.runHistory)}</h2>
      <div class="table-scroll"><table class="upd-history"><thead><tr><th>${esc(u.colRunAt)}</th><th>${esc(u.colNet)}</th><th>${esc(u.colCorpus)}</th><th>${esc(u.colDelta)}</th><th>${esc(u.colStatus)}</th></tr></thead><tbody>${rowHtml}</tbody></table></div>
    </div>
    <div id="upd-detail" class="rep-section"><div class="faint">${esc(u.loadingReport)}</div></div>
  </div>`;
  document.querySelectorAll("[data-upd]").forEach((el) => {
    el.addEventListener("click", () => {
      updState.id = el.dataset.upd;
      document.querySelectorAll(".upd-row").forEach((x) => x.classList.remove("sel"));
      el.classList.add("sel");
      loadUpdateReport(updState.id);
    });
  });
  loadUpdateReport(updState.id);
}

async function loadUpdateReport(id) {
  const mine = ++updDetailRequest;
  const expectedHash = location.hash;
  const u = L().updates || EN_DICT.updates;
  const detail = document.getElementById("upd-detail");
  if (!detail) return;
  detail.innerHTML = `<div class="faint">${esc(u.loadingReport)}</div>`;
  const r = await getJSON(`${API}/update-reports/${encodeURIComponent(id)}`);
  if (mine !== updDetailRequest || location.hash !== expectedHash) return;
  const target = document.getElementById("upd-detail");
  if (!target) return;
  if (!r || r.error) {
    target.innerHTML = `<div class="empty">${esc(u.unavailable)}</div>`;
    return;
  }
  const cap = (arr, n) => arr.slice(0, n);
  const safeStr = (v) =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
  const addedAll = (Array.isArray(r.added) ? r.added : []).filter((s) => s && typeof s === "object" && !Array.isArray(s));
  const added = addedAll.filter((s) => !s.updated);
  const totalNew = typeof r.newCount === "number" && r.newCount > added.length ? r.newCount : added.length;
  const shownAdded = cap(added, 60);
  const updatedCount =
    typeof r.updatedCount === "number" ? r.updatedCount : addedAll.filter((s) => Boolean(s.updated)).length;
  const isIncrementalReport = r.pipeline === "daily-refresh-v3" || r.pipeline === "daily-refresh-v4";
  const deleted = (Array.isArray(r.deleted) ? r.deleted : []).filter(
    (s) => s && typeof s === "object" && !Array.isArray(s),
  );
  const stagesObj = r.stages && typeof r.stages === "object" && !Array.isArray(r.stages) ? r.stages : {};
  const stageEntries = Object.entries(stagesObj).filter(
    ([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  );
  const churnKey = (s) => `${safeStr(s.name)}|${safeStr(s.source)}`.toLowerCase();
  const addedKeySet = new Set(addedAll.map(churnKey));
  const isChurn = (s) =>
    /not a removal|merged into/.test(safeStr(s.reason)) || (!safeStr(s.reason) && addedKeySet.has(churnKey(s)));
  const skillRow = (s) => {
    const src = safeStr(s.source);
    const ac = safeStr(s.assetClass);
    return `<div class="rep-skill"><span class="badge-src ${srcClass(src)}">${esc(src || "?")}</span>${ac ? `<span class="badge-ac">${esc(ac)}</span>` : ""}<span>${esc(safeStr(s.name))}</span></div>`;
  };
  const churned = deleted.filter(isChurn);
  const removed = deleted.filter((s) => !isChurn(s));
  const summaryUpdatedCount = updatedCount > 0 ? updatedCount : churned.length;
  const summaryRemovedCount =
    typeof r.removedRealCount === "number"
      ? r.removedRealCount
      : Array.isArray(r.deleted)
        ? removed.length
        : (typeof r.deletedCount === "number" && !isIncrementalReport ? r.deletedCount : 0);

  target.innerHTML = `
    <h2>${esc(u.reportPrefix)}${esc(safeStr(r.runAt) || id)}</h2>
    <div class="rep-meta">${esc(u.colCorpus)} ${esc(r.corpusBefore ?? "—")} → ${esc(r.corpusAfter ?? "—")} (${esc(u.colNet)} ${r.netDelta >= 0 ? "+" : ""}${esc(r.netDelta ?? "—")})${summaryUpdatedCount > 0 ? ` · ${esc(summaryUpdatedCount)} ${esc(u.updatedCountLabel || "updated")}` : ""}${summaryRemovedCount > 0 ? ` · ${esc(summaryRemovedCount)} ${esc(u.removedCountLabel || "removed")}` : ""} · ${esc(u.evaluatedLabel || "evaluated")} ${esc(r.classifiedNew ?? 0)}</div>
    ${
      r.summaryOnly
        ? `<div class="faint">${esc(u.summaryOnlyNote)}</div>`
        : `
    <div class="rep-meta" style="margin-top:8px">
      <div class="rep-stages">${stageEntries.map(([k, v]) => `<span class="pill ${v === "ok" ? "ok" : ""}">${esc(k)}: ${esc(v)}</span>`).join("")}</div>
    </div>
    <h3 style="margin-top:12px">${esc(u.addedHeading)} (${esc(totalNew)})</h3>
    <div class="rep-list">${shownAdded.length ? shownAdded.map(skillRow).join("") : `<span class="faint">${esc(u.noneThisRun)}</span>`}</div>
    ${totalNew > shownAdded.length ? `<div class="faint">…+${esc(totalNew - shownAdded.length)}</div>` : ""}`
    }
    <div class="faint rep-foot">${esc(u.autoGenerated)}</div>`;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function renderConnect() {
  syncNav("connect");
  trackEvent("page_view", { page: "connect", uiLang });
  const d = L();
  const c = d.connect || EN_DICT.connect;
  let activeMcpTab = CONNECT_MCP_TABS[0][0];
  const valuePillars = c.valuePillars || EN_DICT.connect.valuePillars;
  const prompts = c.starterPrompts || EN_DICT.connect.starterPrompts;
  const trustCards = c.trustCards || EN_DICT.connect.trustCards;
  const restSearchCmd =
    'curl -fsSG https://skillplexity.com/api/objects/search \\\n  --data-urlencode "q=hedge fund 13F institutional holdings" \\\n  --data "market=US&accessTier=free&limit=5"';
  const restInterfacesCmd =
    'curl -fsSG https://skillplexity.com/api/interfaces \\\n  --data-urlencode "q=free US SEC 13F filings" \\\n  --data "accessTier=free&limit=5"';
  const restInstallCmd =
    'curl -fsSG "https://skillplexity.com/api/objects/<objectId>/install?agent=codex"';
  const mcpNoteFor = (id) => c.mcpNotes?.[id] || EN_DICT.connect.mcpNotes[id] || "";

  app.innerHTML = `<div class="wrap connect-wrap">
    <div class="connect-hero">
      <div class="hero-eyebrow">${esc(c.eyebrow)}</div>
      <h1>${esc(c.title)}</h1>
      <p>${esc(c.subtitle)}</p>
      <div class="connect-pillars">
        ${valuePillars
          .map(
            ([title, desc]) => `<div class="connect-pillar">
          <h3>${esc(title)}</h3>
          <p>${esc(desc)}</p>
        </div>`,
          )
          .join("")}
      </div>
    </div>

    <section class="connect-card">
      <div class="connect-card-head">
        <div>
          <div class="connect-step">${esc(c.mcpStep || EN_DICT.connect.mcpStep)}</div>
          <h2>${esc(c.mcpTitle || EN_DICT.connect.mcpTitle)}</h2>
        </div>
        <span class="pill ok">https://skillplexity.com/mcp</span>
      </div>
      <p class="connect-card-desc">${esc(c.mcpDesc || EN_DICT.connect.mcpDesc)}</p>
      <div class="tab-row" role="tablist" aria-label="MCP client">
        ${CONNECT_MCP_TABS.map(([id, label], idx) => `<button type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" class="tab-btn${idx === 0 ? " active" : ""}" data-mcp-tab="${esc(id)}">${esc(label)}</button>`).join("")}
      </div>
      <div class="code-block">
        <pre id="connect-mcp-cmd">${esc(CONNECT_MCP_TABS[0][2])}</pre>
        <button type="button" id="connect-mcp-copy" class="copy-btn">${esc(d.copy)}</button>
      </div>
      <div class="connect-note" id="connect-mcp-note">${esc(mcpNoteFor(CONNECT_MCP_TABS[0][0]))}</div>
      <div class="tool-list">
        <div class="tool-item">
          <code>search_skills</code>
          <p>${esc(c.toolSearchDesc)}</p>
        </div>
        <div class="tool-item">
          <code>inspect_skills</code>
          <p>${esc(c.toolGetDesc)}</p>
        </div>
        <div class="tool-item">
          <code>search_interfaces</code>
          <p>${esc(c.toolInterfacesDesc || EN_DICT.connect.toolInterfacesDesc)}</p>
        </div>
      </div>
    </section>

    <section class="connect-card">
      <div class="connect-card-head">
        <div>
          <div class="connect-step">${esc(c.promptsStep || EN_DICT.connect.promptsStep)}</div>
          <h2>${esc(c.promptsTitle || EN_DICT.connect.promptsTitle)}</h2>
        </div>
      </div>
      <p class="connect-card-desc">${esc(c.promptsDesc || EN_DICT.connect.promptsDesc)}</p>
      <div class="prompt-list">
        ${prompts
          .map(
            ([tag, text], idx) => `<div class="prompt-card">
            <div class="prompt-text">\u201c${esc(text)}\u201d</div>
            <div class="prompt-foot">
              <span class="prompt-tag">${esc(tag)}</span>
              <button type="button" class="copy-btn" data-prompt-idx="${idx}">${esc(d.copyPrompt)}</button>
            </div>
          </div>`,
          )
          .join("")}
      </div>
    </section>

    <section class="connect-card">
      <div class="connect-card-head">
        <div>
          <div class="connect-step">${esc(c.skillStep || EN_DICT.connect.skillStep)}</div>
          <h2>${esc(c.skillTitle || EN_DICT.connect.skillTitle)}</h2>
        </div>
        <span class="pill">${esc(c.skillBadge || EN_DICT.connect.skillBadge)}</span>
      </div>
      <p class="connect-card-desc">${esc(c.skillDesc || EN_DICT.connect.skillDesc)}</p>
      <div class="code-bar">
        <code id="connect-skill-cmd">${esc(DISCOVERY_SKILL_CMD)}</code>
        <button type="button" id="connect-skill-copy" class="copy-btn">${esc(d.copy)}</button>
      </div>
      <div class="connect-note">${esc(c.skillNote || EN_DICT.connect.skillNote)}</div>
    </section>

    <section class="connect-card">
      <div class="connect-card-head">
        <div>
          <div class="connect-step">${esc(c.restStep || EN_DICT.connect.restStep)}</div>
          <h2>${esc(c.restTitle || EN_DICT.connect.restTitle)}</h2>
        </div>
        <a href="https://github.com/tonyyong/skillplexity/blob/main/docs/api.md" target="_blank" rel="noopener noreferrer">${esc(c.restLink || EN_DICT.connect.restLink)}</a>
      </div>
      <p class="connect-card-desc">${esc(c.restDesc || EN_DICT.connect.restDesc)}</p>
      <div class="code-block" style="margin-bottom:10px">
        <pre>${esc(restSearchCmd)}</pre>
        <button type="button" id="connect-rest-search-copy" class="copy-btn">${esc(d.copy)}</button>
      </div>
      <div class="code-block" style="margin-bottom:10px">
        <pre>${esc(restInterfacesCmd)}</pre>
        <button type="button" id="connect-rest-interfaces-copy" class="copy-btn">${esc(d.copy)}</button>
      </div>
      <div class="code-block">
        <pre>${esc(restInstallCmd)}</pre>
        <button type="button" id="connect-rest-install-copy" class="copy-btn">${esc(d.copy)}</button>
      </div>
    </section>

    <section class="connect-card">
      <div class="connect-step">${esc(c.trustEyebrow)}</div>
      <h2>${esc(c.trustTitle)}</h2>
      <div class="trust-grid">
        ${trustCards
          .map(
            ([title, desc]) => `<div class="trust-card">
          <h3>${esc(title)}</h3>
          <p>${esc(desc)}</p>
        </div>`,
          )
          .join("")}
      </div>
    </section>
  </div>`;

  document.querySelectorAll('.tab-row[role="tablist"]').forEach((tl) => bindTablistKeyboard(tl));
  $("#connect-skill-copy")?.addEventListener("click", (e) => {
    trackEvent("copy_install", { target: "connect_skill", uiLang });
    copyText(DISCOVERY_SKILL_CMD, e.currentTarget);
  });

  document.querySelectorAll("[data-prompt-idx]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const entry = prompts[Number(btn.dataset.promptIdx)];
      if (entry) {
        trackEvent("copy_install", { target: "starter_prompt", uiLang });
        copyText(entry[1], e.currentTarget);
      }
    });
  });

  document.querySelectorAll("[data-mcp-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.mcpTab;
      const entry = CONNECT_MCP_TABS.find((t) => t[0] === id);
      if (!entry) return;
      activeMcpTab = id;
      document.querySelectorAll("[data-mcp-tab]").forEach((b) => {
        const isActive = b.dataset.mcpTab === id;
        b.classList.toggle("active", isActive);
        b.setAttribute("aria-selected", isActive ? "true" : "false");
      });
      const cmdEl = $("#connect-mcp-cmd");
      const noteEl = $("#connect-mcp-note");
      if (cmdEl) cmdEl.textContent = entry[2];
      if (noteEl) noteEl.textContent = mcpNoteFor(id);
    });
  });
  $("#connect-mcp-copy")?.addEventListener("click", (e) => {
    const entry = CONNECT_MCP_TABS.find((t) => t[0] === activeMcpTab) || CONNECT_MCP_TABS[0];
    trackEvent("copy_install", { target: "connect_mcp", provider: activeMcpTab, uiLang });
    copyText(entry[2], e.currentTarget);
  });

  $("#connect-rest-search-copy")?.addEventListener("click", (e) => {
    trackEvent("copy_install", { target: "connect_rest", uiLang });
    copyText(restSearchCmd, e.currentTarget);
  });
  $("#connect-rest-interfaces-copy")?.addEventListener("click", (e) => {
    trackEvent("copy_install", { target: "connect_rest", uiLang });
    copyText(restInterfacesCmd, e.currentTarget);
  });
  $("#connect-rest-install-copy")?.addEventListener("click", (e) => {
    trackEvent("copy_install", { target: "connect_rest", uiLang });
    copyText(restInstallCmd, e.currentTarget);
  });
}

async function renderInterfaces() {
  syncNav("interfaces");
  const hashQuery = location.hash.split("?")[1] || "";
  let focusInterfaceId = "";
  if (hashQuery) {
    const sp = new URLSearchParams(hashQuery);
    if (sp.has("id")) {
      focusInterfaceId = (sp.get("id") || "").trim().toLowerCase();
      ifaceState.q = "";
      ifaceState.accessTier = "";
      ifaceState.market = "";
      ifaceState.kind = "";
      ifaceState.verificationStatus = "";
      ifaceState.page = 1;
    } else if (sp.has("q")) {
      ifaceState.q = sp.get("q") || "";
      ifaceState.accessTier = "";
      ifaceState.market = "";
      ifaceState.kind = "";
      ifaceState.verificationStatus = "";
      ifaceState.page = 1;
    }
  }
  trackEvent("page_view", { page: "interfaces", uiLang });
  const d = L();
  const idict = d.interfaces || EN_DICT.interfaces;
  const samples = idict.samples || EN_DICT.interfaces.samples;

  const optsHtml = (keys, labelFn, selected) =>
    keys
      .map((k) => `<option value="${esc(k)}" ${k === selected ? "selected" : ""}>${esc(labelFn(k))}</option>`)
      .join("");

  app.innerHTML = `<div class="wrap">
    <section class="lib-hero">
      <h1 class="hero-title">${esc(idict.title || EN_DICT.interfaces.title)}</h1>
      <div class="hero-meta"><span id="iface-total-count">\u2014</span> ${esc(idict.subtitleSuffix || EN_DICT.interfaces.subtitleSuffix)}</div>
      <form id="iface-search-form" class="lib-search-box" role="search">
        <input id="iface-q" type="search" value="${esc(ifaceState.q)}" placeholder="${esc(idict.searchPlaceholder || EN_DICT.interfaces.searchPlaceholder)}" autocomplete="off" />
        ${ifaceState.q ? `<button type="button" id="iface-clear" class="clear-btn" aria-label="${esc(d.clearSearch)}">\u2715</button>` : ""}
        <button type="submit">${esc(d.searchBtn)}</button>
      </form>
      <div class="hero-samples">
        <span class="try-label">${esc(d.tryLabel)}</span>
        ${samples.map((s) => `<button type="button" class="sample-chip" data-iface-sample="${esc(s)}">${esc(s)}</button>`).join("")}
      </div>
    </section>
    <div class="iface-filters">
      <select id="iface-tier" class="sort" aria-label="${esc(labelOf("accessTiers", ""))}">${optsHtml(LIB_ACCESS_TIER_KEYS, (k) => labelOf("accessTiers", k), ifaceState.accessTier)}</select>
      <select id="iface-market" class="sort" aria-label="${esc(labelOf("markets", ""))}">${optsHtml(LIB_MARKET_KEYS, (k) => labelOf("markets", k), ifaceState.market)}</select>
      <select id="iface-kind" class="sort" aria-label="${esc(idict.allKinds || EN_DICT.interfaces.allKinds)}">${optsHtml(IFACE_KIND_KEYS, (k) => (k ? idict.kinds?.[k] || EN_DICT.interfaces.kinds[k] || k : idict.allKinds || EN_DICT.interfaces.allKinds), ifaceState.kind)}</select>
      <select id="iface-status" class="sort" aria-label="${esc(idict.allVerification || EN_DICT.interfaces.allVerification)}">${optsHtml(IFACE_STATUS_KEYS, (k) => (k ? idict.verificationStatuses?.[k] || EN_DICT.interfaces.verificationStatuses[k] || k : idict.allVerification || EN_DICT.interfaces.allVerification), ifaceState.verificationStatus)}</select>
    </div>
    <div class="lib-meta-row"><span id="iface-meta">${esc(idict.loading || EN_DICT.interfaces.loading)}</span></div>
    <div id="iface-grid" class="grid"></div>
    <div id="iface-pager" class="pager"></div>
  </div>`;

  const renderDrawerHtml = (det) => {
    const pkgs = [
      ...(det.packageNames?.pip || []).map((p) => `pip:${p}`),
      ...(det.packageNames?.npm || []).map((p) => `npm:${p}`),
    ];
    const skillsHtml =
      det.linkedSkills?.items?.length > 0
        ? `<div class="iface-drawer-skills">${det.linkedSkills.items
            .map(
              (sk) =>
                `<a class="iface-skill-link" href="${objectHref(sk.objectId)}" data-stop-card="1">${esc(sk.name)}</a>`,
            )
            .join("")}</div>`
        : `<span class="faint">${esc(idict.noLinkedSkills || EN_DICT.interfaces.noLinkedSkills)}</span>`;
    return [
      det.freeTierLimits
        ? `<div class="iface-drawer-row"><strong>${esc(idict.limitsLabel || EN_DICT.interfaces.limitsLabel)}:</strong>${esc(det.freeTierLimits)}</div>`
        : "",
      det.envVarPatterns?.length
        ? `<div class="iface-drawer-row"><strong>${esc(idict.envVarsLabel || EN_DICT.interfaces.envVarsLabel)}:</strong><code>${esc(det.envVarPatterns.join(", "))}</code></div>`
        : "",
      pkgs.length
        ? `<div class="iface-drawer-row"><strong>${esc(idict.packagesLabel || EN_DICT.interfaces.packagesLabel)}:</strong><code>${esc(pkgs.join(", "))}</code></div>`
        : "",
      det.baseHosts?.length
        ? `<div class="iface-drawer-row"><strong>${esc(idict.hostsLabel || EN_DICT.interfaces.hostsLabel)}:</strong><code>${esc(det.baseHosts.slice(0, 5).join(", "))}</code></div>`
        : "",
      `<div class="iface-drawer-row"><strong>${esc(idict.topSkillsLabel || EN_DICT.interfaces.topSkillsLabel)} (${det.linkedSkillCount || 0}):</strong>${skillsHtml}</div>`,
    ]
      .filter(Boolean)
      .join("");
  };

  const loadList = async () => {
    const req = ++ifaceRequest;
    const gridEl = $("#iface-grid");
    const metaEl = $("#iface-meta");
    const pagerEl = $("#iface-pager");
    if (metaEl) metaEl.textContent = idict.loading || EN_DICT.interfaces.loading;

    let data = null;
    let preloadedDetail = null;
    if (focusInterfaceId) {
      const validFocusId = /^[a-z0-9][a-z0-9-]{0,79}$/.test(focusInterfaceId);
      const det = validFocusId
        ? await getJSON(`${API}/api/interfaces/${encodeURIComponent(focusInterfaceId)}?limit=12`)
        : null;
      if (req !== ifaceRequest) return;
      if (det && typeof det.interfaceId === "string") {
        preloadedDetail = det;
        data = { total: 1, page: 1, limit: 24, hasMore: false, results: [det] };
      } else {
        data = { total: 0, page: 1, limit: 24, hasMore: false, results: [] };
      }
    } else {
      const qs = new URLSearchParams();
      if (ifaceState.q.trim()) qs.set("q", ifaceState.q.trim());
      if (ifaceState.accessTier) qs.set("accessTier", ifaceState.accessTier);
      if (ifaceState.market) qs.set("market", ifaceState.market);
      if (ifaceState.kind) qs.set("kind", ifaceState.kind);
      if (ifaceState.verificationStatus) qs.set("verificationStatus", ifaceState.verificationStatus);
      qs.set("page", String(ifaceState.page));
      qs.set("limit", "24");
      data = await getJSON(`${API}/api/interfaces?${qs.toString()}`);
      if (req !== ifaceRequest) return;
    }

    if (!data) {
      if (metaEl) metaEl.textContent = d.searchUnavailable;
      if (gridEl) gridEl.innerHTML = "";
      return;
    }

    if (typeof data.page === "number" && data.page >= 1) {
      ifaceState.page = data.page;
    }
    const totalEl = $("#iface-total-count");
    if (totalEl && (!focusInterfaceId && !ifaceState.q && !ifaceState.accessTier && !ifaceState.market && !ifaceState.kind && !ifaceState.verificationStatus)) {
      totalEl.textContent = fmt(data.total);
    } else if (totalEl && totalEl.textContent === "\u2014") {
      getJSON(`${API}/stats`).then((st) => {
        if (st?.totalInterfaces && totalEl) totalEl.textContent = fmt(st.totalInterfaces);
      });
    }

    if (metaEl) {
      if (focusInterfaceId) {
        const focusLabel = preloadedDetail
          ? idict.focusedMeta || EN_DICT.interfaces.focusedMeta
          : idict.empty || EN_DICT.interfaces.empty;
        metaEl.innerHTML = `${esc(focusLabel)} \u00b7 <a href="#/interfaces" id="iface-show-all">${esc(idict.showAllBtn || EN_DICT.interfaces.showAllBtn)}</a>`;
        $("#iface-show-all")?.addEventListener("click", (e) => {
          e.preventDefault();
          focusInterfaceId = "";
          clearHashQuery();
          void loadList();
        });
      } else {
        metaEl.textContent = `${fmt(data.total)} ${idict.unit || EN_DICT.interfaces.unit}`;
      }
    }

    const items = data.results || [];
    if (!items.length) {
      if (gridEl) gridEl.innerHTML = `<p class="faint">${esc(idict.empty || EN_DICT.interfaces.empty)}</p>`;
      if (pagerEl) pagerEl.innerHTML = "";
      return;
    }

    if (gridEl) {
      gridEl.innerHTML = items
        .map((it) => {
          const statusCls =
            it.verificationStatus === "l3_live_verified"
              ? "b-l3"
              : it.verificationStatus === "l2_endpoint_reachable"
                ? "b-l2"
                : it.verificationStatus === "l0_unreachable"
                  ? "b-l0"
                  : "b-l1";
          const statusLabel =
            idict.verificationStatuses?.[it.verificationStatus] ||
            EN_DICT.interfaces.verificationStatuses[it.verificationStatus] ||
            it.verificationStatus;
          const kindLabel = idict.kinds?.[it.kind] || EN_DICT.interfaces.kinds[it.kind] || it.kind;
          const authLabel = idict.authTypes?.[it.authType] || EN_DICT.interfaces.authTypes[it.authType] || it.authType;
          const sideLabel =
            it.sideEffectClass && it.sideEffectClass !== "read_only_data"
              ? idict.sideEffects?.[it.sideEffectClass] || EN_DICT.interfaces.sideEffects[it.sideEffectClass] || ""
              : "";
          const dsTags = Object.values(it.datasetsByTier || {}).flat().slice(0, 4);
          const docsHref = safeUrl(it.docsUrl);
          const skillsText = (idict.skillsLinked || EN_DICT.interfaces.skillsLinked).replace("{n}", String(it.linkedSkillCount || 0));
          return `<article class="card iface-card" data-iface-id="${esc(it.interfaceId)}">
            <div class="iface-card-head">
              <div>
                <h2 class="iface-card-title">${esc(it.name)}</h2>
                <div class="iface-card-id">${esc(it.interfaceId)}</div>
              </div>
              <span class="iface-badge ${statusCls}">${esc(statusLabel)}</span>
            </div>
            <div class="iface-badges">
              <span class="iface-badge">${esc(labelOf("accessTiers", it.accessTier))}</span>
              <span class="iface-badge">${esc(authLabel)}</span>
              <span class="iface-badge">${esc(kindLabel)}</span>
              ${sideLabel ? `<span class="iface-badge b-exec">${esc(sideLabel)}</span>` : ""}
            </div>
            <p class="iface-card-purpose">${esc(it.purpose)}</p>
            <div class="iface-card-tags">
              ${(it.markets || []).map((m) => `<span class="iface-tag">${esc(labelOf("markets", m))}</span>`).join("")}
              ${dsTags.map((t) => `<span class="iface-tag">${esc(t)}</span>`).join("")}
            </div>
            <div class="iface-card-foot">
              <span>${esc(skillsText)}</span>
              <span>
                ${docsHref ? `<a href="${esc(docsHref)}" target="_blank" rel="noopener noreferrer" data-stop-card="1">${esc(idict.docsLink || EN_DICT.interfaces.docsLink)}</a> \u00b7 ` : ""}
                <button type="button" class="copy-btn" data-toggle-iface="${esc(it.interfaceId)}">${esc(idict.detailsBtn || EN_DICT.interfaces.detailsBtn)}</button>
              </span>
            </div>
            <div class="iface-drawer" id="drawer-${esc(it.interfaceId)}" hidden></div>
          </article>`;
        })
        .join("");

      gridEl.querySelectorAll("[data-stop-card]").forEach((a) => {
        a.addEventListener("click", (e) => e.stopPropagation());
      });
      const toggleDrawer = async (ifaceId, btn) => {
        const drawer = $(`#drawer-${CSS.escape(ifaceId)}`);
        if (!drawer) return;
        const willOpen = drawer.hidden;
        drawer.hidden = !willOpen;
        if (btn) {
          btn.textContent = willOpen
            ? idict.hideBtn || EN_DICT.interfaces.hideBtn
            : idict.detailsBtn || EN_DICT.interfaces.detailsBtn;
        }
        if (willOpen && !drawer.dataset.loaded) {
          drawer.textContent = d.loading;
          const det = await getJSON(`${API}/api/interfaces/${encodeURIComponent(ifaceId)}?limit=8`);
          if (!det) {
            drawer.textContent = d.searchUnavailable;
            return;
          }
          drawer.dataset.loaded = "1";
          drawer.innerHTML = renderDrawerHtml(det);
          drawer.querySelectorAll("[data-stop-card]").forEach((a) => {
            a.addEventListener("click", (e) => e.stopPropagation());
          });
        }
      };
      if (preloadedDetail) {
        const focusDrawer = $(`#drawer-${CSS.escape(preloadedDetail.interfaceId)}`);
        const focusBtn = gridEl.querySelector(`[data-toggle-iface="${CSS.escape(preloadedDetail.interfaceId)}"]`);
        if (focusDrawer) {
          focusDrawer.hidden = false;
          focusDrawer.dataset.loaded = "1";
          focusDrawer.innerHTML = renderDrawerHtml(preloadedDetail);
          focusDrawer.querySelectorAll("[data-stop-card]").forEach((a) => {
            a.addEventListener("click", (e) => e.stopPropagation());
          });
        }
        if (focusBtn) {
          focusBtn.textContent = idict.hideBtn || EN_DICT.interfaces.hideBtn;
        }
      }
      gridEl.querySelectorAll("[data-toggle-iface]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          void toggleDrawer(btn.dataset.toggleIface, btn);
        });
      });
      gridEl.querySelectorAll(".iface-card").forEach((card) => {
        card.addEventListener("click", () => {
          const id = card.dataset.ifaceId;
          const btn = card.querySelector("[data-toggle-iface]");
          if (id) void toggleDrawer(id, btn);
        });
      });
    }

    if (pagerEl) {
      const totalPages = Math.max(1, Math.ceil((data.total || 0) / (data.limit || 24)));
      if (totalPages <= 1) {
        pagerEl.innerHTML = "";
      } else {
        pagerEl.innerHTML = `<button type="button" id="iface-prev" ${ifaceState.page <= 1 ? "disabled" : ""}>${esc(d.prevPage)}</button>
          <span class="pager-info">${esc(d.pageLabel)} ${ifaceState.page} ${esc(d.ofLabel)} ${totalPages} ${esc(d.pagesUnit)}</span>
          <button type="button" id="iface-next" ${!data.hasMore ? "disabled" : ""}>${esc(d.nextPage)}</button>`;
        $("#iface-prev")?.addEventListener("click", () => {
          if (ifaceState.page > 1) {
            ifaceState.page -= 1;
            void loadList();
            window.scrollTo(0, 0);
          }
        });
        $("#iface-next")?.addEventListener("click", () => {
          if (data.hasMore) {
            ifaceState.page += 1;
            void loadList();
            window.scrollTo(0, 0);
          }
        });
      }
    }
  };

  const clearHashQuery = () => {
    focusInterfaceId = "";
    if (location.hash.includes("?")) {
      history.replaceState(null, "", "#/interfaces");
    }
  };
  $("#iface-search-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    clearHashQuery();
    ifaceState.q = ($("#iface-q")?.value || "").trim();
    ifaceState.page = 1;
    void loadList();
  });
  $("#iface-clear")?.addEventListener("click", () => {
    clearHashQuery();
    ifaceState.q = "";
    ifaceState.page = 1;
    void renderInterfaces();
  });
  document.querySelectorAll("[data-iface-sample]").forEach((btn) => {
    btn.addEventListener("click", () => {
      clearHashQuery();
      ifaceState.q = btn.dataset.ifaceSample || "";
      ifaceState.accessTier = "";
      ifaceState.market = "";
      ifaceState.kind = "";
      ifaceState.verificationStatus = "";
      ifaceState.page = 1;
      const inp = $("#iface-q");
      if (inp) inp.value = ifaceState.q;
      ["#iface-tier", "#iface-market", "#iface-kind", "#iface-status"].forEach((sel) => {
        const el = $(sel);
        if (el) el.value = "";
      });
      void loadList();
    });
  });
  $("#iface-tier")?.addEventListener("change", (e) => {
    clearHashQuery();
    ifaceState.accessTier = e.target.value;
    ifaceState.page = 1;
    void loadList();
  });
  $("#iface-market")?.addEventListener("change", (e) => {
    clearHashQuery();
    ifaceState.market = e.target.value;
    ifaceState.page = 1;
    void loadList();
  });
  $("#iface-kind")?.addEventListener("change", (e) => {
    clearHashQuery();
    ifaceState.kind = e.target.value;
    ifaceState.page = 1;
    void loadList();
  });
  $("#iface-status")?.addEventListener("change", (e) => {
    clearHashQuery();
    ifaceState.verificationStatus = e.target.value;
    ifaceState.page = 1;
    void loadList();
  });

  await loadList();
}

function route() {
  const h = location.hash.replace(/^#/, "").split("?")[0] || "/";
  const m = h.match(/^\/skill\/(.+)$/);
  const om = h.match(/^\/object\/([^/]+)(?:\/([^/]+))?$/);
  if (m) {
    syncNav("library");
    const legacyId = safeDecode(m[1]);
    const expectedHash = location.hash;
    getJSON(`${API}/objects/resolve?skillId=${encodeURIComponent(legacyId)}`).then((resolved) => {
      if (location.hash !== expectedHash) return;
      if (resolved?.objectId) renderObject(resolved.objectId, resolved.versionId || "");
      else renderDetail(legacyId);
    });
  } else if (om) {
    syncNav("library");
    renderObject(safeDecode(om[1]), om[2] ? safeDecode(om[2]) : "");
  } else if (h === "/interfaces") {
    void renderInterfaces();
  } else if (h === "/connect" || h === "/install") {
    renderConnect();
  } else if (h === "/updates") {
    syncNav("library");
    renderUpdates();
  } else {
    renderLibrary();
  }
  window.scrollTo(0, 0);
}

function initTheme() {
  const t = storageGet("ss-theme") || "dark";
  document.documentElement.dataset.theme = t;
  $("#theme-toggle").onclick = () => {
    const cur = document.documentElement.dataset.theme;
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    storageSet("ss-theme", next);
  };
}

function syncMobileToggleLabels() {
  const d = L();
  const activeCount = [
    lib.executionMode,
    lib.market,
    lib.assetClass,
    lib.investmentPhilosophy,
    lib.accessTier,
    lib.language,
    lib.updatedWithin,
  ].filter(Boolean).length;
  const fBtn = $("#lib-filters-toggle");
  if (fBtn) {
    const base = d.mobileFiltersBtn || EN_DICT.mobileFiltersBtn;
    fBtn.textContent = `${base}${activeCount > 0 ? ` (${activeCount})` : ""} ${mobileFiltersOpen ? "▴" : "▾"}`;
    fBtn.setAttribute("aria-expanded", mobileFiltersOpen ? "true" : "false");
    fBtn.classList.toggle("has-active", activeCount > 0);
  }
  const qBtn = $("#lib-quick-toggle");
  if (qBtn) {
    const qBase = d.mobileQuickBtn || EN_DICT.mobileQuickBtn;
    qBtn.textContent = `${qBase} ${mobileQuickOpen ? "▴" : "▾"}`;
    qBtn.setAttribute("aria-expanded", mobileQuickOpen ? "true" : "false");
  }
}

function updateBrowseNote(noteEl, total) {
  const d = L();
  const nonLangActive = Boolean(
    lib.market || lib.assetClass || lib.executionMode || lib.investmentPhilosophy || lib.accessTier || lib.updatedWithin,
  );
  const totalBadge = liveCatalogTotal && liveCatalogTotal > total ? formatCountBadge(liveCatalogTotal) : null;
  if (lib.language && !nonLangActive && totalBadge) {
    const langLabel = labelOf("languages", lib.language);
    noteEl.textContent = (d.filteredLangNote || EN_DICT.filteredLangNote)
      .replace("{n}", fmt(total))
      .replace("{lang}", langLabel)
      .replace("{total}", totalBadge);
    return;
  }
  if ((nonLangActive || lib.language) && totalBadge) {
    noteEl.textContent = (d.filteredMatchNote || EN_DICT.filteredMatchNote)
      .replace("{n}", fmt(total))
      .replace("{total}", totalBadge);
    return;
  }
  noteEl.textContent = `${fmt(total)} ${d.skillsUnit}`;
}

function initLangSwitch() {
  $("#lang-toggle")?.addEventListener("click", () => {
    setUiLang(uiLang === "zh" ? "en" : "zh");
  });
}

async function boot() {
  initTheme();
  initLangSwitch();
  if (uiLang === "zh") {
    const loaded = await loadZhDict();
    if (!loaded) uiLang = "en";
  } else {
    loadZhDict();
  }
  applyStaticChrome();
  window.addEventListener("hashchange", route);
  route();
}

boot();
