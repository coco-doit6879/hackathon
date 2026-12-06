// Social Intelligence pipeline (Bảng 1): M1 normalise + spam, M2 topic + sentiment, M3 priority + confidence + ambiguity.
// Two tiers: Naive Bayes trained on Social_Labels_Train (fast, always available) and an LLM prompted with the
// nearest labeled examples. Their agreement drives the confidence score and the "ambiguous" flag.
import { z } from "zod";
import { llmEnabled, structured } from "./llm.js";
import { preprocess, fold, TEENCODE } from "./pipeline/preprocess.js";
import { memoryKey } from "./textmodel.js";
import { has } from "./pipeline/classify.js";

const SENTIMENTS = ["positive", "neutral", "negative", "mixed"];
const LEVELS = ["low", "medium", "high", "urgent"];
const bump = (p, n = 1) => LEVELS[Math.min(LEVELS.length - 1, Math.max(0, LEVELS.indexOf(p) + n))];

// ---------- M1: normalisation ----------
const EMOJI = {
  "😡": "tức giận", "🤬": "tức giận", "😤": "bực bội", "🙄": "chán", "👎": "chê", "😭": "buồn", "😢": "buồn",
  "😍": "rất thích", "🥰": "yêu thích", "❤️": "yêu thích", "❤": "yêu thích", "👍": "khen / đồng ý", "🔥": "hào hứng", "😂": "buồn cười",
  "🤔": "thắc mắc", "🙏": "mong / cảm ơn", "😅": "ngượng", "🤷": "không biết", "😳": "ngạc nhiên", "🙂": "cười nhạt (có thể mỉa mai)",
};
const EXTRA_TEEN = { mk: "mình", mik: "mình", wá: "quá", wa: "quá", bít: "biết", hok: "không", hem: "không", hông: "không", nhìu: "nhiều", iu: "yêu", ok: "ok", oki: "ok", hóng: "hóng", xỉu: "xỉu", trc: "trước", sr: "xin lỗi", pls: "làm ơn", ae: "anh em", ạd: "admin" };

export function normalize(raw) {
  const pre = preprocess({ text: raw });
  const changes = [];
  let s = pre.normalized;
  // list each abbreviation that was expanded, for the "original vs normalised" view
  for (const w of pre.masked.split(" ")) { const core = w.toLowerCase().replace(/[.,!?…:;]+$/, ""); if (TEENCODE[core] && TEENCODE[core] !== core) changes.push(`${core} → ${TEENCODE[core]}`); }
  if (/(.)\1{3,}/.test(pre.masked)) changes.push("rút gọn ký tự kéo dài");
  if (pre.pii.length) changes.push(`che thông tin cá nhân: ${pre.pii.join(", ")}`);
  s = s.split(" ").map((w) => {
    const core = w.toLowerCase().replace(/[.,!?…]+$/, "");
    if (EXTRA_TEEN[core] && EXTRA_TEEN[core] !== core) { changes.push(`${w} → ${EXTRA_TEEN[core]}`); return w.toLowerCase().replace(core, EXTRA_TEEN[core]); }
    return w;
  }).join(" ");
  if (/([!?.])\1{1,}/.test(s)) { s = s.replace(/([!?.])\1{1,}/g, "$1"); changes.push("bỏ dấu câu lặp"); }
  const emojis = [...new Set(pre.original.match(/\p{Extended_Pictographic}️?/gu) || [])];
  for (const e of emojis) { const m = EMOJI[e] || EMOJI[e.replace(/️/, "")]; if (m) changes.push(`${e} → [${m}]`); }
  const emojiText = emojis.map((e) => EMOJI[e] || EMOJI[e.replace(/️/, "")]).filter(Boolean);
  const textOnly = s.replace(/\p{Extended_Pictographic}️?/gu, "").replace(/\s+/g, " ").trim();
  const noDiacritics = pre.lang === "en" && /[a-z]{2,}/i.test(textOnly) && fold(textOnly) === textOnly.toLowerCase() && /\b(khong|duoc|minh|la|ma|tien|bi|cua|cho)\b/i.test(textOnly);
  return {
    pre,
    normalized: textOnly + (emojiText.length ? ` [${emojiText.join(", ")}]` : ""),
    changes: [...new Set(changes)],
    no_diacritics: noDiacritics,
    words: textOnly.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length,
  };
}

