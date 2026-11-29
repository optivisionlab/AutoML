# Tối ưu siêu tham số

HAutoML tích hợp năm thuật toán tối ưu siêu tham số (Hyperparameter Optimization — HPO) để tự động tìm kiếm cấu hình tốt nhất cho từng mô hình. Người dùng có thể lựa chọn thuật toán phù hợp khi cấu hình huấn luyện trên giao diện hoặc qua API.

---

## Các thuật toán hỗ trợ

| Tên lựa chọn | Phương pháp | Đặc điểm |
|---|---|---|
| `grid_search` | **Tìm kiếm lưới (Grid Search)** | Duyệt toàn bộ tổ hợp tham số trong không gian cấu hình; đảm bảo không bỏ sót nhưng tốn thời gian nếu không gian lớn. |
| `random_search` | **Tìm kiếm ngẫu nhiên (Random Search)** | Lấy mẫu ngẫu nhiên một số lượng cấu hình giới hạn (mặc định 20 lần thử); hiệu quả hơn Grid Search khi có nhiều tham số ít ảnh hưởng. |
| `bayesian_search` | **Tối ưu hóa Bayes (Bayesian Optimization)** | Xây dựng mô hình xác suất ước lượng hiệu năng để chọn điểm thử tiếp theo thông minh hơn (mặc định 25 lần đánh giá). |
| `genetic_algorithm` | **Thuật toán di truyền (Genetic Algorithm)** | Mô phỏng tiến hóa quần thể qua chọn lọc, lai ghép và đột biến qua nhiều thế hệ để tìm cấu hình tối ưu. |
| `tpe_search` *(mặc định)* | **TPE (Tree-structured Parzen Estimator)** | Thuật toán tối ưu hiện đại dựa trên Optuna (mặc định tối đa 30 lần thử), cân bằng tốt giữa tốc độ hội tụ và chất lượng mô hình. |

---

## Cơ chế tối ưu thời gian và tài nguyên

Tất cả các thuật toán tìm kiếm đều được tích hợp ba cơ chế bảo vệ nhằm tránh lãng phí tài nguyên:

- **Kiểm soát giới hạn thời gian**: Nếu người dùng đặt thời gian tối đa cho phiên huấn luyện, hệ thống sẽ tự động dừng tìm kiếm khi chạm ngưỡng và trả về cấu hình tốt nhất tính đến thời điểm đó.
- **Dừng sớm (Early Stopping)**: Tự động kết thúc quá trình tìm kiếm nếu điểm số tốt nhất không còn cải thiện đáng kể sau nhiều lần thử liên tiếp.
- **Cắt tỉa (Pruning)**: Sau một số vòng khởi động ban đầu, nếu một tổ hợp tham số cho kết quả quá thấp ngay ở những fold kiểm định đầu tiên, hệ thống sẽ hủy bỏ tổ hợp đó giữa chừng thay vì chạy hết toàn bộ các fold.

---

## Khả năng mở rộng danh sách mô hình

Không gian siêu tham số mặc định cho từng loại bài toán (phân loại, hồi quy, chuỗi thời gian) được khai báo tập trung bằng tệp cấu hình YAML trong thư mục `src/backend/assets/`, giúp quản trị viên dễ dàng điều chỉnh phạm vi tham số hoặc bổ sung mô hình mới khi cần.
