// Hotspot / incident alerts: a burst of complaints about the same problem (or the same film) in a short
// window is one incident for the team, not N separate tickets.
// Rule per key (topic, or topic + film):  count(last window) >= min  AND  count >= ratio x baseline,
// where baseline = average count of the same key over the previous `baselineWindows` windows.
// "Now" is the newest comment's time, so replaying the organisers' October data behaves like live.
import { fold } from "./pipeline/preprocess.js";

export const ISSUE_TOPICS = ["playback_error", "billing_refund", "account_security", "customer_service", "promotion", "schedule_release"];
const LABEL = { playback_error: "Lỗi phát / kỹ thuật", billing_refund: "Thanh toán / hoàn tiền", account_security: "Bảo mật tài khoản", customer_service: "Chăm sóc khách hàng", promotion: "Mã khuyến mãi lỗi", schedule_release: "Lịch phát sai / thiếu tập" };
const CODES = /\b(v\d{3}|e\d{3})\b/g;

/**
 * records: [{ message_id, created_at, topic, sentiment, is_spam, film_id, film_title, text, platform, priority }]
 * returns [{ key, level, topic, label, film_id, film_title, count, baseline, ratio, since, until, codes, platforms, sample, message_ids }]
 */
export function detectHotspots(records, { windowMin = 360, baselineWindows = 6, min = 4, ratio = 2.5, filmMin = 4, filmWindowMin = 1440 } = {}) {
  const rel = records.filter((r) => !r.is_spam && ISSUE_TOPICS.includes(r.topic) && (r.sentiment === "negative" || r.sentiment === "mixed") && Date.parse(r.created_at));
  if (!rel.length) return [];
  const now = Math.max(...rel.map((r) => Date.parse(r.created_at)));
  const W = windowMin * 60e3;
  const out = [];
  const describe = (list) => {
    const codes = {}, platforms = {};
    for (const r of list) { for (const c of fold(r.text || "").match(CODES) || []) codes[c.toUpperCase()] = (codes[c.toUpperCase()] || 0) + 1; platforms[r.platform] = (platforms[r.platform] || 0) + 1; }
    const ts = list.map((r) => Date.parse(r.created_at));
    return { codes, platforms, since: new Date(Math.min(...ts)).toISOString(), until: new Date(Math.max(...ts)).toISOString(), sample: list.slice(-3).map((r) => r.text), message_ids: list.map((r) => r.message_id) };
  };

  // 1. topic spikes against their own recent baseline
  for (const topic of ISSUE_TOPICS) {
    const mine = rel.filter((r) => r.topic === topic);
    const inWin = mine.filter((r) => now - Date.parse(r.created_at) < W);
    const prev = Array.from({ length: baselineWindows }, (_, k) => mine.filter((r) => { const d = now - Date.parse(r.created_at); return d >= (k + 1) * W && d < (k + 2) * W; }).length);
    const baseline = prev.reduce((a, b) => a + b, 0) / baselineWindows;
    if (inWin.length >= Math.max(min, Math.ceil(ratio * baseline))) {
      out.push({ key: `topic:${topic}`, kind: "topic", level: topic === "account_security" || inWin.length >= 2 * Math.max(min, ratio * baseline) ? "critical" : "warning",
        topic, label: LABEL[topic], count: inWin.length, baseline: Number(baseline.toFixed(2)), ratio: baseline ? Number((inWin.length / baseline).toFixed(1)) : null, window_min: windowMin, ...describe(inWin) });
    }
  }
  // 2. one film collecting complaints (same title, any issue topic) within a day
  const FW = filmWindowMin * 60e3;
  const byFilm = new Map();
  for (const r of rel) if (r.film_id && now - Date.parse(r.created_at) < FW) byFilm.set(r.film_id, [...(byFilm.get(r.film_id) || []), r]);
  for (const [film_id, list] of byFilm) {
    if (list.length < filmMin) continue;
    const topics = {}; for (const r of list) topics[r.topic] = (topics[r.topic] || 0) + 1;
    const top = Object.entries(topics).sort((a, b) => b[1] - a[1])[0][0];
    out.push({ key: `film:${film_id}`, kind: "film", level: list.length >= 2 * filmMin ? "critical" : "warning", topic: top, label: LABEL[top], film_id, film_title: list[0].film_title, topics, count: list.length, window_min: filmWindowMin, ...describe(list) });
  }
  return out.sort((a, b) => (a.level === b.level ? b.count - a.count : a.level === "critical" ? -1 : 1));
}
