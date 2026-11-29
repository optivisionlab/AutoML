# System Architecture

HAutoML follows an **event-driven microservices architecture**, cleanly separating the user interface, API gateway, asynchronous task queue, and distributed compute cluster. This decoupling allows the platform to run heavy training workloads concurrently without blocking interactive API requests.

---

## Overview

![HAutoML System Architecture](assets/system-architecture.svg)

| Component | Technology | Role |
|---|---|---|
| **Frontend Web** | Next.js, React, TypeScript, Tailwind CSS | Web application for dataset management, training configuration, progress tracking, and predictions. |
| **Toolkit / Demo UI** | Gradio | Standalone interface for running the AutoML core directly without external infrastructure. |
| **Backend API** | FastAPI, Uvicorn | REST API gateway handling authentication, dataset operations, and prediction routing. |
| **Training Consumer** | Python, Kafka Consumer | Background worker consuming training jobs from the queue and orchestrating the AutoML pipeline. |
| **Ray Cluster** | Ray | Distributed compute layer for parallel model training and in-memory model serving. |
| **MongoDB** | MongoDB | Stores user accounts, dataset metadata, job states, and notifications. |
| **MinIO** | MinIO (S3-compatible) | Stores Parquet datasets and packaged model artifacts. |
| **Backblaze B2** | Backblaze B2 | Stores user avatars and dataset thumbnails. |
| **Apache Kafka** | Apache Kafka | Asynchronous message queue for training jobs and cancellation commands. |
| **Mosquitto MQTT** | Eclipse Mosquitto | Real-time notification broker pushing job updates to connected browsers. |

---

## Source Code Structure

=== "Backend"

    ![Backend Directory Structure](assets/AutoML-Directory-Structure.png)

    The backend follows a layered modular design (request handling → business logic → data access):

    - **API Gateway & Background Worker**: Separates the FastAPI server for low-latency requests from the Kafka Consumer for long-running training pipelines.
    - **External Database Adapters (`adapters`)**: Provides a unified interface to test connections, preview tables, and import data from 12 external databases (PostgreSQL, MySQL, SQLite, DuckDB, Snowflake, BigQuery, ClickHouse, MSSQL, Oracle, Trino, Hive, Redshift).
    - **Business Modules**: Covers authentication & users, dataset management, preprocessing, hyperparameter optimization, model registry, training orchestration, inference, and notifications.

=== "Frontend"

    ![Frontend Directory Structure](assets/Frontend-Directory-Structure.png)

    The frontend is organized as an **npm workspaces monorepo**:

    - **Web Application (`apps/web`)**: Built with Next.js (App Router), cleanly dividing core setup (`core/`), domain features (`features/`), shared UI/hooks (`shared/`), and i18n messages (`messages/`).
    - **Shared Packages (`packages/`)**: Extracts API clients (`api`), domain types (`domain`), UI primitives (`ui`), static media (`assets`), and shared tooling (`config`) for maintainability.

---

## Training Flow & Progress Tracking

![AutoML Training Pipeline](assets/training-pipeline.svg)

Each training job executes asynchronously through the following stages:

1. **Job Submission**: Submitting a training job creates a pending record in the database and enqueues the job onto Kafka.
2. **Data Preparation**: The background consumer fetches the dataset from object storage, optionally splits a holdout validation set for large datasets, and runs leak-free preprocessing.
3. **Parallel Training on Ray**: Candidate models are dispatched to the Ray cluster for independent hyperparameter optimization. All evaluated configurations are recorded for post-run inspection.
4. **Selection & Packaging**: Results are aggregated, the top-performing model according to the chosen metric is packaged with its preprocessor, stored in MinIO, and announced via MQTT.

Progress is updated continuously throughout execution, and users can cancel an active job at any time.

---

## Distributed Inference

When a model is activated for serving, the Ray cluster loads its packaged artifact into worker RAM on the first prediction request. Subsequent requests hit the cached in-memory worker directly, eliminating repeated disk or network I/O. Idle actors can also be automatically evicted after a configurable timeout.

---

## Real-Time Notifications { #thong-bao-realtime-mqtt }

Whenever a job changes state (started, succeeded, or failed), notifications are persisted to MongoDB and published simultaneously over MQTT to the user's browser session.

---

## Authentication & Authorization

- **Session Security**: JWT-based authentication combining short-lived access tokens with `HttpOnly` refresh token cookies.
- **Sign-In & Recovery**: Supports Google OAuth2 sign-in, email verification via link or OTP, and OTP-based password reset.
- **Access Control**: Two roles — **User (`user`)** and **Admin (`admin`)**. Users can manage their own datasets and models as well as access public datasets across the platform; administrators have full system management privileges.

---

## Upcoming Features

1. **Public Dataset Sharing**: Allows users to control dataset visibility — private by default upon upload, or optionally published as public for other users on the platform to explore and train on alongside built-in datasets.
2. **Explainable AI (xAI)**: Integrates model interpretability tools (such as feature importance and per-prediction explanations) to help users understand how models arrive at their predictions.
3. **Agent for AutoML**: An intelligent assistant enabling natural-language interaction for data exploration, training configuration recommendations, job monitoring, and automated result interpretation.

