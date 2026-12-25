import { truncateAtWordBoundary } from "./skill-card.js";

const SKIP_DISTILL_HEADING_RE =
  /^(?:(?:install(?:ation|ing)?|setup|prerequisites?|requirements?|getting\s+started|quick\s*start|changelog|version\s+history|license|contributing|credits|acknowledgments?|disclaimer|macos|linux|windows|pip|npm|homebrew)\b|(?:\u5b89\u88c5|\u73af\u5883\u914d\u7f6e|\u4f9d\u8d56|\u524d\u7f6e\u6761\u4ef6|\u66f4\u65b0\u65e5\u5fd7|\u8bb8\u53ef\u8bc1|\u514d\u8d23\u58f0\u660e))/i;
const GENERIC_OUTLINE_HEADING_RE =
  /^(?:(?:overview|introduction|intro|about|usage|description|summary|purpose|process|notes?|examples?|faq|references?|when\s+to\s+use|how\s+it\s+works)\b|(?:\u7b80\u4ecb|\u6982\u8ff0|\u4f7f\u7528\u65b9\u6cd5|\u8bf4\u660e|\u6ce8\u610f\u4e8b\u9879|\u793a\u4f8b|\u53c2\u8003))/i;
const DISCLAIMER_LINE_RE =
  /^>?\s*\*{0,2}(?:disclaimer|legal\s+notice|not\s+financial\s+advice|\u514d\u8d23\u58f0\u660e)\*{0,2}\s*[:\uff1a]/i;

export const MAX_EMBEDDING_SKILL_MD_CHARS = 5000;
export const MAX_STAGE2_SKILL_MD_CHARS = 300;
export const MAX_KWIC_SCAN_CHARS = 24_000;
export const MAX_STAGE2_KWIC_CHARS = 340;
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

export const SEARCH_EN_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "about", "over", "under",
  "how", "can", "use", "using", "get", "find", "best", "top", "show", "list", "what", "are",
  "skill", "skills", "tool", "tools", "agent", "agents", "data", "api", "mcp", "free", "need",
  "want", "help", "query", "search", "check", "fetch", "pull", "build", "make", "run",
]);

export const SEARCH_CJK_STOPWORDS: ReadonlySet<string> = new Set([
  "\u5982\u4f55", "\u600e\u4e48", "\u4ec0\u4e48", "\u53ef\u4ee5", "\u9700\u8981", "\u4f7f\u7528",
  "\u4e00\u4e2a", "\u8fdb\u884c", "\u76f8\u5173", "\u6280\u80fd", "\u5de5\u5177", "\u5206\u6790",
  "\u6570\u636e", "\u67e5\u8be2", "\u83b7\u53d6", "\u652f\u6301", "\u63d0\u4f9b", "\u5e2e\u6211",
  "\u63a8\u8350", "\u63a5\u53e3", "\u514d\u8d39", "\u6700\u65b0", "\u67e5\u770b",
]);

interface WeightedKwicTerm {
  term: string;
  lower: string;
  isCjk: boolean;
  needsBoundary: boolean;
  weight: number;
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function findTermIndex(haystackLower: string, term: WeightedKwicTerm, fromIndex = 0): number {
  let idx = haystackLower.indexOf(term.lower, fromIndex);
  while (idx !== -1) {
    if (!term.needsBoundary) return idx;
    const before = idx > 0 ? haystackLower.charCodeAt(idx - 1) : 0;
    const after = idx + term.lower.length < haystackLower.length ? haystackLower.charCodeAt(idx + term.lower.length) : 0;
    if (!isAsciiWordChar(before) && !isAsciiWordChar(after)) return idx;
    idx = haystackLower.indexOf(term.lower, idx + 1);
  }
  return -1;
}

function extractWeightedKwicTerms(query: string): WeightedKwicTerm[] {
  const out = new Map<string, WeightedKwicTerm>();
  const add = (term: string, isCjk: boolean, weight: number): void => {
    const lower = term.toLowerCase();
    const prev = out.get(lower);
    if (!prev || weight > prev.weight) {
      out.set(lower, {
        term,
        lower,
        isCjk,
        needsBoundary: !isCjk && lower.length <= 4,
        weight,
      });
    }
  };

  const cjkRuns = query.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/gu) ?? [];
  const fallbackCjk: string[] = [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length === 2) {
      if (SEARCH_CJK_STOPWORDS.has(run)) fallbackCjk.push(run);
      else add(run, true, 1.8);
    } else if (chars.length >= 3 && chars.length <= 6) {
      add(run, true, 2.5);
      for (let i = 0; i < chars.length - 1; i += 1) {
        const bg = `${chars[i]}${chars[i + 1]}`;
        if (!SEARCH_CJK_STOPWORDS.has(bg)) add(bg, true, 1.0);
      }
    } else if (chars.length > 6) {
      for (let i = 0; i < chars.length - 1; i += 1) {
        const bg = `${chars[i]}${chars[i + 1]}`;
        if (SEARCH_CJK_STOPWORDS.has(bg)) fallbackCjk.push(bg);
        else add(bg, true, 1.2);
      }
    }
  }

  const asciiTokens = query.match(/[A-Za-z0-9_]+/g) ?? [];
  const fallbackAscii: string[] = [];
  for (const tok of asciiTokens) {
    const lower = tok.toLowerCase();
    const hasDigit = /\d/.test(tok);
    const hasUpper = /[A-Z]/.test(tok);
    const hasUnderscore = tok.includes("_");
    const isAllUpperShort = tok.length >= 2 && tok.length <= 6 && tok === tok.toUpperCase() && hasUpper;
    if (tok.length < 2) continue;
    if (tok.length === 2 && !isAllUpperShort && !hasDigit) continue;
    if (SEARCH_EN_STOPWORDS.has(lower)) {
      fallbackAscii.push(tok);
      continue;
    }
    if (hasUnderscore || (hasDigit && /[A-Za-z]/.test(tok)) || (hasDigit && tok.length >= 4) || isAllUpperShort) {
      add(tok, false, 3.0);
    } else if (tok.length >= 7) {
      add(tok, false, 2.0);
    } else {
      add(tok, false, 1.2);
    }
  }

  if (out.size === 0) {
    for (const bg of fallbackCjk.slice(0, 6)) add(bg, true, 1.0);
    for (const tok of fallbackAscii.slice(0, 6)) add(tok, false, 1.0);
  }

  return [...out.values()].sort((a, b) => b.weight - a.weight || b.lower.length - a.lower.length).slice(0, 14);
}

