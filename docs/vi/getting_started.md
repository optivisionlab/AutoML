# Bắt đầu

HAutoML hỗ trợ 3 mức độ triển khai tùy theo nhu cầu sử dụng:

1. **Chạy thử ngay (Standalone Toolkit)**: Trải nghiệm trực tiếp lõi AutoML qua giao diện Gradio (`src/backend/demo/`) mà không cần cài đặt MongoDB, Kafka, MinIO hay MQTT.
2. **Triển khai đầy đủ bằng Docker**: Dựng trọn bộ Backend, Consumer, Toolkit, Hạ tầng và Frontend dưới dạng container.
3. **Chạy từ mã nguồn**: Phù hợp để phát triển, gỡ lỗi và mở rộng tính năng.

---

## Yêu cầu hệ thống

| Thành phần | Yêu cầu | Ghi chú |
|---|---|---|
| **Python** | `>= 3.10` | Backend API, Consumer, Demo Toolkit và cụm Ray |
| **Node.js** | `>= 20` (khuyến nghị `22`) | Frontend Next.js 15 |
| **Docker & Compose** | Docker Engine + Compose v2 | Dùng cho triển khai container hoặc chạy nhanh hạ tầng phụ trợ |

---

## Phương thức 1: Chạy thử ngay không cần hạ tầng (Standalone Toolkit)

Thư mục `src/backend/demo/` (tương ứng target `toolkit` trong `Dockerfile`) đóng gói sẵn giao diện **Gradio** gọi trực tiếp vào `TabularPreprocessor` và `TrainingService`. Chế độ này **không yêu cầu** MongoDB, MinIO, Kafka, MQTT hay file `.env` — bạn có thể tải dữ liệu mẫu từ UCI Repository (hoặc dùng dữ liệu thử nghiệm) và chạy AutoML ngay sau khi clone mã nguồn.

=== "Chạy bằng Docker"

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML

    docker network create hautoml_net 2>/dev/null || true
    cd src/backend/deploy
    docker compose up -d --build toolkit
    ```

    Truy cập giao diện tại `http://localhost:7860` (có thể đổi cổng bằng biến `DEMO_PORT`).

=== "Chạy trực tiếp bằng Python"

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML/src/backend

    python3 -m venv venv
    source venv/bin/activate        # Windows: .\venv\Scripts\Activate.ps1
    pip install --upgrade pip
    pip install -r requirements.txt -r demo/requirements.txt

    python -m demo.app
    ```

    Truy cập giao diện tại `http://localhost:7860`.

---

## Phương thức 2: Triển khai toàn hệ thống bằng Docker

### Bước 1: Tạo mạng Docker dùng chung

Tất cả các file Compose của HAutoML kết nối qua mạng ngoài (*external network*) `hautoml_net`. Hãy tạo mạng này trước:

```bash
git clone https://github.com/optivisionlab/AutoML.git
cd AutoML

docker network create hautoml_net
```

### Bước 2: Cấu hình biến môi trường cho container { #cau-hinh-env-cho-docker }

`src/backend/deploy/docker-compose.yml` nạp trực tiếp `src/backend/.env` vào các container `hautoml-service` và `hautoml-consumer`:

```bash
cp src/backend/.env.example src/backend/.env
```

!!! warning "Đổi `localhost` sang tên dịch vụ Docker"
    Bên trong mạng `hautoml_net`, các container gọi nhau qua tên dịch vụ thay vì `localhost`. Hãy cập nhật các dòng sau trong `src/backend/.env`:

    ```ini
    MINIO_ENDPOINT="minio:9000"
    MONGODB_CONNECT="mongo:27017"
    MQTT_HOSTNAME="mqtt"
    KAFKA_SERVER="kafka:9092"
    BACKEND_PORT=9999

    # Nếu dùng kèm cụm Ray Docker (ray.docker-compose.yml):
    # RAY_MODE="cluster"
    # RAY_HEAD_ADDRESS="headnode:7777"
    ```

### Bước 3: Dựng và khởi chạy Backend + Hạ tầng

```bash
cd src/backend/deploy
docker compose up -d --build
```

!!! info "Quy trình Multi-stage Build (`src/backend/deploy/Dockerfile`)"
    Dockerfile gồm 6 stage nối tiếp nhau: `base-system` → `base-worker` → `base-backend` → `test-runner` → `production` → `toolkit`.
    Khi build, stage `test-runner` tự động chạy `pytest tests/ -c tests/pytest.ini -v`. Nếu bộ kiểm thử không đạt, quá trình đóng gói image `production` sẽ tự động dừng để đảm bảo tính toàn vẹn.

Các container được khởi tạo:

