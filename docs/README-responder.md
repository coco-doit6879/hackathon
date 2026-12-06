# AI Social Responder: khung dự thi

Khung AI xử lý bình luận mạng xã hội theo đúng chuỗi đề bài:

```
Bình luận ─► 1 Tiền xử lý ─► 2 Phân loại chủ đề ─► 3 Sentiment/cảm xúc/khẩn cấp ─► 4 Truy xuất KB ─► 5 Sinh phản hồi ─► 6 Guardrails + định tuyến ─► 7 Duyệt / đăng
             teencode, PII,    (Claude, structured   mỉa mai, urgency, SLA          BM25 + tag     giọng thương hiệu,   tự đăng / chờ duyệt /        dashboard,
             spam, ngôn ngữ     output theo track)                                   chủ đề         trích dẫn KB         chuyển cấp / bỏ qua          Graph API
```

Mọi thứ riêng của từng track nằm trong `tracks/<track>/`. Code giữ nguyên. **Ngày thi chỉ cần chọn track.**

## Chạy bằng Docker + AI local (không cần API key, không cần internet khi thi)

Cần Docker Desktop. Máy có GPU NVIDIA thì model chạy trên GPU.

```powershell
docker compose up -d --build
```

Lần đầu, lệnh này tải model `qwen2.5:7b` (~4.7 GB), các lần sau dùng lại. Xong thì mở http://localhost:3000; ô engine trên dashboard sẽ hiện "AI local · qwen2.5:7b".

| Việc | Lệnh |
|---|---|
| Đổi track lúc khởi động | `$env:TRACK=1; docker compose up -d` (hoặc đổi trên dashboard) |
| Xem log | `docker compose logs -f app` |
| Kiểm tra AI đã sẵn sàng chưa | mở http://localhost:3000/api/health |
| Sửa KB / `track.json` xong | `docker compose restart app` (thư mục `tracks/` được mount vào container) |
| Không có GPU NVIDIA | `docker compose -f docker-compose.yml -f docker-compose.cpu.yml up -d` (chậm hơn, nên dùng `LLM_MODEL=qwen2.5:3b`) |
| Dùng Claude thay model local | trong `.env`: `LLM_PROVIDER=anthropic`, `ANTHROPIC_API_KEY=...`, `LLM_MODEL=claude-opus-5-5` |
| Tắt | `docker compose down` (model vẫn giữ trong volume) |

**Số đo thật trên RTX 4060 Laptop (8 GB), `qwen2.5:7b`, có few-shot (chủ đề / cảm xúc): track 1: 86% / 93%, track 2: 75% / 83%, track 3: 83% / 92%.**
- Bộ mẫu chỉ 12–14 câu nên số này dao động vài điểm giữa các lần chạy.
- Lần gọi đầu mất khoảng 1,5 phút để nạp model lên GPU (~5,3 GB VRAM). Sau đó mỗi bình luận khoảng 10 giây.
- **Trước khi demo, nhớ gửi thử 1 bình luận** để model nạp sẵn. Model ở lại GPU 30 phút.
- Prompt phân loại kèm **ví dụ mẫu có nhãn** (few-shot): tối đa 2 câu mỗi chủ đề, lấy từ `examples.json` của track (nếu có), không thì từ `samples.json`. Câu đang được chấm luôn bị loại khỏi ví dụ. Ngày thi, thêm vài câu thật của BTC có nhãn vào `tracks/<track>/examples.json` là model local khá lên rõ. Tắt bằng `FEW_SHOT=0`.
- Model nhỏ hay gắn mức khẩn "critical" quá tay. Pipeline chỉ giữ "critical" khi khớp từ khoá khủng hoảng hoặc chủ đề bắt buộc chuyển cấp trong `track.json`, còn lại hạ xuống "high".

Ollama cũng mở cổng `11434` ra máy host, nên chạy `npm start` ngoài Docker vẫn gọi được AI local. Thêm vào `.env`: `LLM_PROVIDER=ollama`.

**Chọn engine** (`LLM_PROVIDER`):
- `ollama`: model local.
- `anthropic`: Claude, chất lượng tốt nhất.
- `mock`: từ khoá + câu mẫu, không cần model.

Engine nào lỗi hoặc không gọi được thì pipeline tự chuyển xuống `mock`, nên demo không bao giờ bị đứng.

**Auto-pilot / Co-pilot** (đúng thuật ngữ đề bài): công tắc trên thanh header.
- Co-pilot: người duyệt mọi phản hồi.
- Auto-pilot: câu an toàn, độ tin cậy cao được tự đăng. Câu tiêu cực, khủng hoảng hoặc thuộc sự cố vẫn phải chờ người duyệt.

## Chạy nhanh (không Docker)

Cần Node.js 20 trở lên.

```powershell
npm install
```

```powershell
copy .env.example .env
```

Mở `.env` và điền `ANTHROPIC_API_KEY`. Bỏ trống thì app chạy chế độ offline (mock).

```powershell
npm start -- --track 3
```

