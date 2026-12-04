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
    key_entities: z.array(z.string()).describe("plan names, order ids, error codes, features, campaign names mentioned"),
    summary: z.string().describe("one short line in Vietnamese"),
  });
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
          `urgency scale (be conservative, most comments are low or medium):\n` +
          `- low: questions, praise, feedback, tagging friends, a problem already solved\n` +
          `- medium: one customer's problem or complaint (an error, lag, crash, slow support)\n` +
          `- high: strong anger, money lost/charged wrongly, account takeover, repeated failure over days\n` +
          `- critical: ONLY explicit legal threats, going to press/authorities, data leak/security breach, safety, or a confirmed mass outage\n` +
          `needs_reply=false only for spam, pure tags of friends with no question, or emoji-only reactions.` +
          (shots ? `\n\nLabeled examples from this brand (follow the same labeling):\n${shots}` : ""),
        user:
          `Platform: ${item.platform || "facebook"}\n` +
          (item.post_context ? `Post being commented on: ${item.post_context}\n` : "") +
          (ctx.thread?.length ? `Earlier messages in this thread:\n${ctx.thread.join("\n")}\n` : "") +
          `Comment (PII masked): ${pre.masked}\nNormalized: ${pre.normalized}`,
      });
      return { ...calibrate(result, pre, track), engine: "llm" };
    } catch (e) {
      return { ...mockClassify(pre, track), engine: "mock", llm_error: e.message };
    }
  }
  return { ...mockClassify(pre, track), engine: "mock" };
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
function calibrate(result, pre, track) {
  if (result.urgency !== "critical") return result;
  const t = fold(pre.normalized);
  const cfg = track.escalation || {};
  const confirmed = (cfg.keywords || []).some((k) => has(t, k)) || (cfg.topics || []).includes(result.topic);
  return confirmed ? result : { ...result, urgency: "high", urgency_adjusted: "critical→high (no crisis signal in track rules)" };
}

/** Keyword heuristic - good enough for an offline demo and as a fallback. */
export function mockClassify(pre, track) {
  const t = fold(pre.normalized);
  const scores = track.topics.map((tp) => ({
    id: tp.id,
    score: (tp.keywords || []).reduce((s, k) => s + (has(t, k) ? 1 : 0), 0),
  })).sort((a, b) => b.score - a.score);
  const fallback = track.topics.find((x) => x.fallback)?.id || track.topics.at(-1).id;
  const topic = scores[0].score > 0 ? scores[0].id : fallback;

  const pos = POS.filter((w) => has(t, w)).length;
  const neg = NEG.filter((w) => has(t, w)).length;
  const sarcastic = SARCASM.test(t);
  const score = sarcastic ? -0.6 : Math.max(-1, Math.min(1, (pos - neg * 1.3) / 3));
  const sentiment = sarcastic ? "negative" : pos && neg ? (pos > neg ? "positive" : "mixed") : score > 0.15 ? "positive" : score < -0.15 ? "negative" : "neutral";
  const critical = (track.escalation?.keywords || []).some((k) => has(t, k));
  const question = /\?|bao nhieu|nhu the nao|lam sao|o dau|khi nao|co .* khong|duoc khong|the nao/.test(t);

  return {
    topic,
    topic_confidence: scores[0].score > 1 ? 0.8 : scores[0].score === 1 ? 0.6 : 0.35,
    secondary_topics: scores.slice(1, 3).filter((s) => s.score > 0).map((s) => s.id),
    sentiment,
    sentiment_score: Number(score.toFixed(2)),
    emotion: sentiment === "negative" ? (neg > 2 ? "anger" : "frustration") : sentiment === "positive" ? "joy" : question ? "curiosity" : "none",
    intent: pre.flags.isSpam ? "spam" : pre.flags.onlyTags ? "tag_friend" : sentiment === "negative" ? "complaint" : question ? "question" : sentiment === "positive" ? "praise" : "other",
    urgency: critical ? "critical" : sentiment === "negative" ? (neg > 2 ? "high" : "medium") : "low",
    needs_reply: !(pre.flags.isSpam || pre.flags.empty || pre.flags.emojiOnly),
    is_sarcastic: sarcastic,
    key_entities: [],
    summary: pre.normalized.slice(0, 90),
  };
}
