// Grounding against the organisers' catalog (datasets/btc Films package): when a comment asks about or disputes
// a release schedule, look up the episode in Episodes + Schedule_History as they stood at the comment's time.
// Brand_Policy POL002 (prices / schedules only from the KB still in force) and POL012 (never answer from a
// superseded schedule) are applied here: only rows with valid_from <= t < valid_to count as current.
import { fold } from "./pipeline/preprocess.js";

const vnTime = (v) => (v ? Date.parse(String(v).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? "" : "+07:00")) : NaN);
const fmt = (v) => { const d = new Date(vnTime(v) + 7 * 3600e3); return isNaN(d) ? String(v) : `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} ${["CN", "T2", "T3", "T4", "T5", "T6", "T7"][d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`; };

const ASKS = /lich (phat|chieu|dau|moi)|lich chinh thuc|theo lich|mo xem|tap \d+|tap tiep theo|tap moi|bai cu ghi|bai nay bao|app ghi|khi nao (co|ra|chieu)/;
const NOT = /quyen chieu|v502|e103|lag|giat/;

const titleCache = new WeakMap();
function titles(films) {
  if (!titleCache.has(films)) titleCache.set(films, [...films.values()].map((f) => [fold(f.title), f]).sort((a, b) => b[0].length - a[0].length));
  return titleCache.get(films);
}

/**
 * Returns null when the comment is not about a schedule, else
 * { film_id, title, source, episode_id, episode_number, status, release_at, superseded[], answer, evidence[] }.
 * status: released | upcoming | no_schedule | movie | unknown_episode.
 */
export function groundSchedule({ text, film_id, created_at }, films) {
  if (!films?.size || !text) return null;
  const t = fold(text);
  if (!ASKS.test(t) || NOT.test(t)) return null;
  // the film named in the text wins over the post's film_id (people comment about other titles)
  const named = titles(films).find(([k]) => k.length >= 4 && t.includes(k))?.[1];
  const film = named || films.get(String(film_id || ""));
  if (!film) return null;
  const now = created_at ? Date.parse(created_at) : Date.now();
  const base = { film_id: film.film_id, title: film.title, source: named ? (named.film_id === film_id ? "film_id + tên phim trong câu" : "tên phim trong câu") : "film_id của bài đăng", evidence: [] };
  if (named && film_id && named.film_id !== film_id) base.mismatch = `bài đăng thuộc ${film_id}, câu hỏi nhắc ${named.title} (${named.film_id})`;

  if (film.content_type !== "series" || !film.episodes.length) {
    const asksEpisode = /tap (\d+|moi|tiep)/.test(t);
    return { ...base, status: asksEpisode ? "unknown_episode" : "movie", release_at: film.release_at || null,
      answer: `"${film.title}" là phim lẻ${film.release_at ? `, phát hành ${fmt(film.release_at)}` : ""}${film.status ? ` (${film.status})` : ""}.` +
        (asksEpisode ? ` Câu hỏi nói về tập phim nhưng bài đăng là phim lẻ: chưa rõ phim nào, cần hỏi lại thay vì đoán (POL010).` : "") };
  }

  const n = Number(t.match(/tap (\d+)/)?.[1]);
  const valid = (s) => vnTime(s.valid_from) <= now && !(vnTime(s.valid_to) <= now);
  let ep = n ? film.episodes.find((e) => Number(e.episode_number) === n) : null;
  if (!n) {
    // "tập tiếp theo / tập mới / bài này bảo thứ 6 mà app ghi thứ 7": an upcoming episode whose schedule was
    // re-announced (the usual cause of conflicting posts), else the first episode not yet available
    const upcoming = [...film.episodes].sort((a, b) => a.episode_number - b.episode_number).filter((e) => !(vnTime(e.available_from) <= now));
    ep = upcoming.find((e) => film.schedule.filter((s) => s.episode_id === e.episode_id).length > 1) || upcoming[0] || null;
  }
  if (!ep) return { ...base, status: "unknown_episode", episode_number: n || null, answer: `Catalog không có tập ${n || "kế tiếp"} của "${film.title}" (phim có ${film.episodes.length} tập). Cần hỏi lại người xem (POL010).` };

  const rows = film.schedule.filter((s) => s.episode_id === ep.episode_id).sort((a, b) => vnTime(a.valid_from) - vnTime(b.valid_from));
  const current = rows.filter(valid).pop();
  const superseded = rows.filter((s) => s.valid_to && vnTime(s.valid_to) <= now);
  const pending = rows.filter((s) => vnTime(s.valid_from) > now); // announced later than this comment: not known yet
  const releaseAt = current?.scheduled_release_at || ep.available_from;
  const released = vnTime(releaseAt) <= now;
  const evidence = [
    ...rows.map((s) => `${s.schedule_id} (${s.channel}): ${fmt(s.scheduled_release_at)}, hiệu lực ${fmt(s.valid_from)}${s.valid_to ? ` → ${fmt(s.valid_to)}` : " → nay"}${s.note ? ` · ${s.note}` : ""}`),
    `${ep.episode_id}: available_from ${fmt(ep.available_from)}`,
  ];
  let answer = released
    ? `Tập ${ep.episode_number} "${film.title}" đã phát từ ${fmt(releaseAt)}; nếu không thấy nút phát thì là lỗi hiển thị/ứng dụng, không phải lịch.`
    : `Tập ${ep.episode_number} "${film.title}" theo lịch hiện hành phát lúc ${fmt(releaseAt)}${current ? ` (${current.schedule_id}, ${current.channel})` : ""}.`;
  if (superseded.length) answer += ` Lịch cũ ${superseded.map((s) => `${fmt(s.scheduled_release_at)} (${s.schedule_id}, ${s.channel})`).join(", ")} đã hết hiệu lực, không dùng để trả lời (POL012).`;
  if (pending.length) answer += ` (Sau thời điểm bình luận lịch được điều chỉnh: ${pending.map((s) => `${s.schedule_id} từ ${fmt(s.valid_from)} → ${fmt(s.scheduled_release_at)}`).join(", ")}.)`;
  return { ...base, status: released ? "released" : "upcoming", episode_id: ep.episode_id, episode_number: ep.episode_number, release_at: releaseAt, schedule_id: current?.schedule_id || null, superseded: superseded.map((s) => s.schedule_id), answer, evidence };
}
