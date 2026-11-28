# Getting Started

HAutoML supports three deployment modes depending on your needs:

1. **Standalone Toolkit**: Run the core AutoML engine immediately through a Gradio UI (`src/backend/demo/`) with zero external infrastructure.
2. **Full Docker Deployment**: Run the entire stack (Backend, Consumer, Toolkit, Infrastructure, and Frontend) in containers.
3. **Local Source Development**: Run services directly from source for development and debugging.

---

## System Requirements

| Component | Requirement | Notes |
|---|---|---|
| **Python** | `>= 3.10` | Backend API, Consumer, Demo Toolkit, and Ray cluster |
| **Node.js** | `>= 20` (`22` recommended) | Next.js 15 Frontend |
| **Docker & Compose** | Docker Engine + Compose v2 | Required for containerized deployment or running supporting services |

---

## Option 1: Standalone Toolkit (No Infrastructure Required)

The `src/backend/demo/` module (and the `toolkit` target in `Dockerfile`) provides a standalone **Gradio** interface wired directly to the preprocessing and AutoML training engine. It **does not require** MongoDB, MinIO, Kafka, MQTT, or a `.env` file — you can load built-in UCI sample datasets and train models right after cloning.

=== "Docker (1 command)"

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML

    docker network create hautoml_net 2>/dev/null || true
    cd src/backend/deploy
    docker compose up -d --build toolkit
    ```

    Open `http://localhost:7860` (override port via `DEMO_PORT`).

=== "Python"

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML/src/backend

    python3 -m venv venv
    source venv/bin/activate        # Windows: .\venv\Scripts\Activate.ps1
    pip install --upgrade pip
    pip install -r requirements.txt -r demo/requirements.txt

    python -m demo.app
    ```

    Open `http://localhost:7860`.

---

## Option 2: Full Stack with Docker

### Step 1: Create the Shared Docker Network

All HAutoML Compose files connect via an external Docker network named `hautoml_net`. Create it first:

```bash
git clone https://github.com/optivisionlab/AutoML.git
cd AutoML

docker network create hautoml_net
```

### Step 2: Configure Environment Variables for Containers { #cau-hinh-env-cho-docker }

`src/backend/deploy/docker-compose.yml` loads `src/backend/.env` directly into `hautoml-service` and `hautoml-consumer`:

```bash
cp src/backend/.env.example src/backend/.env
```

!!! warning "Replace `localhost` with Docker service names"
    Inside `hautoml_net`, containers communicate using service names rather than `localhost`. Update these values in `src/backend/.env`:

    ```ini
    MINIO_ENDPOINT="minio:9000"
    MONGODB_CONNECT="mongo:27017"
    MQTT_HOSTNAME="mqtt"
    KAFKA_SERVER="kafka:9092"
    BACKEND_PORT=9999

    # If using the Dockerized Ray cluster (ray.docker-compose.yml):
    # RAY_MODE="cluster"
    # RAY_HEAD_ADDRESS="headnode:7777"
    ```

### Step 3: Build and Start Backend + Infrastructure

```bash
cd src/backend/deploy
docker compose up -d --build
```

!!! info "Multi-stage Build (`src/backend/deploy/Dockerfile`)"
    The Dockerfile defines six sequential stages: `base-system` → `base-worker` → `base-backend` → `test-runner` → `production` → `toolkit`.
    During `docker compose up --build`, the `test-runner` stage automatically executes `pytest tests/ -c tests/pytest.ini -v`. If any test fails, the build aborts before producing the `production` image.

Running services:

| Service | Container | Default Port | Role |
|---|---|---|---|
| `hautoml-service` | `hautoml_service` | `9999` (`PORT_BACK_END`) | FastAPI REST API |
| `hautoml-consumer` | `hautoml_consumer` | – | Kafka training worker |
| `toolkit` | `hautoml_toolkit` | `7860` (`DEMO_PORT`) | Standalone Gradio UI |
| `mongo` | `mongodb` | `27017` | Users, metadata, jobs & trials |
| `minio` | `minio` | `9000`, `9001` (Console) | Datasets (Parquet) & models (`.pkl`) |
| `kafka` | `kafka` | `9092`, `9093` | Training & cancellation queue |
| `mqtt` | `mqtt_broker` | `1883`, `1884` (WS) | Real-time notifications broker |

