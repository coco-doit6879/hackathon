// CLI: Call real POST /api/analyze against mentor-editable test cases and export Test Report.
// Usage: node scripts/api-test.js [--url http://localhost:3000] [--cases test/cases/mentor-cases.json] [--out out] [--llm] [--no-fail]
import { loadCases, runApiTestSuite, saveTestReport } from "../src/api-test-runner.js";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const flag = (k) => process.argv.includes(`--${k}`);

const baseUrl = arg("url", process.env.API_URL || "http://localhost:3000");
const casesPath = arg("cases", "test/cases/mentor-cases.json");
const outDir = arg("out", "out");
const useLLM = flag("llm");

const cases = loadCases(casesPath);
const report = await runApiTestSuite({ baseUrl, cases, useLLM });
saveTestReport(report, outDir);

console.log(`\nAPI Test Report (${report.mode}) -> ${baseUrl}/api/analyze`);
console.log(`PASS: ${report.summary.passed}/${report.summary.total} (${(report.summary.pass_rate * 100).toFixed(1)}%) · avg ${report.summary.avg_latency_ms} ms · p95 ${report.summary.p95_latency_ms} ms\n`);
for (const r of report.rows) {
  const mark = r.status === "PASS" ? "PASS" : "FAIL";
  console.log(`[${mark}] ${r.id} (${r.latency_ms}ms) ${r.name}`);
  if (r.status === "FAIL") console.log(`       expected: ${r.expected_summary}\n       actual:   ${r.actual_summary}\n       diff:     ${r.diffs.join("; ")}`);
}
console.log(`\nSaved: ${outDir}/test-report.{json,md,csv}`);

if (!flag("no-fail") && report.summary.failed > 0) process.exit(1);
