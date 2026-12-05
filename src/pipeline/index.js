// Orchestrator: preprocess -> classify (topic+sentiment) -> retrieve -> generate -> guardrails/route.
// Every stage's output and timing is kept in `trace` so the UI can show the whole chain to judges.
import { preprocess } from "./preprocess.js";
import { classify } from "./classify.js";
import { retrieve } from "./retrieve.js";
import { generate } from "./generate.js";
import { guardrails, route, SLA } from "./route.js";

async function timed(trace, stage, fn) {
  const t0 = performance.now();
  const out = await fn();
  trace.push({ stage, ms: Math.round(performance.now() - t0) });
  return out;
}

/**
 * @param item  { id?, text, author?, platform?, post_context?, created_at?, thread_id? }
 * @param track loaded track (config.loadTrack)
 * @param ctx   { thread?: string[], feedback?: string }
 */
export async function runPipeline(item, track, ctx = {}) {
  const trace = [];
  const pre = await timed(trace, "preprocess", () => preprocess(item));
  const analysis = await timed(trace, "classify", () => classify(pre, item, track, ctx));
  const docs = await timed(trace, "retrieve", () =>
    analysis.needs_reply ? retrieve(`${pre.normalized} ${analysis.key_entities?.join(" ") || ""}`, track, analysis) : []);
  const draft = await timed(trace, "generate", () => generate(pre, item, analysis, docs, track, ctx));
  const issues = guardrails(draft, analysis, docs, track);
  const decision = route(pre, analysis, draft, issues, track);
  trace.push({ stage: "route", ms: 0 });

  return {
    id: item.id || crypto.randomUUID(),
    track: track.id,
    input: { text: item.text, author: item.author || "", platform: item.platform || "facebook", post_context: item.post_context || "", created_at: item.created_at || new Date().toISOString(), timestamp_missing: Boolean(item.timestamp_missing), expected: item.expected },
    pre,
    analysis,
    docs: docs.map(({ id, title, body, score }) => ({ id, title, body, score })),
    draft,
    issues,
    decision,
    sla_minutes: SLA[analysis.urgency],
    status: decision.action === "auto_post" ? "posted" : decision.action === "ignore" ? "ignored" : "pending",
    final_reply: decision.action === "auto_post" ? draft.reply : "",
    trace,
    processed_at: new Date().toISOString(),
  };
}
