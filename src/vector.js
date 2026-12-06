// Local multilingual vector embedding + cosine similarity cache (Step 3 & Step 4 self-learning).
// Uses a multi-threaded node:worker_threads pool running Xenova/paraphrase-multilingual-MiniLM-L12-v2
// so parallel WebSocket bursts embed across multiple CPU cores without blocking the main event loop.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

const DEFAULT_MODEL = process.env.EMBED_MODEL || "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
// 1 dedicated OS worker thread keeps embeddings off the main WebSocket loop while letting ONNX Runtime
// use its own internal C++ threadpool safely (avoids Node 24 multi-isolate N-API races in onnxruntime-node).
const DEFAULT_THREADS = 1;

class WorkerPool {
  constructor(size = DEFAULT_THREADS) {
    this.size = size;
    this.workers = [];
    this.rr = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
    this.failed = false;
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise((resolve) => {
      let readyCount = 0;
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (!ok) this.failed = true;
        resolve(ok);
      };
      const workerUrl = new URL("./vector-worker.js", import.meta.url);
      for (let i = 0; i < this.size; i++) {
        try {
          const w = new Worker(workerUrl, {
            workerData: { model: DEFAULT_MODEL, cacheDir: process.env.HF_CACHE_DIR || null },
          });
          w.unref(); // never keep process alive during CLI / unit tests
          w.on("message", (msg) => {
            if (msg?.type === "ready") {
              readyCount++;
              if (readyCount === this.size) finish(true);
              return;
            }
            if (msg?.type === "error") {
              console.warn(`[vector-worker] init error: ${msg.error}`);
              finish(false);
              return;
            }
            const cb = this.pending.get(msg?.id);
            if (!cb) return;
            this.pending.delete(msg.id);
            if (msg.error) cb.resolve(null);
            else cb.resolve(msg.vec ? new Float32Array(msg.vec) : null);
          });
          w.on("error", (e) => {
            console.warn(`[vector-worker] crash: ${e.message}`);
            finish(false);
          });
          this.workers.push(w);
        } catch (e) {
          console.warn(`[vector-worker] spawn failed: ${e.message}`);
          finish(false);
          break;
        }
      }
      if (!this.workers.length) finish(false);
    });
    return this.readyPromise;
  }

  embed(text) {
    if (this.failed || !this.workers.length) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve });
      const w = this.workers[this.rr++ % this.workers.length];
      w.postMessage({ id, text });
    });
  }

  get threadCount() {
    return this.failed ? 0 : this.workers.length;
  }
}

let pool = null;

export async function getPool() {
  if (process.env.VECTOR_DISABLED === "true") return null;
  if (!pool) {
    const n = Number(process.env.VECTOR_WORKERS || DEFAULT_THREADS);
    pool = new WorkerPool(Math.max(1, Math.min(6, n)));
  }
  const ok = await pool.start();
  return ok ? pool : null;
}

export async function embed(text) {
  const p = await getPool();
  if (!p) return null;
  const clean = String(text || "").trim().slice(0, 512);
  if (!clean) return null;
  return p.embed(clean);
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
    this.threads = 0;
  }

  /** Load persisted base index + learned cache, and embed any new labeled examples in parallel across worker threads. */
  async init(labeledItems = []) {
    if (process.env.VECTOR_DISABLED === "true") return false;
    const p = await getPool();
    if (!p) return false;
    this.threads = p.threadCount;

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

    // 2. Embed labeled examples in parallel across worker threads (deduplicated by text)
    let dirty = false;
    const seen = new Set();
    const toEmbed = [];
    const uniqueItems = [];
    for (const item of labeledItems) {
      if (!item.expected?.topic || !item.text) continue;
      const text = buildEmbedText(item, item.text);
      if (seen.has(text)) continue;
      seen.add(text);
      uniqueItems.push({ item, text });
      if (!savedVecs.has(text)) toEmbed.push(text);
    }

    if (toEmbed.length) {
      const vecs = await Promise.all(toEmbed.map((t) => p.embed(t)));
      for (let i = 0; i < toEmbed.length; i++) {
        if (vecs[i]) { savedVecs.set(toEmbed[i], vecs[i]); dirty = true; }
      }
    }

    for (const { item, text } of uniqueItems) {
      const vec = savedVecs.get(text);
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

  /** Embed text on a worker thread and return { vec, matches: top-k sorted by cosine similarity }. */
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
      fs.promises.appendFile(this.cacheFile, JSON.stringify({ ...entry, vec: Array.from(vec) }) + "\n").catch(() => {});
    }
    return true;
  }

  get size() {
    return this.entries.length;
  }
}
