# LumaPlay Social Intelligence (Bảng 1)

Hệ thống đọc bình luận mạng xã hội của LumaPlay từ luồng WebSocket của BTC, rồi với từng `message_id`:

| Yêu cầu | Hệ thống làm gì |
|---|---|
| **M1** chuẩn hoá, lọc spam | Bung teencode, đánh dấu emoji theo nghĩa, rút ký tự kéo dài, che SĐT/email/số thẻ. Giữ nguyên câu gốc và liệt kê từng thay đổi. Phát hiện spam theo mẫu, link, cùng nội dung từ nhiều tài khoản trong 60 phút, tài khoản đăng lặp. Phát hiện ngôn từ bậy/toxic, phân biệt với tiếng lóng khen kiểu Gen Z ("hay vcl", "đỉnh vl" là khen, không phải toxic); câu toxic được che chữ bậy và không bao giờ tự trả lời. |
| **M2** chủ đề, cảm xúc | 13 chủ đề của LumaPlay (`tracks/social-intelligence/track.json`), 4 mức cảm xúc, nhận diện mỉa mai. |
| **M3** ưu tiên, độ tin cậy, ca mơ hồ | 4 mức ưu tiên kèm lý do. Độ tin cậy đến từ việc hai tầng phân loại có đồng ý với nhau không. Ca mơ hồ luôn có lý do bằng tiếng Việt (câu quá ngắn, "cái đó thì sao?", hai tầng bất đồng, nhắc phim khác bài đăng...). |
| **M4** chạy lô, xuất theo `message_id`, đánh giá | `npm run batch` xuất CSV/JSON theo `message_id`, chạy tiếp được nếu bị ngắt. `npm run eval` chấm trên tập giữ riêng, tách theo **mẫu câu** để không có câu nào gần giống câu đã dùng khi tinh chỉnh. |

Thêm vào đó, dùng dữ liệu BTC gửi (`datasets/btc`):

- **Đối chiếu lịch phát** với `Episodes` + `Schedule_History`, chỉ dùng lịch còn hiệu lực tại thời điểm bình luận (POL002, POL012). Ví dụ có thật trong luồng: *"Bài này bảo thứ 6 mà app ghi thứ 7???"* trên Frost & Glow → tập 3 phát 19:00 T7 10/10 theo SCH0004 (app); lịch cũ T6 9/10 (SCH0003, facebook) hết hiệu lực từ 6/10.
- **Hướng xử lý theo `Automation_Policy`**: mỗi bình luận có `action` (AUTO_REPLY / HUMAN_REVIEW / ESCALATE / IGNORE), mã quy tắc và lý do. Ngưỡng tự động 0.90 (AUTO001).
- **Cảnh báo điểm nóng**: nhiều phàn nàn cùng loại hoặc cùng một phim trong thời gian ngắn, so với mức thường của chính nó; kèm mã lỗi (V502, E103), nền tảng và câu ví dụ.
- Ghép `Social_Profiles` (tuổi tài khoản, tài khoản chính thức) và `Films` (tên phim, thể loại, gói xem) vào ngữ cảnh cho AI.

Trên dashboard:

- **Bản tin tình hình** (nút ✨ Tóm tắt): AI đọc mọi bình luận trong 3/6/24 giờ qua và viết bản tin cho trưởng nhóm: vấn đề nghiêm trọng nhất, so với khung giờ trước, phim bị phàn nàn, việc cần làm cho từng nhóm. Số liệu do code tính; AI chỉ viết lại. Mỗi ý dẫn `message_id` làm bằng chứng (bấm để mở), id nào AI tự bịa ra đều bị loại. Không có AI thì bản tin được viết bằng mẫu.
- **Phát lại luồng** (⏩, ×10/30/80 tin mỗi giây): phát lại luồng BTC đã ghi qua đúng đường xử lý của luồng thật (ghi đĩa, chống trùng, đếm gap). Trong 2–3 phút thấy dashboard đầy dần, hàng đợi AI xử lý ca khẩn trước, và cảnh báo Frost & Glow tự bật đúng lúc lịch bị đổi. Kết quả cũ được giữ trong file sao lưu `data/intel/results.<thời điểm>.jsonl`.
- **Từ quyết định nhãn**: trong câu gốc, nền vàng là các từ đẩy về chủ đề đã chọn, gạch chân là các từ đẩy về cảm xúc (theo mô hình nhanh). Ví dụ *"…thì hiện **V502**, bực ghê"*.

