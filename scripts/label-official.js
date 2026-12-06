// Build our own labeled dataset from the recorded official stream (no labels were provided).
//   node scripts/label-official.js [--in data/official] [--out datasets/official] [--train 0.7]
// Writes, in the organisers' table shapes:
//   Social_Messages.csv      every unique message seen on the stream
//   Social_Labels_Train.csv  our annotations for a seeded 70% of message_ids (rest = unlabeled test stream)
//   Social_Posts.csv         derived per post_id (platform, film_id, volume) - the stream carries no post text
//   Social_Profiles.csv      derived per social_user_id (activity, repetition) - used for spam / influence signals
//   _answer_key_test.csv     our annotations for the other 30%, for end-to-end checks only
//   _unlabeled_review.txt    texts no rule matched: review and extend RULES below
// Labels come from the annotation rules below, written by reading the stream; they are the annotation
// guideline, not the classifier (the classifier never sees these rules).
import fs from "node:fs";
import path from "node:path";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const IN = arg("in", "data/official"), OUT = arg("out", "datasets/official"), TRAIN = Number(arg("train", 0.7));
const fold = (s) => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");

// ---------- read every recorded event ----------
const events = [];
for (const f of fs.readdirSync(IN).filter((f) => f.endsWith(".jsonl"))) {
  for (const line of fs.readFileSync(path.join(IN, f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); const m = o.raw ? JSON.parse(o.raw) : o; if (m.type === "event" && m.payload?.message_id) events.push(m); } catch {}
  }
}
const byId = new Map();
for (const e of events.sort((a, b) => a.sequence_number - b.sequence_number)) if (!byId.has(e.payload.message_id)) byId.set(e.payload.message_id, e);
const msgs = [...byId.values()].map((e) => ({ ...e.payload, _seq: e.sequence_number }));

