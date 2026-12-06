process.env.LLM_MODE = "mock";
process.env.VECTOR_DISABLED = "1";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadDataset } from "../src/dataset.js";
import { loadTrack } from "../src/config.js";
import { trainModels } from "../src/textmodel.js";
import { analyze, spoilerReveal } from "../src/analyze.js";

const REVEAL = [
  "Tập cuối nam chính chết rồi nha, khỏi xem.",
  "Spoiler: kẻ chủ mưu là người bạn thân.",
  "Hung thủ là bà quản gia đó mọi người",
  "Cái kết hai người chia tay, buồn ghê",
  "spoil nhẹ: tập 10 nữ chính mất trí nhớ",
  "Nữ phụ bị giết ở tập 8 nha",
];
const NOT_REVEAL = [
  "Đừng spoil nữa mấy ông ơi, chưa xem tập cuối mà đọc bình luận biết hết rồi.",
  "Ảnh đại diện tập 5 lại là cảnh spoil cái kết, ai duyệt vậy trời.",
  "Tập cuối nam chính có chết không mọi người?",
  "Hung thủ là ai vậy, đoán mãi không ra",
  "Bị spoil cái kết rồi, chán ghê",
  "Phim hay quá, cái kết bất ngờ",
];

let ds, track, ctx;
before(async () => {
  ds = await loadDataset("datasets/official");
  track = loadTrack("social");
  ctx = { models: trainModels(ds.items.filter((i) => i.expected)), spam: { check: () => ({ duplicate: false }) }, useLLM: false };
});

test("spoilerReveal flags comments that give the plot away, not complaints or questions about spoilers", () => {
  for (const t of REVEAL) assert.ok(spoilerReveal(t), `missed spoiler: ${t}`);
  for (const t of NOT_REVEAL) assert.equal(spoilerReveal(t), null, `false spoiler: ${t}`);
});

test("a revealing spoiler is blocked by rule (no AI call), never auto-replied, never ambiguous", async () => {
  for (const [i, text] of REVEAL.entries()) {
    const r = await analyze({ message_id: `SPOIL${i}`, text, platform: "facebook" }, track, ctx);
    assert.equal(r.is_spoiler, true, text);
    assert.equal(r.action, "BLOCK", text);
    assert.equal(r.action_rule, "SPOIL001", text);
    assert.equal(r.topic, "spoiler", text);
    assert.notEqual(r.sentiment, "positive", text);
    assert.equal(r.is_ambiguous, false, text);
    assert.ok(r.llm_skipped, text);
  }
});

test("complaints about being spoiled are not blocked", async () => {
  for (const [i, text] of NOT_REVEAL.slice(0, 2).entries()) {
    const r = await analyze({ message_id: `NOSPOIL${i}`, text, platform: "facebook" }, track, ctx);
    assert.equal(r.is_spoiler, false, text);
    assert.notEqual(r.action, "BLOCK", text);
  }
});

test("no BTC comment is blocked as a spoiler (the labelled spoiler topic is all complaints)", () => {
  const flagged = [...new Set(ds.items.map((i) => i.text))].filter((t) => spoilerReveal(t));
  assert.deepEqual(flagged, []);
});
