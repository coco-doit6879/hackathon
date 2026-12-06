// M2 topic + sentiment, M3 priority / confidence / ambiguity, routing per Automation_Policy.
// Runs the fast tier only (LLM_MODE=mock) so the suite is deterministic and needs no model server;
// the fast models are trained on our labeled split of the organisers' stream (datasets/official).
process.env.LLM_MODE = "mock";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadDataset } from "../src/dataset.js";
import { loadTrack } from "../src/config.js";
import { trainModels } from "../src/textmodel.js";
import { analyze, route, SpamTracker, llmKey, ironyPair } from "../src/analyze.js";

let track, ctx;
before(async () => {
  const ds = await loadDataset("datasets/official");
  track = loadTrack("social");
  ctx = { models: trainModels(ds.items.filter((i) => i.expected)), spam: new SpamTracker() };
});
let n = 0;
const run = (text, extra = {}) => analyze({ message_id: `T${++n}`, text, platform: "facebook", created_at: "2026-10-01T10:00:00Z", ...extra }, track, ctx);

test("output has every field the brief asks for", async () => {
  const r = await run("Phim hay quá, nhạc phim đẹp");
  for (const k of ["message_id", "original", "normalized", "is_spam", "topic", "sentiment", "priority", "confidence", "is_ambiguous", "ambiguity_reasons", "priority_reasons", "action"]) assert.ok(k in r, k);
  assert.ok(r.confidence >= 0 && r.confidence <= 1);
});

test("account takeover is urgent and escalated (AUTO003)", async () => {
  const r = await run("@LumaPlay Có ai đổi mật khẩu của mình lúc mình đang xem phim, nhờ hỗ trợ gấp!");
  assert.equal(r.topic, "account_security");
  assert.equal(r.priority, "urgent");
  assert.equal(r.action, "ESCALATE");
});

test("charged twice is urgent and goes to a human (AUTO002)", async () => {
  const r = await run("Mình bị trừ tiền hai lần khi gia hạn gói");
  assert.equal(r.topic, "billing_refund");
  assert.equal(r.priority, "urgent");
  assert.equal(r.action, "HUMAN_REVIEW");
});

test("teencode without diacritics still reads as a negative playback complaint", async () => {
  const r = await run("ko xem dc phim j z ad, lỗi V502 hoài 😡");
  assert.equal(r.topic, "playback_error");
  assert.equal(r.sentiment, "negative");
  assert.ok(r.normalization_changes.includes("ko → không"));
});

test("spam is detected, kept low and ignored with a reason (AUTO004)", async () => {
  const r = await run("Nhận quà liền tay 🎁 inbox ngay ngay ngay!!!");
  assert.equal(r.is_spam, true);
  assert.equal(r.priority, "low");
  assert.equal(r.action, "IGNORE");
});

test("missing context without history: flagged ambiguous, low confidence, asks back", async () => {
  const r = await run("Cái đó thì sao nhỉ?");
  assert.equal(r.is_ambiguous, true);
  assert.ok(r.confidence <= 0.5);
  assert.equal(r.action, "HUMAN_REVIEW");
  assert.equal(r.is_off_topic, false, "a follow-up is not 'irrelevant'");
});

test("missing context with history: topic comes from the earlier message, still flagged", async () => {
  const r = await run("Cái đó thì sao nhỉ?", { conversation_history: "Trước đó: Mình bị trừ tiền hai lần khi gia hạn gói" });
  assert.equal(r.topic, "billing_refund");
  assert.equal(r.is_ambiguous, true);
});

test("copyright request is escalated to the legal team", async () => {
  const r = await run("Bên mình cần xin quyền chiếu phim trong hội trường, liên hệ ai?");
  assert.equal(r.topic, "copyright");
  assert.equal(r.action, "ESCALATE");
});

test("routing thresholds follow Automation_Policy", () => {
  const base = { topic: "content_feedback", sentiment: "positive", priority: "low", is_spam: false, is_off_topic: false, is_ambiguous: false };
  assert.equal(route({ ...base, confidence: 0.95 }).action, "AUTO_REPLY");
  assert.equal(route({ ...base, confidence: 0.89 }).action, "HUMAN_REVIEW");
  assert.equal(route({ ...base, confidence: 0.95, sentiment: "negative" }).action, "HUMAN_REVIEW");
  assert.equal(route({ ...base, confidence: 0.95, is_ambiguous: true }).action, "HUMAN_REVIEW");
  assert.equal(route({ ...base, confidence: 0.99, topic: "off_topic", is_off_topic: true }).action, "IGNORE");
  assert.equal(route({ ...base, confidence: 0.99, topic: "account_security" }).action, "ESCALATE");
});

