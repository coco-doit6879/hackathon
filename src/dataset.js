// Load the organisers' tables (Social_Messages, Social_Posts, Social_Labels_Train, Social_Profiles)
// from a folder of .csv / .xlsx / .json files and join them into pipeline items.
// Column names are matched loosely so the real files can replace datasets/synthetic as-is.
import fs from "node:fs";
import path from "node:path";
import readXlsxFile, { readSheet } from "read-excel-file/node";
import { parseCsv } from "./ingest.js";
import { fold } from "./pipeline/preprocess.js";
import { groundSchedule } from "./knowledge.js";

const key = (h) => fold(String(h ?? "")).replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/** Read one table file into an array of objects with normalised (snake_case, no diacritics) keys. */
export async function readTable(file) {
  const ext = path.extname(file).toLowerCase();
  let rows;
  if (ext === ".xlsx") rows = await readSheet(fs.readFileSync(file));
  else if (ext === ".json") {
    const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    const list = Array.isArray(data) ? data : data.items || data.data || data.rows || [];
    return list.map((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [key(k), v])));
  } else rows = parseCsv(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  const [head, ...rest] = rows.filter((r) => r.some((c) => c !== null && c !== undefined && String(c).trim() !== ""));
  const cols = head.map(key);
  return rest.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] instanceof Date ? r[i].toISOString() : r[i] ?? ""])));
}

/** Find a table file in dir by a loose name match ("Social_Messages.xlsx", "social messages.csv", ...). */
function findTable(dir, name) {
  if (!fs.existsSync(dir)) return null;
  const want = key(name);
  const files = fs.readdirSync(dir).filter((f) => /\.(csv|xlsx|json)$/i.test(f) && !f.startsWith("_"));
  return files.map((f) => path.join(dir, f)).find((f) => key(path.basename(f, path.extname(f))).includes(want)) || null;
}

// "2026-10-01 01:14:30" (no zone) is Vietnam local time
export function parseTime(v) {
  if (v === undefined || v === null || v === "") return undefined;
  if (v instanceof Date) return v.toISOString();
  const s = String(v).trim();
  const d = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s) ? new Date(s.replace(" ", "T") + "+07:00") : new Date(s);
  return isNaN(d) ? undefined : d.toISOString();
}

const first = (o, names) => { for (const n of names) if (o[n] !== undefined && o[n] !== "") return o[n]; return undefined; };
const bool = (v) => v === true || /^(true|1|yes|có|co|x)$/i.test(String(v ?? "").trim());

const F = {
  id: ["message_id", "msg_id", "comment_id", "id", "business_event_id"],
  text: ["content", "message_text", "text", "message", "comment", "body", "noi_dung", "binh_luan"],
  post: ["post_id", "postid", "bai_viet_id"],
  author: ["social_user_id", "profile_id", "user_id", "author_id", "account_id", "sender_id"],
  time: ["created_at", "event_time", "timestamp", "time", "created_time", "thoi_gian"],
  platform: ["platform", "source", "channel", "kenh", "nen_tang"],
  parent: ["parent_message_id", "parent_id", "reply_to", "thread_id"],
  topic: ["topic", "label_topic", "chu_de", "category", "main_topic"],
  sentiment: ["sentiment", "label_sentiment", "cam_xuc"],
  priority: ["priority", "label_priority", "uu_tien", "urgency", "muc_uu_tien"],
  spam: ["is_spam", "spam", "la_spam"],
  ambiguous: ["is_ambiguous", "ambiguous", "mo_ho"],
};

