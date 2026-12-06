// Worker thread for parallel local MiniLM-L12-v2 embeddings (keeps main WebSocket event loop non-blocking).
import { parentPort, workerData } from "node:worker_threads";

const modelName = workerData?.model || "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
let extractor = null;

async function init() {
  const { pipeline, env } = await import("@xenova/transformers");
  env.allowLocalModels = true;
  if (workerData?.cacheDir) env.cacheDir = workerData.cacheDir;
  extractor = await pipeline("feature-extraction", modelName, { quantized: true });
  parentPort.postMessage({ type: "ready" });
}

parentPort.on("message", async (msg) => {
  if (!msg || typeof msg.id !== "number") return;
  try {
    if (!extractor) await init();
    const clean = String(msg.text || "").trim().slice(0, 512);
    if (!clean) return parentPort.postMessage({ id: msg.id, vec: null });
    const out = await extractor(clean, { pooling: "mean", normalize: true });
    const vec = Float32Array.from(out.data);
    // Transfer underlying ArrayBuffer with zero-copy back to main thread
    parentPort.postMessage({ id: msg.id, vec }, [vec.buffer]);
  } catch (e) {
    parentPort.postMessage({ id: msg.id, error: e.message });
  }
});

init().catch((e) => parentPort.postMessage({ type: "error", error: e.message }));
