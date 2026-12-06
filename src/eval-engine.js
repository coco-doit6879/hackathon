// Shared evaluation & baseline comparison engine for batch CLI and Dashboard "Đánh giá" tab.
import fs from "node:fs";
import path from "node:path";
import { splitLabeled, readTable, toItem, templateKey } from "./dataset.js";
import { trainModels } from "./textmodel.js";
import { analyze, SpamTracker, normalize } from "./analyze.js";
import { llmEnabled, provider, model } from "./llm.js";

export function metrics(pairs) {
  if (!pairs.length) return { n: 0, accuracy: 0, macro_f1: 0, per_class: [], confusion: {} };
  const labels = [...new Set(pairs.flat())].filter((x) => x !== undefined && x !== null && x !== "").sort();
  const per = labels.map((l) => {
    const tp = pairs.filter(([e, p]) => e === l && p === l).length;
    const fp = pairs.filter(([e, p]) => e !== l && p === l).length;
    const fn = pairs.filter(([e, p]) => e === l && p !== l).length;
    const prec = tp + fp ? tp / (tp + fp) : 0;
    const rec = tp + fn ? tp / (tp + fn) : 0;
    return { label: l, support: tp + fn, precision: prec, recall: rec, f1: prec + rec ? (2 * prec * rec) / (prec + rec) : 0 };
  }).filter((x) => x.support > 0);
  const confusion = Object.fromEntries(labels.map((e) => [e, Object.fromEntries(labels.map((p) => [p, pairs.filter(([a, b]) => a === e && b === p).length]))]));
  return {
    n: pairs.length,
    accuracy: pairs.filter(([e, p]) => e === p).length / pairs.length,
    macro_f1: per.length ? per.reduce((s, x) => s + x.f1, 0) / per.length : 0,
    per_class: per,
    confusion,
  };
}

export function ablation(tune, test) {
  const norm = (it) => ({ ...it, text: normalize(it.text).normalized });
  const noisy = new Set(test.filter((t) => { const n = normalize(t.text); return n.changes.length || n.no_diacritics; }).map((t) => t.message_id));
  const out = { noisy: noisy.size, total: test.length, variants: {} };
  for (const [name, f] of [["original", (x) => x], ["normalized", norm]]) {
    const m = trainModels(tune.map(f));
    const score = (list, k) => (list.length ? list.filter((t) => m[k].predict(f(t).text)[0]?.label === t.expected[k]).length / list.length : null);
    const hard = test.filter((t) => noisy.has(t.message_id));
    out.variants[name] = Object.fromEntries(["topic", "sentiment", "priority"].map((k) => [k, { all: score(test, k), noisy: score(hard, k) }]));
  }
  out.examples = test.filter((t) => noisy.has(t.message_id)).slice(0, 8).map((t) => {
    const n = normalize(t.text);
    return { message_id: t.message_id, original: t.text, normalized: n.normalized, changes: n.changes };
  });
  return out;
}

async function pool(list, n, fn) {
  let i = 0;
  const out = new Array(list.length);
  await Promise.all(Array.from({ length: Math.min(n, Math.max(1, list.length)) }, async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k]); }
  }));
  return out;
}

