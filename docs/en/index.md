# HAutoML

**HAutoML** is an open-source **Automated Machine Learning (AutoML)** platform developed by [OptiVisionLab](https://optivisionlab.fit-haui.edu.vn/), School of Information and Communications Technology, Hanoi University of Industry. The platform automates the end-to-end machine learning lifecycle — from data preprocessing, model selection, and hyperparameter tuning to inference API deployment and exportable packages — enabling users to build high-quality models without manual pipeline engineering.

## Vision

HAutoML is designed to **democratize machine learning** — empowering anyone (whether a student, business analyst, or domain expert) to build effective machine learning models without needing to master complex technical details.

---

## Core Capabilities

| Capability | Description |
|---|---|
| **Standalone Toolkit Mode** | Launch an interactive Gradio interface right away to test data preprocessing and AutoML training on sample datasets **without** setting up databases or message brokers. |
| **Automated Preprocessing & Validation** | Automatically detects column types (numeric, categorical, text), handles missing values, encodes and scales features without data leakage, and selects a cross-validation strategy suited to dataset size. |
| **5 Hyperparameter Optimization Algorithms** | Supports Grid Search, Random Search, Bayesian Optimization, Genetic Algorithm, and TPE, with built-in early stopping and pruning for unpromising trials. |
| **Distributed Training & Inference** | Powered by **Ray** to train candidate models in parallel and keep active models cached in worker memory for low-latency predictions. |
| **Live Progress Tracking** | Tracks training progress stage by stage, records full trial histories, and pushes real-time notifications to the web UI. |
| **Multi-Format Deployment & Export** | Serve real-time JSON or batch CSV/Excel predictions via REST API, or export **Jupyter Notebooks (`.ipynb`)**, **Docker microservices (`.zip`)**, and **`.pkl`** model artifacts. |
| **12 External Database Connectors** | Connect, preview tables, and import data directly from PostgreSQL, MySQL, SQLite, DuckDB, Snowflake, BigQuery, ClickHouse, MSSQL, Oracle, Trino, Hive, and Redshift. |

---

## Quick Start

Choose the setup that best fits your workflow:

=== "Try Immediately (Toolkit / Demo)"

    Ideal for exploring the AutoML engine locally **without installing any external databases or brokers**:

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML/src/backend

    python3 -m venv venv && source venv/bin/activate
    pip install -r requirements.txt -r demo/requirements.txt
    python -m demo.app
    ```

    Open `http://localhost:7860` in your browser to load sample datasets and run training immediately.

=== "Full Stack (Docker)"

    Run the complete platform — Backend API, Training Consumer, Toolkit, Infrastructure, and Frontend — in containers:

    ```bash
    git clone https://github.com/optivisionlab/AutoML.git
    cd AutoML

    # 1. Create shared Docker network
    docker network create hautoml_net

    # 2. Backend & Infrastructure (replace localhost with service names in .env: mongo, minio, kafka, mqtt)
    cp src/backend/.env.example src/backend/.env
    docker compose -f src/backend/deploy/docker-compose.yml up -d --build

    # 3. Frontend (set NEXT_PUBLIC_BASE_API=http://localhost:9999/api/v1 in apps/web/.env)
    cd src/frontend
    cp apps/web/temp.env apps/web/.env
    docker build -t hautoml-frontend .
    docker run -d --name hautoml_frontend --network hautoml_net --env-file apps/web/.env -p 3000:3000 hautoml-frontend
    ```

=== "Local Development"

    Run Backend and Frontend directly from source for active development and debugging:

    ```bash
    # 1. Supporting infrastructure
    docker network create hautoml_net
    docker compose -f src/backend/deploy/docker-compose.yml up -d mongo minio kafka mqtt

    # 2. Backend (two separate terminals inside src/backend)
    python -m src.main
    python -m src.kafka_consumer

    # 3. Frontend (inside src/frontend)
    npm install && npm run dev
    ```

See [Getting Started](getting_started.md) for detailed instructions, Ray cluster setup, and environment configuration.

---

## Platform Overview

![HAutoML Platform Overview](assets/platform-overview.svg)

See [Architecture](architecture.md) for the detailed component diagram and execution flows.

---

## Documentation Map

| Page | Overview |
|---|---|
| [Getting Started](getting_started.md) | Standalone Toolkit mode, Docker deployment, local source setup, Ray cluster, and testing. |
| [Architecture](architecture.md) | System overview, directory layout, training pipeline, distributed inference, and upcoming features. |
| [Scientific Approach](scientific_approach.md) | Automated preprocessing, 3-tier cross-validation, and evaluation metrics. |
| [Hyperparameter Optimization](hpo.md) | Five HPO search strategies, early stopping, and pruning. |
| [Time Series Forecasting](time_series.md) | Data requirements, causal lag feature generation, and recursive forecasting. |
| [Backend API](backend_api.md) | Complete REST API reference (`/auth`, `/users`, `/datasets`, `/inference`, `/notifications`) with JSON examples. |
| [Releases](releases.md) | Version history, support policy, and roadmap. |
| [Citation & License](citation_license.md) | Academic paper citation (Springer ISINC 2026) and CC BY-NC 4.0 license terms. |

---

## Citation

If you use HAutoML in academic research or publications, please cite:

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

See [Citation & License](citation_license.md) for software citation and license details.

