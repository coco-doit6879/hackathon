# Research: AI Social Responder

## 1. Đề bài hiểu thế nào

Chuỗi xử lý BTC mô tả: **tiền xử lý → phân loại chủ đề → sentiment → truy xuất tri thức → sinh phản hồi → phê duyệt / đăng tải**.
Ban giám khảo sẽ chấm xem cả chuỗi có chạy đầu-cuối không, có đáng tin để đem dùng thật không, và có làm tốt riêng phần của track mình không.

| Track | Điểm khó riêng | Cái giám khảo muốn thấy |
|---|---|---|
| 1. Product & Subscription Support | Câu hỏi lặp lại nhiều, cần đúng giá/chính sách. Giao dịch cá nhân phải kéo sang inbox | Trả lời đúng theo KB (không bịa giá), tự động hoá được nhiều, che PII |
| 2. Promotion & Content Engagement | Số lượng bình luận lớn, nhiều câu tham gia minigame giống nhau, spam, mã giảm giá bị lỗi | Trả lời đa dạng, không lặp. Lọc spam. Không xác nhận ai trúng giải. Đo engagement |
| 3. Technical Issue & Complaint Handling | Khách đang bức xúc, có câu mỉa mai, nguy cơ khủng hoảng, sự cố diện rộng | Nhận ra khủng hoảng, chuyển cấp đúng người, SLA theo mức khẩn, xoa dịu mà không hứa bừa |

## 2. Các sản phẩm / dự án tương tự (tham khảo)

Không tìm thấy kết quả công khai của một cuộc thi tên đúng "AI Social Responder", nên phần này lấy từ các hackathon và sản phẩm gần nhất:

- **Aquinas** (giải nhất AI Agents Hackathon trên lablab.ai): theo dõi mention trên Twitter, multi-agent (AutoGen) sinh câu trả lời đúng giọng thương hiệu, **giao diện duyệt / sửa trước khi đăng**. Bài học: human-in-the-loop và brand voice là điểm ăn tiền.
- **Assist.ly** (dự án hackathon, ~16 giờ): theo dõi social và xử lý phàn nàn của khách cho doanh nghiệp.
- **EscalAI** (Devpost): 4 agent, gồm Triage Agent và **Escalation Guardian** theo dõi nguy cơ phải chuyển cấp.
- **Bedrock Triage Agent** (Devpost): phân loại + chuyển cấp tức thì bằng Bedrock Agents + Lambda + React.
- **Musora Sentiment Analysis** (HuggingFace, LangGraph): agent phát hiện ngôn ngữ → dịch → sentiment, **có quyết định "có cần trả lời không"** và dùng ngữ cảnh comment cha.
- **AWS Marketplace "Social Listener"**: hiểu intent, độ khẩn và sentiment trên Facebook/X, có bước người duyệt theo brand guideline.
- Template thương mại (Taskade, ClickUp, Rework): đều **không tự đăng** mặc định, có bước kiểm tra giọng điệu và policy, chuyển cấp bình luận rủi ro.

### Điểm chung của những dự án thắng hoặc được đánh giá cao
1. **Demo chạy thật từ đầu đến cuối**, có giao diện. Không chỉ notebook.
2. **Human-in-the-loop**: duyệt, sửa, viết lại theo góp ý.
3. **Định tuyến theo rủi ro**: tự đăng câu an toàn, câu tiêu cực / khủng hoảng chuyển người.
4. **Giải thích được**: vì sao được xếp chủ đề này, vì sao bị chuyển cấp, câu trả lời dựa vào tài liệu nào.
5. **Có số đo**: độ chính xác, tỉ lệ tự động hoá, độ trễ, SLA.

## 3. Điểm khác biệt nên nhấn khi pitch

- **Hiểu tiếng Việt mạng xã hội**: teencode (ko, dc, sp, ad, ib…), mỉa mai ("dịch vụ tuyệt vời ghê, 3 ngày chưa ai trả lời 🙂"), emoji.
- **Guardrails có trích dẫn**: mọi câu trả lời phải dựa trên đoạn KB có ID. Không có KB thì không tự đăng. Chặn PII, câu bị cấm, cam kết rủi ro.
- **Chuyển cấp khủng hoảng** bằng từ khoá ("báo chí", "luật sư", "bóc phốt", "sập") và mức khẩn critical, kèm SLA.
- **Một khung, ba track**: đổi track chỉ là đổi thư mục cấu hình (chủ đề, giọng thương hiệu, KB, luật).
- **Có chế độ offline**: vẫn demo được khi mất mạng hoặc hết quota API.

## 4. Ý tưởng nâng cấp nếu còn thời gian (xếp theo giá trị khi demo)

1. ~~**Phát hiện sự cố diện rộng (Track 3)**~~: **đã làm**, xem README.
2. ~~**Biểu đồ xu hướng sentiment theo giờ**~~: **đã làm**, xem README. Còn có thể thêm: chủ đề nóng theo giờ.
3. **Học từ người duyệt**: lưu cặp (bản nháp → bản đã sửa) làm few-shot cho lần sau.
4. **Kết nối kênh thật**: webhook Facebook Page (`/api/ingest`) + đăng bằng Graph API (đã có sẵn adapter).
5. **Đo độ hài lòng sau phản hồi**: phân tích reply tiếp theo của khách.
6. **A/B test giọng trả lời (Track 2)**: so engagement giữa các phong cách.

## Nguồn
- [Aquinas - lablab.ai](https://lablab.ai/ai-hackathons/ai-agents-hack-with-lablab-and-mindsdb/zarathustra/aquinas-ai-powered-social-media-engagement-tool)
- [Assist.ly - UX Collective](https://uxdesign.cc/designing-for-addressing-customer-grievances-ac67c6b8490)
- [EscalAI - Devpost](https://devpost.com/software/escalai)
- [Bedrock Triage Agent - Devpost](https://devpost.com/software/bedrock-triage-agent)
- [Musora sentiment agents - HuggingFace](https://huggingface.co/spaces/MusoraProductDepartment/Sentiment_analysis/blob/main/processing_comments/agents/README.md)
- [Social Listener - AWS Marketplace](https://aws.amazon.com/marketplace/pp/prodview-gicrjsjmbmkqu)
- [Social Comment Responder - ClickUp](https://clickup.com/brain/agents/templates/listings/social-comment-responder)
- [Social Listening to Engagement - Taskade](https://www.taskade.com/automate/agentic-workflows/social-listening-to-engagement-workflow)
- [AI Social Media Agent blueprint - Rework](https://resources.rework.com/vi/libraries/ai-agents/ai-social-media-agent)
- [DevRev Forge Hackathon recap - Devfolio](https://devfolio.co/blog/devrev-forge-hackathon-a-recap-of-llm-powered-voc-innovation/)
