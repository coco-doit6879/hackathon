// Tiny JSON-file store for the review queue + audit log. Good enough for a demo; swap for a DB later.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.js";

const DIR = path.join(ROOT, "data");
fs.mkdirSync(DIR, { recursive: true });
const FILE = path.join(DIR, "queue.json");
const AUDIT = path.join(DIR, "audit.jsonl");

let items = [];
try { items = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { items = []; }

const save = () => fs.writeFileSync(FILE, JSON.stringify(items, null, 2));

export const store = {
  all: (track) => items.filter((i) => !track || i.track === track),
  get: (id) => items.find((i) => i.id === id),
  upsert(item) {
    const i = items.findIndex((x) => x.id === item.id);
    if (i >= 0) items[i] = item; else items.unshift(item);
    save();
    return item;
  },
  clear(track) { items = items.filter((i) => track && i.track !== track); save(); },
  audit(event) { fs.appendFileSync(AUDIT, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n"); },
};

export function stats(list) {
  const count = (key) => list.reduce((m, i) => ((m[key(i)] = (m[key(i)] || 0) + 1), m), {});
  const withExp = list.filter((i) => i.input.expected);
  const acc = (f) => {
    const l = withExp.filter((i) => i.input.expected[f]);
    return l.length ? Number((l.filter((i) => i.input.expected[f] === i.analysis[f]).length / l.length).toFixed(2)) : null;
  };
  const avgMs = list.length ? Math.round(list.reduce((s, i) => s + i.trace.reduce((a, t) => a + t.ms, 0), 0) / list.length) : 0;
  return {
    total: list.length,
    by_action: count((i) => i.decision.action),
    by_status: count((i) => i.status),
    by_sentiment: count((i) => i.analysis.sentiment),
    by_topic: count((i) => i.analysis.topic),
    by_urgency: count((i) => i.analysis.urgency),
    automation_rate: list.length ? Number((list.filter((i) => i.decision.action === "auto_post").length / list.length).toFixed(2)) : 0,
    avg_latency_ms: avgMs,
    accuracy: withExp.length ? { topic: acc("topic"), sentiment: acc("sentiment"), n: withExp.length } : null,
  };
}
