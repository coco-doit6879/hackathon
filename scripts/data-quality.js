// CLI: Run data quality inspection and write out/data-quality.{json,md}.
// Usage: node scripts/data-quality.js [--data datasets/official] [--ref datasets/btc] [--out out]
import fs from "node:fs";
import path from "node:path";
import { loadTrack } from "../src/config.js";
import { inspectDataQuality, formatDataQualityMarkdown } from "../src/data-quality.js";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};

const track = loadTrack("social");
const dataDir = arg("data", track.dataset || "datasets/official");
const refDir = arg("ref", process.env.REFERENCE_DIR || "datasets/btc");
const outDir = arg("out", "out");

const report = await inspectDataQuality({ dataDir, refDir, track });
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "data-quality.json"), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(outDir, "data-quality.md"), formatDataQualityMarkdown(report));

console.log(`Data Quality Report (${dataDir}): ${report.total_issues} issues`);
for (const [k, cat] of Object.entries(report.categories)) {
  console.log(`- ${k}: ${cat.count} (${cat.label})`);
}
console.log(`Saved: ${outDir}/data-quality.{json,md}`);
