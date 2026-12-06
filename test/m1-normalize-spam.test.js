// M1: normalisation keeps the meaning and lists every change; spam / duplicate detection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize, SpamTracker } from "../src/analyze.js";
import { templateKey } from "../src/dataset.js";

test("teencode and emoji are expanded, each change is listed", () => {
  const n = normalize("ko xem dc phim j z mk 😡😡");
  assert.equal(n.normalized, "không xem được phim gì vậy mình [tức giận]");
  for (const c of ["ko → không", "dc → được", "mk → mình", "😡 → [tức giận]"]) assert.ok(n.changes.includes(c), c);
});

test("original text is never modified, only the normalised copy", () => {
  const raw = "Co ma giam gia nao hong admin oiiii 😍";
  const n = normalize(raw);
  assert.equal(n.pre.original, raw);
  assert.notEqual(n.normalized, raw);
  assert.ok(n.changes.includes("rút gọn ký tự kéo dài"));
  assert.ok(n.no_diacritics, "missing diacritics is detected");
});

test("sarcasm emoji keeps a hint instead of being dropped", () => {
  assert.match(normalize("dịch vụ tuyệt vời ghê 🙂").normalized, /mỉa mai/);
});

test("personal data is masked in the normalised text", () => {
  const n = normalize("Mình bị trừ tiền 2 lần, sđt 0912345678 email a@b.com");
  assert.doesNotMatch(n.normalized, /0912345678|a@b\.com/);
  assert.deepEqual([...n.pre.pii].sort(), ["email", "phone"]);
});

test("the same comment from 3 accounts within 60 minutes is a duplicate wave", () => {
  const s = new SpamTracker();
  const at = (m) => new Date(Date.UTC(2026, 9, 1, 10, m)).toISOString();
  const text = "Nhận quà liền tay 🎁 inbox ngay ngay ngay!!!";
  assert.equal(s.check({ message_id: "a", text, author: "u1", created_at: at(0) }).duplicate, false);
  assert.equal(s.check({ message_id: "b", text, author: "u2", created_at: at(5) }).duplicate, false);
  assert.equal(s.check({ message_id: "c", text, author: "u3", created_at: at(9) }).duplicate, true);
});

test("a re-delivered message (same message_id) is not counted as a copy of itself", () => {
  const s = new SpamTracker();
  const it = { message_id: "x", text: "Ứng dụng không phát được tập mới", author: "u1", created_at: "2026-10-01T10:00:00Z" };
  s.check(it); s.check(it); s.check(it);
  assert.equal(s.check(it).duplicate, false);
});

test("short replies like 'ok' are never a spam wave", () => {
  const s = new SpamTracker();
  for (const a of ["u1", "u2", "u3", "u4"]) assert.equal(s.check({ message_id: a, text: "ok", author: a, created_at: "2026-10-01T10:00:00Z" }).duplicate, false);
});

test("template key groups wording variants (greeting, diacritics, stretched letters)", () => {
  assert.equal(templateKey("@LumaPlay Tập 3 đâu rồi ad ơiiii?"), templateKey("Tap 3 dau roi ad oi"));
  assert.notEqual(templateKey("Tập 3 đâu rồi?"), templateKey("Tập 4 đâu rồi?"));
});

test("rules settle clear spam and chit-chat alone, so the model is not called for them", async () => {
  const { analyze, SpamTracker } = await import("../src/analyze.js");
  const { loadTrack } = await import("../src/config.js");
  const track = loadTrack("social"), spam = new SpamTracker();
  const a = (text, extra = {}) => analyze({ message_id: `R${Math.random()}`, text, platform: "tiktok", created_at: "2026-10-01T10:00:00Z", ...extra }, track, { spam });
  for (const t of ["MUA FOLLOW GIÁ RẺ, inbox ngay!!!", "Việc nhẹ lương cao!!! bấm theo dõi nhận quà 🎁", "CLICK NHẬN QUÀ MIỄN PHÍ example.invalid/bonus!!!"]) {
    const r = await a(t); assert.ok(r.rule_final?.startsWith("spam"), t); assert.equal(r.is_spam, true, t); assert.equal(r.action, "IGNORE", t);
  }
  for (const t of ["Chào cả nhà", "Ai đang xem điểm danh nàoooo", "Mọi người ăn trưa món gì vậy?"]) {
    const r = await a(t); assert.ok(r.rule_final, t); assert.equal(r.topic, "off_topic", t); assert.equal(r.action, "IGNORE", t);
  }
  // an issue word keeps it with the model: this is a real question, not chit-chat
  assert.equal((await a("Chào cả nhà, app bị lỗi đăng nhập ai biết sửa không?")).rule_final, null);
  assert.equal((await a("Làm sao nhận quà sự kiện vậy ad?")).rule_final, null);
  // a pointer with no thread: ask back; with a thread the model reads the thread
  assert.ok((await a("Cái đó thì sao nhỉ?")).rule_final);
  assert.equal((await a("Cái đó thì sao nhỉ?", { conversation_history: "Tập 3 bị lỗi V502" })).rule_final, null);
});
