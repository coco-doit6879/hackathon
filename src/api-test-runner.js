// Reusable API test runner calling the real HTTP endpoint POST /api/analyze.
// Produces a structured report with Expected / Actual / PASS-FAIL / latency_ms.
import fs from "node:fs";
import path from "node:path";

export function loadCases(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return Array.isArray(raw) ? raw : raw.cases || [];
}

const CHECK_KEYS = ["topic", "sentiment", "priority", "action", "is_spam", "is_off_topic", "is_ambiguous"];

export function evaluateExpectation(expected = {}, actual = {}) {
  const diffs = [];
  for (const k of CHECK_KEYS) {
    if (expected[k] === undefined) continue;
    if (actual[k] !== expected[k]) {
      diffs.push(`${k}: mong đợi ${JSON.stringify(expected[k])}, thực tế ${JSON.stringify(actual[k])}`);
    }
  }
  if (expected.not_sentiment !== undefined && actual.sentiment === expected.not_sentiment) {
    diffs.push(`sentiment: không được là ${JSON.stringify(expected.not_sentiment)}`);
  }
  if (expected.not_action !== undefined && actual.action === expected.not_action) {
    diffs.push(`action: không được là ${JSON.stringify(expected.not_action)}`);
  }
  if (expected.min_confidence !== undefined && (actual.confidence ?? 0) < expected.min_confidence) {
    diffs.push(`confidence: cần >= ${expected.min_confidence}, thực tế ${actual.confidence}`);
  }
  if (expected.max_confidence !== undefined && (actual.confidence ?? 1) > expected.max_confidence) {
    diffs.push(`confidence: cần <= ${expected.max_confidence}, thực tế ${actual.confidence}`);
  }
  if (expected.normalized_contains) {
    const norm = String(actual.normalized || "").toLowerCase();
    for (const sub of [].concat(expected.normalized_contains)) {
      if (!norm.includes(String(sub).toLowerCase())) {
        diffs.push(`normalized: thiếu "${sub}"`);
      }
    }
  }
  return diffs;
}

const summarizeExpected = (exp = {}) => {
  const parts = [];
  for (const k of CHECK_KEYS) if (exp[k] !== undefined) parts.push(`${k}=${exp[k]}`);
  if (exp.not_sentiment) parts.push(`sentiment!=${exp.not_sentiment}`);
  if (exp.not_action) parts.push(`action!=${exp.not_action}`);
  return parts.join(", ");
};

const summarizeActual = (a = {}) =>
  `topic=${a.topic}, sentiment=${a.sentiment}, priority=${a.priority}, action=${a.action}, spam=${a.is_spam}, amb=${a.is_ambiguous}`;

export async function runApiTestSuite({ baseUrl, cases, useLLM = false, fetchImpl = fetch } = {}) {
  const rows = [];
  const url = `${String(baseUrl).replace(/\/$/, "")}/api/analyze`;
  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const id = tc.id || `TC${String(i + 1).padStart(2, "0")}`;
    const t0 = performance.now();
    try {
      const payload = { ...(tc.input || {}), use_llm: useLLM, persist: false };
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const latency_ms = Math.max(1, Math.round(performance.now() - t0));
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const diffs = evaluateExpectation(tc.expected || {}, data);
      rows.push({
        id,
        name: tc.name || id,
        category: tc.category || "",
        input_text: tc.input?.text || tc.input?.message_id || "",
        expected: tc.expected || {},
        expected_summary: summarizeExpected(tc.expected),
        actual: {
          topic: data.topic,
          sentiment: data.sentiment,
          priority: data.priority,
          action: data.action,
          is_spam: data.is_spam,
          is_off_topic: data.is_off_topic,
          is_ambiguous: data.is_ambiguous,
          confidence: data.confidence,
          normalized: data.normalized,
          engine: data.engine,
        },
        actual_summary: summarizeActual(data),
        status: diffs.length === 0 ? "PASS" : "FAIL",
        diffs,
        latency_ms,
        error: null,
      });
    } catch (e) {
      const latency_ms = Math.max(1, Math.round(performance.now() - t0));
      rows.push({
        id,
        name: tc.name || id,
        category: tc.category || "",
        input_text: tc.input?.text || tc.input?.message_id || "",
        expected: tc.expected || {},
        expected_summary: summarizeExpected(tc.expected),
        actual: null,
        actual_summary: `ERROR: ${e.message}`,
        status: "FAIL",
        diffs: [e.message],
        latency_ms,
        error: e.message,
      });
    }
  }
  const passed = rows.filter((r) => r.status === "PASS").length;
  const latencies = rows.map((r) => r.latency_ms).sort((a, b) => a - b);
  const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0;
  const avg = latencies.length ? Math.round(latencies.reduce((s, x) => s + x, 0) / latencies.length) : 0;
  return {
    ran_at: new Date().toISOString(),
    base_url: baseUrl,
    mode: useLLM ? "llm+fast" : "fast",
    summary: {
      total: rows.length,
      passed,
      failed: rows.length - passed,
      pass_rate: rows.length ? Number((passed / rows.length).toFixed(4)) : 0,
      avg_latency_ms: avg,
      p95_latency_ms: p95,
    },
    rows,
  };
}

export function formatTestReportMarkdown(report) {
  const s = report.summary;
  const lines = [
    "# API Test Report — `/api/analyze`",
    "",
    `- Thời gian chạy: ${report.ran_at}`,
    `- Endpoint: \`${report.base_url}/api/analyze\``,
    `- Chế độ: \`${report.mode}\``,
    `- Kết quả: **${s.passed}/${s.total} PASS** (${(s.pass_rate * 100).toFixed(1)}%) · Độ trễ TB: **${s.avg_latency_ms} ms** · P95: **${s.p95_latency_ms} ms**`,
    "",
    "| ID | Ca test | Input | Expected | Actual | PASS/FAIL | Độ trễ (ms) | Ghi chú |",
    "|---|---|---|---|---|---|---:|---|",
  ];
  const esc = (v) => String(v ?? "").replace(/\|/g, "/").replace(/\r?\n/g, " ");
  for (const r of report.rows) {
    lines.push(
      `| ${esc(r.id)} | ${esc(r.name)} | ${esc(r.input_text)} | ${esc(r.expected_summary)} | ${esc(r.actual_summary)} | **${r.status}** | ${r.latency_ms} | ${esc(r.diffs.join("; "))} |`
    );
  }
  return lines.join("\n") + "\n";
}

const csvCell = (v) => {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function formatTestReportCsv(report) {
  const header = ["ID", "Name", "Category", "Input", "Expected", "Actual", "Status", "Latency_ms", "Diffs"];
  const rows = report.rows.map((r) => [
    r.id,
    r.name,
    r.category,
    r.input_text,
    r.expected_summary,
    r.actual_summary,
    r.status,
    r.latency_ms,
    r.diffs.join(" | "),
  ]);
  return "\uFEFF" + [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

export function saveTestReport(report, outDir = "out") {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "test-report.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, "test-report.md"), formatTestReportMarkdown(report));
  fs.writeFileSync(path.join(outDir, "test-report.csv"), formatTestReportCsv(report));
}
