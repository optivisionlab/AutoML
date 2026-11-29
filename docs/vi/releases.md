# Lịch sử phát hành (Releases)

Trang này tổng hợp các phiên bản đã phát hành của **HAutoML**, cùng các tính năng, cải tiến và bản vá chính.

---

## v2.2.0 (11 Tháng 4, 2026) — Distributed Computing

**Phiên bản chính: Xử lý phân tán nâng cao và tối ưu hóa hiệu suất**

### Tính năng chính

#### Tính toán phân tán
- **MapReduce Optimization**: Kiến trúc xử lý phân tán nâng cao trên nhiều máy.
- **Data Parallelization**: Song song hóa huấn luyện theo từng mô hình ứng viên.
- **Smart Scheduling**: Thuật toán lập lịch dựa trên Locality, Capacity và Cost, kết hợp thông tin băng thông mạng.
- **Fault Tolerance & Timeout**: Tự động thử lại tác vụ khi gặp sự cố và giám sát giới hạn thời gian.

#### Cải tiến Backend
- **Account Classification**: Phân loại tài khoản đăng ký trực tiếp và tài khoản bên thứ ba.
- **Enhanced Authentication**: Cải tiến quy trình xác thực và phân quyền.

#### Cải tiến Frontend
- **Training Configuration UI**: Giao diện cấu hình huấn luyện kèm gợi ý đặc trưng theo loại bài toán.
- **Performance Optimization**: Giảm thời gian chờ đợi và cải thiện tốc độ phản hồi trên giao diện.
- **Marketplace Interface**: Bổ sung giao diện marketplace mới.

#### Tài liệu
- Cải tiến nội dung và cấu trúc bộ tài liệu hướng dẫn.

### Nhóm phát triển
- **Backend**: @VanAnh-13, @xuanndong
- **Frontend**: @vanhdz74
- **PM**: @DoManhQuang

### Tải về
- **GitHub**: [v2.2.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v2.2.0)

---

## v2.1.0 (05 Tháng 12, 2025) — Optima Search

**Cập nhật thuật toán tìm kiếm siêu tham số nâng cao**

### Tính năng chính
- **Tối ưu siêu tham số nâng cao**: Bổ sung Genetic Algorithm (GA) và Bayesian Optimization (BO).
- Cập nhật cơ chế quản lý các worker phân tán.
- Bổ sung tiền xử lý cơ bản cho dữ liệu văn bản.
- Cập nhật giao diện người dùng, Dockerfile và Docker Compose.

### Bản vá (Hotfixes)
- Khắc phục lỗi không thể khởi tạo huấn luyện từ trang quản lý mô hình.

### Nhóm phát triển
- **Backend**: @VanAnh-13, @xuanndong
- **Frontend**: @vanhdz74
- **PM**: @DoManhQuang

### Tải về
- **GitHub**: [v2.1.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v2.1.0)

---

## v2.0.0 (19 Tháng 10, 2025) — MapReduce 1.0

**Phiên bản được công bố tại hội nghị ISINC 2026**

### Tính năng chính
- **Kiến trúc MapReduce 1.0**: Xây dựng nền tảng xử lý phân tán cho huấn luyện mô hình.
- **MinIO Object Storage**: Lưu trữ tập dữ liệu và mô hình AI trên kho lưu trữ chuẩn S3.
- **Async API**: Chuyển đổi các API sang xử lý bất đồng bộ.
- **Admin Frontend**: Bổ sung phân trang cho màn hình quản trị.

### Bản vá & Tối ưu
- Xử lý giá trị `NULL` trong quá trình huấn luyện.
- Tối ưu truy vấn dữ liệu trong luồng huấn luyện.

### Nhóm phát triển
- **Backend**: @xuanndong
- **Frontend**: @vanhdz74
- **PM**: @DoManhQuang

