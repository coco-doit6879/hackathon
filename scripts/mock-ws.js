// Local stand-in for the organisers' WebSocket (same message shapes), replaying Social_Messages.
//   node scripts/mock-ws.js [--port 8090] [--rate 2] [--delay 3] [--data datasets/synthetic] [--drop 0.01] [--limit N]
// Connect to ws://localhost:8090/api/v1/ws/tracks/local-test
// - sends connection_established on connect, then waits --delay seconds ("organiser starts the track")
// - one shared stream for all clients (stream_mode shared_track), events in created_at order
// - retry rows in the data are re-sent with a new event_id and the same business_event_id
// - --drop skips a fraction of sequence numbers, to exercise gap detection
// - any message from a client gets {type:"error", code:"READ_ONLY_STREAM"}
import { WebSocketServer } from "ws";
import crypto from "node:crypto";
import { readTable } from "../src/dataset.js";
import path from "node:path";
import fs from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg("port", 8090)), RATE = Number(arg("rate", 2)), DELAY = Number(arg("delay", 3)), DROP = Number(arg("drop", 0.01));
const DATA = arg("data", "datasets/synthetic");
const file = fs.readdirSync(DATA).find((f) => /social_messages\.(csv|xlsx|json)$/i.test(f));
let rows = await readTable(path.join(DATA, file));
rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
if (arg("limit")) rows = rows.slice(0, Number(arg("limit")));

const wss = new WebSocketServer({ port: PORT });
const runId = `run_${Date.now().toString(36)}`;
let seq = 0, i = 0, started = false;
const broadcast = (msg) => { const s = JSON.stringify(msg); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };

wss.on("connection", (ws, req) => {
  const trackId = req.url.split("/").pop();
  ws.send(JSON.stringify({ type: "connection_established", track_id: trackId, track_code: "track_1", environment: "LOCAL_MOCK", authentication: "none", stream_mode: "shared_track", message: "Connected. Wait for the organizer to start this track. No API key or ACK required." }));
  ws.on("message", () => ws.send(JSON.stringify({ type: "error", code: "READ_ONLY_STREAM", message: "This stream is read-only." })));
  if (!started) { started = true; setTimeout(tick, DELAY * 1000); console.log(`client connected → streaming ${rows.length} rows at ${RATE}/s in ${DELAY}s (run ${runId})`); }
});

function tick() {
  if (i >= rows.length) { console.log("stream finished"); broadcast({ type: "run_completed", run_id: runId, total_events: seq }); return; }
  const row = rows[i++];
  seq++;
  if (Math.random() < DROP) { console.log(`(dropped seq ${seq} to simulate a gap)`); return setTimeout(tick, 1000 / RATE); }
  const { is_retry, ...payload } = row;
  broadcast({
    type: "event", run_id: runId, sequence_number: seq, event_id: crypto.randomUUID(),
    business_event_id: payload.message_id, event_time: new Date().toISOString(), payload,
  });
  if (seq % 50 === 0) console.log(`sent ${seq}`);
  setTimeout(tick, 1000 / RATE);
}
console.log(`mock WebSocket on ws://localhost:${PORT}/api/v1/ws/tracks/local-test`);