### Step 4: Start a Dockerized Ray Cluster (Optional)

By default, Ray runs in `RAY_MODE="local"` inside the consumer process. To distribute workloads across dedicated worker containers:

```bash
cd src/backend/deploy
docker compose -f ray.docker-compose.yml up -d --build
```

This launches `headnode` (GCS port `7776`, Ray Client `7777`) and 2 `workernode` replicas on `hautoml_net`. Set `RAY_MODE="cluster"` and `RAY_HEAD_ADDRESS="headnode:7777"` in `src/backend/.env`.

### Step 5: Build and Run the Frontend Container

The frontend in `src/frontend/` uses a Next.js standalone build (`node:22-alpine`) and attaches to `hautoml_net` via `src/frontend/docker-compose.yaml` (default port `3000`, configurable via `FRONTEND_PORT`):

```bash
cd src/frontend
cp apps/web/temp.env apps/web/.env
# Set NEXT_PUBLIC_BASE_API=http://localhost:9999/api/v1 in apps/web/.env

docker compose up -d --build
```

### Stopping Containers

```bash
docker compose -f src/backend/deploy/ray.docker-compose.yml down
docker compose -f src/backend/deploy/docker-compose.yml down
docker compose -f src/frontend/docker-compose.yaml down
```

---

## Option 3: Local Source Development

### 1. Start Supporting Infrastructure

```bash
docker network create hautoml_net 2>/dev/null || true
docker compose -f src/backend/deploy/docker-compose.yml up -d mongo minio kafka mqtt
```

### 2. Run the Backend (API + Training Consumer)

From `src/backend`:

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

`.env.example` already points to `localhost` and sets `BACKEND_PORT=9996`. Open **two terminals** (both with `venv` activated):

```bash
# Terminal 1: FastAPI Server
python -m src.main
# Or with hot-reload:
# uvicorn src.main:app --host 0.0.0.0 --port 9996 --reload
```

```bash
# Terminal 2: Training Consumer (Kafka Worker)
python -m src.kafka_consumer
```

### 3. Bare-Metal Ray Cluster (Optional)

To connect multiple physical machines or VMs into a Ray cluster:

1. Set `RAY_MODE="cluster"` and `RAY_HEAD_ADDRESS="<head-ip>:7777"` in `src/backend/.env`.
2. Use the scripts in `src/backend/deploy/`:

```bash
# On Head Node (default GCS 7776, Client 7777)
./deploy/start_head.sh --port 7776 --client-port 7777 -D

# On each Worker Node
./deploy/start_worker.sh --head-addr <head-ip>:7776 -D

# Stop cluster
./deploy/stop_cluster.sh
```

### 4. Run the Frontend

From `src/frontend`:

```bash
cp apps/web/temp.env apps/web/.env
# Set NEXT_PUBLIC_BASE_API=http://localhost:9996/api/v1 in apps/web/.env

npm install
npm run dev
```

---

## Verification & Testing

### Quick Service Checks

- **Health Check**: `curl http://localhost:9996/` (or `:9999/` with Docker) returns `{"project":"HAutoML","version":"0.3.0","environment":"development","status":"Running"}`.
- **Swagger UI**: `http://localhost:9996/docs` (or `:9999/docs`).
- **Frontend Web**: `http://localhost:3000`.
- **Demo Toolkit**: `http://localhost:7860`.
- **MinIO Console**: `http://localhost:9001` (`admin` / `password123`).

### Run Automated Tests

From `src/backend` (after `pip install -r tests/requirements.txt`):

```bash
pytest tests/ -c tests/pytest.ini -v
```