/** Turn one raw message row (table row or WebSocket payload) into a pipeline item. */
export function toItem(m, ctx = {}) {
  const posts = ctx.posts || new Map(), profiles = ctx.profiles || new Map(), labels = ctx.labels || new Map();
  const id = String(first(m, F.id) ?? "");
  const post = posts.get(String(first(m, F.post) ?? ""));
  const prof = profiles.get(String(first(m, F.author) ?? ""));
  const lab = labels.get(id);
  const film = (ctx.films || new Map()).get(String(first(m, ["film_id", "movie_id", "content_id"]) ?? post?.film_id ?? ""));
  const created = parseTime(first(m, F.time));
  const profAt = prof && parseTime(prof.profile_created_at);
  return {
    message_id: id,
    text: String(first(m, F.text) ?? ""),
    author: prof?.display_alias || prof?.display_name || prof?.name || String(first(m, F.author) ?? ""),
    platform: String(first(m, F.platform) || post?.platform || "facebook").toLowerCase(),
    created_at: created,
    post_id: first(m, F.post),
    post_context: post ? String(first(post, ["content", "post_content", "text", "caption", "title", "noi_dung"]) ?? "") : "",
    film: film ? { film_id: film.film_id, title: film.title, access_tier: film.access_tier, genre: film.genre, content_type: film.content_type } : undefined,
    film_context: filmContext(film, created),
    grounding: groundSchedule({ text: String(first(m, F.text) ?? ""), film_id: film?.film_id, created_at: created }, ctx.films || new Map()) || undefined,
    parent_message_id: first(m, F.parent) || undefined,
    like_count: Number(first(m, ["likes_count", "like_count", "likes", "reactions", "reaction_count"]) || 0),
    film_id: first(m, ["film_id", "movie_id", "content_id"]) || undefined,
    message_type: first(m, ["message_type", "type"]) || undefined,
    conversation_history: first(m, ["conversation_history", "history", "context"]) || undefined,
    is_replay: bool(m.is_replay),
    is_retry: bool(m.is_retry),
    profile: prof ? {
      id: String(first(prof, F.author) ?? ""),
      account_type: first(prof, ["account_type", "type", "loai_tai_khoan", "role"]) || "",
      followers: Number(first(prof, ["follower_count", "followers", "so_nguoi_theo_doi"]) || 0),
      verified: bool(first(prof, ["is_verified", "verified"])),
      plan: first(prof, ["subscription_plan", "plan", "goi"]) || "",
      account_age_days: Number(first(prof, ["account_age_days", "age_days"]) || 0) || (profAt && created ? Math.max(0, Math.floor((Date.parse(created) - Date.parse(profAt)) / 864e5)) : undefined),
      followers_known: first(prof, ["follower_count", "followers", "so_nguoi_theo_doi"]) !== undefined,
      is_brand: bool(prof.is_brand_account),
      moderation_note: prof.moderation_note && prof.moderation_note !== "null" ? String(prof.moderation_note) : "",
      message_count: Number(first(prof, ["message_count"]) || 0) || undefined,
      max_repeat: Number(first(prof, ["max_repeat"]) || 0) || undefined,
    } : undefined,
    expected: lab ? {
      topic: first(lab, F.topic), sentiment: first(lab, F.sentiment) && String(first(lab, F.sentiment)).toLowerCase(),
      priority: first(lab, F.priority) && String(first(lab, F.priority)).toLowerCase(),
      is_spam: first(lab, F.spam) !== undefined ? bool(first(lab, F.spam)) : undefined,
      is_ambiguous: first(lab, F.ambiguous) !== undefined ? bool(first(lab, F.ambiguous)) : undefined,
    } : undefined,
  };
}

// ---------- organisers' reference packages (datasets/btc: Users + Films workbooks, all sheets) ----------
const tableRows = (data) => {
  const [head, ...rest] = data.filter((r) => r.some((c) => c !== null && c !== undefined && String(c).trim() !== ""));
  const cols = (head || []).map(key);
  return rest.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] instanceof Date ? r[i].toISOString() : r[i] ?? ""])));
};
/** Every sheet of every workbook in dir, keyed by snake_case sheet name ("social_profiles", "films", ...). */
export async function loadReference(dir = process.env.REFERENCE_DIR || "datasets/btc") {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((f) => /\.xlsx$/i.test(f))) {
    for (const s of await readXlsxFile(fs.readFileSync(path.join(dir, f)))) {
      const k = key(s.sheet);
      if (/readme|data_dictionary|dataset_profile|join_guide/.test(k)) continue;
      out[k] = [...(out[k] || []), ...tableRows(s.data)];
    }
  }
  return out;
}

/** Film id -> { title, genre, access_tier, episodes, schedule } for the LLM prompt and the dashboard. */
function filmIndex(ref) {
  const films = new Map();
  for (const f of ref.films || []) films.set(String(f.film_id), { film_id: String(f.film_id), title: f.title, content_type: f.content_type, genre: [f.genre, f.subgenre].filter(Boolean).join(" / "), access_tier: f.access_tier, status: f.status, release_at: f.release_at, episodes: [], schedule: [] });
  for (const e of ref.episodes || []) films.get(String(e.film_id))?.episodes.push(e);
  for (const s of ref.schedule_history || []) films.get(String(s.film_id))?.schedule.push(s);
  return films;
}

const vnTime = (v) => (v ? Date.parse(String(v).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? "" : "+07:00")) : NaN);

