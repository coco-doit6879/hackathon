// "Bản tin tình hình": a short situation report over the last N hours of analysed comments, for the social team lead.
// The numbers come from code (digest); the LLM only writes them up. Every point must cite message_ids from the
// digest - ids the model invents are dropped, and a point left with no evidence is dropped too.
import { z } from "zod";
import { llmEnabled, structured } from "./llm.js";
import { detectHotspots } from "./hotspots.js";

const ISSUES = ["playback_error", "billing_refund", "account_security", "customer_service", "promotion", "schedule_release", "copyright", "spoiler"];
const RANK = { urgent: 0, high: 1, medium: 2, low: 3 };

/** records: [{ result, item }] as stored by the server. */
export function digest(records, { hours = 6 } = {}) {
  const real = records.filter((x) => !String(x.result.message_id).startsWith("DEMO_") && Date.parse(x.item.created_at));
  if (!real.length) return null;
  const until = Math.max(...real.map((x) => Date.parse(x.item.created_at)));
  const since = until - hours * 3600e3;
  const win = real.filter((x) => Date.parse(x.item.created_at) > since);
  const prev = real.filter((x) => { const t = Date.parse(x.item.created_at); return t > since - hours * 3600e3 && t <= since; });
  const r = (x) => x.result;
  const tally = (list, f) => list.reduce((m, x) => { const k = f(x); if (k) m[k] = (m[k] || 0) + 1; return m; }, {});
  const complaints = (list) => list.filter((x) => !r(x).is_spam && ISSUES.includes(r(x).topic) && ["negative", "mixed"].includes(r(x).sentiment));
  const films = Object.entries(tally(complaints(win), (x) => r(x).film_title)).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const top = win.filter((x) => !r(x).is_spam && ["urgent", "high"].includes(r(x).priority))
    .sort((a, b) => RANK[r(a).priority] - RANK[r(b).priority] || r(b).confidence - r(a).confidence);
  // one example per (topic, text) so the model sees variety, not 10 copies of the same complaint
  const seen = new Set(), examples = [];
  for (const x of [...top, ...complaints(win)]) { const k = `${r(x).topic}|${x.item.text}`; if (seen.has(k)) continue; seen.add(k); examples.push(x); if (examples.length >= 14) break; }
  const facts = [...new Map(win.filter((x) => r(x).grounding?.superseded?.length || r(x).grounding?.mismatch).map((x) => [r(x).grounding.answer, x])).values()].slice(0, 3);
  return {
    window: { hours, since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    total: win.length, previous_total: prev.length,
    spam: win.filter((x) => r(x).is_spam).length, ambiguous: win.filter((x) => r(x).is_ambiguous).length,
    by_priority: tally(win, (x) => r(x).priority),
    complaints_by_topic: tally(complaints(win), (x) => r(x).topic),
    complaints_by_topic_previous: tally(complaints(prev), (x) => r(x).topic),
    by_action: tally(win, (x) => r(x).action),
    top_films: films.map(([title, n]) => ({ title, complaints: n })),
    // hotspots need the history before the window for their baseline
    alerts: detectHotspots(real.map((x) => ({ message_id: r(x).message_id, created_at: x.item.created_at, text: x.item.text, platform: x.item.platform, film_id: r(x).film_id, film_title: r(x).film_title, topic: r(x).topic, sentiment: r(x).sentiment, is_spam: r(x).is_spam })))
      .slice(0, 4).map((a) => ({ what: a.kind === "film" ? `phim ${a.film_title}` : a.label, count: a.count, baseline: a.baseline, codes: a.codes, message_ids: a.message_ids.slice(-4) })),
    examples: examples.map((x) => ({ message_id: r(x).message_id, text: x.item.text, topic: r(x).topic, sentiment: r(x).sentiment, priority: r(x).priority, film: r(x).film_title, action: r(x).action })),
    schedule_facts: facts.map((x) => ({ message_id: r(x).message_id, fact: r(x).grounding.answer })),
  };
}

const SCHEMA = z.object({
  headline: z.string().describe("one Vietnamese sentence: the single most important thing right now"),
  points: z.array(z.object({
    severity: z.enum(["critical", "warning", "info"]),
    text: z.string().describe("Vietnamese, one or two sentences, with the numbers from the digest"),
    message_ids: z.array(z.string()).describe("message_ids from the digest that support this point"),
  })).describe("3 to 5 points, most severe first"),
  actions: z.array(z.object({
    owner: z.string().describe("team: CSKH, Kỹ thuật, Thanh toán, Bảo mật, Pháp lý, Nội dung, Social"),
    text: z.string().describe("Vietnamese, a concrete next step"),
    message_ids: z.array(z.string()),
  })).describe("2 to 4 actions"),
});

export async function writeBrief(d, track) {
  if (!d) return { headline: "Chưa có bình luận nào để tổng hợp.", points: [], actions: [], engine: "rules" };
  const ids = new Set([...d.examples.map((e) => e.message_id), ...d.alerts.flatMap((a) => a.message_ids), ...d.schedule_facts.map((f) => f.message_id)]);
  const keep = (list) => list.map((p) => ({ ...p, message_ids: [...new Set(p.message_ids)].filter((id) => ids.has(id)).slice(0, 4) })).filter((p) => p.message_ids.length);
  if (llmEnabled()) {
    try {
      const out = await structured({
        schema: SCHEMA, effort: "low", maxTokens: 2000,
        system: `You write a short situation brief for the ${track.brand?.name || "LumaPlay"} social media lead, in Vietnamese (tiếng Việt có dấu).\n` +
          `Use only the facts and numbers in the digest. Never invent numbers, films or message_ids. Compare with the previous window when it matters.\n` +
          `Be concrete: name the actual problem ("3 người báo bị người lạ đăng nhập", "lỗi V502 trên phim X"), the film and the error code, never generic phrases like "các vấn đề kỹ thuật".\n` +
          `The headline names the single most serious concrete problem with its number.\n` +
          `severity: critical = account security, money taken twice, data leak, or a hotspot alert; warning = other complaints that grew or repeat; info = everything else.\n` +
          `Each action: one owner team (Bảo mật, Thanh toán, Kỹ thuật, CSKH, Pháp lý, Nội dung, Social) and one concrete step.\n` +
          `Brand rules: never ask for OTP/passwords publicly, never promise refunds, legal/security go to the specialist team, outdated schedules must not be quoted.\n` +
          `A draft written by rules from the same digest is included: keep its facts, improve the wording, merge duplicates, add insight from the examples.`,
        user: JSON.stringify({ draft: ruleBrief(d), digest: d }),
      });
      let points = keep(out.points), actions = keep(out.actions);
      // a small model sometimes writes one point only: top up from the rule draft with what it did not cover
      if (points.length < 3) {
        const cited = new Set(points.flatMap((p) => p.message_ids));
        points = [...points, ...ruleBrief(d).points.filter((p) => !p.message_ids.some((id) => cited.has(id)))].slice(0, 5);
      }
      if (points.length) return { headline: out.headline, points, actions, engine: "llm", digest: d };
    } catch (e) { console.error(`brief: ${e.message}`); }
  }
  return { ...ruleBrief(d), engine: "rules", digest: d };
}

// no model: the same digest, written by templates
function ruleBrief(d) {
  const LABEL = { playback_error: "lỗi phát", billing_refund: "thanh toán / hoàn tiền", account_security: "bảo mật tài khoản", customer_service: "chăm sóc khách hàng", promotion: "mã khuyến mãi", schedule_release: "lịch phát", copyright: "bản quyền", spoiler: "spoiler" };
  const ex = (topic) => d.examples.filter((e) => e.topic === topic).map((e) => e.message_id).slice(0, 3);
  const points = [];
  for (const a of d.alerts) points.push({ severity: "critical", text: `Điểm nóng ${a.what}: ${a.count} phàn nàn trong ${d.window.hours} giờ (mức thường ${a.baseline ?? "–"}).`, message_ids: a.message_ids });
  for (const [t, n] of Object.entries(d.complaints_by_topic).sort((a, b) => b[1] - a[1]).slice(0, 3)) {
    const before = d.complaints_by_topic_previous[t] || 0;
    points.push({ severity: t === "account_security" ? "critical" : "warning", text: `${n} phàn nàn về ${LABEL[t] || t} (${d.window.hours} giờ trước đó: ${before}).`, message_ids: ex(t) });
  }
  for (const f of d.schedule_facts) points.push({ severity: "info", text: f.fact, message_ids: [f.message_id] });
  const actions = [];
  if (d.complaints_by_topic.account_security) actions.push({ owner: "Bảo mật", text: "Liên hệ riêng các tài khoản báo bị đổi mật khẩu / đăng nhập lạ, không hỏi OTP công khai.", message_ids: ex("account_security") });
  if (d.complaints_by_topic.billing_refund) actions.push({ owner: "Thanh toán", text: "Tra soát các giao dịch bị trừ tiền, chưa cam kết hoàn tiền công khai.", message_ids: ex("billing_refund") });
  if (d.complaints_by_topic.playback_error) actions.push({ owner: "Kỹ thuật", text: "Kiểm tra các mã lỗi đang được báo và cập nhật trạng thái cho người xem.", message_ids: ex("playback_error") });
  if (d.schedule_facts.length) actions.push({ owner: "Social", text: "Gỡ hoặc sửa bài đăng còn ghi lịch cũ, trả lời theo lịch hiện hành.", message_ids: d.schedule_facts.map((f) => f.message_id) });
  return {
    headline: `${d.total} bình luận trong ${d.window.hours} giờ qua (trước đó ${d.previous_total}); ${d.by_priority.urgent || 0} khẩn cấp, ${d.by_priority.high || 0} ưu tiên cao, ${d.spam} spam.`,
    points: points.filter((p) => p.message_ids.length).slice(0, 5), actions: actions.filter((a) => a.message_ids.length).slice(0, 4),
  };
}
