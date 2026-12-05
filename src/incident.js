// Mass-incident detection (Track 3): many complaints about the same problem in a short window
// = one incident, not N separate tickets. Configured by `incident` in track.json.
//
// Spike rule, per group of topics:
//   count(last window) >= threshold  AND  count(last window) >= spike_ratio x average(previous windows)
// so a steady trickle of complaints does not fire, a sudden burst does.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ROOT } from "./config.js";
import { fold } from "./pipeline/preprocess.js";
import { llmEnabled, structured } from "./llm.js";

const FILE = path.join(ROOT, "data", "incidents.json");
let incidents = [];
try { incidents = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { incidents = []; }
const save = () => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(incidents, null, 2)); };

export const incidentStore = {
  all: (trackId) => incidents.filter((i) => i.track === trackId),
  get: (id) => incidents.find((i) => i.id === id),
  open: (trackId) => incidents.filter((i) => i.track === trackId && i.status !== "resolved"),
  update(inc) { Object.assign(incidentStore.get(inc.id), inc); save(); return inc; },
  clear(trackId) { incidents = incidents.filter((i) => i.track !== trackId); save(); },
};

const ts = (item) => Date.parse(item.input.created_at);
export const groupOf = (item, cfg) => cfg.groups.find((g) => g.topics.includes(item.analysis.topic));
// Positive comments ("ok rồi, cảm ơn"), spam, and rows with missing timestamps don't count towards a spike
const counts = (item) => item.analysis.sentiment !== "positive" && item.decision.action !== "ignore" && !item.input.timestamp_missing;

// Deduplicate by comment_id (when present) and count distinct authors so 1 spammer cannot trigger a mass incident
function dedupAndAuthors(list) {
  const seenIds = new Set();
  const deduped = [];
  for (const it of list) {
    const cid = it.input.comment_id;
    if (cid) { if (seenIds.has(cid)) continue; seenIds.add(cid); }
    deduped.push(it);
  }
  const authors = new Set(deduped.map((it, idx) => (it.input.author || "").trim().toLowerCase() || `anon#${it.id || idx}`));
  return { deduped, unique_authors: authors.size };
}

/** Pure: which groups are spiking at time `now`? `open` = incidents already open (not re-created). */
export function findSpikes(items, track, now, open = [], resolved = []) {
  const cfg = track.incident;
  if (!cfg) return [];
  const W = cfg.window_minutes * 60_000;
  const out = [];
  for (const g of cfg.groups) {
    if (open.some((i) => i.group === g.id)) continue;
    const since = Math.max(0, ...resolved.filter((i) => i.group === g.id).map((i) => Date.parse(i.resolved_at)));
    const rel = items.filter((i) => counts(i) && groupOf(i, cfg)?.id === g.id && ts(i) > since && ts(i) <= now);
    const { deduped: inWin, unique_authors } = dedupAndAuthors(rel.filter((i) => now - ts(i) < W));
    const prev = Array.from({ length: cfg.baseline_windows }, (_, k) =>
      rel.filter((i) => now - ts(i) >= (k + 1) * W && now - ts(i) < (k + 2) * W).length);
    const baseline = prev.reduce((a, b) => a + b, 0) / prev.length;
    const needed = Math.max(cfg.threshold, Math.ceil(cfg.spike_ratio * baseline));
    const minAuthors = Math.min(cfg.threshold, 3);
    if (inWin.length >= needed && unique_authors >= minAuthors) {
      out.push({
        group: g.id,
        label: g.label,
        topics: g.topics,
        window_count: inWin.length,
        unique_authors,
        baseline: Number(baseline.toFixed(2)),
        first_report_at: new Date(Math.min(...inWin.map(ts))).toISOString(),
        detected_at: new Date(now).toISOString(),
        item_ids: inWin.map((i) => i.id),
        signals: commonSignals(inWin, track),
        platforms: tally(inWin.map((i) => i.input.platform)),
      });
    }
  }
  return out;
}

/** Replay a whole dataset in time order - when would each incident have been raised? (CLI / eval) */
export function scanSpikes(items, track) {
  if (!track.incident) return [];
  const sorted = [...items].sort((a, b) => ts(a) - ts(b));
  const found = [];
  for (const it of sorted) found.push(...findSpikes(sorted, track, ts(it), found));
  return found.map((f) => ({ ...f, minutes_to_detect: Math.round((Date.parse(f.detected_at) - Date.parse(f.first_report_at)) / 60_000) }));
}