## Chạy

Cần Node.js 22+ (`npm install` một lần). AI local dùng Ollama với `qwen2.5:7b`; không có AI thì hệ thống vẫn chạy bằng tầng nhanh.

```powershell
npm install
npm start
```

Mở http://localhost:3000. Server tự kết nối luồng BTC (`STREAM_AUTOCONNECT=false` để tắt).

**Docker (kèm Ollama, không cần internet khi thi):**

```powershell
docker compose up -d --build
```

Máy không có GPU NVIDIA: `docker compose -f docker-compose.yml -f docker-compose.cpu.yml up -d --build`. Muốn dùng Claude thay AI local: đặt `LLM_PROVIDER=anthropic` và `ANTHROPIC_API_KEY` trong `.env`.

| Lệnh | Việc |
|---|---|
| `npm start` | Dashboard + API (cổng `PORT`, mặc định 3000) |
| `npm test` | Bộ test (không cần AI, ~4 giây) |
| `npm run eval` | Đánh giá trên tập giữ riêng → `out/eval.md`. Thêm `-- --fast-only` để chỉ chạy tầng nhanh |
| `npm run batch` | Phân tích toàn bộ `Social_Messages` → `out/results.csv`. `-- --input file.csv` cho file khác |
| `npm run eval:sarcasm` | Chấm bộ câu mỉa mai `test/fixtures/sarcasm.json` bằng AI đang cấu hình |
| `npm run test:api` | Gọi thật `POST /api/analyze` với các ca trong `test/cases/mentor-cases.json` (mentor sửa được) → `out/test-report.{md,csv,json}` |
| `npm run data:check` | Kiểm tra chất lượng dữ liệu (thiếu, trùng, sai định dạng, lịch hết hiệu lực) → `out/data-quality.{md,json}` |
| `npm run record` | Ghi luồng BTC ra `data/official/stream.jsonl` (tự kết nối lại, theo dõi sequence gap) |
| `npm run label` | Dựng lại `datasets/official` từ những gì đã ghi |
| `npm run mock-ws` | Luồng WebSocket giả lập trên máy (ws://localhost:8090/...) để thử khi BTC chưa phát |

Biến môi trường: `LLM_PROVIDER` (ollama / anthropic / mock), `LLM_MODEL` (mặc định `qwen2.5:7b`), `OLLAMA_URL`, `OLLAMA_TIMEOUT_MS`, `OLLAMA_NUM_CTX`, `LLM_CONCURRENCY` (số lời gọi AI song song, mặc định 1; Docker đặt 2), `LLM_BATCH_SIZE` / `LLM_BATCH_WAIT_MS` (gộp nhiều ca khó vào một lần gọi AI), `INGEST_CONCURRENCY` (mặc định 16), `VECTOR_WORKERS` / `VECTOR_DISABLED` / `EMBED_MODEL` (tầng vector), `STREAM_URL`, `STREAM_AUTOCONNECT`, `DATA_DIR`, `INTEL_DIR`, `REFERENCE_DIR` (mặc định `datasets/btc`).

## Demo 3 ca do BTC chọn

Trên dashboard, ô **Phân tích nhanh** nhận câu bất kỳ, ngữ cảnh trước đó, hoặc một `message_id` có trong dữ liệu. Có sẵn 4 nút thử: viết tắt/không dấu, thiếu ngữ cảnh, spam, khẩn cấp. Bấm một bình luận để xem câu gốc cạnh câu chuẩn hoá, lý do ưu tiên, lý do mơ hồ, hướng xử lý, đối chiếu lịch phát, và kết quả của từng tầng.

Qua API:

```powershell
curl.exe -s localhost:3000/api/analyze -H "content-type: application/json" -d '{\"text\":\"ko xem dc phim j z ad, loi V502 hoai\"}'
```

```powershell
curl.exe -s localhost:3000/api/analyze -H "content-type: application/json" -d '{\"message_id\":\"MSG006570\"}'
```

| API | |
|---|---|
| `POST /api/analyze` | `{text, conversation_history?, social_user_id?, post_id?, platform?}` hoặc `{message_id}` |
| `GET /api/items?view=priority\|ambiguous\|spam\|all&q=&topic=&sentiment=` | Danh sách đã phân tích |
| `GET /api/items/:message_id` | Chi tiết một bình luận |
| `GET /api/export.csv`, `GET /api/export.xlsx` | Xuất toàn bộ theo `message_id` (CSV hoặc Excel nhiều sheet) |
| `GET /api/state` | Trạng thái luồng, hàng đợi AI, thống kê, cảnh báo, kết quả đánh giá |
| `POST /api/batch`, `POST /api/upload`, `POST /api/batch/upload` | Chạy lô bộ dữ liệu / file CSV, Excel, JSON tải lên |
| `POST /api/stream/connect`, `/disconnect` | Bật/tắt luồng BTC |
| `POST /api/brief` | `{hours}` → bản tin tình hình kèm `message_id` dẫn chứng |
| `POST /api/replay`, `/api/replay/stop` | `{rate, limit?, fresh?}` phát lại luồng đã ghi |
| `GET /api/trend` | Diễn biến số bình luận theo thời gian |
| `GET /api/test-suite`, `POST /api/test-suite/run` | Bộ ca kiểm thử API và chạy thử |
| `GET /api/data-quality` | Báo cáo chất lượng dữ liệu |
| `GET /api/eval/datasets`, `POST /api/eval/run`, `POST /api/eval/baseline` | Chạy đánh giá trên dashboard, so với mốc |
| `GET /api/health`, `POST /api/queue/clear`, `POST /api/reset` | Kiểm tra sống, xoá hàng đợi AI, xoá kết quả và đếm lại từ 0 |

## Kiến trúc

```
WebSocket BTC ─► ghi đĩa ngay (raw.jsonl) ─► bỏ trùng event_id ─► cùng message_id trong cùng phiên + vòng: không phân tích lại
                                                                     │
                       Social_Profiles, Films, Schedule_History ─►  ghép ngữ cảnh + đối chiếu lịch
                                                                     │
                       16 luồng nhận song song ─► M1 chuẩn hoá + spam + toxic ─► tầng nhanh (Naive Bayes, <1 ms) ─► kết quả hiện ngay
                                                                     │
                       chốt ngay, không gọi AI: bộ nhớ nhãn │ quy tắc chắc chắn │ vector MiniLM │ mô hình nhanh ≥ 99% │ cache kết quả AI
                                                                     │ (còn lại: ca khó)
                                  tầng AI (qwen2.5:7b / Claude) + 8 câu có nhãn gần nhất (BM25), gộp nhiều ca một lần gọi
                                  xếp hàng theo ưu tiên: khẩn cấp chạy trước, cùng mức thì câu mới nhất trước
                                                                     │
                       hợp nhất: độ tin cậy, ca mơ hồ, ưu tiên ─► Automation_Policy ─► dashboard / CSV / cảnh báo
```

- Hai tầng: tầng nhanh trả kết quả tức thì cho mọi bình luận; tầng AI tinh chỉnh sau, theo thứ tự ưu tiên. AI lỗi thì giữ kết quả tầng nhanh và ghi rõ lỗi.
- Luồng chỉ đọc, không ACK, kết nối lại không phát lại: mọi bản tin được ghi đĩa trước khi xử lý, chống trùng theo `event_id`, chống phân tích lại theo `business_event_id`/`message_id` trong cùng phiên và cùng vòng (BTC phát lại dữ liệu theo vòng `cycle_id`, mỗi vòng gửi lại các `message_id` cũ: vòng mới được xử lý lại để dashboard vẫn chạy), đếm sequence gap, backoff tối đa 30 giây.
- Kết quả lưu ở `data/intel/results.jsonl`, khởi động lại không mất.

## Dữ liệu và nhãn

- Luồng BTC chỉ có `Social_Messages`, không có nhãn. Gói Activity (`Social_Posts`, `Social_Labels_Train`) chưa được phát.
- Vì vậy nhóm tự gán nhãn (`scripts/label-official.js`): mỗi mẫu câu có trong luồng được đọc và gán chủ đề / cảm xúc / ưu tiên theo một bộ quy tắc ghi rõ trong file. Bộ quy tắc này là **hướng dẫn gán nhãn**, bộ phân loại không bao giờ nhìn thấy nó.
- Dữ liệu BTC trong luồng là các mẫu câu lặp lại với biến thể (chào hỏi, bỏ dấu, kéo dài chữ). Nếu tách tập kiểm tra theo từng tin nhắn thì gần như câu nào cũng đã gặp lúc huấn luyện và điểm sẽ ảo (~98–100%). `npm run eval` tách theo **mẫu câu**: tập giữ riêng không có mẫu nào trùng tập tinh chỉnh, và lệnh tự kiểm tra điều đó.

## Kết quả đánh giá

Chấm trên **169 câu giữ riêng** (chia theo mẫu câu, không câu nào trùng mẫu với 453 câu dùng để tinh chỉnh). Chạy lại: `npm run eval`. Báo cáo đầy đủ (từng nhãn, ma trận nhầm lẫn, câu sai): `out/eval-llm-v3/eval.md`.

| Biến thể | Chủ đề acc / macro-F1 | Cảm xúc acc / macro-F1 | Ưu tiên acc / macro-F1 | Spam acc | ms/câu |
|---|---|---|---|---|---|
| Không gọi AI: quy tắc + mô hình nhanh | 61.5% / 59.3% | 65.7% / 57.5% | 72.8% / 63.1% | 100% | 1 |
| **Luồng đầy đủ: AI chỉ khi cần** (qwen2.5:7b, Ollama) | **97.0% / 98.1%** | **92.3% / 93.7%** | **93.5% / 79.5%** | 100% | ~10 800* |
| Bản trước: AI cho mọi câu, chưa có quy tắc mỉa mai | 96.4% / 97.4% | 93.5% / 94.7% | 95.3% / 80.5% | 100% | ~15 800* |

\* Trung bình mỗi câu, đo trên laptop (RTX 4060) khi Ollama chạy song song với luồng trực tiếp. Một lần gọi AI riêng lẻ khoảng 5 s.

**AI chỉ được gọi khi cần.** Một câu được chốt ngay, không gọi AI, khi: trùng nguyên văn câu đã có nhãn người gán (bộ nhớ, chỉ dựng từ phần dữ liệu huấn luyện nên tập giữ riêng không trùng), quy tắc chắc chắn (spam quảng cáo/link, tán gẫu không có từ về sự cố, câu chỉ trỏ ngược mà không có tin trước), hoặc mô hình nhanh chắc ≥ 99% (đúng 33/34 câu trên tập giữ riêng). Trên luồng thật khoảng 72% bình luận được chốt theo cách này; kết quả AI của câu lặp lại được lưu và dùng lại. Mỗi kết quả có trường `llm_skipped` ghi lý do.

**Mỉa mai** ("phim hay đến mức ngủ ngon trong rạp"): AI đọc ý định trước khi chấm cảm xúc, thêm một quy tắc dự phòng (lời khen đi cùng một hệ quả xấu); câu mỉa mai luôn chuyển người duyệt. Trên bộ 18 câu thử `test/fixtures/sarcasm.json`: 13/18 → 18/18 (quy tắc viết sau khi đã thấy các câu này, nên con số này lạc quan). Trên tập giữ riêng, cảm xúc giảm 1.2 điểm và ưu tiên giảm 1.8 điểm so với bản trước, chủ đề tăng 0.6 điểm.

**Độ tin cậy có ý nghĩa:** 82.8% số câu có độ tin cậy ≥ 0.7 và đúng chủ đề 99.3%. 19.5% bị đánh dấu mơ hồ, những câu này được chuyển người duyệt (AUTO005).

**Chuẩn hoá (M1) có giúp không:** cùng mô hình nhanh, chấm trên 104/169 câu có teencode, thiếu dấu, emoji hoặc ký tự kéo dài:

| | Chủ đề | Cảm xúc | Ưu tiên |
|---|---|---|---|
| Câu gốc | 48.1% | 39.4% | 55.8% |
| Đã chuẩn hoá | 45.2% | **53.8%** | 55.8% |

Chuẩn hoá tăng cảm xúc thêm 14 điểm; chủ đề gần như không đổi vì từ khoá chủ đề thường đã đủ rõ.

**Lỗi còn lại:** câu hỏi lịch "Bài cũ ghi thứ 6 mà sao lịch mới lại thứ 7?" bị chấm trung lập (nhãn là tiêu cực); "Tập mới mở không được dù đã tới giờ" bị xếp vào lịch phát thay vì lỗi phát; câu thiếu ngữ cảnh "Vậy còn cái kia thì thế nào ạ?" được gắn mơ hồ và chuyển người duyệt, nhưng chủ đề vẫn lệch nhãn.

## Bộ test (`npm test`)

| File | Kiểm tra |
|---|---|
| `test/m1-normalize-spam.test.js` | teencode, emoji, không dấu, ký tự kéo dài, che PII, câu gốc giữ nguyên; spam wave từ nhiều tài khoản; tin gửi lại không bị tính là spam; mẫu câu |
| `test/analysis.test.js` | đủ trường đầu ra; chiếm tài khoản → khẩn cấp + chuyển chuyên trách; trừ tiền hai lần; viết tắt không dấu; spam; thiếu ngữ cảnh có/không có lịch sử; bản quyền; ngưỡng Automation_Policy; chạy lại cho cùng kết quả |
| `test/stream.test.js` | trùng event_id, gửi lại cùng message_id, ghi đĩa trước khi xử lý, sequence gap, khởi động lại không phân tích lại, bản tin điều khiển |
| `test/brief-explain.test.js` | bản tin chỉ đếm trong khung giờ, bỏ câu demo, mọi `message_id` dẫn chứng đều có thật; từ quyết định nhãn giữ nguyên cách viết gốc |
| `test/sarcasm.test.js` | câu mỉa mai không bao giờ thành tích cực hay tự trả lời; khen thật không bị bắt nhầm; chê đùa mà thực ra là khen |
| `test/genz-toxic.test.js` | bung tiếng lóng Gen Z; "hay vcl" là khen, không toxic; chửi thật và chữ bậy viết lách được đánh dấu, che và không tự trả lời; không báo nhầm trên dữ liệu BTC |
| `test/api-suite-and-eval.test.js` | bộ ca kiểm thử gọi thật `/api/analyze`; các API dashboard: test-suite, eval + mốc, data-quality, biểu đồ, xuất xlsx |
| `test/xlsx-and-quality.test.js` | file Excel nhiều sheet đọc lại được; kiểm tra dữ liệu bắt thiếu, trùng, sai định dạng, lịch hết hiệu lực |
| `test/data-grounding.test.js` | múi giờ +07:00; tập giữ riêng không rò rỉ mẫu câu; ghép Films/Social_Profiles; đối chiếu lịch Frost & Glow (POL012); tên phim trong câu khác bài đăng; hỏi tập của phim lẻ; điểm nóng |

## Cấu trúc

```
src/intel-server.js   server Bảng 1: luồng, hàng đợi AI, API, dashboard
src/analyze.js        M1–M3, toxic, mỉa mai + định tuyến Automation_Policy
src/textmodel.js      Naive Bayes + BM25 (tầng nhanh, chọn ví dụ cho AI) + bộ nhớ nhãn
src/vector.js         tầng vector MiniLM (chạy trong vector-worker.js)
src/llm.js            gọi AI: Ollama / Claude / mock
src/dataset.js        đọc bảng BTC, ghép Films / Social_Profiles, tách tập giữ riêng
src/knowledge.js      đối chiếu lịch phát
src/hotspots.js       cảnh báo điểm nóng
src/brief.js          bản tin tình hình
src/stream.js         client WebSocket chỉ đọc
src/batch.js          chạy lô + đánh giá
src/eval-engine.js    đánh giá trên dashboard, so với mốc
src/api-test-runner.js  bộ ca kiểm thử API
src/data-quality.js   kiểm tra chất lượng dữ liệu
src/xlsx.js           xuất Excel
src/trend.js          diễn biến theo thời gian
public/intel.html     dashboard
tracks/social-intelligence/track.json   chủ đề, mức ưu tiên, từ khoá khủng hoảng
datasets/official     luồng BTC đã ghi + nhãn nhóm tự gán
datasets/btc          gói Users và Films của BTC
test/cases            ca kiểm thử API mentor sửa được
.github/workflows     CI chạy npm test
```

**Lưu ý:** trong Docker (image Alpine), tầng vector chưa chạy được vì onnxruntime cần glibc; hệ thống tự bỏ qua tầng này và vẫn dùng các tầng còn lại.

Khung trả lời tự động (Track 3) cũ vẫn còn: `npm run start:reply`, xem `docs/README-responder.md`.
