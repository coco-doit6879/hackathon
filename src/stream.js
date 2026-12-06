// Read-only WebSocket consumer for the organisers' stream.
// Receiving is decoupled from analysis: every message is appended to disk the moment it arrives,
// then queued. Duplicate deliveries (same event_id) are dropped; retries (same business_event_id /
// message_id, new event_id) are recorded but analysed once (idempotent). Sequence gaps are tracked.
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

export const OFFICIAL_URL = "wss://hackathon.devcare.io.vn/api/v1/ws/tracks/6a9428db-8ce4-4d89-9fa0-645fe48c305c";

export class StreamClient {
  /** onMessage(payload, meta) is called once per business message; it must not throw */
  constructor({ dir = "data/stream", onMessage, log = console.log } = {}) {
    this.dir = dir; this.onMessage = onMessage; this.log = log;
    fs.mkdirSync(dir, { recursive: true });
    this.rawFile = path.join(dir, "raw.jsonl");
    this.seenEvents = new Set(); this.seenBusiness = new Set();
    this.lastSeq = new Map(); // run_id -> last sequence_number
    this.status = { state: "idle", url: null, connected_at: null, events: 0, duplicates: 0, retries: 0, gaps: 0, missing: [], last_event_at: null, last_error: null, reconnects: 0, info: null, run_id: null };
    // resume: everything already on disk counts as seen
    if (fs.existsSync(this.rawFile)) for (const line of fs.readFileSync(this.rawFile, "utf8").split("\n")) {
      if (!line) continue;
      try { const m = JSON.parse(line); if (m.event_id) this.seenEvents.add(m.event_id); const b = businessId(m); if (b) this.seenBusiness.add(sessionKey(m, b)); } catch {}
    }
  }

  connect(url) {
    this.stop = false; this.url = url; this.status.url = url; this.attempt = 0;
    this.open();
  }

  open() {
    clearTimeout(this.timer);
    this.status.state = "connecting";
    const ws = (this.ws = new WebSocket(this.url, { handshakeTimeout: 15_000 }));
    ws.on("open", () => { this.attempt = 0; this.status.state = "connected"; this.status.connected_at = new Date().toISOString(); this.log(`[stream] connected ${this.url}`); });
    ws.on("message", (data) => this.handle(String(data)));
    ws.on("error", (e) => { this.status.last_error = e.message; this.log(`[stream] error ${e.message}`); });
    ws.on("close", (code) => {
      this.status.state = this.stop ? "stopped" : "reconnecting";
      if (this.stop) return;
      // exponential backoff with jitter, capped at 30 s
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt++, 5)) * (0.8 + Math.random() * 0.4);
      this.status.reconnects++; this.status.next_retry_ms = Math.round(wait);
      this.log(`[stream] closed (${code}), reconnecting in ${Math.round(wait / 1000)}s`);
      this.timer = setTimeout(() => this.open(), wait);
    });
  }

  disconnect() { this.stop = true; clearTimeout(this.timer); this.ws?.close(); this.status.state = "stopped"; }

  handle(text) {
    let msg; try { msg = JSON.parse(text); } catch { return; }
    const received_at = new Date().toISOString();
    if (msg.type === "connection_established") { this.status.info = msg; this.status.state = "connected"; return; }
    if (msg.type === "error") { this.status.last_error = `${msg.code}: ${msg.message}`; return; }
    if (msg.type !== "event") { this.status.last_control = msg; return; }
    // 1. persist first, before any processing
    fs.appendFileSync(this.rawFile, JSON.stringify({ ...msg, received_at }) + "\n");
    // 2. exact duplicate delivery
    if (msg.event_id && this.seenEvents.has(msg.event_id)) { this.status.duplicates++; return; }
    if (msg.event_id) this.seenEvents.add(msg.event_id);
    this.status.events++; this.status.last_event_at = received_at; this.status.run_id = msg.run_id;
    // 3. sequence gaps per run
    if (Number.isFinite(msg.sequence_number)) {
      const last = this.lastSeq.get(msg.run_id);
      if (last !== undefined && msg.sequence_number > last + 1) {
        this.status.gaps += msg.sequence_number - last - 1;
        this.status.missing.push({ run_id: msg.run_id, from: last + 1, to: msg.sequence_number - 1 });
        this.status.missing = this.status.missing.slice(-20);
      }
      if (last === undefined || msg.sequence_number > last) this.lastSeq.set(msg.run_id, msg.sequence_number);
    }
    // 4. idempotency on the business id: a retry is recorded, not re-analysed
    // scoped to the organiser's session: a retry inside a session is dropped, but when the organiser restarts the
    // track (a new session re-sends the same message_ids) that is a new run and must be processed again
    const b = businessId(msg), bk = b && sessionKey(msg, b);
    if (bk && this.seenBusiness.has(bk)) { this.status.retries++; return; }
    if (bk) this.seenBusiness.add(bk);
    try { this.onMessage?.(unwrap(msg.payload), { event_id: msg.event_id, business_event_id: b, session: sessionOf(msg), run_id: msg.run_id, sequence_number: msg.sequence_number, event_time: msg.event_time, received_at }); }
    catch (e) { this.log(`[stream] handler error ${e.message}`); }
  }
}

const unwrap = (p) => (typeof p === "string" ? safeJson(p) : p?.data && typeof p.data === "object" && !Array.isArray(p.data) ? { ...p, ...p.data } : p) || {};
const safeJson = (s) => { try { return JSON.parse(s); } catch { return { message_text: s }; } };
// organiser loops its dataset in cycles (cycle_id, is_replay) re-sending the same message_ids: each cycle is a new run
export const sessionOf = (msg) => `${msg.parent_run_id || msg.run_id || ""}#${msg.cycle_id ?? ""}`;
const sessionKey = (msg, b) => `${sessionOf(msg)}|${b}`;

export function businessId(msg) {
  const p = unwrap(msg.payload);
  return String(msg.business_event_id || p?.message_id || p?.messageId || p?.id || "") || null;
}