// ---------- M1: spam / duplicate tracking across the stream ----------
const DEICTIC = /\b(cai do|cai kia|cai nay thi|vay con|the con|nhu tren|chuyen do|van de do|vu do)\b/;
// irony backstop (folded text): a praise word next to a typical bad outcome. A small local model misses these
// ("hay đến mức ngủ ngon trong rạp"), so the pair alone flags the comment for a person and stops an auto-reply.
const IRONY_PRAISE = /\b(hay (qua|den|that|ghe|lam)|xuat sac|dinh (cao|that|cua chop)|tuyet voi|xin (that|qua|ghe)|chuan (that|qua|ghe)|cam on|dang (dong )?tien|sang tao|on dinh|logic|song dong|chu dao|nhanh (lam|ghe|that)|chuyen nghiep|nhiet tinh|than thien|hoan hao|10 diem|muot( ma)?|bat ngo qua)\b/;
const IRONY_BAD = /\b(ngu (ngon|gat|quen)|buon ngu|chua mat ngu|ru ngu|mot bieu cam|1 bieu cam|canh nhu (1|mot)|dien do|mat go|doan (truoc|duoc het)|nhu game|game doi dau|kinh mo|xem quang cao|phi tien|tru tien|chua xem duoc|xoay vong|doi tiep|moi (co )?\d+ (ngay|tuan|thang)|khong rep|chua (ai )?(them )?rep|khong tra loi|khong hieu|chang hieu|doi lich|sub lech|hien 1 chu|vang ra|dung hinh|loi v502|loi e103|mua lai goi|tru 2 lan|hang xom)\b/;
const GENUINE_RESOLVED = /\b(da het loi|het loi|xem duoc roi|da tat duoc|da kich hoat|da hoan tien|ngu khong duoc.*am anh|thuc trang dem|cay het|noi da ga|rung minh|nghe (di )?nghe lai|khoc)\b/;
// chit-chat that never concerns the service (greetings, roll calls, weather, food), unless an issue word is present
const CHITCHAT = /\b(chao (ca nha|moi nguoi|cac ban)|diem danh|an (trua|toi|sang) (mon )?gi|an gi chua|co mua khong|troi (dang )?(mua|nang|lanh|nong)|good (morning|night)|hello (ca nha|moi nguoi))\b/;
const ISSUE_WORDS = /\b(loi|tien|thanh toan|goi|tap|app|ung dung|tai khoan|mat khau|giat|lag|ma giam|code|hoan|tru|ban quyen|lich|phat|dang nhap|ho tro)\b/;

export const ironyPair = (text) => {
  const f = fold(text);
  if (!IRONY_PRAISE.test(f)) return false;
  if (GENUINE_RESOLVED.test(f) && !/[🙂🙃🤡🙄]/u.test(text)) return false;
  if (IRONY_BAD.test(f)) return true;
  return /[🙂🙃🤡🙄]/u.test(text);
};

/** Layer 1 Sarcasm Suspicion Gate: praise words paired with contrast, numbers, quotes, sarcastic emoji, or length. */
export function sarcasmSuspect(text) {
  const s = String(text || "");
  const f = fold(s);
  if (!IRONY_PRAISE.test(f)) return false;
  if (GENUINE_RESOLVED.test(f) && !/[🙂🙃🤡🙄]/u.test(s)) return false;
  if (ironyPair(s)) return true;
  if (/[🙂🙃👏🤡🙄💀]/u.test(s)) return true;
  if (/["“”'][^"“”']{2,30}["“”']/.test(s)) return true;
  if (/\b(nhung|ma|den muc|toi muc|chi de|vay ma|the ma|chang|khong thay|chua thay|suot|lai)\b/.test(f)) return true;
  if (/\b\d+\s*(phut|gio|tieng|ngay|tuan|thang|lan|k|canh|cau|chu|tap)\b/.test(f)) return true;
  return f.split(/\s+/).filter(Boolean).length >= 12;
}
const SPAM_RE = [/kiem tien/, /click (vao )?link/, /nha cai/, /nap dau/, /vay tien/, /tang (like|follow|sub)/, /ban (tai khoan|acc)/, /\.(xyz|top|click|vip)\b/, /khong can the chap/, /uy tin so 1/,
  /viec nhe luong cao/, /mua (follow|like|sub|view|tim)/, /inbox ngay/, /click nhan qua/, /nhan qua (lien tay|mien phi)/, /bam theo doi nhan qua/, /(nhan qua ){2,}/, /\.invalid\b/];
export class SpamTracker {
  constructor({ windowMin = 60, minAuthors = 3 } = {}) { this.seen = new Map(); this.windowMs = windowMin * 60e3; this.minAuthors = minAuthors; }
  key(text) { return fold(text).replace(/[^a-z0-9]+/g, " ").trim(); }
  check(item) {
    const k = this.key(item.text);
    if (k.length < 12) return { duplicate: false }; // "ok", "?" are not spam waves
    const t = Date.parse(item.created_at || 0) || Date.now();
    const rec = this.seen.get(k) || { hits: [] };
    const recent = rec.hits.filter((h) => Math.abs(t - h.t) <= this.windowMs && h.id !== item.message_id);
    const authors = new Set(recent.map((h) => h.author));
    const sameAuthor = recent.some((h) => h.author === (item.profile?.id || item.author));
    if (!rec.hits.some((h) => h.id === item.message_id)) rec.hits.push({ t, author: item.profile?.id || item.author, id: item.message_id });
    this.seen.set(k, rec);
    return { duplicate: authors.size + 1 >= this.minAuthors || sameAuthor, copies: recent.length + 1, authors: authors.size + 1, same_author_repeat: sameAuthor };
  }
}

