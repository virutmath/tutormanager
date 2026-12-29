# Cấu hình Cloudflare Worker + Durable Objects cho `chat.html`

`chat.html` chỉ lưu lịch sử tin nhắn trên trình duyệt (`localStorage`) và chỉ cần
một kênh realtime (broadcast + presence) để hai người chat gửi/nhận tin nhắn và
biết trạng thái online của nhau. Thay vì Supabase Realtime (bị pause project sau
7 ngày), bản mới dùng **Cloudflare Worker + Durable Objects (WebSocket Hibernation)**
trên gói **Workers Free** — không cần database riêng, không cần wakeup, không cần
mở port trên VPS.

## 1. Deploy Worker (chạy 1 lần)

Yêu cầu: Node.js đã cài trên máy. Trong thư mục repo, chạy:

```bash
npx wrangler login
npx wrangler deploy -c wrangler.chat.toml
```

> Lưu ý: file [`wrangler.chat.toml`](./wrangler.chat.toml) đã dùng
> `new_sqlite_classes = ["ChatRoom"]`, đúng yêu cầu của gói Cloudflare Workers Free.

Sau khi deploy thành công, Wrangler sẽ in ra URL Worker, ví dụ với subdomain
hiện tại của bạn:

```text
https://tutormanager-chat.dangtrungkien89.workers.dev
```

Bạn có thể kiểm tra nhanh bằng cách mở:

```text
https://tutormanager-chat.dangtrungkien89.workers.dev/health
```

Nếu trả về `{"ok":true,"service":"tutormanager-chat"}` là Worker đã chạy.

## 2. Cấu hình `ALLOWED_ORIGIN`

Mặc định trong [`wrangler.chat.toml`](./wrangler.chat.toml):

```toml
ALLOWED_ORIGIN = "https://virutmath.github.io"
```

Nếu bạn dùng custom domain hoặc muốn test thêm trên máy cá nhân, có thể liệt kê
nhiều origin cách nhau bằng dấu phẩy (không có `/` ở cuối):

```toml
ALLOWED_ORIGIN = "https://virutmath.github.io,http://localhost:8000"
```

Sau khi đổi, deploy lại hoặc cập nhật biến `ALLOWED_ORIGIN` trong
**Cloudflare Dashboard → Workers & Pages → `tutormanager-chat` → Settings → Variables and Secrets**.

## 3. Cập nhật `chat.html`

`chat.html` đã được cấu hình sẵn endpoint:

```js
const CHAT_WS_URL = 'wss://tutormanager-chat.dangtrungkien89.workers.dev/ws';
```

Nếu Cloudflare tạo URL khác (khác tên Worker hoặc khác subdomain), chỉ cần sửa
biến `CHAT_WS_URL` trong [`chat.html`](./chat.html) (dùng `wss://`, đường dẫn `/ws`).

Commit và push `chat.html` lên GitHub Pages là xong.

## 4. Hạn mức & lưu ý gói Free

- **Không bị pause sau 7 ngày** như Supabase Free.
- Dùng **WebSocket Hibernation API** và `setWebSocketAutoResponse("ping", "pong")`,
  nên kết nối chờ tin nhắn gần như không tốn thời lượng tính toán (duration).
- Không lưu tin nhắn trên máy chủ; tin nhắn chỉ được chuyển tiếp realtime và lưu
  tại `localStorage` của từng trình duyệt như trước.
- Giới hạn kích thước mỗi tin nhắn trên Worker là **512 KB** (dư sức cho ảnh nén
  ~200 KB base64 từ `chat.html`).
