# Triển khai và hoàn tác bản reliability

Nhánh `integration/reliability` bắt đầu từ `2d5c8b7`. Kế hoạch dưới đây dành cho người phụ trách phát hành sau khi nghiệm thu trên staging có Vercel và Supabase riêng. Staging dùng dữ liệu giả và tài khoản kiểm thử riêng.

## Thứ tự trên staging

1. Ghi lại SHA hiện hành, định nghĩa và quyền của các RPC `game_trial_*`, cấu hình Node và vùng function, các room đang hoạt động và mẫu số liệu theo cùng một cửa sổ. Xác nhận staging khớp cấu hình cần mô phỏng. Lần kiểm tra production ngày 08/12 thấy `game_trial_read_limited` vắng trong danh mục hàm.
2. Đối chiếu các migration đã áp với định nghĩa thực tế. Chạy `20261106_poll_read_efficiency.sql` trước nếu thiếu. Xác nhận `green_trap_trial.prune_expired()` và `public.game_trial_read_limited` đã hiện diện trước khi chạy `20261208_backend_perf_and_reliability.sql`. Bản tháng 12 dùng hàm dọn dữ liệu của bản tháng 11. Đo thời gian backfill bảng `rooms` trên dữ liệu staging có kích thước đại diện.
3. Xác nhận PostgREST thấy chữ ký RPC sau áp migration. Kiểm tra `anon` và `authenticated` thiếu quyền gọi, `service_role` có quyền theo thiết kế, và các bảng nội bộ bật RLS. Đặt `GAME_COMPACT_SNAPSHOTS=0` trong giai đoạn này. Bản mới vẫn đọc được snapshot rút gọn đã có, trong khi tiếp tục ghi snapshot đầy đủ để bản cũ đọc được khi rollback.
4. Chạy 3 tab với bản client cũ và mới, bắt đầu một ván trước khi chuyển phiên bản và chơi tới cuối ván. Kiểm tra receipt trên lần gửi lại khi chuyển phiên bản. Kiểm tra poll giữ đồng hồ trên 304, trả 200 ở deadline và khi trạng thái thay đổi, giữ TTL phòng đang hoạt động và không gia hạn bản ghi cuối ván.
5. Chạy tải đủ 10 lượt với số người và cấu hình Wi-Fi dự kiến cho hai đợt. Theo dõi tỷ lệ HTTP 5xx/429, lỗi RPC thiếu, P95 theo route, invocations, egress, tranh chấp CAS và số phòng/chỗ đã giải phóng. Ghi cả thời gian hoàn tất và số ván thực sự tới `GAME_OVER`. Cửa sổ tải staging và số liệu trích từ production có phạm vi riêng.

## Kích hoạt kho kết quả

`20261209_result_recovery.sql` cài kho kết quả ở trạng thái **tắt**. Chỉ bật trong staging cho bài kiểm thử sau khi đặt lịch chạy `green_trap_trial.purge_ended_games()` và kiểm tra job có chạy khi app yên lặng. Lỗi ghi kho chỉ phát SQLSTATE. Theo dõi lỗi ghi và lỗi purge từ dashboard. Mất mạng trước cuối ván, trở lại sau hai phút, đọc sai bearer, thu hồi phiên, dùng lại mã phòng và hết TTL là các điều kiện nghiệm thu.

TTL **24 giờ** là cấu hình trong bản thử. Quyết định phát hành cần chốt thời gian lưu, biệt danh và vai trò đã công bố trong dữ liệu lưu, quyền quản trị và ngưỡng trễ dọn vật lý. Chỉ những ván được chốt trong khi tính năng bật có bản ghi. Người cần khôi phục phải còn bearer token của phiên chơi. SQL từ chối đọc ngay sau TTL, còn purge xóa vật lý bản ghi và các quyền đi kèm.

## Hoàn tác

1. Với lỗi ảnh hưởng riêng kho kết quả, tắt cờ trong `green_trap_trial.result_recovery_settings`. Lượt xem mới sẽ ngừng và trigger bỏ qua lưu các ván mới. Giữ job purge hoạt động để dọn dữ liệu đã có và theo dõi cho đến hết TTL đã duyệt.
2. Với lỗi ứng dụng, giữ snapshot đầy đủ, chọn lại deployment đã biết tốt và giữ các migration additive trong bước đầu. Bản cũ gọi các chữ ký RPC đã tồn tại. Kiểm tra ván đang chạy bằng hai trình duyệt staging sau khi hoàn tác. Giữ cờ compact tắt trên mọi writer trong thời gian rollback. Nếu trước đó từng bật compact, chờ kết thúc các ván bị ảnh hưởng hoặc chuyển lại từng snapshot sang dạng đầy đủ bằng writer hiểu cả hai dạng trước khi đưa bản cũ trở lại.
3. Nếu lỗi nằm ở SQL tháng 12, hoàn tác trong transaction đã tập dượt trên staging. Khôi phục định nghĩa hàm đọc và commit từ migration tháng 11, rồi vô hiệu đường dùng RPC điều kiện và heartbeat nhẹ sau khi ngừng writer mới. Giữ bản sao metadata trước thay đổi. Xác nhận fallback, chức năng dọn phòng, quyền thực thi và TTL của phòng cũ trước khi mở lại lưu lượng.

Điểm dừng phát hành gồm mất kết quả ngoài cửa sổ đã định, lộ trường riêng tư, hồi sinh phòng kết thúc, lỗi CAS gây mất thao tác, tăng lỗi 5xx/429 trên tải đại diện hoặc suy giảm đáng kể khi dựng giao diện. Người phụ trách phát hành chốt ngưỡng theo kết quả staging và quy mô sử dụng đã xác nhận.
