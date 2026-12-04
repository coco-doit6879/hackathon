// Stage 4 - Knowledge retrieval: BM25 over KB chunks (diacritic-insensitive) + topic-tag boost.
// No vector DB needed for a hackathon-sized KB; swap in embeddings later if the KB grows.
import { fold } from "./preprocess.js";

const STOP = new Set("la va cua co cho voi thi ma nay do de duoc khong nhung cac mot nhu o tai trong khi vi neu thi ban minh em anh chi ad admin oi a nhe nha a".split(" "));
const tok = (s) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));

const cache = new WeakMap();
function index(kb) {
  if (cache.has(kb)) return cache.get(kb);
  const docs = kb.map((c) => tok(`${c.title} ${c.title} ${c.body}`));
  const df = new Map();
  docs.forEach((d) => new Set(d).forEach((w) => df.set(w, (df.get(w) || 0) + 1)));
  const avg = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length);
  const idx = { docs, df, avg, N: docs.length };
  cache.set(kb, idx);
  return idx;
}

export function retrieve(query, track, analysis, k = 4) {
  if (!track.kb.length) return [];
  const { docs, df, avg, N } = index(track.kb);
  // bigrams help Vietnamese ("hoàn tiền", "gia hạn") match as phrases
  const q = tok(query);
  const terms = [...q, ...q.slice(1).map((w, i) => `${q[i]} ${w}`)];
  const k1 = 1.4, b = 0.75;
  return track.kb.map((chunk, i) => {
    const d = docs[i];
    const joined = d.join(" ");
    let score = 0;
    for (const term of terms) {
      const tf = term.includes(" ") ? joined.split(term).length - 1 : d.filter((w) => w === term).length;
      if (!tf) continue;
      const n = df.get(term) ?? 1;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.length) / avg)));
    }
    if (analysis && chunk.tags.includes(analysis.topic)) score += 3;
    if (analysis && analysis.secondary_topics?.some((t) => chunk.tags.includes(t))) score += 0.5;
    return { ...chunk, score: Number(score.toFixed(3)) };
  })
    .filter((c) => c.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}
