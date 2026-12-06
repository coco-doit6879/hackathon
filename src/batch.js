// M4 - batch run + evaluation.
//   node src/batch.js run  --data datasets/synthetic [--input other.csv] [--out out] [--cascade 0.9] [--limit N]
//   node src/batch.js eval --data datasets/synthetic [--out out] [--holdout 0.2] [--fast-only] [--limit N]
// run : analyses every Social_Messages row, exports out/results.csv + .json keyed by message_id.
//       Retry rows (same message_id) are kept in the export but analysed once. Results are cached in
//       out/cache.jsonl, so an interrupted run resumes where it stopped.
// eval: stratified split of Social_Labels_Train; models and few-shot examples see only the tuning part,
//       metrics are computed on the held-out part only.
import fs from "node:fs";
import path from "node:path";
import { loadTrack } from "./config.js";
import { loadDataset, splitLabeled, toItem, templateKey } from "./dataset.js";
import { parseFile } from "./ingest.js";
import { trainModels } from "./textmodel.js";
import { analyze, SpamTracker, normalize } from "./analyze.js";
import { llmEnabled, model, provider, llmStatus } from "./llm.js";

const [cmd = "run"] = process.argv.slice(2).filter((a) => !a.startsWith("--") && !process.argv[process.argv.indexOf(a) - 1]?.startsWith("--"));
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const track = loadTrack(arg("track", process.env.TRACK || "social"));
const DATA = arg("data", track.dataset || "datasets/official");
const OUT = arg("out", "out");
const CONC = Number(arg("concurrency", process.env.LLM_CONCURRENCY || 3));
fs.mkdirSync(OUT, { recursive: true });

const FIELDS = ["message_id", "platform", "created_at", "original", "normalized", "is_spam", "is_off_topic", "topic", "topic_label", "sentiment", "priority", "confidence", "is_ambiguous", "ambiguity_reasons", "priority_reasons", "spam_reasons", "action", "action_rule", "action_reason", "film_id", "film_title", "is_retry", "engine"];
const csvCell = (v) => { const s = Array.isArray(v) ? v.join(" | ") : v === undefined || v === null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (rows) => "﻿" + [FIELDS.join(","), ...rows.map((r) => FIELDS.map((f) => csvCell(r[f])).join(","))].join("\n") + "\n";

async function pool(list, n, fn, label = "") {
  let i = 0, done = 0; const out = [], t0 = Date.now();
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < list.length) {
      const k = i++; out[k] = await fn(list[k]); done++;
      if (done % (process.stderr.isTTY ? 10 : 100) === 0 || done === list.length) process.stderr.write(`\r${label} ${done}/${list.length} · ${((Date.now() - t0) / done / 1000).toFixed(1)}s/item   `);
    }
  }));
  process.stderr.write("\n");
  return out;
}

async function banner() {
  const s = await llmStatus();
  console.log(`Track: ${track.name} | data: ${DATA} | engine: ${llmEnabled() && !flag("fast-only") ? `${provider()} · ${model()}${s.ready === false ? " (NOT READY → fast tier only)" : ""}` : "fast tier only"}`);
  return s;
}

async function run() {
  await banner();
  const ds = await loadDataset(DATA);
  let items = ds.items;
  if (arg("input")) { // a separate file of messages (e.g. the test set) joined with the same lookup tables
    const f = arg("input");
    const raw = f.endsWith(".csv") || f.endsWith(".xlsx") || f.endsWith(".json") ? (await import("./dataset.js")).readTable(f) : null;
    items = (await raw).map((m) => toItem(m, ds)).filter((i) => i.text);
  }
  if (arg("limit")) items = items.slice(0, Number(arg("limit")));
  const labeled = ds.items.filter((i) => i.expected?.topic);
  const models = trainModels([...new Map(labeled.map((i) => [i.message_id, i])).values()]);
  const cacheFile = path.join(OUT, "cache.jsonl");
  const cache = new Map(fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, "utf8").split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l); return [r.message_id, r]; }) : []);
  const spam = new SpamTracker();
  const ordered = [...items].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const unique = [...new Map(ordered.map((i) => [i.message_id, i])).values()];
  for (const it of unique) spam.check(it); // pre-scan so duplicates are visible regardless of processing order
  const todo = unique.filter((i) => !cache.has(i.message_id));
  console.log(`${items.length} rows · ${unique.length} unique message_id · ${cache.size} cached · ${todo.length} to analyse`);
  const cascade = arg("cascade") ? Number(arg("cascade")) : undefined;
  await pool(todo, CONC, async (it) => {
    const r = { ...(await analyze(it, track, { models, spam, cascade, useLLM: !flag("fast-only") })), platform: it.platform, created_at: it.created_at };
    fs.appendFileSync(cacheFile, JSON.stringify(r) + "\n");
    cache.set(it.message_id, r);
    return r;
  }, "analyse");
  // export one line per input row (retries included, flagged) in input order
  const rows = items.map((it) => ({ ...cache.get(it.message_id), is_retry: it.is_retry }));
  fs.writeFileSync(path.join(OUT, "results.csv"), toCsv(rows));
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(rows, null, 1));
  const count = (k) => Object.entries(rows.reduce((m, r) => ((m[r[k]] = (m[r[k]] || 0) + 1), m), {})).map(([a, b]) => `${a} ${b}`).join(" · ");
  console.log(`\nWrote ${OUT}/results.csv and results.json (${rows.length} rows)\npriority: ${count("priority")}\nsentiment: ${count("sentiment")}\nspam: ${rows.filter((r) => r.is_spam).length} · ambiguous: ${rows.filter((r) => r.is_ambiguous).length}`);
}

