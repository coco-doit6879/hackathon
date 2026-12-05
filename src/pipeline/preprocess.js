// Stage 1 - Preprocess: normalize Vietnamese social text, mask PII, detect spam & language.

const TEENCODE = {
  ko: "không", k: "không", kh: "không", khong: "không", hok: "không", hk: "không",
  dc: "được", đc: "được", duoc: "được", dk: "được",
  sp: "sản phẩm", mn: "mọi người", mng: "mọi người", ad: "admin", ib: "inbox",
  j: "gì", z: "vậy", v: "vậy", vs: "với", r: "rồi", ms: "mới", bt: "bình thường",
  tks: "cảm ơn", thanks: "cảm ơn", thank: "cảm ơn", cmt: "bình luận", acc: "tài khoản",
  tk: "tài khoản", sdt: "số điện thoại", đt: "điện thoại", app: "ứng dụng", fb: "facebook",
  ntn: "như thế nào", sao: "sao", trc: "trước", lm: "làm", ng: "người", nhiu: "nhiêu",
};

const SPAM_PATTERNS = [
  /kiếm tiền (online|tại nhà)/i, /inbox (mình|em) (để|nhận)/i, /click (vào )?link/i,
  /vay (tiền|vốn) (nhanh|online)/i, /(18\+|sex|casino|cá cược|nhà cái)/i, /tăng (like|follow|sub)/i,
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

  // Expand teencode word-by-word (keeps the masked tokens intact)
  const normalized = masked
    .replace(/(.)\1{3,}/g, "$1$1") // "quáaaaa" -> "quáa"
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

  return {
    original,
    masked,
    normalized,
    lang,
    pii: [...new Set(pii)],
    urls,
    flags: { isSpam, promptInjection, onlyTags, emojiOnly, empty: text.length === 0 },
  };
}

/** Remove Vietnamese diacritics - used for fuzzy keyword matching and retrieval. */
export function fold(s) {
  return String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");
}
