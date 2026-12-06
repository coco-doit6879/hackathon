// HTTP server: dashboard (public/) + JSON API. No framework, Node >= 20.
// Usage: npm start -- --track 2      (or TRACK=promotion npm start)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ROOT, listTracks, loadTrack } from "./config.js";
import { runPipeline } from "./pipeline/index.js";
import { store, stats } from "./store.js";
import { publish } from "./publisher.js";
import { llmEnabled, model, provider, llmStatus } from "./llm.js";
import { sentimentTrend } from "./trend.js";
import { parseFile } from "./ingest.js";
import { incidentStore, syncIncidents, summarize, timeline, personalize, groupOf } from "./incident.js";
import { startWsClient, wsStatus } from "./ws-client.js";
import { formatExport, runBatchExport } from "./batch-export.js";
import { lookupProfile } from "./profiles.js";

const argTrack = process.argv.find((a, i) => process.argv[i - 1] === "--track");
let track = loadTrack(argTrack || process.env.TRACK || listTracks()[0].id);
const PORT = Number(process.env.PORT || 3000);

async function pool(list, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
  return out;
}

const threadOf = (item) => item.thread_id
  ? store.all(track.id).filter((x) => x.input.thread_id === item.thread_id).map((x) => `${x.input.author}: ${x.input.text}`)
  : [];

// One upload at a time, processed in the background; the dashboard reads progress from /api/state
let upload = null;
async function startUpload(name, buf) {
  if (upload?.running) throw Object.assign(new Error("Đang xử lý một file khác, đợi xong đã"), { code: 409 });
  const { items, mapping, skipped } = await parseFile(name, buf);
  if (!items.length) throw Object.assign(new Error("Không tìm thấy dòng nào có nội dung bình luận"), { code: 400 });
  const max = Number(process.env.UPLOAD_MAX || 500);
  const list = items.slice(0, max);
  // Rows without a timestamp are marked timestamp_missing and spread 17 min apart so they don't trigger real incidents
  list.forEach((it, k) => { if (!it.created_at) { it.timestamp_missing = true; it.created_at = new Date(Date.now() - (list.length - k) * 17 * 60_000).toISOString(); } });
  upload = { name, track: track.id, total: list.length, done: 0, failed: 0, skipped, truncated: items.length - list.length, mapping, running: true, started_at: new Date().toISOString() };
  const job = upload;
  store.audit({ type: "upload", name, rows: list.length });
  pool(list, 4, async (it) => {
    try { if (job.track === track.id) await processOne(it); else job.failed++; } catch (e) { job.failed++; job.error = e.message; }
    job.done++;
  }).finally(() => { job.running = false; job.finished_at = new Date().toISOString(); });
  return job;
}

async function processOne(raw) {
  if (!raw.profile && (raw.social_user_id || raw.author)) {
    const p = lookupProfile(raw.social_user_id || raw.author);
    if (p) { raw.profile = p; if (!raw.author) raw.author = p.display_alias; }
  }
  const result = await runPipeline(raw, track, { thread: threadOf(raw) });
  result.input.comment_id = raw.comment_id;
  result.input.thread_id = raw.thread_id;
  // Hold auto-posting if this comment belongs to an incident that is already open
  const openGroup = track.incident && incidentStore.open(track.id).some((i) => i.group === groupOf(result, track.incident)?.id);
  if (result.decision.action === "auto_post" && !openGroup) result.publish = await publish(result, result.draft.reply).catch((e) => ({ error: e.message }));
  else if (result.decision.action === "auto_post") { result.decision = { action: "needs_approval", reasons: ["Đang có sự cố mở"] }; result.status = "pending"; result.final_reply = ""; }
  store.audit({ type: "processed", id: result.id, action: result.decision.action });
  store.upsert(result);
  await refreshIncidents();
  return store.get(result.id);
}

// Detect spikes, summarise new incidents, and re-route their comments
async function refreshIncidents() {
  if (!track.incident) return;
  const items = store.all(track.id);
  for (const inc of syncIncidents(items, track)) {
    if (!inc.summary) {
      inc.summary = "…";
      Object.assign(inc, await summarize(inc, items, track));
      incidentStore.update(inc);
      store.audit({ type: "incident_detected", id: inc.id, count: inc.window_count });
    }
    applyIncident(inc);
  }
}

function applyIncident(inc) {
  for (const id of inc.item_ids) {
    const it = store.get(id);
    if (!it || it.status !== "pending") continue;
    if (it.incident_id !== inc.id) {
      it.incident_id = inc.id;
      it.decision = { action: "incident", reasons: [`Thuộc sự cố ${inc.id}: ${inc.label}`, ...it.decision.reasons], assignee: inc.assignee };
    }
    if (inc.status === "acknowledged") {
      it.draft_original ??= it.draft.reply;
      it.draft = { ...it.draft, reply: personalize(inc.public_message, it, track), internal_note: `Trả lời theo thông báo sự cố ${inc.id}` };
    }
    store.upsert(it);
  }
}

