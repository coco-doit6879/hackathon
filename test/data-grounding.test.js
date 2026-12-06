// Organiser data joins (Films / Social_Profiles), schedule grounding (POL002 / POL012), honest holdout split,
// and hotspot alerts.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadDataset, parseTime, splitLabeled, templateKey } from "../src/dataset.js";
import { groundSchedule } from "../src/knowledge.js";
import { detectHotspots } from "../src/hotspots.js";

const hasBtc = fs.existsSync("datasets/btc") && fs.readdirSync("datasets/btc").some((f) => f.endsWith(".xlsx"));
let ds;
before(async () => { ds = await loadDataset("datasets/official"); });

test("zoneless organiser timestamps are Vietnam time (UTC+7)", () => {
  assert.equal(parseTime("2026-10-01 07:00:00"), "2026-10-01T00:00:00.000Z");
  assert.equal(parseTime("2026-10-01T07:00:00Z"), "2026-10-01T07:00:00.000Z");
});

test("holdout never shares a wording template with the tuning set", () => {
  const { tune, holdout } = splitLabeled(ds.items);
  assert.ok(holdout.length > 50);
  const seen = new Set(tune.map((t) => templateKey(t.text)));
  assert.equal(holdout.filter((h) => seen.has(templateKey(h.text))).length, 0);
  const ids = new Set(tune.map((t) => t.message_id));
  assert.equal(holdout.filter((h) => ids.has(h.message_id)).length, 0);
});

test("every streamed author and film joins the organiser workbooks", { skip: !hasBtc && "datasets/btc missing" }, () => {
  assert.ok(ds.items.every((i) => i.profile?.account_age_days !== undefined), "Social_Profiles join");
  assert.ok(ds.items.filter((i) => i.film_id).every((i) => i.film?.title), "Films join");
});

test("schedule answers use only the schedule valid at comment time (POL012)", { skip: !hasBtc && "datasets/btc missing" }, () => {
  // Frost & Glow ep 3: facebook post said Fri 9/10 (SCH0003, valid until 6/10 18:00); app says Sat 10/10 (SCH0004)
  const after = groundSchedule({ text: "Bài này bảo thứ 6 mà app ghi thứ 7???", film_id: "FILM001", created_at: "2026-10-09T15:00:00Z" }, ds.films);
  assert.equal(after.episode_id, "EP001-03");
  assert.equal(after.schedule_id, "SCH0004");
  assert.deepEqual(after.superseded, ["SCH0003"]);
  assert.match(after.answer, /POL012/);
  const before = groundSchedule({ text: "Frost & Glow tập 3 chiếu khi nào?", film_id: "FILM001", created_at: "2026-10-01T00:00:00Z" }, ds.films);
  assert.equal(before.schedule_id, "SCH0003", "before the change, the old schedule was the valid one");
});

test("a title named in the text wins over the post's film_id, and the mismatch is reported", { skip: !hasBtc && "datasets/btc missing" }, () => {
  const g = groundSchedule({ text: "Frost & Glow tập 3 hôm nay không thấy, lịch đâu?", film_id: "FILM029", created_at: "2026-10-01T00:00:00Z" }, ds.films);
  assert.equal(g.film_id, "FILM001");
  assert.ok(g.mismatch);
});

test("asking for an episode of a movie is flagged as unclear (POL010)", { skip: !hasBtc && "datasets/btc missing" }, () => {
  const movie = [...ds.films.values()].find((f) => f.content_type === "movie");
  const g = groundSchedule({ text: "Tập 3 đâu rồi ad ơi?", film_id: movie.film_id, created_at: "2026-10-01T00:00:00Z" }, ds.films);
  assert.equal(g.status, "unknown_episode");
});

test("non-schedule comments are not grounded", { skip: !hasBtc && "datasets/btc missing" }, () => {
  assert.equal(groundSchedule({ text: "Bên mình cần xin quyền chiếu phim, liên hệ ai?", film_id: "FILM001" }, ds.films), null);
  assert.equal(groundSchedule({ text: "Phim hay quá", film_id: "FILM001" }, ds.films), null);
});

test("a burst of complaints raises a hotspot, a steady trickle does not", () => {
  const rec = (h, i, topic = "playback_error") => ({ message_id: `${topic}${h}-${i}`, created_at: new Date(Date.UTC(2026, 9, 1, h, i)).toISOString(), topic, sentiment: "negative", is_spam: false, text: "lỗi V502", platform: "facebook", film_id: "FILM001", film_title: "Frost & Glow" });
  const trickle = Array.from({ length: 40 }, (_, h) => rec(h, 0, "customer_service"));
  assert.equal(detectHotspots(trickle).filter((a) => a.kind === "topic").length, 0);
  const burst = [...trickle, ...Array.from({ length: 6 }, (_, i) => rec(39, i + 1))];
  const a = detectHotspots(burst).find((x) => x.key === "topic:playback_error");
  assert.ok(a, "playback burst detected");
  assert.equal(a.codes.V502, 6);
  assert.ok(detectHotspots(burst).some((x) => x.key === "film:FILM001"), "film hotspot");
});

test("spam never counts towards a hotspot", () => {
  const spam = Array.from({ length: 10 }, (_, i) => ({ message_id: `s${i}`, created_at: "2026-10-01T10:00:00Z", topic: "playback_error", sentiment: "negative", is_spam: true, text: "x", platform: "facebook" }));
  assert.deepEqual(detectHotspots(spam), []);
});