export function findTestKeyFile(dataDir) {
  if (!dataDir) return null;
  for (const name of ["_answer_key_test.csv", "_answer_key_unlabeled.csv"]) {
    const p = path.join(dataDir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function listEvalDatasets(ds, dataDir) {
  const labeled = [...new Map(ds.items.filter((i) => i.expected?.topic).map((i) => [i.message_id, i])).values()];
  const { holdout } = splitLabeled(ds.items, { holdout: 0.2, group: "template" });
  const list = [
    { id: "holdout", label: `Holdout 20% (${holdout.length} câu, tách theo template)`, count: holdout.length },
  ];
  const keyFile = findTestKeyFile(dataDir);
  if (keyFile) {
    const rows = await readTable(keyFile);
    const byId = new Map(ds.items.map((i) => [i.message_id, i]));
    const count = rows.filter((r) => byId.has(String(r.message_id))).length;
    if (count) list.push({ id: "test_key", label: `${path.basename(keyFile)} (${count} câu kiểm tra độc lập)`, count });
  }
  list.push({ id: "labeled_all", label: `Toàn bộ tập có nhãn (${labeled.length} câu)`, count: labeled.length });
  return list;
}

export async function runEvaluation({ ds, track, dataDir, dataset = "holdout", mode = "fast", limit = 0, concurrency = 3 } = {}) {
  let tune = [];
  let test = [];
  const allLabeled = [...new Map(ds.items.filter((i) => i.expected?.topic).map((i) => [i.message_id, i])).values()];

  if (dataset === "test_key") {
    const keyFile = findTestKeyFile(dataDir);
    if (!keyFile) throw new Error(`Không tìm thấy file test key trong ${dataDir}`);
    const keyRows = await readTable(keyFile);
    const keyMap = new Map(keyRows.map((r) => [String(r.message_id), r]));
    const msgMap = new Map(ds.items.map((i) => [i.message_id, i]));
    tune = allLabeled.filter((i) => !keyMap.has(i.message_id));
    for (const r of keyRows) {
      const base = msgMap.get(String(r.message_id));
      if (!base) continue;
      const exp = toItem({ message_id: r.message_id }, { labels: new Map([[String(r.message_id), r]]) }).expected;
      test.push({ ...base, expected: exp });
    }
  } else if (dataset === "labeled_all") {
    tune = allLabeled;
    test = allLabeled;
  } else {
    const split = splitLabeled(ds.items, { holdout: 0.2, group: "template" });
    tune = split.tune;
    test = split.holdout;
  }

  if (limit > 0) test = test.slice(0, limit);
  if (!test.length) throw new Error("Tập test rỗng");

  const models = trainModels(tune);
  const spam = new SpamTracker();
  for (const it of [...ds.items].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) spam.check(it);

  const useLLM = mode === "llm+fast" && llmEnabled();
  const res = await pool(test, useLLM ? concurrency : 8, (it) => analyze(it, track, { models, spam, useLLM }));
  const pairsOf = (k) => test.map((it, i) => [it.expected[k], res[i][k]]).filter(([e]) => e !== undefined);
  const spamPairs = test.map((it, i) => [it.expected.is_spam, res[i].is_spam]).filter(([e]) => e !== undefined).map(([e, p]) => [String(e), String(p)]);

  const topicM = metrics(pairsOf("topic"));
  const sentM = metrics(pairsOf("sentiment"));
  const prioM = metrics(pairsOf("priority"));
  const spamM = metrics(spamPairs);
  const avgLatency = Math.round(res.reduce((s, r) => s + r.latency_ms, 0) / res.length);

  const cases = test.map((it, i) => {
    const r = res[i];
    const diffs = [];
    if (it.expected.topic !== undefined && r.topic !== it.expected.topic) diffs.push(`topic: ${it.expected.topic} → ${r.topic}`);
    if (it.expected.sentiment !== undefined && r.sentiment !== it.expected.sentiment) diffs.push(`sentiment: ${it.expected.sentiment} → ${r.sentiment}`);
    if (it.expected.priority !== undefined && r.priority !== it.expected.priority) diffs.push(`priority: ${it.expected.priority} → ${r.priority}`);
    return {
      message_id: it.message_id,
      text: it.text,
      expected: it.expected,
      actual: { topic: r.topic, sentiment: r.sentiment, priority: r.priority, is_spam: r.is_spam, confidence: r.confidence, is_ambiguous: r.is_ambiguous, action: r.action },
      status: r.topic === it.expected.topic && r.sentiment === it.expected.sentiment ? "PASS" : "FAIL",
      diffs,
      latency_ms: r.latency_ms,
    };
  });

  const passed = cases.filter((c) => c.status === "PASS").length;
  const seenTemplates = new Set(tune.map((t) => templateKey(t.text)));
  return {
    ran_at: new Date().toISOString(),
    dataset,
    mode: useLLM ? "llm+fast" : "fast",
    engine: useLLM ? `${provider()} · ${model()}` : "Mô hình nhanh (fast)",
    tune_count: tune.length,
    test_count: test.length,
    template_overlap: test.filter((t) => seenTemplates.has(templateKey(t.text))).length,
    summary: {
      passed,
      failed: cases.length - passed,
      pass_rate: Number((passed / cases.length).toFixed(4)),
      topic_acc: topicM.accuracy,
      topic_f1: topicM.macro_f1,
      sentiment_acc: sentM.accuracy,
      sentiment_f1: sentM.macro_f1,
      priority_acc: prioM.accuracy,
      priority_f1: prioM.macro_f1,
      spam_acc: spamM.accuracy,
      avg_latency_ms: avgLatency,
    },
    metrics: { topic: topicM, sentiment: sentM, priority: prioM, spam: spamM },
    cases,
  };
}

export function compareWithBaseline(current, baseline) {
  if (!baseline?.summary || !current?.summary) return null;
  const keys = ["pass_rate", "topic_acc", "topic_f1", "sentiment_acc", "priority_acc", "spam_acc", "avg_latency_ms"];
  const delta = {};
  for (const k of keys) {
    if (typeof current.summary[k] === "number" && typeof baseline.summary[k] === "number") {
      delta[k] = Number((current.summary[k] - baseline.summary[k]).toFixed(4));
    }
  }
  return {
    baseline_ran_at: baseline.ran_at,
    baseline_mode: baseline.mode,
    baseline_dataset: baseline.dataset,
    baseline_summary: baseline.summary,
    delta,
  };
}

export function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

export function readJson(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
