// Data quality audit report across Social_Messages, Social_Posts, Social_Labels_Train,
// Social_Profiles, and the organisers' reference workbooks (Films / Episodes / Schedule_History).
// Checks 5 required categories: missing, duplicates, invalid_format, film_episode_mismatch, expired_schedules.
import fs from "node:fs";
import path from "node:path";
import { readTable, loadReference, parseTime } from "./dataset.js";
import { fold } from "./pipeline/preprocess.js";
import { groundSchedule } from "./knowledge.js";

const normKey = (s) => fold(String(s ?? "")).replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const isBlank = (v) => v === undefined || v === null || String(v).trim() === "" || String(v).trim().toLowerCase() === "null";
const first = (o, keys) => { for (const k of keys) if (!isBlank(o[k])) return o[k]; return undefined; };

function findTable(dir, name) {
  if (!dir || !fs.existsSync(dir)) return null;
  const want = normKey(name);
  const files = fs.readdirSync(dir).filter((f) => /\.(csv|xlsx|json)$/i.test(f) && !f.startsWith("_"));
  return files.map((f) => path.join(dir, f)).find((f) => normKey(path.basename(f, path.extname(f))).includes(want)) || null;
}

const VALID_PLATFORMS = new Set(["facebook", "youtube", "tiktok"]);
const VALID_SENTIMENTS = new Set(["positive", "neutral", "negative", "mixed"]);
const VALID_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);

function pushSample(bucket, sample, limit = 30) {
  bucket.count++;
  if (bucket.samples.length < limit) bucket.samples.push(sample);
}

function checkDuplicateIds(rows, idKeys, tableName, bucket) {
  const seen = new Map();
  let dupRows = 0;
  for (let i = 0; i < rows.length; i++) {
    const id = first(rows[i], idKeys);
    if (isBlank(id)) continue;
    const sid = String(id).trim();
    if (seen.has(sid)) {
      dupRows++;
      pushSample(bucket, { table: tableName, kind: "duplicate_id", id: sid, detail: `Trùng khoá ${sid} (dòng ${seen.get(sid) + 2} & ${i + 2})` });
    } else {
      seen.set(sid, i);
    }
  }
  return dupRows;
}

