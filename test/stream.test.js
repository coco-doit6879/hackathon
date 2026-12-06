// WebSocket consumer rules from the organisers' guide: persist on receipt, idempotent per
// business_event_id / message_id, keep retry rows, detect sequence gaps, resume after restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StreamClient, businessId } from "../src/stream.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "stream-test-"));
const ev = (seq, id, extra = {}) => JSON.stringify({ type: "event", run_id: "r1", sequence_number: seq, event_id: `e${seq}`, business_event_id: id, payload: { message_id: id, content: `msg ${id}` }, ...extra });

test("each business message is analysed exactly once; duplicates and retries are counted", () => {
  const dir = tmp(), got = [];
  const c = new StreamClient({ dir, onMessage: (p) => got.push(p.message_id), log: () => {} });
  c.handle(ev(1, "MSG1"));
  c.handle(ev(1, "MSG1"));                       // same event delivered twice
  c.handle(ev(2, "MSG1", { event_id: "e2-retry" })); // retry: new event_id, same business id
  c.handle(ev(3, "MSG2"));
  assert.deepEqual(got, ["MSG1", "MSG2"]);
  assert.equal(c.status.duplicates, 1);
  assert.equal(c.status.retries, 1);
});

test("every received event is persisted before processing, retries included", () => {
  const dir = tmp();
  const c = new StreamClient({ dir, onMessage: () => { throw new Error("handler crash"); }, log: () => {} });
  c.handle(ev(1, "MSG1"));
  c.handle(ev(2, "MSG1", { event_id: "e2-retry" }));
  const lines = fs.readFileSync(path.join(dir, "raw.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 2, "a crashing handler does not lose the raw event");
  assert.ok(JSON.parse(lines[0]).received_at);
});

test("sequence gaps are detected per run", () => {
  const c = new StreamClient({ dir: tmp(), onMessage: () => {}, log: () => {} });
  c.handle(ev(1, "A")); c.handle(ev(2, "B")); c.handle(ev(6, "C"));
  assert.equal(c.status.gaps, 3);
  assert.deepEqual(c.status.missing[0], { run_id: "r1", from: 3, to: 5 });
});

test("after a restart, events already on disk are not analysed again (no replay on reconnect)", () => {
  const dir = tmp(), got = [];
  new StreamClient({ dir, onMessage: () => {}, log: () => {} }).handle(ev(1, "MSG1"));
  const again = new StreamClient({ dir, onMessage: (p) => got.push(p.message_id), log: () => {} });
  again.handle(ev(1, "MSG1"));
  again.handle(ev(2, "MSG2"));
  assert.deepEqual(got, ["MSG2"]);
});

test("control messages are not treated as data", () => {
  const got = [];
  const c = new StreamClient({ dir: tmp(), onMessage: (p) => got.push(p), log: () => {} });
  c.handle(JSON.stringify({ type: "connection_established", track_id: "t" }));
  c.handle(JSON.stringify({ type: "error", code: "READ_ONLY_STREAM", message: "read-only" }));
  c.handle("not json");
  assert.equal(got.length, 0);
  assert.match(c.status.last_error, /READ_ONLY_STREAM/);
});

test("business id falls back to payload.message_id", () => {
  assert.equal(businessId({ payload: { message_id: "MSG9" } }), "MSG9");
  assert.equal(businessId({ business_event_id: "B1", payload: { message_id: "MSG9" } }), "B1");
});
