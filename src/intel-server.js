// Bảng 1 · Social Intelligence server: live stream + analysis queue + dashboard + API.
//   node src/intel-server.js            (npm start)
// Every message gets an instant fast-tier result (ms), then is re-analysed by the LLM in priority order
// (urgent first), so the moderator's queue is useful immediately even when the LLM is slower than the stream.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ROOT, loadTrack } from "./config.js";
import { loadDataset, toItem, readTable } from "./dataset.js";
import { trainModels } from "./textmodel.js";
import { analyze, analyzeBatch, SpamTracker } from "./analyze.js";
import { VectorStore } from "./vector.js";
import { StreamClient, OFFICIAL_URL } from "./stream.js";
import { sentimentTrend } from "./trend.js";
import { detectHotspots } from "./hotspots.js";
import { digest, writeBrief } from "./brief.js";
import { wordEvidence } from "./textmodel.js";
import { llmEnabled, model, provider, llmStatus } from "./llm.js";
import { loadCases, runApiTestSuite, saveTestReport, formatTestReportMarkdown, formatTestReportCsv } from "./api-test-runner.js";
import { inspectDataQuality, formatDataQualityMarkdown } from "./data-quality.js";
import { listEvalDatasets, runEvaluation, compareWithBaseline, saveJson, readJson } from "./eval-engine.js";
import { buildXlsx } from "./xlsx.js";

const PORT = Number(process.env.PORT || 3000);
const track = loadTrack(process.env.TRACK && !/^[123]$/.test(process.env.TRACK) ? process.env.TRACK : "social");
const DATA = process.env.DATA_DIR || track.dataset;
const CONC = Number(process.env.LLM_CONCURRENCY || 1);
const BATCH_SIZE = Math.max(1, Math.min(10, Number(process.env.LLM_BATCH_SIZE || 4)));
const BATCH_WAIT_MS = Number(process.env.LLM_BATCH_WAIT_MS || 100);
const INGEST_CONC = Math.max(1, Math.min(32, Number(process.env.INGEST_CONCURRENCY || 16)));
const STORE = path.resolve(ROOT, process.env.INTEL_DIR || "data/intel");
const OUT_DIR = path.resolve(ROOT, process.env.OUT_DIR || "out");
fs.mkdirSync(STORE, { recursive: true });
const RESULTS = path.join(STORE, "results.jsonl");

// ---------- data + models ----------
let ds = { items: [], posts: new Map(), profiles: new Map(), labels: new Map(), files: {} };
let models = null;
let spam = new SpamTracker();
const vectors = new VectorStore({
  indexFile: path.join(STORE, "vector-index.json"),
  cacheFile: path.join(STORE, "vector-cache.jsonl"),
});
async function loadData() {
  try { ds = await loadDataset(DATA); } catch (e) { console.warn(`dataset: ${e.message}`); }
  const labeled = [...new Map(ds.items.filter((i) => i.expected?.topic).map((i) => [i.message_id, i])).values()];
  models = labeled.length ? trainModels(labeled) : null;
  console.log(`dataset ${DATA}: ${ds.items.length} messages · ${labeled.length} labeled → fast tier ${models ? "trained" : "OFF"}`);
  // Warm up multi-threaded local MiniLM vector store in background so server starts immediately
  vectors.init(labeled).then((ok) => {
    if (ok) console.log(`[vector] ready: ${vectors.size} embeddings across ${vectors.threads} worker threads (MiniLM-L12-v2)`);
  }).catch((e) => console.warn(`[vector] init error: ${e.message}`));
}

// ---------- results store (async non-blocking disk append) ----------
const results = new Map(); // message_id -> { result, item, source, stage, received_at }
if (fs.existsSync(RESULTS)) for (const l of fs.readFileSync(RESULTS, "utf8").split("\n")) { if (!l) continue; try { const r = JSON.parse(l); results.set(r.result.message_id, r); } catch {} }
const save = (rec) => {
  results.set(rec.result.message_id, rec);
  fs.promises.appendFile(RESULTS, JSON.stringify(rec) + "\n").catch(() => {});
};

// ---------- queue: fast result now, LLM refinement by priority ----------
const RANK = { urgent: 0, high: 1, medium: 2, low: 3 };
const queue = []; let running = 0;
// identical comment + situation -> one model call (see analyze.js llmKey); kept on disk so a restart starts warm
class LlmCache extends Map {
  constructor(file) {
    super(); this.file = file;
    if (fs.existsSync(file)) for (const line of fs.readFileSync(file, "utf8").split("\n")) { try { const { k, v } = JSON.parse(line); super.set(k, Promise.resolve(v)); } catch {} }
  }
  set(k, p) { super.set(k, p); p.then((v) => fs.appendFileSync(this.file, JSON.stringify({ k, v }) + "\n"), () => {}); return this; }
}
const llmCache = new LlmCache(path.join(STORE, "llm-cache.jsonl"));
const stats = { received: 0, fast: 0, llm: 0, llm_cached: 0, rules: 0, vector: 0, memory: 0, fast_sure: 0, llm_errors: 0, started_at: new Date().toISOString() };

