# Phương pháp khoa học

HAutoML tự động hóa toàn bộ quy trình học máy trên dữ liệu dạng bảng: tiền xử lý dữ liệu, lựa chọn chiến lược kiểm định chéo, tối ưu siêu tham số song song cho nhiều mô hình, chọn mô hình tốt nhất và đóng gói để suy luận.

![Quy trình khoa học AutoML](assets/scientific-pipeline.svg)

---

## 1. Các loại bài toán hỗ trợ

| Loại bài toán | Mô tả | Chỉ số mặc định |
|---|---|---|
| **Phân loại (`classification`)** | Dự đoán nhãn rời rạc (nhị phân hoặc đa lớp) | `accuracy` |
| **Hồi quy (`regression`)** | Dự đoán giá trị số liên tục | `r2` |
| **Chuỗi thời gian (`time_series`)** | Dự báo giá trị tương lai theo chuỗi thời gian | `rmse` |

---

## 2. Tiền xử lý dữ liệu tự động

Hệ thống tự động phân tích từng cột đầu vào để nhận diện kiểu dữ liệu (số, phân loại, văn bản) và áp dụng chuỗi biến đổi phù hợp:

- Các dòng bị thiếu giá trị ở cột mục tiêu được loại bỏ trước khi đưa vào huấn luyện.
- **Dữ liệu dạng bảng thông thường (Phân loại / Hồi quy)**: Tự động điền giá trị thiếu, chuẩn hóa đặc trưng số, mã hóa biến phân loại và trích xuất đặc trưng văn bản trong một quy trình khép kín. Với bài toán hồi quy, giá trị mục tiêu được phân tầng theo phân vị khi chia tập kiểm định để đảm bảo phân bố đồng đều.
- **Dữ liệu chuỗi thời gian**: Toàn bộ bước điền khuyết, chuẩn hóa và mã hóa được đóng gói trực tiếp bên trong từng mô hình và chỉ học trên phần dữ liệu huấn luyện của từng vòng kiểm định, ngăn chặn hoàn toàn tình trạng rò rỉ dữ liệu từ tương lai. Xem chi tiết tại [Dự báo chuỗi thời gian](time_series.md).

---

## 3. Chiến lược kiểm định chéo ba bậc (3-Tier CV) { #3-chien-luoc-kiem-dinh-cheo-ba-bac-3-tier-cv }

Để cân bằng giữa độ tin cậy của kết quả đánh giá và thời gian tính toán, HAutoML tự động chọn chiến lược kiểm định chéo dựa trên số lượng dòng dữ liệu:

=== "Phân loại"

    | Bậc | Quy mô dữ liệu | Chiến lược áp dụng |
    |---|---|---|
    | **Bậc 1** | ≤ 500 dòng | Kiểm định chéo phân tầng lặp lại 5 lần (Repeated Stratified K-Fold) |
    | **Bậc 2** | 501 – 10.000 dòng | Kiểm định chéo phân tầng tiêu chuẩn (Stratified K-Fold) |
    | **Bậc 3** | > 10.000 dòng | Tách riêng 20% làm tập kiểm tra độc lập (Holdout) + Stratified K-Fold trên 80% còn lại |

    Số lượng fold được tự động điều chỉnh (từ 2 đến 5 fold) theo số mẫu của lớp ít nhất để đảm bảo mọi fold đều có đủ đại diện của các nhãn.

=== "Hồi quy"

    | Bậc | Quy mô dữ liệu | Chiến lược áp dụng |
    |---|---|---|
    | **Bậc 1** | ≤ 500 dòng | Kiểm định chéo phân tầng liên tục lặp lại 5 lần |
    | **Bậc 2** | 501 – 10.000 dòng | Kiểm định chéo phân tầng liên tục |
    | **Bậc 3** | > 10.000 dòng | Tách riêng 20% làm tập kiểm tra độc lập (Holdout) + kiểm định chéo phân tầng liên tục |

=== "Chuỗi thời gian"

    | Bậc | Quy mô dữ liệu | Chiến lược áp dụng |
    |---|---|---|
    | **Bậc 1** | < 200 dòng | Chia 3 fold theo cửa sổ mở rộng theo trục thời gian |
    | **Bậc 2** | ≥ 200 dòng | Chia 5 fold theo cửa sổ mở rộng theo trục thời gian |

    Dữ liệu luôn giữ đúng thứ tự thời gian, tuyệt đối không xáo trộn ngẫu nhiên.

!!! note "Vai trò của tập Holdout ở dữ liệu lớn"
    Với tập dữ liệu trên 10.000 dòng, phần Holdout 20% hoàn toàn không tham gia vào quá trình tinh chỉnh siêu tham số mà chỉ dùng để chấm điểm lần cuối, giúp chọn ra mô hình có khả năng tổng quát hóa tốt nhất.

---

## 4. Tối ưu siêu tham số & Huấn luyện phân tán

Mỗi mô hình ứng viên được tối ưu độc lập thông qua một trong năm thuật toán tìm kiếm (mặc định là **TPE**). Khi chạy trên cụm **Ray**, các mô hình được huấn luyện song song trên nhiều tiến trình hoặc nhiều máy để rút ngắn đáng kể thời gian chờ. Xem chi tiết tại [Tối ưu siêu tham số](hpo.md).

---

## 5. Đánh giá và chọn mô hình

| Loại bài toán | Các chỉ số đánh giá |
|---|---|
| **Phân loại** | `accuracy`, `balanced_accuracy`, `precision_macro`, `precision_weighted`, `recall_macro`, `recall_weighted`, `f1_macro`, `f1_weighted` |
| **Hồi quy** | `mse`, `mae`, `mape`, `r2` |
| **Chuỗi thời gian** | `mse`, `mae`, `rmse`, `r2` |

Mô hình đạt điểm tốt nhất theo chỉ số ưu tiên mà người dùng đã chọn sẽ được đề cử làm mô hình chính thức. Điểm của toàn bộ các mô hình còn lại vẫn được lưu giữ để người dùng đối chiếu và so sánh.

---

## 6. Đóng gói và triển khai

Mô hình chiến thắng được đóng gói cùng toàn bộ bộ tiền xử lý để đảm bảo dữ liệu đầu vào lúc dự đoán được biến đổi đồng nhất như lúc huấn luyện. Từ đây, người dùng có thể kích hoạt API dự đoán ngay trên nền tảng hoặc tải về dưới dạng Jupyter Notebook, gói Docker microservice hoặc tệp mô hình độc lập. Xem thêm tại [Tài liệu API](backend_api.md#4-suy-luan-trien-khai-mo-hinh-inference).
