import { truncateAtWordBoundary } from "./skill-card.js";

const SKIP_DISTILL_HEADING_RE =
  /^(?:(?:install(?:ation|ing)?|setup|prerequisites?|requirements?|getting\s+started|quick\s*start|changelog|version\s+history|license|contributing|credits|acknowledgments?|disclaimer|macos|linux|windows|pip|npm|homebrew)\b|(?:\u5b89\u88c5|\u73af\u5883\u914d\u7f6e|\u4f9d\u8d56|\u524d\u7f6e\u6761\u4ef6|\u66f4\u65b0\u65e5\u5fd7|\u8bb8\u53ef\u8bc1|\u514d\u8d23\u58f0\u660e))/i;
const GENERIC_OUTLINE_HEADING_RE =
  /^(?:(?:overview|introduction|intro|about|usage|description|summary|purpose|process|notes?|examples?|faq|references?|when\s+to\s+use|how\s+it\s+works)\b|(?:\u7b80\u4ecb|\u6982\u8ff0|\u4f7f\u7528\u65b9\u6cd5|\u8bf4\u660e|\u6ce8\u610f\u4e8b\u9879|\u793a\u4f8b|\u53c2\u8003))/i;
const DISCLAIMER_LINE_RE =
  /^>?\s*\*{0,2}(?:disclaimer|legal\s+notice|not\s+financial\s+advice|\u514d\u8d23\u58f0\u660e)\*{0,2}\s*[:\uff1a]/i;

export const MAX_EMBEDDING_SKILL_MD_CHARS = 5000;
export const MAX_STAGE2_SKILL_MD_CHARS = 300;
export const MAX_DISTILL_RAW_INPUT_CHARS = 300_000;
const MAX_DISTILL_SECTIONS = 80;

interface DistilledSection {
  heading: string | null;
  level: number;
  body: string;
}

