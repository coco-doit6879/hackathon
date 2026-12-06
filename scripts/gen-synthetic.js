// Synthetic LumaPlay dataset shaped like the organisers' tables (Bang3 Activity + Bang1 Users):
//   Social_Posts, Social_Profiles, Social_Messages, Social_Labels_Train
// Deterministic (seeded). Usage: node scripts/gen-synthetic.js [--n 900] [--out datasets/synthetic]
// The real files will replace these; src/dataset.js maps column names loosely.
import fs from "node:fs";
import path from "node:path";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg("n", 900));
const OUT = arg("out", "datasets/synthetic");

let seed = 20261206;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const chance = (p) => rnd() < p;
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

// ---------- posts ----------
const PLATFORMS = ["facebook", "youtube", "tiktok"];
const POSTS = [
  ["announcement", "LumaPlay tăng giá gói Premium từ 01/01, gói Basic giữ nguyên 79k/tháng.", "subscription_billing"],
  ["promotion", "Ưu đãi Black Friday: giảm 50% gói năm, nhập mã LUMA50 trước 30/11.", "promotion"],
  ["promotion", "Minigame: bình luận tên bộ phim bạn mong chờ nhất để nhận 3 tháng Premium miễn phí!", "promotion"],
  ["content", "Trailer chính thức 'Ánh Trăng Phương Nam' - công chiếu độc quyền 15/12 trên LumaPlay.", "content"],
  ["content", "Tập 12 'Gia Đình Là Số 1' đã lên sóng, xem ngay!", "content"],
  ["content", "Trực tiếp chung kết V.League tối nay 19h00 chỉ có trên LumaPlay.", "content"],
  ["update", "Cập nhật ứng dụng LumaPlay 5.2: giao diện mới, tải phim xem offline.", "app_account"],
  ["notice", "Thông báo bảo trì hệ thống 0h-2h ngày 05/12.", "playback_quality"],
  ["content", "Top 10 phim Hàn được xem nhiều nhất tháng 11 trên LumaPlay.", "content"],
  ["brand", "Cảm ơn 5 triệu người dùng đã đồng hành cùng LumaPlay!", "general_feedback"],
  ["promotion", "Tặng 1 tháng Premium khi liên kết ví MoMo.", "promotion"],
  ["content", "Phim mới 'Biệt Đội Săn Mồi' bản 4K HDR đã có mặt.", "playback_quality"],
];
const t0 = Date.parse("2026-12-01T00:00:00+07:00");
const posts = POSTS.map(([type, content, topic], i) => ({
  post_id: `P${String(i + 1).padStart(3, "0")}`,
  platform: PLATFORMS[i % 3],
  page_name: "LumaPlay Official",
  post_type: type,
  content,
  published_at: new Date(t0 + i * 9 * 3600e3).toISOString(),
  _topic: topic,
}));

// ---------- profiles ----------
const FIRST = ["Minh", "Lan", "Hùng", "Trang", "Phúc", "Ngọc", "Tuấn", "Thảo", "Khoa", "Vy", "Nam", "Linh", "Quân", "Hà", "Đức", "My", "Bảo", "Anh", "Huy", "Nhi", "Long", "Yến", "Sơn", "Tâm"];
const LAST = ["Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Võ", "Đặng", "Bùi", "Đỗ", "Huỳnh"];
const profiles = [];
const addProfile = (type, extra = {}) => {
  const id = `U${String(profiles.length + 1).padStart(4, "0")}`;
  const followers = { customer: int(20, 2500), kol: int(80_000, 1_200_000), press: int(200_000, 3_000_000), bot: int(0, 40), brand: int(5_000, 50_000) }[type];
  profiles.push({
    profile_id: id,
    display_name: `${pick(LAST)} ${pick(FIRST)}`,
    platform: pick(PLATFORMS),
    account_type: type,
    follower_count: followers,
    is_verified: type === "kol" || type === "press" ? true : chance(0.02),
    subscription_plan: type === "customer" ? pick(["free", "basic", "basic", "premium", "premium", "family"]) : "none",
    account_age_days: type === "bot" ? int(1, 20) : int(60, 2500),
    ...extra,
  });
  return id;
};
for (let i = 0; i < 260; i++) addProfile("customer");
const KOLS = Array.from({ length: 8 }, () => addProfile("kol"));
const PRESS = Array.from({ length: 3 }, () => addProfile("press", { display_name: pick(["Báo Tuổi Trẻ Online", "VnTech News", "Kênh 14 Giải Trí"]) }));
const BOTS = Array.from({ length: 14 }, () => addProfile("bot", { display_name: `user${int(10000, 99999)}` }));
const CUSTOMERS = profiles.filter((p) => p.account_type === "customer").map((p) => p.profile_id);

