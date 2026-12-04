// Stage 7 - Publish. "mock" writes to data/posted.jsonl. "facebook" replies via the Graph API
// when the item carries a real comment id and FB_PAGE_TOKEN is set.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.js";

export async function publish(item, reply) {
  const mode = process.env.PUBLISH_MODE || "mock";
  if (mode === "facebook" && item.input.comment_id && process.env.FB_PAGE_TOKEN) {
    const v = process.env.FB_GRAPH_VERSION || "v21.0";
    const res = await fetch(`https://graph.facebook.com/${v}/${item.input.comment_id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: reply, access_token: process.env.FB_PAGE_TOKEN }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`Facebook: ${body.error?.message || res.status}`);
    return { channel: "facebook", remote_id: body.id };
  }
  fs.appendFileSync(path.join(ROOT, "data", "posted.jsonl"),
    JSON.stringify({ at: new Date().toISOString(), id: item.id, platform: item.input.platform, reply }) + "\n");
  return { channel: "mock" };
}
