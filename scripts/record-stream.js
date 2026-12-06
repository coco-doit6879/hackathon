// Record the official stream to disk, nothing else. Keep this running during the whole event.
//   node scripts/record-stream.js [--url wss://...] [--out data/official/stream.jsonl]
// Every message is appended as received (one JSON per line) with received_at. Reconnects with backoff.
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const URL = arg("url", "wss://hackathon.devcare.io.vn/api/v1/ws/tracks/6a9428db-8ce4-4d89-9fa0-645fe48c305c");
const OUT = arg("out", "data/official/stream.jsonl");
fs.mkdirSync(path.dirname(OUT), { recursive: true });

let attempt = 0, events = 0, lastSeq = null, gaps = 0;
function open() {
  const ws = new WebSocket(URL, { handshakeTimeout: 15_000 });
  ws.on("open", () => { attempt = 0; console.log(`${new Date().toISOString()} connected`); });
  ws.on("message", (data) => {
    const s = String(data);
    fs.appendFileSync(OUT, JSON.stringify({ received_at: new Date().toISOString(), raw: s }) + "\n");
    try {
      const m = JSON.parse(s);
      if (m.type === "event") {
        events++;
        if (lastSeq !== null && m.sequence_number > lastSeq + 1) { gaps += m.sequence_number - lastSeq - 1; console.log(`gap: ${lastSeq + 1}..${m.sequence_number - 1}`); }
        if (lastSeq === null || m.sequence_number > lastSeq) lastSeq = m.sequence_number;
        if (events % 100 === 0) console.log(`${new Date().toISOString()} events ${events} · seq ${lastSeq} · gaps ${gaps}`);
      } else console.log(`${new Date().toISOString()} ${m.type} ${m.code || m.message || ""}`);
    } catch { /* kept raw on disk */ }
  });
  ws.on("error", (e) => console.log(`error ${e.message}`));
  ws.on("close", (code) => {
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
    console.log(`${new Date().toISOString()} closed ${code}, retry in ${wait / 1000}s`);
    setTimeout(open, wait);
  });
}
open();
