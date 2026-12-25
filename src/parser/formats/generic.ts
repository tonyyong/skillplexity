import type { RawSkill } from "../../identity/types.js";

export interface ParsedSkill {
  name: string;
  description: string;
  capabilities: string[];
  dependencies: string[];
  instructions: string;
  metadata: Record<string, unknown>;
  tokenCount: number;
  sections: SkillSection[];
}

export interface SkillSection {
  heading: string;
  level: number;
  content: string;
  type: "task" | "context" | "instructions" | "examples" | "constraints" | "other";
}

export function parseGenericSkill(raw: RawSkill): ParsedSkill {
  const content = raw.content;

  return {
    name: extractName(content),
    description: extractDescription(content),
    capabilities: extractCapabilities(content),
    dependencies: extractDependencies(content),
    instructions: extractInstructions(content),
    metadata: raw.metadata,
    tokenCount: estimateTokens(content),
    sections: extractSections(content),
  };
}

const DECORATIVE_HEADING_RE = /^(?:[\u2500-\u257f=*_~#-]{4,}|#?\s*-\*-\s*coding\s*:.*-\*-|#!\/usr\/bin\/env\b.*)$/i;
const BANNER_CHAR_RE = /[\u2500-\u257f=*_~#-]/;
const WS_CHAR_RE = /\s/;

function consumeLeadingBanner(raw: string): number {
  let i = 0;
  let lastAfterRun = 0;
  const n = raw.length;
  while (i < n) {
    let runEnd = i;
    while (runEnd < n && BANNER_CHAR_RE.test(raw[runEnd])) runEnd += 1;
    if (runEnd - i < 3) break;
    i = runEnd;
    while (i < n && WS_CHAR_RE.test(raw[i])) i += 1;
    lastAfterRun = i;
  }
  return lastAfterRun;
}

function consumeTrailingBanner(raw: string): number {
  let i = raw.length;
  let lastBeforeRun = raw.length;
  while (i > 0) {
    let wsStart = i;
    while (wsStart > 0 && WS_CHAR_RE.test(raw[wsStart - 1])) wsStart -= 1;
    let runStart = wsStart;
    while (runStart > 0 && BANNER_CHAR_RE.test(raw[runStart - 1])) runStart -= 1;
    if (wsStart - runStart < 3) break;
    lastBeforeRun = runStart;
    i = runStart;
  }
  return lastBeforeRun;
}

function isBannerWrapped(raw: string): boolean {
  const lead = consumeLeadingBanner(raw);
  if (lead === 0) return false;
  const trail = consumeTrailingBanner(raw);
  if (trail === raw.length || trail <= lead) return false;
  return raw.slice(lead, trail).trim().length > 0;
}

function stripDecorativeBanners(raw: string): string {
  const start = consumeLeadingBanner(raw);
  const end = consumeTrailingBanner(raw);
  if (end <= start) return "";
  return raw.slice(start, end).trim();
}

export function decodeEscapedUnicode(raw: string): string {
  if (!raw.includes("\\u")) return raw;
  return raw.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) return _m;
    return String.fromCharCode(code);
  });
}

