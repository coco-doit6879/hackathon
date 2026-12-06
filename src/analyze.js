// Social Intelligence pipeline (Bảng 1): M1 normalise + spam, M2 topic + sentiment, M3 priority + confidence + ambiguity.
// Two tiers: Naive Bayes trained on Social_Labels_Train (fast, always available) and an LLM prompted with the
// nearest labeled examples. Their agreement drives the confidence score and the "ambiguous" flag.
import { z } from "zod";
import { llmEnabled, structured } from "./llm.js";
import { preprocess, fold, TEENCODE } from "./pipeline/preprocess.js";
import { memoryKey } from "./textmodel.js";
import { has } from "./pipeline/classify.js";
import { buildEmbedText } from "./vector.js";

const SENTIMENTS = ["positive", "neutral", "negative", "mixed"];
const LEVELS = ["low", "medium", "high", "urgent"];
const bump = (p, n = 1) => LEVELS[Math.min(LEVELS.length - 1, Math.max(0, LEVELS.indexOf(p) + n))];

// ---------- M1: normalisation ----------
const EMOJI = {
  "😡": "tức giận", "🤬": "tức giận", "😠": "tức giận", "😤": "bực bội", "🙄": "chán", "😒": "chán / chê",
  "😑": "chán nản", "👎": "chê", "🤢": "ghê / chê", "🤮": "rất tệ", "😭": "thất vọng", "😢": "buồn",
  "😞": "thất vọng", "😔": "buồn", "😩": "chán nản", "😫": "chán nản", "💔": "thất vọng",
  "😍": "rất thích", "🥰": "yêu thích", "❤️": "yêu thích", "❤": "yêu thích", "👍": "khen / đồng ý", "🔥": "hào hứng", "😂": "buồn cười",
  "🤔": "thắc mắc", "🙏": "mong / cảm ơn", "😅": "ngượng", "🤷": "không biết", "😳": "ngạc nhiên",
  "🙂": "cười nhạt (có thể mỉa mai)", "🙃": "mỉa mai",
};
const EXTRA_TEEN = {
  mk: "mình", mik: "mình", wá: "quá", wa: "quá", bít: "biết", hok: "không", hem: "không", hông: "không",
  khum: "không", k0: "không", rep: "trả lời", hdsd: "hướng dẫn sử dụng", nsx: "nhà sản xuất",
  nam9: "nam chính", na9: "nam chính", nu9: "nữ chính", "nữ9": "nữ chính",
  slay: "rất đỉnh", "phèn": "kém chất lượng", flop: "thất bại", cringe: "gượng gạo", "sượng": "gượng gạo",
  "cấn": "khó chịu", "đbrr": "kém chất lượng", chill: "thư giãn", "cuốn": "hấp dẫn", "cháy": "rất ấn tượng",
  "rác": "rất tệ",
  nhìu: "nhiều", iu: "yêu", ok: "ok", oki: "ok", hóng: "hóng", xỉu: "xỉu", trc: "trước", sr: "xin lỗi",
  pls: "làm ơn", ae: "anh em", ạd: "admin", đk: "đăng ký", gê: "ghê",
  fjm: "phim", nài: "này", cũg: "cũng", nhg: "nhưng", mừ: "mà", lun: "luôn", tr: "trời", chời: "trời",
  bùn: "buồn", mún: "muốn", thui: "thôi", thuii: "thôi", đỉnk: "đỉnh", kout: "cao",
  zề: "về", rùi: "rồi", tui: "tôi", thik: "thích", òi: "rồi", òii: "rồi", zới: "với", ny: "người yêu",
  đỉm: "điểm", bn: "bạn", a9: "nam chính", zui: "vui",
};

const SLANG_PHRASES = [
  [/(?<![\p{L}\p{N}])xu\s*c[aà]\s*na(?![\p{L}\p{N}])/giu, "xui xẻo / tệ", "xu cà na → xui xẻo / tệ"],
  [/(?<![\p{L}\p{N}])[oốô]\s*d[eề](?![\p{L}\p{N}])/giu, "lố bịch", "ố dề → lố bịch"],
  [/(?<![\p{L}\p{N}])h[eế]t\s*c[uứ]u(?![\p{L}\p{N}])/giu, "quá tệ", "hết cứu → quá tệ"],
  [/(?<![\p{L}\p{N}])ch[aằ]m\s*(?:zn|c[aả]m)(?![\p{L}\p{N}])/giu, "chán nản", "chằm zn/cảm → chán nản"],
  [/(?<![\p{L}\p{N}])(?:m[aã]i\s*keo|keo\s*l[yỳ])(?![\p{L}\p{N}])/giu, "rất đỉnh", "mãi keo → rất đỉnh"],
  [/(?<![\p{L}\p{N}])over\s*h[oợ]p(?![\p{L}\p{N}])/giu, "rất hợp", "over hợp → rất hợp"],
  [/(?<![\p{L}\p{N}])đ[iỉ]nh\s*n[oó]c(?![\p{L}\p{N}])/giu, "rất đỉnh", "đỉnh nóc → rất đỉnh"],
  [/(?<![\p{L}\p{N}])g[aá]nh\s*c[oò]ng\s*l[uư]ng(?![\p{L}\p{N}])/giu, "diễn xuất rất tốt", "gánh còng lưng → diễn xuất rất tốt"],
  [/(?<![\p{L}\p{N}])t[oớ]i\s*c[oô]ng\s*chuy[eệ]n(?![\p{L}\p{N}])/giu, "có vấn đề lớn", "tới công chuyện → có vấn đề lớn"],
  [/(?<![\p{L}\p{N}])buff\s*b[aẩ]n(?![\p{L}\p{N}])/giu, "gian lận tương tác", "buff bẩn → gian lận tương tác"],
];

const SEP = "[^\\p{L}\\p{N}]*";
const SEVERE_PROFANITY_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?:đ|d)${SEP}(?:c${SEP})?m{1,2}|đ${SEP}[iị]${SEP}t|đ${SEP}[eéèẻẽẹêếềểễệ]${SEP}o|c${SEP}[aăắằẳẵặ]${SEP}c|c${SEP}c|l${SEP}[oôồốổỗộ]${SEP}n|đ${SEP}[uụ]|c${SEP}[uú]${SEP}t|óc[\\s._-]*chó|chó[\\s._-]*đẻ|mất[\\s._-]*dạy|súc[\\s._-]*vật|đbrr|lũ[\\s._-]*ngu|ngu[\\s._-]*(?:vãi|vl|vcl|học|siêu)|rác[\\s._-]*rưởi|như[\\s._-]*(?:rác|c\\.?c|lồn|lon|cặc|cac)|lừa[\\s._-]*đảo)(?![\\p{L}\\p{N}])`,
  "giu"
);
const INTENSIFIER_SLANG_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:v${SEP}c${SEP}l|v${SEP}k${SEP}l|v${SEP}l|vãi[\\s._-]*(?:chưởng|ò|nồi|lồn|đái)|vai[\\s._-]*(?:chuong|o|noi|lon))(?![\\p{L}\\p{N}])`,
  "giu"
);
const PRAISE_FOR_SLANG_RE = /\b(hay|dinh|xin|dep|cuon|me|thich|ngon|chay|slay|cam dong|khoc|xuat sac|tuyet|hop|keo|dinh noc|ganh cong lung|an tuong|chat)\b/;

