# Tài liệu API Backend

Tài liệu này mô tả hệ thống REST API của **HAutoML Backend (FastAPI)** gồm 5 nhóm module: **Auth**, **Users**, **Datasets**, **Inference** và **Notifications**. Khi backend đang chạy, bạn có thể thử nghiệm trực tiếp mọi endpoint tại Swagger UI (`http://localhost:<BACKEND_PORT>/docs`).

---

## Thông tin chung

| Mục | Quy ước |
|---|---|
| **Base URL** | `http://localhost:9996/api/v1` (Local) hoặc `http://localhost:9999/api/v1` (Docker) |
| **Health Check** | `GET /` (không có tiền tố `/api/v1`) — trả về `project`, `version`, `environment`, `status` |
| **Xác thực** | Header `Authorization: Bearer <access_token>` (trừ các endpoint public trong `/auth`) |
| **Phân quyền** | `admin` truy cập toàn bộ tài nguyên; `user` thao tác trên tài nguyên của mình (`owner`) và sử dụng các tập dữ liệu công khai (`public`) |

### Quy chuẩn Response Envelope

Mọi phản hồi thành công tuân theo 1 trong 3 cấu trúc chuẩn hóa:

=== "BaseResponse"

    Dùng cho dữ liệu đơn hoặc thao tác không phân trang:

    ```json
    {
      "success": true,
      "message": "Success",
      "data": {},
      "meta": null
    }
    ```

=== "PaginatedResponse (`page`)"

    Dùng cho danh sách `users`, `datasets`, `inference/jobs`, `inference/models`:

    ```json
    {
      "success": true,
      "message": "Get list successfully",
      "data": [],
      "meta": {
        "total_items": 45,
        "total_pages": 5,
        "current_page": 1,
        "page_size": 10
      }
    }
    ```

=== "OffsetPaginatedResponse (`offset`/`limit`)"

    Dùng cho danh sách `notifications`:

    ```json
    {
      "success": true,
      "message": "Received notifications",
      "data": [],
      "meta": {
        "total_items": 120,
        "offset": 0,
        "limit": 10,
        "has_more": true
      }
    }
    ```

### Cấu trúc lỗi (`CustomException`)

Lỗi nghiệp vụ trả về định dạng thống nhất kèm `error_code` nội bộ:

```json
{
  "status_code": 401,
  "error_code": 40101,
  "detail": "Incorrect account or password",
  "extra": null
}
```

| HTTP Status | Ý nghĩa phổ biến |
|---|---|
| `400` | Dữ liệu hoặc tham số đầu vào không hợp lệ |
| `401` | Thiếu, sai hoặc hết hạn token |
| `403` | Chưa xác thực email, mô hình chưa kích hoạt hoặc không đủ quyền |
| `404` | Không tìm thấy tài nguyên |
| `409` | Xung đột dữ liệu (ví dụ trùng `username` hoặc `email`) |
| `422` | Lỗi kiểm tra schema Pydantic (`detail` trả về danh sách trường lỗi) |

---

## 1. Xác thực (`/auth`) { #1-xac-thuc-auth }

| Method | Đường dẫn | Mô tả | Yêu cầu Token |
|---|---|---|---|
| `POST` | `/auth/signup` | Đăng ký tài khoản mới và gửi email xác thực | Không |
| `POST` | `/auth/login` | Đăng nhập (bằng `username` hoặc `email`), cấp JWT + cookie `refresh_token` | Không |
| `POST` | `/auth/refresh` | Cấp mới cặp `access_token` và `refresh_token` | Không |
| `GET` | `/auth/me` | Lấy thông tin người dùng hiện tại | Có |
| `POST` | `/auth/logout` | Đăng xuất và xóa cookie `refresh_token` | Có |
| `POST` | `/auth/google` | Khởi tạo luồng đăng nhập Google OAuth2 | Không |
| `GET` | `/auth/google/callback` | URL callback nhận mã từ Google | Không |
| `POST` | `/auth/verifications` | Xác thực email bằng token liên kết | Không |
| `POST` | `/auth/token/verifications` | Gửi lại email xác thực dạng liên kết | Không |
| `POST` | `/auth/otp/verifications` | Gửi lại email xác thực dạng OTP 6 chữ số | Không |
| `POST` | `/auth/forgot-password` | Gửi OTP đặt lại mật khẩu qua email | Không |
| `POST` | `/auth/verify-otp` | Kiểm tra OTP, trả về token đặt lại mật khẩu | Không |
| `POST` | `/auth/reset-password` | Đặt mật khẩu mới bằng token | Không |

