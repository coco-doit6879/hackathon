process.env.LLM_MODE = "mock";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadDataset } from "../src/dataset.js";
import { loadTrack } from "../src/config.js";
import { trainModels } from "../src/textmodel.js";
import { analyze, normalize, detectProfanity } from "../src/analyze.js";

let ds, track, ctx;
before(async () => {
  ds = await loadDataset("datasets/official");
  track = loadTrack("social");
  ctx = { models: trainModels(ds.items.filter((i) => i.expected)), spam: { check: () => ({ duplicate: false }) } };
});

test("normalize expands Gen Z slang phrases and single-word abbreviations", () => {
  const n1 = normalize("Nữ9 diễn over hợp luôn, mãi keo 😍");
  assert.match(n1.normalized, /nữ chính/i);
  assert.match(n1.normalized, /rất hợp/i);
  assert.match(n1.normalized, /rất đỉnh/i);

  const n2 = normalize("Tập này xu cà na quá, kỹ xảo phèn và ố dề, khum xem nổi");
  assert.match(n2.normalized, /xui xẻo/);
  assert.match(n2.normalized, /kém chất lượng/);
  assert.match(n2.normalized, /lố bịch/);
  assert.match(n2.normalized, /không xem nổi/);
});

test("praise intensifier slang ('hay vcl', 'đỉnh vl') is positive and NOT toxic", async () => {
  for (const text of ["Tập này hay vcl 😍", "Nhạc phim đỉnh vl", "Diễn xuất cuốn vãi chưởng 🔥"]) {
    const p = detectProfanity(text);
    assert.equal(p.has_profanity, true, text);
    assert.equal(p.is_praise_slang, true, text);
    assert.equal(p.is_toxic, false, text);
    const r = await analyze({ message_id: `GZ_P_${text.length}`, text, platform: "tiktok", created_at: "2026-10-01T10:00:00Z" }, track, ctx);
    assert.equal(r.is_toxic, false, text);
    assert.equal(r.sentiment, "positive", text);
    assert.match(r.normalized, /rất/, text);
  }
});

test("real profanity & obfuscated abuse are flagged is_toxic, masked in normalized, and never auto-replied", async () => {
  for (const text of [
    "App như c.c lag mãi không xem được",
    "đ.m trừ tiền 2 lần không ai rep",
    "Dịch vụ rác vcl",
    "Đồ óc chó cút đi",
  ]) {
    const p = detectProfanity(text);
    assert.equal(p.is_toxic, true, text);
    const r = await analyze({ message_id: `GZ_T_${text.length}`, text, platform: "facebook", created_at: "2026-10-01T10:00:00Z" }, track, ctx);
    assert.equal(r.is_toxic, true, text);
    assert.equal(r.original, text, "original text must stay unmodified");
    assert.match(r.normalized, /\[\*\*\*\]/, text);
    assert.equal(r.sentiment, "negative", text);
    assert.notEqual(r.action, "AUTO_REPLY", text);
    assert.ok(["HUMAN_REVIEW", "ESCALATE"].includes(r.action), text);
  }
});

test("detectProfanity has zero false positives on clean official dataset comments", () => {
  const hits = ds.items.filter((i) => detectProfanity(i.text).is_toxic);
  assert.equal(hits.length, 0, `Unexpected toxic hits: ${hits.map((h) => h.text).join(" | ")}`);
});