Mở http://localhost:3000, bấm **▶ Chạy dữ liệu mẫu**. Track có thể đổi ngay trên dashboard.

`--track` nhận: `1` / `2` / `3`, tên thư mục, hoặc từ khoá như `promotion`, `technical`, `subscription`.

## Ngày thi: checklist

1. **Chọn track**: `npm start -- --track <số>`.
2. **Thay dữ liệu thật** vào `tracks/<track>/`:
   - `kb/*.md`: FAQ, chính sách, thông tin chiến dịch của BTC. Mỗi đoạn mở đầu bằng `## Tiêu đề`, thêm dòng `tags: topic_id` nếu muốn. File `.txt` thường cũng được (cách đoạn bằng dòng trống).
   - `track.json`: tên brand, giọng văn, danh sách chủ đề + từ khoá, từ khoá khủng hoảng, câu bị cấm.
   - `samples.json`: dữ liệu mẫu, có `expected` để tính độ chính xác.
3. **Đề lạ hoặc brand khác?** Sinh track mới trong một lệnh, Claude tự soạn chủ đề, luật và 12 bình luận mẫu:

   ```powershell
   npm run new-track -- "Tên track" --brand "TênBrand" --brief "dán đề bài BTC vào đây" --kb faq.txt
   ```

4. **BTC đưa dataset?** Cách nhanh nhất: **kéo thả file vào dashboard** (xem mục "Tải file lên" bên dưới). Hoặc chạy đánh giá hàng loạt bằng lệnh (CSV / Excel .xlsx / JSON):

   ```powershell
   npm run eval -- --track 1 --input data.csv --out results.json
   ```

5. Demo: chạy mẫu → mở bình luận **khủng hoảng** (chuyển cấp) → bình luận **mỉa mai** → **sửa / viết lại theo góp ý** → **duyệt & đăng** → chỉ vào số liệu (độ chính xác, % tự động hoá, độ trễ). Track 3: bấm **⚡ Giả lập sự cố** → xác nhận → trả lời hàng loạt → đã khắc phục.

## Tải file lên (CSV / Excel)

Kéo thả file vào bất kỳ chỗ nào trên dashboard, hoặc bấm khung **📄 Tải file bình luận lên**.
- Nhận `.csv` (dấu phẩy hoặc chấm phẩy, như Excel bản tiếng Việt hay xuất), `.xlsx`, `.json`. File `.xls` cũ thì mở bằng Excel và lưu lại dạng `.xlsx`.
- Tên cột được nhận dạng lỏng, có dấu hay không dấu đều được:
  - nội dung: `text`, `comment`, `content`, `nội dung`, `bình luận`, `Nội dung bình luận`… Không có cột nào khớp thì lấy cột chữ dài nhất.
  - người viết: `author`, `name`, `tên`, `Tên khách hàng`… · kênh: `platform`, `kênh`, `nền tảng`
  - thời gian: `created_at`, `time`, `thời gian`, `ngày`… (ô ngày giờ của Excel đọc đúng)
  - nhãn để chấm: `topic` / `chủ đề`, `sentiment` / `cảm xúc`. Có nhãn thì ô thống kê hiện độ chính xác.
- File được xử lý nền, 4 bình luận song song. Dashboard hiện thanh tiến độ và danh sách đầy dần. Dashboard cũng hiện cột nào đã được nhận, để kiểm tra nhanh file của BTC.
- Mặc định tối đa 500 dòng mỗi file (`UPLOAD_MAX` trong `.env`). Với model local khoảng 10 giây mỗi bình luận, 100 dòng mất khoảng 4–5 phút.
- API: `POST /api/upload {filename, data: <base64>}`. Tiến độ nằm trong `GET /api/state` → `upload`.

## Xu hướng cảm xúc theo giờ (social listening)

Dashboard có khung **Xu hướng cảm xúc theo giờ** (chọn 6 / 12 / 24 giờ), dùng được cho cả 3 track:
- **Cột chồng mỗi giờ**: số bình luận tiêu cực / lẫn lộn / trung lập / tích cực. Spam và tag bạn không được tính.
- **Chỉ số cảm xúc ròng** = (tích cực − tiêu cực) / tổng, từ −1 đến +1, vẽ ở biểu đồ riêng bên dưới. Hai thang đo khác nhau nên không gộp chung một trục.
- Một dòng nhận xét tự động: tổng bình luận, **giờ căng nhất** (nhiều bình luận tiêu cực nhất) kèm chủ đề nổi bật, và giờ hiện tại tăng hay giảm so với giờ trước.
- Rê chuột vào một giờ để xem chi tiết. Bấm "Xem bảng số liệu" để xem số chính xác.
- API: `GET /api/trend?hours=24&tz=<getTimezoneOffset>`. Dữ liệu mẫu được rải trong 8 giờ gần nhất để biểu đồ có hình dạng.

## Phát hiện sự cố diện rộng (Track 3)

Khi nhiều người cùng báo một lỗi trong thời gian ngắn, hệ thống gộp lại thành **một sự cố** thay vì N ticket riêng.