export function stripFrontmatterAndFences(content: string): string {
  const noBom = content.replace(/^\uFEFF/, "");
  const body = noBom.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of body.split(/\r?\n/)) {
    if (!inFence) {
      const openMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
      out.push(line);
    } else {
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

function cleanHeadingCandidate(raw: string): string | null {
  const decoded = decodeEscapedUnicode(raw).trim().replace(/^#+\s*/, "").trim();
  if (!decoded || DECORATIVE_HEADING_RE.test(decoded)) return null;
  const unbannered = stripDecorativeBanners(decoded);
  if (!unbannered || DECORATIVE_HEADING_RE.test(unbannered)) return null;
  return unbannered;
}

const PLACEHOLDER_SKILL_NAMES = new Set([
  "skill",
  "skill.md",
  "readme",
  "readme.md",
  "index",
  "index.md",
  "main",
  "default",
  "untitled",
  "unnamed skill",
  "agent",
  "agents",
  "helper",
  "tool",
  "tools",
  "scripts",
  "plugin",
  "test",
  "\u6280\u80fd\u8bf4\u660e",
  "\u672a\u547d\u540d",
  "\u8bf4\u660e",
  "\u6587\u6863",
  "\u6280\u80fd",
]);

const GENERIC_DIR_SEGMENTS = new Set([
  "skills",
  "skill",
  "specs",
  "src",
  "agents",
  ".agents",
  ".claude",
  "plugins",
  "plugin",
  "engines",
  "references",
  "scripts",
  "docs",
  "main",
  "default",
]);

export function isPlaceholderSkillName(name: string | null | undefined): boolean {
  if (!name) return true;
  const norm = name.trim().toLowerCase();
  if (!norm) return true;
  return PLACEHOLDER_SKILL_NAMES.has(norm);
}

function deriveFallbackNameFromSegments(parts: readonly string[]): string | null {
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1];
  const isMd = /\.(?:md|markdown)$/i.test(last);
  if (isMd) {
    const stem = last.replace(/\.(?:md|markdown)$/i, "").trim();
    if (stem && !GENERIC_DIR_SEGMENTS.has(stem.toLowerCase()) && !isPlaceholderSkillName(stem)) {
      return stem;
    }
  }
  const dirParts = isMd ? parts.slice(0, -1) : parts;
  for (let i = dirParts.length - 1; i >= 0; i -= 1) {
    const seg = dirParts[i].trim();
    if (!seg || seg === "." || seg === "..") continue;
    const lower = seg.toLowerCase();
    if (GENERIC_DIR_SEGMENTS.has(lower) || isPlaceholderSkillName(seg)) continue;
    return seg;
  }
  return null;
}

function deriveFallbackNameFromSourceUrl(sourceUrl?: string | null): string | null {
  if (!sourceUrl) return null;
  try {
    const u = new URL(sourceUrl);
    const segs = u.pathname
      .split("/")
      .filter(Boolean)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });
    const host = u.hostname.toLowerCase();
    if ((host === "github.com" || host === "www.github.com") && segs.length >= 2) {
      const repo = segs[1].replace(/\.git$/i, "");
      if (segs.length >= 5 && (segs[2] === "blob" || segs[2] === "tree")) {
        const inner = deriveFallbackNameFromSegments(segs.slice(4));
        if (inner) return inner;
      }
      if (repo && !GENERIC_DIR_SEGMENTS.has(repo.toLowerCase()) && !isPlaceholderSkillName(repo)) {
        return repo;
      }
      return null;
    }
    return deriveFallbackNameFromSegments(segs);
  } catch {
    return null;
  }
}

export function deriveFallbackNameFromEntryPath(
  entryPath?: string | null,
  sourceUrl?: string | null,
): string | null {
  if (entryPath) {
    const trimmed = entryPath.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      const fromUrl = deriveFallbackNameFromSourceUrl(trimmed);
      if (fromUrl) return fromUrl;
    } else {
      const clean = trimmed.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const parts = clean.split("/").filter(Boolean);
      const fromEntry = deriveFallbackNameFromSegments(parts);
      if (fromEntry) return fromEntry;
    }
  }
  return deriveFallbackNameFromSourceUrl(sourceUrl);
}

