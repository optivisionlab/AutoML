# Dự báo chuỗi thời gian

HAutoML hỗ trợ bài toán dự báo chuỗi thời gian một biến (univariate time series) lấy mẫu đều đặn (ví dụ theo giờ hoặc theo ngày). Để sử dụng, hãy chọn loại bài toán là `time_series` khi tạo tác vụ huấn luyện.

---

## Yêu cầu đối với tập dữ liệu

Để quá trình huấn luyện chuỗi thời gian hoạt động chính xác, dữ liệu đầu vào cần đáp ứng:

- **Có đúng một cột thời gian** trong danh sách cột đầu vào (định dạng ngày giờ chuẩn hoặc chuỗi văn bản có thể phân tích thành ngày giờ).
- **Dữ liệu lấy mẫu đều trên một chuỗi duy nhất**: Hệ thống giữ nguyên tần suất gốc và không tự động nội suy hay điền giá trị bị thiếu ở cột mục tiêu.
- **Cột mục tiêu phải là dữ liệu số**.
- Nếu có thêm các **cột đặc trưng bổ sung** (ngoại sinh), giá trị của các cột này phải có sẵn tại thời điểm cần dự báo trong tương lai.

---

## Tự động sinh đặc trưng theo thời gian

Hệ thống tự động trích xuất các đặc trưng nhân quả từ lịch sử quá khứ của chuỗi (tuyệt đối không dùng thông tin tương lai để tránh rò rỉ dữ liệu):

- **Đặc trưng trễ (Lag)**: Giá trị của chuỗi ở các bước thời gian trước đó.
- **Thống kê trượt (Rolling Mean / Std)**: Giá trị trung bình và độ lệch chuẩn trượt trên cửa sổ quá khứ.

Chu kỳ mùa vụ được suy ra tự động từ khoảng cách thời gian phổ biến nhất giữa các bản ghi:

| Tần suất dữ liệu | Các bước trễ (Lag) | Cửa sổ thống kê trượt |
|---|---|---|
| **Theo ngày** (1 ngày) | `1`, `7` | `7` |
| **Theo giờ** (1 giờ) | `1`, `24` | `24` |
| **Tần suất khác** | `1` | Không áp dụng |

---

## Mô hình và cách đánh giá

- **Mô hình ứng viên**: Hệ thống thử nghiệm các mô hình hồi quy phù hợp cho chuỗi thời gian (`Ridge`, `RandomForestRegressor`, `GradientBoostingRegressor`).
- **Chỉ số đánh giá**: Hỗ trợ `mse`, `mae`, `rmse` (mặc định) và `r2`.
- **Kiểm định chéo**: Sử dụng phương pháp chia cửa sổ mở rộng theo đúng trục thời gian (3 fold với dữ liệu dưới 200 dòng, 5 fold với dữ liệu từ 200 dòng trở lên), đảm bảo tập kiểm tra luôn nằm sau tập huấn luyện.

---

## Cách gửi yêu cầu dự đoán { #du-doan }

Sau khi huấn luyện, mô hình được lưu kèm phần đuôi lịch sử của chuỗi dữ liệu. Khi gọi API dự đoán, bạn chỉ cần gửi lên các **mốc thời gian tương lai** cần dự báo (kèm các cột ngoại sinh nếu có):

```json
{
  "data": [
    { "date": "2026-05-01" },
    { "date": "2026-05-02" }
  ]
}
```

Hệ thống thực hiện dự báo **đệ quy**: kết quả dự báo ở bước trước sẽ được dùng làm dữ liệu lịch sử để tính toán cho bước tiếp theo.

!!! warning "Lưu ý khi dự báo tương lai"
    - Các mốc thời gian gửi lên phải nằm sau mốc cuối cùng của dữ liệu huấn luyện và khớp với bội số của tần suất lấy mẫu.
    - Hệ thống giới hạn dự báo tối đa **365 bước** kể từ mốc cuối cùng của dữ liệu huấn luyện.
    - Do dự báo theo cơ chế đệ quy, sai số có thể tích lũy dần nếu dự báo quá xa trong tương lai.
