import {
  SKILL_CARD_SEMANTICS_SCHEMA,
  validateSkillCardSemantics,
  type SkillCardLlmSemantics,
} from "./skill-card.js";

export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: {
    true_description: string;
    false_description: string;
  };
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface NoulAnswer {
  type: "noul";
  noul: number;
  confidence: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ScoreAnswer {
  type: "score";
  score: number;
  confidence: number;
  probabilities: Record<string, number>;
  legend?: Record<string, string>;
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface DecisionUsage {
  total_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
}

export interface DecisionResponse {
  answers: Record<string, DecisionAnswer>;
  usage: DecisionUsage;
  latencyMs: number;
}

export interface GeminiUsageStats {
  decisionCalls: number;
  decisionInputTokens: number;
  decisionOutputTokens: number;
  decisionTotalMs: number;
  embedCalls: number;
  embedTexts: number;
  embedTotalMs: number;
}

export interface GeminiV3ClientOptions {
  apiKey?: string;
  decisionModel?: string;
  embeddingModel?: string;
  summaryModel?: string;
  maxRetries?: number;
  timeoutMs?: number;
}

export const DEFAULT_DECISION_MODEL = "gemini-decision-2";

const DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1/interactions";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status >= 500;
}

function sanitizeUtf16(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += input[i];
    }
  }
  return out;
}

export function l2Normalize(values: readonly number[]): Float32Array {
  const out = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i] ?? 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < values.length; i += 1) {
      out[i] = (values[i] ?? 0) / norm;
    }
  }
  return out;
}

export function quantizeInt8(vec: Float32Array): Buffer {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const a = Math.abs(vec[i] ?? 0);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const invScale = maxAbs > 0 ? 127 / maxAbs : 0;
  const buf = Buffer.allocUnsafe(4 + vec.length);
  buf.writeFloatLE(scale, 0);
  for (let i = 0; i < vec.length; i += 1) {
    const q = Math.round((vec[i] ?? 0) * invScale);
    buf.writeInt8(Math.max(-127, Math.min(127, q)), 4 + i);
  }
  return buf;
}

export function dotInt8(query: Float32Array, blob: Uint8Array): number {
  if (blob.byteLength !== 4 + query.length) return 0;
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const scale = view.getFloat32(0, true);
  let acc = 0;
  for (let i = 0; i < query.length; i += 1) {
    acc += (query[i] ?? 0) * view.getInt8(4 + i);
  }
  return acc * scale;
}

export function formatEmbeddingDocument(title: string, text: string): string {
  return `title: ${title.trim() || "none"} | text: ${text.trim()}`;
}

export function formatEmbeddingQuery(query: string): string {
  return `task: search result | query: ${query.trim()}`;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function run(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => run()));
  return results;
}

export class GeminiV3Client {
  private readonly apiKey: string;
  readonly decisionModel: string;
  private readonly embeddingModel: string;
  private readonly summaryModel: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  readonly stats: GeminiUsageStats = {
    decisionCalls: 0,
    decisionInputTokens: 0,
    decisionOutputTokens: 0,
    decisionTotalMs: 0,
    embedCalls: 0,
    embedTexts: 0,
    embedTotalMs: 0,
  };