// ---------- message templates: [text, sentiment, priority] ----------
// priority: urgent | high | medium | low
const T = {
  subscription_billing: [
    ["Mình bị trừ tiền 2 lần cho gói Premium tháng này, ai xử lý giúp với", "negative", "high"],
    ["Gói Family được mấy thiết bị xem cùng lúc vậy ad?", "neutral", "low"],
    ["Tăng giá kiểu này thì mình huỷ gói thôi, 129k quá đắt", "negative", "medium"],
    ["Đã huỷ gia hạn rồi mà vẫn bị trừ tiền thẻ, lừa đảo à", "negative", "high"],
    ["Thanh toán bằng MoMo bị lỗi, tiền mất mà gói chưa kích hoạt", "negative", "high"],
    ["Cho hỏi gói năm có rẻ hơn gói tháng không", "neutral", "low"],
    ["Giá vậy là hợp lý, xem được cả bóng đá nữa", "positive", "low"],
    ["Hoá đơn VAT xuất ở đâu vậy shop", "neutral", "low"],
    ["Trừ tiền 3 tháng liền không báo trước, mình sẽ báo ngân hàng và kiện", "negative", "urgent"],
    ["Hết hạn gói mà không có thông báo nhắc gì cả, hơi bất tiện", "negative", "medium"],
    ["Đổi từ Basic lên Premium thì tiền tháng cũ tính sao ạ", "neutral", "low"],
    ["nạp tiền xong mà tài khoản vẫn hiện gói free là sao", "negative", "high"],
  ],
  playback_quality: [
    ["Xem phim cứ quay vòng load hoài, mạng nhà mình vẫn mạnh", "negative", "medium"],
    ["Tối nay giật lag kinh khủng, trả tiền mà xem thế này à", "negative", "medium"],
    ["Bản 4K đẹp thật sự, xem trên TV sắc nét", "positive", "low"],
    ["Đang xem chung kết thì đứng hình, mất luôn bàn thắng 😡", "negative", "high"],
    ["Phụ đề bị lệch tiếng khoảng 2 giây", "negative", "medium"],
    ["Có ai bị lỗi E-205 không, không phát được phim nào", "negative", "medium"],
    ["Màn hình đen thui chỉ có tiếng", "negative", "medium"],
    ["Cả nhà không ai xem được, LumaPlay sập rồi hả", "negative", "urgent"],
    ["Chất lượng hình ổn hơn tháng trước nhiều rồi", "positive", "low"],
    ["Xem trên điện thoại thì mượt nhưng TV thì giật", "mixed", "medium"],
    ["Mất tiếng ở tập 12, ai bị giống mình không", "negative", "medium"],
  ],
  app_account: [
    ["Cập nhật bản 5.2 xong app văng liên tục trên Android TV", "negative", "medium"],
    ["Tài khoản mình bị hack, đổi luôn email rồi, giờ không vào được", "negative", "urgent"],
    ["Đăng nhập báo sai mật khẩu dù mình nhập đúng", "negative", "medium"],
    ["Giao diện mới đẹp, dễ tìm phim hơn", "positive", "low"],
    ["Không nhận được mã OTP để đăng nhập", "negative", "medium"],
    ["Tính năng tải phim xem offline có giới hạn số phim không ad?", "neutral", "low"],
    ["App tự đăng xuất hoài, phiền ghê", "negative", "medium"],
    ["Có người lạ đăng nhập tài khoản mình ở thiết bị khác, lo quá", "negative", "urgent"],
    ["Bản cập nhật mới chạy nhanh hơn hẳn 👍", "positive", "low"],
    ["Làm sao xoá thiết bị cũ khỏi tài khoản vậy", "neutral", "low"],
    ["App trên iPhone không mở được sau khi update", "negative", "medium"],
  ],
  content: [
    ["Bao giờ có tập 13 vậy ad, hóng quá", "neutral", "low"],
    ["Phim này hay xỉu, diễn viên đóng đỉnh 😍", "positive", "low"],
    ["Mong LumaPlay mua bản quyền thêm phim Trung", "neutral", "low"],
    ["Kết phim dở tệ, phí thời gian", "negative", "low"],
    ["Có lồng tiếng không hay chỉ phụ đề?", "neutral", "low"],
    ["Trailer xịn quá, nhất định sẽ xem", "positive", "low"],
    ["Sao phim bị cắt cảnh nhiều vậy, xem không hiểu gì", "negative", "medium"],
    ["Tối nay có chiếu trực tiếp không ạ", "neutral", "low"],
    ["Top 10 này thiếu phim hay nhất năm luôn", "mixed", "low"],
    ["Phim có cảnh bạo lực mà không gắn nhãn độ tuổi, con mình 8 tuổi đang xem", "negative", "high"],
  ],
  promotion: [
    ["Nhập mã LUMA50 báo hết hạn dù vẫn còn trong thời gian khuyến mãi", "negative", "medium"],
    ["Đã tham gia minigame, mong trúng 🙏 @Lan @Tuấn", "positive", "low"],
    ["Khuyến mãi này áp dụng cho tài khoản cũ không ad?", "neutral", "low"],
    ["Liên kết MoMo rồi mà chưa thấy tặng tháng Premium", "negative", "medium"],
    ["Giảm 50% thì chốt luôn gói năm, quá hời", "positive", "low"],
    ["Minigame trao giải cho người quen à, kết quả không minh bạch", "negative", "high"],
    ["Ánh Trăng Phương Nam! Hóng nhất phim này", "positive", "low"],
    ["Bao giờ công bố người trúng giải vậy", "neutral", "low"],
    ["Mã giảm giá chỉ dùng được 1 lần hay nhiều lần?", "neutral", "low"],
  ],
  customer_service: [
    ["Nhắn tin fanpage 3 ngày không ai trả lời, chăm sóc khách hàng kiểu gì vậy", "negative", "high"],
    ["Tổng đài viên hỗ trợ nhiệt tình, cảm ơn bạn Hà nhé", "positive", "low"],
    ["Gọi hotline chờ 30 phút không ai nghe máy", "negative", "medium"],
    ["Hỗ trợ nhanh, 5 phút là xử lý xong", "positive", "low"],
    ["Nhân viên trả lời cộc lốc, thái độ rất tệ", "negative", "medium"],
    ["Inbox rồi nhé ad, check giúp mình", "neutral", "low"],
    ["Đã khiếu nại 2 lần vẫn chưa được giải quyết, sẽ đăng lên báo", "negative", "urgent"],
  ],
  general_feedback: [
    ["LumaPlay ngày càng chất lượng, ủng hộ dài dài", "positive", "low"],
    ["Nên thêm chế độ xem chung với bạn bè", "neutral", "low"],
    ["Quảng cáo nhiều quá dù đã trả tiền", "negative", "medium"],
    ["Dịch vụ tuyệt vời ghê, 3 ngày chưa xem được phim nào 🙂", "negative", "medium"],
    ["Chúc mừng 5 triệu user!", "positive", "low"],
    ["So với app khác thì LumaPlay ổn, mỗi tội hơi đắt", "mixed", "low"],
    ["Ước gì có thêm giao diện tối cho TV", "neutral", "low"],
    ["Xài 2 năm rồi, chưa thấy lý do để đổi", "positive", "low"],
  ],
};
// short / context-free comments: topic follows the post, flagged ambiguous
const AMBIGUOUS = [
  ["Lại nữa à?", "negative"], ["Sao vậy ad", "neutral"], ["Thật luôn hả 😳", "mixed"], ["ủa là sao", "neutral"],
  ["cái này là sao vậy", "neutral"], ["Hmm 🤔", "neutral"], ["vậy thôi hả", "mixed"], ["haizz", "negative"], ["ok", "neutral"], ["?", "neutral"],
];
const SPAM = [
  "Kiếm tiền online tại nhà 500k/ngày, inbox mình để nhận việc",
  "Xem phim miễn phí không quảng cáo tại phimfreehd.xyz click link ngay",
  "Tăng follow tiktok giá rẻ uy tín ib",
  "Nhà cái uy tín số 1 châu Á, nạp đầu tặng 100%",
  "Vay tiền online nhanh không cần thế chấp, duyệt 5 phút",
  "Bán tài khoản LumaPlay Premium vĩnh viễn 50k, inbox",
];
const OFF_TOPIC = [
  "Ai bán điện thoại cũ ib mình nha", "Hôm nay trời Sài Gòn mưa to quá", "Có ai đi Đà Lạt cuối tuần không", "Tìm người yêu, ai rảnh ib",
];