const incidentView = () => incidentStore.all(track.id).map((inc) => ({
  ...inc,
  timeline: timeline(store.all(track.id), track, inc.group),
  pending: inc.item_ids.filter((id) => store.get(id)?.status === "pending").length,
}));

const routes = {
  "GET /api/tracks": () => ({ tracks: listTracks(), current: track.id }),
  "POST /api/track": ({ body }) => { track = loadTrack(body.id); return { current: track.id, name: track.name }; },
  "GET /api/health": async () => ({ ok: true, track: track.id, llm: await llmStatus() }),
  // Auto-pilot = safe, high-confidence replies are posted automatically; Co-pilot = a human approves everything
  "POST /api/mode": ({ body }) => { process.env.AUTO_POST = body.auto_pilot ? "true" : "false"; store.audit({ type: "mode", auto_pilot: !!body.auto_pilot }); return { auto_pilot: process.env.AUTO_POST === "true" }; },
  "GET /api/state": () => ({
    track: { id: track.id, name: track.name, description: track.description, brand: track.brand, topics: track.topics.map(({ id, label }) => ({ id, label })), kb_size: track.kb.length, samples: track.samples.length },
    engine: llmEnabled() ? { mode: "llm", provider: provider(), model: model() } : { mode: "mock" },
    auto_post: process.env.AUTO_POST === "true",
    items: store.all(track.id),
    stats: stats(store.all(track.id)),
    incident_enabled: Boolean(track.incident),
    incident_window: track.incident?.window_minutes,
    incidents: incidentView(),
    upload: upload?.track === track.id ? upload : null,
    ws: wsStatus(),
  }),
  "GET /api/ws/status": () => wsStatus(),
  "GET /api/export": ({ query }) => formatExport(store.all(track.id), query.get("format") === "csv" ? "csv" : "json"),
  "POST /api/batch-export": async ({ body }) => {
    const items = Array.isArray(body) ? body : (body.items || []);
    const out = await runBatchExport(items, track);
    return { total_input: out.total_input, unique_count: out.unique_count, duplicates_removed: out.duplicates_removed, ...out.export_json };
  },
  "GET /api/trend": ({ query }) => sentimentTrend(store.all(track.id), {
    hours: Math.min(Math.max(Number(query.get("hours")) || 12, 1), 168),
    tzOffset: Number(query.get("tz")) || 0,
  }),
  "POST /api/simulate-spike": async ({ body }) => {
    if (!track.incident?.simulate) throw new Error("Track này chưa cấu hình incident.simulate");
    const n = Math.min(Number(body.n) || 8, track.incident.simulate.length);
    const names = ["Hoàng Anh", "Thu Hà", "Minh Tú", "Bảo Ngọc", "Quốc Việt", "Khánh Linh", "Đức Anh", "Phương Nhi", "Gia Huy", "Thanh Trúc"];
    const platforms = ["facebook", "facebook", "tiktok", "facebook", "instagram"];
    // Comments arrive over the last ~10 minutes
    const raws = track.incident.simulate.slice(0, n).map((text, k) => ({
      text, author: names[k % names.length], platform: platforms[k % platforms.length],
      created_at: new Date(Date.now() - (n - k) * 70_000).toISOString(),
    }));
    const out = [];
    for (const r of raws) out.push(await processOne(r)); // sequential so the spike builds up in order
    return out;
  },
  "POST /api/incidents/:id/ack": ({ id, body }) => {
    const inc = incidentStore.get(id);
    Object.assign(inc, { status: "acknowledged", acknowledged_at: new Date().toISOString(), public_message: body.public_message || inc.public_message });
    incidentStore.update(inc);
    applyIncident(inc);
    store.audit({ type: "incident_ack", id });
    return inc;
  },
  "POST /api/incidents/:id/reply-all": async ({ id }) => {
    const inc = incidentStore.get(id);
    if (inc.status !== "acknowledged") throw new Error("Xác nhận sự cố trước khi trả lời hàng loạt");
    let sent = 0;
    for (const itemId of inc.item_ids) {
      const it = store.get(itemId);
      if (it?.status !== "pending") continue;
      it.final_reply = it.draft.reply;
      it.publish = await publish(it, it.final_reply).catch((e) => ({ error: e.message }));
      it.status = it.publish.error ? "error" : "posted";
      it.reviewed_by = "incident-bulk";
      store.upsert(it); sent++;
    }
    store.audit({ type: "incident_reply_all", id, sent });
    return { sent };
  },
  "POST /api/incidents/:id/resolve": async ({ id, body }) => {
    const inc = incidentStore.get(id);
    let notified = 0;
    if (body.notify !== false) {
      const msg = body.message || track.incident.resolved_template;
      for (const itemId of inc.item_ids) {
        const it = store.get(itemId);
        if (it?.status !== "posted") continue;
        it.follow_up = personalize(msg, it, track);
        await publish(it, it.follow_up).catch(() => {});
        store.upsert(it); notified++;
      }
    }
    Object.assign(inc, { status: "resolved", resolved_at: new Date().toISOString(), notified });
    incidentStore.update(inc);
    store.audit({ type: "incident_resolved", id, notified });
    return inc;
  },
  "POST /api/process": async ({ body }) => processOne(body),
  // body: { filename, data: base64 } - CSV / .xlsx / JSON
  "POST /api/upload": async ({ body }) => startUpload(String(body.filename || "upload.csv"), Buffer.from(String(body.data || ""), "base64")),
  "POST /api/ingest": async ({ body }) => pool(Array.isArray(body) ? body : body.items, 4, processOne),
  // Samples are spread over the last ~8 hours (a normal day); use /api/simulate-spike for a burst
  "POST /api/samples": async () => {
    const span = 8 * 60, n = track.samples.length;
    return pool(track.samples.map((s, k) => ({
      ...s, id: undefined,
      // uneven spacing (k^1.3) so some hours are busier than others, newest last
      created_at: s.created_at || new Date(Date.now() - (span - span * Math.pow(k / n, 1.3)) * 60_000 - 5 * 60_000).toISOString(),
    })), 4, processOne);
  },
  "POST /api/reset": () => { store.clear(track.id); incidentStore.clear(track.id); return { ok: true }; },
  "POST /api/items/:id/approve": async ({ id, body }) => {
    const it = store.get(id);
    it.final_reply = body.reply ?? it.draft.reply;
    it.edited = it.final_reply !== it.draft.reply;
    it.publish = await publish(it, it.final_reply).catch((e) => ({ error: e.message }));
    it.status = it.publish.error ? "error" : "posted";
    it.reviewed_by = body.reviewer || "moderator";
    if (body.save_to_kb && it.final_reply.trim()) {
      const kbPath = path.join(ROOT, "tracks", track.id, "kb", "learned.md");
      fs.mkdirSync(path.dirname(kbPath), { recursive: true });
      const title = it.pre.masked.slice(0, 80).replace(/[\r\n#]+/g, " ").trim();
      const entry = `\n## ${title}\ntags: ${it.analysis.topic}\n${it.final_reply.trim()}\n`;
      if (!fs.existsSync(kbPath)) fs.writeFileSync(kbPath, `# Tri thức học từ người duyệt (WisdomLoop)\n${entry}`, "utf8");
      else fs.appendFileSync(kbPath, entry, "utf8");
      track = loadTrack(track.id);
      it.saved_to_kb = true;
    }
    store.audit({ type: "approve", id, edited: it.edited, saved_to_kb: Boolean(it.saved_to_kb) });
    return store.upsert(it);
  },
  "POST /api/items/:id/reject": ({ id, body }) => {
    const it = store.get(id);
    it.status = "rejected"; it.reject_reason = body.reason || "";
    store.audit({ type: "reject", id, reason: it.reject_reason });
    return store.upsert(it);
  },
  "POST /api/items/:id/regenerate": async ({ id, body }) => {
    const it = store.get(id);
    const again = await runPipeline({ ...it.input, id }, track, { feedback: body.feedback, thread: threadOf(it.input) });
    store.audit({ type: "regenerate", id, feedback: body.feedback });
    store.upsert({ ...again, input: it.input, regenerated: (it.regenerated || 0) + 1 });
    const inc = it.incident_id && incidentStore.get(it.incident_id);
    if (inc && inc.status !== "resolved") { store.get(id).draft.reply = again.draft.reply; applyIncident({ ...inc, status: "detected" }); }
    return store.get(id);
  },
};

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, data) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(data)); };
  try {
    if (url.pathname.startsWith("/api/")) {
      let key = `${req.method} ${url.pathname}`, id;
      const m = url.pathname.match(/^\/api\/(items|incidents)\/([^/]+)\/([\w-]+)$/);
      if (m) { id = decodeURIComponent(m[2]); key = `${req.method} /api/${m[1]}/:id/${m[3]}`; }
      const handler = routes[key];
      if (!handler) return send(404, { error: "not found" });
      const chunks = []; for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8"); // decode once, so multi-byte chars split across chunks stay intact
      const body = raw ? JSON.parse(raw) : {};
      if (m?.[1] === "incidents" && !incidentStore.get(id)) return send(404, { error: "incident not found" });
      if (m?.[1] === "items" && !store.get(id)) return send(404, { error: "item not found" });
      if (id && /approve|reject/.test(key) && store.get(id).status !== "pending") return send(409, { error: "item already handled" });
      return send(200, await handler({ body, id, query: url.searchParams }));
    }
    const file = path.join(ROOT, "public", url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
    if (!file.startsWith(path.join(ROOT, "public")) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    send(e.code >= 400 && e.code < 500 ? e.code : 500, { error: e.message });
  }
}).listen(PORT, () => {
  console.log(`AI Social Responder · track: ${track.name} · engine: ${llmEnabled() ? `${provider()} · ${model()}` : "mock (no API key)"}`);
  console.log(`Dashboard: http://localhost:${PORT}`);
  startWsClient((item) => processOne(item));
});
