// Loads a track: tracks/<id>/track.json + kb/*.md + samples.json
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TRACKS_DIR = path.join(ROOT, "tracks");

try { process.loadEnvFile(path.join(ROOT, ".env")); } catch { /* no .env is fine */ }

export function listTracks() {
  return fs.readdirSync(TRACKS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
    .map((d) => {
      const t = JSON.parse(fs.readFileSync(path.join(TRACKS_DIR, d.name, "track.json"), "utf8"));
      return { id: d.name, name: t.name, aliases: t.aliases || [] };
    });
}

/** Accepts the folder id, a number (1/2/3) or any alias, e.g. "promotion", "track 2". */
export function resolveTrackId(input) {
  const tracks = listTracks();
  const q = String(input || "").toLowerCase().trim();
  const n = q.match(/\d+/)?.[0];
  return (
    tracks.find((t) => t.id === q) ||
    (n && tracks[Number(n) - 1]) ||
    tracks.find((t) => t.aliases.some((a) => q.includes(a.toLowerCase())) || t.name.toLowerCase().includes(q))
  )?.id;
}

export function loadTrack(input) {
  const id = resolveTrackId(input);
  if (!id) throw new Error(`Unknown track "${input}". Available: ${listTracks().map((t) => t.id).join(", ")}`);
  const dir = path.join(TRACKS_DIR, id);
  const track = JSON.parse(fs.readFileSync(path.join(dir, "track.json"), "utf8"));
  const kbDir = path.join(dir, "kb");
  const kbFiles = fs.existsSync(kbDir) ? fs.readdirSync(kbDir).filter((f) => /\.(md|txt)$/.test(f)) : [];
  const kb = kbFiles.flatMap((f) => chunkMarkdown(fs.readFileSync(path.join(kbDir, f), "utf8"), f));
  const samplesPath = path.join(dir, "samples.json");
  const samples = fs.existsSync(samplesPath) ? JSON.parse(fs.readFileSync(samplesPath, "utf8")) : [];
  // optional labeled examples for few-shot prompting; falls back to samples with "expected"
  const examplesPath = path.join(dir, "examples.json");
  const examples = fs.existsSync(examplesPath) ? JSON.parse(fs.readFileSync(examplesPath, "utf8")) : samples;
  return { ...track, id, kb, samples, examples };
}

/** Split a markdown file into chunks at "## " headings. A line "tags: a, b" adds topic tags. */
function chunkMarkdown(md, file) {
  // Plain text (e.g. a FAQ pasted from the organisers) -> one chunk per paragraph
  if (!/^## /m.test(md)) md = md.split(/\n\s*\n/).filter((p) => p.trim()).map((p) => `## ${p.trim().split("\n")[0].slice(0, 80)}\n${p.trim()}`).join("\n\n");
  const parts = md.split(/^## /m).slice(1);
  return parts.map((p, i) => {
    const [title, ...rest] = p.split("\n");
    let body = rest.join("\n").trim();
    const tagLine = body.match(/^tags:\s*(.+)$/im);
    const tags = tagLine ? tagLine[1].split(",").map((s) => s.trim()) : [];
    body = body.replace(/^tags:.*$/im, "").trim();
    return { id: `${file.replace(/\.(md|txt)$/, "")}#${i + 1}`, title: title.trim(), body, tags, file };
  });
}
