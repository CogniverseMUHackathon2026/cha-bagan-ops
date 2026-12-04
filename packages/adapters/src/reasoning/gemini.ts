// Gemini adapter over the public REST API (no SDK). JSON mode via responseMimeType.

import type { Reasoning, ReasoningOutput, ReasoningTask } from "@ops/core";
import { postJson, ReasoningHttpError } from "./http";
import { buildPrompt, parseModelJson } from "./prompts";

export interface GeminiOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  baseUrl?: string;
}

export class GeminiReasoning implements Reasoning {
  readonly name: string;
  private readonly model: string;

  constructor(private readonly opts: GeminiOptions) {
    this.model = opts.model ?? "gemini-2.5-flash";
    this.name = `gemini (${this.model})`;
  }

  async reason(task: ReasoningTask): Promise<ReasoningOutput> {
    const p = buildPrompt(task);
    const base = this.opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";
    const body = {
      systemInstruction: { parts: [{ text: p.system }] },
      contents: [{ role: "user", parts: [{ text: p.user }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.1, maxOutputTokens: 4096 },
    };
    // The key goes in a header, never in the URL, so it cannot leak through error messages or proxies' logs.
    const json = (await postJson(
      `${base}/models/${encodeURIComponent(this.model)}:generateContent`,
      { "x-goog-api-key": this.opts.apiKey },
      body,
      this.opts.timeoutMs ?? 20_000,
      [this.opts.apiKey],
    )) as {
      candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      promptFeedback?: { blockReason?: string };
    };
    const raw = json.candidates?.[0]?.content?.parts?.map((x) => x.text ?? "").join("") ?? "";
    if (!raw) {
      const why = json.promptFeedback?.blockReason ?? json.candidates?.[0]?.finishReason ?? "empty response";
      throw new ReasoningHttpError(`gemini returned no text (${why})`, 200, true);
    }
    const parsed = parseModelJson(raw);
    return {
      adapter: this.name,
      ok: parsed !== undefined,
      raw,
      parsed,
      error: parsed ? undefined : "model output is not JSON",
      tokens: { input: json.usageMetadata?.promptTokenCount ?? 0, output: json.usageMetadata?.candidatesTokenCount ?? 0 },
    };
  }
}
