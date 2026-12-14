# Kết quả đo hiệu năng k6 — 2026-12-14

Số đo **thật**, lấy từ các lần chạy ghi trong file này. Thay cho số mock trong
bản CV cũ (185 req/s / 280ms / 0.35%). Kế hoạch: [PLAN.md §3](PLAN.md#3-số-liệu-thật-cho-dòng-4).

**Môi trường:** Juice Shop v17.1.1 trong Docker Desktop (VM 7.6 GiB RAM; chưa
kiểm tra giới hạn CPU của VM), máy laptop i7-1165G7 (4 nhân / 8 luồng). Mỗi lần chạy `npm run app:reset` trước
để DB/tồn kho sạch. **Máy không rảnh hoàn toàn:** CPU host đo được 26-77% trong
lúc chạy dù chỉ có k6 + Juice Shop (VS Code, `dptf_helper`, `parsecd` chạy nền).
Đây là nguyên nhân khả dĩ nhất của độ dao động lớn bên dưới — **chưa được kiểm
chứng** bằng lần chạy trên máy sạch.

Raw JSON/summary nằm ở `perf/k6/results/` (gitignored, chỉ có trên máy này).

---

## 1. Số cho dòng CV — sustained 10 phút

Lần chạy: `purchase-journey.js`, `-e TIER=load -e SUSTAINED=1` (25 VU, ramp
1m → giữ 8m → xuống 1m), bắt đầu 2026-12-14 11:10, 2 luồng song song
(17 VU duyệt + 8 VU mua).

| Chỉ số                | Giá trị                  |
| --------------------- | ------------------------ |
| Tổng request          | 12 148                   |
| Throughput            | **20.1 req/s**           |
| `http_req_duration`   | avg 126ms, med 44ms, **p95 542ms**, max 2.28s |
| `http_req_failed`     | **0.00%** (0/12 148)     |
| `checks`              | 100% (23 141/23 141)     |
| Iteration hoàn thành  | 5 072                    |
| p95 luồng mua (`flow:buy`) | 616ms               |
| p95 Checkout          | 821ms                    |

**k6 exit 99:** 2 threshold vượt — `Catalog` p95 542ms và `AddToBasket` p95
527ms, cùng ngưỡng 500ms. Giá trị chỉ vượt ngưỡng ~5-8%, trong khi p95 từng phút
dao động rất rộng (bảng dưới), nên đây là nhiễu môi trường chứ không phải
regression. Threshold **chưa được chỉnh** (xem §5).

**Lý giải:**

- **Fail 0.00%:** không có request nào lỗi, mọi check nội dung đều đạt — kể cả
  dưới tải, app không trả sai dữ liệu. Không có lỗi hết hàng: `setup()` chỉ chọn
  sản phẩm tồn kho ≥ 50 (`MIN_STOCK`).
- **p95 542ms, nhưng median chỉ 44ms:** phân phối lệch đuôi mạnh. Phần lớn
  request nhanh, một số ít rất chậm (max 2.28s). Đuôi này là dấu hiệu xếp hàng
  chờ CPU (xem dưới), không phải mọi request đều chậm.
- **Throughput 20.1 req/s do think time quyết định:** mỗi iteration có
  `sleep(THINK_TIME)` (= 1 giây) giữa các bước, nên 25 VU chỉ sinh ~20 req/s dù app còn chạy được.
  Con số này **không phải giới hạn của app** — nó là tải mà kịch bản tạo ra.

### p95 theo từng phút (từ file JSON thô)

| Phút | req/s | p50 (ms) | p95 (ms) | max (ms) |
| ---- | ----- | -------- | -------- | -------- |
| 0    | 13.0  | 24       | 86       | 264      |
| 1    | 22.6  | 54       | 332      | 1228     |
| 2    | 24.1  | 29       | 99       | 254      |
| 3    | 20.4  | 38       | 1237     | 2287     |
| 4    | 20.8  | 70       | 1049     | 1837     |
| 5    | 23.1  | 35       | 342      | 763      |
| 6    | 21.7  | 73       | 590      | 1284     |
| 7    | 23.2  | 41       | 276      | 671      |
| 8    | 20.6  | 124      | 669      | 1105     |
| 9    | 13.0  | 68       | 529      | 1415     |

(Phút 0 và 9 thấp vì là ramp-up/ramp-down.) Throughput giữ 20-24 req/s ổn định
suốt 8 phút giữ tải, còn p95 nhảy từ 99ms lên 1237ms giữa các phút kế nhau —
**không có xu hướng tăng dần** (không phải memory leak/rò rỉ), mà là dao động.

### Docker stats trong lúc chạy (mẫu mỗi 15 giây)

CPU container `juice-shop` (37 mẫu): từ 6.9% đến 103.8%, trung vị 49%, nửa giữa
43-59%. RAM 135-266 MiB, không tăng liên tục. Container **không bão hoà đều ở
100%** ở mốc 25 VU (chỉ chạm ~100% ở mẫu đầu lúc khởi động). Điều này **không**
chứng minh được nguyên nhân của các đỉnh p95 — CPU thấp mà p95 vẫn nhảy cho thấy
phần chậm có thể đến từ ngoài container (host nhiễu), nhưng chưa đo tách riêng.

---

## 2. Mốc load 25 VU — 1 phút/lần, ≥ 3 lần/scenario

Mỗi lần reset app trước khi chạy. `Lần ✗` = lần hỏng, **không dùng** để lấy số.

| Scenario          | Lần | req/s | p95 (ms) | fail  | Ghi chú                          |
| ----------------- | --- | ----- | -------- | ----- | -------------------------------- |
| browse-products   | 1   | 26.1  | 136.6    | 0%    |                                  |
| browse-products   | 2 ✗ | 20.7  | 9.9      | 94.4% | Lỗi chưa rõ nguyên nhân, xem dưới |
| browse-products   | 3   | 20.8  | 966.2    | 0%    |                                  |
| browse-products   | +   | 25.4  | 240.9    | 0%    | Chạy bù thay lần 2, status 1828/1828 đều 200 |
| auth-flow         | 1   | 25.9  | 521.8    | 0%    |                                  |
| auth-flow         | 2   | 26.2  | 350.7    | 0%    |                                  |
| auth-flow         | 3   | 28.2  | 85.8     | 0%    |                                  |
| purchase-journey  | 1   | 19.2  | 361.3    | 0%    |                                  |
| purchase-journey  | 2   | 18.9  | 401.9    | 0%    | exit 99 (vượt threshold)         |
| purchase-journey  | 3   | 20.2  | 174.8    | 0%    |                                  |

Exit code k6 (từ `run-load.log`): browse lần 1 = 0, lần 2 = 99, lần 3 = 99;
auth-flow cả 3 lần = 0; purchase-journey lần 1 và 3 = 0, lần 2 = 99. Lần chạy bù
(probe) browse cũng exit 99 vì p95 vượt ngưỡng 200ms. Tức **4/10 lần chạy ở mốc load
có ít nhất 1 threshold vượt** (9 lần chính + 1 lần chạy bù, tính cả lần hỏng).

**Điểm rút ra:**

1. **Throughput ổn định, p95 thì không.** req/s lệch ≤ ~26% giữa các lần của
   cùng scenario, trong khi p95 lệch 6× (auth-flow) tới 7× (browse, 137 → 966ms).
   Đúng nguyên tắc "chạy ≥ 3 lần mới lấy số": một lần chạy đơn lẻ sẽ cho kết luận
   hoàn toàn khác nhau tuỳ lần.
2. **Số hôm nay tệ hơn số đo trước đó** (browse 25 VU: p95 71.9ms ở lần đo đầu
   tiên trong PLAN §2, nay 137-966ms). Cùng mốc tải, chỉ khác môi trường (Docker
   Desktop vừa khởi động, host có tiến trình nền). Lưu ý: script đã được refactor
   (`loadStages`) giữa hai lần đo, nên chưa loại trừ hẳn khả năng khác biệt đến
   từ code — nhưng `k6 inspect` xác nhận stages mặc định không đổi (15s/45s/10s).
   Củng cố giả thuyết nhiễu từ máy, nhưng chưa chứng minh được.
3. **Lần browse #2 hỏng — chưa giải thích được.** 94.4% request fail với p95
   9.9ms (lỗi nhanh, không phải timeout). Chạy lại ngay sau đó với JSON output
   thì 1828/1828 request trả 200, **không tái hiện**. Lần #2 chạy không kèm
   `--out json` nên không có status code. Nghi container chưa ổn định sau
   `app:reset` nhưng **chưa xác nhận**. Nếu lỗi này tái diễn trong CI thì phải
   điều tra trước khi tin số liệu.

---

## 3. Mốc stress 100 VU — browse-products, 3 lần

| Lần | req/s | p95 (ms) | median (ms) | fail | CPU container (6 mẫu giữa) | Threshold vượt (p95 < 3000ms)     |
| --- | ----- | -------- | ----------- | ---- | -------------------------- | ------------------------------------ |
| 1   | 37.8  | 3953     | 1118        | 0%   | 107-133%                   | Catalog 4.42s, ProductDetail 4.14s   |
| 2   | 46.2  | 2471     | 895         | 0%   | 113-120%                   | Catalog 3.16s                        |
| 3   | 40.1  | 2910     | 1174        | 0%   | 114-128%                   | Catalog 3.24s                        |

(Threshold stress tính theo từng endpoint, nên p95 tổng 2471ms vẫn có endpoint
vượt 3000ms. Bỏ mẫu docker đầu/cuối vì rơi vào lúc ramp.)

**Lý giải:**

- **Bão hoà CPU, chưa vỡ.** Ở 100 VU container ở mức ~115-130% CPU liên tục
  (so với 7-103% ở 25 VU), p95 2.5-4s, nhưng **fail vẫn 0%** và mọi check đạt.
  Hệ thống xếp hàng chờ CPU chứ không từ chối request. Khớp
  [LEARNING.md Case 5](LEARNING.md#case-5-liên-hệ-trực-tiếp--juice-shop-local-bão-hoà-cpu-đơn-luồng).
- **Throughput không tăng tuyến tính theo VU:** 25 → 100 VU (×4) chỉ tăng req/s
  từ ~20-26 lên ~38-46 (×1.8). Nhưng **không tụt** — chưa có dấu hiệu quá tải
  làm giảm thông lượng ([Case 2](LEARNING.md#case-2--càng-nhiều-vu-throughput-càng-giảm-không-phải-tăng-chậm-dần-mà-tụt-hẳn)).
- **Exit 99 cả 3 lần**, đều do `Catalog` vượt 3000ms (bảng trên). Ngưỡng 3000ms
  được đặt cố ý để stress "vỡ" ở đây — exit 99 ở tier này là kết quả mong đợi,
  không phải lỗi.

### So với baseline

Baseline 5 VU (PLAN §2, đo ở phiên trước, p95 29-54ms, **chưa đo lại hôm nay**).
Ở 25 VU hôm nay p95 137-966ms → chậm đi **~3-33×** (137/54 đến 966/29); ở
100 VU p95 2.5-4.0s → chậm đi **~46-136×**. Khoảng rất rộng vì cả baseline lẫn
25 VU đều dao động mạnh giữa các lần chạy; không nên trích hệ số nhân cụ thể.
Nguyên nhân khả dĩ ở 100 VU: Node.js đơn luồng, CPU container là nút cổ chai
(có số `docker stats` đỡ lưng); ở 25 VU thì chưa tách được nguyên nhân.

---

## 4. Câu trả lời cho 3 câu hay bị hỏi

1. **Vì sao p95 là con số đó, nghẽn ở đâu?** Ở 100 VU, nghẽn ở CPU của
   container Juice Shop (`docker stats` ~115-130% liên tục, app Node.js đơn
   luồng). Ở 25 VU, **không** bão hoà đều, và p95 dao động 6-7× giữa các lần chạy
   giống hệt nhau — tôi chưa tách được phần do app và phần do máy host bị nhiễu.
   Vì vậy số p95 ở 25 VU nên đọc là "vài trăm ms, dao động mạnh", không phải
   một con số chính xác.
2. **Fail rate đến từ lỗi gì?** 0.00% ở lần 10 phút và ở các lần hợp lệ. Lần
   duy nhất có lỗi (browse #2, 94%) là sự cố môi trường chưa rõ nguyên nhân, đã
   loại khỏi số liệu và ghi rõ ở trên.
3. **Vì sao chọn 25 VU và 100 VU?** Đây là mốc Load (20-30 VU) và Stress (100+)
   đã định nghĩa ở [TEST-DESIGN.md §3](TEST-DESIGN.md#3-mức-tải-mục-tiêu-cho-từng-loại-test-bước-2),
   ước lượng theo khả năng máy Docker local chứ không từ lưu lượng production
   thật. Số đo xác nhận chúng khác hẳn nhau: 25 VU CPU container chưa bão hoà đều
   và fail 0%; 100 VU CPU ~115-130% liên tục, p95 ~2.5-4s.

---

## 5. Còn tồn đọng

- **Threshold chưa chỉnh (PLAN 3.14).** Lần 10 phút vượt ngưỡng 500ms ở 2 chỗ
  vì máy nhiễu. Không hạ/nới ngưỡng dựa trên máy này; chốt ngưỡng sau khi có
  baseline trên runner GitHub (PLAN 4.6).
- **Chưa tái hiện lỗi browse #2.** Cần nguyên nhân trước khi đưa k6 vào CI.
- **Nên đo lại trên máy sạch** (đóng VS Code và tiến trình nền) để xem p95 ở 25
  VU có ổn định hơn không. Nếu ổn định → số hôm nay là nhiễu môi trường; nếu
  vẫn dao động → là đặc tính của app.
- Các lần 1 phút ở §2 và stress ở §3 chỉ cho `browse-products`; auth-flow và
  purchase-journey chưa chạy stress (chỉ browse đại diện cho mốc 100 VU).