function spamSignals(item, norm, dup) {
  const t = fold(item.text), reasons = [];
  if (norm.pre.flags.isSpam || SPAM_RE.some((r) => r.test(t))) reasons.push("mẫu quảng cáo / lừa đảo");
  if (norm.pre.urls.length) reasons.push("có đường link");
  if (dup?.duplicate) reasons.push(dup.same_author_repeat ? "cùng tài khoản đăng lặp" : `cùng nội dung từ ${dup.authors} tài khoản trong 60 phút`);
  const p = item.profile;
  if (p?.max_repeat >= 3) reasons.push(`tài khoản này đăng lặp một nội dung ${p.max_repeat} lần`);
  if (p && (p.account_type === "bot" || (p.followers < 50 && (p.account_age_days ?? 999) < 30))) reasons.push("tài khoản mới, gần như không có người theo dõi");
  // a duplicate on its own is not spam (several real users can say "không xem được"): needs a second signal
  const strong = reasons.includes("mẫu quảng cáo / lừa đảo") || (reasons.length >= 2 && !(reasons.length === 2 && reasons.includes("có đường link") && !dup?.duplicate && !p));
  // content = the text itself looks like an ad / link farming; behaviour-only signals (copies, repeats) also fit a real complaint wave
  return { is_spam: strong, content: reasons.includes("mẫu quảng cáo / lừa đảo") || reasons.includes("có đường link"), reasons };
}

// ---------- M2/M3: LLM tier ----------
function schemaFor(track) {
  const topics = track.topics.map((t) => t.id);
  return z.object({
    normalized_text: z.string().describe("the comment rewritten in standard Vietnamese: restore diacritics, expand teencode/abbreviations, keep meaning and tone; do not add information"),
    // the model writes JSON in schema order: read literal tone vs actual outcome before deciding sarcasm and sentiment
    intent: z.string().describe("short Vietnamese phrase: what the writer actually means or feels, read past the literal words"),
    literal_tone: z.enum(["praise", "complaint", "neutral"]).describe("surface tone of the literal words"),
    actual_outcome: z.enum(["good", "bad", "unclear"]).describe("real-world outcome experienced by the viewer/user (errors, waiting, double charge, boredom = bad; enjoyed, moved, problem resolved = good)"),
    is_sarcastic: z.boolean().describe("true if literal_tone is praise while actual_outcome is bad (mỉa mai)"),
    topic: z.enum(topics),
    secondary_topic: z.enum([...topics, "none"]),
    sentiment: z.enum(SENTIMENTS).describe("sentiment of the intent, not of the literal words; if is_sarcastic is true this MUST be negative"),
    priority: z.enum(LEVELS),
    confidence: z.number().describe("0..1, how sure you are about topic+sentiment"),
    is_spam: z.boolean(),
    is_off_topic: z.boolean(),
    is_ambiguous: z.boolean().describe("true if the comment alone does not allow a clear topic/sentiment (too short, missing context, could mean several things)"),
    ambiguity_reason: z.string().describe("short Vietnamese reason, empty if not ambiguous"),
    priority_reason: z.string().describe("one short Vietnamese sentence"),
  });
}

const SARCASM_CONTRASTIVE =
  `\nSARCASM CHECK (this comment contains praise words with a possible negative twist — check literal_tone vs actual_outcome carefully):\n` +
  `- SARCASM (literal praise + bad outcome -> is_sarcastic=true, sentiment="negative"):\n` +
  `  * "Phim hay đến mức mình ngủ ngon lành suốt 2 tiếng trong rạp" -> bad outcome (fell asleep), negative\n` +
  `  * "Diễn xuất xuất sắc, 10 cảnh như 1, giữ đúng một biểu cảm" -> bad outcome (wooden acting), negative\n` +
  `  * "Cảm ơn LumaPlay đã trừ tiền em 2 lần nha, quá chu đáo" -> bad outcome (charged twice), negative\n` +
  `  * "App xịn thật, cứ 5 phút lại xoay vòng một lần" -> bad outcome (buffering), negative\n` +
  `  * "Chăm sóc khách hàng \\"chuyên nghiệp\\" lắm, thứ 2 tới thứ 6 chưa ai rep 🙂" -> bad outcome (no reply), negative\n` +
  `- GENUINE PRAISE (good outcome -> is_sarcastic=false, sentiment="positive"):\n` +
  `  * "Mình xem xong ngủ không được vì phim ám ảnh quá, hay thật sự" -> good outcome (haunting/gripping), positive\n` +
  `  * "Cảm ơn hỗ trợ nha, mở lại trên điện thoại đã hết lỗi V502 rồi" -> good outcome (issue resolved), positive\n` +
  `  * "Phim hay tới mức thức trắng đêm cày hết cả 12 tập luôn 🔥" -> good outcome (binge-watched happily), positive`;

