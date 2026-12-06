// Unit tests for Track 1 — Social Intelligence (M1, M3, M4).
// Run: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { preprocess } from "../src/pipeline/preprocess.js";
import { mockClassify } from "../src/pipeline/classify.js";
import { route } from "../src/pipeline/route.js";
import { loadTrack } from "../src/config.js";
import { dedupeByMessageId, formatExport } from "../src/batch-export.js";

const track1 = loadTrack("1");

test("M1: chuẩn hóa teencode và chuyển emoji thành nhãn cảm xúc", () => {
  const res = preprocess({ text: "App lag vcl ko xem dc 😡 ad ơi 🙃" });
  assert.match(res.normalized, /giật lag/i);
  assert.match(res.normalized, /không/i);
  assert.match(res.normalized, /được/i);
  assert.match(res.normalized, /\[giận dữ\]/);
  assert.match(res.normalized, /\[mỉa mai\]/);
  assert.equal(res.flags.isSpam, false);
});

test("M1: che thông tin nhạy cảm (PII) và bật cờ has_pii", () => {
  const res = preprocess({ text: "Gọi mình số 0912345678 hoặc mail test@gmail.com nhé" });
  assert.equal(res.has_pii, true);
  assert.ok(res.pii.includes("phone"));
  assert.ok(res.pii.includes("email"));
  assert.match(res.masked, /\[PHONE\]/);
  assert.match(res.masked, /\[EMAIL\]/);
  assert.doesNotMatch(res.masked, /0912345678/);
});

test("M1: nhận diện spam OTT (bán acc VIP lậu, cá độ, lặp ký tự)", () => {
  assert.equal(preprocess({ text: "Bán acc VIP giá rẻ 20k/tháng inbox ngay" }).flags.isSpam, true);
  assert.equal(preprocess({ text: "Nhà cái cá độ uy tín thưởng 100%" }).flags.isSpam, true);
  assert.equal(preprocess({ text: "aaaaaaaaaaaaaaa" }).flags.isSpam, true);
});

test("M3: phân biệt câu ngắn có ngữ cảnh bài đăng vs câu mơ hồ thiếu ngữ cảnh", () => {
  const withPost = mockClassify(
    preprocess({ text: "giá sao vậy shop" }),
    track1,
    { post_context: "Ra mắt gói Premium 4K xem phim không quảng cáo" }
  );
  assert.equal(withPost.is_ambiguous, false);
  assert.equal(withPost.topic, "plan_pricing");

  const withoutPost = mockClassify(
    preprocess({ text: "vẫn bị như hôm qua" }),
    track1,
    { post_context: "" }
  );
  assert.equal(withoutPost.is_ambiguous, true);
});

test("M3: định tuyến an toàn (spam -> ignore, critical -> escalate, mơ hồ -> needs_approval)", () => {
  const spamPre = preprocess({ text: "Bán acc VIP giá rẻ inbox mình" });
  const spamDecision = route(spamPre, mockClassify(spamPre, track1), { reply: "", confidence: 1 }, [], track1);
  assert.equal(spamDecision.action, "ignore");

  const crisisPre = preprocess({ text: "Lừa đảo trừ tiền không xin phép tôi sẽ báo công an" });
  const crisisAnalysis = mockClassify(crisisPre, track1);
  const crisisDecision = route(crisisPre, crisisAnalysis, { reply: "Xin lỗi", confidence: 0.9 }, [], track1);
  assert.equal(crisisDecision.action, "escalate");

  const ambPre = preprocess({ text: "vẫn bị như hôm qua" });
  const ambAnalysis = mockClassify(ambPre, track1, { post_context: "" });
  const ambDecision = route(ambPre, ambAnalysis, { reply: "Chào bạn", confidence: 0.9 }, [], track1);
  assert.equal(ambDecision.action, "needs_approval");
  assert.ok(ambDecision.reasons.some((r) => /mơ hồ|thiếu ngữ cảnh/i.test(r)));
});

test("M4: chống trùng message_id (idempotency) và xuất JSON/CSV theo khóa chính message_id", () => {
  const input = [
    { message_id: "M001", text: "Gói premium bao nhiêu tiền?" },
    { message_id: "M001", text: "Gói premium bao nhiêu tiền? (retry)" },
    { message_id: "M002", text: "App bị lag quá" },
  ];
  const { unique, duplicates_removed } = dedupeByMessageId(input);
  assert.equal(unique.length, 2);
  assert.equal(duplicates_removed, 1);
  assert.deepEqual(unique.map((x) => x.message_id), ["M001", "M002"]);

  const fakeResults = unique.map((u) => ({
    id: u.message_id,
    message_id: u.message_id,
    input: { text: u.text, platform: "facebook" },
    pre: preprocess(u),
    analysis: mockClassify(preprocess(u), track1),
    draft: { reply: "Chào bạn" },
    decision: { action: "needs_approval" },
    processed_at: new Date().toISOString(),
  }));

  const exportedJson = formatExport(fakeResults, "json");
  assert.equal(exportedJson.total, 2);
  assert.ok(exportedJson.by_message_id.M001);
  assert.ok(exportedJson.by_message_id.M002);

  const exportedCsv = formatExport(fakeResults, "csv");
  assert.ok(exportedCsv.startsWith("message_id,platform,original_text,normalized_text"));
  assert.match(exportedCsv, /^M001,/m);
  assert.match(exportedCsv, /^M002,/m);
});
