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

function extractName(content: string): string {
  const match = content.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : "Unnamed Skill";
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