export function extractCleanSkillTitle(
  content: string,
  fallback?: string | null,
  entryPath?: string | null,
  sourceUrl?: string | null,
): string | null {
  const fmMatch = content.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fmBlock = fmMatch?.[1] ?? "";
  const stripped = stripFrontmatterAndFences(content);
  for (const match of stripped.matchAll(/^#\s+(.+)$/gm)) {
    const candidate = cleanHeadingCandidate(match[1]);
    if (!candidate) continue;
    if (!isPlaceholderSkillName(candidate)) return candidate;
    break;
  }
  if (fmBlock) {
    for (const key of ["title", "name", "display_name", "displayName", "id"]) {
      const fmVal = extractFrontmatterField(fmBlock, key);
      if (fmVal) {
        const cleaned = cleanHeadingCandidate(fmVal);
        if (cleaned && !isPlaceholderSkillName(cleaned)) return cleaned;
      }
    }
  }
  if (fallback) {
    const cleaned = cleanHeadingCandidate(fallback);
    if (cleaned && !isPlaceholderSkillName(cleaned)) return cleaned;
  }
  const dirFallback = deriveFallbackNameFromEntryPath(entryPath, sourceUrl);
  if (dirFallback) {
    const cleaned = cleanHeadingCandidate(dirFallback);
    if (cleaned && !isPlaceholderSkillName(cleaned)) return cleaned;
  }
  return null;
}

export function needsSkillMdNameRepair(currentName: string): boolean {
  const decodedCurrent = decodeEscapedUnicode(currentName).trim();
  const rawBase = decodedCurrent || currentName.trim();
  const baseName = DECORATIVE_HEADING_RE.test(rawBase)
    ? rawBase
    : isBannerWrapped(rawBase)
      ? stripDecorativeBanners(rawBase) || rawBase
      : rawBase;
  return isPlaceholderSkillName(baseName) || DECORATIVE_HEADING_RE.test(baseName);
}

export function repairCorruptedSkillName(
  currentName: string,
  skillMd: string,
  frontmatterName?: string | null,
  entryPath?: string | null,
  sourceUrl?: string | null,
): string {
  const decodedCurrent = decodeEscapedUnicode(currentName).trim();
  const rawBase = decodedCurrent || currentName.trim();
  const baseName = DECORATIVE_HEADING_RE.test(rawBase)
    ? rawBase
    : isBannerWrapped(rawBase)
      ? stripDecorativeBanners(rawBase) || rawBase
      : rawBase;
  if (!skillMd) {
    if (isPlaceholderSkillName(baseName)) {
      const dirFallback = deriveFallbackNameFromEntryPath(entryPath, sourceUrl);
      if (dirFallback) return dirFallback;
    }
    return baseName;
  }
  if (isPlaceholderSkillName(baseName) || DECORATIVE_HEADING_RE.test(baseName)) {
    const cleanFm = frontmatterName ? cleanHeadingCandidate(frontmatterName) : null;
    const extracted = extractCleanSkillTitle(skillMd, cleanFm, entryPath, sourceUrl);
    if (extracted && !isPlaceholderSkillName(extracted) && !DECORATIVE_HEADING_RE.test(extracted)) {
      return extracted;
    }
    if (cleanFm && !isPlaceholderSkillName(cleanFm) && !DECORATIVE_HEADING_RE.test(cleanFm)) {
      return cleanFm;
    }
  }
  const rawMatch = skillMd.match(/^#\s+(.+)$/m);
  if (!rawMatch) return baseName;
  const rawHeading = rawMatch[1].trim();
  const rawHeadingDecoded = decodeEscapedUnicode(rawHeading).trim();
  if (rawHeading !== currentName.trim() && rawHeadingDecoded !== rawBase) {
    return baseName;
  }
  const stripped = stripFrontmatterAndFences(skillMd);
  let firstCleanHeading: string | null = null;
  for (const m of stripped.matchAll(/^#\s+(.+)$/gm)) {
    const c = cleanHeadingCandidate(m[1]);
    if (!c) continue;
    if (!isPlaceholderSkillName(c)) firstCleanHeading = c;
    break;
  }
  if (firstCleanHeading === baseName && !DECORATIVE_HEADING_RE.test(baseName)) {
    return baseName;
  }
  if (firstCleanHeading) return firstCleanHeading;
  const cleanFm = frontmatterName ? cleanHeadingCandidate(frontmatterName) : null;
  if (cleanFm && !isPlaceholderSkillName(cleanFm)) return cleanFm;
  const extracted = extractCleanSkillTitle(skillMd, null, entryPath, sourceUrl);
  return extracted ?? baseName;
}

function extractName(content: string): string {
  return extractCleanSkillTitle(content) ?? "Unnamed Skill";
}

function extractFrontmatterField(block: string, key: string): string | null {
  const lines = block.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(new RegExp("^" + key + "\\s*:\\s*(.*)$"));
    if (m) {
      const oneline = m[1].trim().replace(/^["']|["']$/g, "");
      if (oneline) return oneline;

      const out: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s*[-#]/.test(lines[j]) || /^[a-z0-9_-]+\s*:/.test(lines[j])) break;
        if (/^\s+/.test(lines[j]) && lines[j].trim()) out.push(lines[j].trim());
        else if (lines[j].trim() === "") continue;
        else break;
      }
      return out.join(" ");
    }
  }
  return null;
}

function firstProseParagraph(body: string): string | null {
  for (const p of body.split(/\n\s*\n/)) {
    const t = p.trim();
    if (!t) continue;
    if (/^#{1,6}\s/.test(t)) continue;
    if (/^```/.test(t)) continue;
    if (/^\|/.test(t)) continue;
    if (/^</.test(t)) continue;
    if (/^>/.test(t)) continue;
    const plines = t.split("\n").filter((l) => l.trim());
    if (plines.every((l) => /^\s*[-*+]\s/.test(l))) continue;
    const clean = t.replace(/[#*`>_|]/g, " ").replace(/\s+/g, " ").trim();
    if (clean.length < 15) continue;
    return clean;
  }
  return null;
}

export function deriveDescription(content: string): string {
  const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (fm) {
    const d = extractFrontmatterField(fm[1], "description");
    if (d && d.length > 15) return d.slice(0, 600);
  }
  const body = content.replace(/^---\s*\n[\s\S]*?\n---/, "").trim();
  const bodyNoTitle = body.replace(/^#\s+.+\n*/, "");
  const prose = firstProseParagraph(bodyNoTitle);
  if (prose) return prose.slice(0, 600);

  for (const line of bodyNoTitle.split("\n")) {
    const t = line.trim();
    if (t && !t.startsWith("#") && !t.startsWith("```")) return t.slice(0, 500);
  }
  return "";
}

function extractDescription(content: string): string {
  return deriveDescription(content);
}

function extractCapabilities(content: string): string[] {
  const capabilities: Set<string> = new Set();
  const lower = content.toLowerCase();

  const capabilityPatterns = [
    /capabilities?\s*[:=]\s*\[([^\]]+)\]/i,
    /capabilities?\s*[:=]\s*(.+)/i,
    /tags?\s*[:=]\s*\[([^\]]+)\]/i,
  ];

  for (const pattern of capabilityPatterns) {
    const match = content.match(pattern);
    if (match) {
      const items = match[1]
        .split(/[,;|]/)
        .map((s) => s.trim().replace(/['"]/g, ""))
        .filter(Boolean);
      items.forEach((item) => capabilities.add(item));
    }
  }

  const keywordMap: Record<string, string> = {
    "code review": "code-review",
    review: "code-review",
    security: "security-scan",
    audit: "security-scan",
    test: "testing",
    testing: "testing",
    deploy: "deployment",
    deployment: "deployment",
    documentation: "documentation",
    docs: "documentation",
    search: "search",
    analysis: "analysis",
    data: "data-processing",
    api: "api-integration",
    web: "web-scraping",
    file: "file-management",
    code: "code-generation",
    generate: "code-generation",
    create: "creation",
    build: "building",
    debug: "debugging",
    optimize: "optimization",
    monitor: "monitoring",
    alert: "alerting",
    report: "reporting",
  };

  for (const [keyword, capability] of Object.entries(keywordMap)) {
    if (lower.includes(keyword)) {
      capabilities.add(capability);
    }
  }

  return Array.from(capabilities);
}

function extractDependencies(content: string): string[] {
  const dependencies: Set<string> = new Set();

  const depSection = content.match(
    /(?:dependencies|requirements|prerequisites)\s*\n([\s\S]*?)(?:\n#|\n\n|$)/i
  );

  if (depSection) {
    const items = depSection[1]
      .split("\n")
      .map((line) => line.replace(/^[-*]\s*/, "").trim())
      .filter(Boolean);
    items.forEach((item) => dependencies.add(item));
  }

  const toolPatterns = [
    /use\s+(\w+)/gi,
    /run\s+(\w+)/gi,
    /install\s+(\w+)/gi,
    /require\s+(\w+)/gi,
  ];

  for (const pattern of toolPatterns) {
    const matches = content.matchAll(pattern);
    for (const match of matches) {
      const tool = match[1].toLowerCase();

      if (tool.length > 2 && !["the", "this", "that", "with", "from"].includes(tool)) {
        dependencies.add(tool);
      }
    }
  }

  return Array.from(dependencies);
}

function extractInstructions(content: string): string {
  const sections = extractSections(content);

  const instructionSections = sections.filter(
    (s) =>
      s.type === "instructions" ||
      s.type === "task" ||
      s.heading.toLowerCase().includes("how") ||
      s.heading.toLowerCase().includes("step") ||
      s.heading.toLowerCase().includes("instruction")
  );

  if (instructionSections.length > 0) {
    return instructionSections.map((s) => s.content).join("\n\n");
  }

  const afterFirstHeading = content.replace(/^#.+\n+/, "");
  return afterFirstHeading.slice(0, 2000);
}

function extractSections(content: string): SkillSection[] {
  const sections: SkillSection[] = [];
  const lines = content.split("\n");

  let currentSection: SkillSection | null = null;

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);

    if (headingMatch) {

      if (currentSection) {
        sections.push(currentSection);
      }

      const level = headingMatch[1].length;
      const heading = headingMatch[2].trim();

      currentSection = {
        heading,
        level,
        content: "",
        type: classifySection(heading),
      };
    } else if (currentSection) {
      currentSection.content += line + "\n";
    }
  }

  if (currentSection) {
    sections.push(currentSection);
  }

  return sections.map((s) => ({
    ...s,
    content: s.content.trim(),
  }));
}

function classifySection(heading: string): SkillSection["type"] {
  const lower = heading.toLowerCase();

  if (lower.includes("task") || lower.includes("goal") || lower.includes("objective")) {
    return "task";
  }

  if (lower.includes("context") || lower.includes("background") || lower.includes("overview")) {
    return "context";
  }

  if (
    lower.includes("instruction") ||
    lower.includes("step") ||
    lower.includes("how") ||
    lower.includes("guide")
  ) {
    return "instructions";
  }

  if (lower.includes("example") || lower.includes("sample") || lower.includes("demo")) {
    return "examples";
  }

  if (
    lower.includes("constraint") ||
    lower.includes("limitation") ||
    lower.includes("warning") ||
    lower.includes("gotcha")
  ) {
    return "constraints";
  }

  return "other";
}

function estimateTokens(content: string): number {
  return Math.ceil(content.length / 4);
}
