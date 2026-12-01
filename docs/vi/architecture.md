# Kiến trúc hệ thống

HAutoML được xây dựng theo kiến trúc **microservices hướng sự kiện**, tách biệt rõ giữa tầng giao diện người dùng, tầng điều phối API, hàng đợi tác vụ bất đồng bộ và cụm tính toán phân tán. Cách thiết kế này giúp hệ thống xử lý nhiều tác vụ huấn luyện nặng đồng thời mà không làm nghẽn trải nghiệm trên giao diện web.

---

## Sơ đồ tổng quan

![Kiến trúc tổng quan hệ thống HAutoML](assets/system-architecture.svg)

| Thành phần | Công nghệ | Vai trò |
|---|---|---|
| **Frontend Web** | Next.js, React, TypeScript, Tailwind CSS | Giao diện web để quản lý dữ liệu, cấu hình huấn luyện, theo dõi tiến độ và thử nghiệm dự đoán. |
| **Toolkit / Demo UI** | Gradio | Giao diện thử nghiệm độc lập, cho phép chạy thẳng lõi AutoML mà không cần thiết lập hạ tầng phụ trợ. |
| **Backend API** | FastAPI, Uvicorn | Cổng giao tiếp REST API, xử lý xác thực, quản lý dữ liệu và điều phối yêu cầu dự đoán. |
| **Training Consumer** | Python, Kafka Consumer | Tiến trình nền tiếp nhận yêu cầu huấn luyện từ hàng đợi, điều phối tiền xử lý và chạy pipeline AutoML. |
| **Ray Cluster** | Ray | Cụm tính toán phân tán đảm nhiệm huấn luyện song song các mô hình và lưu giữ mô hình trên RAM để suy luận nhanh. |
| **MongoDB** | MongoDB | Lưu trữ thông tin tài khoản, siêu dữ liệu tập dữ liệu, trạng thái công việc và thông báo. |
| **MinIO** | MinIO (S3-compatible) | Lưu trữ các tập dữ liệu dạng Parquet và tệp mô hình đã đóng gói. |
| **Backblaze B2** | Backblaze B2 | Lưu trữ ảnh đại diện người dùng và ảnh thu nhỏ của tập dữ liệu. |
| **Apache Kafka** | Apache Kafka | Hàng đợi thông điệp bất đồng bộ cho tác vụ huấn luyện và lệnh hủy tác vụ. |
| **Mosquitto MQTT** | Eclipse Mosquitto | Đẩy thông báo trạng thái huấn luyện theo thời gian thực tới trình duyệt người dùng. |

---

## Cấu trúc mã nguồn

=== "Backend"

    ![Cấu trúc thư mục Backend](assets/AutoML-Directory-Structure.png)

    Backend được tổ chức theo mô hình phân lớp rõ ràng cho từng nhóm nghiệp vụ (tiếp nhận request → xử lý logic → truy xuất dữ liệu), gồm các khối chính:

    - **Cổng API & Tiến trình nền**: Tách biệt giữa máy chủ FastAPI phục vụ tương tác tức thời và tiến trình Consumer xử lý các tác vụ huấn luyện kéo dài.
    - **Bộ kết nối CSDL ngoài (`adapters`)**: Cung cấp giao diện thống nhất để kiểm tra kết nối, xem trước bảng và nhập dữ liệu từ 12 hệ quản trị CSDL (PostgreSQL, MySQL, SQLite, DuckDB, Snowflake, BigQuery, ClickHouse, MSSQL, Oracle, Trino, Hive, Redshift).
    - **Các module nghiệp vụ**: Bao gồm xác thực & người dùng, quản lý tập dữ liệu, tiền xử lý, tối ưu siêu tham số, danh mục mô hình, điều phối huấn luyện, suy luận và thông báo.

=== "Frontend"

    ![Cấu trúc thư mục Frontend](assets/Frontend-Directory-Structure.png)

    Frontend được tổ chức theo kiến trúc **Monorepo (npm workspaces)**:

    - **Ứng dụng web (`apps/web`)**: Xây dựng bằng Next.js (App Router), chia rõ phần cấu hình lõi (`core/`), các module tính năng (`features/`), thành phần giao diện dùng chung (`shared/`) và đa ngôn ngữ (`messages/`).
    - **Các gói dùng chung (`packages/`)**: Tách riêng tầng gọi API (`api`), mô hình nghiệp vụ (`domain`), thư viện giao diện (`ui`), tài nguyên (`assets`) và cấu hình chung (`config`) để dễ bảo trì và tái sử dụng.

