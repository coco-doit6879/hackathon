// LLM layer. Three providers behind one function:
//   anthropic - Claude via the official SDK (needs ANTHROPIC_API_KEY)
//   ollama    - a local model (Docker or native Ollama), no key, no internet
//   mock      - keyword/template fallback inside the pipeline (no model at all)
// Pick with LLM_PROVIDER; default = anthropic if a key is set, else mock. LLM_MODE=mock forces mock.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

const DEFAULT_MODEL = { anthropic: "claude-opus-5-5", ollama: "qwen2.5:3b" };

export function provider() {
  if (process.env.LLM_MODE === "mock") return "mock";
  if (process.env.LLM_PROVIDER) return process.env.LLM_PROVIDER;
  return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "anthropic" : "mock";
}
export const model = () => process.env.LLM_MODEL || DEFAULT_MODEL[provider()] || "";
export const llmEnabled = () => provider() !== "mock";
const ollamaUrl = () => (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, "");

let client;

/**
 * One structured call: returns an object that matches the zod schema.
 * Throws on refusal / parse failure / timeout so the caller can fall back to mock logic.
 */
export async function structured({ system, user, schema, effort = "low", maxTokens = 8000 }) {
  if (provider() === "ollama") return ollamaStructured({ system, user, schema, maxTokens });

  client ??= new Anthropic();
  const res = await client.messages.parse({
    model: model(),
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: user }],
    output_config: { effort, format: zodOutputFormat(schema) },
  });
  if (res.stop_reason === "refusal") throw new Error("model refused");
  if (!res.parsed_output) throw new Error(`could not parse output (stop_reason=${res.stop_reason})`);
  return res.parsed_output;
}

// Ollama constrains decoding to the JSON schema via `format`, then we validate with zod.
async function ollamaStructured({ system, user, schema, maxTokens }) {
  const { $schema, ...jsonSchema } = z.toJSONSchema(schema);
  const res = await fetch(`${ollamaUrl()}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(Number(process.env.OLLAMA_TIMEOUT_MS) || 60_000),
    body: JSON.stringify({
      model: model(),
      stream: false,
      format: jsonSchema,
      keep_alive: "30m",
      options: { temperature: 0.1, num_ctx: Number(process.env.OLLAMA_NUM_CTX) || 4096, num_predict: Math.min(maxTokens, 1024) },
      messages: [
        { role: "system", content: `${system}\n\nRespond with JSON only, matching the given schema.` },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  const parsed = schema.safeParse(JSON.parse(body.message?.content || "{}"));
  if (!parsed.success) throw new Error(`ollama output did not match schema: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

/** For the dashboard / health check: is the configured model reachable? */
export async function llmStatus() {
  const p = provider();
  if (p !== "ollama") return { provider: p, model: model(), ready: p !== "mock" };
  try {
    const r = await fetch(`${ollamaUrl()}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const tags = (await r.json()).models?.map((m) => m.name) || [];
    const want = model().includes(":") ? model() : `${model()}:latest`;
    return { provider: p, model: model(), ready: tags.includes(want), available: tags };
  } catch (e) {
    return { provider: p, model: model(), ready: false, error: `Ollama unreachable at ${ollamaUrl()}` };
  }
}
