// Stage 2+3 - Topic classification + sentiment / emotion / urgency (one structured LLM call).
import { z } from "zod";
import { llmEnabled, structured } from "../llm.js";
import { fold } from "./preprocess.js";

const POS = ["tuyet", "hay qua", "thich", "cam on", "xin", "dinh", "yeu", "tot", "hai long", "ung ho", "dep", "ok roi", "chuyen nghiep", "10 diem", "great", "love", "awesome", "❤", "😍", "🥰", "👍", "🔥"];
const NEG = ["te", "lua", "lua dao", "chan", "loi", "buc", "that vong", "do", "khong duoc", "mat tien", "phot", "scam", "cham", "lag", "giat", "hoai", "van", "tu thoat", "hack", "sap", "mat ket noi", "doi hoan", "khong vao duoc", "quay vong", "chua nhan", "khong ap dung", "gian lan", "toi te", "kem", "tru tien", "khong ai tra loi", "worst", "bad", "😡", "🤬", "😤", "👎", "🙂"];
const SARCASM = /(tuyet voi|xuat sac|qua dinh|hay ghe).{0,40}(ma|nhung|chua|khong|giat|loi)|🙂|ghe,/;

/** whole-word match on diacritic-folded text ("han" must not match "chan") */
export function has(text, kw) {
  const k = fold(kw);
  if (!/[a-z0-9]/.test(k)) return text.includes(k);
  return new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}($|[^a-z0-9])`).test(text);
}

export function classifySchema(track) {
  const topicIds = track.topics.map((t) => t.id);
  return z.object({
    topic: z.enum(topicIds),
    topic_confidence: z.number().describe("0..1"),
    secondary_topics: z.array(z.enum(topicIds)),
    sentiment: z.enum(["positive", "neutral", "negative", "mixed"]),
    sentiment_score: z.number().describe("-1 (very negative) .. 1 (very positive)"),
    emotion: z.enum(["joy", "excitement", "gratitude", "curiosity", "confusion", "frustration", "anger", "disappointment", "sarcasm", "none"]),
    intent: z.enum(["question", "request", "complaint", "praise", "feedback", "participation", "tag_friend", "spam", "other"]),
    urgency: z.enum(["low", "medium", "high", "critical"]),
    needs_reply: z.boolean(),
    is_sarcastic: z.boolean(),
    is_ambiguous: z.boolean().describe("true ONLY if the comment lacks context even after reading the post context and thread"),
    key_entities: z.array(z.string()).describe("plan names, order ids, error codes, features, campaign names mentioned"),
    summary: z.string().describe("one short line in Vietnamese"),
  });
}

function formatProfile(profile) {
  if (!profile) return "";
  const parts = [];
  if (profile.display_alias) parts.push(`alias=${profile.display_alias}`);
  if (profile.is_brand_account) parts.push("official_brand_account=true");
  if (profile.moderation_note) parts.push(`moderation_note=${profile.moderation_note}`);
  return parts.length ? `User profile: ${parts.join(", ")}\n` : "";
}

export async function classify(pre, item, track, ctx = {}) {
  if (llmEnabled()) {
    try {
      const shots = fewShot(track, pre.original);
      const topics = track.topics.map((t) => `- ${t.id}: ${t.label} — ${t.description}`).join("\n");
      const result = await structured({
        schema: classifySchema(track),
        effort: "low",
        system:
          `You analyse social media comments for the brand "${track.brand.name}" (${track.name}).\n` +
          `Classify into exactly one of these topics:\n${topics}\n\n` +
          `Vietnamese social text often uses teencode, sarcasm ("dịch vụ tuyệt vời ghê, 3 ngày chưa ai trả lời"), and emojis; read the intent, not the surface words.\n` +
          `Context resolution (CRITICAL):\n` +
          `- ALWAYS combine the comment with "Post being commented on", "Earlier messages in this thread", and "User profile".\n` +
          `- Short/deictic comments like "giá sao vậy shop", "cái này xem được chưa", "vẫn bị như hôm qua" are NOT ambiguous if the post context or thread clarifies what they refer to — infer the topic from the combined context and set is_ambiguous=false.\n` +
          `- Set is_ambiguous=true ONLY when neither the comment nor the post/thread gives enough context to know what the user means; in that case keep needs_reply=true so staff can ask for clarification.\n` +
          `urgency scale (be conservative, most comments are low or medium):\n` +
          `- low: questions, praise, feedback, tagging friends, a problem already solved\n` +
          `- medium: one customer's problem or complaint (an error, lag, crash, slow support)\n` +
          `- high: strong anger, money lost/charged wrongly, account takeover, repeated failure over days\n` +
          `- critical: ONLY explicit legal threats, going to press/authorities, data leak/security breach, safety, or a confirmed mass outage\n` +
          `needs_reply=false only for spam, pure tags of friends with no question, or emoji-only reactions.` +
          (shots ? `\n\nLabeled examples from this brand (follow the same labeling):\n${shots}` : ""),
        user:
          `Platform: ${item.platform || "facebook"}\n` +
          formatProfile(item.profile) +
          `Post being commented on: ${item.post_context || "(none provided)"}\n` +
          (ctx.thread?.length ? `Earlier messages in this thread:\n${ctx.thread.join("\n")}\n` : "") +
          `Comment (PII masked): ${pre.masked}\nNormalized: ${pre.normalized}`,
      });
      return { ...calibrate(result, pre, track, item, ctx), engine: "llm" };
    } catch (e) {
      return { ...mockClassify(pre, track, item), engine: "mock", llm_error: e.message };
    }
  }
  return { ...mockClassify(pre, track, item), engine: "mock" };
}