const inFlightIds = new Set();
const ingestQueue = [];
let ingestRunning = 0;

// a message_id already seen counts as a repeat only inside the same organiser session; when the organiser
// restarts the track the new session re-sends old message_ids and those must show up live again
const sessionOfMeta = (m) => (m && (m.session || m.parent_run_id || m.run_id)) || "";
const isRepeat = (prev, meta) => prev && (!meta?.session || sessionOfMeta(prev.meta) === meta.session);

function enqueueIngest(item, source, meta = {}) {
  if (!item?.message_id || !item.text) return Promise.resolve(null);
  const prev = results.get(item.message_id);
  if (isRepeat(prev, meta)) return Promise.resolve(prev);
  if (inFlightIds.has(item.message_id)) return Promise.resolve(null);
  inFlightIds.add(item.message_id);
  return new Promise((resolve) => {
    ingestQueue.push({ item, source, meta, resolve });
    drainIngest();
  });
}

function drainIngest() {
  while (ingestRunning < INGEST_CONC && ingestQueue.length) {
    const job = ingestQueue.shift();
    ingestRunning++;
    ingest(job.item, job.source, job.meta)
      .then((res) => job.resolve(res))
      .catch((e) => { console.error(e.message); job.resolve(null); })
      .finally(() => {
        inFlightIds.delete(job.item.message_id);
        ingestRunning--;
        drainIngest();
      });
  }
}

async function ingest(item, source, meta = {}) {
  if (!item?.message_id || !item.text) return null;
  const prev = results.get(item.message_id);
  if (isRepeat(prev, meta)) return prev; // Step 1: idempotent on message_id within a session
  stats.received++;
  spam.check(item);
  const fast = await analyze(item, track, { models, spam, vectors, useLLM: false });
  stats.fast++;
  // Step 3/4 gate: only hard cases (~15%) enter the qwen2.5:7b micro-batch queue
  const needsModel = llmEnabled() && !fast.llm_skipped;
  if (fast.llm_skipped) {
    const bucket = fast.engine === "vector" ? "vector" : fast.engine === "memory" ? "memory" : fast.rule_final ? "rules" : "fast_sure";
    stats[bucket]++;
  }
  const rec = { result: fast, item, source, stage: needsModel ? "queued" : "final", received_at: new Date().toISOString(), meta };
  save(rec);
  if (needsModel) { queue.push(rec); queue.sort(byUrgency); schedulePump(); }
  return rec;
}

// urgent and high first; everything else newest first. The fast tier's medium-vs-low guess is only ~62% right,
// so it should not keep a comment that just arrived waiting behind a backlog of older ones.
const LANE = { urgent: 0, high: 1, medium: 2, low: 2 };
const byUrgency = (a, b) => LANE[a.result.priority] - LANE[b.result.priority] || String(b.received_at).localeCompare(String(a.received_at)) || String(b.item.created_at).localeCompare(String(a.item.created_at));

let pumpTimer = null;
let manualActive = 0;
function schedulePump() {
  if (manualActive > 0) return;
  if (queue.length >= BATCH_SIZE) {
    clearTimeout(pumpTimer);
    pumpTimer = null;
    pump();
    return;
  }
  if (!pumpTimer && queue.length) {
    pumpTimer = setTimeout(() => { pumpTimer = null; pump(); }, BATCH_WAIT_MS);
  }
}

function pump() {
  while (manualActive === 0 && running < CONC && queue.length) {
    // Step 4: micro-batch 5-10 hard cases into a single qwen2.5:7b call across CONC parallel workers
    const batch = queue.splice(0, BATCH_SIZE);
    running++;
    analyzeBatch(batch.map((r) => r.item), track, { models, spam, llmCache, vectors }).then((outs) => {
      for (let i = 0; i < batch.length; i++) {
        const rec = batch[i], r = outs[i];
        if (!r) continue;
        if (r.engine === "llm+fast") { stats.llm++; if (r.llm_cached) stats.llm_cached++; }
        else if (r.engine === "vector") stats.vector++;
        else if (!r.llm_skipped) stats.llm_errors++;
        save({ ...rec, result: r, stage: "final", analysed_at: new Date().toISOString() });
      }
    }).catch((e) => { stats.llm_errors += batch.length; console.error(e.message); }).finally(() => { running--; schedulePump(); });
  }
}

// ---------- live stream (non-blocking multi-worker ingest) ----------
const stream = new StreamClient({
  dir: path.join(ROOT, "data", "stream"),
  onMessage: (payload, meta) => { enqueueIngest(toItem(payload, ds), "stream", meta); },
  log: (m) => console.log(m),
});


