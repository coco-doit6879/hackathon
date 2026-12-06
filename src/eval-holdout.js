// Hold-out 20% Evaluation Script (M4).
// Splits labeled data into 80% train (for few-shot prompt) and 20% hold-out (strictly excluded from prompt),
// then evaluates Accuracy & Macro-F1 of the active engine (e.g. ollama qwen2.5:3b) on the 20% hold-out set.
//
// Usage:
//   node src/eval-holdout.js --track 1
//   node src/eval-holdout.js --track 1 --input path/to/Social_Responder_03_Activity.xlsm --out data/holdout-report.json
import fs from "node:fs";
import path from "node:path";
import readXlsxFile from "read-excel-file/node";
import { ROOT, loadTrack } from "./config.js";
import { runPipeline } from "./pipeline/index.js";
import { parseFile } from "./ingest.js";
import { llmEnabled, model, provider, llmStatus } from "./llm.js";

const arg = (k) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

const track = loadTrack(arg("track") || process.env.TRACK || "1");
const ratio = Math.min(Math.max(Number(arg("ratio") || 0.2), 0.05), 0.5);
const seed = Number(arg("seed") || 42);
const outPath = arg("out") || path.join(ROOT, "data", "holdout-eval-report.json");

// Deterministic seeded shuffle (Mulberry32)
function shuffle(arr, s) {
  const a = [...arr];
  let t = s >>> 0;
  const rand = () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function loadLabeledDataset(inputPath) {
  if (!inputPath) {
    return track.samples
      .filter((s) => s.expected?.topic || s.expected?.sentiment)
      .map((s, idx) => ({
        ...s,
        message_id: s.message_id || s.id || `sample_${idx + 1}`,
      }));
  }

  // If Excel file has Social_Labels_Train + Social_Messages sheets, join them by message_id
  if (/\.(xlsx|xlsm)$/i.test(inputPath)) {
    const sheets = await readXlsxFile(inputPath);
    if (Array.isArray(sheets)) {
      const labelsSheet = sheets.find((s) => s.sheet === "Social_Labels_Train");
      const msgsSheet = sheets.find((s) => s.sheet === "Social_Messages");
      if (labelsSheet?.data?.length > 1) {
        const msgById = new Map();
        if (msgsSheet?.data?.length > 1) {
          const mh = msgsSheet.data[0];
          const mi = Object.fromEntries(mh.map((h, k) => [String(h).toLowerCase(), k]));
          for (let r = 1; r < msgsSheet.data.length; r++) {
            const row = msgsSheet.data[r];
            const mid = row[mi.message_id ?? 0];
            if (mid) {
              msgById.set(String(mid), {
                text: row[mi.text ?? mi.content ?? mi.message ?? mi.body] ?? "",
                platform: row[mi.platform ?? mi.source] ?? "facebook",
              });
            }
          }
        }
        const lh = labelsSheet.data[0];
        const li = Object.fromEntries(lh.map((h, k) => [String(h).toLowerCase(), k]));
        const joined = [];
        for (let r = 1; r < labelsSheet.data.length; r++) {
          const row = labelsSheet.data[r];
          const mid = String(row[li.message_id ?? 0] ?? `row_${r}`);
          const msg = msgById.get(mid) || {};
          const text = String(row[li.text ?? li.content] ?? msg.text ?? "").trim();
          const topic = row[li.topic ?? li.primary_topic ?? li.label_topic];
          const sentiment = row[li.sentiment ?? li.label_sentiment];
          if (!text || (!topic && !sentiment)) continue;
          joined.push({
            id: mid,
            message_id: mid,
            text,
            platform: String(row[li.platform] ?? msg.platform ?? "facebook").toLowerCase(),
            expected: {
              ...(topic ? { topic: String(topic).trim() } : {}),
              ...(sentiment ? { sentiment: String(sentiment).trim().toLowerCase() } : {}),
            },
          });
        }
        if (joined.length) return joined;
      }
    }
  }

  // Fallback to generic CSV / JSON / XLSX parser
  const parsed = await parseFile(inputPath, fs.readFileSync(inputPath));
  return parsed.items
    .filter((it) => it.expected?.topic || it.expected?.sentiment)
    .map((it, idx) => ({
      ...it,
      message_id: it.message_id || it.id || `row_${idx + 1}`,
    }));
}

function accuracy(pairs) {
  if (!pairs.length) return null;
  const ok = pairs.filter(([g, p]) => g === p).length;
  return Number((ok / pairs.length).toFixed(4));
}

function macroF1(pairs) {
  if (!pairs.length) return null;
  const labels = [...new Set(pairs.flatMap(([g, p]) => [g, p]))];
  const f1s = labels.map((l) => {
    const tp = pairs.filter(([g, p]) => g === l && p === l).length;
    const fp = pairs.filter(([g, p]) => g !== l && p === l).length;
    const fn = pairs.filter(([g, p]) => g === l && p !== l).length;
    return tp ? (2 * tp) / (2 * tp + fp + fn) : 0;
  });
  return Number((f1s.reduce((a, b) => a + b, 0) / f1s.length).toFixed(4));
}

const allLabeled = await loadLabeledDataset(arg("input"));
if (allLabeled.length < 2) {
  console.error("Không đủ dữ liệu có nhãn để tách tập Hold-out.");
  process.exit(1);
}

const shuffled = shuffle(allLabeled, seed);
const holdoutSize = Math.max(1, Math.round(shuffled.length * ratio));
const holdoutSet = shuffled.slice(0, holdoutSize);
const trainSet = shuffled.slice(holdoutSize);

// Strictly isolate holdoutSet from few-shot examples!
const evalTrack = { ...track, examples: trainSet, samples: trainSet };

const st = await llmStatus();
console.log(`=== Hold-out Evaluation (${Math.round(ratio * 100)}%) ===`);
console.log(`Track: ${track.name} | Total labeled: ${allLabeled.length} | Train (few-shot): ${trainSet.length} | Hold-out (unseen): ${holdoutSet.length}`);
console.log(`Engine: ${llmEnabled() ? `${provider()} · ${model()}` : "mock"} | Ready: ${st.ready}\n`);

const results = [];
for (const item of holdoutSet) {
  const res = await runPipeline(item, evalTrack);
  results.push({
    message_id: item.message_id,
    text: item.text,
    expected_topic: item.expected?.topic || null,
    pred_topic: res.analysis.topic,
    topic_ok: item.expected?.topic ? item.expected.topic === res.analysis.topic : null,
    expected_sentiment: item.expected?.sentiment || null,
    pred_sentiment: res.analysis.sentiment,
    sentiment_ok: item.expected?.sentiment ? item.expected.sentiment === res.analysis.sentiment : null,
    urgency: res.analysis.urgency,
    confidence: res.analysis.topic_confidence,
    engine: res.analysis.engine,
    latency_ms: res.trace.reduce((s, x) => s + x.ms, 0),
  });
}

const topicPairs = results.filter((r) => r.expected_topic).map((r) => [r.expected_topic, r.pred_topic]);
const sentPairs = results.filter((r) => r.expected_sentiment).map((r) => [r.expected_sentiment, r.pred_sentiment]);

const summary = {
  evaluated_at: new Date().toISOString(),
  track: track.id,
  engine: llmEnabled() ? `${provider()} · ${model()}` : "mock",
  seed,
  holdout_ratio: ratio,
  total_labeled: allLabeled.length,
  train_size: trainSet.length,
  holdout_size: holdoutSet.length,
  metrics: {
    topic_accuracy: accuracy(topicPairs),
    topic_macro_f1: macroF1(topicPairs),
    sentiment_accuracy: accuracy(sentPairs),
    sentiment_macro_f1: macroF1(sentPairs),
    avg_latency_ms: Math.round(results.reduce((s, r) => s + r.latency_ms, 0) / results.length),
  },
  predictions: results,
};

console.table(
  results.map((r) => ({
    message_id: r.message_id,
    text: r.text.slice(0, 38),
    topic: `${r.pred_topic}${r.topic_ok === false ? ` ✗(${r.expected_topic})` : " ✓"}`,
    sentiment: `${r.pred_sentiment}${r.sentiment_ok === false ? ` ✗(${r.expected_sentiment})` : " ✓"}`,
    engine: r.engine,
    ms: r.latency_ms,
  }))
);
console.log("\n--- Hold-out Metrics ---");
console.log(JSON.stringify(summary.metrics, null, 2));

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
console.log(`\nSaved report -> ${outPath}`);