  constructor(opts: GeminiV3ClientOptions = {}) {
    const key = opts.apiKey ?? process.env.GEMINI_API_KEY ?? "";
    if (!key) {
      throw new Error("GeminiV3Client requires GEMINI_API_KEY in environment or options");
    }
    this.apiKey = key;
    this.decisionModel = opts.decisionModel?.trim() || DEFAULT_DECISION_MODEL;
    this.embeddingModel = opts.embeddingModel ?? "gemini-embedding-2";
    this.summaryModel = opts.summaryModel ?? "gemini-3.5-flash-lite";
    this.maxRetries = opts.maxRetries ?? 4;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  private async postJson(url: string, body: unknown): Promise<{ data: unknown; latencyMs: number }> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => { controller.abort(); }, this.timeoutMs);
      const t0 = Date.now();
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "x-goog-api-key": this.apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (res.ok) {
          const data: unknown = await res.json();
          const latencyMs = Date.now() - t0;
          return { data, latencyMs };
        }
        const errText = await res.text().catch(() => "");
        lastError = new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 300)}`);
        if (!isRetryableStatus(res.status) || attempt === this.maxRetries) {
          throw lastError;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        if (err === lastError) throw err;
        lastError = err instanceof Error ? err : new Error(message);
        if (attempt === this.maxRetries) throw lastError;
      } finally {
        clearTimeout(timer);
      }
      const backoffMs = Math.min(12_000, 600 * 2 ** attempt + Math.floor(Math.random() * 350));
      await sleep(backoffMs);
    }
    throw lastError ?? new Error("Gemini API request failed");
  }

  async decide(
    input: string | { type: "text"; text: string }[],
    questions: Record<string, DecisionQuestion>,
  ): Promise<DecisionResponse> {
    const cleanInput =
      typeof input === "string"
        ? sanitizeUtf16(input)
        : input.map((p) => ({ ...p, text: sanitizeUtf16(p.text) }));
    const payload = {
      model: this.decisionModel,
      input: cleanInput,
      questions,
    };
    const { data: rawData, latencyMs } = await this.postJson(DECISIONS_URL, payload);
    const data = rawData as {
      answers?: Record<string, DecisionAnswer>;
      usage?: Partial<DecisionUsage>;
    };

    const rawAnswers = (data.answers ?? {}) as Record<string, DecisionAnswer | undefined>;
    const answers: Record<string, DecisionAnswer> = {};
    for (const [qKey, qSpec] of Object.entries(questions)) {
      const ans = rawAnswers[qKey];
      if (!ans || ans.type !== qSpec.type) {
        throw new Error(
          `Gemini Decisions API returned incomplete/mismatched answer for "${qKey}" (expected ${qSpec.type}, got ${ans ? ans.type : "missing"})`,
        );
      }
      answers[qKey] = ans;
    }

    const usage: DecisionUsage = {
      total_tokens: data.usage?.total_tokens ?? 0,
      total_input_tokens: data.usage?.total_input_tokens ?? 0,
      total_output_tokens: data.usage?.total_output_tokens ?? 0,
    };
    this.stats.decisionCalls += 1;
    this.stats.decisionInputTokens += usage.total_input_tokens;
    this.stats.decisionOutputTokens += usage.total_output_tokens;
    this.stats.decisionTotalMs += latencyMs;

    return {
      answers,
      usage,
      latencyMs,
    };
  }

  async embedText(text: string, outputDimensionality = 768): Promise<Float32Array> {
    const url = `${API_BASE}/models/${this.embeddingModel}:embedContent`;
    const { data: rawData, latencyMs } = await this.postJson(url, {
      model: `models/${this.embeddingModel}`,
      content: { parts: [{ text: sanitizeUtf16(text) }] },
      outputDimensionality,
    });
    const data = rawData as { embedding?: { values?: number[] } };
    const values = data.embedding?.values;
    if (!values || values.length === 0) {
      throw new Error("Gemini embedContent returned empty embedding vector");
    }
    this.stats.embedCalls += 1;
    this.stats.embedTexts += 1;
    this.stats.embedTotalMs += latencyMs;
    return l2Normalize(values);
  }

  async batchEmbedTexts(
    texts: readonly string[],
    outputDimensionality = 768,
    chunkSize = 40,
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const url = `${API_BASE}/models/${this.embeddingModel}:batchEmbedContents`;
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += chunkSize) {
      const slice = texts.slice(i, i + chunkSize);
      const { data: rawData, latencyMs } = await this.postJson(url, {
        requests: slice.map((text) => ({
          model: `models/${this.embeddingModel}`,
          content: { parts: [{ text: sanitizeUtf16(text) }] },
          outputDimensionality,
        })),
      });
      const data = rawData as { embeddings?: { values?: number[] }[] };
      const vecs = data.embeddings ?? [];
      if (vecs.length !== slice.length) {
        throw new Error(`Gemini batchEmbedContents returned ${vecs.length} vectors for ${slice.length} inputs`);
      }
      this.stats.embedCalls += 1;
      this.stats.embedTexts += slice.length;
      this.stats.embedTotalMs += latencyMs;
      for (const item of vecs) {
        out.push(l2Normalize(item.values ?? []));
      }
    }
    return out;
  }

  async summarizeSkill(params: {
    name: string;
    description: string;
    language: string;
    skillMd: string;
  }): Promise<{ summary: string; tags: string[] }> {
    const langHint =
      params.language === "zh"
        ? "Chinese (Simplified)"
        : params.language === "ja"
          ? "Japanese"
          : params.language === "ko"
            ? "Korean"
            : params.language === "es"
              ? "Spanish"
              : params.language === "fr"
                ? "French"
                : "English";
    const prompt = [
      `Write a crisp 1-2 sentence investment-skill summary in ${langHint} (under ~120 chars for CJK or ~220 chars for Latin languages), stating what the skill does and its key data source/API or method. Do not copy fluff.`,
      "Also return 3-6 concise lowercase topic tags (e.g. 'a-share', 'dcf', 'quant', 'on-chain', 'etf').",
      "",
      `Name: ${params.name}`,
      `Description: ${params.description.slice(0, 600)}`,
      `SKILL.md excerpt:\n${params.skillMd.slice(0, 3500)}`,
    ].join("\n");

    const { data } = await this.postJson(INTERACTIONS_URL, {
      model: this.summaryModel,
      store: false,
      input: sanitizeUtf16(prompt),
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["summary", "tags"],
        },
      },
    });

    const raw = data as {
      steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
    };
    const modelSteps = (raw.steps ?? []).filter((s) => s.type === "model_output");
    const lastStep = modelSteps.at(-1);
    const jsonText = (lastStep?.content ?? [])
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    const parsed = JSON.parse(jsonText) as { summary?: unknown; tags?: unknown };
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 400) : "";
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((t) => t.trim().replace(/^#+/, "").slice(0, 40))
          .slice(0, 8)
      : [];
    return { summary, tags };
  }

  async extractStructuredJson(
    prompt: string,
    schema: Record<string, unknown>,
    systemInstruction?: string,
  ): Promise<{ data: unknown; latencyMs: number; usage: DecisionUsage }> {
    const body: Record<string, unknown> = {
      model: this.summaryModel,
      store: false,
      input: sanitizeUtf16(prompt),
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema,
      },
    };
    if (systemInstruction && systemInstruction.trim().length > 0) {
      body.system_instruction = sanitizeUtf16(systemInstruction);
    }
    const { data, latencyMs } = await this.postJson(INTERACTIONS_URL, body);

    const raw = data as {
      steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
      usage?: Partial<DecisionUsage>;
    };
    const modelSteps = (raw.steps ?? []).filter((s) => s.type === "model_output");
    const lastStep = modelSteps.at(-1);
    const jsonText = (lastStep?.content ?? [])
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    if (!jsonText) {
      throw new Error("Empty model_output from interactions API");
    }

    return {
      data: JSON.parse(jsonText) as unknown,
      latencyMs,
      usage: {
        total_tokens: raw.usage?.total_tokens ?? 0,
        total_input_tokens: raw.usage?.total_input_tokens ?? 0,
        total_output_tokens: raw.usage?.total_output_tokens ?? 0,
      },
    };
  }

  async extractSkillCardSemantics(prompt: string): Promise<{
    semantics: SkillCardLlmSemantics;
    latencyMs: number;
    usage: DecisionUsage;
  }> {
    const { data, latencyMs } = await this.postJson(INTERACTIONS_URL, {
      model: this.summaryModel,
      store: false,
      input: sanitizeUtf16(prompt),
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: SKILL_CARD_SEMANTICS_SCHEMA,
      },
    });

    const raw = data as {
      steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
      usage?: Partial<DecisionUsage>;
    };
    const modelSteps = (raw.steps ?? []).filter((s) => s.type === "model_output");
    const lastStep = modelSteps.at(-1);
    const jsonText = (lastStep?.content ?? [])
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    const parsed: unknown = JSON.parse(jsonText);
    const checked = validateSkillCardSemantics(parsed);
    if (!checked.ok) {
      throw new Error(`Gemini skill-card semantics validation failed: ${checked.issues.join(", ")}`);
    }

    const usage: DecisionUsage = {
      total_tokens: raw.usage?.total_tokens ?? 0,
      total_input_tokens: raw.usage?.total_input_tokens ?? 0,
      total_output_tokens: raw.usage?.total_output_tokens ?? 0,
    };

    return {
      semantics: {
        ...checked.semantics,
        model: this.summaryModel,
        extractedAt: new Date().toISOString(),
      },
      latencyMs,
      usage,
    };
  }
}
