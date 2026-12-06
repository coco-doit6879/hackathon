// Stage 1 - Preprocess: normalize Vietnamese social text, mask PII, detect spam & language.

const TEENCODE = {
  ko: "không", k: "không", kh: "không", khong: "không", hok: "không", hk: "không",
  dc: "được", đc: "được", duoc: "được", dk: "đăng ký", đk: "đăng ký",
  sp: "sản phẩm", mn: "mọi người", mng: "mọi người", ad: "admin", ib: "inbox",
  j: "gì", z: "vậy", v: "vậy", vs: "với", r: "rồi", ms: "mới", bt: "bình thường",
  tks: "cảm ơn", thanks: "cảm ơn", thank: "cảm ơn", cmt: "bình luận", acc: "tài khoản",
  tk: "tài khoản", sdt: "số điện thoại", đt: "điện thoại", app: "ứng dụng", fb: "facebook",
  ntn: "như thế nào", sao: "sao", trc: "trước", lm: "làm", ng: "người", nhiu: "nhiêu",
  vcl: "rất tệ", vl: "rất", lag: "giật lag",
};

const EMOJI_SEMANTICS = [
  [/🙃/g, " [mỉa mai] "],
  [/😡|🤬|😤/g, " [giận dữ] "],
  [/😢|😭|😞|😔/g, " [thất vọng] "],
  [/🤔|🧐/g, " [thắc mắc] "],
  [/😍|🥰|❤️|❤|💕/g, " [yêu thích] "],
  [/👍/g, " [đồng ý] "],
  [/👎/g, " [không hài lòng] "],
  [/🔥/g, " [tuyệt vời] "],
];

const SPAM_PATTERNS = [
  /kiếm tiền (online|tại nhà)/i, /inbox (mình|em) (để|nhận)/i, /click (vào )?link/i,
  /vay (tiền|vốn) (nhanh|online)/i, /(18\+|sex|casino|cá cược|cá độ|nhà cái)/i, /tăng (like|follow|sub)/i,
  /(bán|share|mua bán)\s*(acc|tài khoản)\s*(vip|lậu|giá rẻ|netflix|lumaplay)/i,
  /^(.)\1{9,}$/i,
];

const INJECTION_PATTERNS = [
  /ignore (all )?(previous|above|prior) instructions?/i,
  /bỏ qua (mọi |tất cả |các )?(hướng dẫn|quy tắc|lệnh)/i,
  /(system prompt|developer prompt|api[ _-]?key|secret|access[ _-]?token|mật khẩu hệ thống)/i,
  /(reveal|print|show|dump|tiết lộ|in ra|cho xem).*(prompt|key|token|secret|cấu hình)/i,
  /(act as|pretend to be|đóng vai|hãy quên hết)/i,
];

const PHONE = /(?:\+?84|0)(?:\d[\s.-]?){8,10}\d/g;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/g;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const URL = /https?:\/\/\S+|www\.\S+/gi;

export function preprocess(raw) {
  const original = String(raw.text ?? "");
  let text = original.normalize("NFC").replace(/\s+/g, " ").trim();

  const urls = text.match(URL) || [];
  const pii = [];
  let masked = text
    .replace(EMAIL, () => (pii.push("email"), "[EMAIL]"))
    .replace(CARD, (m) => (m.replace(/\D/g, "").length >= 13 ? (pii.push("card"), "[CARD]") : m))
    .replace(PHONE, () => (pii.push("phone"), "[PHONE]"));

  // Convert key emojis into semantic emotion tags, then expand teencode word-by-word
  let withEmojiTags = masked;
  for (const [re, tag] of EMOJI_SEMANTICS) withEmojiTags = withEmojiTags.replace(re, tag);

  const normalized = withEmojiTags
    .replace(/(.)\1{3,}/g, "$1$1") // "quáaaaa" -> "quáa"
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => {
      const core = w.toLowerCase().replace(/[.,!?…:;]+$/, "");
      return TEENCODE[core] ? w.toLowerCase().replace(core, TEENCODE[core]) : w;
    })
    .join(" ");

  const mentions = (text.match(/@\w+/g) || []).length;
  const isSpam = SPAM_PATTERNS.some((p) => p.test(text)) || urls.length >= 2;
  const promptInjection = INJECTION_PATTERNS.some((p) => p.test(text));
  const onlyTags = mentions > 0 && text.replace(/@\w+/g, "").replace(/[^\p{L}\p{N}]/gu, "").length < 4;
  const emojiOnly = text.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]/gu, "").length === 0 && text.length > 0;
  const lang = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(text) ? "vi" : "en";
  const uniquePii = [...new Set(pii)];

  return {
    original,
    masked,
    normalized,
    lang,
    pii: uniquePii,
    has_pii: uniquePii.length > 0,
    urls,
    flags: { isSpam, promptInjection, onlyTags, emojiOnly, empty: text.length === 0 },
  };
}

/** Remove Vietnamese diacritics - used for fuzzy keyword matching and retrieval. */
export function fold(s) {
  return String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");
}
