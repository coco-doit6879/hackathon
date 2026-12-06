process.env.LLM_MODE = "mock";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadDataset } from "../src/dataset.js";
import { loadTrack } from "../src/config.js";
import { trainModels } from "../src/textmodel.js";
import { analyze, ironyPair, sarcasmSuspect } from "../src/analyze.js";

const FIXTURES = JSON.parse(fs.readFileSync("test/fixtures/sarcasm.json", "utf8"));
let track, ctx;
before(async () => {
  const ds = await loadDataset("datasets/official");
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