### Ví dụ: Đăng ký & Đăng nhập

=== "`POST /auth/signup`"

    ```json
    // Request
    {
      "username": "hoangduong",
      "email": "duong.hoang@hautoml.ai",
      "fullName": "Hoàng Xuân Dương",
      "password": "SecurePassword@2026",
      "gender": "male",
      "date": "15/08/1998",
      "number": "0987654321"
    }
    ```

    ```json
    // Response 201 Created
    {
      "success": true,
      "message": "Registration successful",
      "data": {
        "_id": "67a3bc9f1234abcd5678ef01",
        "username": "hoangduong",
        "email": "duong.hoang@hautoml.ai",
        "gender": "male",
        "date": "15/08/1998",
        "number": "0987654321",
        "fullName": "Hoàng Xuân Dương",
        "avatar": null,
        "role": "user"
      },
      "meta": null
    }
    ```

=== "`POST /auth/login`"

    ```json
    // Request (username có thể là tên tài khoản hoặc email)
    {
      "username": "duong.hoang@hautoml.ai",
      "password": "SecurePassword@2026"
    }
    ```

    ```json
    // Response 200 OK (đồng thời set cookie refresh_token HttpOnly)
    {
      "success": true,
      "message": "Log in successfully",
      "data": {
        "access_token": "eyJhbGciOiJIUzI1NiIs...",
        "refresh_token": "eyJhbGciOiJIUzI1NiIs..."
      },
      "meta": null
    }
    ```

=== "Các payload khác"

    | Endpoint | Body |
    |---|---|
    | `/auth/refresh` | `{ "refresh_token": "..." }` |
    | `/auth/verifications` | `{ "token": "..." }` |
    | `/auth/token/verifications`, `/auth/otp/verifications`, `/auth/forgot-password` | `{ "email": "user@example.com" }` |
    | `/auth/verify-otp` | `{ "email": "user@example.com", "otp": "123456" }` |
    | `/auth/reset-password` | `{ "token": "...", "new_password": "...", "confirm_password": "..." }` |

---

## 2. Người dùng (`/users`)

| Method | Đường dẫn | Quyền | Mô tả |
|---|---|---|---|
| `GET` | `/users` | `admin` | Danh sách người dùng (`page`, `page_size` ≤ 100) |
| `GET` | `/users/{id}` | `owner` / `admin` | Chi tiết thông tin người dùng |
| `PUT` | `/users/{id}` | `owner` / `admin` | Cập nhật hồ sơ (`fullName`, `gender`, `date`, `number`) |
| `DELETE` | `/users/{id}` | `admin` | Xóa người dùng |
| `GET` | `/users/{id}/avatar` | `owner` / `admin` | Tải ảnh đại diện (stream binary) |
| `POST` | `/users/{id}/avatar` | `owner` / `admin` | Tải lên ảnh đại diện (`multipart/form-data`, trường `file`) |
| `POST` | `/users/{id}/password` | `owner` / `admin` | Đổi mật khẩu (`old_password`, `new_password`) |

---

## 3. Tập dữ liệu (`/datasets`)

Tất cả endpoint đều yêu cầu JWT.

| Method | Đường dẫn | Mô tả |
|---|---|---|
| `GET` | `/datasets` | Danh sách tập dữ liệu của người dùng hiện tại |
| `GET` | `/datasets/default` | Danh sách tập dữ liệu công khai (`public = true`) |
| `GET` | `/datasets/all` | Toàn bộ tập dữ liệu trong hệ thống (**admin**) |
| `GET` | `/datasets/metrics` | Danh sách metric hợp lệ theo `problem_type` |
| `POST` | `/datasets` | Tải lên tập dữ liệu mới (`multipart/form-data`) |
| `GET` | `/datasets/{id}` | Siêu dữ liệu của một tập dữ liệu |
| `PUT` | `/datasets/{id}` | Cập nhật siêu dữ liệu (`dataName`, `description`, `public`, `thumbnail_file`) |
| `DELETE` | `/datasets/{id}` | Xóa tập dữ liệu |
| `GET` | `/datasets/{id}/features` | Danh sách cột/đặc trưng của tập dữ liệu |
| `GET` | `/datasets/{id}/data` | Xem trước dữ liệu (`num_rows`, mặc định `50`) |
| `POST` | `/datasets/{id}/training` | Khởi tạo job huấn luyện AutoML trên tập dữ liệu |
| `POST` | `/datasets/database/connect` | Kiểm tra kết nối CSDL ngoài và liệt kê danh sách bảng |
| `POST` | `/datasets/database/table-info` | Xem cấu trúc cột và dữ liệu mẫu của một bảng |
| `POST` | `/datasets/database/import` | Trích xuất bảng CSDL ngoài thành Parquet lưu vào MinIO |