export async function inspectDataQuality({ dataDir = "datasets/official", refDir = process.env.REFERENCE_DIR || "datasets/btc", track = null, asOf = null } = {}) {
  const files = Object.fromEntries(
    ["Social_Messages", "Social_Posts", "Social_Labels_Train", "Social_Profiles"].map((n) => [n, findTable(dataDir, n)])
  );
  const load = async (n) => (files[n] ? readTable(files[n]) : []);
  const [msgs, posts, labels, localProfiles, ref] = await Promise.all([
    load("Social_Messages"),
    load("Social_Posts"),
    load("Social_Labels_Train"),
    load("Social_Profiles"),
    loadReference(refDir),
  ]);

  const refTime = asOf ? Date.parse(asOf) : Math.max(...msgs.map((m) => Date.parse(parseTime(first(m, ["created_at", "event_time", "timestamp", "time"])) || "") || 0), 0) || Date.now();
  const validTopics = track?.topics?.length ? new Set(track.topics.map((t) => t.id)) : null;

  const postMap = new Map(posts.map((p) => [String(first(p, ["post_id", "postid"]) ?? "").trim(), p]).filter(([k]) => k));
  const msgIdSet = new Set(msgs.map((m) => String(first(m, ["message_id", "msg_id", "id"]) ?? "").trim()).filter(Boolean));
  const profileIds = new Set([
    ...localProfiles.map((p) => String(first(p, ["social_user_id", "profile_id", "user_id"]) ?? "").trim()),
    ...(ref.social_profiles || []).map((p) => String(p.social_user_id ?? "").trim()),
  ].filter(Boolean));

  const films = new Map();
  for (const f of ref.films || []) {
    films.set(String(f.film_id), { film_id: String(f.film_id), title: f.title, content_type: f.content_type, release_at: f.release_at, status: f.status, episodes: [], schedule: [] });
  }
  const episodeMap = new Map();
  for (const e of ref.episodes || []) {
    episodeMap.set(String(e.episode_id), e);
    films.get(String(e.film_id))?.episodes.push(e);
  }
  for (const s of ref.schedule_history || []) {
    films.get(String(s.film_id))?.schedule.push(s);
  }

  const categories = {
    missing: { label: "Thiếu dữ liệu & tham chiếu mồ côi", count: 0, severity: "warning", samples: [] },
    duplicates: { label: "Dữ liệu trùng lặp", count: 0, severity: "info", samples: [] },
    invalid_format: { label: "Sai định dạng / giá trị ngoài tập hợp lệ", count: 0, severity: "warning", samples: [] },
    film_episode_mismatch: { label: "Phim / tập không khớp", count: 0, severity: "critical", samples: [] },
    expired_schedules: { label: "Lịch / tri thức đã hết hiệu lực", count: 0, severity: "warning", samples: [] },
  };

  // ---------- 1 & 3 & 4: Social_Messages ----------
  const textGroups = new Map();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const rowNo = i + 2;
    const mid = first(m, ["message_id", "msg_id", "comment_id", "id"]);
    const text = first(m, ["content", "message_text", "text", "message", "comment", "body"]);
    const platform = first(m, ["platform", "source", "channel"]);
    const rawTime = first(m, ["created_at", "event_time", "timestamp", "time"]);
    const postId = first(m, ["post_id", "postid"]);
    const authorId = first(m, ["social_user_id", "profile_id", "user_id", "author_id"]);
    const filmId = first(m, ["film_id", "movie_id", "content_id"]);
    const likes = first(m, ["likes_count", "like_count", "likes"]);

    const missingCols = [];
    if (isBlank(mid)) missingCols.push("message_id");
    if (isBlank(text)) missingCols.push("content");
    if (isBlank(platform)) missingCols.push("platform");
    if (isBlank(rawTime)) missingCols.push("created_at");
    if (isBlank(postId)) missingCols.push("post_id");
    if (isBlank(authorId)) missingCols.push("social_user_id");
    if (missingCols.length) {
      pushSample(categories.missing, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "missing_fields", detail: `Thiếu cột: ${missingCols.join(", ")}` });
    }

    if (!isBlank(postId) && postMap.size && !postMap.has(String(postId).trim())) {
      pushSample(categories.missing, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "orphan_post", detail: `post_id ${postId} không có trong Social_Posts` });
    }
    if (!isBlank(authorId) && profileIds.size && !profileIds.has(String(authorId).trim())) {
      pushSample(categories.missing, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "orphan_profile", detail: `social_user_id ${authorId} không có trong Social_Profiles` });
    }
    if (!isBlank(filmId) && films.size && !films.has(String(filmId).trim())) {
      pushSample(categories.missing, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "orphan_film", detail: `film_id ${filmId} không có trong Films` });
    }

    // Invalid format checks
    const parsedTime = !isBlank(rawTime) ? parseTime(rawTime) : undefined;
    if (!isBlank(rawTime) && !parsedTime) {
      pushSample(categories.invalid_format, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "bad_timestamp", detail: `created_at không hợp lệ: "${rawTime}"` });
    }
    if (!isBlank(platform) && !VALID_PLATFORMS.has(String(platform).trim().toLowerCase())) {
      pushSample(categories.invalid_format, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "bad_platform", detail: `platform lạ: "${platform}"` });
    }
    if (!isBlank(likes) && (Number.isNaN(Number(likes)) || Number(likes) < 0)) {
      pushSample(categories.invalid_format, { table: "Social_Messages", id: mid || `row#${rowNo}`, kind: "bad_likes", detail: `likes_count không hợp lệ: "${likes}"` });
    }

    // Exact text duplicates
    if (!isBlank(text) && !isBlank(mid)) {
      const k = fold(String(text)).replace(/\s+/g, " ").trim();
      if (k.length >= 6) {
        const g = textGroups.get(k) || { text: String(text), ids: new Set() };
        g.ids.add(String(mid).trim());
        textGroups.set(k, g);
      }
    }

    // Film / episode mismatch
    const post = !isBlank(postId) ? postMap.get(String(postId).trim()) : null;
    const postFilm = post ? first(post, ["film_id", "movie_id", "content_id"]) : undefined;
    if (!isBlank(filmId) && !isBlank(postFilm) && String(filmId).trim() !== String(postFilm).trim()) {
      pushSample(categories.film_episode_mismatch, {
        table: "Social_Messages",
        id: mid || `row#${rowNo}`,
        kind: "msg_vs_post_film",
        detail: `film_id tin nhắn (${filmId}) khác film_id bài đăng (${postFilm})`,
      });
    }
    const effectiveFilmId = String(filmId || postFilm || "").trim();
    if (!isBlank(text) && films.size) {
      const g = groundSchedule({ text: String(text), film_id: effectiveFilmId, created_at: parsedTime }, films);
      if (g?.mismatch) {
        pushSample(categories.film_episode_mismatch, {
          table: "Social_Messages",
          id: mid || `row#${rowNo}`,
          kind: "text_vs_film",
          detail: `${g.mismatch} — "${String(text).slice(0, 80)}"`,
        });
      }
      if (g?.status === "unknown_episode") {
        pushSample(categories.film_episode_mismatch, {
          table: "Social_Messages",
          id: mid || `row#${rowNo}`,
          kind: "unknown_episode",
          detail: `${g.answer} — "${String(text).slice(0, 80)}"`,
        });
      }
      if (g?.superseded?.length) {
        pushSample(categories.expired_schedules, {
          table: "Social_Messages",
          id: mid || `row#${rowNo}`,
          kind: "comment_hits_superseded_schedule",
          detail: `Câu hỏi về lịch (${g.film_id} tập ${g.episode_number}) có lịch cũ hết hiệu lực: ${g.superseded.join(", ")} (POL012)`,
        });
      }
    }
  }

  // ---------- Social_Labels_Train ----------
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    const mid = first(l, ["message_id", "msg_id", "id"]);
    const topic = first(l, ["topic", "label_topic", "chu_de"]);
    const sent = first(l, ["sentiment", "label_sentiment", "cam_xuc"]);
    const prio = first(l, ["priority", "label_priority", "uu_tien"]);
    if (isBlank(mid) || isBlank(topic) || isBlank(sent) || isBlank(prio)) {
      pushSample(categories.missing, { table: "Social_Labels_Train", id: mid || `row#${i + 2}`, kind: "missing_label_col", detail: "Thiếu message_id / topic / sentiment / priority" });
    } else if (msgIdSet.size && !msgIdSet.has(String(mid).trim())) {
      pushSample(categories.missing, { table: "Social_Labels_Train", id: String(mid), kind: "orphan_label", detail: `message_id ${mid} không có trong Social_Messages` });
    }
    if (!isBlank(topic) && validTopics && !validTopics.has(String(topic).trim())) {
      pushSample(categories.invalid_format, { table: "Social_Labels_Train", id: mid || `row#${i + 2}`, kind: "bad_topic", detail: `topic không nằm trong track: "${topic}"` });
    }
    if (!isBlank(sent) && !VALID_SENTIMENTS.has(String(sent).trim().toLowerCase())) {
      pushSample(categories.invalid_format, { table: "Social_Labels_Train", id: mid || `row#${i + 2}`, kind: "bad_sentiment", detail: `sentiment lạ: "${sent}"` });
    }
    if (!isBlank(prio) && !VALID_PRIORITIES.has(String(prio).trim().toLowerCase())) {
      pushSample(categories.invalid_format, { table: "Social_Labels_Train", id: mid || `row#${i + 2}`, kind: "bad_priority", detail: `priority lạ: "${prio}"` });
    }
  }

  // ---------- Duplicates ----------
  checkDuplicateIds(msgs, ["message_id", "msg_id", "id"], "Social_Messages", categories.duplicates);
  checkDuplicateIds(posts, ["post_id", "postid"], "Social_Posts", categories.duplicates);
  checkDuplicateIds(localProfiles, ["social_user_id", "profile_id"], "Social_Profiles", categories.duplicates);
  checkDuplicateIds(ref.films || [], ["film_id"], "Films", categories.duplicates);
  checkDuplicateIds(ref.episodes || [], ["episode_id"], "Episodes", categories.duplicates);
  checkDuplicateIds(ref.schedule_history || [], ["schedule_id"], "Schedule_History", categories.duplicates);

  const dupTexts = [...textGroups.values()].filter((g) => g.ids.size >= 2).sort((a, b) => b.ids.size - a.ids.size);
  for (const g of dupTexts) {
    pushSample(categories.duplicates, {
      table: "Social_Messages",
      id: [...g.ids].slice(0, 3).join(", "),
      kind: "duplicate_text",
      detail: `Nội dung lặp lại ở ${g.ids.size} message_id khác nhau: "${g.text.slice(0, 80)}"`,
    });
  }

  // ---------- Reference: Episodes & Schedule_History ----------
  for (const e of ref.episodes || []) {
    if (!films.has(String(e.film_id))) {
      pushSample(categories.film_episode_mismatch, { table: "Episodes", id: e.episode_id, kind: "orphan_episode_film", detail: `film_id ${e.film_id} không có trong Films` });
    }
    if (!isBlank(e.available_from) && !parseTime(e.available_from)) {
      pushSample(categories.invalid_format, { table: "Episodes", id: e.episode_id, kind: "bad_timestamp", detail: `available_from không hợp lệ: "${e.available_from}"` });
    }
  }

  for (const s of ref.schedule_history || []) {
    const ep = episodeMap.get(String(s.episode_id));
    if (!ep) {
      pushSample(categories.film_episode_mismatch, { table: "Schedule_History", id: s.schedule_id, kind: "orphan_schedule_episode", detail: `episode_id ${s.episode_id} không có trong Episodes` });
    } else if (String(ep.film_id) !== String(s.film_id)) {
      pushSample(categories.film_episode_mismatch, { table: "Schedule_History", id: s.schedule_id, kind: "schedule_film_mismatch", detail: `film_id ${s.film_id} lệch với episode ${s.episode_id} (${ep.film_id})` });
    }
    const vf = parseTime(s.valid_from);
    const vt = !isBlank(s.valid_to) ? parseTime(s.valid_to) : null;
    const sr = parseTime(s.scheduled_release_at);
    if (!vf || (!isBlank(s.valid_to) && !vt) || !sr) {
      pushSample(categories.invalid_format, { table: "Schedule_History", id: s.schedule_id, kind: "bad_timestamp", detail: `Mốc thời gian lịch phát không hợp lệ (valid_from=${s.valid_from}, valid_to=${s.valid_to})` });
    } else if (vt && Date.parse(vf) > Date.parse(vt)) {
      pushSample(categories.invalid_format, { table: "Schedule_History", id: s.schedule_id, kind: "inverted_range", detail: `valid_from (${s.valid_from}) > valid_to (${s.valid_to})` });
    }
    if (vt && (!asOf || Date.parse(vt) <= refTime)) {
      pushSample(categories.expired_schedules, {
        table: "Schedule_History",
        id: s.schedule_id,
        kind: "expired_schedule",
        detail: `${s.film_id} / ${s.episode_id} (${s.channel}): phát dự kiến ${s.scheduled_release_at} — hết hiệu lực từ ${s.valid_to}${s.note ? ` (${s.note})` : ""}`,
      });
    }
  }

  const totalIssues = Object.values(categories).reduce((sum, c) => sum + c.count, 0);
  return {
    checked_at: new Date().toISOString(),
    data_dir: dataDir,
    ref_dir: refDir,
    reference_loaded: Boolean((ref.films || []).length),
    counts: {
      messages: msgs.length,
      posts: posts.length,
      labels: labels.length,
      profiles: profileIds.size,
      films: films.size,
      episodes: episodeMap.size,
      schedules: (ref.schedule_history || []).length,
    },
    total_issues: totalIssues,
    categories,
  };
}