/** Context-aware Gen Z slang & profanity detector: distinguishes praise intensifiers ("hay vcl") from real toxic abuse. */
export function detectProfanity(text) {
  const raw = String(text || "");
  const f = fold(raw);
  const severeHits = raw.match(SEVERE_PROFANITY_RE) || [];
  const intensifierHits = raw.match(INTENSIFIER_SLANG_RE) || [];
  const has_profanity = severeHits.length > 0 || intensifierHits.length > 0;
  if (!has_profanity) return { has_profanity: false, is_toxic: false, is_praise_slang: false, reasons: [] };

  const hasPraise = PRAISE_FOR_SLANG_RE.test(f);
  const COMPLAINT_BAD_RE = /\b(loi|lag|giat|dung hinh|vang|tru tien|mat tien|hoan tien|bi hack|mat khau|khong xem|ko xem|chua xem|v502|e103|nhu cc|nhu lon|nhu cac|khong ai rep|chua rep)\b/;
  const hasBad = EXPLICIT_NEG_RE.test(f) || COMPLAINT_BAD_RE.test(f) || NEG_EMOJI_RE.test(raw) || NEGATION_RE.test(f);
  const is_praise_slang = severeHits.length === 0 && intensifierHits.length > 0 && hasPraise && !hasBad;
  const is_toxic = !is_praise_slang;
  const reasons = [];
  if (severeHits.length) reasons.push(`từ ngữ tục / công kích (${[...new Set(severeHits)].slice(0, 3).join(", ")})`);
  else if (is_toxic && intensifierHits.length) reasons.push(`ngôn từ bậy / bức xúc (${[...new Set(intensifierHits)].slice(0, 3).join(", ")})`);
  return { has_profanity, is_toxic, is_praise_slang, reasons };
}

export function normalize(raw) {
  const pre = preprocess({ text: raw });
  const prof = detectProfanity(pre.original);
  const changes = [];
  let s = pre.normalized;
  // Expand multi-word Gen Z slang phrases before single-word lookup
  for (const [re, rep, label] of SLANG_PHRASES) {
    if (re.test(s)) {
      s = s.replace(re, rep);
      changes.push(label);
    }
  }
  // list each abbreviation that was expanded, for the "original vs normalised" view
  for (const w of pre.masked.split(" ")) { const core = w.toLowerCase().replace(/[.,!?…:;]+$/, ""); if (TEENCODE[core] && TEENCODE[core] !== core) changes.push(`${core} → ${TEENCODE[core]}`); }
  if (/(.)\1{3,}/.test(pre.masked)) changes.push("rút gọn ký tự kéo dài");
  if (pre.pii.length) changes.push(`che thông tin cá nhân: ${pre.pii.join(", ")}`);
  s = s.split(" ").map((w) => {
    const core = w.toLowerCase().replace(/[.,!?…]+$/, "");
    if (EXTRA_TEEN[core] && EXTRA_TEEN[core] !== core) { changes.push(`${w} → ${EXTRA_TEEN[core]}`); return w.toLowerCase().replace(core, EXTRA_TEEN[core]); }
    return w;
  }).join(" ");
  if (prof.is_praise_slang) {
    s = s.replace(INTENSIFIER_SLANG_RE, (m) => { changes.push(`${m} → rất (từ lóng khen)`); return "rất"; });
  } else if (prof.is_toxic) {
    let maskedToxic = false;
    s = s.replace(SEVERE_PROFANITY_RE, () => { maskedToxic = true; return "[***]"; });
    s = s.replace(INTENSIFIER_SLANG_RE, () => { maskedToxic = true; return "[***]"; });
    if (maskedToxic) changes.push("che ngôn từ nhạy cảm");
  }
  if (/([!?.])\1{1,}/.test(s)) { s = s.replace(/([!?.])\1{1,}/g, "$1"); changes.push("bỏ dấu câu lặp"); }
  const emojis = [...new Set(pre.original.match(/\p{Extended_Pictographic}️?/gu) || [])];
  for (const e of emojis) { const m = EMOJI[e] || EMOJI[e.replace(/️/, "")]; if (m) changes.push(`${e} → [${m}]`); }
  const emojiText = emojis.map((e) => EMOJI[e] || EMOJI[e.replace(/️/, "")]).filter(Boolean);
  const textOnly = s.replace(/\p{Extended_Pictographic}️?/gu, "").replace(/\s+/g, " ").trim();
  const noDiacritics = pre.lang === "en" && /[a-z]{2,}/i.test(textOnly) && fold(textOnly) === textOnly.toLowerCase() && /\b(khong|duoc|minh|la|ma|tien|bi|cua|cho)\b/i.test(textOnly);
  return {
    pre,
    prof,
    normalized: textOnly + (emojiText.length ? ` [${emojiText.join(", ")}]` : ""),
    changes: [...new Set(changes)],
    no_diacritics: noDiacritics,
    words: textOnly.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length,
  };
}

// ---------- M1: spam / duplicate tracking across the stream ----------
const DEICTIC = /\b(cai do|cai kia|cai nay thi|vay con|the con|nhu tren|chuyen do|van de do|vu do)\b/;

