// Scaffold a new track in one command - for when the organisers announce a track/brand on the day.
//
//   npm run new-track -- "Banking App Support" --brief "đề bài của BTC..." [--brand "TênBrand"] [--kb faq.txt]
//
// With an API key, Claude drafts track.json (topics, keywords, playbooks, escalation rules, voice)
// and 10 labelled sample comments from the brief. Without a key it copies tracks/_template.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { TRACKS_DIR, listTracks } from "./config.js";
import { llmEnabled, structured } from "./llm.js";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const name = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!name) { console.log('Usage: npm run new-track -- "Track name" --brief "..." [--brand X] [--kb file.txt]'); process.exit(1); }

const slug = `${listTracks().length + 1}-${name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
const dir = path.join(TRACKS_DIR, slug);
fs.mkdirSync(path.join(dir, "kb"), { recursive: true });

const template = JSON.parse(fs.readFileSync(path.join(TRACKS_DIR, "_template", "track.json"), "utf8"));
let track = { ...template, name, brand: { ...template.brand, name: opt("brand") || template.brand.name } };
let samples = [];

if (llmEnabled() && opt("brief")) {
  const Topic = z.object({ id: z.string().describe("snake_case"), label: z.string(), description: z.string(), keywords: z.array(z.string()).describe("8-12 Vietnamese keywords/teencode customers actually write"), auto_reply: z.boolean(), playbook: z.string() });
  const Schema = z.object({
    description: z.string(),
    aliases: z.array(z.string()),
    brand: z.object({ name: z.string(), voice: z.string(), pronoun: z.string(), self: z.string(), signature: z.string() }),
    topics: z.array(Topic).describe("5-8 topics; the last one is a catch-all"),
    escalation: z.object({ keywords: z.array(z.string()), topics: z.array(z.string()), negative_requires_approval: z.boolean(), min_confidence_auto: z.number(), assignee: z.string() }),
    reply_rules: z.array(z.string()),
    forbidden: z.array(z.string()),
    kpis: z.array(z.string()),
    samples: z.array(z.object({ author: z.string(), platform: z.string(), text: z.string(), expected: z.object({ topic: z.string(), sentiment: z.enum(["positive", "neutral", "negative", "mixed"]) }) })).describe("12 realistic Vietnamese social comments incl. teencode, sarcasm, spam, one crisis case"),
  });
  console.log("Drafting track config with Claude…");
  const out = await structured({
    schema: Schema,
    effort: "medium",
    maxTokens: 16000,
    system: "You design configurations for an AI social-media responder used in a Vietnamese hackathon. Write all customer-facing text in Vietnamese.",
    user: `Track name: ${name}\nBrand: ${opt("brand") || "(invent a fictional brand)"}\nOrganiser brief:\n${opt("brief")}\n\nExample of the expected config style:\n${JSON.stringify(template, null, 1)}`,
  });
  ({ samples } = out);
  delete out.samples;
  out.topics.at(-1).fallback = true;
  track = { ...track, ...out, name, platform_rules: template.platform_rules, max_reply_chars: template.max_reply_chars };
}

fs.writeFileSync(path.join(dir, "track.json"), JSON.stringify(track, null, 2));
fs.writeFileSync(path.join(dir, "samples.json"), JSON.stringify(samples, null, 2));
if (opt("kb")) fs.copyFileSync(opt("kb"), path.join(dir, "kb", path.basename(opt("kb"))));
else fs.copyFileSync(path.join(TRACKS_DIR, "_template", "kb", "README.md"), path.join(dir, "kb", "faq.md"));

console.log(`Created tracks/${slug}/  ->  npm start -- --track ${slug}`);
console.log("Next: put the organisers' FAQ/policy into kb/ (.md with '## ' headings, or plain .txt), review track.json.");