### Tài liệu & Tải về
- **GitHub**: [v2.0.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v2.0.0)
- **Bài báo**: [ISINC 2026 Proceedings](https://doi.org/10.1007/978-981-95-1746-6_46)

---

## v1.1.2 (21 Tháng 6, 2025) — UI Update

**Cải tiến giao diện & bảo mật**

### Tính năng
- Bổ sung phân trang (pagination) và thanh tiến độ (progress bar) trên Frontend.
- Bổ sung thông tin giới thiệu phòng thí nghiệm.
- Chuẩn hóa Docker để triển khai nhanh trên `localhost` với Docker Compose.

### Bảo mật & Bản vá
- **Security Hotfix**: Ngăn chặn lỗ hổng leo thang quyền `admin` qua API đăng ký tài khoản.
- Chuẩn hóa lại luồng đăng ký người dùng.

### Nhóm phát triển
- **Security**: @l3eol3eo
- **Frontend**: @nguyenkhanh0310
- **Hotfix**: @BuiHuyNam
- **PM**: @DoManhQuang

### Tải về
- **GitHub**: [v1.1.2 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.1.2)

---

## v1.1.1 (07 Tháng 6, 2025) — Quick Hotfix

**Khắc phục nhanh vấn đề kết nối Kafka**

### Bản vá
- Sửa lỗi gọi API đẩy tác vụ vào Kafka.
- Cập nhật Dockerfile và Docker Compose mới.

### Nhóm phát triển
- **Hotfix**: @DoManhQuang

### Tải về
- **GitHub**: [v1.1.1 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.1.1)

---

## v1.1.0 (03 Tháng 6, 2025) — Big Update

**Bổ sung khả năng triển khai và suy luận mô hình**

### Tính năng chính
- **Model Deployment & Inference API**: Cho phép kích hoạt, vô hiệu hóa và gọi API dự đoán cho người dùng cuối.
- **Docker Compose**: Đóng gói Nano, Toolkit, Kafka và MongoDB.
- **Model Storage**: Lưu trữ mô hình tốt nhất trong cơ sở dữ liệu.
- **Code Refactor**: Tái cấu trúc mã nguồn Frontend, Backend và sửa lỗi.

### Bản vá
- Khắc phục lỗi kết nối giữa HAutoML Toolkit và Kafka.

### Nhóm phát triển
- **Backend**: @BuiHuyNam, @MinhSky17
- **Frontend**: @nguyenkhanh0310
- **Data**: @chuanh1214
- **Automation**: @CongBinh05
- **PM**: @DoManhQuang

### Tải về
- **GitHub**: [v1.1.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.1.0)

---

## v1.0.0 (17 Tháng 5, 2025) — Initial Release

**Phiên bản đầu tiên (Foundation)**

### Các thành phần chính
- **HAutoML Nano**: Giao diện No-Code xây dựng bằng Gradio.
- **HAutoML Toolkits**: Máy chủ API xây dựng bằng FastAPI.
- **HAutoML Pro**: Giao diện web cho người dùng cuối.

### Tính năng
- Huấn luyện No-Code cho dữ liệu dạng bảng.
- Quản lý tài khoản, dữ liệu cá nhân, bộ dữ liệu mẫu, lịch sử huấn luyện và màn hình quản trị.
- Hỗ trợ các mô hình cơ bản: SVM, Decision Tree, Random Forest, k-NN, Logistic Regression, Gaussian Naive Bayes.

### Nhóm phát triển
- **Backend**: @BuiHuyNam, @MinhSky17
- **Frontend**: @nguyenkhanh0310
- **Data**: @chuanh1214
- **Automation**: @CongBinh05
- **PM**: @DoManhQuang
- **Contributor**: @MinhSky17

### Tải về
- **GitHub**: [v1.0.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.0.0)

---

## Định hướng phát triển

### Kế hoạch sắp tới (Planned)
- [ ] Hỗ trợ Deep Learning (TensorFlow, PyTorch)
- [x] Dự báo chuỗi thời gian (xem [Dự báo chuỗi thời gian](time_series.md))
- [ ] Ensemble Methods nâng cao
- [ ] Auto Feature Engineering
- [ ] Công cụ giải thích mô hình (SHAP, LIME)
- [ ] Hỗ trợ tăng tốc GPU
- [ ] Hỗ trợ đa ngôn ngữ
- [ ] Giám sát và ghi log nâng cao

### Đang xem xét (Under consideration)
- Federated Learning
- Reinforcement Learning
- Ứng dụng di động (Mobile app)
- GraphQL API
- Cộng tác thời gian thực
- Công cụ trực quan hóa nâng cao

---

## Chính sách hỗ trợ phiên bản

| Phiên bản | Trạng thái | Kết thúc hỗ trợ |
|---|---|---|
| `v2.2.0` | Latest | Đang hỗ trợ |
| `v2.0.0` | LTS (Long-term Support) | 10/2027 |
| `v1.0.0` | End-of-Life | 10/2024 |

**LTS (Long-term Support)**: Tiếp tục nhận các bản vá bảo mật và sửa lỗi quan trọng.

---

## Hướng dẫn nâng cấp

```bash
# Kéo mã nguồn phiên bản mới nhất
git pull origin main

# Cập nhật thư viện Python (nếu chạy từ mã nguồn)
pip install -r src/backend/requirements.txt

# Dựng lại Docker images (nếu triển khai bằng Docker)
cd src/backend/deploy
docker compose down
docker compose up -d --build
```

Xem chi tiết quy trình cài đặt tại [Bắt đầu](getting_started.md).

---

## Báo cáo lỗi & Đóng góp

- **Báo cáo lỗi**: [GitHub Issues](https://github.com/optivisionlab/AutoML/issues)
- **Đề xuất tính năng**: [GitHub Discussions](https://github.com/optivisionlab/AutoML/discussions)
- **Email**: [optivisionlab@fit-haui.edu.vn](mailto:optivisionlab@fit-haui.edu.vn)
