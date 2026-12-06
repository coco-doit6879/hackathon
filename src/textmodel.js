// Small, dependency-free text models trained on Social_Labels_Train:
//  - NaiveBayes: fast first-tier classifier (topic / sentiment / priority) with probabilities
//  - Neighbors: BM25 nearest labeled examples, used as dynamic few-shot for the LLM
import { fold } from "./pipeline/preprocess.js";

export function tokens(text) {
  const w = fold(text).replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  const out = [...w];
  for (let i = 0; i < w.length - 1; i++) out.push(`${w[i]}_${w[i + 1]}`);
  // emoji carry sentiment, keep them as tokens
  for (const e of String(text).match(/\p{Extended_Pictographic}/gu) || []) out.push(e);
  return out;
}

export class NaiveBayes {
  constructor(alpha = 0.5) { this.alpha = alpha; this.classes = new Map(); this.vocab = new Set(); this.n = 0; }
  fit(rows, getText, getLabel) {
    for (const r of rows) {
      const y = getLabel(r); if (!y) continue;
      const c = this.classes.get(y) || { docs: 0, total: 0, counts: new Map() };
      c.docs++; this.n++;
      for (const t of tokens(getText(r))) { c.counts.set(t, (c.counts.get(t) || 0) + 1); c.total++; this.vocab.add(t); }
      this.classes.set(y, c);
    }
    return this;
  }
  /**
   * How much each token pushes the text towards `label`: log P(t|label) - mean over the other classes of log P(t|other).
   * Positive = evidence for the label. Returns Map token -> weight (known tokens only).
   */
  explain(text, label) {
    const c = this.classes.get(label);
    if (!c || this.classes.size < 2) return new Map();
    const V = this.vocab.size;
    const lp = (k, t) => Math.log(((k.counts.get(t) || 0) + this.alpha) / (k.total + this.alpha * V));
    const others = [...this.classes].filter(([l]) => l !== label).map(([, k]) => k);
    const out = new Map();
    for (const t of new Set(tokens(text))) if (this.vocab.has(t)) out.set(t, lp(c, t) - others.reduce((s, k) => s + lp(k, t), 0) / others.length);
    return out;
  }
  /** -> [{label, p}] sorted desc; probabilities from a tempered softmax (NB log-odds are overconfident) */
  predict(text, temperature = 3) {
    if (!this.n) return [];
    const toks = tokens(text).filter((t) => this.vocab.has(t));
    const V = this.vocab.size;
    const scores = [...this.classes].map(([label, c]) => {
      let s = Math.log(c.docs / this.n);
      for (const t of toks) s += Math.log(((c.counts.get(t) || 0) + this.alpha) / (c.total + this.alpha * V));
      return { label, s: s / temperature };
    });
    const m = Math.max(...scores.map((x) => x.s));
    const z = scores.reduce((a, x) => a + Math.exp(x.s - m), 0);
    return scores.map((x) => ({ label: x.label, p: Math.exp(x.s - m) / z })).sort((a, b) => b.p - a.p);
  }
}

export class Neighbors {
  constructor(rows, getText) {
    this.rows = rows;
    this.docs = rows.map((r) => tokens(getText(r)));
    this.df = new Map();
    for (const d of this.docs) for (const t of new Set(d)) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.avg = this.docs.reduce((s, d) => s + d.length, 0) / Math.max(1, this.docs.length);
  }
  search(text, k = 6, exclude) {
    const q = [...new Set(tokens(text))];
    const N = this.docs.length;
    const scored = this.docs.map((d, i) => {
      if (exclude && exclude(this.rows[i])) return { i, s: -1 };
      let s = 0;
      for (const t of q) {
        const f = d.filter((x) => x === t).length; if (!f) continue;
        const df = this.df.get(t) || 0;
        s += Math.log(1 + (N - df + 0.5) / (df + 0.5)) * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.length / this.avg));
      }
      return { i, s };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    // de-duplicate near-identical examples so the prompt shows variety
    const seen = new Set(), out = [];
    for (const x of scored) { const key = tokens(this.rows[x.i].text).slice(0, 6).join(" "); if (seen.has(key)) continue; seen.add(key); out.push({ ...this.rows[x.i], score: Number(x.s.toFixed(2)) }); if (out.length >= k) break; }
    return out;
  }
}

/** Train all first-tier models from labeled items ({text, expected:{topic,sentiment,priority}}). */
export function trainModels(labeled) {
  const text = (r) => `${r.text}`;
  return {
    size: labeled.length,
    topic: new NaiveBayes().fit(labeled, text, (r) => r.expected?.topic),
    sentiment: new NaiveBayes().fit(labeled, text, (r) => r.expected?.sentiment),
    priority: new NaiveBayes().fit(labeled, text, (r) => r.expected?.priority),
    neighbors: new Neighbors(labeled, text),
    memory: labelMemory(labeled),
  };
}

/** Same words, ignoring case, accents, punctuation and @mentions. */
export const memoryKey = (text) => fold(String(text)).replace(/@w+/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

// Comments a person has already labelled: an exact repeat (the organisers' stream repeats a lot) takes that label
// instead of asking the model again. Only built from the data the models are trained on, so the holdout never hits it.
function labelMemory(labeled) {
  const m = new Map();
  for (const r of labeled) { const k = memoryKey(r.text); if (k.length >= 4 && r.expected && !m.has(k)) m.set(k, { ...r.expected, message_id: r.message_id }); }
  return m;
}

/**
 * Word-level evidence for the dashboard: split the original comment into display words and give each one the
 * weight of its tokens for `label` (unigrams in full, bigrams shared between their two words, emoji as is).
 * -> [{ text, w }] where text keeps the original spelling and spacing; w = 0 for words with no evidence.
 */
export function wordEvidence(model, text, label) {
  const weights = model.explain(text, label);
  const parts = String(text).split(/(\s+)/);
  const words = parts.map((p) => (/^\s+$/.test(p) || !p ? null : tokens(p).filter((t) => !t.includes("_"))));
  const w = parts.map((p, i) => (words[i] ? words[i].reduce((s, t) => s + (weights.get(t) || 0), 0) : 0));
  // bigram "a_b" across two consecutive display words
  const idx = words.map((ws, i) => (ws && ws.length ? i : -1)).filter((i) => i >= 0);
  for (let k = 0; k < idx.length - 1; k++) {
    const a = words[idx[k]].at(-1), b = words[idx[k + 1]][0];
    const bw = weights.get(`${a}_${b}`);
    if (bw) { w[idx[k]] += bw / 2; w[idx[k + 1]] += bw / 2; }
  }
  return parts.map((p, i) => ({ text: p, w: Number(w[i].toFixed(2)) })).filter((x) => x.text !== "");
}
