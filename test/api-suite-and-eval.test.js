import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readXlsxFile from "read-excel-file/node";
import { loadCases, runApiTestSuite, formatTestReportMarkdown, formatTestReportCsv } from "../src/api-test-runner.js";

const PORT = 3099;
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
let tmpDir;

async function waitForHealth(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server did not start in time");
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-test-"));
  const intelDir = path.join(tmpDir, "intel");
  const outDir = path.join(tmpDir, "out");
  proc = spawn(process.execPath, ["src/intel-server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(PORT),
      INTEL_DIR: intelDir,
      OUT_DIR: outDir,
      STREAM_AUTOCONNECT: "false",
      LLM_MODE: "mock",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitForHealth();
});

after(() => {
  if (proc && !proc.killed) proc.kill();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("API test suite calls real /api/analyze, passes mentor cases, and formats Test Report", async () => {
  const cases = loadCases("test/cases/mentor-cases.json");
  assert.ok(cases.length >= 10);
  const report = await runApiTestSuite({ baseUrl: BASE, cases, useLLM: false });
  assert.equal(report.summary.total, cases.length);
  assert.equal(report.summary.failed, 0, JSON.stringify(report.rows.filter((r) => r.status === "FAIL"), null, 2));
  for (const r of report.rows) {
    assert.ok(r.latency_ms >= 1);
    assert.ok(r.expected_summary.length > 0);
    assert.ok(r.actual_summary.includes("topic="));
  }
  const md = formatTestReportMarkdown(report);
  assert.match(md, /\| ID \| Ca test \| Input \| Expected \| Actual \| PASS\/FAIL \| Độ trễ \(ms\) \|/);
  const csv = formatTestReportCsv(report);
  assert.match(csv, /ID,Name,Category,Input,Expected,Actual,Status,Latency_ms,Diffs/);
});

test("Dashboard API endpoints: test-suite, eval + baseline, data-quality, action/film charts, and xlsx export", async () => {
  // 1. Test suite via HTTP endpoint
  const suiteRes = await fetch(`${BASE}/api/test-suite/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ use_llm: false }),
  });
  assert.equal(suiteRes.status, 200);
  const suite = await suiteRes.json();
  assert.equal(suite.summary.failed, 0);

  const csvRep = await fetch(`${BASE}/api/test-report.csv`);
  assert.equal(csvRep.status, 200);
  assert.match(await csvRep.text(), /PASS/);

  // 2. Data quality report endpoint
  const dqRes = await fetch(`${BASE}/api/data-quality`);
  assert.equal(dqRes.status, 200);
  const dq = await dqRes.json();
  assert.ok(dq.categories.missing && dq.categories.duplicates && dq.categories.invalid_format && dq.categories.film_episode_mismatch && dq.categories.expired_schedules);

  // 3. Evaluation + Baseline compare
  const dsRes = await fetch(`${BASE}/api/eval/datasets`);
  assert.equal(dsRes.status, 200);
  const dsInfo = await dsRes.json();
  assert.ok(dsInfo.datasets.some((d) => d.id === "holdout"));

  const eval1Res = await fetch(`${BASE}/api/eval/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataset: "holdout", mode: "fast", limit: 30 }),
  });
  assert.equal(eval1Res.status, 200);
  const eval1 = await eval1Res.json();
  assert.equal(eval1.test_count, 30);
  assert.ok(eval1.summary.topic_acc > 0.5);

  const baseRes = await fetch(`${BASE}/api/eval/baseline`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(baseRes.status, 200);

  const eval2Res = await fetch(`${BASE}/api/eval/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataset: "holdout", mode: "fast", limit: 30 }),
  });
  const eval2 = await eval2Res.json();
  assert.ok(eval2.comparison, "includes baseline comparison");
  assert.equal(eval2.comparison.delta.topic_acc, 0);

  // 4. Module 01: persist a comment with film & episode, verify action/film summary, filter, and Excel export
  const postRes = await fetch(`${BASE}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message_id: "TEST_M01",
      text: "Tập 3 phim lỗi V502 rồi ad ơi",
      film_id: "FILM001",
      platform: "facebook",
      persist: true,
    }),
  });
  assert.equal(postRes.status, 200);

  const stateRes = await fetch(`${BASE}/api/state`);
  const st = await stateRes.json();
  assert.ok(st.summary.by_action.HUMAN_REVIEW >= 1);
  assert.ok(st.summary.by_film.some((f) => f.film_id === "FILM001" && f.episodes.some((e) => e.episode === 3)));

  const filterRes = await fetch(`${BASE}/api/items?view=all&film_id=FILM001&action=HUMAN_REVIEW`);
  const filtered = await filterRes.json();
  assert.ok(filtered.items.some((i) => i.message_id === "TEST_M01"));

  const xlsxRes = await fetch(`${BASE}/api/export.xlsx`);
  assert.equal(xlsxRes.status, 200);
  const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
  const sheets = await readXlsxFile(xlsxBuf);
  assert.deepEqual(sheets.map((s) => s.sheet), ["KetQua", "TheoAction", "TheoPhimTap", "TheoChuDe"]);
  const rows = sheets[0].data;
  assert.ok(rows.some((r) => r[0] === "TEST_M01"));
});
