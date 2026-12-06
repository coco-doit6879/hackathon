// Situation brief (numbers from code, cited message_ids only) and word-level explanation.
process.env.LLM_MODE = "mock";
import { test } from "node:test";
import assert from "node:assert/strict";
import { digest, writeBrief } from "../src/brief.js";
import { NaiveBayes, wordEvidence } from "../src/textmodel.js";

const rec = (id, h, topic, sentiment, priority, text, film = "Frost & Glow") => ({
  item: { text, created_at: new Date(Date.UTC(2026, 9, 9, h)).toISOString(), platform: "facebook" },
  result: { message_id: id, topic, sentiment, priority, is_spam: false, is_ambiguous: false, confidence: 0.9, film_title: film, film_id: "FILM001", action: "HUMAN_REVIEW" },
});

test("digest counts only the window, against the data's own clock, and skips demo inputs", () => {
  const rs = [rec("A", 1, "playback_error", "negative", "medium", "lỗi V502"), rec("B", 10, "billing_refund", "negative", "urgent", "trừ tiền hai lần"),
    rec("C", 11, "account_security", "negative", "urgent", "bị đổi mật khẩu"), rec("DEMO_x", 11, "account_security", "negative", "urgent", "demo")];
  const d = digest(rs, { hours: 6 });
  assert.equal(d.total, 2);
  assert.equal(d.previous_total, 1, "01:00 is in the 6 hours before the window");
  assert.deepEqual(d.complaints_by_topic, { billing_refund: 1, account_security: 1 });
  assert.ok(d.examples.every((e) => !e.message_id.startsWith("DEMO_")));
});

test("brief without a model still cites evidence, and every cited id exists", async () => {
  const rs = [rec("B", 10, "billing_refund", "negative", "urgent", "trừ tiền hai lần"), rec("C", 11, "account_security", "negative", "urgent", "bị đổi mật khẩu")];
  const b = await writeBrief(digest(rs, { hours: 6 }), { brand: { name: "LumaPlay" } });
  assert.equal(b.engine, "rules");
  assert.ok(b.headline.includes("2 bình luận"));
  const ids = new Set(["B", "C"]);
  for (const p of [...b.points, ...b.actions]) { assert.ok(p.message_ids.length); for (const id of p.message_ids) assert.ok(ids.has(id), id); }
  assert.ok(b.actions.some((a) => a.owner === "Bảo mật"));
});

test("empty data gives an empty brief, not an error", async () => {
  assert.equal(digest([]), null);
  assert.match((await writeBrief(null, {})).headline, /Chưa có/);
});

test("word evidence marks the words that drive the label and keeps the original spelling", () => {
  const nb = new NaiveBayes().fit([
    { t: "lỗi V502 không xem được", y: "playback_error" }, { t: "app báo lỗi V502", y: "playback_error" },
    { t: "trừ tiền hai lần", y: "billing_refund" }, { t: "bị trừ tiền mà chưa kích hoạt", y: "billing_refund" },
  ], (r) => r.t, (r) => r.y);
  const ev = wordEvidence(nb, "Lỗi V502 hoài ad ơi", "playback_error");
  assert.equal(ev.map((x) => x.text).join(""), "Lỗi V502 hoài ad ơi");
  const w = Object.fromEntries(ev.filter((x) => x.text.trim()).map((x) => [x.text, x.w]));
  assert.ok(w["V502"] > 0.5 && w["Lỗi"] > 0.5);
  assert.equal(w["hoài"], 0, "unknown words carry no evidence");
});