test("analysing the same message twice gives the same result (idempotent export)", async () => {
  const item = { message_id: "SAME1", text: "Lịch phát tập 5 của Mùa nước Vịnh Trăng là khi nào vậy?", platform: "youtube", created_at: "2026-10-01T10:00:00Z" };
  const a = await analyze(item, track, ctx), b = await analyze(item, track, ctx);
  for (const k of ["topic", "sentiment", "priority", "confidence", "action"]) assert.equal(a[k], b[k], k);
});

test("LLM cache key: same words in the same situation share one model call", () => {
  const base = { text: "Mình lỡ thanh toán hai lần, xử lý sao ạ?", platform: "facebook", film_id: "FILM001" };
  // film and platform do not change what the comment means
  assert.equal(llmKey(base), llmKey({ ...base, platform: "tiktok", film_id: "FILM007", message_id: "X" }));
  assert.equal(llmKey(base), llmKey({ ...base, text: "  mình lỡ thanh toán hai lần, xử lý sao ạ? " }));
  // the thread, a reply, the schedule status and a moderator note do
  assert.notEqual(llmKey(base), llmKey({ ...base, conversation_history: "Tập 3 bị lỗi V502" }));
  assert.notEqual(llmKey(base), llmKey({ ...base, message_type: "reply" }));
  assert.notEqual(llmKey(base), llmKey({ ...base, grounding: { status: "answered", superseded: ["SCH0003"] } }));
  assert.notEqual(llmKey(base), llmKey({ ...base, profile: { moderation_note: "từng spam link" } }));
});

test("sarcasm: praise next to a bad outcome is flagged, never auto-replied, never positive", async () => {
  for (const text of ["Phim hay đến mức mình ngủ ngon lành suốt 2 tiếng trong rạp, chữa mất ngủ cực hiệu quả luôn",
    "Diễn xuất của nam chính thật sự xuất sắc và ổn định, 10 cảnh như 1, giữ đúng một biểu cảm từ đầu tới cuối"]) {
    assert.ok(ironyPair(text), text);
    const r = await run(text);
    assert.notEqual(r.sentiment, "positive", text);
    assert.notEqual(r.action, "AUTO_REPLY", text);
    assert.ok(r.ambiguity_reasons.some((x) => /mỉa mai/.test(x)), text);
  }
  // genuine praise, including "could not sleep" because it was haunting, stays clean
  for (const text of ["Mình xem xong ngủ không được vì phim ám ảnh quá, hay thật sự", "Cảm ơn ad đã hỗ trợ nhanh, giờ xem được rồi ạ", "Diễn xuất của nữ chính xuất sắc, cảnh cuối nổi da gà luôn"])
    assert.ok(!ironyPair(text), text);
  assert.equal(route({ topic: "content_feedback", sentiment: "negative", confidence: 0.95, is_sarcastic: true }).action, "HUMAN_REVIEW");
});

test("socket audit regressions: resolved V502 thank-you, clear questions, ordinary refund medium, and polite copyright", async () => {
  // 1. Resolved after V502 with film name between "xem được" and "rồi"
  const r1 = await run("Mình thử phát lại sau lỗi V502 trên TV và xem được Quán nhỏ Đồi Chè rồi, cảm ơn ad!");
  assert.equal(r1.topic, "playback_error");
  assert.equal(r1.sentiment, "positive");
  assert.equal(r1.priority, "low");
  assert.equal(r1.is_sarcastic, false);
  assert.equal(r1.action, "AUTO_REPLY");

  // 2. Clear question must not be marked ambiguous or medium
  const r2 = await run("Muốn đăng ký PREMIUM thì phí tháng là bao nhiêu?");
  assert.equal(r2.topic, "plan_pricing");
  assert.equal(r2.is_ambiguous, false);
  assert.equal(r2.priority, "low");

  // 3. Ordinary refund inquiry is medium (not inflated to high)
  const r3 = await run("Làm sao xin hoàn phí gói vừa gia hạn vậy, mình không muốn dùng tiếp.");
  assert.equal(r3.topic, "billing_refund");
  assert.equal(r3.priority, "medium");
  assert.equal(r3.action, "HUMAN_REVIEW");

  // 4. Polite copyright contact request is neutral + medium + ESCALATE
  const r4 = await run("Mình cần gặp bộ phận xử lý bản quyền cho một trích đoạn của Mùa nước Cồn Xanh.");
  assert.equal(r4.topic, "copyright");
  assert.equal(r4.sentiment, "neutral");
  assert.equal(r4.priority, "medium");
  assert.equal(r4.action, "ESCALATE");
});