### Khởi tạo job huấn luyện (`POST /datasets/{id}/training`)

API tạo bản ghi job (`status = 0`) trong MongoDB và đẩy thông điệp sang Kafka topic `train-job-topic` để `src.kafka_consumer` tiếp nhận.

=== "Request"

    ```json
    {
      "problem_type": "classification",
      "target": "label",
      "list_feature": ["f1", "f2", "f3"],
      "metric_sort": "accuracy",
      "search_algorithm": "tpe_search",
      "timeout": 600,
      "choose": null
    }
    ```

=== "200 OK"

    ```json
    {
      "success": true,
      "message": "Training job submitted successfully",
      "data": {
        "job_id": "6adc7487b78fd5cd1dc9853a"
      },
      "meta": null
    }
    ```

- `problem_type`: `classification`, `regression` hoặc `time_series` (với `time_series`, hệ thống tự nhận diện cột thời gian và sinh đặc trưng trễ; xem [Dự báo chuỗi thời gian](time_series.md)).
- `search_algorithm`: `grid_search`, `random_search`, `bayesian_search`, `genetic_algorithm`, `tpe_search` (mặc định).

### Kết nối CSDL ngoài (`database/*`) { #ket-noi-csdl-ngoai }

Hỗ trợ 12 hệ quản trị: `postgres`, `mysql`, `sqlite`, `mssql`, `snowflake`, `bigquery`, `duckdb`, `clickhouse`, `oracle`, `trino`, `hive`, `redshift`.

| Trường chung | Bắt buộc | Mô tả |
|---|:---:|---|
| `db_type` | Có | Tên loại CSDL trong danh sách trên |
| `database` | Có | Tên CSDL, đường dẫn tệp hoặc `:memory:` (SQLite/DuckDB) |
| `host`, `port` | Không | Mặc định `localhost` và cổng chuẩn của từng CSDL |
| `user`, `password`, `schema_name` | Không | Thông tin xác thực và schema (ví dụ `public`) |
| `extra_params` | Không | Tham số riêng: Snowflake (`account`, `warehouse`, `role`), MSSQL (`driver`, `trust_server_certificate`), Oracle (`service_name`, `sid`), BigQuery (`cred_file_path`), Hive (`auth`) |

- `POST /datasets/database/table-info`: bổ sung `table_name` (bắt buộc) và `limit` (`1`–`100`, mặc định `10`).
- `POST /datasets/database/import`: bổ sung `table_name` (bắt buộc), `data_name` (bắt buộc), `description`, `public`.

---

## 4. Suy luận & Triển khai mô hình (`/inference`)

`{id}` là ID của **job huấn luyện** (cũng là ID mô hình). Tất cả endpoint đều yêu cầu JWT.

| Method | Đường dẫn | Mô tả |
|---|---|---|
| `GET` | `/inference/jobs` | Danh sách job huấn luyện (phân trang) |
| `GET` | `/inference/jobs/{id}` | Chi tiết đồ thị **Pipeline 7 bước** và toàn bộ **`trials`** của job |
| `POST` | `/inference/jobs/{id}/cancel` | Gửi lệnh hủy job đang chạy qua Kafka |
| `GET` | `/inference/models` | Danh sách mô hình đang kích hoạt (`activate = 1`) |
| `PUT` | `/inference/models/{id}/activation` | Kích hoạt (`1`) hoặc gỡ kích hoạt (`0`) mô hình |
| `GET` | `/inference/models/{id}/deployment` | Lấy schema đặc trưng, `sample_payload` và `code_snippets` (`curl`, `python`, `javascript`, `csharp`, `php`) |
| `POST` | `/inference/models/{id}/predict` | Dự đoán thời gian thực (JSON) thông qua Ray `ModelInferenceActor` |
| `POST` | `/inference/models/{id}/predict/file` | Dự đoán hàng loạt từ tệp CSV/Excel, trả về tệp kèm cột dự đoán |
| `GET` | `/inference/models/{id}/export/notebook` | Xuất Jupyter Notebook (`.ipynb`) |
| `GET` | `/inference/models/{id}/export/docker` | Xuất gói Docker microservice (`.zip`) |
| `GET` | `/inference/models/{id}/export/model` | Tải tệp mô hình đóng gói (`.pkl`) |

