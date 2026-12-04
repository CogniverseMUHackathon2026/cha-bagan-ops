// DeepSeek adapter over its OpenAI-compatible chat completions API (no SDK). JSON mode via response_format.

import type { Reasoning, ReasoningOutput, ReasoningTask } from "@ops/core";
import { postJson, ReasoningHttpError } from "./http";
import { buildPrompt, parseModelJson } from "./prompts";

export interface DeepSeekOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  baseUrl?: string;
}

export class DeepSeekReasoning implements Reasoning {
  readonly name: string;
  private readonly model: string;

  constructor(private readonly opts: DeepSeekOptions) {
    this.model = opts.model ?? "deepseek-chat";
    this.name = `deepseek (${this.model})`;
  }

  async reason(task: ReasoningTask): Promise<ReasoningOutput> {
    const p = buildPrompt(task);
    const json = (await postJson(
      `${this.opts.baseUrl ?? "https://api.deepseek.com"}/chat/completions`,
      { authorization: `Bearer ${this.opts.apiKey}` },
      {
        model: this.model,
        messages: [
          { role: "system", content: p.system },
          // DeepSeek's JSON mode requires the word "json" in the prompt; the system prompt already has it.
          { role: "user", content: p.user },
        ],
        response_format: { type: "json_object" },
        temperature: 0.1,
        max_tokens: 4096,
      },
      this.opts.timeoutMs ?? 20_000,
      [this.opts.apiKey],
    )) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const raw = json.choices?.[0]?.message?.content ?? "";
    if (!raw) throw new ReasoningHttpError("deepseek returned no content", 200, true);
    const parsed = parseModelJson(raw);
    return {
      adapter: this.name,
      ok: parsed !== undefined,
      raw,
      parsed,
      error: parsed ? undefined : "model output is not JSON",
      tokens: { input: json.usage?.prompt_tokens ?? 0, output: json.usage?.completion_tokens ?? 0 },
    };
  }
}