export function sanitizeUntrustedEvidence(raw: string, maxChars = MAX_STAGE2_KWIC_CHARS): string {
  if (!raw || maxChars <= 0) return "";
  const cleaned = raw
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/```+/g, " ")
    .replace(/\[#\d+\]/g, "(#)")
    .replace(/[<>]/g, " ")
    .replace(/"/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length <= maxChars ? cleaned : truncateAtWordBoundary(cleaned, maxChars);
}

function buildLowerWithOrigMap(flat: string): { lower: string; origAt: number[] } {
  let lower = "";
  const origAt: number[] = [];
  for (let i = 0; i < flat.length; i += 1) {
    const ch = flat[i];
    const code = flat.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < flat.length) {
      const nextCode = flat.charCodeAt(i + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        const pair = flat.slice(i, i + 2);
        const folded = pair.toLowerCase();
        for (let k = 0; k < folded.length; k += 1) origAt.push(i);
        lower += folded;
        i += 1;
        continue;
      }
    }
    const folded = ch.toLowerCase();
    for (let k = 0; k < folded.length; k += 1) origAt.push(i);
    lower += folded;
  }
  return { lower, origAt };
}

function snapSurrogateStart(text: string, idx: number): number {
  if (idx > 0 && idx < text.length) {
    const code = text.charCodeAt(idx);
    if (code >= 0xdc00 && code <= 0xdfff) return idx + 1;
  }
  return idx;
}

function snapSurrogateEnd(text: string, start: number, end: number): number {
  if (end > start && end <= text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) return end - 1;
  }
  return end;
}

export function extractQueryAnchoredKwic(
  rawText: string,
  query: string,
  opts: { maxChars?: number; existingContext?: string } = {},
): string {
  const maxChars = opts.maxChars ?? MAX_STAGE2_KWIC_CHARS;
  if (!rawText || !query.trim() || maxChars < 40) return "";
  const terms = extractWeightedKwicTerms(query);
  if (terms.length === 0) return "";

  const bounded = rawText.length > MAX_KWIC_SCAN_CHARS ? rawText.slice(0, MAX_KWIC_SCAN_CHARS) : rawText;
  const noFrontmatter = bounded.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const flat = noFrontmatter.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const { lower: flatLower, origAt } = buildLowerWithOrigMap(flat);

  const anchors: { pos: number; termIdx: number; len: number; weight: number }[] = [];
  const MAX_HITS_PER_TERM = 6;
  for (let tIdx = 0; tIdx < terms.length; tIdx += 1) {
    const term = terms[tIdx];
    let from = 0;
    let found = 0;
    while (found < MAX_HITS_PER_TERM) {
      const lowerPos = findTermIndex(flatLower, term, from);
      if (lowerPos === -1) break;
      const origPos = origAt[lowerPos] ?? flat.length - 1;
      const lowerEnd = Math.min(flatLower.length - 1, lowerPos + term.lower.length - 1);
      const origEnd = (origAt[lowerEnd] ?? origPos) + 1;
      anchors.push({
        pos: origPos,
        termIdx: tIdx,
        len: Math.max(1, origEnd - origPos),
        weight: term.weight,
      });
      from = lowerPos + term.lower.length;
      found += 1;
    }
  }
  if (anchors.length === 0) return "";

  const novelTermIndices = new Set<number>();
  if (opts.existingContext) {
    const existingLower = opts.existingContext.toLowerCase();
    const matchedTermIndices = new Set(anchors.map((a) => a.termIdx));
    for (const tIdx of matchedTermIndices) {
      if (findTermIndex(existingLower, terms[tIdx], 0) === -1) {
        novelTermIndices.add(tIdx);
      }
    }
    if (novelTermIndices.size === 0) return "";
  } else {
    for (const a of anchors) novelTermIndices.add(a.termIdx);
  }

  const canSplitTwo = maxChars >= 120;
  const singleSpan = canSplitTwo ? Math.min(180, Math.floor((maxChars - 5) / 2)) : maxChars;
  const halfSpan = Math.floor(singleSpan / 2);

  const scoreAnchor = (
    centerPos: number,
    alreadyCovered: ReadonlySet<number>,
  ): { score: number; covered: Set<number>; coversNovel: boolean } => {
    const lo = Math.max(0, centerPos - halfSpan);
    const hi = Math.min(flat.length, centerPos + halfSpan);
    const covered = new Set<number>();
    let score = 0;
    let coversNovel = false;
    for (const a of anchors) {
      if (a.pos >= lo && a.pos <= hi && !covered.has(a.termIdx)) {
        covered.add(a.termIdx);
        const isNovel = novelTermIndices.has(a.termIdx);
        if (isNovel) coversNovel = true;
        const baseWeight = isNovel ? a.weight * 3 : a.weight * 0.5;
        score += alreadyCovered.has(a.termIdx) ? baseWeight * 0.35 : baseWeight;
      }
    }
    return { score, covered, coversNovel };
  };

  const extractSnippet = (
    anchor: { pos: number; len: number },
    spanBudget: number,
  ): { start: number; end: number; text: string } => {
    const anchorEnd = Math.min(flat.length, anchor.pos + anchor.len);
    const extra = Math.max(0, spanBudget - anchor.len);
    let start = Math.max(0, anchor.pos - Math.floor(extra * 0.38));
    let end = Math.min(flat.length, start + spanBudget);
    if (end < anchorEnd) {
      end = Math.min(flat.length, anchorEnd);
      start = Math.max(0, end - spanBudget);
    } else if (end - start < spanBudget && start > 0) {
      start = Math.max(0, end - spanBudget);
    }
    if (start > 0) {
      const nextSpace = flat.indexOf(" ", start);
      if (nextSpace !== -1 && nextSpace - start <= 20 && nextSpace + 1 <= anchor.pos) {
        start = nextSpace + 1;
      }
    }
    if (end < flat.length) {
      const prevSpace = flat.lastIndexOf(" ", end);
      if (prevSpace >= anchorEnd && end - prevSpace <= 20) {
        end = prevSpace;
      }
    }
    start = snapSurrogateStart(flat, start);
    end = snapSurrogateEnd(flat, start, end);
    return { start, end, text: flat.slice(start, end).trim() };
  };

  const firstPool = anchors.filter((a) => novelTermIndices.has(a.termIdx));
  const candidatesForFirst = firstPool.length > 0 ? firstPool : anchors;
  let bestFirst = candidatesForFirst[0];
  let bestFirstScore = -1;
  let firstCovered = new Set<number>();
  for (const a of candidatesForFirst) {
    const res = scoreAnchor(a.pos, new Set());
    if (res.score > bestFirstScore || (res.score === bestFirstScore && a.pos < bestFirst.pos)) {
      bestFirst = a;
      bestFirstScore = res.score;
      firstCovered = res.covered;
    }
  }

  let bestSecond: (typeof anchors)[number] | null = null;
  let bestSecondScore = 0;
  if (canSplitTwo && bestFirst.len + 24 <= singleSpan) {
    for (const a of anchors) {
      if (Math.abs(a.pos - bestFirst.pos) < singleSpan + 20) continue;
      const res = scoreAnchor(a.pos, firstCovered);
      if (res.score > bestSecondScore || (res.score === bestSecondScore && bestSecond && a.pos < bestSecond.pos)) {
        bestSecond = a;
        bestSecondScore = res.score;
      }
    }
  }

  if (!bestSecond) {
    const one = extractSnippet(bestFirst, maxChars);
    return sanitizeUntrustedEvidence(one.text, maxChars);
  }

  const ordered = bestFirst.pos <= bestSecond.pos ? [bestFirst, bestSecond] : [bestSecond, bestFirst];
  const s1 = extractSnippet(ordered[0], singleSpan);
  const clean1 = sanitizeUntrustedEvidence(s1.text, singleSpan);
  const remBudget = maxChars - clean1.length - 5;
  if (remBudget < 40 || ordered[1].len > remBudget) {
    const one = extractSnippet(bestFirst, maxChars);
    return sanitizeUntrustedEvidence(one.text, maxChars);
  }
  const s2 = extractSnippet(ordered[1], remBudget);
  if (s2.start <= s1.end) {
    const merged = extractSnippet(bestFirst, maxChars);
    return sanitizeUntrustedEvidence(merged.text, maxChars);
  }
  const clean2 = sanitizeUntrustedEvidence(s2.text, remBudget);
  if (!clean1) return clean2;
  if (!clean2) return clean1;
  return `${clean1} ... ${clean2}`;
}