---

## Configuration Reference (`.env`) { #5-bien-moi-truong }

Backend settings are loaded from `src/backend/.env` via [settings.py](https://github.com/optivisionlab/AutoML/blob/main/src/backend/src/config/settings.py).

??? info "Backend Environment Variables (`src/backend/.env`)"

    | Category | Variable | Default (`.env.example`) | Description |
    |---|---|---|---|
    | **Databases & Storage** | `MONGODB_CONNECT` | `localhost:27017` | MongoDB connection address |
    | | `MINIO_ENDPOINT` | `localhost:9000` | MinIO endpoint for datasets & models |
    | | `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` | `admin`, `password123` | MinIO credentials |
    | | `BACKBLAZE_ACCESS_KEY_ID`, `BACKBLAZE_SECRET_ACCESS_KEY` | – | Backblaze B2 keys for avatars & thumbnails |
    | | `BACKBLAZE_ENDPOINT_URL`, `BACKBLAZE_BUCKET_NAME` | `https://s3.backblazeb2.com`, – | Backblaze B2 endpoint and bucket |
    | | `BACKBLAZE_MAX_FILE_SIZE_MB` | `10` | Maximum upload size in MB |
    | **Messaging & Realtime** | `KAFKA_SERVER`, `KAFKA_TOPIC` | `localhost:9092`, `train-job-topic` | Kafka broker and training topic |
    | | `MQTT_HOSTNAME`, `MQTT_PORT` | `localhost`, `1883` | Mosquitto MQTT broker |
    | | `MQTT_USERNAME`, `MQTT_PASSWORD` | `admin`, `Admin@123` | MQTT credentials |
    | **Ray Cluster** | `RAY_MODE` | `local` | `local` or `cluster` |
    | | `RAY_HEAD_ADDRESS` | `localhost:7777` | Ray Client Server address in `cluster` mode |
    | | `RAY_ACTOR_IDLE_TIMEOUT` | `0` | Seconds to keep idle inference actors in RAM (`0` = never evict) |
    | **Server & Auth** | `BACKEND_HOST`, `BACKEND_PORT` | `0.0.0.0`, `9996` | FastAPI listen host and port |
    | | `BACKEND_CORS_ORIGINS` | `["http://localhost:3000", "http://localhost:5173"]` | Allowed CORS origins |
    | | `SECRET_KEY`, `ALGORITHM` | `secret_key`, `HS256` | JWT signing key and algorithm |
    | | `ACCESS_EXPIRE`, `REFRESH_EXPIRE` | `15`, `7` | Access token (min) and refresh token (days) TTL |
    | | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | – | Google OAuth 2.0 credentials |
    | | `REDIRECT_URI`, `FRONTEND_URL` | `http://localhost:9996`, `http://localhost:3000` | OAuth callback and frontend redirect URLs |
    | | `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_LOGO` | – | Email account, App Password, and logo URL for OTP/verification |

??? info "Frontend Environment Variables (`src/frontend/apps/web/.env`)"

    | Variable | Description |
    |---|---|
    | `NEXT_PUBLIC_BASE_API` | Backend API base URL (e.g., `http://localhost:9996/api/v1`) |
    | `NEXTAUTH_URL`, `NEXTAUTH_SECRET` | NextAuth session URL and secret |
    | `NEXT_PUBLIC_MQTT_URL` | MQTT broker WebSocket URL (e.g., `ws://localhost:1884`) |
    | `NEXT_PUBLIC_MQTT_USERNAME`, `NEXT_PUBLIC_MQTT_PASSWORD` | Browser MQTT credentials |
    | `NEXT_PUBLIC_TIMEOUT_CAROUSEL` | Carousel slide interval (ms) |

---

## Preview Documentation Locally

```bash
pip install "mkdocs<2" mkdocs-material mkdocs-static-i18n
mkdocs serve
```

Open `http://127.0.0.1:8000` for live-reloading local previews.