// Spoilers: a comment that GIVES AWAY the plot is blocked (hidden, never answered). A comment that COMPLAINS about
// being spoiled ("đừng spoil nữa", "ảnh tập 5 spoil cái kết") is a normal complaint and is not blocked.
const SPOIL_WHO_RE = /\b(hung thu|ke chu muu|ke giet nguoi|thu pham|ke phan boi|trum cuoi|ke dung sau|nguoi dung sau|ke sat nhan|ke ac)( that su| chinh| thuc su)? la\b(?! ai\b)/;
const SPOIL_END_RE = /\b(tap cuoi|cuoi phim|cuoi cung|ket phim|doan cuoi|cai ket|ket thuc)\b.{0,40}\b(chet|bi giet|hy sinh|qua doi|chia tay|ly hon|cuoi nhau|ve voi nhau|mat tri nho|song lai|la hung thu|la ke)\b/;
const SPOIL_LEAD_RE = /\b(nam chinh|nu chinh|nhan vat chinh|nam phu|nu phu|main|phan dien)\b.{0,30}\b(chet|bi giet|hy sinh|qua doi)\b/;
const SPOIL_TAG_RE = /^\W*(spoil|spoiler|canh bao spoil)\s*(nhe|nha)?\s*[:\-!]/;
const SPOIL_COMPLAINT_RE = /\b(dung|cam|bi|lam on|xin|ai duyet|ai cho|biet het|mat hay|tuc|buc|chan|ghet)\b/;
const QUESTION_RE = /\?|\b(co|da)\b.{0,30}\bkhong\b\s*$|\b(la ai|the nao|ra sao)\b/;
export function spoilerReveal(text) {
  const f = fold(text);
  if (QUESTION_RE.test(f) || QUESTION_RE.test(String(text))) return null;
  if (SPOIL_WHO_RE.test(f)) return "nói ra hung thủ / kẻ chủ mưu";
  if (SPOIL_END_RE.test(f) || SPOIL_LEAD_RE.test(f)) return "nói ra cái kết / số phận nhân vật";
  if (SPOIL_TAG_RE.test(f) && !SPOIL_COMPLAINT_RE.test(f)) return "tự gắn nhãn spoiler rồi kể nội dung";
  return null;
}
// irony backstop (folded text): a praise word next to a typical bad outcome. A small local model misses these
// ("hay đến mức ngủ ngon trong rạp"), so the pair alone flags the comment for a person and stops an auto-reply.
const IRONY_PRAISE = /\b(hay (qua|den|that|ghe|lam)|xuat sac|dinh (cao|that|cua chop)|tuyet voi|xin (that|qua|ghe)|chuan (that|qua|ghe)|cam on|dang (dong )?tien|sang tao|on dinh|logic|song dong|chu dao|nhanh (lam|ghe|that)|chuyen nghiep|nhiet tinh|than thien|hoan hao|10 diem|diem 10|muot( ma)?|bat ngo qua|kiet tac|ton trong tri tue|thanh cong|doc dao|sau sac|triet ly)\b/;
const IRONY_BAD = /\b(ngu (ngon|gat|quen)|buon ngu|chua mat ngu|ru ngu|mot bieu cam|1 bieu cam|canh nhu (1|mot)|dien do|mat go|doan (truoc|duoc het|sach)|nhu game|game doi dau|kinh mo|xem quang cao|phi tien|tru tien|chua xem duoc|xoay vong|doi tiep|moi (co )?\d+ (ngay|tuan|thang)|thang diem 100|tran trong \d+ phut|thap nien 90|di ve som|nguoi minh ghet|chua hieu phim|lam phien luc minh an|khong rep|chua (ai )?(them )?rep|khong tra loi|khong hieu|chang hieu|doi lich|sub lech|hien 1 chu|vang ra|dung hinh|loi v502|loi e103|mua lai goi|tru 2 lan|hang xom)\b/;
const GENUINE_RESOLVED = /\b(da het loi|het loi|xem duoc .{0,45} roi|xem duoc roi|da tat duoc|da kich hoat|da hoan tien|ngu khong duoc.*am anh|thuc trang dem|cay het|noi da ga|rung minh|nghe (di )?nghe lai|khoc)\b/;
// chit-chat that never concerns the service (greetings, roll calls, weather, food), unless an issue word is present
const CHITCHAT = /\b(chao (ca nha|moi nguoi|cac ban)|diem danh|an (trua|toi|sang) (mon )?gi|an gi chua|co mua khong|troi (dang )?(mua|nang|lanh|nong)|good (morning|night)|hello (ca nha|moi nguoi))\b/;
const ISSUE_WORDS = /\b(loi|tien|thanh toan|goi|tap|app|ung dung|tai khoan|mat khau|giat|lag|ma giam|code|hoan|tru|ban quyen|lich|phat|dang nhap|ho tro)\b/;

const MOCK_NEG_RE = /\b(that vong|gian|ghet|bat den|tru \d+ diem|che nha|che vi|ky cuc|ac qua|khong chiu noi|buc minh)\b/;
const PLAYFUL_PRAISE_REASON_RE = /\b(chi co \d+ tap|co \d+ tap|ngan (qua|ngun)|da het( mat)? roi|het sach|lam phan 2|ra phan 2|phan 2 ngay|phan 2 le|cuon( muon xiu| qua| ghe)?|hap dan( muon xiu| qua)?|coi chua da|xem chua da|thuc (toi|den) \d+ gio|thuc trang dem|cay het|khoc sung( ca)? mat|khoc het nuoc mat|hay gi ma|sao khong ra \d+ tap|biet xem gi day|qua cuon|qua hay|hay qua muc|qua muc cho phep|khong xem duoc phim khac|sau do.*nhat( nheo)?|nang tieu chuan|tieu chuan.*tang|khong thoat ra duoc|khong quen duoc)\b/;
const REAL_SERVICE_ISSUE_RE = /\b(loi|lag|giat|v502|e103|tru tien|mat tien|hoan tien|khong xem duoc|ko xem duoc|khong mo duoc|nut phat|khong ai rep|chua rep|bi hack|mat khau|quang cao|sub|phu de|am thanh|doi lich|sai lich|ban quyen|cat canh|do te|nham chan)\b/;

/** Reverse sarcasm / playful mock-complaint ("quá thất vọng vì phim chỉ có 12 tập, cuốn muốn xỉu"). */
export function playfulPraise(text) {
  const f = fold(text);
  return MOCK_NEG_RE.test(f) && PLAYFUL_PRAISE_REASON_RE.test(f) && !REAL_SERVICE_ISSUE_RE.test(f);
}

export const ironyPair = (text) => {
  if (playfulPraise(text)) return false;
  const f = fold(text);
  if (!IRONY_PRAISE.test(f)) return false;
  if (GENUINE_RESOLVED.test(f) && !/[🙂🙃🤡🙄]/u.test(text)) return false;
  if (IRONY_BAD.test(f)) return true;
  return /[🙂🙃🤡🙄]/u.test(text);
};