// ---------- metrics ----------
function metrics(pairs) { // [[expected, predicted]]
  const labels = [...new Set(pairs.flat())].filter((x) => x !== undefined && x !== null && x !== "").sort();
  const per = labels.map((l) => {
    const tp = pairs.filter(([e, p]) => e === l && p === l).length, fp = pairs.filter(([e, p]) => e !== l && p === l).length, fn = pairs.filter(([e, p]) => e === l && p !== l).length;
    const prec = tp + fp ? tp / (tp + fp) : 0, rec = tp + fn ? tp / (tp + fn) : 0;
    return { label: l, support: tp + fn, precision: prec, recall: rec, f1: prec + rec ? (2 * prec * rec) / (prec + rec) : 0 };
  }).filter((x) => x.support > 0);
  const confusion = Object.fromEntries(labels.map((e) => [e, Object.fromEntries(labels.map((p) => [p, pairs.filter(([a, b]) => a === e && b === p).length]))]));
  return { n: pairs.length, accuracy: pairs.filter(([e, p]) => e === p).length / pairs.length, macro_f1: per.reduce((s, x) => s + x.f1, 0) / per.length, per_class: per, confusion };
}


// Original vs normalised text (đề bài: "so sánh bản gốc và bản chuẩn hoá"): the same fast classifier trained and
// scored on raw comments vs on M1-normalised comments, on the whole holdout and on the "noisy" part of it
// (teencode, missing diacritics, emoji, stretched letters - anything normalisation changed).
function ablation(tune, test) {
  const norm = (it) => ({ ...it, text: normalize(it.text).normalized });
  const noisy = new Set(test.filter((t) => { const n = normalize(t.text); return n.changes.length || n.no_diacritics; }).map((t) => t.message_id));
  const out = { noisy: noisy.size, total: test.length, variants: {} };
  for (const [name, f] of [["original", (x) => x], ["normalized", norm]]) {
    const m = trainModels(tune.map(f));
    const score = (list, k) => list.length ? list.filter((t) => m[k].predict(f(t).text)[0]?.label === t.expected[k]).length / list.length : null;
    const hard = test.filter((t) => noisy.has(t.message_id));
    out.variants[name] = Object.fromEntries(["topic", "sentiment", "priority"].map((k) => [k, { all: score(test, k), noisy: score(hard, k) }]));
  }
  out.examples = test.filter((t) => noisy.has(t.message_id)).slice(0, 8).map((t) => { const n = normalize(t.text); return { message_id: t.message_id, original: t.text, normalized: n.normalized, changes: n.changes }; });
  return out;
}
async function evaluate() {
  await banner();
  const ds = await loadDataset(DATA);
  const group = arg("group", "template");
  const { tune, holdout } = splitLabeled(ds.items, { holdout: Number(arg("holdout", 0.2)), group });
  let test = holdout;
  if (arg("limit")) test = test.slice(0, Number(arg("limit")));
  const models = trainModels(tune);
  // spam memory sees the whole message stream (no labels involved), as it would live
  const spam = new SpamTracker();
  for (const it of [...ds.items].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) spam.check(it);
  const tuneIds = new Set(tune.map((t) => t.message_id));
  if (test.some((t) => tuneIds.has(t.message_id))) throw new Error("leak: holdout overlaps tuning set");
  const seen = new Set(tune.map((t) => templateKey(t.text)));
  const overlap = test.filter((t) => seen.has(templateKey(t.text))).length;
  console.log(`tuning: ${tune.length} labeled · holdout: ${test.length} (never used for training or few-shot) · split by ${group} · holdout wordings also seen in tuning: ${overlap}`);
  const abl = ablation(tune, test);
  { const p = (x) => (x == null ? "–" : `${(x * 100).toFixed(1)}%`), o = abl.variants.original, n = abl.variants.normalized;
    console.log(`original vs normalized (fast tier, ${abl.noisy}/${abl.total} holdout comments changed by M1): topic ${p(o.topic.all)} → ${p(n.topic.all)} · on changed comments ${p(o.topic.noisy)} → ${p(n.topic.noisy)} · sentiment on changed ${p(o.sentiment.noisy)} → ${p(n.sentiment.noisy)}`); }
  const variants = flag("fast-only") || !llmEnabled() ? [["fast", false]] : [["fast", false], ["llm+fast", true]];
  const report = { track: track.id, data: DATA, engine: llmEnabled() ? `${provider()} · ${model()}` : "fast", tune: tune.length, holdout: test.length, created_at: new Date().toISOString(), ablation: abl, variants: {} };
  for (const [name, useLLM] of variants) {
    const res = await pool(test, useLLM ? CONC : 8, (it) => analyze(it, track, { models, spam, useLLM }), name);
    const pairsOf = (k) => test.map((it, i) => [it.expected[k], res[i][k]]).filter(([e]) => e !== undefined);
    const v = {
      topic: metrics(pairsOf("topic")),
      sentiment: metrics(pairsOf("sentiment")),
      priority: metrics(pairsOf("priority")),
      spam: metrics(test.filter((t) => t.expected.is_spam !== undefined).map((it) => [String(it.expected.is_spam), String(res[test.indexOf(it)].is_spam)])),
      avg_latency_ms: Math.round(res.reduce((s, r) => s + r.latency_ms, 0) / res.length),
      // calibration: is the confidence score meaningful?
      accuracy_when_confident: (() => { const hi = res.map((r, i) => [r, test[i]]).filter(([r]) => r.confidence >= 0.7); return { share: hi.length / res.length, topic_acc: hi.filter(([r, t]) => r.topic === t.expected.topic).length / Math.max(1, hi.length) }; })(),
      accuracy_when_ambiguous: (() => { const a = res.map((r, i) => [r, test[i]]).filter(([r]) => r.is_ambiguous); return { share: a.length / res.length, topic_acc: a.filter(([r, t]) => r.topic === t.expected.topic).length / Math.max(1, a.length) }; })(),
      errors: res.map((r, i) => [r, test[i]]).filter(([r, t]) => r.topic !== t.expected.topic || r.sentiment !== t.expected.sentiment).slice(0, 25)
        .map(([r, t]) => ({ message_id: t.message_id, text: t.text, expected: `${t.expected.topic}/${t.expected.sentiment}`, got: `${r.topic}/${r.sentiment}`, confidence: r.confidence, ambiguous: r.is_ambiguous })),
    };
    report.variants[name] = v;
    const pct = (x) => `${(x * 100).toFixed(1)}%`;
    console.log(`\n[${name}] topic acc ${pct(v.topic.accuracy)} / macro-F1 ${pct(v.topic.macro_f1)} · sentiment ${pct(v.sentiment.accuracy)} / ${pct(v.sentiment.macro_f1)} · priority ${pct(v.priority.accuracy)} / ${pct(v.priority.macro_f1)} · spam ${pct(v.spam.accuracy)} · ${v.avg_latency_ms} ms/item`);
    console.log(`        confidence ≥ 0.7 on ${pct(v.accuracy_when_confident.share)} of items → topic acc ${pct(v.accuracy_when_confident.topic_acc)} · flagged ambiguous ${pct(v.accuracy_when_ambiguous.share)} → topic acc ${pct(v.accuracy_when_ambiguous.topic_acc)}`);
  }
  fs.writeFileSync(path.join(OUT, "eval.json"), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(OUT, "eval.md"), evalMarkdown(report));
  console.log(`\nReport: ${OUT}/eval.md, ${OUT}/eval.json`);
}