// ---------- noise: teencode / no diacritics / emoji / elongation ----------
const TEEN = [[/không/g, "ko"], [/được/g, "dc"], [/gì/g, "j"], [/vậy/g, "z"], [/rồi/g, "r"], [/mình/g, "mk"], [/quá/g, "wá"], [/tài khoản/g, "acc"], [/biết/g, "bít"], [/với/g, "vs"]];
const strip = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
function noisify(text, sentiment) {
  let s = text;
  if (chance(0.35)) for (const [a, b] of TEEN) if (chance(0.7)) s = s.replace(a, b);
  if (chance(0.12)) s = strip(s);
  if (chance(0.25)) s = s.toLowerCase();
  if (chance(0.3)) s += " " + pick({ positive: ["😍", "❤️", "👍", "🥰", "🔥"], negative: ["😡", "😤", "🙄", "😭", "👎"], neutral: ["🤔", "🙏", ""], mixed: ["😅", "🤷"] }[sentiment] || [""]);
  if (chance(0.08)) s = s.replace(/([aeiouy])(\s|$)/, "$1$1$1$1$2");
  if (chance(0.1)) s = s.replace(/[.!?]?$/, pick(["!!!", "??", "..."]));
  return s.trim();
}

// ---------- messages ----------
const topicWeights = [["subscription_billing", 16], ["playback_quality", 18], ["app_account", 14], ["content", 16], ["promotion", 12], ["customer_service", 8], ["general_feedback", 8]];
const totalW = topicWeights.reduce((s, [, w]) => s + w, 0);
const pickTopic = () => { let r = rnd() * totalW; for (const [t, w] of topicWeights) if ((r -= w) < 0) return t; return "content"; };
const postFor = (topic) => { const same = posts.filter((p) => p._topic === topic); return chance(0.7) && same.length ? pick(same) : pick(posts); };

