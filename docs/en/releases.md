# Releases

This page summarizes all released versions of **HAutoML**, including major features, improvements, and bug fixes.

---

## v2.2.0 (April 11, 2026) — Distributed Computing

**Major Release: Enhanced distributed processing and performance optimizations**

### Key Features

#### Distributed Computing
- **MapReduce Optimization**: Enhanced multi-node distributed processing architecture.
- **Data Parallelization**: Parallel model training across candidate models.
- **Smart Scheduling**: Locality, Capacity, and Cost-based scheduling with network bandwidth awareness.
- **Fault Tolerance & Timeout**: Automatic job retries and background timeout enforcement.

#### Backend Improvements
- **Account Classification**: Distinguishes direct sign-ups from third-party OAuth accounts.
- **Enhanced Authentication**: Improved authentication and authorization workflows.

#### Frontend Improvements
- **Training Configuration UI**: Interactive training setup with feature suggestions based on problem type.
- **Performance Optimization**: Reduced UI latency and waiting times.
- **Marketplace Interface**: Added a new marketplace interface.

#### Documentation
- Improved platform documentation structure and clarity.

### Team
- **Backend**: @VanAnh-13, @xuanndong
- **Frontend**: @vanhdz74
- **PM**: @DoManhQuang

### Downloads
- **GitHub**: [v2.2.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v2.2.0)

---

## v2.1.0 (December 5, 2025) — Optima Search

**Advanced hyperparameter search algorithms**

### Key Features
- **Advanced Hyperparameter Tuning**: Added Genetic Algorithm (GA) and Bayesian Optimization (BO).
- Improved distributed worker management.
- Basic text preprocessing support.
- Updated UI, Dockerfile, and Docker Compose configurations.

### Hotfixes
- Fixed training launch errors from the models page.

### Team
- **Backend**: @VanAnh-13, @xuanndong
- **Frontend**: @vanhdz74
- **PM**: @DoManhQuang

### Downloads
- **GitHub**: [v2.1.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v2.1.0)

---

## v2.0.0 (October 19, 2025) — MapReduce 1.0

**Published at ISINC 2026**

### Key Features
- **MapReduce 1.0 Architecture**: Initial distributed training framework.
- **MinIO Object Storage**: S3-compatible storage for datasets and model artifacts.
- **Async API**: Asynchronous API execution.
- **Admin Frontend**: Added pagination for admin views.

### Fixes & Optimizations
- Improved `NULL` value handling during training.
- Optimized data queries during model training.

### Team
- **Backend**: @xuanndong
- **Frontend**: @vanhdz74
- **PM**: @DoManhQuang

### Links
- **GitHub**: [v2.0.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v2.0.0)
- **Paper**: [ISINC 2026 Proceedings](https://doi.org/10.1007/978-981-95-1746-6_46)

---

## v1.1.2 (June 21, 2025) — UI Update

**UI and security improvements**

### Features
- Added frontend pagination, loading progress bars, and lab information pages.
- Standardized Docker setup for local `docker compose` execution.

### Security & Hotfixes
- **Security Hotfix**: Prevented admin privilege escalation via the signup endpoint.
- Refactored user signup handling.

### Team
- **Security**: @l3eol3eo
- **Frontend**: @nguyenkhanh0310
- **Hotfix**: @BuiHuyNam
- **PM**: @DoManhQuang

### Downloads
- **GitHub**: [v1.1.2 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.1.2)

---

## v1.1.1 (June 7, 2025) — Quick Hotfix

**Kafka connectivity fix**

### Hotfixes
- Fixed API error when publishing jobs to Kafka.
- Added updated Dockerfile and Docker Compose files.

### Team
- **Hotfix**: @DoManhQuang

### Downloads
- **GitHub**: [v1.1.1 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.1.1)

---

## v1.1.0 (June 3, 2025) — Big Update

**Model deployment and inference support**

### Key Features
- **Model Deployment & Inference API**: Activate, deactivate, and query deployed models via API.
- **Docker Compose**: Bundled Nano, Toolkit, Kafka, and MongoDB services.
- **Model Storage**: Persisted best models in the database.
- **Code Refactor**: Refactored frontend and backend codebases.

### Fixes
- Fixed connectivity between HAutoML Toolkit and Kafka.

### Team
- **Backend**: @BuiHuyNam, @MinhSky17
- **Frontend**: @nguyenkhanh0310
- **Data**: @chuanh1214
- **Automation**: @CongBinh05
- **PM**: @DoManhQuang

### Downloads
- **GitHub**: [v1.1.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.1.0)

---

## v1.0.0 (May 17, 2025) — Initial Release

**Foundation release**

### Core Components
- **HAutoML Nano**: No-code Gradio interface.
- **HAutoML Toolkits**: FastAPI backend server.
- **HAutoML Pro**: End-user web interface.

### Features
- No-code tabular model training, account & dataset management, built-in sample datasets, training history, and admin dashboard.
- Baseline models: SVM, Decision Tree, Random Forest, k-NN, Logistic Regression, Gaussian Naive Bayes.

### Team
- **Backend**: @BuiHuyNam, @MinhSky17
- **Frontend**: @nguyenkhanh0310
- **Data**: @chuanh1214
- **Automation**: @CongBinh05
- **PM**: @DoManhQuang
- **Contributor**: @MinhSky17

### Downloads
- **GitHub**: [v1.0.0 Release](https://github.com/optivisionlab/AutoML/releases/tag/v1.0.0)

---

## Roadmap

### Planned
- [ ] Deep Learning support (TensorFlow, PyTorch)
- [x] Time Series Forecasting (see [Time Series Forecasting](time_series.md))
- [ ] Advanced Ensemble Methods
- [ ] Auto Feature Engineering
- [ ] Explainability tools (SHAP, LIME)
- [ ] GPU acceleration support
- [ ] Multi-language support
- [ ] Advanced monitoring & logging

### Under Consideration
- Federated Learning
- Reinforcement Learning
- Mobile application
- GraphQL API
- Real-time collaboration
- Advanced visualization tools

---

## Version Support Policy

| Version | Status | End of Support |
|---|---|---|
| `v2.2.0` | Latest | Active |
| `v2.0.0` | LTS (Long-term Support) | Oct 2027 |
| `v1.0.0` | End-of-Life | Oct 2024 |

**LTS (Long-term Support)**: Receives security patches and critical bug fixes.

---

## Upgrading

```bash
# Pull latest changes
git pull origin main

# Update Python dependencies (if running from source)
pip install -r src/backend/requirements.txt

# Rebuild Docker images (if using Docker)
cd src/backend/deploy
docker compose down
docker compose up -d --build
```

See [Getting Started](getting_started.md) for full setup instructions.

---

## Bug Reports & Feature Requests

- **Bug Reports**: [GitHub Issues](https://github.com/optivisionlab/AutoML/issues)
- **Feature Requests**: [GitHub Discussions](https://github.com/optivisionlab/AutoML/discussions)
- **Email**: [optivisionlab@fit-haui.edu.vn](mailto:optivisionlab@fit-haui.edu.vn)