- **Luật phát hiện**, theo từng nhóm chủ đề (`incident.groups` trong `track.json`): số báo cáo trong 15 phút gần nhất ≥ `threshold` (4) **và** ≥ `spike_ratio` (3) × trung bình 8 cửa sổ trước đó. Lỗi lẻ tẻ đều đều không bị báo nhầm, chỉ đợt tăng đột biến mới kích hoạt. Bình luận tích cực và spam không được tính.
- **Khi phát hiện**: banner đỏ trên dashboard gồm số báo cáo, so với mức nền, biểu đồ 60 phút, các cụm từ xuất hiện nhiều, kênh, người phụ trách. Claude viết tóm tắt nội bộ và soạn thông báo công khai (không đoán nguyên nhân, không hứa giờ sửa). Khi offline thì dùng mẫu `public_template`. Các bình luận liên quan chuyển sang trạng thái "Sự cố" và không tự đăng.
- **Quy trình**: Xác nhận sự cố (có thể sửa thông báo) → mọi bình luận trong sự cố, kể cả bình luận đến sau, nhận bản nháp theo thông báo chung, gọi đúng tên khách → **Trả lời hàng loạt** → **Đã khắc phục**, tự gửi cập nhật cho những người đã được trả lời.
- **Demo**: bấm **⚡ Giả lập sự cố** để bơm 8 bình luận "không xem được" trong 10 phút.
- **Với dataset của BTC**: `npm run eval -- --track 3 --input data.csv` sẽ phát lại theo thời gian và in ra sự cố nào được phát hiện, sau bao nhiêu phút kể từ báo cáo đầu tiên. Cần cột `created_at` (hoặc `timestamp` / `time`).
- Track khác muốn dùng thì chỉ cần thêm khối `incident` vào `track.json`.

## Cấu hình (`.env`)

| Biến | Ý nghĩa |
|---|---|
| `ANTHROPIC_API_KEY` | Bật LLM. Không có thì dùng mock (từ khoá + template) |
| `LLM_MODEL` | Mặc định `claude-opus-5-5`. `claude-haiku-5-5` nhanh và rẻ nhất khi cần chạy nhiều |
| `LLM_MODE=mock` | Ép chạy offline (mất mạng, hết quota) |
| `AUTO_POST=true` | Câu an toàn, độ tin cậy cao thì tự đăng không cần duyệt |
| `PUBLISH_MODE=facebook` + `FB_PAGE_TOKEN` | Đăng thật lên Facebook qua Graph API (cần `comment_id` khi ingest) |

## Cấu trúc

```
src/
  pipeline/preprocess.js  teencode, che PII (sđt/email/thẻ), spam, tag bạn, emoji, ngôn ngữ
  pipeline/classify.js    chủ đề + sentiment + cảm xúc + ý định + khẩn cấp + mỉa mai (1 lần gọi Claude, structured output)
  pipeline/retrieve.js    BM25 không dấu + bigram + ưu tiên theo tag chủ đề
  pipeline/generate.js    trả lời theo giọng brand, chỉ dùng KB, trích ID, gợi ý chuyển inbox
  pipeline/route.js       guardrails (PII, câu cấm, cam kết rủi ro, độ dài, không có căn cứ) + định tuyến + SLA
  pipeline/index.js       điều phối, ghi trace + thời gian từng bước
  server.js               API + dashboard   ·  cli.js  đánh giá hàng loạt  ·  new-track.js  sinh track
  store.js / publisher.js hàng đợi JSON + audit log  ·  đăng mock / Facebook
  trend.js                xu hướng cảm xúc theo giờ (đếm theo giờ địa phương, chỉ số ròng, giờ căng nhất)
  incident.js             phát hiện sự cố diện rộng (spike so với mức nền), tóm tắt, thông báo chung
  ingest.js               đọc CSV / Excel / JSON, nhận dạng tên cột tiếng Việt
tracks/1-product-subscription | 2-promotion-engagement | 3-technical-complaint | _template
public/index.html         dashboard duyệt bài
docs/research.md          nghiên cứu đề + dự án tham khảo + hướng nâng cấp
```

## API

`POST /api/upload` `{filename, data}` · `POST /api/process` `{text, author, platform, post_context, created_at?, comment_id?, thread_id?}` · `POST /api/simulate-spike {n}` · `POST /api/incidents/:id/ack|reply-all|resolve` · `POST /api/ingest` `[...]` (webhook hàng loạt) · `GET /api/state` · `POST /api/items/:id/approve|reject|regenerate` · `POST /api/track {id}`

## Ghi chú

- Dữ liệu trong `tracks/` là **mẫu hư cấu** (brand "NovaPlay"). Thay bằng dữ liệu BTC.
- Chế độ mock chỉ để dự phòng: độ chính xác trên mẫu khoảng 58–92%. Khi demo nên bật LLM.
- Hàng đợi lưu ở `data/queue.json`, nhật ký duyệt ở `data/audit.jsonl`.