async function llmTier(item, norm, track, neighbors, suspect = false) {
  const topics = track.topics.map((t) => `- ${t.id}: ${t.label} (${t.description})`).join("\n");
  const rules = Object.entries(track.priority_rules || {}).map(([k, v]) => `- ${k}: ${v}`).join("\n");
  const shots = neighbors.map((e) => `- "${e.text}" -> topic=${e.expected.topic}, sentiment=${e.expected.sentiment}, priority=${e.expected.priority}`).join("\n");
  const p = item.profile;
  return structured({
    schema: schemaFor(track),
    effort: "low",
    maxTokens: 1500,
    system:
      `You analyse social media comments about "${track.brand.name}" for the channel moderation team.\n` +
      `Topics (pick the main one):\n${topics}\n\nPriority levels:\n${rules}\n\n` +
      `Vietnamese social text uses teencode (ko=không, dc=được, j=gì, z=vậy, mk=mình), missing diacritics and emojis. Read the intent, not the literal words.\n` +
      `Sarcasm (mỉa mai) is common: praise words ("hay", "xuất sắc", "đỉnh", "tuyệt vời", "xịn", "chuẩn", "cảm ơn", "đáng tiền", "sáng tạo", "chuyên nghiệp", "10 điểm") attached to an outcome that is bad for a viewer: falling asleep or being bored, being predictable, one flat expression, looking cheap or broken, paying for nothing, waiting forever, being compared to something bad. That is a complaint: is_sarcastic=true, sentiment negative. ` +
      `Examples: "Âm thanh sống động thật, nghe tiếng hàng xóm rõ hơn tiếng diễn viên" = negative; "Cốt truyện logic ghê, nhân vật chết 3 lần vẫn sống" = negative; "Hỗ trợ nhanh lắm, mới 2 tuần đã được trả lời" = negative; "dịch vụ tuyệt vời ghê, 3 ngày chưa xem được 🙂" = negative.\n` +
      `Genuine praise has an outcome that shows the viewer was moved or hooked (cried, goosebumps, binge-watched, could not sleep because it was haunting, or an issue was fixed): "Phim hay tới mức thức trắng đêm cày hết" = positive.\n` +
      `Use the post being commented on to resolve short comments. If the comment is still unclear, set is_ambiguous=true and keep confidence low instead of guessing.\n` +
      `Spam = ads, scams, link farming, bot repetition -> topic "spam". Unrelated chatter -> topic "off_topic". Both get priority low.\n` +
      `Write normalized_text, priority_reason and ambiguity_reason in Vietnamese (tiếng Việt có dấu), never in English.\n` +
      (suspect ? SARCASM_CONTRASTIVE + "\n" : "") +
      (shots ? `\nMost similar labeled comments from this brand (follow the same labeling conventions):\n${shots}` : ""),
    user:
      `Platform: ${item.platform}\n` +
      (item.post_context ? `Post: ${item.post_context}\n` : "") +
      (item.conversation_history ? `Earlier in this thread: ${item.conversation_history}\n` : "") +
      (item.message_type === "reply" && !item.conversation_history ? `This is a reply to another comment (not shown).\n` : "") +
      (item.film_context ? `Film this post is about (official catalog): ${item.film_context}\n` : "") +
      (item.grounding ? `Schedule fact from the official catalog at comment time (background only: judge sentiment from the commenter's own words; confusion or complaints about conflicting or missing schedules are negative): ${item.grounding.answer}\n` : "") +
      (p && (p.followers_known !== false || p.is_brand) ? `Author: ${p.is_brand ? "official brand account" : p.account_type || "user"}${p.followers_known !== false ? `, ${p.followers} followers` : ""}${p.verified ? ", verified" : ""}\n` : "") +
      (p?.moderation_note ? `Moderator note on author: ${p.moderation_note}\n` : "") +
      (item.like_count ? `Likes on comment: ${item.like_count}\n` : "") +
      `Comment: ${norm.pre.masked}\nRule-normalized: ${norm.normalized}`,
  });
}

const SARCASM_VERIFY_SCHEMA = z.object({
  actual_outcome: z.enum(["good", "bad", "unclear"]),
  is_sarcastic: z.boolean(),
  confidence: z.number().describe("0..1"),
  reason: z.string().describe("short Vietnamese explanation"),
});