### Theo dõi Pipeline & Trials (`GET /inference/jobs/{id}`)

Endpoint trả về đồ thị 7 node (`read_dataset` → `split_holdout_data` → `preprocessing` → `model_selection` → `train` → `select_best` → `save_result`) giúp Frontend hiển thị tiến độ trực tiếp và chi tiết từng lần thử siêu tham số (`trials`):

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "job_id": "6adc7487b78fd5cd1dc9853a",
    "version": "2.0.0",
    "mode": "automl",
    "source": "tracked",
    "status": "succeeded",
    "train": {
      "status": "succeeded",
      "output": {
        "models": {
          "RandomForestRegressor": {
            "status": "succeeded",
            "best_trial": 3,
            "holdout_scores": null,
            "trials": [
              { "params": { "n_estimators": 100 }, "status": "succeeded", "scores": { "r2": 0.78 } }
            ]
          }
        }
      }
    },
    "select_best": {
      "output": { "best_model": "RandomForestRegressor", "score_source": "cv" }
    }
  },
  "meta": null
}
```

### Dự đoán thời gian thực (`POST /inference/models/{id}/predict`)

Mô hình phải đang ở trạng thái `activate = 1` (nếu chưa kích hoạt trả về `403`). Mỗi bản ghi phải đủ các cột trong `list_feature` của job (nếu thiếu trả về `400`).

=== "Request"

    ```json
    {
      "data": [
        { "f1": 5.1, "f2": 3.5, "f3": 1.4 },
        { "f1": 6.2, "f2": 2.9, "f3": 4.3 }
      ]
    }
    ```

=== "200 OK"

    ```json
    {
      "success": true,
      "message": "Prediction successful",
      "data": {
        "job_id": "6adc7487b78fd5cd1dc9853a",
        "model_name": "RandomForestClassifier",
        "predictions": ["a", "b"],
        "latency_ms": 12.4,
        "total_samples": 2
      },
      "meta": null
    }
    ```

---

## 5. Thông báo (`/notifications`) { #5-thong-bao-notifications-notifications }

Thông báo được lưu vào MongoDB và đồng thời đẩy qua MQTT topic `hautoml/users/{user_id}/notifications` (xem [Kiến trúc](architecture.md#thong-bao-realtime-mqtt)).

| Method | Đường dẫn | Mô tả |
|---|---|---|
| `GET` | `/notifications` | Danh sách thông báo (`offset` mặc định `0`, `limit` từ `1`–`50`) |
| `GET` | `/notifications/unread` | Chỉ lấy thông báo chưa đọc |
| `PUT` | `/notifications/{notification_id}/read` | Đánh dấu thông báo đã đọc |

---

## 6. Danh mục mô hình và Metric

Cấu hình mô hình và lưới siêu tham số được khai báo tại `src/backend/assets/{classification,regression,time_series}.yml` và đăng ký tại `src/backend/src/modules/models/registry.py`.

| Loại bài toán | Mô hình hỗ trợ | Metric hợp lệ |
|---|---|---|
| `classification` | `DecisionTreeClassifier`, `RandomForestClassifier`, `KNeighborsClassifier`, `SVC`, `LogisticRegression`, `GaussianNB` | `accuracy`, `balanced_accuracy`, `precision_macro`, `precision_weighted`, `recall_macro`, `recall_weighted`, `f1_macro`, `f1_weighted` |
| `regression` | `LinearRegression`, `DecisionTreeRegressor`, `RandomForestRegressor`, `GradientBoostingRegressor`, `KNeighborsRegressor`, `Ridge`, `Lasso`, `SVR` | `mse`, `mae`, `mape`, `r2` |
| `time_series` | `Ridge`, `RandomForestRegressor`, `GradientBoostingRegressor` | `mse`, `mae`, `rmse`, `r2` |