const messages = [], labels = [];
const tEnd = Date.parse("2026-12-05T23:00:00+07:00");
for (let i = 0; i < N; i++) {
  const id = `M${String(i + 1).padStart(5, "0")}`;
  const r = rnd();
  let text, label, post, author;
  if (r < 0.07) { // spam, often repeated by bots
    post = pick(posts); author = chance(0.8) ? pick(BOTS) : pick(CUSTOMERS);
    text = pick(SPAM); if (chance(0.4)) text = noisify(text, "neutral");
    label = { topic: "spam", sentiment: "neutral", priority: "low", is_spam: true, is_ambiguous: false };
  } else if (r < 0.10) {
    post = pick(posts); author = pick(CUSTOMERS);
    text = pick(OFF_TOPIC);
    label = { topic: "off_topic", sentiment: "neutral", priority: "low", is_spam: true, is_ambiguous: false };
  } else if (r < 0.16) {
    post = pick(posts); author = pick(CUSTOMERS);
    const [a, s] = pick(AMBIGUOUS); text = a;
    label = { topic: post._topic, sentiment: s, priority: "low", is_spam: false, is_ambiguous: true };
  } else {
    const topic = pickTopic(); post = postFor(topic);
    const [base, s, p] = pick(T[topic]);
    // influencers / press raise priority of negative comments
    const vip = s === "negative" && chance(0.06);
    author = vip ? pick([...KOLS, ...PRESS]) : pick(CUSTOMERS);
    text = noisify(base, s);
    const prio = vip ? (p === "low" ? "medium" : p === "medium" ? "high" : "urgent") : p;
    label = { topic, sentiment: s, priority: prio, is_spam: false, is_ambiguous: false };
  }
  const created = new Date(Math.max(Date.parse(post.published_at) + int(2, 600) * 60e3, t0) + 0);
  const createdAt = new Date(Math.min(created.getTime() + int(0, 3000) * 60e3, tEnd));
  const replyTo = chance(0.08) && messages.length ? pick(messages.slice(-30)).message_id : "";
  messages.push({
    message_id: id, post_id: post.post_id, profile_id: author, platform: post.platform,
    message_text: text, created_at: createdAt.toISOString(), parent_message_id: replyTo,
    like_count: label.is_spam ? int(0, 2) : int(0, label.priority === "urgent" ? 400 : 60),
  });
  labels.push({ message_id: id, ...label });
}
// bot spam waves: identical text from several bots within minutes
for (let w = 0; w < 4; w++) {
  const text = pick(SPAM), post = pick(posts), at = Date.parse("2026-12-03T20:00:00+07:00") + w * 7 * 3600e3;
  for (let k = 0; k < int(4, 7); k++) {
    const id = `M${String(messages.length + 1).padStart(5, "0")}`;
    messages.push({ message_id: id, post_id: post.post_id, profile_id: pick(BOTS), platform: post.platform, message_text: text, created_at: new Date(at + k * int(20, 90) * 1000).toISOString(), parent_message_id: "", like_count: 0 });
    labels.push({ message_id: id, topic: "spam", sentiment: "neutral", priority: "low", is_spam: true, is_ambiguous: false });
  }
}
messages.sort((a, b) => a.created_at.localeCompare(b.created_at));
// retry rows: same message_id delivered again (must be kept, processed once)
const retries = messages.filter(() => chance(0.02)).map((m) => ({ ...m, is_retry: true }));
for (const r of retries) messages.splice(messages.findIndex((m) => m.message_id === r.message_id) + 1, 0, r);
messages.forEach((m) => { m.is_retry ??= false; });

