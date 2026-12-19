# Chess.com · Stockfish 19

Công cụ hiển thị phân tích Stockfish cục bộ ngay trên chess.com: điểm đánh giá, các biến hay nhất (SAN) và mũi tên nước đi trên bàn cờ.

> **Trạng thái:** đang phát triển (bản nháp). Xem mục *Tình trạng hiện tại* bên dưới trước khi dùng.

## Thành phần

| Tệp | Mô tả |
|---|---|
| `extension/` | Tiện ích Chrome MV3 (dành cho Kiwi/Quetta/Brave/Chrome desktop) — engine Stockfish 19 lite được đóng gói sẵn trong extension. |
| `Chesscom-Stockfish-19.zip` | Gói ZIP của `extension/` để cài trực tiếp (manifest nằm ở gốc zip). |
| `chesscom-stockfish.user.js` | Userscript cho Tampermonkey/Violentmonkey (tải engine từ CDN). |
| `src/app.js` | Toàn bộ logic giao diện, đọc bàn cờ, điều khiển engine. |
| `src/vendor/` | Stockfish 19 lite single (JS + WASM) và chess.js 0.10.3 (dùng để đổi UCI → SAN). |
| `tests/e2e-extension.js` | Kiểm thử đầu-cuối bằng Playwright trên trang giả lập chess.com. |
| `build.js` | Build lại userscript + nội dung extension (`node build.js`). |

## Tính năng

- Đọc thế cờ trực tiếp từ DOM của chess.com (lớp `.piece.square-xy`, đồng hồ đang chạy, highlight nước đi vừa xong, danh sách nước đi).
- Chạy Stockfish 19 lite bằng Web Worker (WASM), không gửi thế cờ ra server nào.
- Hiển thị điểm đánh giá (theo góc nhìn Trắng), lượt đang đi, tối đa 3 biến hay nhất dạng SAN, độ sâu/nodes/nps.
- Vẽ mũi tên nước đi tốt nhất (và các biến tiếp theo) đè lên bàn cờ, tôn trọng trạng thái lật bàn.
- Bảng điều khiển bằng tiếng Việt, kéo được độ sâu (6–20), số biến (1–3), bật/tắt mũi tên, bật/tắt phân tích.
- Phím tắt: `Alt+S` ẩn/hiện bảng, `Alt+A` phân tích lại.
- Tự dừng phân tích khi rời tab và có watchdog chống treo.

## Cài đặt

### Tiện ích Chrome (khuyến nghị cho Kiwi/Quetta trên Android)

1. Giải nén `Chesscom-Stockfish-19.zip` (hoặc dùng thư mục `extension/`).
2. Mở trình duyệt → `chrome://extensions` (hoặc menu tiện ích của Kiwi) → bật **Developer mode** → **Load unpacked** → chọn thư mục vừa giải nén.
3. Mở https://www.chess.com (ván đấu, puzzle, phân tích). Bảng **Stockfish 19** sẽ xuất hiện ở góc dưới bên phải.

### Userscript (Tampermonkey)

1. Cài Tampermonkey/Violentmonkey.
2. Tạo script mới và dán toàn bộ nội dung `chesscom-stockfish.user.js` (hoặc mở tệp bằng trình quản lý userscript).
3. Script tự tải Stockfish 19 lite từ unpkg (dự phòng: Stockfish 16 từ jsDelivr).

## Tình trạng hiện tại / giới hạn đã biết

- **Userscript:** hoạt động trong môi trường trang cho phép tải CDN và Web Worker; đã kiểm thử trên trang giả lập với CSP mở. Trên điện thoại thật (Kiwi) bản v1 báo *“Không tải được Stockfish”* — nguyên nhân khả năng do CSP `connect-src` của chess.com chặn `fetch` từ content script / userscript sandbox.
- **Extension v2:** giao diện, việc đọc bàn cờ, engine, mũi tên đều chạy khi trang không chặn kết nối. Khi trang đặt CSP chặt (`connect-src 'self'`), content script không thể `fetch('chrome-extension://…')`; đã thêm service worker `background.js` để đọc engine hộ qua `chrome.runtime.sendMessage`, nhưng lần kiểm thử CSP chặt gần nhất engine vẫn chưa khởi động xong (timeout). Đây là phần đang cần làm tiếp.
- Chỉ hỗ trợ cờ vua tiêu chuẩn (không hỗ trợ chess960/Chess.com variants).
- Castling và en-passant được suy luận từ DOM (không có lịch sử nước đi đầy đủ), có thể sai trong một số trường hợp chỉnh sửa thế cờ thủ công/rút lại nước.
- Ván cờ bị giới hạn bởi độ sâu cố định (6–20) cùng giới hạn thời gian mỗi lượt (7–9 giây).

## Phát triển

```bash
npm install                    # nếu cần Playwright cho test
node build.js                  # build userscript + extension/content.js, copy engine
# chạy thử E2E (cần Playwright + Chromium)
NODE_PATH=$(npm root -g) node tests/e2e-extension.js
```

Mã nguồn engine: Stockfish 19 lite single (`stockfish@19.0.0`) — giấy phép GPLv3.
`chess.js` 0.10.3 — giấy phép BSD. Xem `LICENSES/`.

## Giấy phép

Dự án phân phối kèm Stockfish (GPLv3), do đó toàn bộ mã nguồn được phát hành theo **GNU GPL v3** (`LICENSE`).
