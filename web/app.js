const API = "";
const $ = (s, r = document) => r.querySelector(s);
const app = $("#app");

const fmt = (n) => {
  n = +n || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[m]));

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
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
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
  let inUl = false;
  let inOl = false;
  let inTable = false;
  let inQuote = false;
  let tableRows = [];

  const closeLists = () => {
    if (inUl) {
      html += "</ul>";
      inUl = false;
    }
    if (inOl) {
      html += "</ol>";
      inOl = false;
    }
  };
  const closeQuote = () => {
    if (inQuote) {
      html += "</blockquote>";
      inQuote = false;
    }
  };
  const inline = (s) =>
    s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\\([*_])/g, "$1")
      .replace(
        /\[([^\]]+)\]\((https?:[^)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
      );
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
    if (/^[-*]\s+/.test(line)) {
      closeTable();
      closeQuote();
      if (!inUl) {
        html += "<ul>";
        inUl = true;
      }
      html += `<li>${inline(line.replace(/^[-*]\s+/, ""))}</li>`;
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      closeTable();
      closeQuote();
      if (!inOl) {
        html += "<ol>";
        inOl = true;
      }
      html += `<li>${inline(line.replace(/^\d+\.\s+/, ""))}</li>`;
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

const lib = {
  q: "",
  market: "",
  assetClass: "",
  contentType: "",
  family: "",
  accessPricing: "",
  language: "",
  updatedWithin: "",
  page: 1,
};

const LIB_MARKETS = [["CN_A", "CN_A"], ["HK", "HK"], ["US", "US"], ["CA", "CA"], ["GLOBAL", "Global"]];
const MARKET_LABEL = { CN_A: "CN_A", HK: "HK", US: "US", CA: "CA", GLOBAL: "Global" };
const LIB_ASSETS = [
  ["", "Any asset class"],
  ["stock", "Stock"],
  ["fund_etf", "Fund / ETF"],
  ["bond", "Bond"],
  ["option", "Option"],
  ["futures", "Futures"],
  ["commodity", "Commodity"],
  ["crypto", "Crypto"],
  ["fx", "FX"],
];
const ASSET_LABEL = {
  stock: "Stock",
  fund_etf: "Fund / ETF",
  bond: "Bond",
  option: "Option",
  futures: "Futures",
  commodity: "Commodity",
  crypto: "Crypto",
  fx: "FX",
};
const LIB_TYPES = [
  ["", "Any skill category"],
  ["tool", "Tools"],
  ["knowledge", "Methodology"],
  ["hybrid", "Hybrid"],
];
const CATEGORY_LABEL = { tool: "Tool", knowledge: "Methodology", hybrid: "Hybrid" };
const LIB_FAMILIES = [
  ["", "Any investment philosophy"],
  ["value", "Value"],
  ["growth", "Growth"],
  ["indexing", "Indexing"],
  ["arbitrage", "Arbitrage"],
  ["market-timing", "Timing"],
  ["charting", "Charting"],
  ["information", "Info-driven"],
  ["alternatives", "Alternatives"],
  ["Neutral", "Neutral"],
];
const LIB_PRICING_TIERS = [
  ["", "Any pricing"],
  ["free", "Free"],
  ["free_with_key", "Free with Key"],
  ["freemium", "Freemium"],
  ["paid", "Paid"],
];
const LIB_LANGUAGES = [
  ["", "Any language"],
  ["en", "English"],
  ["zh", "Chinese"],
  ["es", "Spanish"],
  ["fr", "French"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["other", "Other"],
];
const LIB_UPDATED = [
  ["", "Any updated"],
  ["1d", "Last 24 hours"],
  ["7d", "Last 7 days"],
  ["30d", "Last 30 days"],
  ["90d", "Past 3 months"],
];
const LANG_LABEL = {
  en: "English",
  zh: "Chinese",
  es: "Spanish",
  fr: "French",
  ja: "Japanese",
  ko: "Korean",
  other: "Other",
};
const PRICING_LABEL = {
  free: "Free",
  free_with_key: "Free with Key",
  freemium: "Freemium",
  paid: "Paid",
};

const pricingOf = (t) => {
  if (t?.accessPricing && PRICING_LABEL[t.accessPricing]) return t.accessPricing;
  const auth = t?.authTier || "no";
  const cost = t?.costStatus || "free";
  if (cost === "paid") return "paid";
  if (cost === "freemium") return "freemium";
  return auth === "no" ? "free" : "free_with_key";
};

const objectHref = (id) => `#/object/${encodeURIComponent(id)}`;
let libRequest = 0;
let objRequest = 0;
let mdRequest = 0;
let fileInspectionEnabledPromise = null;

function isFileInspectionEnabled() {
  if (!fileInspectionEnabledPromise) {
    fileInspectionEnabledPromise = getJSON(`${API}/health`)
      .then((h) => Boolean(h && h.fileInspectionEnabled === true))
      .catch(() => false);
  }
  return fileInspectionEnabledPromise;
}

async function renderLibrary() {
  app.innerHTML = `<div class="wrap">
    <div class="lib-hero">
      <form id="lib-form" class="lib-search-box">
        <input id="lib-q" type="search" placeholder="Search investment skills, markets, indicators, APIs…" value="${esc(lib.q)}" autocomplete="off" />
        <button type="button" id="lib-clear-q" class="lib-clear-btn" aria-label="Clear search"${lib.q ? "" : " hidden"}>✕</button>
        <button type="submit">Search</button>
      </form>
    </div>
    <div class="lib-filters">
      <select id="lib-type" class="sort">${LIB_TYPES.map(([v, l]) => `<option value="${v}" ${lib.contentType === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="lib-market" class="sort">${[["", "Any market"], ...LIB_MARKETS].map(([v, l]) => `<option value="${v}" ${lib.market === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="lib-asset" class="sort">${LIB_ASSETS.map(([v, l]) => `<option value="${v}" ${lib.assetClass === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="lib-family" class="sort">${LIB_FAMILIES.map(([v, l]) => `<option value="${v}" ${lib.family === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="lib-pricing" class="sort">${LIB_PRICING_TIERS.map(([v, l]) => `<option value="${v}" ${lib.accessPricing === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="lib-lang" class="sort">${LIB_LANGUAGES.map(([v, l]) => `<option value="${v}" ${lib.language === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <select id="lib-updated" class="sort">${LIB_UPDATED.map(([v, l]) => `<option value="${v}" ${lib.updatedWithin === v ? "selected" : ""}>${l}</option>`).join("")}</select>
    </div>
    <div class="lib-meta-row">
      <span id="lib-note"></span>
      <a href="#/updates">Daily refresh report →</a>
    </div>
    <div id="lib-results"></div>
    <div id="lib-pager" class="pager"></div>
  </div>`;

  const resetLoad = () => {
    lib.page = 1;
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
  $("#lib-type").addEventListener("change", (e) => { lib.contentType = e.target.value; resetLoad(); });
  $("#lib-family").addEventListener("change", (e) => { lib.family = e.target.value; resetLoad(); });
  $("#lib-pricing").addEventListener("change", (e) => { lib.accessPricing = e.target.value; resetLoad(); });
  $("#lib-lang").addEventListener("change", (e) => { lib.language = e.target.value; resetLoad(); });
  $("#lib-updated").addEventListener("change", (e) => { lib.updatedWithin = e.target.value; resetLoad(); });
  await loadLibrary();
}

async function loadLibrary() {
  const mine = ++libRequest;
  const p = new URLSearchParams({ page: String(lib.page), limit: "24" });
  if (lib.q) p.set("q", lib.q);
  if (lib.market) p.set("market", lib.market);
  if (lib.assetClass) p.set("assetClass", lib.assetClass);
  if (lib.contentType) p.set("contentType", lib.contentType);
  if (lib.family) p.set("family", lib.family);
  if (lib.accessPricing) p.set("accessPricing", lib.accessPricing);
  if (lib.language) p.set("language", lib.language);
  if (lib.updatedWithin) p.set("updatedWithin", lib.updatedWithin);

  $("#lib-results").innerHTML = `<div class="loading">Loading skills…</div>`;
  const res = await getJSON(`${API}/objects/search?${p}`);
  if (mine !== libRequest) return;
  const el = $("#lib-results");
  const note = $("#lib-note");
  const pager = $("#lib-pager");
  if (!el || !note) return;
  if (!res) {
    el.innerHTML = `<div class="empty">Search is unavailable. Is the API running?</div>`;
    return;
  }

  const isSearchMode = res.mode === "search" || Boolean(lib.q);
  note.textContent = isSearchMode
    ? res.abstained
      ? `0 high-likelihood matches for “${lib.q}”`
      : `Page ${res.page} · ${fmt(res.data.length)} high-likelihood match${res.data.length === 1 ? "" : "es"} for “${lib.q}”${res.hasMore ? " (more available)" : ""}`
    : `${fmt(res.total)} skills`;

  if (!res.data.length) {
    el.innerHTML = `<div class="empty">${esc(res.reason || (lib.q ? `No highly relevant investment skills found for “${lib.q}”.` : "Nothing to show."))}</div>`;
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
          ? `<button id="lib-prev" ${!hasPrev ? "disabled" : ""}>‹ Prev</button><span>Page ${res.page}${hasMore ? "" : " · End of relevant matches"}</span><button id="lib-next" ${!hasMore ? "disabled" : ""}>Next ›</button>`
          : `<span>End of relevant matches</span>`;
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
          ? `<button id="lib-first" ${res.page <= 1 ? "disabled" : ""}>« First</button><button id="lib-prev" ${res.page <= 1 ? "disabled" : ""}>‹ Prev</button><span>Page <input id="lib-page-jump" class="pager-jump" type="number" min="1" max="${totalPages}" value="${res.page}" aria-label="Page number" /> of ${fmt(totalPages)}</span><button id="lib-next" ${res.page >= totalPages ? "disabled" : ""}>Next ›</button><button id="lib-last" ${res.page >= totalPages ? "disabled" : ""}>Last »</button>`
          : `<span>${fmt(res.total)} skills</span>`;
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
  const pricing = pricingOf(t);
  const pricingBadge = `<span class="badge-pricing p-${esc(pricing)}">${esc(PRICING_LABEL[pricing] || pricing)}</span>`;
  const typeBadge = t.contentType
    ? `<span class="badge-cat">${esc(CATEGORY_LABEL[t.contentType] || t.contentType)}</span>`
    : "";
  const marketBadge = markets.length
    ? `<span class="badge-mkt">${esc(markets.map((m) => MARKET_LABEL[m] || m).join(" · "))}</span>`
    : "";
  const assetBadge = assets.length
    ? `<span class="badge-ast">${esc(assets.slice(0, 2).map((a) => ASSET_LABEL[a] || a).join(" · "))}</span>`
    : "";
  const desc = h.summary || "";
  const dlCount = h.downloads ?? h.installs;
  const verRaw = String(h.versionLabel || "").trim();
  const verText = verRaw ? (/^v/i.test(verRaw) ? verRaw : `v${verRaw}`) : "";
  const updatedText = h.lastUpdated ? fmtDate(h.lastUpdated) : "";
  const metaParts = [h.author ? `@${h.author}` : "", verText, updatedText].filter(Boolean);

  return `<div class="card" data-object-id="${esc(h.objectId)}">
    <div class="card-top">
      <div class="card-title-row">
        <div class="card-name">${esc(h.name)}</div>
        ${pricingBadge}
      </div>
      ${metaParts.length ? `<div class="card-sub">${metaParts.map((p) => `<span>${esc(p)}</span>`).join('<span class="dot">·</span>')}</div>` : ""}
    </div>
    <div class="card-desc">${esc(desc)}</div>
    <div class="card-foot">
      ${typeBadge}${marketBadge}${assetBadge}
      ${dlCount ? `<span class="stat">↓ ${fmt(dlCount)}</span>` : ""}
    </div>
  </div>`;
}

async function renderDetail(id) {
  const mine = ++objRequest;
  const expectedHash = location.hash;
  app.innerHTML = `<div class="detail"><div class="loading">Loading skill…</div></div>`;
  const s = await getJSON(`${API}/skills/${encodeURIComponent(id)}`);
  if (mine !== objRequest || location.hash !== expectedHash) return;
  if (!s || s.error) {
    app.innerHTML = `<div class="detail"><a class="back" href="#/">‹ Back to skills</a><div class="empty">Skill not found.</div></div>`;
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
  app.innerHTML = `<div class="detail"><div class="loading">Loading skill…</div></div>`;
  const [v, o, allowFiles] = await Promise.all([
    getJSON(
      `${API}/objects/${encodeURIComponent(objectId)}/wiki${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`,
    ),
    getJSON(`${API}/objects/${encodeURIComponent(objectId)}`),
    isFileInspectionEnabled(),
  ]);
  if (mine !== objRequest || location.hash !== expectedHash) return;
  if (!v || v.error) {
    app.innerHTML = `<div class="detail"><a class="back" href="#/">‹ Back to skills</a><div class="empty">Skill not found.</div></div>`;
    return;
  }
  const verMatch = (v.versions || []).find((x) => x.versionId === v.versionId);
  const skillId = v.primarySkillId || verMatch?.skillId || null;
  const s = skillId ? await getJSON(`${API}/skills/${encodeURIComponent(skillId)}`) : null;
  if (mine !== objRequest || location.hash !== expectedHash) return;
  renderEnrichedDetail(s && !s.error ? s : null, v, o && !o.error ? o : null, allowFiles);
}

function objectSourceCard(os) {
  const safe = safeUrl(os.url);
  const metaRows = [
    ["platform", os.platform],
    ["url", os.url, safe],
    ["publisher", os.publisher],
    ["downloads", os.downloads != null ? fmt(os.downloads) : null],
    ["installs", os.installs != null ? fmt(os.installs) : null],
    ["last seen", os.lastSeen ? fmtDate(os.lastSeen) : null],
  ]
    .filter(([, val]) => val != null && val !== "" && val !== "—")
    .map(
      ([k, val, href]) =>
        `<tr><td class="k">${k}</td><td class="v ${!href && typeof val === "string" && val.length > 20 ? "mono" : ""}">${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(String(val).slice(0, 80))}</a>` : esc(val)}</td></tr>`,
    )
    .join("");
  return `<div class="source-card">
    <div class="sh"><span class="badge-src ${srcClass(os.platform)}">${esc(os.platform)}</span>
      ${safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer" style="font-size:13px">${esc(os.listingId || os.url)}</a>` : ""}</div>
    <table class="meta">${metaRows}</table>
  </div>`;
}

function sourceCard(src) {
  const gm = src.githubMeta ?? {};
  const meta = [
    ["platform", src.platform],
    ["url", src.url, safeUrl(src.url)],
    ["repo", src.repo],
    ["stars", gm.stars != null ? gm.stars : "—"],
    ["forks", gm.forks != null ? gm.forks : "—"],
    ["downloads", gm.downloads != null ? fmt(gm.downloads) : "—"],
    ["license", gm.license || "—"],
    ["files", (src.files ?? []).length],
  ];
  const metaHtml = meta
    .filter(([, v]) => v != null && v !== "" && v !== "—")
    .map(([k, v, href]) => {
      const val = String(v).slice(0, 80);
      const safe = safeUrl(href);
      return `<tr><td class="k">${k}</td><td class="v ${!safe && typeof v === "string" && v.length > 20 ? "mono" : ""}">${safe ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(val)}</a>` : esc(val)}</td></tr>`;
    })
    .join("");

  const safety = src.safety
    ? `<div style="margin-top:8px"><span class="pill ${src.safety.rating === "benign" ? "ok" : ""}">safety: ${esc(src.safety.rating)}</span>${(src.safety.reports || [])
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
    ? `<div style="margin-top:8px"><div class="faint" style="font-size:12px;margin-bottom:4px">AI eval (${esc(src.sourceEvaluation.source)}):</div>${Object.entries(evalDims).map(([k, d]) => `<span class="pill" title="${esc(d.reason || "")}">${esc(k)}</span>`).join("")}</div>`
    : "";

  return `<div class="source-card">
    <div class="sh"><span class="badge-src ${srcClass(src.platform)}">${esc(src.platform)}</span>
      ${safeUrl(src.url) ? `<a href="${esc(safeUrl(src.url))}" target="_blank" rel="noopener noreferrer" style="font-size:13px">${esc(src.repo || src.url)}</a>` : ""}</div>
    <table class="meta">${metaHtml}</table>
    ${safety}${evalHtml}
  </div>`;
}

function renderEnrichedDetail(s, v, o, allowFiles = false) {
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
      : [platforms.length ? platforms.join(", ") : "snapshot", ov.publishedAt ? fmtDate(ov.publishedAt) : null]
          .filter(Boolean)
          .join(" · ");
    return {
      versionId: ver.versionId,
      versionLabel: cleanLabel,
      displayLabel,
      shortLabel: cleanLabel ? (/^v/i.test(cleanLabel) ? cleanLabel : `v${cleanLabel}`) : platforms[0] || "snapshot",
      platforms,
      publishedAt: ov.publishedAt || null,
      isPrimary: Boolean(ver.isPrimary ?? ov.isPrimary),
      entryPath: ver.entryPath ?? ov.entryPath ?? null,
      hasOwnFiles: ver.hasOwnFiles ?? ov.hasOwnFiles,
    };
  });

  const activeVersionId = v?.versionId || o?.primaryVersionId || versions[0]?.versionId || null;
  const activeVersion = versions.find((ver) => ver.versionId === activeVersionId) || versions[0] || null;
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
  const marketsMethod = (t.methodMarkets || []).filter((m) => m && m !== "UNKNOWN" && m !== "CROSS_MARKET" && m !== "CRYPTO");
  const marketsTool = (t.toolCoverageMarkets || []).filter((m) => m && m !== "UNKNOWN" && m !== "CROSS_MARKET" && m !== "CRYPTO");
  const allMarkets = [...new Set([...marketsTool, ...marketsMethod])];
  const families = (t.families || []).filter((f) => f && f !== "Unknown");
  const familyText = families.length ? families.join(", ") : "Neutral";
  const assetClasses = [
    ...new Set([
      ...(t.assetClasses || []).filter((a) => a && a !== "n/a"),
      ...(s?.classification?.assetClass && s.classification.assetClass !== "n/a" ? [s.classification.assetClass] : []),
    ]),
  ];
  const envVars = (t.envVars || []).filter(Boolean);
  const verSummary = activeVersion ? activeVersion.displayLabel : s?.currentVersion || null;
  const marketText = allMarkets.map((m) => MARKET_LABEL[m] || m).join(", ");
  const assetText = assetClasses.map((a) => ASSET_LABEL[a] || a).join(", ");
  const pricing = pricingOf(t);
  const totalDownloads = o?.downloads ?? s?.stats?.totalDownloads;
  const totalInstalls = o?.installs ?? s?.stats?.totalInstalls;

  const metaRows = [
    ["ID", s?.id, true],
    ["Object ID", o?.objectId || v?.objectId, true],
    ["Skill category", CATEGORY_LABEL[t.contentType || s?.audit?.contentType] || t.contentType || s?.audit?.contentType, false],
    ["Language", LANG_LABEL[s?.classification?.language] || s?.classification?.language, false],
    ["Investment philosophy", familyText, false],
    ["Markets", marketText, false],
    ["Asset classes", assetText, false],
    ["Pricing", PRICING_LABEL[pricing], false],
    ["Required keys", envVars.join(", "), true],
    ["Version", verSummary, false],
    ["Total sources", totalObjectSources > 0 ? totalObjectSources : null, false],
    ["Total downloads", totalDownloads != null ? fmt(totalDownloads) : null, false],
    ["Total installs", totalInstalls != null ? fmt(totalInstalls) : null, false],
    ["Versions", versions.length || (s?.versions ?? []).length || null, false],
    ["First seen", s?.stats?.firstSeen ? fmtDate(s.stats.firstSeen) : null, false],
    ["Last updated", (activeVersion?.publishedAt || s?.stats?.lastUpdated) ? fmtDate(activeVersion?.publishedAt || s?.stats?.lastUpdated) : null, false],
  ]
    .filter(([, val]) => val != null && val !== "" && val !== "—")
    .map(([k, val, mono]) => `<tr><td class="k">${k}</td><td class="v ${mono ? "mono" : ""}">${esc(val)}</td></tr>`)
    .join("");

  const rawTags = [...new Set((s?.classification?.tags || []).map((x) => String(x || "").trim().replace(/^#+/, "")).filter(Boolean))];
  const tagsHtml = rawTags.length
    ? `<div class="tag-row">${rawTags.map((tag) => `<span class="tag-chip"><span class="tag-hash">#</span>${esc(tag)}</span>`).join("")}</div>`
    : "";

  const author = s?.author || v?.author || o?.sources?.find((x) => x.publisher)?.publisher;
  const primaryPlatform = first.platform || activeVersion?.platforms?.[0] || o?.sources?.[0]?.platform;
  const verControl =
    versions.length > 1
      ? `<label>Version <select id="obj-version" class="sort">${versions.map((x) => `<option value="${esc(x.versionId)}" ${x.versionId === activeVersionId ? "selected" : ""}>${esc(x.displayLabel)}</option>`).join("")}</select></label>`
      : activeVersion
        ? `<span class="pill">${esc(activeVersion.displayLabel)}</span>`
        : "";

  const entryPath = activeVersion?.entryPath || v?.entryPath || s?.package?.entryPath || "SKILL.md";
  const showPrimaryDoc = v ? (activeVersion?.hasOwnFiles ?? v.hasOwnFiles) !== false : true;
  const sourcesTitle =
    activeVersion && versions.length > 1
      ? `Sources for ${activeVersion.shortLabel} (${activeSourcesCount})`
      : `Sources (${activeSourcesCount})`;
  const primaryColumnHtml = `<div class="section"><h2>${esc(entryPath)}</h2><div id="md" class="mdview">${s && showPrimaryDoc ? "Loading…" : s ? '<p class="faint">Primary skill document is not bundled in this index snapshot. Visit the upstream source link below.</p>' : '<p class="faint">Primary skill document not stored.</p>'}</div></div>
        <div class="section"><h2>Package files</h2><div id="tree" class="tree"></div></div>`;

  app.innerHTML = `<div class="detail">
    <a class="back" href="#/">‹ Back to skills</a>
    <div class="detail-head">
      <h1 class="detail-name">${esc(s?.name || v?.name || o?.name || "")}</h1>
      <div class="detail-sub">
        ${author ? `<span>@${esc(author)}</span>` : ""}
        ${primaryPlatform ? `<span class="badge-src ${srcClass(primaryPlatform)}">${esc(primaryPlatform)}</span>` : ""}
        ${totalObjectSources > 1 ? `<span class="badge-multi">${totalObjectSources} sources</span>` : ""}
        ${totalDownloads != null ? `<span class="stat">↓ ${fmt(totalDownloads)} downloads</span>` : ""}
        ${totalInstalls ? `<span class="stat">${fmt(totalInstalls)} installs</span>` : ""}
        ${verControl}
      </div>
    </div>
    <div class="detail-desc">${esc(s?.classification?.aiSummary || s?.description || v?.description || "")}</div>
    ${tagsHtml}
    <div class="detail-grid">
      <div>
        ${primaryColumnHtml}
      </div>
      <div>
        <div class="section"><h2>Metadata</h2>${metaRows ? `<table class="meta">${metaRows}</table>` : '<p class="faint">No detailed metadata available.</p>'}</div>
      </div>
    </div>
    <div class="section"><h2>${esc(sourcesTitle)}</h2>${activeSourcesCount ? sourcesHtml : '<p class="faint">No upstream source links available for this version.</p>'}</div>
  </div>`;

  const verSel = $("#obj-version");
  const objId = v?.objectId || o?.objectId;
  if (verSel && objId) {
    verSel.addEventListener("change", (e) => go(`#/object/${encodeURIComponent(objId)}/${encodeURIComponent(e.target.value)}`));
  }

  ++mdRequest;
  const treeFiles = (s?.package?.files && s.package.files.length ? s.package.files : first.files) ?? [];
  if (s && showPrimaryDoc) {
    renderSkillMd(s.id, entryPath);
  }
  renderTree(s?.id || "", treeFiles, entryPath, allowFiles);
}

async function renderSkillMd(id, filePath) {
  const mine = ++mdRequest;
  const expectedHash = location.hash;
  try {
    const r = await fetch(`${API}/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`);
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const el = $("#md");
    if (!el) return;
    if (r.ok) {
      const txt = await r.text();
      if (mine !== mdRequest || location.hash !== expectedHash) return;
      el.innerHTML = md(txt);
      if (el.previousElementSibling) el.previousElementSibling.textContent = filePath;
    } else {
      el.innerHTML = `<p class="faint">Primary skill document not stored locally. See the upstream source links below.</p>`;
    }
  } catch {
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const el = $("#md");
    if (el) el.innerHTML = `<p class="faint">Primary skill document not stored locally.</p>`;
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
  if (!el) return;
  if (!files || !files.length) {
    el.innerHTML = `<div class="faint" style="padding:12px">No file tree.</div>`;
    return;
  }
  let hasReadonlyCompanion = false;
  el.innerHTML = files
    .map((f) => {
      const isPrimary = isPrimaryTreeFile(f.path, entryPath);
      const clickable = isPrimary || allowCompanionFiles;
      if (!clickable) hasReadonlyCompanion = true;
      const cls = clickable ? `tree-file${isPrimary ? " active" : ""}` : "tree-file readonly";
      const titleAttr = clickable ? "" : ' title="Companion file preview is disabled on public deployments; view via upstream source link below"';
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
      `<div class="tree-note">Only the primary document is previewed publicly; companion files are listed for structure only. Visit the upstream source link below to inspect full files.</div>`,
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
  mdEl.innerHTML = "Loading…";
  try {
    const r = await fetch(`${API}/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`);
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const target = $("#md");
    if (!target) return;
    if (r.ok) {
      const txt = await r.text();
      if (mine !== mdRequest || location.hash !== expectedHash) return;
      const isMd = /\.md$/i.test(filePath) || isPrimaryTreeFile(filePath, entryPath);
      target.innerHTML = isMd ? md(txt) : `<pre><code>${esc(txt)}</code></pre>`;
      if (target.previousElementSibling) target.previousElementSibling.textContent = filePath;
    } else {
      target.innerHTML = `<p class="faint">“${esc(filePath)}” is not available in local storage. Visit the upstream repository to view full source files.</p>`;
    }
  } catch {
    if (mine !== mdRequest || location.hash !== expectedHash) return;
    const target = $("#md");
    if (target) target.innerHTML = `<p class="faint">Failed to load “${esc(filePath)}”.</p>`;
  }
}

const updState = { id: null };

async function renderUpdates() {
  app.innerHTML = `<div class="wrap"><div class="loading">Loading refresh history…</div></div>`;
  const list = await getJSON(`${API}/update-reports`);
  if (!list || list.error || !list.data?.length) {
    app.innerHTML = `<div class="wrap"><div class="empty">No refresh report yet — it appears after the first scheduled refresh.</div></div>`;
    return;
  }
  const rows = list.data;
  if (!updState.id || !rows.some((r) => r.id === updState.id)) updState.id = rows[0].id;
  const rowHtml = rows
    .map(
      (r) => `
    <tr class="upd-row${r.id === updState.id ? " sel" : ""}" data-upd="${esc(r.id)}">
      <td>${esc((r.runAt || r.id).replace("T", " ").slice(0, 19))}</td>
      <td class="${(r.netDelta ?? 0) >= 0 ? "ok-t" : "bad-t"}">${r.netDelta >= 0 ? "+" : ""}${esc(r.netDelta ?? "—")}</td>
      <td>${esc(r.corpusBefore ?? "—")} → ${esc(r.corpusAfter ?? "—")}</td>
      <td>+${esc(r.addedCount ?? 0)} / -${esc(r.deletedCount ?? 0)}${typeof r.removedRealCount === "number" && r.deletedCount ? ` <span class="faint">(${esc(r.removedRealCount)} real · ${esc(r.churnedCount ?? 0)} churn)</span>` : ""}</td>
      <td>${r.deploy === "deployed" ? '<span class="pill ok">deployed</span>' : `<span class="pill">${esc(r.deploy || "—")}</span>`}</td>
      <td>${r.summaryOnly ? '<span class="faint">summary</span>' : ""}</td>
    </tr>`,
    )
    .join("");
  app.innerHTML = `<div class="wrap rep">
    <h1 class="page-h">Daily refresh report</h1>
    <div class="rep-meta">${list.total} scheduled run${list.total === 1 ? "" : "s"} archived · newest first · click a row to inspect</div>
    <div class="rep-section">
      <h2>Run history</h2>
      <table class="meta upd-history"><thead><tr><th>run at (UTC)</th><th>net</th><th>corpus</th><th>added / removed</th><th>status</th><th></th></tr></thead><tbody>${rowHtml}</tbody></table>
    </div>
    <div id="upd-detail" class="rep-section"><div class="faint">Loading report…</div></div>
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
  const detail = document.getElementById("upd-detail");
  if (!detail) return;
  detail.innerHTML = `<div class="faint">Loading report…</div>`;
  const r = await getJSON(`${API}/update-reports/${encodeURIComponent(id)}`);
  if (!r || r.error) {
    detail.innerHTML = `<div class="empty">Report unavailable.</div>`;
    return;
  }
  const cap = (arr, n) => arr.slice(0, n);
  const added = r.added || [];
  const deleted = r.deleted || [];
  const churnKey = (s) => `${s.name}|${s.source}`.toLowerCase();
  const addedKeySet = new Set(added.map(churnKey));
  const isChurn = (s) => /not a removal|merged into/.test(s.reason || "") || (!s.reason && addedKeySet.has(churnKey(s)));
  const reasonOf = (s) =>
    s.reason ||
    (addedKeySet.has(churnKey(s))
      ? "re-ingested under a new content id (skill continues — not a removal)"
      : "reason not recorded");
  const skillRow = (s) =>
    `<div class="rep-skill"><span class="badge-src ${srcClass(s.source)}">${esc(s.source || "?")}</span>${s.assetClass ? `<span class="badge-ac">${esc(s.assetClass)}</span>` : ""}<span>${esc(s.name)}</span>${s.updated ? `<span class="pill" style="font-size:10px">↻ re-ingested</span>` : ""}</div>`;
  const removedRow = (s) =>
    `<div class="rep-skill"><span class="badge-src ${srcClass(s.source)}">${esc(s.source || "?")}</span><span>${esc(s.name)}</span><span class="pill ${isChurn(s) ? "" : "warn"}" style="font-size:10px;max-width:460px;white-space:normal;text-align:left">${esc(reasonOf(s))}</span></div>`;
  const churned = deleted.filter(isChurn);
  const removed = deleted.filter((s) => !isChurn(s));

  detail.innerHTML = `
    <h2>Report — ${esc(r.runAt || id)}</h2>
    <div class="rep-meta">corpus ${esc(r.corpusBefore ?? "—")} → ${esc(r.corpusAfter ?? "—")} (net ${r.netDelta >= 0 ? "+" : ""}${esc(r.netDelta ?? "—")}) · evaluated ${esc(r.classifiedNew ?? 0)}</div>
    ${
      r.summaryOnly
        ? `<div class="faint">Historical run archived as summary only.</div>`
        : `
    <div class="rep-meta" style="margin-top:8px">
      <div class="rep-stages">${Object.entries(r.stages || {}).map(([k, v]) => `<span class="pill ${v === "ok" ? "ok" : ""}">${esc(k)}: ${esc(v)}</span>`).join("")}</div>
    </div>
    <h3 style="margin-top:12px">Added (${added.length})</h3>
    <div class="rep-list">${added.length ? cap(added, 60).map(skillRow).join("") : '<span class="faint">none this run</span>'}</div>
    ${added.length > 60 ? `<div class="faint">…and ${added.length - 60} more</div>` : ""}
    ${
      churned.length
        ? `<h3 style="margin-top:12px">Updated — same skill, new content id (${churned.length})</h3>
    <div class="rep-list">${cap(churned, 60).map(removedRow).join("")}</div>
    ${churned.length > 60 ? `<div class="faint">…and ${churned.length - 60} more</div>` : ""}`
        : ""
    }
    <h3 style="margin-top:12px">Removed (${removed.length})</h3>
    <div class="rep-list">${removed.length ? cap(removed, 60).map(removedRow).join("") : '<span class="faint">none this run</span>'}</div>
    ${removed.length > 60 ? `<div class="faint">…and ${removed.length - 60} more</div>` : ""}`
    }
    <div class="faint rep-foot">Auto-generated by the daily incremental refresh pipeline.</div>`;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function route() {
  const h = location.hash.replace(/^#/, "").split("?")[0] || "/";
  const m = h.match(/^\/skill\/(.+)$/);
  const om = h.match(/^\/object\/([^/]+)(?:\/([^/]+))?$/);
  if (m) {
    const legacyId = safeDecode(m[1]);
    const expectedHash = location.hash;
    getJSON(`${API}/objects/resolve?skillId=${encodeURIComponent(legacyId)}`).then((resolved) => {
      if (location.hash !== expectedHash) return;
      if (resolved?.objectId) renderObject(resolved.objectId, resolved.versionId || "");
      else renderDetail(legacyId);
    });
  } else if (om) {
    renderObject(safeDecode(om[1]), om[2] ? safeDecode(om[2]) : "");
  } else if (h === "/updates") {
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

initTheme();
window.addEventListener("hashchange", route);
route();
