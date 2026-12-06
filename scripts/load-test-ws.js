// WebSocket Load Test: sends RATE unique messages/second for DURATION seconds (default: 100 msg/s x 20s = 2,000 UNIQUE messages)
// through the real WebSocket -> StreamClient -> multi-threaded Ingest Pool -> Vector -> qwen2.5:7b pipeline.
// Usage: node scripts/load-test-ws.js [--rate 100] [--duration 20] [--target http://localhost:3100] [--ws-port 8095]
import { WebSocketServer } from "ws";
import crypto from "node:crypto";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const RATE = Number(arg("rate", 100));
const DURATION = Number(arg("duration", 20));
const TARGET = arg("target", "http://localhost:3100").replace(/\/$/, "");
const WS_PORT = Number(arg("ws-port", 8095));
const TOTAL = RATE * DURATION;

const FILMS = [
  "Frost & Glow", "Chuyến Xe Cuối", "Bên Kia Khu Rừng", "Đêm Không Ngủ", "Ánh Đèn Phố",
  "Mùa Hạ Năm Ấy", "Bí Mật Tầng 13", "Người Đứng Sau Cửa", "Hẹn Ước Mùa Đông", "Sóng Ngầm",
  "Dưới Ánh Trăng", "Ký Ức Phai Màu", "Chuyến Bay 04", "Vùng Tối", "Hành Lang Cũ",
];
const DEVICES = ["TV Samsung", "TV LG", "iPhone", "Android", "Chrome", "Safari", "iPad", "laptop", "Smart TV", "app điện thoại"];
const PLANS = ["FREE", "CINE", "PLUS", "PREMIUM"];
const PRICES = ["49k", "79k", "99k", "129k", "149k", "199k"];
const CODES = ["THU20", "VIP30", "LUMA50", "XEMPHIM", "GIAM20", "NEWUSER"];
const DAYS = ["thứ 2", "thứ 3", "thứ 4", "thứ 5", "thứ 6", "thứ 7", "chủ nhật"];
const OPENINGS = ["", "Ad ơi ", "Shop ơi ", "Admin ơi ", "Mọi người ơi ", "Cho mình hỏi ", "Ủa ", "Alo ", "Mn ơi ", "Sao tự nhiên "];
const CLOSINGS = ["", " ạ", " nha", " luôn á", " quá trời", " giúp mình với", " xử lý sớm nha", " chán ghê", " cảm ơn ad", " huhu"];
const PLATFORMS = ["facebook", "youtube", "tiktok"];

function pick(arr, seed) { return arr[seed % arr.length]; }

