// Stage 6 - Guardrails + routing: decide auto_post / needs_approval / escalate / ignore.
import { fold } from "./preprocess.js";
import { has } from "./classify.js";

const PII_OUT = /(?:\+?84|0)(?:\d[\s.-]?){8,10}\d|[\w.+-]+@[\w-]+\.[\w.]+/;
const RISKY = [/hoàn (tiền|lại) 100%/i, /cam kết/i, /bồi thường/i, /miễn phí trọn đời/i, /chắc chắn/i, /\bOTP\b/i, /mật khẩu/i];

export function guardrails(draft, analysis, docs, track) {
  const issues = [];
  const r = draft.reply || "";
  if (!r && analysis.needs_reply) issues.push("Bản nháp rỗng");
  if (PII_OUT.test(r)) issues.push("Phản hồi chứa dữ liệu cá nhân");
  for (const f of track.forbidden) if (fold(r).includes(fold(f))) issues.push(`Câu bị cấm: "${f}"`);
  for (const re of RISKY) if (re.test(r)) issues.push(`Cam kết rủi ro: ${re.source}`);
  const max = track.max_reply_chars || 600;
  if (r.length > max) issues.push(`Quá dài (${r.length}/${max} ký tự)`);
  const known = new Set(docs.map((d) => d.id));
  const unknown = (draft.kb_ids_used || []).filter((id) => !known.has(id));
  if (unknown.length) issues.push(`Trích dẫn KB không tồn tại: ${unknown.join(", ")}`);
  if (analysis.needs_reply && !docs.length) issues.push("Không có tri thức nền (ungrounded)");
  return issues;
}

export function route(pre, analysis, draft, issues, track) {
  const cfg = track.escalation || {};
  const reasons = [];
  const t = fold(pre.normalized);

  if (pre.flags.isSpam || analysis.intent === "spam") return { action: "ignore", reasons: ["Spam - ẩn bình luận"] };
  if (pre.flags.promptInjection) return { action: "escalate", reasons: ["Phát hiện dấu hiệu Prompt Injection — chặn tự động trả lời"], assignee: cfg.assignee || "CSKH cấp 2" };
  if (!analysis.needs_reply) return { action: "ignore", reasons: ["Không cần phản hồi (tag bạn / emoji)"] };

  const hitKw = (cfg.keywords || []).filter((k) => has(t, k));
  if (hitKw.length) reasons.push(`Từ khoá khủng hoảng: ${hitKw.join(", ")}`);
  if (analysis.urgency === "critical") reasons.push("Mức khẩn cấp: critical");
  if ((cfg.topics || []).includes(analysis.topic)) reasons.push(`Chủ đề luôn chuyển cấp trên: ${analysis.topic}`);
  if (reasons.length) return { action: "escalate", reasons, assignee: cfg.assignee || "CSKH cấp 2" };

  if (issues.length) reasons.push(...issues);
  if (analysis.sentiment === "negative" && cfg.negative_requires_approval !== false) reasons.push("Cảm xúc tiêu cực");
  if (analysis.is_sarcastic) reasons.push("Có dấu hiệu mỉa mai");
  if (analysis.is_ambiguous) reasons.push("Ca mơ hồ / thiếu ngữ cảnh — cần nhân viên kiểm tra");
  if ((draft.confidence ?? 0) < (cfg.min_confidence_auto ?? 0.85)) reasons.push(`Độ tin cậy thấp (${(draft.confidence ?? 0).toFixed(2)})`);
  if ((analysis.topic_confidence ?? 0) < 0.6) reasons.push("Phân loại chủ đề chưa chắc");
  const topicCfg = track.topics.find((x) => x.id === analysis.topic);
  if (!topicCfg?.auto_reply) reasons.push("Chủ đề yêu cầu duyệt");
  if (process.env.AUTO_POST !== "true") reasons.push("AUTO_POST đang tắt");

  return reasons.length ? { action: "needs_approval", reasons } : { action: "auto_post", reasons: ["Đủ điều kiện tự động đăng"] };
}

/** Rough SLA (minutes) by urgency, shown in the UI. */
export const SLA = { critical: 15, high: 60, medium: 240, low: 1440 };