// ---------- annotation rules: [regex on folded text, topic, sentiment, priority] (first match wins) ----------
// priority: urgent = security / money taken twice / data leak; high = money taken without service, repeated
// failed contact, blocked after paying; medium = one-off errors, promo failures, wrong info; low = questions, praise, chat, spam
const R = [
  // spam
  [/nhan qua|click|viec nhe luong cao|bam theo doi|inbox ngay|example\.invalid|kiem tien|\.invalid\//, "spam", "neutral", "low"],
  // account security
  [/doi mat khau cua minh|thiet bi la dang nhap|nguoi la dang nhap|dung mat khau cua toi|lo gui otp|otp trong comment|bi hack|mat tai khoan/, "account_security", "negative", "urgent"],
  // billing / refund
  [/tru tien hai lan|thanh toan hai lan/, "billing_refund", "negative", "urgent"],
  [/tru tien .*chua kich hoat|tien da tru .*chua kich hoat/, "billing_refund", "negative", "high"],
  [/hoan tien|hoan phi|hoan lai|mua nham goi/, "billing_refund", "negative", "medium"],
  [/da tat duoc tu gia han|tim duoc cho tat gia han/, "billing_refund", "positive", "low"],
  [/tat gia han/, "billing_refund", "neutral", "low"],
  // plans & pricing
  [/gia goi .*cao|goi .*dat qua|gia .*cao the/, "plan_pricing", "negative", "low"],
  [/goi .*(bao nhieu tien|gia bn|gia bao nhieu|phi thang)|phi thang|goi thap nhat|can goi nao|goi free .*xem duoc|nang tu .* len|vi dien tu|thanh toan bang|bang gia/, "plan_pricing", "neutral", "low"],
  // promotions
  [/bao het han|ma .*khong (dung|ap dung) duoc|(^|\s)thu ma(\s|$)/, "promotion", "negative", "medium"],
  [/ma thu20|ma giam gia|khuyen mai|uu dai/, "promotion", "neutral", "low"],
  // playback / technical
  [/het loi v502|xem duoc .* roi, cam on|phat lai sau loi .* xem duoc/, "playback_error", "positive", "low"],
  [/e103 .*mua goi|bao e103/, "playback_error", "negative", "high"],
  [/v502|lag|hinh bi dung|xoay vong|tap moi mo khong duoc|(khong|ko) thay nut phat|khong phat duoc|giat/, "playback_error", "negative", "medium"],
  // customer service
  [/that vong vi da lien he|chua duoc phan hoi|chang ai tra loi|khong ai tra loi|phan hoi lau/, "customer_service", "negative", "high"],
  // copyright
  [/ban quyen|xin quyen chieu|clip trai phep|su dung .*trai phep/, "copyright", "neutral", "medium"],
  // spoilers
  [/lo ket thuc|dung ke het doan cuoi|dung spoil|spoil/, "spoiler", "negative", "medium"],
  // schedule
  [/dang thong tin sai|bai cu ghi .* lich moi|bai nay bao .* ma app ghi/, "schedule_release", "negative", "medium"],
  [/lich dung la .* hay/, "schedule_release", "neutral", "medium"],
  [/chua thay tap \d+/, "schedule_release", "neutral", "low"],
  [/lich phat|lich chieu|khi nao .*mo xem|duoc mo xem vao luc nao|tap moi ra|tap tiep theo chieu|bao gio co phan|tap \d+ (dau|hom nay khong thay)|lich dau/, "schedule_release", "neutral", "low"],
  // content info & requests
  [/phu de|thuyet minh|long tieng|them phim|the loai|dai bao (nhieu phut|lau)/, "content_request", "neutral", "low"],
  // content feedback
  [/hut hang|doan ket .*(do|chan)/, "content_feedback", "negative", "low"],
  [/hay qua|hay vai|nhac phim dep|dien rat tot|5 sao|rat thich anh sang|nghe lai may lan|plot twist|dinh that|^(😍)+$/u, "content_feedback", "positive", "low"],
  [/minh nghi nhan vat|nhan vat cuoi cung/, "content_feedback", "neutral", "low"],
  // chit-chat / off-topic
  [/co mua khong|an trua|chao ca nha|diem danh/, "off_topic", "neutral", "low"],
  // context-free follow-ups: topic comes from the thread, flagged ambiguous
  [/^(cai do thi sao nhi|vay con cai kia thi the nao a)\??$/, "__context__", "neutral", "low"],
];
const PREFIX = /^(@lumaplay|ad oi,?|ad xem giup minh voi\.?|cho minh gop mot y nhe\.?)\s*/;

function annotate(m, all) {
  const t = fold(m.content).replace(PREFIX, "").replace(/[!?]{2,}/g, (x) => x[0]).trim();
  for (const [re, topic, sentiment, priority] of R) {
    if (!re.test(t)) continue;
    if (topic !== "__context__") return { topic, sentiment, priority, is_spam: topic === "spam", is_ambiguous: false };
    // follow-up: inherit the topic of the message it replies to (if we can resolve it), still ambiguous
    const parent = m.parent_message_id && all.get(m.parent_message_id);
    const p = parent ? annotate(parent, all) : null;
    const hist = m.conversation_history ? annotate({ content: String(m.conversation_history).replace(/^Trước đó:\s*/i, "") }, all) : null;
    const base = (p && p.topic !== "unknown" && p) || (hist && hist.topic !== "unknown" && hist) || null;
    return { topic: base?.topic || "off_topic", sentiment: "neutral", priority: "low", is_spam: false, is_ambiguous: true };
  }
  return { topic: "unknown" };
}

const all = new Map(msgs.map((m) => [m.message_id, m]));
const labeled = msgs.map((m) => ({ m, l: annotate(m, all) }));
const unknown = labeled.filter((x) => x.l.topic === "unknown");

// ---------- seeded split by message_id ----------
const h = (s) => { let x = 2166136261; for (const c of s) x = Math.imul(x ^ c.charCodeAt(0), 16777619) >>> 0; return x / 4294967296; };
const known = labeled.filter((x) => x.l.topic !== "unknown");
const train = known.filter((x) => h(x.m.message_id) < TRAIN), test = known.filter((x) => h(x.m.message_id) >= TRAIN);

// ---------- derived lookup tables ----------
const posts = new Map(), users = new Map();
for (const m of msgs) {
  const p = posts.get(m.post_id) || { post_id: m.post_id, platform: m.platform, film_id: m.film_id, comment_count: 0, first_comment_at: m.created_at };
  p.comment_count++; posts.set(m.post_id, p);
  const u = users.get(m.social_user_id) || { social_user_id: m.social_user_id, platforms: new Set(), message_count: 0, texts: new Map(), likes: 0 };
  u.platforms.add(m.platform); u.message_count++; u.likes += Number(m.likes_count || 0);
  const k = fold(m.content); u.texts.set(k, (u.texts.get(k) || 0) + 1); users.set(m.social_user_id, u);
}
const profiles = [...users.values()].map((u) => ({
  social_user_id: u.social_user_id, platforms: [...u.platforms].join("|"), message_count: u.message_count,
  distinct_texts: u.texts.size, max_repeat: Math.max(...u.texts.values()), avg_likes: Math.round(u.likes / u.message_count),
}));

// ---------- write ----------
const csv = (rows, cols) => "﻿" + [cols.join(","), ...rows.map((r) => cols.map((c) => { const v = r[c]; const s = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(","))].join("\n") + "\n";
fs.mkdirSync(OUT, { recursive: true });
const MCOLS = ["message_id", "post_id", "platform", "social_user_id", "film_id", "parent_message_id", "conversation_id", "content", "created_at", "likes_count", "message_type", "conversation_history", "ingest_batch_id"];
const LCOLS = ["message_id", "topic", "sentiment", "priority", "is_spam", "is_ambiguous"];
fs.writeFileSync(path.join(OUT, "Social_Messages.csv"), csv(msgs, MCOLS));
fs.writeFileSync(path.join(OUT, "Social_Labels_Train.csv"), csv(train.map((x) => ({ message_id: x.m.message_id, ...x.l })), LCOLS));
fs.writeFileSync(path.join(OUT, "_answer_key_test.csv"), csv(test.map((x) => ({ message_id: x.m.message_id, ...x.l })), LCOLS));
fs.writeFileSync(path.join(OUT, "Social_Posts.csv"), csv([...posts.values()], ["post_id", "platform", "film_id", "comment_count", "first_comment_at"]));
fs.writeFileSync(path.join(OUT, "Social_Profiles.csv"), csv(profiles, ["social_user_id", "platforms", "message_count", "distinct_texts", "max_repeat", "avg_likes"]));
fs.writeFileSync(path.join(OUT, "_unlabeled_review.txt"), [...new Set(unknown.map((x) => x.m.content))].join("\n") + "\n");

const dist = (k) => Object.entries(known.reduce((a, x) => ((a[x.l[k]] = (a[x.l[k]] || 0) + 1), a), {})).sort((a, b) => b[1] - a[1]).map(([a, b]) => `${a} ${b}`).join(" · ");
console.log(`${events.length} events → ${msgs.length} unique messages · labeled ${known.length} (train ${train.length} / test ${test.length}) · no rule matched: ${unknown.length}`);
console.log(`topic: ${dist("topic")}\nsentiment: ${dist("sentiment")}\npriority: ${dist("priority")}\nambiguous: ${known.filter((x) => x.l.is_ambiguous).length}`);
if (unknown.length) console.log(`\nno rule matched (see ${OUT}/_unlabeled_review.txt):\n` + [...new Set(unknown.map((x) => x.m.content))].slice(0, 30).map((t) => `  ${t}`).join("\n"));