/** Live mode: create incidents for new spikes, attach new matching items to open ones. Returns changed incidents. */
export function syncIncidents(items, track, now = Date.now()) {
  if (!track.incident) return [];
  const cfg = track.incident;
  const open = incidentStore.open(track.id);
  const resolved = incidentStore.all(track.id).filter((i) => i.status === "resolved");
  const changed = [];
  for (const spike of findSpikes(items, track, now, open, resolved)) {
    const inc = {
      id: `INC-${String(incidents.length + 1).padStart(3, "0")}`,
      track: track.id,
      status: "detected",
      assignee: cfg.assignee,
      public_message: cfg.public_template,
      summary: "",
      ...spike,
    };
    incidents.push(inc);
    changed.push(inc);
  }
  // Late reports join the open incident of their group
  for (const inc of incidentStore.open(track.id)) {
    const since = Date.parse(inc.first_report_at);
    const more = items.filter((i) => counts(i) && groupOf(i, cfg)?.id === inc.group && ts(i) >= since && !inc.item_ids.includes(i.id));
    if (more.length) { inc.item_ids.push(...more.map((i) => i.id)); if (!changed.includes(inc)) changed.push(inc); }
  }
  if (changed.length) save();
  return changed;
}

/** 5-minute buckets over the last hour for an incident's topics - drawn as bars in the banner. */
export function timeline(items, track, group, now = Date.now(), buckets = 12, size = 5) {
  const g = track.incident.groups.find((x) => x.id === group);
  return Array.from({ length: buckets }, (_, k) => {
    const end = now - (buckets - 1 - k) * size * 60_000;
    return items.filter((i) => counts(i) && g.topics.includes(i.analysis.topic) && ts(i) <= end && ts(i) > end - size * 60_000).length;
  });
}

/** Claude writes the internal summary + a public status post; KB template when offline. */
export async function summarize(inc, items, track) {
  const texts = items.filter((i) => inc.item_ids.includes(i.id)).map((i) => `- [${i.input.platform}] ${i.pre.masked}`);
  const fallback = `${inc.window_count} báo cáo "${inc.label}" trong ${track.incident.window_minutes} phút (mức nền ${inc.baseline}/cửa sổ), gấp ${(inc.window_count / Math.max(inc.baseline, 0.1)).toFixed(0)} lần bình thường.`;
  if (!llmEnabled()) return { summary: fallback, public_message: inc.public_message };
  try {
    return await structured({
      schema: z.object({
        summary: z.string().describe("2-3 sentence internal summary in Vietnamese: what users report, affected platforms/devices, scale"),
        public_message: z.string().describe("public status post in Vietnamese for the fanpage and for replying to affected comments"),
      }),
      effort: "low",
      system: `You are the incident communications lead for "${track.brand.name}". Voice: ${track.brand.voice}\n` +
        `The public message must not guess the root cause, must not promise a fix time or compensation, and must point to official channels.\n` +
        `Base it on this approved template: ${track.incident.public_template}`,
      user: `Incident: ${inc.label}\nReports (${texts.length}):\n${texts.join("\n")}`,
    });
  } catch {
    return { summary: fallback, public_message: inc.public_message };
  }
}

export function personalize(msg, item, track) {
  const name = item.input.author ? ` ${item.input.author.split(" ").at(-1)}` : "";
  return [`Chào ${track.brand.pronoun || "bạn"}${name},`, msg, track.brand.signature].filter(Boolean).join(" ");
}

const STOP = new Set("toi minh ban la va cua co cho voi thi ma nay do de duoc nhung cac mot nhu o tai trong khi vi neu ad oi a nha nhe vay roi luon hoai gi sao ai bi khong".split(" "));
let brandWords = new Set();
function commonSignals(items, track) {
  brandWords = new Set(fold(track?.brand?.name || "").split(/\s+/));
  const df = new Map();
  for (const i of items) {
    const w = fold(i.pre.normalized).split(/[^a-z0-9]+/).filter((x) => x.length > 1 && !STOP.has(x));
    const grams = new Set([...w, ...w.slice(1).map((x, k) => `${w[k]} ${x}`)]);
    grams.forEach((g) => df.set(g, (df.get(g) || 0) + 1));
  }
  const min = Math.max(2, Math.ceil(items.length * 0.25));
  const top = [...df].filter(([g, n]) => n >= min && !brandWords.has(g)).sort((a, b) => b[1] - a[1]);
  // phrases first, then single words not already inside a chosen phrase
  const picked = top.filter(([g]) => g.includes(" ")).map(([g]) => g);
  for (const [g] of top) if (!g.includes(" ") && !picked.some((p) => p.split(" ").includes(g))) picked.push(g);
  return picked.slice(0, 6);
}

const tally = (arr) => arr.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {});
