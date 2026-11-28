# Backend API

This reference documents the **HAutoML Backend (FastAPI)** REST API across five modules: **Auth**, **Users**, **Datasets**, **Inference**, and **Notifications**. Interactive Swagger documentation is also available at `http://localhost:<BACKEND_PORT>/docs` while the server is running.

---

## General Information

| Item | Specification |
|---|---|
| **Base URL** | `http://localhost:9996/api/v1` (Local) or `http://localhost:9999/api/v1` (Docker) |
| **Health Check** | `GET /` (without `/api/v1`) — returns `project`, `version`, `environment`, `status` |
| **Authentication** | `Authorization: Bearer <access_token>` header (except public `/auth` endpoints) |
| **Authorization** | `admin` has full access; `user` manages their own resources (`owner`) and can use `public` datasets |

### Response Envelopes

All successful responses follow one of three standardized envelopes:

=== "BaseResponse"

    Used for single-object or non-paginated responses:

    ```json
    {
      "success": true,
      "message": "Success",
      "data": {},
      "meta": null
    }
    ```

=== "PaginatedResponse (`page`)"

    Used for `users`, `datasets`, `inference/jobs`, and `inference/models`:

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

    Used for `notifications`:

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

### Error Format

Business and validation errors return a consistent structure with an internal `error_code`:

```json
{
  "status_code": 401,
  "error_code": 40101,
  "detail": "Incorrect account or password",
  "extra": null
}
```

| HTTP Status | Common Cause |
|---|---|
| `400` | Invalid request parameters or payload |
| `401` | Missing, invalid, or expired token |
| `403` | Unverified email, inactive model, or insufficient permissions |
| `404` | Resource not found |
| `409` | Conflict (e.g., duplicate `username` or `email`) |
| `422` | Pydantic schema validation error (`detail` lists invalid fields) |

---

## 1. Authentication (`/auth`) { #1-xac-thuc-auth }

| Method | Path | Description | Token Required |
|---|---|---|---|
| `POST` | `/auth/signup` | Register a new account and send verification email | No |
| `POST` | `/auth/login` | Log in (with `username` or `email`), returns JWT + `HttpOnly` `refresh_token` cookie | No |
| `POST` | `/auth/refresh` | Issue a new `access_token` and `refresh_token` pair | No |
| `GET` | `/auth/me` | Get current user profile | Yes |
| `POST` | `/auth/logout` | Log out and clear `refresh_token` cookie | Yes |
| `POST` | `/auth/google` | Initiate Google OAuth2 sign-in | No |
| `GET` | `/auth/google/callback` | Google OAuth2 callback URL | No |
| `POST` | `/auth/verifications` | Verify email using link token | No |
| `POST` | `/auth/token/verifications` | Resend link-based verification email | No |
| `POST` | `/auth/otp/verifications` | Resend 6-digit OTP verification email | No |
| `POST` | `/auth/forgot-password` | Send password reset OTP via email | No |
| `POST` | `/auth/verify-otp` | Verify OTP and receive password reset token | No |
| `POST` | `/auth/reset-password` | Set a new password using reset token | No |

### Examples: Sign Up & Login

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
    // Request (username can be account username or email)
    {
      "username": "duong.hoang@hautoml.ai",
      "password": "SecurePassword@2026"
    }
    ```

    ```json
    // Response 200 OK (also sets HttpOnly refresh_token cookie)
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

=== "Other Payloads"

    | Endpoint | Body |
    |---|---|
    | `/auth/refresh` | `{ "refresh_token": "..." }` |
    | `/auth/verifications` | `{ "token": "..." }` |
    | `/auth/token/verifications`, `/auth/otp/verifications`, `/auth/forgot-password` | `{ "email": "user@example.com" }` |
    | `/auth/verify-otp` | `{ "email": "user@example.com", "otp": "123456" }` |
    | `/auth/reset-password` | `{ "token": "...", "new_password": "...", "confirm_password": "..." }` |

---

## 2. Users (`/users`)

| Method | Path | Access | Description |
|---|---|---|---|
| `GET` | `/users` | `admin` | List users (`page`, `page_size` ≤ 100) |
| `GET` | `/users/{id}` | `owner` / `admin` | Get user details |
| `PUT` | `/users/{id}` | `owner` / `admin` | Update profile (`fullName`, `gender`, `date`, `number`) |
| `DELETE` | `/users/{id}` | `admin` | Delete user |
| `GET` | `/users/{id}/avatar` | `owner` / `admin` | Download user avatar (binary stream) |
| `POST` | `/users/{id}/avatar` | `owner` / `admin` | Upload user avatar (`multipart/form-data`, `file` field) |
| `POST` | `/users/{id}/password` | `owner` / `admin` | Change password (`old_password`, `new_password`) |

---

## 3. Datasets (`/datasets`)

All endpoints require a valid JWT.