function evalMarkdown(r) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  let md = `# Đánh giá trên tập giữ riêng\n\nDữ liệu: \`${r.data}\` · tinh chỉnh: ${r.tune} câu có nhãn · **chấm trên ${r.holdout} câu chưa dùng để tinh chỉnh** · engine: ${r.engine} · ${r.created_at}\n\n`;
  md += `| Biến thể | Chủ đề acc | Chủ đề macro-F1 | Cảm xúc acc | Cảm xúc macro-F1 | Ưu tiên acc | Ưu tiên macro-F1 | Spam acc | ms/câu |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const [n, v] of Object.entries(r.variants)) md += `| ${n} | ${pct(v.topic.accuracy)} | ${pct(v.topic.macro_f1)} | ${pct(v.sentiment.accuracy)} | ${pct(v.sentiment.macro_f1)} | ${pct(v.priority.accuracy)} | ${pct(v.priority.macro_f1)} | ${pct(v.spam.accuracy)} | ${v.avg_latency_ms} |\n`;
  const best = Object.values(r.variants).at(-1);
  md += `\n## Độ tin cậy có ý nghĩa không\n\n- ${pct(best.accuracy_when_confident.share)} số câu có độ tin cậy ≥ 0.7, đúng chủ đề ${pct(best.accuracy_when_confident.topic_acc)}.\n- ${pct(best.accuracy_when_ambiguous.share)} số câu bị đánh dấu mơ hồ, đúng chủ đề ${pct(best.accuracy_when_ambiguous.topic_acc)}.\n`;
  md += `\n## Chủ đề: từng nhãn\n\n| Nhãn | Số câu | Precision | Recall | F1 |\n|---|---|---|---|---|\n` + best.topic.per_class.map((c) => `| ${c.label} | ${c.support} | ${pct(c.precision)} | ${pct(c.recall)} | ${pct(c.f1)} |`).join("\n");
  if (r.ablation) {
    const a = r.ablation, p = (x) => (x == null ? "–" : pct(x));
    md += `\n\n## Câu gốc vs câu đã chuẩn hoá (M1)\n\nCùng một mô hình nhanh, huấn luyện và chấm trên câu gốc so với câu đã chuẩn hoá. "Câu bị chuẩn hoá" = ${a.noisy}/${a.total} câu giữ riêng có teencode, thiếu dấu, emoji hoặc ký tự kéo dài.\n\n| | Chủ đề (tất cả) | Chủ đề (câu bị chuẩn hoá) | Cảm xúc (tất cả) | Cảm xúc (câu bị chuẩn hoá) | Ưu tiên (tất cả) | Ưu tiên (câu bị chuẩn hoá) |\n|---|---|---|---|---|---|---|\n`;
    for (const [n, v] of Object.entries(a.variants)) md += `| ${n === "original" ? "Câu gốc" : "Đã chuẩn hoá"} | ${p(v.topic.all)} | ${p(v.topic.noisy)} | ${p(v.sentiment.all)} | ${p(v.sentiment.noisy)} | ${p(v.priority.all)} | ${p(v.priority.noisy)} |\n`;
    md += `\n| message_id | Câu gốc | Đã chuẩn hoá | Thay đổi |\n|---|---|---|---|\n` + a.examples.map((e) => `| ${e.message_id} | ${e.original.replace(/\|/g, "/")} | ${e.normalized.replace(/\|/g, "/")} | ${e.changes.join("; ").replace(/\|/g, "/")} |`).join("\n");
  }
  const labels = Object.keys(best.topic.confusion);
  md += `\n\n## Ma trận nhầm lẫn chủ đề (hàng = nhãn đúng, cột = dự đoán)\n\n| | ${labels.join(" | ")} |\n|---|${labels.map(() => "---").join("|")}|\n` + labels.map((e) => `| **${e}** | ${labels.map((p) => best.topic.confusion[e][p] || "").join(" | ")} |`).join("\n");
  md += `\n\n## Một số câu sai\n\n| message_id | Câu | Đúng | Dự đoán | Tin cậy | Mơ hồ |\n|---|---|---|---|---|---|\n` + best.errors.map((e) => `| ${e.message_id} | ${e.text.replace(/\|/g, "/")} | ${e.expected} | ${e.got} | ${e.confidence} | ${e.ambiguous ? "có" : ""} |`).join("\n") + "\n";
  return md;
}

if (cmd === "eval") await evaluate(); else await run();
