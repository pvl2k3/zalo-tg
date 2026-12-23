# zalo-tg

Bot nối Zalo với Telegram. Mỗi cuộc trò chuyện Zalo thành một chủ đề riêng trong nhóm Telegram của bạn: đọc, trả lời, gửi ảnh, tệp, tin thoại ngay từ Telegram. Kèm bảng nhắc việc tự lọc từ tin nhắn và lệnh hỏi AI trên kho tin cũ.

Bản này phát triển tiếp từ [williamcachamwri/zalo-tg](https://github.com/williamcachamwri/zalo-tg) (giấy phép MIT). Lịch sử của dự án gốc giữ nguyên trong kho này. Muốn có app riêng trên máy tính và điện thoại thì xem [pvl2k3/mot-moi](https://github.com/pvl2k3/mot-moi).

## Đọc trước khi cài

1. **Zalo cấm phần mềm như thế này.** [Điều khoản Zalo](https://zalo.vn/dieukhoan/) mục 4.7 không cho đăng nhập bằng phần mềm của bên thứ ba mà họ không cấp quyền, và Zalo có quyền khoá tài khoản vi phạm. **Nick có thể bị khoá.** Thử bằng nick phụ trước. Không gửi tin hàng loạt.
2. **Ai ở trong nhóm Telegram đó đều đọc được tin Zalo và nhắn được bằng nick của bạn.** Để nhóm riêng tư, chỉ có bạn và bot.
3. **Tin nhắn Zalo sẽ nằm trên máy chủ của Telegram.** Khung chat với bot không mã hoá đầu cuối.
4. Tệp `.env`, `credentials.json` và thư mục `data` ngang với mật khẩu. Đừng gửi cho ai, đừng đưa lên GitHub.
5. Phần AI gửi tin nhắn tới Anthropic (Claude). Không bật thì bot không gửi gì cho AI.
6. Phần mềm cho không, không bảo hành. Bạn tự chịu rủi ro khi dùng.

## Khác bản gốc

- Tin cũ nằm trong SQLite, khởi động lại không mất liên kết trả lời. Lúc bot tắt mà có tin thì bật lại bot tự lấy bù.
- Tệp lớn tới 2 GB (bản gốc bị giới hạn 20 MB và 50 MB của Telegram dành cho bot).
- Bảng việc cần làm, nhắc việc, đồng bộ với Google Sheet.
- `/hoi`: hỏi AI trên toàn bộ tin đã lưu.
- Chép tin thoại ra chữ bằng Whisper, chạy trên máy của bạn.
- Cổng nội bộ cho app Một mối, chỉ chương trình chạy cùng tài khoản trên cùng máy vào được.

## Cần có

- Máy chạy suốt ngày: máy chủ Linux (nên dùng) hoặc máy tính Windows. RAM 1 GB là đủ cho phần chính.
- Node.js 22.13 trở lên và `ffmpeg`. Bài thử đã chạy trên 22.24 và 24.
- Một nick Zalo, một tài khoản Telegram.

## Cài đặt

Làm bằng tài khoản thường, không dùng `root`.

### Bước 1. Tạo bot và nhóm trên Telegram

1. Nhắn cho [@BotFather](https://t.me/BotFather), gõ `/newbot`, đặt tên. Nó trả về một mã dạng `123456:ABC...`, đó là `TG_TOKEN`.
2. Tạo một nhóm mới chỉ có bạn. Vào cài đặt nhóm, bật **Chủ đề (Topics)**.
3. Thêm bot vào nhóm, cho làm **quản trị viên** với các quyền: quản lý chủ đề, xoá tin, ghim tin.

### Bước 2. Tải và biên dịch

Ubuntu, Debian:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs git ffmpeg python3
git clone https://github.com/pvl2k3/zalo-tg.git ~/zalo-tg
cd ~/zalo-tg && npm ci && npm run build
cp .env.example .env && chmod 600 .env && nano .env
```

Điền `TG_TOKEN`, lưu lại (Ctrl+O, Enter, Ctrl+X). Sau này sửa `.env` lúc nào cũng phải khởi động lại bot thì mới có tác dụng.

### Bước 3. Lấy mã nhóm

Gõ `/start` trong nhóm vừa tạo, rồi chạy lệnh sau trên máy chủ:

```bash
curl -s "https://api.telegram.org/bot$(sed -n 's/^TG_TOKEN=//p' .env)/getUpdates" | grep -o '"id":-100[0-9]*' | sort -u
```

Số bắt đầu bằng `-100` là `TG_GROUP_ID`, điền vào `.env`. Không thấy gì thì gõ `/start` trong nhóm lần nữa rồi chạy lại.

### Bước 4. Chạy thử và đăng nhập Zalo

```bash
npm start
```

Trong nhóm Telegram gõ `/login`, bot gửi mã QR. Mở Zalo trên điện thoại, quét mã, bấm đồng ý. Có tin Zalo mới là chủ đề tự hiện ra. Mỗi nick chỉ có một phiên Zalo Web: mở Zalo Web nơi khác thì bot bị thoát.

Lần đầu bot còn lấy bù tin của khoảng 16 giờ trước. Đợi nhật ký hiện dòng `[Backfill→TG] Xong` hoặc yên vài phút rồi mới bấm Ctrl+C để dừng. Khoá lại các tệp chứa phiên đăng nhập rồi sang bước 5:

```bash
chmod 600 .env credentials.json && chmod 700 data
```

Trong chat riêng với bot, chỉ quản trị viên của nhóm cầu nối mới gõ `/login` được. Trong nhóm thì ai ở nhóm cũng gõ được, nên đừng thêm người lạ vào nhóm.

### Bước 5. Cho bot chạy suốt ngày

```bash
sed -e "s#@TAI_KHOAN@#$USER#" -e "s#@THU_MUC@#$PWD#" -e "s#@NODE@#$(command -v node)#" zalo-tg.service | sudo tee /etc/systemd/system/zalo-tg.service >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now zalo-tg
systemctl status zalo-tg
```

Xem nhật ký: `journalctl -u zalo-tg -n 50`. Chỉ chạy **một** bot cho mỗi mã `TG_TOKEN`, hai bot chạy cùng lúc sẽ tranh nhau tin.

### Cài trên Windows

1. Cài [Node.js](https://nodejs.org/en/download) và [ffmpeg](https://ffmpeg.org/download.html) (ffmpeg phải nằm trong PATH, hoặc ghi đường dẫn vào `FFMPEG_PATH` trong `.env`).
2. Ở trang GitHub này bấm **Code**, **Download ZIP**, giải nén, mở cửa sổ lệnh trong thư mục đó.
3. Chạy lần lượt:

   ```bat
   npm ci
   copy .env.example .env
   notepad .env
   ```

4. Điền `TG_TOKEN`. Gõ `/start` trong nhóm, mở `https://api.telegram.org/bot<TG_TOKEN>/getUpdates` bằng trình duyệt (thay `<TG_TOKEN>` bằng mã của bạn), tìm số bắt đầu bằng `-100` rồi điền vào `TG_GROUP_ID`. Xong thì xoá địa chỉ đó khỏi lịch sử trình duyệt, vì trong đó có mã bot.
5. Bấm đúp `run-bot.bat`, rồi gõ `/login` trong nhóm Telegram. Đóng cửa sổ là tắt bot.

Phần quét việc bằng AI chỉ chạy trên Linux.

## Lệnh

Trong nhóm:

| Lệnh | Việc |
|---|---|
| `/login` | Đăng nhập Zalo bằng QR |
| `/search tên` | Tìm bạn bè, nhóm Zalo để mở chủ đề |
| `/addfriend số` | Tìm và kết bạn theo số điện thoại |
| `/addgroup`, `/joingroup link`, `/leavegroup` | Mở chủ đề cho nhóm, vào nhóm, rời nhóm |
| `/friendrequests` | Lời mời kết bạn bạn đã gửi, lời mời vào nhóm |
| `/topic list`, `info`, `delete` | Quản lý chủ đề |
| `/sync_history` | Lấy khoảng 50 tin gần nhất của các nhóm đã có chủ đề |
| `/sync_all` | Mở chủ đề cho mọi bạn bè và nhóm. Chậm, dễ bị Zalo để ý, nên tránh |

Trong khung chat riêng với bot:

| Lệnh | Việc |
|---|---|
| `/nhacviec` | Nhận bảng nhắc việc ở khung chat này. Gõ lệnh này trước |
| `/viec` | Xem việc cần làm. `/viec tatca` xem cả việc hạn xa |
| `/todo nội dung @thứ 6` | Thêm việc có hạn |
| `/xong 12`, `/hoan 12 thứ 6` | Đánh dấu xong, hoãn việc số 12 |
| `/hoi câu hỏi` | Hỏi AI trên kho tin. Phải bật phần AI ở dưới trước |
| `/tinhtrang`, `/khoidonglai` | Xem bot còn sống không, khởi động lại |

## Phần bật thêm

### File lon

Tệp lớn hơn 20 MB từ Telegram và lớn hơn 50 MB từ Zalo phải đi bằng chính tài khoản Telegram của bạn. Lấy `api_id`, `api_hash` ở https://my.telegram.org/apps rồi chạy:

```bash
npm run login-tg                    # hỏi số điện thoại và mã, tự ghi vào .env
node scripts/tao-kenh-kho.mjs       # tạo kênh riêng để trung chuyển tệp
sudo systemctl restart zalo-tg
```

Trên Windows bấm đúp `dang-nhap-file-lon.bat`, chạy thêm `node scripts\tao-kenh-kho.mjs` trong cửa sổ lệnh, rồi khởi động lại bot. `TG_SESSION` trong `.env` là chìa khoá tài khoản Telegram của bạn, không đưa cho ai.

### Lọc việc và trả lời `/hoi` bằng Claude

Có hai cách, dùng tài khoản của chính bạn:

- **Trả lời ngay:** điền `ANTHROPIC_API_KEY` vào `.env` rồi khởi động lại bot. Anthropic tính tiền theo lượt hỏi. Cách này chỉ dùng cho `/hoi`.
- **Quét mỗi giờ bằng Claude Code:** cần tài khoản Claude trả tiền. Mỗi lượt đọc tin mới, lọc ra việc cần làm, trả lời các câu `/hoi` đang chờ. Lượt không có tin mới thì không gọi Claude. Không điền `ANTHROPIC_API_KEY` thì `/hoi` đi theo cách này.

Cách quét mỗi giờ, làm trên Linux. Cài Claude Code và lấy mã đăng nhập dài hạn:

```bash
curl -fsSL https://claude.ai/install.sh | bash
~/.local/bin/claude setup-token
```

Cất mã vừa nhận. Chạy riêng lệnh này, dán mã, bấm Enter rồi Ctrl+D:

```bash
mkdir -p ~/.config/zalo-tg && (umask 077; cat > ~/.config/zalo-tg/claude-token)
```

Đặt giờ Việt Nam và lịch quét phút 50 mỗi giờ, từ 7 giờ tới 18 giờ:

```bash
sudo timedatectl set-timezone Asia/Ho_Chi_Minh && sudo systemctl restart cron
(crontab -l 2>/dev/null; echo "50 7-18 * * * $HOME/zalo-tg/scripts/quet-viec-vps.sh") | crontab -
```

Đổi giờ quét thì đổi cả `HOI_QUET_GIO` trong `.env` để bot hẹn đúng giờ. Nhật ký ở `logs/quet`.

Lời dặn cho Claude nằm ở [`scripts/todo-prompt.md`](scripts/todo-prompt.md). Muốn sửa cho hợp công việc của bạn thì chép ra bản riêng rồi sửa bản đó, để lần cập nhật sau không bị đụng:

```bash
cp scripts/todo-prompt.md data/todo-prompt.md && nano data/todo-prompt.md
```

Claude chỉ được chạy các lệnh trong [`scripts/cc`](scripts/cc), chỉ đọc được thư mục `data` và `tmp/claude`.

Lời dặn này viết lại cho mọi người dùng chung từ bản chủ dự án đang chạy. Bản viết lại chưa chạy với dữ liệu thật, vài ngày đầu nên soát kết quả.

### Tuỳ chỉnh bảng việc

Tạo tệp `data/todo-config.json`, mục nào không cần thì bỏ:

```json
{
  "nguoiQuanTrong": ["Trần Văn Bình"],
  "boQuaHoiThoai": ["Nhóm tán gẫu"],
  "guiBangTelegram": true,
  "nhanTinThang": true
}
```

- `nguoiQuanTrong`: việc của những người này luôn lên đầu bảng.
- `boQuaHoiThoai`: đúng tên cuộc trò chuyện mà bạn không muốn đưa cho Claude đọc.
- `guiBangTelegram`: `false` thì bot không tự gửi bảng việc lên Telegram, chỉ dùng Google Sheet.
- `nhanTinThang`: `false` thì nhắn thẳng cho bot không còn thành việc mới, muốn thêm việc phải gõ `/todo` hoặc `/them`.
- `tuKhoaThanhToan`, `tuKhoaMuaHang`: thay danh sách từ khoá dùng để xếp nhóm thanh toán và mua hàng.

### Bảng việc trên Google Sheet

Làm theo phần đầu tệp [`scripts/google-sheet-apps-script.gs`](scripts/google-sheet-apps-script.gs): dán vào Apps Script của một Sheet mới, đặt mã bí mật, triển khai thành ứng dụng web, rồi điền `TODO_SHEET_URL` và `TODO_SHEET_SECRET` vào `.env` và khởi động lại bot.

### Chép tin thoại ra chữ

Dùng [whisper.cpp](https://github.com/ggml-org/whisper.cpp), mô hình khoảng 570 MB:

```bash
sudo apt-get install -y cmake g++
git clone --depth 1 https://github.com/ggml-org/whisper.cpp ~/whisper.cpp && cd ~/whisper.cpp
cmake -B build -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release && cmake --build build -j2 --target whisper-cli
bash models/download-ggml-model.sh large-v3-turbo-q5_0
bash models/download-vad-model.sh silero-v5.1.2
mkdir -p ~/zalo-tg/tools/whisper/bin && cp build/bin/whisper-cli ~/zalo-tg/tools/whisper/bin/
mv models/ggml-large-v3-turbo-q5_0.bin models/ggml-silero-v5.1.2.bin ~/zalo-tg/tools/whisper/
```

App Một mối dùng chung bộ này, không phải cài hai lần.

### Sao lưu

`python3 scripts/sao-luu.py` gói tin nhắn và cấu hình việc rồi gửi vào kênh riêng đã tạo ở mục File lon. **Gói này không mã hoá**, ai vào được kênh đó đều đọc được. Thêm `--khong-gui` thì chỉ lưu ở `~/backup`.

## Cập nhật

```bash
cd ~/zalo-tg && git pull && npm ci && npm run build && sudo systemctl restart zalo-tg
```

## Hay gặp

| Hiện tượng | Cách xử lý |
|---|---|
| Bot không tạo chủ đề | Nhóm chưa bật Chủ đề, hoặc bot chưa có quyền quản lý chủ đề |
| `409 Conflict` trong nhật ký | Có hai bot chạy cùng một mã. Tắt bớt một |
| Zalo cứ bị thoát | Đang mở Zalo Web ở nơi khác bằng cùng nick |
| Tin thoại từ Telegram không sang Zalo | Chưa cài `ffmpeg` |
| Tệp lớn báo không gửi được | Làm mục File lon |

## Sửa mã

```bash
npm run check     # kiểu dữ liệu, lint, bài thử
```

Tài liệu kỹ thuật của bản gốc: [tiếng Việt](docs/README.goc.vi.md), [tiếng Anh](docs/README.goc.en.md). Báo lỗi ở [Issues](https://github.com/pvl2k3/zalo-tg/issues), **đừng dán nhật ký còn tên người, số điện thoại, tin nhắn hay mã bí mật.**

## Giấy phép

[MIT](LICENSE). Dự án gốc của [williamcachamwri](https://github.com/williamcachamwri/zalo-tg) và những người đóng góp. Thư viện Zalo: [zca-js](https://github.com/RFS-ADRENO/zca-js) (MIT). Dự án không liên quan tới Zalo, VNG, Telegram hay Anthropic.