/**
 * Up to 2 labeled examples per topic (topic + sentiment), taken from examples.json or samples.json.
 * The comment being classified is left out, so evaluating on the samples stays fair (leave-one-out).
 */
export function fewShot(track, text, perTopic = Number(process.env.FEW_SHOT ?? 2)) {
  if (!perTopic) return "";
  const self = fold(text || "").trim();
  const pool = (track.examples || []).filter((e) => e.expected?.topic && fold(e.text).trim() !== self);
  const picked = track.topics.flatMap((t) => {
    const mine = pool.filter((e) => e.expected.topic === t.id);
    // prefer different sentiments within a topic so the model sees both sides
    const out = [];
    for (const e of mine) if (out.length < perTopic && !out.some((o) => o.expected.sentiment === e.expected.sentiment)) out.push(e);
    for (const e of mine) if (out.length < perTopic && !out.includes(e)) out.push(e);
    return out;
  });
  return picked.map((e) => `- "${e.text}" -> topic=${e.expected.topic}${e.expected.sentiment ? `, sentiment=${e.expected.sentiment}` : ""}`).join("\n");
}

/**
 * Cross-check the model's urgency against the track's own crisis rules. Smaller local models
 * over-use "critical", which would escalate everything; keep it only when the rules agree.
 */
function calibrate(result, pre, track, item = {}, ctx = {}) {
  let out = { ...result };
  const t = fold(pre.normalized);
  const hasContext = Boolean((item.post_context || "").trim() || ctx.thread?.length);
  const hasConcreteKw = track.topics.some((tp) => (tp.keywords || []).some((k) => has(t, k)));

  // Small 3B models often mis-flag vague contextless comments or drop needs_reply on real questions
  if (!pre.flags.isSpam && !pre.flags.onlyTags && !pre.flags.emojiOnly && !pre.flags.empty) {
    if (!hasContext && !hasConcreteKw && (VAGUE_REF.test(t) || t.split(/\s+/).length <= 5)) {
      out.is_ambiguous = true;
      out.needs_reply = true;
      out.topic_confidence = Math.min(out.topic_confidence ?? 0.5, 0.55);
    } else if (hasContext && out.intent !== "spam" && out.intent !== "tag_friend") {
      out.is_ambiguous = false;
      out.needs_reply = true;
    }
  }

  if (out.urgency !== "critical") return out;
  const cfg = track.escalation || {};
  const confirmed = (cfg.keywords || []).some((k) => has(t, k)) || (cfg.topics || []).includes(out.topic);
  return confirmed ? out : { ...out, urgency: "high", urgency_adjusted: "critical→high (no crisis signal in track rules)" };
}

const VAGUE_REF = /\b(cai nay|cai do|nhu hom qua|sao vay|duoc chua|gia sao|bao nhieu vay|the nao)\b/;

/** Keyword heuristic - good enough for an offline demo and as a fallback. */
export function mockClassify(pre, track, item = {}) {
  const t = fold(pre.normalized);
  const postText = fold(item.post_context || "");
  const scores = track.topics.map((tp) => ({
    id: tp.id,
    score:
      (tp.keywords || []).reduce((s, k) => s + (has(t, k) ? 2 : 0), 0) +
      (postText ? (tp.keywords || []).reduce((s, k) => s + (has(postText, k) ? 1 : 0), 0) : 0),
  })).sort((a, b) => b.score - a.score);
  const fallback = track.topics.find((x) => x.fallback)?.id || track.topics.at(-1).id;
  const topic = scores[0].score > 0 ? scores[0].id : fallback;
  const isAmbiguous = !postText && scores[0].score === 0 && (VAGUE_REF.test(t) || t.split(/\s+/).length <= 5);

  const pos = POS.filter((w) => has(t, w)).length;
  const neg = NEG.filter((w) => has(t, w)).length;
  const sarcastic = SARCASM.test(t);
  const score = sarcastic ? -0.6 : Math.max(-1, Math.min(1, (pos - neg * 1.3) / 3));
  const sentiment = sarcastic ? "negative" : pos && neg ? (pos > neg ? "positive" : "mixed") : score > 0.15 ? "positive" : score < -0.15 ? "negative" : "neutral";
  const critical = (track.escalation?.keywords || []).some((k) => has(t, k));
  const question = /\?|bao nhieu|nhu the nao|lam sao|o dau|khi nao|co .* khong|duoc khong|the nao|gia sao|duoc chua/.test(t);

  return {
    topic,
    topic_confidence: scores[0].score >= 3 ? 0.85 : scores[0].score >= 1 ? 0.65 : 0.35,
    secondary_topics: scores.slice(1, 3).filter((s) => s.score > 0).map((s) => s.id),
    sentiment,
    sentiment_score: Number(score.toFixed(2)),
    emotion: sentiment === "negative" ? (neg > 2 ? "anger" : "frustration") : sentiment === "positive" ? "joy" : question ? "curiosity" : "none",
    intent: pre.flags.isSpam ? "spam" : pre.flags.onlyTags ? "tag_friend" : sentiment === "negative" ? "complaint" : question ? "question" : sentiment === "positive" ? "praise" : "other",
    urgency: critical ? "critical" : sentiment === "negative" ? (neg > 2 ? "high" : "medium") : "low",
    needs_reply: !(pre.flags.isSpam || pre.flags.empty || pre.flags.emojiOnly),
    is_sarcastic: sarcastic,
    is_ambiguous: isAmbiguous,
    key_entities: [],
    summary: pre.normalized.slice(0, 90),
  };
}
