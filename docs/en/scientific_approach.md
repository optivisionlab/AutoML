# Scientific Approach

HAutoML automates the entire tabular machine learning workflow: data preprocessing, cross-validation strategy selection, parallel hyperparameter optimization across candidate models, best-model selection, and artifact packaging for inference.

![AutoML Scientific Workflow](assets/scientific-pipeline.svg)

---

## 1. Supported Problem Types

| Problem Type | Description | Default Ranking Metric |
|---|---|---|
| **Classification (`classification`)** | Discrete label prediction (binary or multiclass) | `accuracy` |
| **Regression (`regression`)** | Continuous numerical prediction | `r2` |
| **Time Series (`time_series`)** | Forecasting future values over time | `rmse` |

---

## 2. Automated Data Preprocessing

HAutoML inspects input columns to automatically detect data types (numeric, categorical, text) and apply appropriate transformations:

- Rows missing the target value are dropped prior to training.
- **Tabular Tasks (Classification / Regression)**: Missing values are imputed, numeric features are scaled, and categorical/text features are encoded inside a unified pipeline. For regression, target values are quantile-binned during splitting to preserve distribution across folds.
- **Time Series Tasks**: Imputation, scaling, and encoding are encapsulated inside each model pipeline and fitted independently per training fold to prevent future data leakage. See [Time Series Forecasting](time_series.md).

---

## 3. Three-Tier Cross-Validation (3-Tier CV) { #3-chien-luoc-kiem-dinh-cheo-ba-bac-3-tier-cv }

To balance evaluation reliability and compute cost, HAutoML automatically selects a cross-validation strategy based on dataset row count:

=== "Classification"

    | Tier | Dataset Size | Strategy |
    |---|---|---|
    | **Tier 1** | ≤ 500 rows | Repeated Stratified K-Fold (5 repeats) |
    | **Tier 2** | 501 – 10,000 rows | Stratified K-Fold |
    | **Tier 3** | > 10,000 rows | 80/20 Holdout split + Stratified K-Fold on the remaining 80% |

    Fold count adapts automatically (between 2 and 5 folds) based on the smallest class size.

=== "Regression"

    | Tier | Dataset Size | Strategy |
    |---|---|---|
    | **Tier 1** | ≤ 500 rows | Repeated Continuous Stratified K-Fold (5 repeats) |
    | **Tier 2** | 501 – 10,000 rows | Continuous Stratified K-Fold |
    | **Tier 3** | > 10,000 rows | 80/20 Holdout split + Continuous Stratified K-Fold |

=== "Time Series"

    | Tier | Dataset Size | Strategy |
    |---|---|---|
    | **Tier 1** | < 200 rows | 3-fold expanding-window time-series split |
    | **Tier 2** | ≥ 200 rows | 5-fold expanding-window time-series split |

    Chronological order is strictly preserved without shuffling.

!!! note "Holdout Set on Large Datasets"
    For datasets exceeding 10,000 rows, the 20% holdout set is excluded from hyperparameter tuning and used solely for final evaluation, ensuring unbiased model selection.

---

## 4. Hyperparameter Optimization & Distributed Training

Each candidate model is tuned independently using one of five search algorithms (**TPE** by default). When running on a **Ray** cluster, candidate models are trained concurrently across processes or machines to minimize turnaround time. See [Hyperparameter Optimization](hpo.md).

---

## 5. Evaluation & Model Selection

| Problem Type | Supported Metrics |
|---|---|
| **Classification** | `accuracy`, `balanced_accuracy`, `precision_macro`, `precision_weighted`, `recall_macro`, `recall_weighted`, `f1_macro`, `f1_weighted` |
| **Regression** | `mse`, `mae`, `mape`, `r2` |
| **Time Series** | `mse`, `mae`, `rmse`, `r2` |

The model achieving the highest performance on the user's chosen metric is selected as the champion model, while scores for all other evaluated models are preserved for comparison.

---

## 6. Packaging & Deployment

The winning model is packaged together with its preprocessing pipeline so incoming prediction payloads receive identical transformations. From this package, users can activate a live prediction API or export a Jupyter Notebook, Docker microservice, or standalone `.pkl` file. See [Backend API](backend_api.md#4-inference-model-deployment).