function buildUniqueComments(n) {
  const seen = new Set();
  const out = [];
  let idx = 0;

  while (out.length < n) {
    idx++;
    const film = pick(FILMS, idx * 3 + 1);
    const dev = pick(DEVICES, idx * 5 + 2);
    const plan = pick(PLANS, idx * 7 + 3);
    const price = pick(PRICES, idx * 11 + 1);
    const code = pick(CODES, idx * 13 + 2);
    const day = pick(DAYS, idx * 17 + 4);
    const ep = (idx % 24) + 1;
    const min = ((idx * 7) % 55) + 5;
    const open = pick(OPENINGS, Math.floor(idx / 17));
    const close = pick(CLOSINGS, Math.floor(idx / 29));
    const bucket = idx % 20;

    let text = "";
    switch (bucket) {
      case 0: text = `${open}mở phim ${film} tập ${ep} trên ${dev} bị lỗi V502 từ phút ${min}${close}`; break;
      case 1: text = `${open}mình bị trừ tiền 2 lần gói ${plan} (${price}) lúc ${min}h chưa thấy hoàn${close}`; break;
      case 2: text = `${open}tài khoản bị thiết bị lạ (${dev}) đăng nhập và đổi mật khẩu lúc xem ${film}${close}`; break;
      case 3: text = `Click vào link nhận quà miễn phí acc vip giá rẻ zalo ${1000 + idx} xem ${film} full`; break;
      case 4: text = `${open}chào cả nhà hôm nay ${day} trời mát quá có ai đang ăn gì không`; break;
      case 5: text = `${open}màn hình đen thui khi bật ${film} tập ${ep} trên ${dev}${close}`; break;
      case 6: text = `${open}ko đăng nhập được vào app trên ${dev} để xem ${film} tập ${ep}${close}`; break;
      case 7: text = `${open}đã mua gói ${plan} giá ${price} mà mở ${film} tập ${ep} vẫn báo lỗi E103${close}`; break;
      case 8: text = `${open}phim ${film} tập ${ep} lag đứng hình xoay vòng mãi trên ${dev} ở phút ${min}${close}`; break;
      case 9: text = `${open}nhạc phim ${film} tập ${ep} hay quá trời luôn, coi đi coi lại ${min} phút không chán ❤️`; break;
      case 10: text = `${open}lịch phát ${film} tập ${ep} là ${day} lúc ${18 + (idx % 5)}h đúng không${close}`; break;
      case 11: text = `${open}phim ${film} có phụ đề tiếng Việt và thuyết minh trên ${dev} không${close}`; break;
      case 12: text = `${open}gói ${plan} giá ${price}/tháng có xem được ${film} tập ${ep} không${close}`; break;
      case 13: text = `${open}nhập mã giảm giá ${code} cho gói ${plan} lúc mua ${film} báo hết hạn rồi${close}`; break;
      case 14: text = `${open}đừng ai spoil đoạn kết ${film} tập ${ep} ở phút ${min} nha mọi người!`; break;
      case 15: text = `Phim ${film} tập ${ep} hay đến mức mình ngủ ngon lành suốt ${min} phút trên ${dev}, chữa mất ngủ cực hiệu quả!`; break;
      case 16: text = `Fjm ${film} tập ${ep} xem cũg đc á mn, nhg mừ đoạn phút ${min} hơi bị hụt hẫng lun á tr :))`; break;
      case 17: text = `Coi ${film} tập ${ep} cũg zui á, giải trí ổn áp, cuối tuần ${day} rủ hội bn coi trên ${dev} là chuẩn bài.`; break;
      case 18: text = `Đỉnk kout lun á mấy bồ ơi, ${film} tập ${ep} diễn viên đẹp xỉu up xỉu down, ko xem là tiếc cả đời nha (${min}đ).`; break;
      case 19: text = `Diễn xuất nam chính trong ${film} tập ${ep} cứng đơ như khúc gỗ z á, xem ${min} phút hok có tí cảm xúc nào hết trơn.`; break;
    }

    text = text.replace(/\s+/g, " ").trim();
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

const MESSAGES = buildUniqueComments(TOTAL);
if (new Set(MESSAGES).size !== TOTAL) {
  throw new Error(`Expected ${TOTAL} unique messages, got ${new Set(MESSAGES).size}`);
}

const runId = `load_${Date.now().toString(36)}`;
const wss = new WebSocketServer({ port: WS_PORT });
const wsUrl = `ws://localhost:${WS_PORT}/api/v1/ws/tracks/${runId}`;

console.log(`[load-test] Target: ${TARGET} | Rate: ${RATE} msg/s | Duration: ${DURATION}s | Total: ${TOTAL} UNIQUE messages`);

const getState = () => fetch(`${TARGET}/api/state`).then((r) => r.json());
const baseline = await getState();
const baseTotal = baseline.summary.total;
const baseQ = baseline.queue;

let clientWs = null;
const connected = new Promise((resolve) => {
  wss.on("connection", (ws) => {
    clientWs = ws;
    ws.send(JSON.stringify({ type: "connection_established", track_id: runId, stream_mode: "load_test" }));
    resolve();
  });
});

await fetch(`${TARGET}/api/stream/connect`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ url: wsUrl }),
});