| Dịch vụ | Container | Cổng mặc định | Chức năng |
|---|---|---|---|
| `hautoml-service` | `hautoml_service` | `9999` (`PORT_BACK_END`) | FastAPI REST API |
| `hautoml-consumer` | `hautoml_consumer` | – | Worker đọc Kafka và chạy AutoML |
| `toolkit` | `hautoml_toolkit` | `7860` (`DEMO_PORT`) | Giao diện Gradio độc lập |
| `mongo` | `mongodb` | `27017` | Lưu người dùng, metadata, job & trials |
| `minio` | `minio` | `9000`, `9001` (Console) | Lưu dataset (Parquet) và model `.pkl` |
| `kafka` | `kafka` | `9092`, `9093` | Hàng đợi job huấn luyện & lệnh hủy |
| `mqtt` | `mqtt_broker` | `1883`, `1884` (WS) | Broker thông báo thời gian thực |

### Bước 4: Khởi chạy cụm Ray bằng Docker (Tùy chọn)

Mặc định hệ thống chạy Ray ở chế độ `RAY_MODE="local"` ngay trong tiến trình consumer. Để phân tán tác vụ sang nhiều worker container:

```bash
cd src/backend/deploy
docker compose -f ray.docker-compose.yml up -d --build
```

Compose này tạo `headnode` (cổng GCS `7776`, Ray Client `7777`) và 2 `workernode` trong mạng `hautoml_net`. Nhớ đặt `RAY_MODE="cluster"` và `RAY_HEAD_ADDRESS="headnode:7777"` trong `src/backend/.env`.

### Bước 5: Dựng container Frontend

Frontend tại `src/frontend/` sử dụng Next.js standalone build (`node:22-alpine`):

```bash
cd src/frontend
cp apps/web/temp.env apps/web/.env
# Cập nhật NEXT_PUBLIC_BASE_API=http://localhost:9999/api/v1 trong apps/web/.env

docker build -t hautoml-frontend .
docker run -d \
  --name hautoml_frontend \
  --network hautoml_net \
  --env-file apps/web/.env \
  -p 3000:3000 \
  --restart unless-stopped \
  hautoml-frontend
```

### Dừng toàn bộ container

```bash
docker compose -f src/backend/deploy/ray.docker-compose.yml down
docker compose -f src/backend/deploy/docker-compose.yml down
docker rm -f hautoml_frontend
```

---

## Phương thức 3: Chạy từ mã nguồn (Local Development)

### 1. Khởi chạy hạ tầng phụ trợ

```bash
docker network create hautoml_net 2>/dev/null || true
docker compose -f src/backend/deploy/docker-compose.yml up -d mongo minio kafka mqtt
```

### 2. Chạy Backend (API + Training Consumer)

Tại thư mục `src/backend`:

=== "Linux / macOS"

    ```bash
    python3 -m venv venv
    source venv/bin/activate
    pip install --upgrade pip
    pip install -r requirements.txt
    cp .env.example .env
    ```

=== "Windows (PowerShell)"

    ```powershell
    python -m venv venv
    .\venv\Scripts\Activate.ps1
    pip install --upgrade pip
    pip install -r requirements.txt
    copy .env.example .env
    ```

Mặc định `.env.example` đã trỏ về `localhost` và đặt `BACKEND_PORT=9996`. Mở **hai terminal** (đều kích hoạt `venv`) để chạy song song:

```bash
# Terminal 1: FastAPI Server
python -m src.main
# Hoặc chạy kèm auto-reload:
# uvicorn src.main:app --host 0.0.0.0 --port 9996 --reload
```

```bash
# Terminal 2: Training Consumer (Kafka Worker)
python -m src.kafka_consumer
```

### 3. Chạy cụm Ray Bare-metal (Tùy chọn)

Khi cần ghép nhiều máy vật lý thành cụm Ray:

1. Đặt `RAY_MODE="cluster"` và `RAY_HEAD_ADDRESS="<ip-head>:7777"` trong `src/backend/.env`.
2. Sử dụng bộ script trong `src/backend/deploy/`:

```bash
# Trên máy Head Node (mặc định GCS 7776, Client 7777)
./deploy/start_head.sh --port 7776 --client-port 7777 -D

# Trên từng máy Worker Node
./deploy/start_worker.sh --head-addr <ip-head>:7776 -D

# Dừng cụm Ray
./deploy/stop_cluster.sh
```

### 4. Chạy Frontend

Tại thư mục `src/frontend`:

```bash
cp apps/web/temp.env apps/web/.env
# Đặt NEXT_PUBLIC_BASE_API=http://localhost:9996/api/v1 trong apps/web/.env

npm install
npm run dev
```

---

## Xác minh & Kiểm thử

### Kiểm tra nhanh dịch vụ

- **Health Check**: `curl http://localhost:9996/` (hoặc `:9999/` với Docker) trả về `{"project":"HAutoML","version":"0.3.0","environment":"development","status":"Running"}`.
- **Swagger UI**: `http://localhost:9996/docs` (hoặc `:9999/docs`).
- **Frontend Web**: `http://localhost:3000`.
- **Demo Toolkit**: `http://localhost:7860`.
- **MinIO Console**: `http://localhost:9001` (`admin` / `password123`).

