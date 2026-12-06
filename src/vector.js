// Local multilingual vector embedding + cosine similarity cache (Step 3 & Step 4 self-learning).
// Uses Xenova/paraphrase-multilingual-MiniLM-L12-v2 via @xenova/transformers (runs locally on CPU, ~15-30ms/comment).
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MODEL = process.env.EMBED_MODEL || "Xenova/paraphrase-multilingual-MiniLM-L12-v2";

let extractorPromise = null;
let loadError = null;

export async function getExtractor() {
  if (process.env.VECTOR_DISABLED === "true") return null;
  if (loadError) return null;
  if (!extractorPromise) {
    extractorPromise = (async () => {
      try {
        const { pipeline, env } = await import("@xenova/transformers");
        env.allowLocalModels = true;
        // Cache downloaded ONNX weights inside project data/.hf-cache so restarts/offline runs reuse them
        if (process.env.HF_CACHE_DIR) env.cacheDir = process.env.HF_CACHE_DIR;
        return await pipeline("feature-extraction", DEFAULT_MODEL, { quantized: true });
      } catch (e) {
        loadError = e;
        console.warn(`[vector] disabled (${e.message})`);
        return null;
      }
    })();
  }
  return extractorPromise;
}

export async function embed(text) {
  const ext = await getExtractor();
  if (!ext) return null;
  const clean = String(text || "").trim().slice(0, 512);
  if (!clean) return null;
  const out = await ext(clean, { pooling: "mean", normalize: true });
  return Float32Array.from(out.data);
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function buildEmbedText(item, normalizedText) {
  const post = item.post_context || item.film_title || "";
  return post ? `[${post}] ${normalizedText}` : normalizedText;
}

export class VectorStore {
  constructor({ indexFile = null, cacheFile = null } = {}) {
    this.indexFile = indexFile;
    this.cacheFile = cacheFile;
    this.entries = []; // { id, text, vec: Float32Array, topic, sentiment, priority, confidence, is_ambiguous, source }
    this.byText = new Map();
    this.ready = false;
  }

  /** Load persisted base index + learned cache, and embed any new labeled examples. */
  async init(labeledItems = []) {
    if (process.env.VECTOR_DISABLED === "true") return false;
    const ext = await getExtractor();
    if (!ext) return false;

    // 1. Load cached embeddings for labeled items from disk if available
    const savedVecs = new Map();
    if (this.indexFile && fs.existsSync(this.indexFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.indexFile, "utf8"));
        if (data.model === DEFAULT_MODEL && Array.isArray(data.items)) {
          for (const it of data.items) {
            if (it.text && Array.isArray(it.vec)) savedVecs.set(it.text, Float32Array.from(it.vec));
          }
        }
      } catch {}
    }

    // 2. Embed labeled examples (deduplicated by text)
    let dirty = false;
    const seen = new Set();
    for (const item of labeledItems) {
      if (!item.expected?.topic || !item.text) continue;
      const text = buildEmbedText(item, item.text);
      if (seen.has(text)) continue;
      seen.add(text);
      let vec = savedVecs.get(text);
      if (!vec) {
        vec = await embed(text);
        if (vec) { savedVecs.set(text, vec); dirty = true; }
      }
      if (!vec) continue;
      this._push({
        id: item.message_id,
        text,
        raw: item.text,
        vec,
        topic: item.expected.topic,
        sentiment: item.expected.sentiment || "neutral",
        priority: item.expected.priority || "low",
        confidence: 0.95,
        is_ambiguous: Boolean(item.expected.is_ambiguous),
        source: "train",
      });
    }

    if (dirty && this.indexFile) {
      try {
        fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
        const serialized = [...savedVecs.entries()].map(([text, vec]) => ({ text, vec: Array.from(vec) }));
        fs.writeFileSync(this.indexFile, JSON.stringify({ model: DEFAULT_MODEL, items: serialized }));
      } catch (e) {
        console.warn(`[vector] could not save index: ${e.message}`);
      }
    }

    // 3. Load self-learned cache from previous sessions
    if (this.cacheFile && fs.existsSync(this.cacheFile)) {
      for (const line of fs.readFileSync(this.cacheFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e.text && Array.isArray(e.vec) && e.topic) {
            this._push({ ...e, vec: Float32Array.from(e.vec), source: "cache" });
          }
        } catch {}
      }
    }

    this.ready = true;
    return true;
  }

  _push(entry) {
    if (this.byText.has(entry.text)) return;
    this.byText.set(entry.text, entry);
    this.entries.push(entry);
  }

  /** Embed text and return { vec, matches: top-k sorted by cosine similarity }. */
  async search(text, k = 3, excludeId = null) {
    if (!this.ready) return { vec: null, matches: [] };
    const vec = await embed(text);
    if (!vec) return { vec: null, matches: [] };
    const scored = [];
    for (const e of this.entries) {
      if (excludeId && e.id === excludeId) continue;
      const similarity = cosine(vec, e.vec);
      scored.push({ ...e, similarity });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return { vec, matches: scored.slice(0, k) };
  }

  /** Step 4 self-learning: cache high-confidence, non-ambiguous LLM results for instant Step 3 hits. */
  addLearned({ id, text, raw, vec, topic, sentiment, priority, confidence, is_ambiguous }) {
    if (!this.ready || !vec || !text || !topic) return false;
    if (is_ambiguous || (confidence ?? 0) < 0.88) return false;
    if (this.byText.has(text)) return false;
    const entry = { id, text, raw: raw || text, vec, topic, sentiment, priority: priority || "low", confidence, is_ambiguous: false, source: "cache" };
    this._push(entry);
    if (this.cacheFile) {
      try {
        fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
        fs.appendFileSync(this.cacheFile, JSON.stringify({ ...entry, vec: Array.from(vec) }) + "\n");
      } catch {}
    }
    return true;
  }

  get size() {
    return this.entries.length;
  }
}