await connected;
console.log(`[load-test] Connected! Blasting ${RATE} unique msg/s for ${DURATION}s...\n`);

let sent = 0;
const tStart = performance.now();

const ticksPerSec = 10;
const perTick = Math.max(1, Math.round(RATE / ticksPerSec));
const totalTicks = DURATION * ticksPerSec;

await new Promise((resolve) => {
  let tick = 0;
  const iv = setInterval(() => {
    tick++;
    const count = Math.min(perTick, TOTAL - sent);
    for (let k = 0; k < count; k++) {
      const text = MESSAGES[sent];
      sent++;
      const msg = {
        type: "event",
        run_id: runId,
        sequence_number: sent,
        event_id: crypto.randomUUID(),
        business_event_id: `${runId}_${sent}`,
        event_time: new Date().toISOString(),
        payload: {
          message_id: `${runId}_${sent}`,
          content: text,
          platform: PLATFORMS[sent % PLATFORMS.length],
          author: `user_${sent}`,
          created_at: new Date().toISOString(),
        },
      };
      if (clientWs?.readyState === 1) clientWs.send(JSON.stringify(msg));
    }

    if (tick % 20 === 0 || sent >= TOTAL) {
      const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(1);
      getState().then((st) => {
        const analyzed = st.summary.total - baseTotal;
        console.log(
          `[t=${String(elapsedSec).padStart(4)}s] sent=${String(sent).padStart(4)}/${TOTAL} | analyzed=${String(analyzed).padStart(4)} | ingest_q=${st.workers.ingest_queued} (active=${st.workers.ingest_active}) | llm_q=${st.queue.waiting} (run=${st.queue.running}) | err=${st.queue.llm_errors - baseQ.llm_errors}`
        );
      }).catch(() => {});
    }

    if (tick >= totalTicks || sent >= TOTAL) {
      clearInterval(iv);
      resolve();
    }
  }, 1000 / ticksPerSec);
});

const sendElapsedMs = Math.round(performance.now() - tStart);

const drainStart = performance.now();
let finalState = await getState();
while (finalState.workers.ingest_queued > 0 || finalState.workers.ingest_active > 0) {
  if (performance.now() - drainStart > 10000) break;
  await new Promise((r) => setTimeout(r, 100));
  finalState = await getState();
}
const totalIngestMs = Math.round(performance.now() - tStart);

const deltaAnalyzed = finalState.summary.total - baseTotal;
const dRules = finalState.queue.rules - baseQ.rules;
const dVector = finalState.queue.vector - baseQ.vector;
const dMemory = finalState.queue.memory - baseQ.memory;
const dFast = finalState.queue.fast_sure - baseQ.fast_sure;
const dLlm = finalState.queue.llm - baseQ.llm;
const dErr = finalState.queue.llm_errors - baseQ.llm_errors;
const skippedLlm = dRules + dVector + dMemory + dFast;

console.log("\n=== LOAD TEST SUMMARY (100% UNIQUE COMMENTS) ===");
console.log(JSON.stringify({
  unique_sent: sent,
  analyzed_immediately: deltaAnalyzed,
  send_duration_ms: sendElapsedMs,
  total_ingest_drain_ms: totalIngestMs,
  effective_ingest_rate_msg_per_sec: Number(((deltaAnalyzed * 1000) / totalIngestMs).toFixed(1)),
  settled_without_llm: skippedLlm,
  settled_without_llm_pct: `${((skippedLlm / Math.max(1, deltaAnalyzed)) * 100).toFixed(1)}%`,
  breakdown: { rules: dRules, vector: dVector, memory: dMemory, fast_sure: dFast, llm_completed_so_far: dLlm, llm_waiting: finalState.queue.waiting, llm_errors: dErr },
  workers: finalState.workers,
}, null, 2));

await fetch(`${TARGET}/api/stream/disconnect`, { method: "POST" }).catch(() => {});
wss.close();
process.exit(0);