/** Short Vietnamese description of a film as of `at`, using only the schedule rows still valid then. */
export function filmContext(film, at) {
  if (!film) return "";
  const now = at ? Date.parse(at) : Date.now();
  const live = film.schedule.filter((s) => vnTime(s.valid_from) <= now && !(vnTime(s.valid_to) <= now));
  const next = live.filter((s) => vnTime(s.scheduled_release_at) > now).sort((a, b) => vnTime(a.scheduled_release_at) - vnTime(b.scheduled_release_at))[0];
  const changed = film.schedule.filter((s) => s.valid_to && vnTime(s.valid_to) <= now).length;
  const out = film.episodes.filter((e) => vnTime(e.available_from) <= now).length;
  return `Phim "${film.title}" (${film.content_type === "series" ? "phim bộ" : "phim lẻ"}, ${film.genre}, gói ${film.access_tier}, ${film.status})` +
    (film.episodes.length ? `; đã phát ${out}/${film.episodes.length} tập` : "") +
    (next ? `; tập kế tiếp ${next.episode_id} theo lịch hiện hành: ${next.scheduled_release_at}` : "") +
    (changed ? `; lịch đã từng thay đổi ${changed} lần` : "");
}

/** Load a dataset folder. Returns { items, posts, profiles, labels, films, files }. */
export async function loadDataset(dir) {
  const files = Object.fromEntries(["Social_Messages", "Social_Posts", "Social_Labels_Train", "Social_Profiles"].map((n) => [n, findTable(dir, n)]));
  if (!files.Social_Messages) throw new Error(`Không tìm thấy Social_Messages trong ${dir}`);
  const load = async (n) => (files[n] ? readTable(files[n]) : []);
  const [msgs, postRows, labelRows, profRows] = await Promise.all(["Social_Messages", "Social_Posts", "Social_Labels_Train", "Social_Profiles"].map(load));
  const index = (rows, names) => new Map(rows.map((r) => [String(first(r, names) ?? ""), r]));
  const ref = await loadReference();
  // organiser profiles (profile_created_at, is_brand_account, moderation_note) merged under our derived activity stats
  const profiles = index(profRows, F.author);
  for (const r of ref.social_profiles || []) { const id = String(r.social_user_id); profiles.set(id, { ...r, ...(profiles.get(id) || {}) }); }
  const reference = Object.fromEntries(Object.entries(ref).map(([k, v]) => [k, v.length]));
  const ctx = { posts: index(postRows, F.post), profiles, labels: index(labelRows, F.id), films: filmIndex(ref), reference };
  const items = msgs.map((m) => toItem(m, ctx)).filter((it) => it.message_id && it.text);
  return { items, ...ctx, files };
}

/** Template key: the same comment modulo greeting prefix, diacritics, case, punctuation and stretched letters. */
export function templateKey(text) {
  return fold(text)
    .replace(/^(@\w+|ad oi,?|ad xem giup minh voi\.?|cho minh gop mot y nhe\.?)\s*/g, "")
    .replace(/(.)\1{2,}/g, "$1")
    .replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Deterministic stratified split of the labeled items into `tune` (training / few-shot pool) and `holdout` (evaluation only).
 * group="template" (default) keeps every variant of the same comment on one side, so the score measures
 * generalisation to unseen wordings instead of memorised duplicates. Retry rows are collapsed first.
 */
export function splitLabeled(items, { holdout = 0.2, by = "topic", seed = 7, group = "template" } = {}) {
  const uniq = [...new Map(items.filter((i) => i.expected?.topic).map((i) => [i.message_id, i])).values()];
  const keyOf = (it) => (group === "template" ? templateKey(it.text) : it.message_id);
  const bundles = new Map();
  for (const it of uniq) { const k = keyOf(it); bundles.set(k, [...(bundles.get(k) || []), it]); }
  const strata = new Map();
  for (const [k, list] of bundles) { const g = list[0].expected[by]; strata.set(g, [...(strata.get(g) || []), [k, list]]); }
  const h = (s) => { let x = (2166136261 ^ seed) >>> 0; for (const c of s) x = Math.imul(x ^ c.charCodeAt(0), 16777619) >>> 0; return x; };
  const tune = [], test = [];
  for (const list of strata.values()) {
    const sorted = [...list].sort((a, b) => h(a[0]) - h(b[0]));
    const total = sorted.reduce((n, [, l]) => n + l.length, 0);
    let taken = 0;
    for (const [, l] of sorted) {
      // a label with a single wording stays in tuning (nothing to learn from otherwise)
      if (sorted.length > 1 && taken < total * holdout) { test.push(...l); taken += l.length; } else tune.push(...l);
    }
  }
  return { tune, holdout: test };
}
