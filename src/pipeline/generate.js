// Stage 5 - Response generation grounded on retrieved KB, in the brand voice of the track.
import { z } from "zod";
import { llmEnabled, structured } from "../llm.js";

const ReplySchema = z.object({
  reply: z.string().describe("the public reply to post under the comment"),
  kb_ids_used: z.array(z.string()).describe("ids of KB chunks the reply relies on"),
  confidence: z.number().describe("0..1 - how sure the reply is correct and complete given the KB"),
  move_to_private: z.boolean().describe("true if the case needs account details / personal data -> continue in inbox"),
  private_message: z.string().describe("optional inbox message to send if move_to_private, else empty"),
  internal_note: z.string().describe("short note for the human moderator, Vietnamese"),
});

export async function generate(pre, item, analysis, docs, track, ctx = {}) {
  if (!analysis.needs_reply) {
    return { reply: "", kb_ids_used: [], confidence: 1, move_to_private: false, private_message: "", internal_note: "Không cần phản hồi", engine: "rule" };
  }
  if (llmEnabled()) {
    try {
      const kbText = docs.length
        ? docs.map((d) => `[${d.id}] ${d.title}\n${d.body}`).join("\n\n")
        : "(no relevant knowledge found)";
      const platform = track.platform_rules?.[item.platform] || track.platform_rules?.default || "";
      const result = await structured({
        schema: ReplySchema,
        effort: "medium",
        system:
          `You are the social media responder for "${track.brand.name}". Track: ${track.name}.\n` +
          `Voice: ${track.brand.voice}\n` +
          `Address the customer as: ${track.brand.pronoun || "bạn"}. Refer to the brand as: ${track.brand.self || "mình"}.\n` +
          `Signature (append if natural): ${track.brand.signature || ""}\n\n` +
          `Rules:\n${track.reply_rules.map((r) => `- ${r}`).join("\n")}\n` +
          `- Use ONLY facts from the knowledge base below. If the KB does not cover it, say you will check and move to inbox; never invent prices, dates, policies, links or promises.\n` +
          `- Never repeat personal data (phone, email, card). Never ask for passwords/OTP.\n` +
          `- Never say: ${track.forbidden.join("; ")}\n` +
          (platform ? `- Platform style: ${platform}\n` : "") +
          `\nPlaybook for this topic: ${track.topics.find((t) => t.id === analysis.topic)?.playbook || "-"}\n` +
          `\nKNOWLEDGE BASE:\n${kbText}`,
        user:
          `Comment by ${item.author || "khách hàng"} on ${item.platform || "facebook"}:\n"${pre.masked}"\n\n` +
          (item.post_context ? `Post context: ${item.post_context}\n` : "") +
          (ctx.thread?.length ? `Thread so far:\n${ctx.thread.join("\n")}\n` : "") +
          `Analysis: topic=${analysis.topic}, sentiment=${analysis.sentiment}, emotion=${analysis.emotion}, intent=${analysis.intent}, urgency=${analysis.urgency}${analysis.is_sarcastic ? ", sarcastic" : ""}.\n` +
          (ctx.feedback ? `Moderator feedback on the previous draft - apply it: ${ctx.feedback}\n` : "") +
          `Write the reply in ${pre.lang === "vi" ? "Vietnamese" : "the customer's language"}.`,
      });
      return applyPiiPrivacy({ ...result, engine: "llm" }, pre);
    } catch (e) {
      return applyPiiPrivacy({ ...mockGenerate(item, analysis, docs, track), engine: "mock", llm_error: e.message }, pre);
    }
  }
  return applyPiiPrivacy({ ...mockGenerate(item, analysis, docs, track), engine: "mock" }, pre);
}

function applyPiiPrivacy(draft, pre) {
  if (!pre?.has_pii || !draft?.reply) return draft;
  const notice = "Để bảo vệ thông tin cá nhân (SĐT/email), LumaPlay đã ẩn bình luận của bạn — vui lòng kiểm tra Inbox để được hỗ trợ ngay nhé!";
  const hasNotice = /ẩn bình luận|bảo vệ thông tin/i.test(draft.reply);
  return {
    ...draft,
    reply: hasNotice ? draft.reply : `${notice} ${draft.reply}`,
    move_to_private: true,
    internal_note: `${draft.internal_note ? draft.internal_note + " · " : ""}Phát hiện PII (${pre.pii.join(", ")}) — đã chèn cảnh báo bảo mật`,
  };
}

/** Template reply so the pipeline works without an API key. */
export function mockGenerate(item, analysis, docs, track) {
  const name = item.author ? item.author.split(" ").at(-1) : "";
  const p = track.brand.pronoun || "bạn";
  const greet = `Chào ${p}${name ? " " + name : ""},`;
  const tone = {
    negative: `${track.brand.self || "Mình"} rất xin lỗi vì trải nghiệm chưa tốt này.`,
    mixed: `Cảm ơn ${p} đã góp ý thẳng thắn.`,
    positive: `Cảm ơn ${p} rất nhiều vì đã ủng hộ!`,
    neutral: `Cảm ơn ${p} đã quan tâm.`,
  }[analysis.sentiment];
  const fact = docs[0] ? docs[0].body.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ") : "";
  const priv = analysis.sentiment === "negative" || !docs.length;
  const close = priv
    ? `${p[0].toUpperCase() + p.slice(1)} vui lòng inbox fanpage mã tài khoản/đơn hàng để ${track.brand.self?.toLowerCase() || "mình"} kiểm tra ngay nhé.`
    : "";
  const reply = [greet, tone, fact, close, track.brand.signature].filter(Boolean).join(" ");
  return {
    reply,
    kb_ids_used: docs[0] ? [docs[0].id] : [],
    confidence: docs[0] ? Math.min(0.9, 0.5 + docs[0].score / 20) : 0.3,
    move_to_private: priv,
    private_message: "",
    internal_note: docs.length ? `Dựa trên ${docs[0].id}` : "Không tìm thấy tri thức phù hợp - cần người kiểm tra",
  };
}
