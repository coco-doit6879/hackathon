// Batch runner / evaluator.
//   node src/cli.js --track 3                       -> run the track's samples, print a table + accuracy
//   node src/cli.js --track 1 --input data.csv      -> run a CSV/JSON file from the organisers
//   node src/cli.js --track 1 --input data.json --out results.json
// CSV / .xlsx / JSON with a header row; column names are matched loosely (text/comment/nội dung/bình luận, ...), see src/ingest.js.
import fs from "node:fs";
import { loadTrack } from "./config.js";
import { runPipeline } from "./pipeline/index.js";
import { stats } from "./store.js";
import { llmEnabled, model, provider, llmStatus } from "./llm.js";
import { scanSpikes } from "./incident.js";
import { parseFile } from "./ingest.js";
import { dedupeByMessageId, formatExport } from "./batch-export.js";

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const track = loadTrack(arg("track") || process.env.TRACK || "1");

// Rows without a timestamp are marked timestamp_missing and spread 17' apart so they don't trigger real incidents
const rawItems = (arg("input") ? (await parseFile(arg("input"), fs.readFileSync(arg("input")))).items : track.samples).map((r, k, all) => {
  const rawTs = r.created_at || r.timestamp || r.time;
  return { ...r, timestamp_missing: !rawTs, created_at: rawTs || new Date(Date.now() - (all.length - k) * 17 * 60_000).toISOString() };
});
const { unique: items, duplicates_removed } = dedupeByMessageId(rawItems);
console.log(`Track: ${track.name} | ${items.length} unique items (deduped ${duplicates_removed}) | engine: ${llmEnabled() ? `${provider()} · ${model()}` : "mock"}\n`);
const status = await llmStatus();
if (status.provider === "ollama" && !status.ready) console.warn(`⚠ ${status.error || `model ${status.model} not pulled yet`} - results will fall back to mock.\n`);

const results = [];
let i = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (i < items.length) { const k = i++; results[k] = await runPipeline(items[k], track); }
}));

console.table(results.map((r) => ({
  text: r.input.text.slice(0, 42),
  topic: r.analysis.topic + (r.input.expected?.topic && r.input.expected.topic !== r.analysis.topic ? ` ✗(${r.input.expected.topic})` : ""),
  sentiment: r.analysis.sentiment + (r.input.expected?.sentiment && r.input.expected.sentiment !== r.analysis.sentiment ? ` ✗(${r.input.expected.sentiment})` : ""),
  urgency: r.analysis.urgency,
  action: r.decision.action,
  kb: r.docs[0]?.id || "-",
})));
console.log(JSON.stringify(stats(results), null, 2));

// Playbook 10.2 metrics: Macro-F1, KB grounded rate, P50/P95 latency
function macroF1(pairs) {
  if (!pairs.length) return null;
  const labels = [...new Set(pairs.flatMap(([g, p]) => [g, p]))];
  const f1s = labels.map((l) => {
    const tp = pairs.filter(([g, p]) => g === l && p === l).length;
    const fp = pairs.filter(([g, p]) => g !== l && p === l).length;
    const fn = pairs.filter(([g, p]) => g === l && p !== l).length;
    return tp ? (2 * tp) / (2 * tp + fp + fn) : 0;
  });
  return Number((f1s.reduce((a, b) => a + b, 0) / f1s.length).toFixed(3));
}
const topicPairs = results.filter((r) => r.input.expected?.topic).map((r) => [r.input.expected.topic, r.analysis.topic]);
const sentPairs = results.filter((r) => r.input.expected?.sentiment).map((r) => [r.input.expected.sentiment, r.analysis.sentiment]);
const lats = results.map((r) => r.trace.reduce((s, t) => s + t.ms, 0)).sort((a, b) => a - b);
const pct = (p) => lats[Math.min(lats.length - 1, Math.floor((lats.length - 1) * p))] ?? 0;
const needsReply = results.filter((r) => r.analysis.needs_reply);
const kbHitRate = needsReply.length ? Number((needsReply.filter((r) => r.docs.length > 0).length / needsReply.length).toFixed(3)) : 1;
console.log("\n--- Playbook Metrics ---");
console.log(JSON.stringify({
  n: results.length,
  topic_macro_f1: macroF1(topicPairs),
  sentiment_macro_f1: macroF1(sentPairs),
  kb_grounded_rate: kbHitRate,
  p50_latency_ms: pct(0.5),
  p95_latency_ms: pct(0.95),
}, null, 2));

// Replay the dataset in time order to see when mass incidents would have been raised
const spikes = scanSpikes(results, track);
if (track.incident) {
  console.log(spikes.length ? `\nMass incidents detected: ${spikes.length}` : "\nNo mass incident detected.");
  for (const s of spikes) console.log(`- ${s.label}: ${s.window_count} reports in ${track.incident.window_minutes}' (baseline ${s.baseline}), raised ${s.minutes_to_detect}' after the first report at ${s.detected_at}. Signals: ${s.signals.join(", ")}`);
}
if (arg("out")) {
  const outPath = arg("out");
  const isCsv = outPath.toLowerCase().endsWith(".csv") || arg("format") === "csv";
  const content = isCsv ? formatExport(results, "csv") : JSON.stringify(formatExport(results, "json"), null, 2);
  fs.writeFileSync(outPath, content, "utf8");
  console.log(`Saved (${isCsv ? "CSV" : "JSON"} keyed by message_id) -> ${outPath}`);
}
