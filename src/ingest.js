// Turn an organiser's file (CSV / Excel / JSON) into pipeline items. Shared by the CLI and the dashboard upload.
import { readSheet } from "read-excel-file/node";
import { fold } from "./pipeline/preprocess.js";

export function parseCsv(src) {
  // Excel in VN locale often saves ";"-separated CSV
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ";" : ",";
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && src[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Column names we recognise, compared after folding diacritics / case / separators
const COLUMNS = {
  text: ["text", "comment", "content", "message", "noi dung", "binh luan", "comment text", "noi dung binh luan", "body"],
  author: ["author", "name", "user", "username", "ten", "ho ten", "nguoi dung", "tac gia", "khach hang"],
  platform: ["platform", "source", "kenh", "nen tang", "nguon"],
  created_at: ["created at", "timestamp", "time", "date", "datetime", "thoi gian", "ngay", "ngay gio", "created time"],
  post_context: ["post context", "post", "bai viet", "bai dang", "post content"],
  comment_id: ["comment id", "id binh luan"],
  thread_id: ["thread id", "parent id"],
  topic: ["topic", "chu de", "label", "nhan", "category"],
  sentiment: ["sentiment", "cam xuc", "sac thai"],
  expected: ["expected"],
};
const key = (h) => fold(String(h ?? "")).replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();

/** 2-D table (first row = header) -> items. Returns { items, mapping, skipped }. */
export function tableToItems(table) {
  const rows = table.filter((r) => r.some((c) => c !== null && c !== undefined && String(c).trim() !== ""));
  if (!rows.length) return { items: [], mapping: {}, skipped: 0 };
  const head = rows[0].map(key);
  const col = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    const i = head.findIndex((h) => names.includes(h));
    if (i >= 0) col[field] = i;
  }
  // Second pass: header contains a known name as whole words ("Tên khách hàng", "Nội dung comment").
  // ids first, so "ID bình luận" is not taken as the text column.
  const used = () => new Set(Object.values(col));
  for (const field of ["comment_id", "thread_id", ...Object.keys(COLUMNS)]) {
    if (col[field] !== undefined) continue;
    const i = head.findIndex((h, j) => !used().has(j) && COLUMNS[field].some((n) => ` ${h} `.includes(` ${n} `)));
    if (i >= 0) col[field] = i;
  }
  // No recognised text column: take the column with the longest average content
  if (col.text === undefined) {
    const avg = head.map((_, i) => rows.slice(1).reduce((s, r) => s + String(r[i] ?? "").length, 0));
    col.text = avg.indexOf(Math.max(...avg));
  }
  const cell = (r, f) => (col[f] === undefined ? undefined : r[col[f]]);
  let skipped = 0;
  const items = rows.slice(1).flatMap((r) => {
    const text = String(cell(r, "text") ?? "").trim();
    if (!text) { skipped++; return []; }
    const t = cell(r, "created_at");
    const created = t instanceof Date ? t : t ? new Date(typeof t === "number" && t < 1e7 ? (t - 25569) * 864e5 : t) : null; // number = Excel serial date
    const topic = cell(r, "topic"), sentiment = cell(r, "sentiment");
    return [{
      text,
      author: String(cell(r, "author") ?? "").trim() || undefined,
      platform: String(cell(r, "platform") ?? "").trim().toLowerCase() || undefined,
      post_context: cell(r, "post_context") ? String(cell(r, "post_context")) : undefined,
      comment_id: cell(r, "comment_id") ? String(cell(r, "comment_id")) : undefined,
      thread_id: cell(r, "thread_id") ? String(cell(r, "thread_id")) : undefined,
      created_at: created && !isNaN(created) ? created.toISOString() : undefined,
      expected: typeof cell(r, "expected") === "object" && cell(r, "expected") ? cell(r, "expected") : topic || sentiment ? { topic: topic ? String(topic).trim() : undefined, sentiment: sentiment ? String(sentiment).trim().toLowerCase() : undefined } : undefined,
    }];
  });
  return { items, mapping: Object.fromEntries(Object.entries(col).map(([f, i]) => [f, rows[0][i]])), skipped };
}

/** Parse an uploaded/loaded file by its name. buf: Buffer. */
export async function parseFile(name, buf) {
  const ext = (name.match(/\.(\w+)$/)?.[1] || "").toLowerCase();
  if (ext === "xlsx") return tableToItems(await readSheet(buf));
  if (ext === "xls") throw Object.assign(new Error("File .xls (Excel 97-2003) chưa hỗ trợ: mở bằng Excel và lưu lại dạng .xlsx hoặc .csv"), { code: 400 });
  const src = buf.toString("utf8").replace(/^﻿/, "");
  if (ext === "json" || /^\s*[[{]/.test(src)) {
    const data = JSON.parse(src);
    const list = Array.isArray(data) ? data : data.items || data.comments || data.data || [];
    // array of objects -> header row from the union of keys
    const cols = [...new Set(list.flatMap((o) => Object.keys(o)))];
    return tableToItems([cols, ...list.map((o) => cols.map((c) => o[c]))]);
  }
  return tableToItems(parseCsv(src));
}