---

## Luồng huấn luyện & Theo dõi tiến độ

![Pipeline huấn luyện AutoML](assets/training-pipeline.svg)

Quá trình huấn luyện một mô hình trong HAutoML diễn ra bất đồng bộ qua các bước sau:

1. **Tiếp nhận yêu cầu**: Khi người dùng tạo một tác vụ huấn luyện từ giao diện hoặc API, hệ thống ghi nhận trạng thái ban đầu vào cơ sở dữ liệu và đưa yêu cầu vào hàng đợi Kafka.
2. **Chuẩn bị dữ liệu**: Tiến trình nền lấy yêu cầu từ hàng đợi, tải dữ liệu từ kho lưu trữ, tự động tách tập kiểm tra độc lập (nếu dữ liệu đủ lớn) và thực hiện tiền xử lý khép kín.
3. **Huấn luyện song song trên Ray**: Mỗi mô hình ứng viên được phân phối lên cụm Ray để tối ưu siêu tham số độc lập. Mọi tổ hợp tham số đã thử đều được ghi lại để người dùng có thể xem chi tiết sau khi hoàn tất.
4. **Chọn mô hình & Đóng gói**: Hệ thống tổng hợp kết quả, chọn mô hình đạt điểm cao nhất theo chỉ số mục tiêu, đóng gói mô hình kèm bộ tiền xử lý rồi lưu lên kho lưu trữ và gửi thông báo hoàn tất.

Trong suốt quá trình chạy, tiến độ từng giai đoạn được cập nhật liên tục để giao diện hiển thị trực quan. Nếu cần dừng sớm, người dùng có thể gửi yêu cầu hủy tác vụ bất kỳ lúc nào.

---

## Suy luận phân tán

Khi người dùng kích hoạt một mô hình để triển khai API dự đoán, cụm Ray sẽ nạp mô hình đó lên bộ nhớ (RAM) của worker ngay từ lần gọi đầu tiên. Nhờ giữ sẵn mô hình và bộ tiền xử lý trên bộ nhớ, các yêu cầu dự đoán tiếp theo được xử lý gần như tức thời mà không phải đọc lại tệp từ kho lưu trữ. Hệ thống cũng hỗ trợ tự động giải phóng bộ nhớ nếu mô hình không có lượt gọi nào trong thời gian dài.

---

## Thông báo thời gian thực { #thong-bao-realtime-mqtt }

Mỗi khi trạng thái công việc thay đổi (bắt đầu, hoàn thành hoặc gặp lỗi), hệ thống vừa lưu thông báo vào cơ sở dữ liệu để xem lại lịch sử, vừa đẩy tin nhắn tức thời qua MQTT tới đúng phiên làm việc của người dùng trên trình duyệt.

---

## Xác thực và phân quyền

- **Phiên đăng nhập an toàn**: Sử dụng JWT kết hợp access token ngắn hạn và refresh token lưu trong cookie `HttpOnly`.
- **Đăng nhập & Khôi phục**: Hỗ trợ đăng nhập bằng Google OAuth2, xác thực email qua liên kết hoặc mã OTP, và đặt lại mật khẩu bằng OTP.
- **Phân quyền**: Hệ thống chia hai vai trò **Người dùng (`user`)** và **Quản trị viên (`admin`)**. Người dùng có thể thao tác trên dữ liệu, mô hình của mình và sử dụng các tập dữ liệu công khai trong hệ thống; quản trị viên có quyền quản lý người dùng, dữ liệu và tác vụ toàn hệ thống.

---

## Tính năng sắp ra mắt

1. **Chia sẻ tập dữ liệu công khai (Public Dataset)**: Cho phép người dùng chủ động thiết lập quyền truy cập cho dữ liệu tải lên — giữ ở chế độ riêng tư theo mặc định hoặc công khai để cộng đồng người dùng trên hệ thống cùng khai thác, bên cạnh kho dữ liệu mẫu có sẵn.
2. **Explainable AI (xAI)**: Tích hợp các công cụ giải thích mô hình (như mức độ quan trọng của đặc trưng, phân tích đóng góp từng dự đoán) giúp người dùng hiểu rõ lý do mô hình đưa ra kết quả.
3. **Agent for AutoML**: Trợ lý tác tử thông minh hỗ trợ tương tác bằng ngôn ngữ tự nhiên để phân tích dữ liệu, đề xuất cấu hình huấn luyện, theo dõi kết quả và giải thích mô hình tự động.