export function formatDataQualityMarkdown(report) {
  const c = report.counts;
  const lines = [
    "# Báo cáo kiểm tra chất lượng dữ liệu",
    "",
    `- Thời điểm kiểm tra: ${report.checked_at}`,
    `- Nguồn dữ liệu: \`${report.data_dir}\` · Catalog tham chiếu: \`${report.ref_dir}\` (${report.reference_loaded ? "đã nạp" : "không có"})`,
    `- Quy mô: **${c.messages}** bình luận · **${c.posts}** bài đăng · **${c.labels}** nhãn · **${c.profiles}** hồ sơ · **${c.films}** phim · **${c.episodes}** tập · **${c.schedules}** dòng lịch`,
    `- Tổng số cảnh báo / vấn đề phát hiện: **${report.total_issues}**`,
    "",
    "| Nhóm kiểm tra | Số lượng | Mức độ |",
    "|---|---:|---|",
  ];
  for (const [k, cat] of Object.entries(report.categories)) {
    lines.push(`| ${cat.label} (\`${k}\`) | ${cat.count} | ${cat.severity} |`);
  }
  for (const [k, cat] of Object.entries(report.categories)) {
    lines.push("", `## ${cat.label} (${cat.count})`);
    if (!cat.samples.length) {
      lines.push("Không phát hiện vấn đề.");
      continue;
    }
    lines.push("", "| Bảng | ID / Dòng | Loại | Chi tiết |", "|---|---|---|---|");
    const esc = (v) => String(v ?? "").replace(/\|/g, "/").replace(/\r?\n/g, " ");
    for (const s of cat.samples) {
      lines.push(`| ${esc(s.table)} | ${esc(s.id)} | ${esc(s.kind)} | ${esc(s.detail)} |`);
    }
  }
  return lines.join("\n") + "\n";
}
