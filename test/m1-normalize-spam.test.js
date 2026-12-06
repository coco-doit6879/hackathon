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
