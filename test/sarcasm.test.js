process.env.LLM_MODE = "mock";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadDataset } from "../src/dataset.js";
import { loadTrack } from "../src/config.js";
import { trainModels } from "../src/textmodel.js";
import { analyze, ironyPair, sarcasmSuspect, playfulPraise } from "../src/analyze.js";

const FIXTURES = JSON.parse(fs.readFileSync("test/fixtures/sarcasm.json", "utf8"));
let ds, track, ctx;
before(async () => {
  ds = await loadDataset("datasets/official");
  track = loadTrack("social");
  ctx = { models: trainModels(ds.items.filter((i) => i.expected)), spam: { check: () => ({ duplicate: false }) } };
});

test("sarcasmSuspect catches sarcastic comments and skips genuine resolved thank-yous", () => {
  const sarcastic = FIXTURES.filter((f) => f.sarcastic);
  const genuine = FIXTURES.filter((f) => !f.sarcastic);
  const caught = sarcastic.filter((f) => sarcasmSuspect(f.text)).length;
  assert.equal(caught, sarcastic.length, `Missing suspects: ${sarcastic.filter((f) => !sarcasmSuspect(f.text)).map((f) => f.text).join(" | ")}`);

  // Resolved / moving praise must not trigger false ironyPair or fast-mode sarcasm
  for (const g of genuine) {
    assert.equal(ironyPair(g.text), false, `False ironyPair on genuine praise: ${g.text}`);
  }
});

test("sarcastic fixtures never return positive or AUTO_REPLY in fast mode when ironyPair hits", async () => {
  let n = 0;
  for (const f of FIXTURES) {
    const r = await analyze({ message_id: `S${++n}`, text: f.text, platform: "facebook", created_at: "2026-10-01T10:00:00Z" }, track, ctx);
    if (f.sarcastic && ironyPair(f.text)) {
      assert.equal(r.is_sarcastic, true, f.text);
      assert.notEqual(r.sentiment, "positive", f.text);
      assert.notEqual(r.action, "AUTO_REPLY", f.text);
    }
    if (!f.sarcastic) {
      assert.equal(r.is_sarcastic, false, `False positive sarcasm on genuine praise: ${f.text}`);
    }
  }
});

test("playfulPraise (reverse sarcasm) detects mock complaints that are actually strong praise", async () => {
  const positives = [
    "Quá thất vọng vì phim chỉ có 12 tập, đang cuốn muốn xỉu mà đã hết mất rồi, bắt đền nhà sản xuất làm phần 2 ngay!",
    "Chê nha, phim hay quá mức cho phép làm mấy bộ phim tôi xem sau đó tự nhiên thấy nhạt nhẽo hẳn đi",
    "Trừ 1 điểm vì phim hay quá làm mình thức tới 3 giờ sáng cày hết cả bộ",
    "Giận đạo diễn ghê, phim ngắn ngủn xem chưa đã gì hết, ra phần 2 lẹ đi",
    "Ghét bộ này thật sự, xem xong khóc sưng cả mắt",
    "Chê nha, sao không ra 50 tập luôn đi mới 10 tập đã hết sạch rồi",
  ];
  for (const text of positives) {
    assert.equal(playfulPraise(text), true, text);
    const r = await analyze({ message_id: `PP_${text.length}`, text, platform: "facebook", created_at: "2026-10-01T10:00:00Z" }, track, ctx);
    assert.equal(r.sentiment, "positive", text);
    assert.equal(r.is_sarcastic, false, text);
  }

  // Real disappointment with technical errors must remain negative
  const realNeg = "Quá thất vọng vì app lag và báo lỗi V502 suốt";
  assert.equal(playfulPraise(realNeg), false);
  const rn = await analyze({ message_id: "PP_NEG", text: realNeg, platform: "facebook", created_at: "2026-10-01T10:00:00Z" }, track, ctx);
  assert.equal(rn.sentiment, "negative");

  // Zero false flips on negative labeled comments in datasets/official
  const falseFlips = ds.items.filter((i) => i.expected?.sentiment === "negative" && playfulPraise(i.text));
  assert.equal(falseFlips.length, 0, `False playfulPraise on negative items: ${falseFlips.map((x) => x.text).join(" | ")}`);
});