| Method | Path | Description |
|---|---|---|
| `GET` | `/datasets` | List datasets owned by the current user |
| `GET` | `/datasets/default` | List public datasets (`public = true`) |
| `GET` | `/datasets/all` | List all datasets in the system (**admin**) |
| `GET` | `/datasets/metrics` | List supported metrics for a `problem_type` |
| `POST` | `/datasets` | Upload a new dataset (`multipart/form-data`) |
| `GET` | `/datasets/{id}` | Get dataset metadata |
| `PUT` | `/datasets/{id}` | Update metadata (`dataName`, `description`, `public`, `thumbnail_file`) |
| `DELETE` | `/datasets/{id}` | Delete a dataset |
| `GET` | `/datasets/{id}/features` | List dataset columns/features |
| `GET` | `/datasets/{id}/data` | Preview dataset rows (`num_rows`, default `50`) |
| `POST` | `/datasets/{id}/training` | Submit an AutoML training job for the dataset |
| `POST` | `/datasets/database/connect` | Test external DB connection and list tables |
| `POST` | `/datasets/database/table-info` | Preview schema and sample rows of a table |
| `POST` | `/datasets/database/import` | Import an external DB table into MinIO as Parquet |

### Submit Training Job (`POST /datasets/{id}/training`)

Creates a job record (`status = 0`) and dispatches the training task to Kafka for asynchronous execution.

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

- `problem_type`: `classification`, `regression`, or `time_series` (see [Time Series Forecasting](time_series.md)).
- `search_algorithm`: `grid_search`, `random_search`, `bayesian_search`, `genetic_algorithm`, or `tpe_search` (default).

### External Database Connectors (`database/*`) { #ket-noi-csdl-ngoai }

Supports 12 database engines: `postgres`, `mysql`, `sqlite`, `mssql`, `snowflake`, `bigquery`, `duckdb`, `clickhouse`, `oracle`, `trino`, `hive`, `redshift`.

| Common Field | Required | Description |
|---|:---:|---|
| `db_type` | Yes | Database type from the list above |
| `database` | Yes | Database name, file path, or `:memory:` (SQLite/DuckDB) |
| `host`, `port` | No | Defaults to `localhost` and the engine's standard port |
| `user`, `password`, `schema_name` | No | Credentials and schema (e.g., `public`) |
| `extra_params` | No | Engine-specific options: Snowflake (`account`, `warehouse`, `role`), MSSQL (`driver`, `trust_server_certificate`), Oracle (`service_name`, `sid`), BigQuery (`cred_file_path`), Hive (`auth`) |

- `POST /datasets/database/table-info`: requires `table_name` and optional `limit` (`1`–`100`, default `10`).
- `POST /datasets/database/import`: requires `table_name`, `data_name`, and optional `description`, `public`.

---

## 4. Inference & Model Deployment (`/inference`) { #4-inference-model-deployment }

`{id}` refers to the **training job ID** (also the model ID). All endpoints require JWT authentication.

| Method | Path | Description |
|---|---|---|
| `GET` | `/inference/jobs` | List training jobs (paginated) |
| `GET` | `/inference/jobs/{id}` | Get detailed pipeline progress and trial results for a job |
| `POST` | `/inference/jobs/{id}/cancel` | Cancel a running training job |
| `GET` | `/inference/models` | List activated models (`activate = 1`) |
| `PUT` | `/inference/models/{id}/activation` | Activate (`1`) or deactivate (`0`) a model |
| `GET` | `/inference/models/{id}/deployment` | Get feature schema, `sample_payload`, and `code_snippets` (`curl`, `python`, `javascript`, `csharp`, `php`) |
| `POST` | `/inference/models/{id}/predict` | Run real-time JSON predictions |
| `POST` | `/inference/models/{id}/predict/file` | Run batch predictions from a CSV/Excel file and download results |
| `GET` | `/inference/models/{id}/export/notebook` | Export a Jupyter Notebook (`.ipynb`) |
| `GET` | `/inference/models/{id}/export/docker` | Export a Docker microservice package (`.zip`) |
| `GET` | `/inference/models/{id}/export/model` | Download the packaged model file (`.pkl`) |

### Pipeline Progress & Trials (`GET /inference/jobs/{id}`)

Returns stage-by-stage execution status and evaluated hyperparameter trials:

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

### Real-Time Prediction (`POST /inference/models/{id}/predict`)

The model must be activated (`activate = 1`; otherwise returns `403`). Every record must include all features in `list_feature` (missing features return `400`).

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

## 5. Notifications (`/notifications`) { #5-thong-bao-notifications-notifications }

Notifications are stored in MongoDB and pushed in real time over MQTT (see [Architecture](architecture.md#thong-bao-realtime-mqtt)).

| Method | Path | Description |
|---|---|---|
| `GET` | `/notifications` | List notifications (`offset` default `0`, `limit` `1`–`50`) |
| `GET` | `/notifications/unread` | List unread notifications |
| `PUT` | `/notifications/{notification_id}/read` | Mark a notification as read |

---

## 6. Supported Models & Metrics

| Problem Type | Supported Models | Valid Metrics |
|---|---|---|
| `classification` | `DecisionTreeClassifier`, `RandomForestClassifier`, `KNeighborsClassifier`, `SVC`, `LogisticRegression`, `GaussianNB` | `accuracy`, `balanced_accuracy`, `precision_macro`, `precision_weighted`, `recall_macro`, `recall_weighted`, `f1_macro`, `f1_weighted` |
| `regression` | `LinearRegression`, `DecisionTreeRegressor`, `RandomForestRegressor`, `GradientBoostingRegressor`, `KNeighborsRegressor`, `Ridge`, `Lasso`, `SVR` | `mse`, `mae`, `mape`, `r2` |
| `time_series` | `Ridge`, `RandomForestRegressor`, `GradientBoostingRegressor` | `mse`, `mae`, `rmse`, `r2` |
