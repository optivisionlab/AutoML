# HAutoML

**HAutoML** là nền tảng **Automated Machine Learning (AutoML)** mã nguồn mở do [OptiVisionLab](https://optivisionlab.fit-haui.edu.vn/) (Trường Công nghệ Thông tin và Truyền thông, Đại học Công nghiệp Hà Nội) phát triển. Nền tảng tự động hóa toàn bộ quy trình xây dựng mô hình học máy — từ tiền xử lý dữ liệu, lựa chọn thuật toán, tối ưu siêu tham số đến triển khai API dự đoán và xuất mã nguồn đóng gói — giúp người dùng tạo ra mô hình chất lượng cao mà không cần tự viết pipeline thủ công.

## Tầm nhìn

HAutoML được thiết kế để **dân chủ hóa học máy** — giúp bất cứ ai (dù là sinh viên, nhân viên kinh doanh, hoặc chuyên gia) có thể xây dựng các mô hình học máy hiệu quả mà không cần phải thành thạo các chi tiết kỹ thuật phức tạp.

---

## Điểm nổi bật của nền tảng

| Nhóm tính năng | Khả năng hỗ trợ |
|---|---|
| **Chế độ chạy thử độc lập (Toolkit)** | Khởi chạy ngay giao diện thử nghiệm (Gradio) để trải nghiệm quy trình tiền xử lý và huấn luyện trên các bộ dữ liệu mẫu mà **không cần** cài đặt cơ sở dữ liệu hay dịch vụ nền. |
| **Tiền xử lý & Kiểm định thông minh** | Tự động nhận diện kiểu dữ liệu (số, phân loại, văn bản), xử lý giá trị thiếu, mã hóa và chuẩn hóa khép kín nhằm tránh rò rỉ dữ liệu; tự động chọn chiến lược kiểm định chéo phù hợp với quy mô dữ liệu. |
| **5 thuật toán tối ưu siêu tham số** | Hỗ trợ Grid Search, Random Search, Bayesian Optimization, Genetic Algorithm và TPE, tích hợp cơ chế dừng sớm và cắt tỉa các cấu hình kém hiệu quả. |
| **Huấn luyện & Suy luận phân tán** | Sử dụng **Ray** để huấn luyện song song nhiều mô hình cùng lúc và lưu giữ mô hình trên bộ nhớ nhằm phản hồi API dự đoán với độ trễ thấp. |
| **Theo dõi tiến độ trực quan** | Cập nhật tiến trình huấn luyện theo từng giai đoạn, lưu lại lịch sử các lần thử nghiệm và đẩy thông báo thời gian thực tới giao diện web. |
| **Triển khai & Xuất đa định dạng** | Hỗ trợ dự đoán trực tiếp qua API hoặc tải lên tệp CSV/Excel, đồng thời cho phép xuất **Jupyter Notebook (`.ipynb`)**, **gói Docker microservice (`.zip`)** hoặc tệp mô hình **`.pkl`**. |
| **Kết nối 12 hệ quản trị CSDL** | Cho phép kết nối, xem trước bảng và nhập dữ liệu trực tiếp từ PostgreSQL, MySQL, SQLite, DuckDB, Snowflake, BigQuery, ClickHouse, MSSQL, Oracle, Trino, Hive và Redshift. |

---

## Bắt đầu nhanh

Chọn chế độ phù hợp với mục tiêu của bạn:

=== "Chạy thử ngay (Toolkit / Demo)"

    Phù hợp để trải nghiệm ngay quy trình AutoML trên máy cá nhân mà **không cần cài đặt cơ sở dữ liệu hay message broker**:

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML/src/backend

    python3 -m venv venv && source venv/bin/activate
    pip install -r requirements.txt -r demo/requirements.txt
    python -m demo.app
    ```

    Mở trình duyệt tại `http://localhost:7860` — bạn có thể nạp dữ liệu mẫu và chạy huấn luyện ngay lập tức.

=== "Toàn hệ thống (Docker)"

    Khởi chạy đầy đủ Backend, hạ tầng và Frontend dưới dạng container:

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML

    # 1. Tạo mạng Docker dùng chung
    docker network create hautoml_net

    # 2. Backend & Hạ tầng (đổi localhost trong .env sang tên dịch vụ: mongo, minio, kafka, mqtt)
    cp src/backend/.env.example src/backend/.env
    docker compose -f src/backend/deploy/docker-compose.yml up -d --build

    # 3. Frontend (cấu hình NEXT_PUBLIC_BASE_API=http://localhost:9999/api/v1 trong apps/web/.env)
    cd src/frontend
    cp apps/web/temp.env apps/web/.env
    docker build -t hautoml-frontend .
    docker run -d --name hautoml_frontend --network hautoml_net --env-file apps/web/.env -p 3000:3000 hautoml-frontend
    ```

=== "Phát triển từ mã nguồn"

    Dùng khi cần chỉnh sửa hoặc gỡ lỗi trực tiếp Backend và Frontend:

    ```bash
    # 1. Hạ tầng phụ trợ
    docker network create hautoml_net
    docker compose -f src/backend/deploy/docker-compose.yml up -d mongo minio kafka mqtt

    # 2. Backend (mở 2 terminal trong src/backend)
    python -m src.main
    python -m src.kafka_consumer

    # 3. Frontend (trong src/frontend)
    npm install && npm run dev
    ```

Xem hướng dẫn chi tiết từng bước (bao gồm dựng cụm Ray và đóng gói container Frontend) tại [Bắt đầu](getting_started.md).

---

## Tổng quan nền tảng

![Tổng quan nền tảng HAutoML](assets/platform-overview.svg)

Xem sơ đồ chi tiết các thành phần và luồng kết nối tại [Kiến trúc hệ thống](architecture.md).

---

## Bản đồ tài liệu

| Mục | Nội dung |
|---|---|
| [Bắt đầu](getting_started.md) | Chế độ Toolkit chạy ngay, dựng container Docker, chạy từ mã nguồn, cụm Ray và kiểm thử. |
| [Kiến trúc](architecture.md) | Sơ đồ tổng quan, vai trò các thành phần, luồng huấn luyện và suy luận phân tán. |
| [Phương pháp khoa học](scientific_approach.md) | Quy trình tiền xử lý dữ liệu, kiểm định chéo 3 bậc và hệ thống chỉ số đánh giá. |
| [Tối ưu siêu tham số](hpo.md) | Chi tiết 5 thuật toán tìm kiếm, cơ chế dừng sớm và cắt tỉa. |
| [Dự báo chuỗi thời gian](time_series.md) | Yêu cầu dữ liệu, cách sinh đặc trưng trễ và quy trình dự báo chuỗi thời gian. |
| [Backend API](backend_api.md) | Tài liệu tham chiếu các nhóm API (`/auth`, `/users`, `/datasets`, `/inference`, `/notifications`) kèm mẫu JSON. |
| [Lịch sử phát hành](releases.md) | Ghi chú các phiên bản đã phát hành và lộ trình phát triển. |
| [Ghi nhận & Giấy phép](citation_license.md) | Thông tin trích dẫn bài báo khoa học (Springer ISINC 2026) và giấy phép CC BY-NC 4.0. |

---

## Trích dẫn

Nếu bạn sử dụng HAutoML trong nghiên cứu hoặc công bố khoa học, vui lòng trích dẫn bài báo chính thức:

```bibtex
@InProceedings{Do2026HAutoML,
  author="Do, Manh Quang and Chu, Thi Anh and Ngo, Cong Binh and Bui, Huy Nam and Nguyen, Thi My Khanh and Nguyen, Thi Minh and Vu, Viet Thang",
  title="HAutoML: Open-Source for Automated Machine Learning",
  booktitle="Proceedings of the Fifth International Conference on Intelligent Systems and Networks",
  year="2026",
  publisher="Springer Nature Singapore",
  pages="415--423",
  isbn="978-981-95-1746-6"
}
```

Xem thêm định dạng trích dẫn phần mềm và điều khoản giấy phép tại [Ghi nhận & Giấy phép](citation_license.md).