// ---------- replay: the recorded official stream, re-sent through a fresh StreamClient at N events/s ----------
// Same code path as live (persist, dedupe event_id, retries by message_id, gaps), so a 3-minute demo shows
// the dashboard fill up, the priority queue at work and hotspots firing when they did in the organisers' data.
let replay = { state: "idle" };
function recordedEvents() {
  const dir = path.join(ROOT, "data", "official");
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); const m = o.raw ? JSON.parse(o.raw) : o; if (m.type === "event") out.push(m); } catch {}
  }
  // order as they were broadcast; the same event recorded by two recorders is kept twice (a duplicate delivery)
  return out.sort((a, b) => (a.sequence_number ?? 0) - (b.sequence_number ?? 0));
}
function startReplay({ rate = 10, limit, fresh = true } = {}) {
  stopReplay();
  let events = recordedEvents();
  if (limit) events = events.slice(0, Number(limit));
  if (!events.length) throw Object.assign(new Error("Chưa có luồng nào được ghi (npm run record)"), { code: 400 });
  if (fresh) {
    // keep the previous results file, start the dashboard from zero
    if (fs.existsSync(RESULTS) && fs.statSync(RESULTS).size) fs.renameSync(RESULTS, RESULTS.replace(/\.jsonl$/, `.${Date.now()}.jsonl`));
    results.clear(); queue.length = 0; spam = new SpamTracker();
  }
  stream.disconnect(); // live data from later dates would mix with the replayed clock
  const client = new StreamClient({ dir: path.join(ROOT, "data", "replay", String(Date.now())), onMessage: (payload, meta) => { enqueueIngest(toItem(payload, ds), "replay", meta); }, log: () => {} });
  rate = Math.max(1, Math.min(200, Number(rate) || 10));
  replay = { state: "running", rate, total: events.length, sent: 0, started_at: new Date().toISOString(), client };
  const tick = () => {
    if (replay.state !== "running") return;
    // send in small bursts so high rates do not need sub-millisecond timers
    const burst = Math.max(1, Math.round(rate / 10));
    for (let k = 0; k < burst && replay.sent < events.length; k++) client.handle(JSON.stringify(events[replay.sent++]));
    if (replay.sent >= events.length) { replay.state = "done"; replay.finished_at = new Date().toISOString(); return; }
    replay.timer = setTimeout(tick, (1000 * burst) / rate);
  };
  tick();
  return replayStatus();
}
function stopReplay() { if (replay.state === "running") { clearTimeout(replay.timer); replay.state = "stopped"; } return replayStatus(); }
const replayStatus = () => { const { client, timer, ...r } = replay; return { ...r, stream: client ? { events: client.status.events, duplicates: client.status.duplicates, retries: client.status.retries, gaps: client.status.gaps } : null }; };