### Chạy bộ kiểm thử tự động

Tại thư mục `src/backend` (cài thêm `pip install -r tests/requirements.txt`):

```bash
pytest tests/ -c tests/pytest.ini -v
```

---

## Tham chiếu cấu hình (`.env`) { #5-bien-moi-truong }

Backend đọc cấu hình từ `src/backend/.env` qua [settings.py](https://github.com/optivisionlab/AutoML/blob/main/src/backend/src/config/settings.py).

??? info "Bảng chi tiết biến môi trường Backend (`src/backend/.env`)"

    | Nhóm | Biến | Mặc định (`.env.example`) | Mô tả |
    |---|---|---|---|
    | **CSDL & Lưu trữ** | `MONGODB_CONNECT` | `localhost:27017` | Địa chỉ kết nối MongoDB |
    | | `MINIO_ENDPOINT` | `localhost:9000` | Địa chỉ MinIO lưu dataset (Parquet) và model (`.pkl`) |
    | | `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` | `admin`, `password123` | Thông tin đăng nhập MinIO |
    | | `BACKBLAZE_ACCESS_KEY_ID`, `BACKBLAZE_SECRET_ACCESS_KEY` | – | Khóa Backblaze B2 lưu avatar & thumbnail |
    | | `BACKBLAZE_ENDPOINT_URL`, `BACKBLAZE_BUCKET_NAME` | `https://s3.backblazeb2.com`, – | Endpoint và bucket Backblaze B2 |
    | | `BACKBLAZE_MAX_FILE_SIZE_MB` | `10` | Kích thước tệp tải lên tối đa (MB) |
    | **Hàng đợi & Realtime** | `KAFKA_SERVER`, `KAFKA_TOPIC` | `localhost:9092`, `train-job-topic` | Kafka broker và topic job huấn luyện |
    | | `MQTT_HOSTNAME`, `MQTT_PORT` | `localhost`, `1883` | Mosquitto MQTT broker |
    | | `MQTT_USERNAME`, `MQTT_PASSWORD` | `admin`, `Admin@123` | Tài khoản MQTT |
    | **Ray Cluster** | `RAY_MODE` | `local` | `local` hoặc `cluster` |
    | | `RAY_HEAD_ADDRESS` | `localhost:7777` | Địa chỉ Ray Client Server khi chạy `cluster` |
    | | `RAY_ACTOR_IDLE_TIMEOUT` | `0` | Số giây giữ `ModelInferenceActor` trong RAM khi rảnh (`0` = giữ vô hạn) |
    | **Backend & Bảo mật** | `BACKEND_HOST`, `BACKEND_PORT` | `0.0.0.0`, `9996` | Địa chỉ lắng nghe và cổng FastAPI |
    | | `BACKEND_CORS_ORIGINS` | `["http://localhost:3000", "http://localhost:5173"]` | Origin được phép gọi API |
    | | `SECRET_KEY`, `ALGORITHM` | `secret_key`, `HS256` | Khóa và thuật toán ký JWT |
    | | `ACCESS_EXPIRE`, `REFRESH_EXPIRE` | `15`, `7` | Thời hạn access token (phút) và refresh token (ngày) |
    | | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | – | Thông tin Google OAuth 2.0 |
    | | `REDIRECT_URI`, `FRONTEND_URL` | `http://localhost:9996`, `http://localhost:3000` | URL callback OAuth và chuyển hướng frontend |
    | | `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_LOGO` | – | Cấu hình gửi email OTP / xác thực |

??? info "Bảng biến môi trường Frontend (`src/frontend/apps/web/.env`)"

    | Biến | Mô tả |
    |---|---|
    | `NEXT_PUBLIC_BASE_API` | URL gốc Backend API (ví dụ `http://localhost:9996/api/v1`) |
    | `NEXTAUTH_URL`, `NEXTAUTH_SECRET` | Cấu hình phiên đăng nhập NextAuth |
    | `NEXT_PUBLIC_MQTT_URL` | WebSocket URL của MQTT broker (ví dụ `ws://localhost:1884`) |
    | `NEXT_PUBLIC_MQTT_USERNAME`, `NEXT_PUBLIC_MQTT_PASSWORD` | Thông tin xác thực MQTT từ trình duyệt |
    | `NEXT_PUBLIC_TIMEOUT_CAROUSEL` | Thời gian chuyển slide trên giao diện (ms) |

---

## Xem tài liệu trên máy local

```bash
pip install "mkdocs<2" mkdocs-material
mkdocs serve
```

Mở `http://127.0.0.1:8000` để xem trước tài liệu với tính năng tự động tải lại khi lưu file.