/** Layer 3 self-critique: double-check suspected sarcastic comments that pass 1 still marked positive. */
async function sarcasmVerify(item, norm) {
  return structured({
    schema: SARCASM_VERIFY_SCHEMA,
    effort: "low",
    maxTokens: 250,
    system:
      `Bạn là bộ kiểm tra châm biếm / mỉa mai (sarcasm) cho bình luận tiếng Việt.\n` +
      `Nhiều câu dùng từ khen bề mặt ("hay", "tuyệt vời", "xuất sắc", "cảm ơn", "xịn", "đỉnh", "chuyên nghiệp", "10 điểm", "sáng tạo") nhưng thực chất chê vì trải nghiệm TỆ: buồn ngủ, chán, dễ đoán, diễn đơ, kỹ xảo giả, lỗi kỹ thuật, xoay vòng, văng app, chờ lâu không ai rep, bị trừ tiền, xem quảng cáo, hoặc dùng emoji 🙂🙃👏🤡.\n` +
      `Ngược lại, khen THẬT khi trải nghiệm TỐT: xúc động, khóc vì phim hay, thức đêm cày phim, đã hết lỗi sau khi được hỗ trợ, hài lòng.\n` +
      `Hãy đánh giá actual_outcome dựa trên hệ quả thực tế rồi kết luận is_sarcastic.`,
    user:
      (item.post_context ? `Bài đăng: ${item.post_context}\n` : "") +
      `Bình luận: ${norm.pre.masked}\nChuẩn hoá: ${norm.normalized}`,
  });
}

// ---------- routing per the organisers' Automation_Policy (AUTO001-005) ----------
// Our topics mapped onto the policy vocabulary: legal = copyright, security = account_security,
// payment/refund = billing_refund, complaint = any negative non-spam comment, irrelevant = off_topic.
export function route(r, track = {}) {
  const a = track.automation || {};
  const threshold = a.auto_reply_threshold ?? 0.9;
  const escalate = a.escalate_topics || ["account_security", "copyright"];
  const review = a.review_topics || ["billing_refund"];
  if (r.needs_context && !r.is_spam) return { action: "HUMAN_REVIEW", action_rule: "AUTO005", action_reason: "thiếu ngữ cảnh: hỏi lại thay vì đoán (POL010)" };
  if (r.is_spam || r.is_off_topic) return { action: "IGNORE", action_rule: "AUTO004", action_reason: r.is_spam ? "spam: không phản hồi, lưu lý do" : "không liên quan: không phản hồi" };
  if (escalate.includes(r.topic) || (r.pii?.length && r.priority === "urgent")) return { action: "ESCALATE", action_rule: "AUTO003", action_reason: r.topic === "copyright" ? "pháp lý / bản quyền: chuyển nhóm chuyên trách" : "bảo mật / lộ dữ liệu cá nhân: chuyển nhóm chuyên trách" };
  if (review.includes(r.topic)) return { action: "HUMAN_REVIEW", action_rule: "AUTO002", action_reason: "thanh toán / hoàn tiền: luôn cần người xét" };
  if (r.sentiment === "negative" || r.sentiment === "mixed") return { action: "HUMAN_REVIEW", action_rule: "AUTO002", action_reason: "khiếu nại: cần người xét ngữ cảnh" };
  if (r.is_sarcastic) return { action: "HUMAN_REVIEW", action_rule: "AUTO005", action_reason: "mỉa mai: lời khen nhưng ý chê, không tự trả lời" };
  if (r.is_ambiguous) return { action: "HUMAN_REVIEW", action_rule: "AUTO005", action_reason: "mơ hồ: hỏi lại thay vì đoán (POL010)" };
  if (r.confidence < threshold) return { action: "HUMAN_REVIEW", action_rule: "AUTO005", action_reason: `độ tin cậy ${r.confidence} < ${threshold}` };
  return { action: "AUTO_REPLY", action_rule: "AUTO001", action_reason: `độ tin cậy ${r.confidence} ≥ ${threshold}, rủi ro thấp` };
}

// bump when the prompt or schema changes, so cached readings from the old prompt are not reused
const LLM_PROMPT_VERSION = 3;
export function llmKey(item) {
  const g = item.grounding;
  return JSON.stringify([LLM_PROMPT_VERSION, String(item.text).trim().toLowerCase(), item.conversation_history || "", item.message_type === "reply",
    g ? [g.status, Boolean(g.superseded?.length), Boolean(g.mismatch)] : null, item.profile?.moderation_note || "", Boolean(item.profile?.is_brand)]);
}