// ---------- brief + explanation ----------
let lastBrief = null;
const SENT_LEX = {
  negative: /^(xam|nham|do|chan|te|che|loi|lag|giat|phien|buon|that|vong|phi|rac|gia|tran|cung|buc|gian|v502|e103)$/i,
  positive: /^(hay|cuon|dinh|tuyet|xuat|sac|dep|thich|yeu|ngon|zui|vui|on|chuan|xin|muot|cam)$/i,
  negEmoji: /[😒🙄👎😡🤬😠😤🤮🤢😞💔😭😢🙃]/u,
  posEmoji: /[😍🥰❤️❤👍🔥]/u,
};
// which words of the original comment pushed the fast model towards the final topic / sentiment
function explain(rec) {
  if (!models) return null;
  const t = rec.item.text, r = rec.result;
  const sw = wordEvidence(models.sentiment, t, r.sentiment).map((x) => {
    const f = x.text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/[^a-z0-9]/g, "");
    const hitNeg = (r.sentiment === "negative" || r.sentiment === "mixed") && (SENT_LEX.negative.test(f) || SENT_LEX.negEmoji.test(x.text));
    const hitPos = (r.sentiment === "positive" || r.sentiment === "mixed") && (SENT_LEX.positive.test(f) || SENT_LEX.posEmoji.test(x.text));
    return (hitNeg || hitPos) ? { ...x, w: Math.max(x.w, 1.5) } : x;
  });
  return { topic: r.topic, sentiment: r.sentiment, topic_words: wordEvidence(models.topic, t, r.topic), sentiment_words: sw };
}
// ---------- views ----------
function episodeOf(rec) {
  if (rec.result.grounding?.episode_number) return Number(rec.result.grounding.episode_number);
  const m = String(rec.result.normalized || rec.item.text || "").match(/\btập\s*(\d{1,3})\b/i);
  return m ? Number(m[1]) : null;
}
const view = (rec) => {
  const r = rec.result, it = rec.item;
  return {
    message_id: r.message_id, platform: it.platform, created_at: it.created_at, author: it.author, likes: it.like_count, post_id: it.post_id, film_id: it.film_id,
    episode_number: episodeOf(rec),
    message_type: it.message_type, conversation_history: it.conversation_history, film_title: r.film_title, film_context: it.film_context,
    action: r.action, action_rule: r.action_rule, action_reason: r.action_reason, grounding: r.grounding,
    original: r.original, normalized: r.normalized, normalization_changes: r.normalization_changes,
    topic: r.topic, topic_label: r.topic_label, sentiment: r.sentiment, priority: r.priority, confidence: r.confidence,
    is_spam: r.is_spam, is_off_topic: r.is_off_topic, is_toxic: Boolean(r.is_toxic), toxic_reasons: r.toxic_reasons || [], is_spoiler: Boolean(r.is_spoiler), spoiler_reason: r.spoiler_reason || null, is_ambiguous: r.is_ambiguous, ambiguity_reasons: r.ambiguity_reasons,
    priority_reasons: r.priority_reasons, spam_reasons: r.spam_reasons, duplicate: r.duplicate, engine: r.engine, stage: rec.stage, source: rec.source,
    expected: it.expected,
  };
};
const all = () => [...results.values()];
function summarizeRecs(recs) {
  const list = recs.map((x) => x.result);
  const count = (f) => list.reduce((m, r) => ((m[f(r)] = (m[f(r)] || 0) + 1), m), {});
  const matrix = {};
  const filmsMap = new Map();
  for (const rec of recs) {
    const r = rec.result;
    if (r.is_spam) continue;
    (matrix[r.topic] ||= { positive: 0, neutral: 0, negative: 0, mixed: 0 })[r.sentiment]++;
    const fid = r.film_id || rec.item.film_id;
    if (!fid || r.is_off_topic) continue;
    const f = filmsMap.get(fid) || { film_id: fid, film_title: r.film_title || fid, total: 0, negative: 0, mixed: 0, neutral: 0, positive: 0, urgent_high: 0, epMap: new Map() };
    f.total++;
    f[r.sentiment] = (f[r.sentiment] || 0) + 1;
    if (r.priority === "urgent" || r.priority === "high") f.urgent_high++;
    const ep = episodeOf(rec);
    if (ep) {
      const e = f.epMap.get(ep) || { episode: ep, count: 0, negative: 0 };
      e.count++;
      if (r.sentiment === "negative" || r.sentiment === "mixed") e.negative++;
      f.epMap.set(ep, e);
    }
    filmsMap.set(fid, f);
  }
  const by_film = [...filmsMap.values()]
    .sort((a, b) => b.total - a.total || b.negative - a.negative)
    .slice(0, 12)
    .map(({ epMap, ...f }) => ({ ...f, episodes: [...epMap.values()].sort((a, b) => b.count - a.count).slice(0, 5) }));
  const labeled = recs.filter((x) => x.item.expected?.topic && x.stage === "final");
  const acc = (k) => labeled.length ? labeled.filter((x) => x.result[k] === x.item.expected[k]).length / labeled.length : null;
  return {
    total: list.length, spam: list.filter((r) => r.is_spam).length, off_topic: list.filter((r) => r.is_off_topic).length, toxic: list.filter((r) => r.is_toxic).length, ambiguous: list.filter((r) => r.is_ambiguous).length,
    by_priority: count((r) => r.priority), by_sentiment: count((r) => r.sentiment), by_topic: count((r) => r.topic), by_action: count((r) => r.action),
    matrix, by_film,
    avg_confidence: list.length ? Number((list.reduce((s, r) => s + r.confidence, 0) / list.length).toFixed(2)) : null,
    live_accuracy: labeled.length ? { n: labeled.length, topic: acc("topic"), sentiment: acc("sentiment"), priority: acc("priority") } : null,
  };
}
const summary = () => summarizeRecs(all());
function alerts() {
  // demo inputs typed on the dashboard are not real traffic
  return detectHotspots(all().filter((x) => !String(x.result.message_id).startsWith("DEMO_")).map(({ item, result }) => ({ message_id: result.message_id, created_at: item.created_at, text: item.text, platform: item.platform, film_id: result.film_id, film_title: result.film_title, topic: result.topic, sentiment: result.sentiment, is_spam: result.is_spam })));
}
function latestEval() {
  const files = ["out/eval-llm/eval.json", "out/eval.json"].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
  if (!files.length) return null;
  const r = JSON.parse(fs.readFileSync(files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0], "utf8"));
  return { engine: r.engine, tune: r.tune, holdout: r.holdout, created_at: r.created_at, variants: Object.fromEntries(Object.entries(r.variants).map(([k, v]) => [k, { topic: v.topic.accuracy, topic_f1: v.topic.macro_f1, sentiment: v.sentiment.accuracy, priority: v.priority.accuracy, spam: v.spam.accuracy, ms: v.avg_latency_ms }])) };
}
const CSV_FIELDS = ["message_id", "platform", "created_at", "original", "normalized", "is_spam", "is_off_topic", "is_toxic", "topic", "topic_label", "sentiment", "priority", "confidence", "is_ambiguous", "ambiguity_reasons", "priority_reasons", "spam_reasons", "toxic_reasons", "action", "action_rule", "action_reason", "film_id", "film_title", "is_retry", "engine", "stage"];
const cell = (v) => { const s = Array.isArray(v) ? v.join(" | ") : v === undefined || v === null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function exportCsvString(recs, preserveOrder = false) {
  const rows = recs.map((x) => ({ ...x.result, platform: x.item.platform, created_at: x.item.created_at, is_retry: Boolean(x.is_retry), stage: x.stage }));
  if (!preserveOrder) rows.sort((a, b) => a.message_id.localeCompare(b.message_id));
  return "\uFEFF" + [CSV_FIELDS.join(","), ...rows.map((r) => CSV_FIELDS.map((f) => cell(r[f])).join(","))].join("\n") + "\n";
}

function exportXlsxBuffer(recs, preserveOrder = false) {
  const list = preserveOrder ? recs : [...recs].sort((a, b) => a.result.message_id.localeCompare(b.result.message_id));
  const sum = summarizeRecs(list);
  const total = Math.max(1, sum.total);
  const sheet1Headers = [...CSV_FIELDS, "episode_number"];
  const sheet1Rows = list.map((rec) => {
    const r = { ...rec.result, platform: rec.item.platform, created_at: rec.item.created_at, is_retry: Boolean(rec.is_retry), stage: rec.stage, episode_number: episodeOf(rec) ?? "" };
    return sheet1Headers.map((f) => r[f] ?? "");
  });
  const sheet2Rows = Object.entries(sum.by_action || {}).sort((a, b) => b[1] - a[1]).map(([act, cnt]) => [act, cnt, Number(((cnt / total) * 100).toFixed(1))]);
  const sheet3Rows = (sum.by_film || []).map((f) => [
    f.film_id, f.film_title, f.total, f.negative, f.mixed, f.neutral, f.positive, f.urgent_high,
    (f.episodes || []).map((e) => `Tập ${e.episode} (${e.count})`).join(", "),
  ]);
  const sheet4Rows = Object.entries(sum.matrix || {}).map(([t, c]) => [
    track.topics.find((x) => x.id === t)?.label || t,
    c.negative, c.mixed, c.neutral, c.positive,
    c.negative + c.mixed + c.neutral + c.positive,
  ]);
  return buildXlsx([
    { name: "KetQua", headers: sheet1Headers, rows: sheet1Rows },
    { name: "TheoAction", headers: ["Action", "SoLuong", "TyLe_%"], rows: sheet2Rows },
    { name: "TheoPhimTap", headers: ["Film_ID", "TenPhim", "Tong", "TieuCuc", "LanLon", "TrungLap", "TichCuc", "Khan_Cao", "TapNoiBat"], rows: sheet3Rows },
    { name: "TheoChuDe", headers: ["ChuDe", "TieuCuc", "LanLon", "TrungLap", "TichCuc", "Tong"], rows: sheet4Rows },
  ]);
}

const batchRuns = new Map();
async function parseUploadedRows(filename, base64Data) {
  const tmp = path.join(STORE, `upload_${Date.now()}_${path.basename(String(filename || "upload.csv"))}`);
  fs.writeFileSync(tmp, Buffer.from(String(base64Data || ""), "base64"));
  try {
    const rawRows = await readTable(tmp);
    const items = [];
    rawRows.forEach((m, idx) => {
      const it = toItem(m, ds);
      if (!it.text) return;
      if (!it.message_id) it.message_id = `UPL_${String(idx + 1).padStart(4, "0")}`;
      items.push(it);
    });
    return items;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ---------- routes ----------
let batchJob = null;
const routes = {
  "GET /api/health": async () => ({ ok: true, track: track.id, llm: await llmStatus(), stream: stream.status.state }),
  "GET /api/state": () => ({
    track: { id: track.id, name: track.name, topics: track.topics.map(({ id, label }) => ({ id, label })), dataset: DATA, messages: ds.items.length, labeled: models?.size || 0 },
    engine: llmEnabled() ? { mode: "llm", provider: provider(), model: model() } : { mode: "fast" },
    stream: { ...stream.status, missing: stream.status.missing.slice(-5) },
    queue: { waiting: queue.length, running, ...stats, by_priority: queue.reduce((m, r) => ((m[r.result.priority] = (m[r.result.priority] || 0) + 1), m), {}) },
    workers: { vector_threads: vectors.threads, ingest_active: ingestRunning, ingest_queued: ingestQueue.length, ingest_concurrency: INGEST_CONC, llm_workers: CONC, llm_batch_size: BATCH_SIZE },
    batch: batchJob, summary: summary(), eval: latestEval(), alerts: alerts(), replay: replayStatus(),
    actions: all().reduce((m, x) => ((m[x.result.action] = (m[x.result.action] || 0) + 1), m), {}),
  }),
  "GET /api/items": ({ query }) => {
    const v = query.get("view") || "priority", q = (query.get("q") || "").toLowerCase(), topic = query.get("topic"), sent = query.get("sentiment"), action = query.get("action"), filmId = query.get("film_id"), limit = Number(query.get("limit") || 200);
    let list = all();
    if (v === "priority") list = list.filter((x) => !x.result.is_spam && !x.result.is_off_topic);
    if (v === "ambiguous") list = list.filter((x) => x.result.is_ambiguous);
    if (v === "spam") list = list.filter((x) => x.result.is_spam || x.result.is_off_topic);
    if (topic) list = list.filter((x) => x.result.topic === topic);
    if (sent) list = list.filter((x) => x.result.sentiment === sent);
    if (action) list = list.filter((x) => x.result.action === action);
    if (filmId) list = list.filter((x) => (x.result.film_id || x.item.film_id) === filmId);
    if (q) list = list.filter((x) => `${x.result.message_id} ${x.result.original} ${x.result.normalized} ${x.result.film_id || ""} ${x.result.film_title || ""}`.toLowerCase().includes(q));
    list.sort(v === "priority" ? (a, b) => RANK[a.result.priority] - RANK[b.result.priority] || b.result.confidence - a.result.confidence || String(b.item.created_at).localeCompare(String(a.item.created_at)) : (a, b) => String(b.received_at).localeCompare(String(a.received_at)));
    return { total: list.length, items: list.slice(0, limit).map(view) };
  },
  "GET /api/items/:id": ({ id }) => { const r = results.get(id); if (!r) throw Object.assign(new Error("not found"), { code: 404 }); return { ...view(r), detail: r.result, explain: explain(r) }; },
  // analyse one comment now (demo / organiser cases / API test suite). body: {text} or {message_id} [+ post_id, film_id, social_user_id, platform, conversation_history, use_llm, persist]
  "POST /api/analyze": async ({ body }) => {
    let item;
    if (body.message_id && !body.text) item = ds.items.find((i) => i.message_id === body.message_id) || results.get(body.message_id)?.item;
    if (!item && body.message_id && !body.text) throw Object.assign(new Error(`message_id ${body.message_id} không có trong dữ liệu`), { code: 404 });
    item ||= toItem({ message_id: body.message_id || `DEMO_${Date.now().toString(36)}`, content: body.text, platform: body.platform || "facebook", post_id: body.post_id, film_id: body.film_id, social_user_id: body.social_user_id, conversation_history: body.conversation_history, created_at: body.created_at || new Date().toISOString() }, ds);
    manualActive++;
    let r;
    try { r = await analyze(item, track, { models, spam, llmCache, vectors, useLLM: body.use_llm }); }
    finally { manualActive--; schedulePump(); }
    const persist = body.persist !== false;
    const rec = { result: r, item, source: persist ? "manual" : "api-test", stage: "final", received_at: new Date().toISOString() };
    if (persist) save(rec);
    return { ...view(rec), detail: r, explain: explain(rec) };
  },
  "POST /api/queue/clear": () => { const cleared = queue.length; queue.length = 0; return { cleared }; },
  // run the whole dataset (or N rows) through the queue
  "POST /api/batch": async ({ body }) => {
    const rows = [...new Map(ds.items.map((i) => [i.message_id, i])).values()].filter((i) => !results.has(i.message_id)).slice(0, Number(body.limit) || Infinity);
    batchJob = { total: rows.length, started_at: new Date().toISOString() };
    for (const it of rows) await ingest(it, "batch");
    return batchJob;
  },
  // upload a Social_Messages-shaped file (csv / xlsx / json) into the live feed {filename, data: base64}
  "POST /api/upload": async ({ body }) => {
    const rows = await parseUploadedRows(body.filename, body.data);
    if (!rows.length) throw Object.assign(new Error("Không tìm thấy dòng nào có nội dung (content / text)"), { code: 400 });
    for (const it of rows) enqueueIngest(it, "upload");
    return { rows: rows.length };
  },
  // standalone batch processing of an uploaded file (returns full results & keeps separate export by batch_id)
  "POST /api/batch/upload": async ({ body }) => {
    const t0 = Date.now();
    const filename = path.basename(String(body.filename || "batch.csv"));
    const items = await parseUploadedRows(filename, body.data);
    if (!items.length) throw Object.assign(new Error("Không tìm thấy dòng nào có nội dung (content / text)"), { code: 400 });
    const useLLM = Boolean(body.use_llm) && llmEnabled();
    const batchSpam = new SpamTracker();
    const ordered = [...items].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const unique = [...new Map(ordered.map((i) => [i.message_id, i])).values()];
    for (const it of unique) batchSpam.check(it);

    const analyzed = new Map();
    const conc = useLLM ? CONC : 8;
    let idx = 0;
    await Promise.all(
      Array.from({ length: Math.min(conc, unique.length) }, async () => {
        while (idx < unique.length) {
          const it = unique[idx++];
          const r = await analyze(it, track, { models, spam: batchSpam, llmCache, vectors, useLLM });
          const rec = { result: r, item: it, source: "batch-upload", stage: "final", received_at: new Date().toISOString() };
          analyzed.set(it.message_id, rec);
          if (body.add_to_live) save(rec);
        }
      })
    );

    const seenIds = new Set();
    const recs = items.map((it) => {
      const base = analyzed.get(it.message_id);
      const isRetry = seenIds.has(it.message_id);
      seenIds.add(it.message_id);
      return { ...base, is_retry: isRetry };
    });
    const rows = recs.map((rec) => ({ ...view(rec), is_retry: rec.is_retry }));
    const duration_ms = Math.max(1, Date.now() - t0);
    const batch_id = `BATCH_${Date.now().toString(36)}`;
    const entry = {
      batch_id,
      filename,
      mode: useLLM ? "llm+fast" : "fast",
      total: rows.length,
      unique_ids: unique.length,
      duration_ms,
      avg_ms: Math.round(duration_ms / rows.length),
      summary: summarizeRecs(recs),
      rows,
      recs,
      created_at: new Date().toISOString(),
    };
    batchRuns.set(batch_id, entry);
    if (batchRuns.size > 10) batchRuns.delete(batchRuns.keys().next().value);
    const { recs: _omit, ...publicEntry } = entry;
    return publicEntry;
  },
  "POST /api/stream/connect": ({ body }) => { stream.connect(body.url || process.env.STREAM_URL || OFFICIAL_URL); return stream.status; },
  "POST /api/stream/disconnect": () => { stream.disconnect(); return stream.status; },
  "POST /api/replay": ({ body }) => startReplay(body),
  "POST /api/replay/stop": () => stopReplay(),
  // situation brief over the last N hours of the data's own clock; numbers from code, wording from the LLM
  "POST /api/brief": async ({ body }) => {
    const b = await writeBrief(digest(all(), { hours: Number(body.hours) || 6 }), track);
    lastBrief = { ...b, created_at: new Date().toISOString() };
    return lastBrief;
  },
  "GET /api/brief": () => lastBrief || {},
  "POST /api/reset": () => { results.clear(); queue.length = 0; fs.writeFileSync(RESULTS, ""); return { ok: true }; },
  "GET /api/trend": ({ query }) => {
    const items = all().map((x) => ({ input: { created_at: x.item.created_at }, analysis: { sentiment: x.result.sentiment, topic: x.result.topic }, decision: { action: x.result.is_spam || x.result.is_off_topic ? "ignore" : "" } }));
    // the data's own clock (created_at is historical), so the chart ends at the latest message
    const now = Math.max(...items.map((i) => Date.parse(i.input.created_at) || 0), 0) || Date.now();
    return sentimentTrend(items, { hours: Number(query.get("hours") || 24), tzOffset: Number(query.get("tz") || -420), now });
  },
  // ---------- API Test Suite (mentor cases + real /api/analyze calls) ----------
  "GET /api/test-suite": () => {
    const casesFile = path.join(ROOT, "test/cases/mentor-cases.json");
    const raw = fs.existsSync(casesFile) ? JSON.parse(fs.readFileSync(casesFile, "utf8")) : { description: "", cases: [] };
    const cases = Array.isArray(raw) ? raw : raw.cases || [];
    const latest = readJson(path.join(OUT_DIR, "test-report.json"));
    return { description: raw.description || "", cases_file: "test/cases/mentor-cases.json", cases, latest };
  },
  "POST /api/test-suite/run": async ({ body }) => {
    const casesFile = path.join(ROOT, "test/cases/mentor-cases.json");
    let cases = Array.isArray(body.cases) ? body.cases : loadCases(casesFile);
    if (Array.isArray(body.cases) && body.save_cases) {
      const prev = fs.existsSync(casesFile) ? JSON.parse(fs.readFileSync(casesFile, "utf8")) : {};
      fs.writeFileSync(casesFile, JSON.stringify({ description: prev.description || "", cases }, null, 2) + "\n");
    }
    const baseUrl = `http://127.0.0.1:${PORT}`;
    const report = await runApiTestSuite({ baseUrl, cases, useLLM: Boolean(body.use_llm) });
    saveTestReport(report, OUT_DIR);
    return report;
  },
  // ---------- Data Quality Report ----------
  "GET /api/data-quality": async ({ query }) => {
    const jsonFile = path.join(OUT_DIR, "data-quality.json");
    if (query.get("refresh") !== "1") {
      const cached = readJson(jsonFile);
      if (cached && cached.data_dir === DATA) return cached;
    }
    const report = await inspectDataQuality({ dataDir: DATA, refDir: process.env.REFERENCE_DIR || "datasets/btc", track });
    saveJson(jsonFile, report);
    fs.writeFileSync(path.join(OUT_DIR, "data-quality.md"), formatDataQualityMarkdown(report));
    return report;
  },
  // ---------- Evaluation & Baseline ----------
  "GET /api/eval/datasets": async () => {
    const datasets = await listEvalDatasets(ds, DATA);
    const baseline = readJson(path.join(OUT_DIR, "eval-baseline.json"));
    const latest = readJson(path.join(OUT_DIR, "eval-latest.json"));
    return { datasets, baseline, latest, llm_available: llmEnabled() };
  },
  "POST /api/eval/run": async ({ body }) => {
    const res = await runEvaluation({
      ds,
      track,
      dataDir: DATA,
      dataset: body.dataset || "holdout",
      mode: body.mode || "fast",
      limit: Number(body.limit || 0),
    });
    const baseline = readJson(path.join(OUT_DIR, "eval-baseline.json"));
    const out = { ...res, comparison: compareWithBaseline(res, baseline) };
    saveJson(path.join(OUT_DIR, "eval-latest.json"), out);
    return out;
  },
  "POST /api/eval/baseline": ({ body }) => {
    const src = body?.summary ? body : readJson(path.join(OUT_DIR, "eval-latest.json"));
    if (!src) throw Object.assign(new Error("Chưa có kết quả đánh giá nào để lưu làm baseline"), { code: 400 });
    saveJson(path.join(OUT_DIR, "eval-baseline.json"), src);
    return { ok: true, baseline: src };
  },
};

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
await loadData();
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, data, type = "application/json; charset=utf-8") => { res.writeHead(code, { "Content-Type": type, "Access-Control-Allow-Origin": "*" }); res.end(typeof data === "string" ? data : JSON.stringify(data)); };
  try {
    if (url.pathname === "/api/export.csv") {
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="results.csv"' });
      return res.end(exportCsvString(all()));
    }
    if (url.pathname === "/api/export.xlsx") {
      res.writeHead(200, {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="lumaplay-social-intelligence.xlsx"',
      });
      return res.end(exportXlsxBuffer(all()));
    }
    if (url.pathname === "/api/batch/sample.csv") {
      const sampleRows = [...new Map(ds.items.map((i) => [i.message_id, i])).values()].slice(0, 100);
      const header = ["message_id", "platform", "film_id", "created_at", "content"];
      const csv = "\uFEFF" + [
        header.join(","),
        ...sampleRows.map((it) => [it.message_id, it.platform, it.film_id || "", it.created_at || "", it.text].map(cell).join(",")),
      ].join("\n") + "\n";
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="sample-100-comments.csv"' });
      return res.end(csv);
    }
    const batchExportMatch = url.pathname.match(/^\/api\/batch\/([^/]+)\/export\.(csv|xlsx|json)$/);
    if (batchExportMatch) {
      const batch = batchRuns.get(decodeURIComponent(batchExportMatch[1]));
      if (!batch) return send(404, { error: "Không tìm thấy lô xử lý này" });
      const fmt = batchExportMatch[2];
      const baseName = `${path.basename(batch.filename, path.extname(batch.filename)) || batch.batch_id}-results`;
      if (fmt === "csv") {
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${baseName}.csv"` });
        return res.end(exportCsvString(batch.recs, true));
      }
      if (fmt === "xlsx") {
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${baseName}.xlsx"`,
        });
        return res.end(exportXlsxBuffer(batch.recs, true));
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="${baseName}.json"` });
      return res.end(JSON.stringify(batch.rows, null, 2));
    }
    if (url.pathname === "/api/test-report.csv" || url.pathname === "/api/test-report.md") {
      const rep = readJson(path.join(OUT_DIR, "test-report.json"));
      if (!rep) return send(404, { error: "Chưa có Test Report" });
      const isCsv = url.pathname.endsWith(".csv");
      res.writeHead(200, {
        "Content-Type": isCsv ? "text/csv; charset=utf-8" : "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="test-report.${isCsv ? "csv" : "md"}"`,
      });
      return res.end(isCsv ? formatTestReportCsv(rep) : formatTestReportMarkdown(rep));
    }
    if (url.pathname === "/api/data-quality.md") {
      const report = await inspectDataQuality({ dataDir: DATA, refDir: process.env.REFERENCE_DIR || "datasets/btc", track });
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": 'attachment; filename="data-quality-report.md"',
      });
      return res.end(formatDataQualityMarkdown(report));
    }
    if (url.pathname.startsWith("/api/")) {
      let key = `${req.method} ${url.pathname}`, id;
      const m = url.pathname.match(/^\/api\/items\/([^/]+)$/);
      if (m) { id = decodeURIComponent(m[1]); key = `${req.method} /api/items/:id`; }
      if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST" }); return res.end(); }
      const handler = routes[key];
      if (!handler) return send(404, { error: "not found" });
      const chunks = []; for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      return send(200, await handler({ body: raw ? JSON.parse(raw) : {}, id, query: url.searchParams }));
    }
    const file = path.join(ROOT, "public", url.pathname === "/" ? "intel.html" : path.normalize(url.pathname));
    if (!file.startsWith(path.join(ROOT, "public")) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    send(e.code >= 400 && e.code < 500 ? e.code : 500, { error: e.message });
  }
}).listen(PORT, async () => {
  // re-queue anything that only has a fast result (e.g. after a restart)
  // (what the rules, the label memory or a sure fast tier can settle now is finalised here instead of waiting for the model)
  if (llmEnabled()) {
    let settled = 0;
    for (const r of [...results.values()]) {
      if (r.stage !== "queued") continue;
      const fast = await analyze(r.item, track, { models, spam, useLLM: false });
      if (fast.llm_skipped) { save({ ...r, result: fast, stage: "final", analysed_at: new Date().toISOString() }); settled++; } else queue.push(r);
    }
    if (settled) console.log(`backlog: ${settled} settled without the model, ${queue.length} left for it`);
    queue.sort(byUrgency); pump();
  }
  console.log(`Social Intelligence · ${track.name} · engine: ${llmEnabled() ? `${provider()} · ${model()}` : "fast tier only"}`);
  console.log(`Dashboard: http://localhost:${PORT}`);
  if (process.env.STREAM_AUTOCONNECT !== "false") stream.connect(process.env.STREAM_URL || OFFICIAL_URL);
});