function stripMarkdownMediaAndLinks(input: string): string {
  const out: string[] = [];
  const stack: { outIndex: number; isImage: boolean }[] = [];
  let noCloseParenUntil = -1;
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];
    if (ch === "\n") {
      stack.length = 0;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "!" && i + 1 < n && input[i + 1] === "[") {
      stack.push({ outIndex: out.length, isImage: true });
      out.push("!", "[");
      i += 2;
      continue;
    }
    if (ch === "[") {
      stack.push({ outIndex: out.length, isImage: false });
      out.push("[");
      i += 1;
      continue;
    }
    if (ch === "]" && i + 1 < n && input[i + 1] === "(" && stack.length > 0) {
      if (i < noCloseParenUntil) {
        stack.pop();
        out.push("]");
        i += 1;
        continue;
      }
      let closeIdx = -1;
      let lineEnd = n;
      for (let j = i + 2; j < n; j += 1) {
        const cj = input[j];
        if (cj === ")") {
          closeIdx = j;
          break;
        }
        if (cj === "\n") {
          lineEnd = j;
          break;
        }
      }
      if (closeIdx === -1) {
        noCloseParenUntil = lineEnd;
        stack.pop();
        out.push("]");
        i += 1;
        continue;
      }
      const top = stack.pop();
      if (!top) {
        out.push("]");
        i += 1;
        continue;
      }
      const urlPart = input.slice(i + 2, closeIdx).trim();
      if (top.isImage) {
        out.length = top.outIndex;
      } else if (/^https?:\/\//i.test(urlPart)) {
        const label = out.slice(top.outIndex + 1).join("");
        out.length = top.outIndex;
        if (label) out.push(label);
      } else {
        out.push(input.slice(i, closeIdx + 1));
      }
      i = closeIdx + 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function splitCleanSections(skillMd: string): DistilledSection[] {
  const bounded =
    skillMd.length > MAX_DISTILL_RAW_INPUT_CHARS ? skillMd.slice(0, MAX_DISTILL_RAW_INPUT_CHARS) : skillMd;
  let text = bounded.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = stripMarkdownMediaAndLinks(text);
  text = text.replace(/https?:\/\/\S+/g, "");
  text = text.replace(/<[^>]{1,120}>/g, " ");

  const sections: DistilledSection[] = [];
  let current: DistilledSection = { heading: null, level: 0, body: "" };
  let skipLevel: number | null = null;
  const bodyLines: string[] = [];

  const flush = (): void => {
    const body = bodyLines.join(" ").replace(/\s+/g, " ").trim();
    bodyLines.length = 0;
    if (current.heading || body) {
      sections.push({ heading: current.heading, level: current.level, body });
    }
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const hm = /^(#{1,3})\s+(.+)$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].replace(/[*`#_]/g, "").replace(/\s+/g, " ").trim();
      if (skipLevel !== null && level > skipLevel) {
        continue;
      }
      flush();
      if (SKIP_DISTILL_HEADING_RE.test(title)) {
        skipLevel = level;
        current = { heading: null, level: 0, body: "" };
      } else {
        skipLevel = null;
        current = { heading: title, level, body: "" };
      }
      continue;
    }
    if (skipLevel !== null) continue;
    if (DISCLAIMER_LINE_RE.test(line)) continue;
    if (/^\|[\s:|-]+\|$/.test(line)) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    const cleanedLine = line.replace(/^>\s*/, "").replace(/^[-*+]\s+/, "").replace(/\|/g, " ").replace(/\s+/g, " ").trim();
    if (cleanedLine) bodyLines.push(cleanedLine);
  }
  flush();
  return sections;
}

function splitSentences(text: string): string[] {
  if (!text) return [];
  const raw = text.split(/(?<=[.!?\u3002\uff01\uff1f])\s+|(?<=[\u3002\uff01\uff1f])/);
  return raw.map((s) => s.trim()).filter((s) => s.length > 0);
}

function takeSentencesUpTo(text: string, budget: number): string {
  if (budget <= 0 || !text) return "";
  if (text.length <= budget) return text;
  const sentences = splitSentences(text);
  const kept: string[] = [];
  let used = 0;
  for (const s of sentences) {
    const addLen = kept.length > 0 ? s.length + 1 : s.length;
    if (used + addLen <= budget) {
      kept.push(s);
      used += addLen;
    } else if (kept.length === 0) {
      return truncateAtWordBoundary(s, budget);
    } else {
      break;
    }
  }
  return kept.join(" ");
}

export function distillSkillMd(skillMd: string, maxChars = MAX_EMBEDDING_SKILL_MD_CHARS): string {
  if (!skillMd || maxChars <= 0) return "";
  const sections = splitCleanSections(skillMd);
  if (sections.length === 0) return "";

  const fullFormatted = sections
    .map((s) => {
      if (s.heading && s.body) return `${"#".repeat(Math.max(1, s.level))} ${s.heading}\n${s.body}`;
      if (s.heading) return `${"#".repeat(Math.max(1, s.level))} ${s.heading}`;
      return s.body;
    })
    .join("\n\n")
    .trim();

  if (fullFormatted.length <= maxChars) {
    return fullFormatted;
  }

  if (maxChars <= 600) {
    const flatText = sections.map((s) => s.body).filter(Boolean).join(" ");
    if (maxChars < 24) {
      return truncateAtWordBoundary(flatText || fullFormatted, maxChars);
    }

    const collectHeadings = (skipGeneric: boolean): string[] => {
      const seenHeadings = new Set<string>();
      const out: string[] = [];
      for (const s of sections) {
        if (!s.heading) continue;
        if (skipGeneric && s.level === 1 && out.length === 0 && sections.length > 1) continue;
        if (skipGeneric && GENERIC_OUTLINE_HEADING_RE.test(s.heading)) continue;
        const norm = s.heading.toLowerCase();
        if (seenHeadings.has(norm)) continue;
        seenHeadings.add(norm);
        out.push(s.heading);
      }
      return out;
    };

    const outlineHeadings = collectHeadings(true);
    const effectiveHeadings = outlineHeadings.length > 0 ? outlineHeadings : collectHeadings(false);

    if (effectiveHeadings.length > 0) {
      const prefix = "Topics: ";
      const outlineBudget = Math.max(prefix.length + 1, Math.floor(maxChars * 0.58));
      const picked: string[] = [];
      let outlineUsed = prefix.length;
      for (const h of effectiveHeadings) {
        const piece = picked.length > 0 ? `; ${h}` : h;
        if (outlineUsed + piece.length <= outlineBudget) {
          picked.push(h);
          outlineUsed += piece.length;
        } else if (picked.length === 0) {
          const trunc = truncateAtWordBoundary(h, outlineBudget - prefix.length);
          if (trunc) picked.push(trunc);
          break;
        }
      }
      const outlinePart = picked.length > 0 ? `${prefix}${picked.join("; ")}` : "";
      const bodyBudget = maxChars - outlinePart.length - (outlinePart ? 3 : 0);
      const firstBody = sections.find((s) => s.body.length >= 20)?.body ?? sections.find((s) => s.body)?.body ?? "";
      const bodyPart = bodyBudget >= 30 && firstBody ? takeSentencesUpTo(firstBody, bodyBudget) : "";
      const combined = outlinePart && bodyPart ? `${outlinePart} | ${bodyPart}` : outlinePart || bodyPart;
      if (combined) {
        return combined.length <= maxChars ? combined : truncateAtWordBoundary(combined, maxChars);
      }
    }

    const fallback = flatText || fullFormatted;
    const taken = takeSentencesUpTo(fallback, maxChars);
    return taken.length <= maxChars ? taken : truncateAtWordBoundary(taken, maxChars);
  }

  const cappedSections = sections.slice(0, MAX_DISTILL_SECTIONS);
  const headingCap = Math.floor(maxChars * 0.35);
  let headingChars = 0;
  const keptHeadings: (string | null)[] = cappedSections.map((s) => {
    if (!s.heading) return null;
    const hLine = `${"#".repeat(Math.max(1, s.level))} ${s.heading}`;
    if (headingChars + hLine.length + 2 <= headingCap) {
      headingChars += hLine.length + 2;
      return hLine;
    }
    return null;
  });

  const MIN_BODY_CHARS_PER_SECTION = 40;
  const maxBodySections = Math.max(1, Math.floor((maxChars - headingChars) / MIN_BODY_CHARS_PER_SECTION));
  const nonEmptyBodyIndices = cappedSections
    .map((s, i) => (s.body.length > 0 ? i : -1))
    .filter((i) => i >= 0)
    .slice(0, maxBodySections);
  const bodySet = new Set<number>(nonEmptyBodyIndices);
  const bodyAlloc = new Array<number>(cappedSections.length).fill(0);
  const activeSectionCount = cappedSections.filter((_, i) => Boolean(keptHeadings[i]) || bodySet.has(i)).length;
  const separatorOverhead = Math.min(Math.floor(maxChars * 0.15), Math.max(0, activeSectionCount - 1) * 2);
  let remaining = Math.max(0, maxChars - headingChars - separatorOverhead);

  if (nonEmptyBodyIndices.length > 0 && remaining > 0) {
    const active = new Set<number>(nonEmptyBodyIndices);
    while (active.size > 0 && remaining > 0) {
      let totalWeight = 0;
      for (const idx of active) {
        totalWeight += idx === 0 ? 1.5 : 1;
      }
      let allocatedAny = false;
      for (const idx of [...active]) {
        const w = idx === 0 ? 1.5 : 1;
        const share = Math.max(1, Math.floor((remaining * w) / totalWeight));
        const need = cappedSections[idx].body.length - bodyAlloc[idx];
        const give = Math.min(need, share, remaining);
        if (give > 0) {
          bodyAlloc[idx] += give;
          remaining -= give;
          allocatedAny = true;
        }
        if (bodyAlloc[idx] >= cappedSections[idx].body.length) {
          active.delete(idx);
        }
      }
      if (!allocatedAny) break;
    }
  }

  const outParts: string[] = [];
  for (let i = 0; i < cappedSections.length; i += 1) {
    const h = keptHeadings[i];
    const b = bodyAlloc[i] > 0 ? takeSentencesUpTo(cappedSections[i].body, bodyAlloc[i]) : "";
    if (h && b) outParts.push(`${h}\n${b}`);
    else if (h) outParts.push(h);
    else if (b) outParts.push(b);
  }
  const assembled = outParts.join("\n\n").trim();
  if (!assembled) {
    return truncateAtWordBoundary(fullFormatted, maxChars);
  }
  return assembled.length <= maxChars ? assembled : truncateAtWordBoundary(assembled, maxChars);
}
