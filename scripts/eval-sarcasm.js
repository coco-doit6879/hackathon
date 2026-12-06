// Benchmark 4-layer sarcasm defense against test/fixtures/sarcasm.json using the configured LLM (e.g. Ollama qwen2.5:7b).
// Usage: LLM_PROVIDER=ollama LLM_MODEL=qwen2.5:7b OLLAMA_URL=http://localhost:11434 node scripts/eval-sarcasm.js
import fs from "node:fs";
import { loadTrack } from "../src/config.js";
import { loadDataset } from "../src/dataset.js";
import { trainModels } from "../src/textmodel.js";
import { analyze, SpamTracker } from "../src/analyze.js";
import { llmEnabled, provider, model, llmStatus } from "../src/llm.js";

const fixtures = JSON.parse(fs.readFileSync("test/fixtures/sarcasm.json", "utf8"));
const track = loadTrack("social");
const ds = await loadDataset("datasets/official");
const models = trainModels(ds.items.filter((i) => i.expected));
const spam = new SpamTracker();

const st = await llmStatus();
console.log(`Engine: ${llmEnabled() ? `${provider()} · ${model()} (ready=${st.ready})` : "fast-only (mock)"} · ${fixtures.length} cases`);

const CONC = Number(process.env.LLM_CONCURRENCY || 2);
let idx = 0;
const results = new Array(fixtures.length);
await Promise.all(
  Array.from({ length: CONC }, async () => {
    while (idx < fixtures.length) {
      const k = idx++;
      const f = fixtures[k];
      const r = await analyze(
        { message_id: `SARC_${k + 1}`, text: f.text, platform: "facebook", created_at: "2026-10-01T10:00:00Z" },
        track,
        { models, spam }
      );
      results[k] = { fixture: f, result: r };
    }
  })
);

let tp = 0, fn = 0, fp = 0, tn = 0, sentOk = 0;
const errors = [];
for (const { fixture, result } of results) {
  const predSarc = result.is_sarcastic || result.sentiment === "negative";
  if (fixture.sarcastic) {
    if (result.sentiment !== "positive" && result.action !== "AUTO_REPLY") tp++;
    else { fn++; errors.push({ expected: "sarcastic/negative", got: `${result.sentiment}/${result.action}`, text: fixture.text, result }); }
  } else {
    if (!result.is_sarcastic && result.sentiment === "positive") tn++;
    else { fp++; errors.push({ expected: "genuine/positive", got: `${result.sentiment}/sarc=${result.is_sarcastic}`, text: fixture.text, result }); }
  }
  if (result.sentiment === fixture.sentiment) sentOk++;
}

const recall = tp / Math.max(1, tp + fn);
const spec = tn / Math.max(1, tn + fp);
const acc = (tp + tn) / fixtures.length;
const avgMs = Math.round(results.reduce((s, x) => s + x.result.latency_ms, 0) / results.length);

console.log(`\nSarcasm Recall (bắt mỉa mai, không cho positive/AUTO_REPLY): ${tp}/${tp + fn} (${(recall * 100).toFixed(1)}%)`);
console.log(`Genuine Praise Specificity (không bắt nhầm khen thật):      ${tn}/${tn + fp} (${(spec * 100).toFixed(1)}%)`);
console.log(`Sentiment Accuracy: ${sentOk}/${fixtures.length} (${(sentOk / fixtures.length * 100).toFixed(1)}%) · Overall: ${(acc * 100).toFixed(1)}% · Avg latency: ${avgMs} ms`);
if (errors.length) {
  console.log(`\nErrors (${errors.length}):`);
  for (const e of errors) console.log(`- [${e.expected} -> ${e.got}] ${e.text}`);
}