// ~70% labeled (train); the rest is the unlabeled "test" stream
const byId = new Map(labels.map((l) => [l.message_id, l]));
const ids = [...new Set(messages.map((m) => m.message_id))];
const trainIds = new Set(ids.filter(() => chance(0.7)));
const train = ids.filter((id) => trainIds.has(id)).map((id) => byId.get(id));
const hidden = ids.filter((id) => !trainIds.has(id)).map((id) => byId.get(id)); // answer key for our own end-to-end checks

// ---------- write ----------
const csv = (rows) => {
  const cols = Object.keys(rows[0]).filter((c) => !c.startsWith("_"));
  const q = (v) => { const s = v === undefined || v === null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return "﻿" + [cols.join(","), ...rows.map((r) => cols.map((c) => q(r[c])).join(","))].join("\n") + "\n";
};
fs.mkdirSync(OUT, { recursive: true });
const write = (name, rows) => {
  fs.writeFileSync(path.join(OUT, `${name}.csv`), csv(rows));
  console.log(`${name}: ${rows.length} rows`);
};
write("Social_Posts", posts);
write("Social_Profiles", profiles);
write("Social_Messages", messages);
write("Social_Labels_Train", train);
write("_answer_key_unlabeled", hidden);
const dist = (k) => Object.entries(train.reduce((m, l) => ((m[l[k]] = (m[l[k]] || 0) + 1), m), {})).map(([a, b]) => `${a}:${b}`).join(" ");
console.log(`train topic   ${dist("topic")}\ntrain sent.   ${dist("sentiment")}\ntrain prio.   ${dist("priority")}\nretry rows: ${retries.length}`);
