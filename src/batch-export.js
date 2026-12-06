// Batch processing & export keyed by message_id (M4).
import { runPipeline } from "./pipeline/index.js";

export function extractMessageId(item, fallbackIndex = 0) {
  return String(
    item?.message_id ??
    item?.business_event_id ??
    item?.id ??
    item?.comment_id ??
    `msg_${fallbackIndex + 1}`
  );
}

/** Deduplicate input records by message_id (keeps first occurrence). */
export function dedupeByMessageId(items) {
  const seen = new Set();
  const unique = [];
  let duplicates_removed = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const message_id = extractMessageId(it, i);
    if (seen.has(message_id)) {
      duplicates_removed++;
      continue;
    }
    seen.add(message_id);
    unique.push({ ...it, id: message_id, message_id });
  }
  return { unique, duplicates_removed };
}

/** Convert a pipeline result into a clean M4 export record keyed by message_id. */
export function toExportRecord(r) {
  const message_id = String(r.message_id || r.id || r.input?.comment_id || "");
  const conf = Number(r.analysis?.topic_confidence ?? 0);
  const isAmbiguous =
    Boolean(r.analysis?.is_ambiguous) ||
    conf < 0.7 ||
    Boolean(r.analysis?.is_sarcastic) ||
    r.decision?.action === "needs_approval";

  return {
    message_id,
    platform: r.input?.platform || "facebook",
    original_text: r.pre?.original ?? r.input?.text ?? "",
    normalized_text: r.pre?.normalized ?? "",
    is_spam: Boolean(r.pre?.flags?.isSpam),
    pii_detected: (r.pre?.pii || []).join("|"),
    topic: r.analysis?.topic || "",
    topic_confidence: conf,
    sentiment: r.analysis?.sentiment || "",
    sentiment_score: r.analysis?.sentiment_score ?? 0,
    emotion: r.analysis?.emotion || "",
    urgency: r.analysis?.urgency || "low",
    is_ambiguous: isAmbiguous,
    action: r.decision?.action || "",
    needs_reply: Boolean(r.analysis?.needs_reply),
    reply_draft: r.final_reply || r.draft?.reply || "",
    processed_at: r.processed_at || new Date().toISOString(),
  };
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatExport(results, format = "json") {
  // Deduplicate results by message_id as well
  const by_message_id = {};
  const records = [];
  for (const r of results) {
    const rec = toExportRecord(r);
    if (!rec.message_id || by_message_id[rec.message_id]) continue;
    by_message_id[rec.message_id] = rec;
    records.push(rec);
  }

  if (format === "csv") {
    const cols = [
      "message_id", "platform", "original_text", "normalized_text",
      "is_spam", "pii_detected", "topic", "topic_confidence",
      "sentiment", "sentiment_score", "emotion", "urgency",
      "is_ambiguous", "action", "needs_reply", "reply_draft", "processed_at",
    ];
    const lines = [cols.join(",")];
    for (const rec of records) {
      lines.push(cols.map((c) => csvCell(rec[c])).join(","));
    }
    return lines.join("\n");
  }

  return {
    generated_at: new Date().toISOString(),
    total: records.length,
    by_message_id,
    items: records,
  };
}

export async function runBatchExport(rawItems, track, { concurrency = 4 } = {}) {
  const { unique, duplicates_removed } = dedupeByMessageId(rawItems);
  const results = new Array(unique.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(unique.length, 1)) }, async () => {
      while (i < unique.length) {
        const k = i++;
        const r = await runPipeline(unique[k], track);
        r.message_id = unique[k].message_id;
        results[k] = r;
      }
    })
  );
  return {
    results,
    total_input: rawItems.length,
    unique_count: unique.length,
    duplicates_removed,
    export_json: formatExport(results, "json"),
    export_csv: formatExport(results, "csv"),
  };
}
