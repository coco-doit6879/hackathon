// WebSocket client for Track 1 — Social Intelligence (read-only stream).
// Saves every incoming event immediately to data/ws-events.jsonl and queues it for async processing.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.js";
import { loadProfiles, lookupProfile } from "./profiles.js";

const DEFAULT_WS_URL = "wss://hackathon.devcare.io.vn/api/v1/ws/tracks/6a9428db-8ce4-4d89-9fa0-645fe48c305c";
const EVENTS_LOG = path.join(ROOT, "data", "ws-events.jsonl");

const state = {
  url: process.env.WS_TRACK_URL || DEFAULT_WS_URL,
  status: "disconnected", // disconnected | connecting | connected
  track_code: null,
  environment: null,
  events_received: 0,
  queued: 0,
  last_event_at: null,
  last_error: null,
  reconnect_attempts: 0,
};

const seenMessageIds = new Set();
const queue = [];
let draining = false;
let onEventHandler = null;
let socket = null;
let reconnectTimer = null;

function appendEventLog(record) {
  fs.mkdirSync(path.dirname(EVENTS_LOG), { recursive: true });
  fs.appendFileSync(EVENTS_LOG, JSON.stringify(record) + "\n", "utf8");
}

function normalizeWsPayload(msg) {
  const p = msg.payload && typeof msg.payload === "object" ? msg.payload : {};
  const messageId = msg.business_event_id || p.message_id || p.id || msg.event_id;
  const socialUserId = p.social_user_id ?? p.user_id ?? null;
  const profile = lookupProfile(socialUserId);
  return {
    id: messageId,
    message_id: messageId,
    event_id: msg.event_id,
    business_event_id: msg.business_event_id || null,
    run_id: msg.run_id || null,
    sequence_number: msg.sequence_number ?? null,
    text: p.text ?? p.content ?? p.message ?? p.body ?? "",
    author: p.author ?? p.user_name ?? p.sender_name ?? profile?.display_alias ?? socialUserId ?? "",
    profile,
    platform: (p.platform ?? p.source ?? profile?.platform ?? "facebook").toLowerCase(),
    post_context: p.post_context ?? p.post_title ?? p.post_id ?? "",
    thread_id: p.thread_id ?? p.post_id ?? null,
    comment_id: p.comment_id ?? messageId,
    created_at: msg.event_time || p.created_at || new Date().toISOString(),
  };
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const msg = queue.shift();
      state.queued = queue.length;
      if (!onEventHandler) continue;
      const item = normalizeWsPayload(msg);
      // Idempotency: skip duplicate business_event_id/message_id for side-effecting pipeline
      if (item.message_id && seenMessageIds.has(item.message_id)) {
        continue;
      }
      if (item.message_id) seenMessageIds.add(item.message_id);
      try {
        await onEventHandler(item, msg);
      } catch (err) {
        console.error("[ws-client] Error processing queued event:", err.message);
      }
    }
  } finally {
    draining = false;
  }
}

export function startWsClient(handler) {
  onEventHandler = handler;
  loadProfiles().catch(() => {});
  if (process.env.WS_ENABLED === "false") {
    state.status = "disabled";
    return;
  }
  connect();
}

function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  state.status = "connecting";
  try {
    socket = new WebSocket(state.url);
  } catch (err) {
    state.status = "disconnected";
    state.last_error = err.message;
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    state.reconnect_attempts = 0;
    state.last_error = null;
    console.log(`[ws-client] Connected to ${state.url}`);
  };

  socket.onmessage = ({ data }) => {
    let msg;
    try {
      msg = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return;
    }

    if (msg.type === "connection_established") {
      state.status = "connected";
      state.track_code = msg.track_code || null;
      state.environment = msg.environment || null;
      console.log(`[ws-client] Ready: track=${state.track_code}, env=${state.environment}`);
    } else if (msg.type === "event") {
      state.events_received++;
      state.last_event_at = new Date().toISOString();
      // Save raw event immediately before queuing
      appendEventLog({
        type: msg.type,
        run_id: msg.run_id ?? null,
        sequence_number: msg.sequence_number ?? null,
        event_id: msg.event_id ?? null,
        business_event_id: msg.business_event_id ?? null,
        event_time: msg.event_time ?? null,
        payload: msg.payload ?? null,
        received_at: state.last_event_at,
      });
      queue.push(msg);
      state.queued = queue.length;
      drainQueue();
    } else if (msg.type === "error") {
      state.last_error = `${msg.code || "ERROR"}: ${msg.message || ""}`;
      console.error("[ws-client] Stream error:", state.last_error);
    }
  };

  socket.onerror = () => {
    state.last_error = "WebSocket connection error";
  };

  socket.onclose = ({ code }) => {
    state.status = "disconnected";
    console.log(`[ws-client] Closed (code=${code}). Scheduling reconnect...`);
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(1000 * 2 ** state.reconnect_attempts, 30_000);
  state.reconnect_attempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

export function wsStatus() {
  return { ...state };
}