/** Layer 1 Sarcasm Suspicion Gate: praise words paired with contrast, numbers, quotes, sarcastic emoji, or length. */
export function sarcasmSuspect(text) {
  if (playfulPraise(text)) return false;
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

const SPAM_RE = [
  /kiem tien/, /click (vao )?link/, /nha cai/, /\bca do\b/, /nap dau/, /vay tien/, /tang (like|follow|sub)/,
  /ban (tai khoan|acc)/, /acc vip/, /gia re/, /\.(xyz|top|click|vip)\b/, /khong can the chap/, /uy tin so 1/,
  /viec nhe luong cao/, /mua (follow|like|sub|view|tim)/, /inbox ngay/, /click nhan qua/,
  /nhan qua (lien tay|mien phi)/, /bam theo doi nhan qua/, /(nhan qua ){2,}/, /\.invalid\b/,
  /(zalo|ib|inbox).{0,25}(acc vip|gia re|ca do|ban acc|khuyen mai hot)/,
];
const NEGATION_RE = /\b(khong|chua|chang|eo|deo|cha)\b/;
const EXPLICIT_NEG_RE = /\b(xam|xam xi|nham|nham nhi|do te|phim do|chan ghe|chan qua|chan ngat|nhat nheo|gia tran|che nha|phi tien|te qua|te hai|te lam|qua te|qua do|that vong|cung do|vo nghia|nham chan|phen|o de|het cuu|xu ca na|cham zn|cham cam|suong|cringe|flop|rac ruoi|nhu rac|nhu cc|nhu lon|nhu cac|kem chat luong|lo bich|xui xeo)\b/;
const NEG_EMOJI_RE = /[😒🙄👎😡🤬😠😤🤮🤢😞💔]/u;
const MIXED_CUE_RE = /\b(nhung|nhung ma|tuy nhien|cung duoc|tam on|duoc cai)\b/;
const RESOLVED_RE = /\b(da het loi|het loi( roi)?|da xem duoc|xem duoc .{0,45} roi|xem duoc roi|da tat duoc|da fix|het lag|ok roi)\b/;
const UNRESOLVED_NEG_RE = /\b(van bi|van thay|van loi|chua xem|khong xem|ko xem|khong mo|ko mo)\b/;

// Step 3: Hard OTT keyword rules -> lock in technical/billing/security at confidence 0.92 without calling LLM
export function hardOttRule(foldedText) {
  if (RESOLVED_RE.test(foldedText) && !UNRESOLVED_NEG_RE.test(foldedText)) return null;
  if (/\b(tru tien (2|hai) lan|thanh toan (2|hai) lan)\b/.test(foldedText)) {
    return { topic: "billing_refund", sentiment: "negative", priority: "urgent", confidence: 0.92, rule: "luật cứng OTT: trừ tiền 2 lần" };
  }
  if (/\b(bi doi mat khau|doi mat khau cua minh|thiet bi la|nguoi la dang nhap|lo otp)\b/.test(foldedText)) {
    return { topic: "account_security", sentiment: "negative", priority: "urgent", confidence: 0.92, rule: "luật cứng OTT: bảo mật tài khoản" };
  }
  if (/\b(khong dang nhap duoc|ko dang nhap duoc|bi khoa tai khoan)\b/.test(foldedText)) {
    return { topic: "account_security", sentiment: "negative", priority: "high", confidence: 0.92, rule: "luật cứng OTT: không đăng nhập được" };
  }
  if (/\b(man hinh den|loi 502|loi v502|\bv502\b|loi e103|\be103\b)\b/.test(foldedText)) {
    const isHigh = /\be103\b/.test(foldedText);
    return { topic: "playback_error", sentiment: "negative", priority: isHigh ? "high" : "medium", confidence: 0.92, rule: "luật cứng OTT: lỗi kỹ thuật nghiêm trọng" };
  }
  return null;
}

// Step 3: Conflict guard before accepting a vector cache hit (>= 0.85)
function hasSentimentConflict(rawText, norm, matchSentiment) {
  if (rawText.includes("🙃") || rawText.includes("🙂")) return true;
  if (ironyPair(`${rawText} ${norm.normalized}`) || sarcasmSuspect(rawText)) return true;
  if (detectProfanity(rawText).is_toxic && matchSentiment !== "negative") return true;
  if (playfulPraise(`${rawText} ${norm.normalized}`) && matchSentiment !== "positive") return true;
  const f = fold(`${rawText} ${norm.normalized}`);
  if (matchSentiment === "positive" && (NEGATION_RE.test(f) || EXPLICIT_NEG_RE.test(f) || NEG_EMOJI_RE.test(rawText))) return true;
  return false;
}
export class SpamTracker {
  constructor({ windowMin = 60, sameAuthorMin = 5, minAuthors = 3 } = {}) {
    this.seen = new Map();
    this.windowMs = windowMin * 60e3;
    this.sameAuthorMs = sameAuthorMin * 60e3;
    this.minAuthors = minAuthors;
  }
  key(text) { return fold(text).replace(/[^a-z0-9]+/g, " ").trim(); }
  check(item) {
    const k = this.key(item.text);
    if (k.length < 12) return { duplicate: false }; // "ok", "?" are not spam waves
    const t = Date.parse(item.created_at || 0) || Date.now();
    const rec = this.seen.get(k) || { hits: [] };
    const recent = rec.hits.filter((h) => Math.abs(t - h.t) <= this.windowMs && h.id !== item.message_id);
    const authors = new Set(recent.map((h) => h.author));
    const authorId = item.profile?.id || item.author;
    const sameAuthor = recent.some((h) => h.author === authorId && Math.abs(t - h.t) <= this.sameAuthorMs);
    if (!rec.hits.some((h) => h.id === item.message_id)) rec.hits.push({ t, author: authorId, id: item.message_id });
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

// ---------- M2/M3: LLM tier (Step 4: compact JSON for fast qwen2.5:7b) ----------
function schemaFor(track) {
  const topics = track.topics.map((t) => t.id);
  return z.object({
    literal_tone: z.enum(["praise", "complaint", "neutral"]).describe("surface tone of the literal words"),
    actual_outcome: z.enum(["good", "bad", "unclear"]).describe("real-world outcome experienced by the viewer/user"),
    is_sarcastic: z.boolean().describe("true if literal_tone is praise while actual_outcome is bad (mỉa mai)"),
    topic: z.enum(topics),
    sentiment: z.enum(SENTIMENTS).describe("sentiment of real intent, not literal words; if is_sarcastic is true MUST be negative"),
    is_ambiguous: z.boolean().describe("true if comment lacks context or could mean several things"),
    confidence: z.number().describe("0..1 certainty"),
  });
}

function batchSchemaFor(track) {
  const topics = track.topics.map((t) => t.id);
  return z.object({
    results: z.array(z.object({
      id: z.string(),
      is_sarcastic: z.boolean(),
      topic: z.enum(topics),
      sentiment: z.enum(SENTIMENTS),
      is_ambiguous: z.boolean(),
      confidence: z.number(),
    })),
  });
}

const SARCASM_CONTRASTIVE =
  `\nSARCASM CHECK (praise words with possible bad twist — check literal_tone vs actual_outcome):\n` +
  `- SARCASM (literal praise + bad outcome -> is_sarcastic=true, sentiment="negative"): "Phim hay đến mức ngủ ngon 2 tiếng", "Diễn xuất sắc 10 cảnh như 1 biểu cảm", "Cảm ơn trừ tiền 2 lần", "App xịn 5 phút xoay vòng 1 lần", "CSKH chuyên nghiệp thứ 2 tới thứ 6 chưa rep 🙂".\n` +
  `- GENUINE PRAISE (good outcome -> is_sarcastic=false, sentiment="positive"): "Xem xong ngủ không được vì ám ảnh quá", "Cảm ơn hỗ trợ đã hết lỗi V502 rồi", "Thức trắng đêm cày hết 12 tập 🔥".`;

function compactSystemPrompt(track, shots, suspect = false) {
  const topics = track.topics.map((t) => `- ${t.id}: ${t.label}`).join("\n");
  return (
    `Classify Vietnamese social comments for "${track.brand.name}".\n` +
    `Topics:\n${topics}\n\n` +
    `Rules:\n` +
    `- Read real intent, not literal words. Vietnamese uses teencode and missing diacritics.\n` +
    `- Sarcasm (mỉa mai): praise ("hay", "xuất sắc", "kiệt tác", "đỉnh", "hoàn hảo", "cảm ơn", "sâu sắc", "điểm 10", "chuyên nghiệp") paired with a bad outcome (falling asleep, predictable, flat acting, 90s CGI, leaving early, not understanding, annoyed while eating, 10/100, no reply, errors) => is_sarcastic=true, sentiment="negative".\n` +
    `- Genuine praise with emotional impact or resolved issue (crying because touching, binge-watching, fixed error) => is_sarcastic=false, sentiment="positive".\n` +
    `- Reverse sarcasm / playful mock-complaint ("quá thất vọng vì phim quá ngắn / chỉ có 12 tập, cuốn quá, bắt đền làm phần 2", "trừ 1 điểm vì làm thức tới 3h sáng", "Chê nha, phim hay quá mức cho phép làm mấy bộ phim xem sau đó thấy nhạt nhẽo hẳn đi") => literal_tone="complaint", actual_outcome="good", is_sarcastic=false, sentiment="positive".\n` +
    `- is_ambiguous=true ONLY when comment is too short/vague/missing context ("cái đó thì sao?", "ok") or truly double-meaning. Clear questions about price/plan/schedule/runtime/subtitles MUST have is_ambiguous=false.\n` +
    `- Mixed praise + complaint ("xem cũng được nhưng đoạn cuối hụt hẫng") => sentiment="mixed".\n` +
    `- Spam/ads => topic="spam", unrelated chatter => topic="off_topic".\n` +
    (suspect ? SARCASM_CONTRASTIVE + "\n" : "") +
    (shots ? `\nNearest labeled examples:\n${shots}` : "")
  );
}

function formatUserPrompt(item, norm) {
  const parts = [];
  if (item.post_context) parts.push(`Post: ${item.post_context}`);
  if (item.film_context) parts.push(`Film: ${item.film_context}`);
  if (item.conversation_history) parts.push(`Thread: ${item.conversation_history}`);
  if (item.grounding) parts.push(`Schedule: ${item.grounding.answer}`);
  parts.push(`Comment: ${norm.normalized}`);
  return parts.join("\n");
}

async function llmTier(item, norm, track, neighbors, suspect = false) {
  const shots = neighbors.slice(0, 3).map((e) => {
    const exp = e.expected || e;
    return `- "${e.raw || e.text}" -> topic=${exp.topic}, sentiment=${exp.sentiment}`;
  }).join("\n");
  return structured({
    schema: schemaFor(track),
    effort: "low",
    maxTokens: 256,
    system: compactSystemPrompt(track, shots, suspect),
    user: formatUserPrompt(item, norm),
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
    maxTokens: 200,
    system:
      `Bạn là bộ kiểm tra châm biếm / mỉa mai (sarcasm) cho bình luận tiếng Việt.\n` +
      `Từ khen bề mặt ("hay", "tuyệt vời", "xuất sắc", "cảm ơn", "xịn", "đỉnh", "chuyên nghiệp", "10 điểm", "sáng tạo") đi kèm trải nghiệm TỆ (buồn ngủ, chán, dễ đoán, diễn đơ, kỹ xảo giả, lỗi kỹ thuật, xoay vòng, văng app, chờ lâu không rep, trừ tiền, emoji 🙂🙃👏🤡) => actual_outcome="bad", is_sarcastic=true.\n` +
      `Khen THẬT khi trải nghiệm TỐT (xúc động, khóc vì phim hay, thức đêm cày phim, đã hết lỗi) => actual_outcome="good", is_sarcastic=false.`,
    user:
      (item.post_context ? `Bài đăng: ${item.post_context}\n` : "") +
      `Bình luận: ${norm.pre.masked}\nChuẩn hoá: ${norm.normalized}`,
  });
}

export async function llmTierBatch(entries, track) {
  const shotMap = new Map();
  for (const { neighbors } of entries) {
    for (const e of (neighbors || []).slice(0, 2)) {
      const k = e.raw || e.text;
      if (k && !shotMap.has(k)) {
        const exp = e.expected || e;
        shotMap.set(k, `- "${k}" -> topic=${exp.topic}, sentiment=${exp.sentiment}`);
      }
      if (shotMap.size >= 6) break;
    }
  }
  const shots = [...shotMap.values()].join("\n");
  const lines = entries.map(({ item, norm }) =>
    `[id=${item.message_id}]${item.post_context ? ` (Post: ${item.post_context})` : ""} ${norm.normalized}`
  ).join("\n");
  const out = await structured({
    schema: batchSchemaFor(track),
    effort: "low",
    maxTokens: Math.min(1024, entries.length * 90 + 64),
    system: compactSystemPrompt(track, shots, false) + `\nReturn one object per input id in the "results" array.`,
    user: lines,
  });
  return new Map((out.results || []).map((r) => [r.id, r]));
}

// ---------- routing per the organisers' Automation_Policy (AUTO001-005) ----------
// Our topics mapped onto the policy vocabulary: legal = copyright, security = account_security,
// payment/refund = billing_refund, complaint = any negative non-spam comment, irrelevant = off_topic.
export function route(r, track = {}) {
  const a = track.automation || {};
  const threshold = a.auto_reply_threshold ?? 0.9;
  const escalate = a.escalate_topics || ["account_security", "copyright"];
  const review = a.review_topics || ["billing_refund"];
  if (r.is_spoiler && !r.is_spam) return { action: "BLOCK", action_rule: "SPOIL001", action_reason: "tiết lộ nội dung phim (spoiler): chặn / ẩn bình luận, không phản hồi" };
  if (r.needs_context && !r.is_spam) return { action: "HUMAN_REVIEW", action_rule: "AUTO005", action_reason: "thiếu ngữ cảnh: hỏi lại thay vì đoán (POL010)" };
  if (r.is_toxic && !r.is_spam) {
    if (r.is_off_topic) return { action: "ESCALATE", action_rule: "AUTO003", action_reason: "ngôn từ công kích / quấy rối: chuyển kiểm duyệt xử lý" };
    return { action: "HUMAN_REVIEW", action_rule: "AUTO002", action_reason: "ngôn từ bức xúc / nhạy cảm: cần người xử lý khéo léo" };
  }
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
const LLM_PROMPT_VERSION = 6;
export function llmKey(item) {
  const g = item.grounding;
  return JSON.stringify([LLM_PROMPT_VERSION, String(item.text).trim().toLowerCase(), item.conversation_history || "", item.message_type === "reply",
    g ? [g.status, Boolean(g.superseded?.length), Boolean(g.mismatch)] : null, item.profile?.moderation_note || "", Boolean(item.profile?.is_brand)]);
}

// ---------- combine (5-step hybrid pipeline) ----------
export async function analyze(item, track, ctx = {}) {
  const t0 = Date.now();
  // Step 2: M1 normalisation, PII masking & spam/profanity detection (pure JS)
  const norm = normalize(item.text);
  const prof = norm.prof || detectProfanity(item.text);
  const dup = ctx.spam?.check(item);
  const spam = spamSignals(item, norm, dup);
  const m = ctx.models;
  const nb = m ? { topic: m.topic.predict(item.text), sentiment: m.sentiment.predict(item.text), priority: m.priority.predict(item.text) } : null;
  const neighbors = m ? m.neighbors.search(`${item.text}`, 8, (r) => r.message_id === item.message_id) : [];

  const f0 = fold(item.text);
  const foldedAll = fold(`${norm.normalized} ${item.text}`);
  const chitchat = norm.words <= 10 && CHITCHAT.test(f0) && !ISSUE_WORDS.test(f0);
  const pointerAlone = norm.words <= 8 && DEICTIC.test(f0) && !item.conversation_history;
  const needsContext = norm.words <= 8 && DEICTIC.test(f0);
  const spoiler = !(spam.is_spam && spam.content) ? spoilerReveal(item.text) : null;
  const rule_final = spam.is_spam && spam.content ? "spam rõ ràng (quảng cáo / link)"
    : spoiler ? `tiết lộ nội dung phim (${spoiler}): chặn`
    : chitchat ? "tán gẫu, không liên quan đến dịch vụ"
    : pointerAlone ? "chỉ trỏ về tin trước mà không có tin trước: hỏi lại" : null;

  // Step 3a: Hard OTT keyword rules (0ms, confidence 0.92, no LLM)
  const ottRule = !rule_final ? hardOttRule(foldedAll) : null;

  // Exact labelled memory hit
  const memo = m?.memory && !item.conversation_history && !DEICTIC.test(f0) ? m.memory.get(memoryKey(item.text)) : null;
  const memory_hit = memo && memo.message_id !== item.message_id ? memo : null;
  // Layer 1 Sarcasm Suspicion Gate & Reverse Sarcasm check
  const isResolved = RESOLVED_RE.test(foldedAll) && !UNRESOLVED_NEG_RE.test(foldedAll);
  const isPlayfulPraise = playfulPraise(foldedAll) || playfulPraise(item.text);
  const hasMockNegConflict = MOCK_NEG_RE.test(foldedAll) && /\b(hay|cuon|hap dan|dinh|tieu chuan|xuat sac|tuyet voi|me|thich)\b/.test(foldedAll);
  const suspect = !isPlayfulPraise && !isResolved && !hasMockNegConflict && sarcasmSuspect(item.text);
  // Step 3b: Local Vector Cosine Similarity (paraphrase-multilingual-MiniLM-L12-v2)
  const g = item.grounding;
  let vec = ctx.precomputedVec || null;
  let vecMatches = ctx.precomputedVecMatches || [];
  let vector_hit = null;
  const embedText = buildEmbedText(item, norm.normalized);
  if (!rule_final && !ottRule && !memory_hit && ctx.vectors?.ready && !vec) {
    const res = await ctx.vectors.search(embedText, 3, item.message_id);
    vec = res.vec;
    vecMatches = res.matches;
  }
  if (!rule_final && !ottRule && !memory_hit && vecMatches.length) {
    const top = vecMatches[0];
    if (
      top.similarity >= 0.85 &&
      !hasSentimentConflict(item.text, norm, top.sentiment) &&
      !item.conversation_history &&
      !needsContext &&
      !(g && (g.mismatch || g.status === "unknown_episode"))
    ) {
      vector_hit = top;
    }
  }

  // Fast Naive Bayes very sure backstop
  const fastSure = nb && nb.topic[0]?.p >= 0.99 && nb.sentiment[0]?.p >= 0.99 && nb.priority[0]?.label !== "urgent"
    && !ironyPair(item.text) && !suspect && !isPlayfulPraise && !hasMockNegConflict && !prof.has_profanity && !item.conversation_history && !(g && (g.mismatch || g.status === "unknown_episode"));

  const llm_skipped = rule_final
    || (ottRule ? ottRule.rule : null)
    || (memory_hit ? `trùng bình luận đã có nhãn (${memory_hit.message_id})` : null)
    || (vector_hit ? `vector cosine ${(vector_hit.similarity * 100).toFixed(1)}% (${vector_hit.source})` : null)
    || (fastSure ? "mô hình nhanh chắc ≥ 99%" : null);

  // Step 4: Final stop — qwen2.5:7b only for ~15% hard cases
  let llm = ctx.precomputedLlm || null, llm_error;
  const useLLM = !llm && llmEnabled() && ctx.useLLM !== false && !llm_skipped && !(ctx.cascade && nb && nb.topic[0]?.p >= ctx.cascade && nb.sentiment[0]?.p >= ctx.cascade && !spam.reasons.length && !suspect);
  let llm_cached = false;
  let sarcasm_verified = false;
  if (useLLM) {
    try {
      const key = ctx.llmCache && llmKey(item);
      const hit = key && ctx.llmCache.get(key);
      if (hit) { llm = await hit; llm_cached = true; }
      else {
        const shots = vecMatches.length ? vecMatches : neighbors;
        const p = llmTier(item, norm, track, shots, suspect);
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
  let topic = llm?.topic || ottRule?.topic || vector_hit?.topic || (topicIds.includes(nbTopic) ? nbTopic : null) || track.topics.find((t) => t.fallback)?.id || topicIds[0];
  let sentiment = llm?.sentiment || ottRule?.sentiment || vector_hit?.sentiment || nbSent || "neutral";
  if (chitchat) { topic = "off_topic"; sentiment = "neutral"; }
  // irony is a complaint whatever label the model gave the literal words
  const irony = !isPlayfulPraise && !isResolved && ironyPair(`${item.text} ${norm.normalized}`);
  const llmSarcastic = !isPlayfulPraise && !isResolved && (Boolean(llm?.is_sarcastic) || (llm?.literal_tone === "praise" && llm?.actual_outcome === "bad"));
  const is_sarcastic = llmSarcastic || irony;
  if (is_sarcastic && (sentiment === "positive" || sentiment === "neutral")) sentiment = "negative";
  const spamTopics = track.spam_topics || ["spam", "off_topic"];
  // Explicit Vietnamese negative slang / negative emoji guard: never override when LLM confirmed actual_outcome === "good"
  const allowNegGuard = !llm || llm.actual_outcome !== "good";
  if (sentiment === "positive" && !isPlayfulPraise && !isResolved && !MIXED_CUE_RE.test(foldedAll) && (prof.is_toxic || (allowNegGuard && (EXPLICIT_NEG_RE.test(foldedAll) || NEG_EMOJI_RE.test(item.text))))) {
    sentiment = "negative";
  }
  if (isResolved && !prof.is_toxic && !spamTopics.includes(topic) && /\b(cam on|xem duoc|het loi|da tat duoc|de dung|ok roi)\b/.test(foldedAll)) {
    sentiment = "positive";
  }
  if (topic === "copyright" && !/\b(vi pham|xam pham|kien|luat su|to cao|an cap|bao chi|cong an)\b/.test(foldedAll) && !prof.is_toxic) {
    if (/\b(can gap|lien he|xin quyen|cho phep|hoi truong|trich doan)\b/.test(foldedAll) && !EXPLICIT_NEG_RE.test(foldedAll) && !NEG_EMOJI_RE.test(item.text)) {
      sentiment = "neutral";
    }
  }
  if (isPlayfulPraise && !prof.is_toxic && !spamTopics.includes(topic)) {
    sentiment = "positive";
  }
  if (prof.is_toxic && sentiment === "neutral" && !spamTopics.includes(topic)) {
    sentiment = "negative";
  }
  if (prof.is_praise_slang && !spamTopics.includes(topic) && sentiment === "neutral") {
    sentiment = "positive";
  }
  let priority = ottRule?.priority || vector_hit?.priority || llm?.priority || nb?.priority[0]?.label || "low";
  if (memory_hit) ({ topic, sentiment, priority } = memory_hit);
  if (spoiler) { topic = topicIds.includes("spoiler") ? "spoiler" : topic; if (sentiment === "positive") sentiment = "neutral"; }

  let contextTopic = null;
  if (needsContext && !llm && m && item.conversation_history) {
    contextTopic = m.topic.predict(String(item.conversation_history).replace(/^Trước đó:\s*/i, ""))[0];
    if (contextTopic && topicIds.includes(contextTopic.label) && !spamTopics.includes(contextTopic.label)) topic = contextTopic.label; else contextTopic = null;
  }

  // spam: rules OR model; never let a real complaint or playful praise be swallowed by off_topic/spam
  const is_spam = !isPlayfulPraise && ((spam.is_spam && (spam.content || spamTopics.includes(topic))) || (memory_hit ? memory_hit.is_spam === true || topic === "spam" : llm ? llm.topic === "spam" : topic === "spam" && (nb?.topic[0]?.p ?? 0) > 0.6));
  if (isPlayfulPraise && spamTopics.includes(topic)) {
    topic = topicIds.includes("content_feedback") ? "content_feedback" : (track.topics.find((t) => !spamTopics.includes(t.id))?.id || topic);
  }
  const is_off_topic = topic === "off_topic" && !needsContext;
  if (is_spam && !spamTopics.includes(topic)) topic = is_off_topic ? "off_topic" : "spam";
  if (spamTopics.includes(topic)) { sentiment = prof.is_toxic ? "negative" : llm?.sentiment && topic === "off_topic" ? llm.sentiment : "neutral"; }
  if (isPlayfulPraise && !prof.is_toxic && !spamTopics.includes(topic)) sentiment = "positive";

  // confidence: agreement between tiers + each tier's own certainty
  const pNB = (list, label) => list?.find((x) => x.label === label)?.p ?? 0;
  const agreeTopic = nb ? nbTopic === topic : null, agreeSent = nb ? nbSent === sentiment : null;
  let confidence;
  if (ottRule) confidence = ottRule.confidence;
  else if (vector_hit) confidence = Number(vector_hit.similarity.toFixed(2));
  else if (llm && nb) {
    const c = Math.min(1, llm.confidence ?? 0.85);
    confidence = agreeTopic ? c + (1 - c) * 0.5 * pNB(nb.topic, topic) : c * (1 - 0.35 * (nb.topic[0]?.p ?? 0));
    if (agreeSent === false && (nb.sentiment[0]?.p ?? 0) > 0.7) confidence *= 0.9;
  }
  else if (llm) confidence = Math.min(1, llm.confidence ?? 0.85) * 0.9;
  else if (nb) confidence = 0.6 * (nb.topic[0]?.p ?? 0) + 0.4 * (nb.sentiment[0]?.p ?? 0);
  else confidence = 0.3;
  if (is_spam && spam.is_spam) confidence = Math.max(confidence, 0.9);
  if (chitchat) confidence = Math.max(confidence, 0.85);
  if (memory_hit) confidence = memory_hit.is_ambiguous ? 0.6 : 0.97;
  if (spoiler) confidence = Math.max(confidence, 0.92);
  if (needsContext && !is_spam) confidence = Math.min(confidence, llm ? 0.75 : contextTopic ? 0.6 : 0.4);
  confidence = Number(Math.min(0.99, confidence).toFixed(2));

  // ambiguity: explicit, with reasons a moderator can act on
  const CLEAR_QUESTION_TOPICS = ["plan_pricing", "content_request", "schedule_release", "promotion"];
  const isClearQuestion = CLEAR_QUESTION_TOPICS.includes(topic) && norm.words >= 5 && !needsContext && !is_sarcastic && !is_spam && !(item.grounding && (item.grounding.mismatch || item.grounding.status === "unknown_episode"));
  const amb = [];
  if (needsContext && !is_spam) amb.push(contextTopic ? `câu chỉ tham chiếu tin trước ("cái đó / cái kia"): chủ đề suy từ ngữ cảnh trước đó (${contextTopic.label})` : item.conversation_history ? `câu chỉ tham chiếu tin trước ("cái đó / cái kia"): cần đọc cả luồng` : `câu chỉ tham chiếu tin trước ("cái đó / cái kia") nhưng không có ngữ cảnh: cần hỏi lại`);
  if (llm?.is_ambiguous && !(isClearQuestion && confidence >= 0.7)) amb.push(llm.ambiguity_reason || "AI đánh giá là mơ hồ");
  if (!is_spam && norm.words <= 3 && !ottRule) amb.push("quá ngắn, thiếu ngữ cảnh");
  if (is_sarcastic && !is_spam) amb.push(llmSarcastic ? "có dấu hiệu mỉa mai: lời khen nhưng ý chê" : "có thể mỉa mai: lời khen đi cùng một hệ quả xấu");
  if (item.grounding && !is_spam && (item.grounding.status === "unknown_episode" || item.grounding.mismatch)) amb.push(item.grounding.mismatch ? `nhắc phim khác bài đăng: ${item.grounding.mismatch}` : "không xác định được phim/tập trong catalog: cần hỏi lại (POL010)");
  if (nb && llm && agreeTopic === false && !is_spam && (nb.topic[0]?.p ?? 0) >= 0.6) amb.push(`hai tầng phân loại khác nhau (AI: ${topic}, mô hình nhanh: ${nbTopic})`);
  if (memory_hit?.is_ambiguous) amb.push("người gán nhãn đánh dấu câu này là mơ hồ");
  if (!is_spam && confidence < 0.5) amb.push(`độ tin cậy thấp (${confidence})`);
  const is_ambiguous = !spoiler && amb.length > 0;

  // Step 5: Pure JS M3 priority rule engine (aligned with track.json priority_rules)
  const reasons = [];
  const ironyOverride = is_sarcastic && (llm ? llm.sentiment === "positive" : nbSent === "positive");
  if (ironyOverride) reasons.push(`${llm ? "AI" : "mô hình nhanh"} đọc là khen, nhưng lời khen đi cùng một hệ quả xấu: xếp tiêu cực (mỉa mai)`);
  if (isPlayfulPraise && !prof.is_toxic) reasons.push("khen ngược: dùng từ chê đùa nhưng thực chất rất thích phim / mong phần tiếp theo");
  if (isResolved && !prof.is_toxic) reasons.push("đã tự xử lý / hết lỗi: hạ mức ưu tiên thấp");
  if (prof.is_toxic && prof.reasons.length) reasons.push(`Phát hiện ${prof.reasons.join("; ")}`);
  if (ottRule) reasons.push(ottRule.rule);
  const crisis = (track.escalation?.keywords || []).filter((k) => has(foldedAll, k));
  const HIGH_BILLING_RE = /\b(chua kich hoat|khong kich hoat|chua len goi|tien da tru.*chua)\b/;
  const HIGH_PLAYBACK_RE = /\be103\b/;
  const HIGH_CS_RE = /\b(hai lan|2 lan|nhieu lan|chua duoc phan hoi|khong ai tra loi|that vong)\b/;
  const COPYRIGHT_CRISIS_RE = /\b(vi pham|xam pham|kien|luat su|to cao|an cap|bao chi|cong an)\b/;
  if (spamTopics.includes(topic) || is_spam) {
    priority = "low";
    reasons.push("spam / không liên quan");
  } else if (isResolved && !prof.is_toxic && !crisis.length) {
    priority = "low";
  } else {
    const p = item.profile;
    const isVip = p && (p.is_vip || ["kol", "press", "media", "influencer", "vip"].includes(String(p.account_type || "").toLowerCase()) || p.followers >= 50_000);
    const isHighIssue = sentiment === "negative" && (
      topic === "account_security" ||
      (topic === "billing_refund" && HIGH_BILLING_RE.test(foldedAll)) ||
      (topic === "playback_error" && HIGH_PLAYBACK_RE.test(foldedAll)) ||
      (topic === "customer_service" && HIGH_CS_RE.test(foldedAll))
    );
    if (crisis.length && priority !== "urgent") {
      priority = "urgent";
      reasons.push(`từ khoá khủng hoảng: ${crisis.join(", ")}`);
    } else if (topic === "copyright" && !COPYRIGHT_CRISIS_RE.test(foldedAll) && !prof.is_toxic) {
      priority = "medium";
      if (!reasons.length) reasons.push("liên hệ bản quyền / quyền chiếu: chuyển nhóm chuyên trách");
    } else if (isHighIssue || (prof.is_toxic && ["playback_error", "billing_refund", "customer_service", "account_security"].includes(topic)) || (isVip && ["negative", "mixed"].includes(sentiment))) {
      if (LEVELS.indexOf(priority) < LEVELS.indexOf("high")) priority = "high";
      if (isVip && ["negative", "mixed"].includes(sentiment)) reasons.push(`người viết có ảnh hưởng (${p.account_type || "VIP"}, ${(p.followers || 0).toLocaleString("vi")} người theo dõi)`);
      else if (!reasons.length) reasons.push(`khiếu nại ưu tiên cao thuộc nhóm ${topic}`);
    } else if (!memory_hit && !ottRule && priority === "high" && !isHighIssue && !isVip && !prof.is_toxic) {
      priority = "medium";
    } else if ((sentiment === "negative" && ["playback_error", "billing_refund", "promotion", "spoiler", "schedule_release", "customer_service"].includes(topic)) || is_ambiguous || confidence < 0.75) {
      if (isClearQuestion && !is_ambiguous && confidence >= 0.7) priority = "low";
      else if (LEVELS.indexOf(priority) < LEVELS.indexOf("medium")) {
        priority = "medium";
        reasons.push(is_ambiguous ? "ca mơ hồ: cần người trực kênh kiểm tra" : sentiment === "negative" ? `khiếu nại mức trung bình thuộc nhóm ${topic}` : `độ tin cậy ${confidence} < 0.75`);
      }
    }
    if (item.like_count >= 200 && sentiment === "negative" && priority !== "urgent") {
      priority = bump(priority);
      reasons.push(`bình luận được ${item.like_count} lượt thích`);
    }
  }

  if (spoiler && !prof.is_toxic && !is_spam) {
    priority = "medium";
    reasons.length = 0;
    reasons.push(`spoiler: ${spoiler}, bình luận bị chặn để không lộ nội dung cho người chưa xem`);
  }

  // Step 4 self-learning: cache high-confidence non-ambiguous LLM outputs into VectorStore
  if (llm && ctx.vectors?.ready && vec && confidence >= 0.88 && !is_ambiguous && !is_sarcastic && !is_spam && !prof.is_toxic) {
    ctx.vectors.addLearned({ id: item.message_id, text: embedText, raw: item.text, vec, topic, sentiment, priority, confidence, is_ambiguous: false });
  }

  const routing = route({ topic, sentiment, priority, confidence, is_spam, is_off_topic, is_sarcastic: is_sarcastic && !is_spam, is_spoiler: Boolean(spoiler), is_toxic: prof.is_toxic, is_ambiguous, needs_context: needsContext, pii: norm.pre.pii, crisis }, track);

  return {
    message_id: item.message_id,
    film_id: item.film?.film_id || item.film_id || null, film_title: item.film?.title || null,
    grounding: item.grounding || null,
    ...routing,
    original: item.text,
    normalized: norm.normalized,
    normalized_rules: norm.normalized,
    normalization_changes: norm.changes,
    pii: norm.pre.pii,
    is_spam, is_off_topic: Boolean(is_off_topic),
    spam_reasons: spam.reasons,
    duplicate: dup?.duplicate ? { copies: dup.copies, authors: dup.authors } : null,
    topic, topic_label: track.topics.find((t) => t.id === topic)?.label || topic,
    secondary_topic: null,
    sentiment, priority, priority_reasons: [...new Set(reasons)],
    confidence,
    is_ambiguous, ambiguity_reasons: amb,
    is_sarcastic,
    is_spoiler: Boolean(spoiler), spoiler_reason: spoiler,
    is_toxic: prof.is_toxic,
    has_profanity: prof.has_profanity,
    toxic_reasons: prof.reasons,
    sarcasm_suspect: suspect,
    sarcasm_verified,
    tiers: {
      llm: llm ? { topic: llm.topic, sentiment: llm.sentiment, confidence: llm.confidence, is_sarcastic: llm.is_sarcastic } : null,
      vector: vector_hit ? { id: vector_hit.id, similarity: Number(vector_hit.similarity.toFixed(3)), topic: vector_hit.topic, sentiment: vector_hit.sentiment, source: vector_hit.source } : null,
      fast: nb ? { topic: nb.topic.slice(0, 3).map((x) => ({ ...x, p: Number(x.p.toFixed(2)) })), sentiment: nb.sentiment.slice(0, 2).map((x) => ({ ...x, p: Number(x.p.toFixed(2)) })), priority: nb.priority[0]?.label } : null,
      neighbors: (vecMatches.length ? vecMatches : neighbors.slice(0, 4)).map((n) => ({
        message_id: n.id || n.message_id,
        text: n.raw || n.text,
        topic: n.topic || n.expected?.topic,
        sentiment: n.sentiment || n.expected?.sentiment,
        score: Number((n.similarity ?? n.score ?? 0).toFixed(3)),
      })),
    },
    engine: llm ? "llm+fast" : ottRule ? "rules" : vector_hit ? "vector" : memory_hit ? "memory" : rule_final ? "rules" : nb ? "fast" : "rules",
    rule_final: rule_final || ottRule?.rule || null,
    llm_skipped,
    llm_error,
    llm_cached,
    latency_ms: Date.now() - t0,
  };
}

// Step 4: Micro-batch processor for 5-10 hard cases queued from live stream
export async function analyzeBatch(items, track, ctx = {}) {
  if (!items.length) return [];
  if (items.length === 1 || !llmEnabled() || ctx.useLLM === false) {
    return Promise.all(items.map((it) => analyze(it, track, ctx)));
  }
  // Prepare norm + vector neighbors for each item in the micro-batch
  const prepared = [];
  for (const item of items) {
    const norm = normalize(item.text);
    const embedText = buildEmbedText(item, norm.normalized);
    let vec = null, vecMatches = [];
    if (ctx.vectors?.ready) {
      const res = await ctx.vectors.search(embedText, 3, item.message_id);
      vec = res.vec; vecMatches = res.matches;
    }
    const neighbors = vecMatches.length ? vecMatches : (ctx.models ? ctx.models.neighbors.search(`${item.text}`, 3, (r) => r.message_id === item.message_id) : []);
    prepared.push({ item, norm, vec, vecMatches, neighbors });
  }
  let llmMap = new Map();
  try {
    llmMap = await llmTierBatch(prepared, track);
  } catch (e) {
    // Fallback to individual analyze calls if batch JSON parsing fails
    return Promise.all(prepared.map(({ item, vec, vecMatches }) => analyze(item, track, { ...ctx, precomputedVec: vec, precomputedVecMatches: vecMatches })));
  }
  const out = [];
  for (const { item, vec, vecMatches } of prepared) {
    const precomputedLlm = llmMap.get(item.message_id) || null;
    out.push(await analyze(item, track, { ...ctx, precomputedLlm, precomputedVec: vec, precomputedVecMatches: vecMatches }));
  }
  return out;
}