// ---------- combine ----------
export async function analyze(item, track, ctx = {}) {
  const t0 = Date.now();
  const norm = normalize(item.text);
  const dup = ctx.spam?.check(item);
  const spam = spamSignals(item, norm, dup);
  const m = ctx.models;
  const nb = m ? { topic: m.topic.predict(item.text), sentiment: m.sentiment.predict(item.text), priority: m.priority.predict(item.text) } : null;
  const neighbors = m ? m.neighbors.search(`${item.text}`, 8, (r) => r.message_id === item.message_id) : [];

  // cases the rules settle on their own: the model would add 5-15 s and nothing else
  const f0 = fold(item.text);
  const chitchat = norm.words <= 10 && CHITCHAT.test(f0) && !ISSUE_WORDS.test(f0);
  const pointerAlone = norm.words <= 8 && DEICTIC.test(f0) && !item.conversation_history;
  const rule_final = spam.is_spam && spam.content ? "spam rõ ràng (quảng cáo / link)"
    : chitchat ? "tán gẫu, không liên quan đến dịch vụ"
    : pointerAlone ? "chỉ trỏ về tin trước mà không có tin trước: hỏi lại" : null;

  // memory of comments already processed: an exact repeat of a comment a person labelled takes that label.
  // Not for pointers or replies in a thread (their meaning depends on what came before).
  const memo = m?.memory && !item.conversation_history && !DEICTIC.test(f0) ? m.memory.get(memoryKey(item.text)) : null;
  const memory_hit = memo && memo.message_id !== item.message_id ? memo : null;
  // Layer 1 Sarcasm Suspicion Gate: never let fast tier shortcut past the LLM on suspected sarcasm.
  const suspect = sarcasmSuspect(item.text);
  // fast tier very sure (on the holdout: 33/34 right on topic + sentiment + priority at ≥ 0.99), nothing that needs reading
  const g = item.grounding;
  const fastSure = nb && nb.topic[0]?.p >= 0.99 && nb.sentiment[0]?.p >= 0.99 && nb.priority[0]?.label !== "urgent"
    && !ironyPair(item.text) && !suspect && !item.conversation_history && !(g && (g.mismatch || g.status === "unknown_episode"));
  const llm_skipped = rule_final || (memory_hit ? `trùng bình luận đã có nhãn (${memory_hit.message_id})` : fastSure ? "mô hình nhanh chắc ≥ 99%" : null);

  let llm = null, llm_error;
  const useLLM = llmEnabled() && ctx.useLLM !== false && !llm_skipped && !(ctx.cascade && nb && nb.topic[0]?.p >= ctx.cascade && nb.sentiment[0]?.p >= ctx.cascade && !spam.reasons.length && !suspect);
  let llm_cached = false;
  let sarcasm_verified = false;
  if (useLLM) {
    try {
      // the live stream repeats the same comments a lot: reuse the model's reading of an identical comment in an
      // identical situation (thread, reply, schedule status, moderator note) instead of paying 5-15 s again.
      // Film title and platform are left out of the key on purpose: they do not change what the words mean.
      const key = ctx.llmCache && llmKey(item);
      const hit = key && ctx.llmCache.get(key);
      if (hit) { llm = await hit; llm_cached = true; }
      else {
        const p = llmTier(item, norm, track, neighbors, suspect);
        if (key) { ctx.llmCache.set(key, p); p.catch(() => ctx.llmCache.delete(key)); if (ctx.llmCache.size > 20000) ctx.llmCache.delete(ctx.llmCache.keys().next().value); }
        llm = await p;
        // Layer 3 Self-Critique: if a suspected sarcastic comment still came back positive, run a focused 2nd pass
        if (llm && suspect && !llm.is_sarcastic && !(llm.literal_tone === "praise" && llm.actual_outcome === "bad") && llm.sentiment === "positive") {
          try {
            const v = await sarcasmVerify(item, norm);
            if ((v.is_sarcastic || v.actual_outcome === "bad") && v.confidence >= 0.65) {
              llm = { ...llm, actual_outcome: "bad", is_sarcastic: true, sentiment: "negative", priority_reason: v.reason || llm.priority_reason };
              sarcasm_verified = true;
              if (key) ctx.llmCache.set(key, Promise.resolve(llm));
            }
          } catch {}
        }
      }
    } catch (e) { llm_error = e.message; }
  }

  const topicIds = track.topics.map((t) => t.id);
  const nbTopic = nb?.topic[0]?.label, nbSent = nb?.sentiment[0]?.label;
  let topic = llm?.topic || (topicIds.includes(nbTopic) ? nbTopic : null) || track.topics.find((t) => t.fallback)?.id || topicIds[0];
  let sentiment = llm?.sentiment || nbSent || "neutral";
  if (chitchat) { topic = "off_topic"; sentiment = "neutral"; }
  // irony is a complaint whatever label the model gave the literal words
  const irony = ironyPair(`${item.text} ${norm.normalized}`);
  const llmSarcastic = Boolean(llm?.is_sarcastic) || (llm?.literal_tone === "praise" && llm?.actual_outcome === "bad");
  const is_sarcastic = llmSarcastic || irony;
  if (is_sarcastic && sentiment === "positive") sentiment = "negative";
  let priority = llm?.priority || nb?.priority[0]?.label || "low";
  if (memory_hit) ({ topic, sentiment, priority } = memory_hit);
  const spamTopics = track.spam_topics || ["spam", "off_topic"];

  // follow-ups that only point back ("cái đó thì sao?", "vậy còn cái kia?") depend on the thread: without the LLM,
  // classify the earlier message instead of the pointer; always flag it (POL010: ask, don't guess)
  const needsContext = norm.words <= 8 && DEICTIC.test(fold(item.text));
  let contextTopic = null;
  if (needsContext && !llm && m && item.conversation_history) {
    contextTopic = m.topic.predict(String(item.conversation_history).replace(/^Trước đó:\s*/i, ""))[0];
    if (contextTopic && topicIds.includes(contextTopic.label) && !spamTopics.includes(contextTopic.label)) topic = contextTopic.label; else contextTopic = null;
  }

  // spam: rules OR model; never let a real complaint be swallowed by one weak signal
  // many people repeating the same complaint is an incident, not spam: behaviour-only signals need the model to agree
  const is_spam = (spam.is_spam && (spam.content || spamTopics.includes(topic))) || (memory_hit ? memory_hit.is_spam === true || topic === "spam" : llm ?llm.is_spam && llm.topic === "spam" : topic === "spam" && (nb?.topic[0]?.p ?? 0) > 0.6);
  const is_off_topic = topic === "off_topic" && !needsContext; // the chosen topic decides; the model's side flag is too noisy
  if (is_spam && !spamTopics.includes(topic)) topic = is_off_topic ? "off_topic" : "spam";
  if (spamTopics.includes(topic)) { sentiment = llm?.sentiment && topic === "off_topic" ? llm.sentiment : "neutral"; }

  // priority: model level, then transparent rule adjustments
  const reasons = [];
  const ironyOverride = is_sarcastic && (llm ? llm.sentiment === "positive" : nbSent === "positive");
  // the model's own reason argues from the literal praise: replace it with what actually decided the label
  if (ironyOverride) reasons.push(`${llm ? "AI" : "mô hình nhanh"} đọc là khen, nhưng lời khen đi cùng một hệ quả xấu: xếp tiêu cực (mỉa mai)`);
  else if (sarcasm_verified) reasons.push(`Kiểm chứng lượt 2 phát hiện mỉa mai: ${llm?.priority_reason || "kết quả thực tế là trải nghiệm xấu"}`);
  else if (llm?.priority_reason) reasons.push(llm.priority_reason);
  const folded = fold(norm.normalized + " " + item.text);
  const crisis = (track.escalation?.keywords || []).filter((k) => has(folded, k));
  if (spamTopics.includes(topic) || is_spam) { priority = "low"; reasons.push("spam / không liên quan"); }
  else {
    if (crisis.length && priority !== "urgent") { priority = "urgent"; reasons.push(`từ khoá khủng hoảng: ${crisis.join(", ")}`); }
    const p = item.profile;
    const influential = p && (["kol", "press", "media", "influencer"].includes(String(p.account_type).toLowerCase()) || p.followers >= 50_000);
    if (influential && ["negative", "mixed"].includes(sentiment) && priority !== "urgent") { priority = bump(priority); reasons.push(`người viết có ảnh hưởng (${p.account_type || "tài khoản lớn"}, ${p.followers.toLocaleString("vi")} người theo dõi)`); }
    if (item.like_count >= 200 && sentiment === "negative" && priority !== "urgent") { priority = bump(priority); reasons.push(`bình luận được ${item.like_count} lượt thích`); }
  }

  // confidence: agreement between tiers + each tier's own certainty
  const pNB = (list, label) => list?.find((x) => x.label === label)?.p ?? 0;
  const agreeTopic = nb ? nbTopic === topic : null, agreeSent = nb ? nbSent === sentiment : null;
  let confidence;
  // the LLM is the main signal; the fast tier confirms (small bonus) or casts doubt (penalty scaled by how sure it is)
  if (llm && nb) {
    const c = Math.min(1, llm.confidence);
    confidence = agreeTopic ? c + (1 - c) * 0.5 * pNB(nb.topic, topic) : c * (1 - 0.35 * (nb.topic[0]?.p ?? 0));
    if (agreeSent === false && (nb.sentiment[0]?.p ?? 0) > 0.7) confidence *= 0.9;
  }
  else if (llm) confidence = Math.min(1, llm.confidence) * 0.9;
  else if (nb) confidence = 0.6 * (nb.topic[0]?.p ?? 0) + 0.4 * (nb.sentiment[0]?.p ?? 0);
  else confidence = 0.3;
  if (is_spam && spam.is_spam) confidence = Math.max(confidence, 0.9);
  if (chitchat) confidence = Math.max(confidence, 0.85);
  if (memory_hit) confidence = memory_hit.is_ambiguous ? 0.6 : 0.97;
  if (needsContext && !is_spam) confidence = Math.min(confidence, llm ? 0.75 : contextTopic ? 0.6 : 0.4);
  confidence = Number(Math.min(0.99, confidence).toFixed(2));

  // ambiguity: explicit, with reasons a moderator can act on
  const amb = [];
  if (needsContext && !is_spam) amb.push(contextTopic ? `câu chỉ tham chiếu tin trước ("cái đó / cái kia"): chủ đề suy từ ngữ cảnh trước đó (${contextTopic.label})` : item.conversation_history ? `câu chỉ tham chiếu tin trước ("cái đó / cái kia"): cần đọc cả luồng` : `câu chỉ tham chiếu tin trước ("cái đó / cái kia") nhưng không có ngữ cảnh: cần hỏi lại`);
  if (llm?.is_ambiguous) amb.push(llm.ambiguity_reason || "AI đánh giá là mơ hồ");
  if (!is_spam && norm.words <= 3 && !crisis.length) amb.push("quá ngắn, thiếu ngữ cảnh");
  if (is_sarcastic && !is_spam) amb.push(llmSarcastic ? "có dấu hiệu mỉa mai: lời khen nhưng ý chê" : "có thể mỉa mai: lời khen đi cùng một hệ quả xấu");
  // disagreement only matters when the fast tier is itself confident
  if (item.grounding && !is_spam && (item.grounding.status === "unknown_episode" || item.grounding.mismatch)) amb.push(item.grounding.mismatch ? `nhắc phim khác bài đăng: ${item.grounding.mismatch}` : "không xác định được phim/tập trong catalog: cần hỏi lại (POL010)");
  if (nb && llm && agreeTopic === false && !is_spam && (nb.topic[0]?.p ?? 0) >= 0.6) amb.push(`hai tầng phân loại khác nhau (AI: ${topic}, mô hình nhanh: ${nbTopic})`);
  if (memory_hit?.is_ambiguous) amb.push("người gán nhãn đánh dấu câu này là mơ hồ");
  if (!is_spam && confidence < 0.5) amb.push(`độ tin cậy thấp (${confidence})`);
  if (llm?.secondary_topic && llm.secondary_topic !== "none" && llm.secondary_topic !== topic && !amb.length && confidence < 0.7) amb.push(`có thể thuộc cả chủ đề ${llm.secondary_topic}`);

  const routing = route({ topic, sentiment, priority, confidence, is_spam, is_off_topic, is_sarcastic: is_sarcastic && !is_spam, is_ambiguous: amb.length > 0, needs_context: needsContext, pii: norm.pre.pii, crisis }, track);

  return {
    message_id: item.message_id,
    film_id: item.film?.film_id || item.film_id || null, film_title: item.film?.title || null,
    grounding: item.grounding || null,
    ...routing,
    original: item.text,
    normalized: llm?.normalized_text?.trim() || norm.normalized,
    normalized_rules: norm.normalized,
    normalization_changes: norm.changes,
    pii: norm.pre.pii,
    is_spam, is_off_topic: Boolean(is_off_topic),
    spam_reasons: spam.reasons,
    duplicate: dup?.duplicate ? { copies: dup.copies, authors: dup.authors } : null,
    topic, topic_label: track.topics.find((t) => t.id === topic)?.label || topic,
    secondary_topic: llm?.secondary_topic && llm.secondary_topic !== "none" ? llm.secondary_topic : null,
    sentiment, priority, priority_reasons: [...new Set(reasons)],
    confidence,
    is_ambiguous: amb.length > 0, ambiguity_reasons: amb,
    is_sarcastic,
    sarcasm_suspect: suspect,
    sarcasm_verified,
    tiers: {
      llm: llm ? { topic: llm.topic, sentiment: llm.sentiment, priority: llm.priority, confidence: llm.confidence } : null,
      fast: nb ? { topic: nb.topic.slice(0, 3).map((x) => ({ ...x, p: Number(x.p.toFixed(2)) })), sentiment: nb.sentiment.slice(0, 2).map((x) => ({ ...x, p: Number(x.p.toFixed(2)) })), priority: nb.priority[0]?.label } : null,
      neighbors: neighbors.slice(0, 4).map((n) => ({ message_id: n.message_id, text: n.text, topic: n.expected.topic, sentiment: n.expected.sentiment, score: n.score })),
    },
    engine: llm ? "llm+fast" : memory_hit ? "memory" : rule_final ? "rules" : nb ? "fast" : "rules",
    rule_final, // set when the rules decided alone
    llm_skipped, // why the model was not needed (rules, a labelled repeat, or a very sure fast tier); null = it was
    llm_error,
    llm_cached,
    latency_ms: Date.now() - t0,
  };
}
