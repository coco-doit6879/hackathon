// Batch runner / evaluator.
//   node src/cli.js --track 3                       -> run the track's samples, print a table + accuracy
//   node src/cli.js --track 1 --input data.csv      -> run a CSV/JSON file from the organisers
//   node src/cli.js --track 1 --input data.json --out results.json
// CSV needs a header row; the text column may be named text/comment/content/message/noi_dung.
import fs from "node:fs";
import { loadTrack } from "./config.js";
import { runPipeline } from "./pipeline/index.js";
import { stats } from "./store.js";
import { llmEnabled, model, provider, llmStatus } from "./llm.js";
import { scanSpikes } from "./incident.js";

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const track = loadTrack(arg("track") || process.env.TRACK || "1");

function parseCsv(src) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && src[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...rest] = rows.filter((r) => r.some(Boolean));
  return rest.map((r) => Object.fromEntries(head.map((h, i) => [h.trim().toLowerCase(), r[i]])));
}

function loadInput(file) {
  const src = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  const rows = file.endsWith(".csv") ? parseCsv(src) : JSON.parse(src);
  return (Array.isArray(rows) ? rows : rows.items).map((r) => ({
    ...r,
    text: r.text ?? r.comment ?? r.content ?? r.message ?? r.noi_dung,
    expected: r.expected ?? (r.topic || r.sentiment ? { topic: r.topic, sentiment: r.sentiment } : undefined),
  }));
}

// Rows without a timestamp are spread 17' apart (a normal day) so they don't look like a burst
const items = (arg("input") ? loadInput(arg("input")) : track.samples).map((r, k, all) => ({
  ...r, created_at: r.created_at || r.timestamp || r.time || new Date(Date.now() - (all.length - k) * 17 * 60_000).toISOString(),
}));
console.log(`Track: ${track.name} | ${items.length} items | engine: ${llmEnabled() ? `${provider()} · ${model()}` : "mock"}\n`);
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

// Replay the dataset in time order to see when mass incidents would have been raised
const spikes = scanSpikes(results, track);
if (track.incident) {
  console.log(spikes.length ? `\nMass incidents detected: ${spikes.length}` : "\nNo mass incident detected.");
  for (const s of spikes) console.log(`- ${s.label}: ${s.window_count} reports in ${track.incident.window_minutes}' (baseline ${s.baseline}), raised ${s.minutes_to_detect}' after the first report at ${s.detected_at}. Signals: ${s.signals.join(", ")}`);
}
if (arg("out")) { fs.writeFileSync(arg("out"), JSON.stringify(results, null, 2)); console.log(`Saved -> ${arg("out")}`); }
