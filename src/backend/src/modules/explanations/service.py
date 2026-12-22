# Standard Libraries
import math
import logging
from typing import Any, Callable

# Third-party Libraries
import numpy as np
import pandas as pd
from sklearn.base import clone
from sklearn.pipeline import Pipeline
from sklearn.compose import ColumnTransformer
from sklearn.metrics import confusion_matrix
from sklearn.model_selection import KFold, StratifiedKFold, cross_val_predict

# Local Libraries
from src.core import constants
from src.modules.models.service import ModelService


# Logging
logger = logging.getLogger(__name__)


GLOBAL_METHOD = "permutation_importance"
GLOBAL_MAX_ROWS = 1000
GLOBAL_N_REPEATS = 5
RANDOM_STATE = 42

BACKGROUND_ROWS = 50
LOCAL_MAX_RECORDS = 20
LOCAL_MAX_SAMPLES = 200
LOCAL_DEFAULT_SAMPLES = 64
LOCAL_DEFAULT_TOP_K = 8
# Upper bound on rows sent to the model in one explain call; n_samples is lowered to stay under it
LOCAL_MAX_EVAL_ROWS = 200_000
LOCAL_MIN_SAMPLES = 8

# Feature effects (partial dependence) of the most important columns
EFFECT_TOP_FEATURES = 6
EFFECT_GRID = 20
EFFECT_ROWS = 300
EFFECT_MAX_CATEGORIES = 12
# |Spearman| between grid order and average output needed to call a numeric effect increasing / decreasing
TREND_MIN_CORRELATION = 0.8

# Error analysis: out-of-fold predictions on labelled rows, then the slices where errors concentrate. Every row up to
# ERROR_ROWS (the size below which training uses cross-validation): refitting on a small sample understates models that
# need data, e.g. GaussianNB on rare one-hot categories (35% error on 1,000 rows vs 17% in training CV on 3,600)
ERROR_ROWS = 10_000
ERROR_FOLDS = 5
ERROR_MIN_SLICE = 20
ERROR_MIN_SLICE_SHARE = 0.03
ERROR_TOP_SLICES = 8
ERROR_NUMERIC_BINS = 4
ERROR_MIN_LIFT = 1.2
ERROR_MAX_CONFUSION_CLASSES = 15

# Counterfactuals: smallest set of column changes that moves a prediction to the desired outcome
CF_MAX_CHANGES = 3
CF_DEFAULT_CHANGES = 2
CF_BEAM = 8
CF_MAX_RESULTS = 3
CF_NUMERIC_POINTS = 11


class ExplanationUnavailable(ValueError):
    """
    The model cannot be explained (unsupported problem type, or an artifact saved without background data)
    """


def _round(value: float, digits: int = 6) -> float:
    return round(float(value), digits)


def _json_value(value: Any) -> Any:
    """
    Converts numpy / pandas scalars to JSON-safe Python values; NaN and NaT become None.
    """
    if value is None:
        return None
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating, float)):
        return None if math.isnan(float(value)) else float(value)
    if isinstance(value, (np.bool_,)):
        return bool(value)
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(value, (str, int, bool)):
        return value
    return str(value)


# ---------------------------------------------------------------------------------------------------------------------
# Mapping transformed columns back to the user's columns
# ---------------------------------------------------------------------------------------------------------------------

def _transformer_outputs(transformer: Any, columns: list[str], width: int) -> tuple[list[str], list[int]]:
    """
    Columns that survive a fitted transformer and how many output columns each one produces.
    """
    if isinstance(transformer, str):  # "passthrough"
        return list(columns), [1] * len(columns)

    surviving = list(columns)
    last_step = transformer.steps[-1][1] if isinstance(transformer, Pipeline) else transformer

    if isinstance(transformer, Pipeline) and len(transformer.steps) > 1:
        # Imputers drop columns that were entirely missing at fit time
        try:
            surviving = [str(name) for name in transformer[:-1].get_feature_names_out(columns)]
        except Exception:
            surviving = list(columns)

    if hasattr(last_step, "categories_"):
        widths = [len(categories) for categories in last_step.categories_]
        drop_idx = getattr(last_step, "drop_idx_", None)
        if drop_idx is not None:
            widths = [w - (0 if d is None else 1) for w, d in zip(widths, drop_idx)]
        return surviving, widths

    if len(surviving) == 1:
        return surviving, [width]
    return surviving, [1] * len(surviving)


def column_groups(
    preprocessor: ColumnTransformer | None,
    feature_names: list[str],
    n_outputs: int,
) -> dict[str, list[int]]:
    """
    For each original feature column, the indices of the transformed matrix it produced
    (one numeric column, all one-hot columns of a categorical column, all TF-IDF columns of a text column).
    Columns dropped by the preprocessor map to an empty list.
    """
    names = [str(name) for name in feature_names]
    groups: dict[str, list[int]] = {name: [] for name in names}

    if preprocessor is None:
        if n_outputs != len(names):
            raise ValueError(f"Expected {len(names)} feature columns, got {n_outputs}.")
        for index, name in enumerate(names):
            groups[name].append(index)
        return groups

    fitted_inputs = [str(c) for c in getattr(preprocessor, "feature_names_in_", names)]
    covered = 0

    for name, transformer, columns in preprocessor.transformers_:
        if isinstance(transformer, str) and transformer == "drop":
            continue
        output_slice = preprocessor.output_indices_.get(name)
        if output_slice is None:
            continue
        width = output_slice.stop - output_slice.start
        if width == 0:
            continue

        column_list = list(columns) if not isinstance(columns, str) else [columns]
        column_names = [
            fitted_inputs[c] if isinstance(c, (int, np.integer)) else str(c)
            for c in column_list
        ]

        surviving, widths = _transformer_outputs(transformer, column_names, width)
        if len(surviving) != len(widths) or sum(widths) != width:
            raise ValueError(f"Cannot map the outputs of transformer '{name}' back to its input columns.")

        start = output_slice.start
        for column, column_width in zip(surviving, widths):
            groups.setdefault(column, []).extend(range(start, start + column_width))
            start += column_width
        covered += width

    if covered != n_outputs:
        raise ValueError(f"Mapped {covered} of {n_outputs} transformed columns to the original columns.")

    return {name: groups.get(name, []) for name in names}


# ---------------------------------------------------------------------------------------------------------------------
# Global explanation: permutation importance per original column
# ---------------------------------------------------------------------------------------------------------------------

def _scorer(metric: str, y: np.ndarray) -> Callable[[Any, np.ndarray], float]:
    metric_clean = metric.lower().strip().replace(" ", "_")

    def score(model: Any, X: np.ndarray) -> float:
        value = ModelService.evaluate_holdout(model, X, y, [metric_clean]).get(metric_clean)
        if value is None:
            raise ValueError(f"Metric '{metric}' is not supported for feature importance.")
        return float(value)

    return score


def permutation_importance(
    model: Any,
    X: np.ndarray,
    y: np.ndarray,
    groups: dict[str, list[int]],
    metric: str,
    n_repeats: int = GLOBAL_N_REPEATS,
    random_state: int = RANDOM_STATE,
) -> dict[str, Any]:
    """
    Drop in the metric when all transformed columns of one original column are shuffled together
    (equivalent to shuffling that original column). For error metrics the drop is the increase in error,
    so a larger importance always means the model relies more on the column.
    """
    X = np.asarray(X)
    y = np.asarray(y)
    rng = np.random.default_rng(random_state)
    score = _scorer(metric, y)
    lower_is_better = metric.lower().strip().replace(" ", "_") in constants.LOWER_IS_BETTER_METRICS

    baseline = score(model, X)
    features: list[dict[str, Any]] = []

    for name, indices in groups.items():
        if not indices:
            features.append({"name": name, "importance": 0.0, "std": 0.0})
            continue

        drops = []
        X_perm = X.copy()
        for _ in range(n_repeats):
            order = rng.permutation(X.shape[0])
            X_perm[:, indices] = X[order][:, indices]
            permuted = score(model, X_perm)
            drops.append(permuted - baseline if lower_is_better else baseline - permuted)
        X_perm[:, indices] = X[:, indices]

        features.append({
            "name": name,
            "importance": float(np.mean(drops)),
            "std": float(np.std(drops)),
        })

    positive_total = sum(f["importance"] for f in features if f["importance"] > 0)
    for f in features:
        f["share"] = f["importance"] / positive_total if positive_total > 0 and f["importance"] > 0 else 0.0

    features.sort(key=lambda f: f["importance"], reverse=True)
    return {
        "baseline_score": _round(baseline),
        "features": [
            {
                "name": f["name"],
                "importance": _round(f["importance"]),
                "std": _round(f["std"]),
                "share": _round(f["share"]),
            }
            for f in features
        ],
    }


def explain_global(
    model: Any,
    model_name: str,
    preprocessor: Any,
    feature_names: list[str],
    train_data: tuple[np.ndarray, np.ndarray],
    test_data: tuple[np.ndarray, np.ndarray] | None,
    metric: str,
    n_repeats: int = GLOBAL_N_REPEATS,
    max_rows: int = GLOBAL_MAX_ROWS,
    random_state: int = RANDOM_STATE,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """
    Returns (params, output) of the pipeline's `explain` node. Uses the holdout set when there is one,
    otherwise a sample of the training rows.
    """
    if test_data is not None:
        X, y = test_data
        data_source = "holdout"
    else:
        X, y = train_data
        data_source = "train_sample"

    X = np.asarray(X)
    y = np.asarray(y)
    if X.shape[0] > max_rows:
        rows = np.random.default_rng(random_state).choice(X.shape[0], size=max_rows, replace=False)
        X, y = X[rows], y[rows]

    params = {
        "method": GLOBAL_METHOD,
        "scoring": metric,
        "data": data_source,
        "n_rows": int(X.shape[0]),
        "n_repeats": n_repeats,
        "random_state": random_state,
    }

    column_transformer = getattr(preprocessor, "preprocessor", None)
    groups = column_groups(column_transformer, feature_names, X.shape[1])
    result = permutation_importance(model, X, y, groups, metric, n_repeats=n_repeats, random_state=random_state)

    return params, {"model_name": model_name, **result}


def background_sample(
    df: pd.DataFrame,
    feature_names: list[str],
    target_col: str,
    n_rows: int = BACKGROUND_ROWS,
    random_state: int = RANDOM_STATE,
) -> pd.DataFrame:
    """
    A few training rows (original columns only) kept in the serving artifact as the reference for local explanations
    """
    data = df[df[target_col].notna()] if target_col in df.columns else df
    columns = [c for c in feature_names if c in data.columns]
    data = data[columns]
    if len(data) > n_rows:
        data = data.sample(n=n_rows, random_state=random_state)
    return data.reset_index(drop=True)


# ---------------------------------------------------------------------------------------------------------------------
# Feature effects (partial dependence) and error analysis, computed with the explain node on the original columns
# ---------------------------------------------------------------------------------------------------------------------

def text_columns(preprocessor: Any) -> set[str]:
    """
    Free-text columns (TF-IDF): a grid of whole texts or a slice per text means nothing, so they are skipped.
    """
    transformer = getattr(preprocessor, "preprocessor", None)
    names: set[str] = set()
    for name, _, columns in getattr(transformer, "transformers_", None) or []:
        if str(name).startswith("text_"):
            names.update(str(c) for c in ([columns] if isinstance(columns, str) else list(columns)))
    return names


def raw_sample(
    df: pd.DataFrame,
    feature_names: list[str],
    target_col: str,
    n_rows: int,
    random_state: int = RANDOM_STATE,
) -> tuple[pd.DataFrame, pd.Series]:
    """
    Labelled rows of the original columns (rows without a target are dropped, as in training).
    """
    data = df[df[target_col].notna()]
    if len(data) > n_rows:
        data = data.sample(n=n_rows, random_state=random_state)
    data = data.reset_index(drop=True)
    return data.reindex(columns=feature_names), data[target_col]


def _is_numeric(series: pd.Series) -> bool:
    return pd.api.types.is_numeric_dtype(series) and not pd.api.types.is_bool_dtype(series)


def _format_number(value: float) -> str:
    value = float(value)
    return str(int(value)) if value.is_integer() else f"{value:.4g}"


def _class_labels(model: Any, preprocessor: Any) -> tuple[list[Any], list[str]]:
    """
    The model's classes as it predicts them (encoded) and as the user knows them (decoded, as text).
    """
    classes = list(getattr(model, "classes_", []))
    if not classes:
        raise ValueError("The model does not expose its classes.")
    decoded = [str(label) for label in preprocessor.inverse_transform_target(np.asarray(classes))]
    return classes, decoded


def _effect_value_function(
    model: Any,
    preprocessor: Any,
    problem_type: str,
    y_raw: pd.Series,
) -> tuple[Callable[[pd.DataFrame], np.ndarray], dict[str, Any], float]:
    """
    What a feature effect averages: the probability of one class (the rarest, usually the one users care about),
    or the predicted value. Also returns the spread under which an effect counts as flat.
    """
    if problem_type == constants.ProblemType.CLASSIFICATION:
        classes, decoded = _class_labels(model, preprocessor)
        counts = y_raw.astype(str).value_counts()
        rarest_first = [label for label in reversed(counts.index.tolist()) if label in decoded]
        label = rarest_first[0] if rarest_first else decoded[-1]
        code = classes[decoded.index(label)]

        if hasattr(model, "predict_proba"):
            column = classes.index(code)

            def probability(frame: pd.DataFrame) -> np.ndarray:
                return model.predict_proba(preprocessor.transform(frame))[:, column]

            return probability, {"type": "probability", "class": label}, 0.01

        def predicted_share(frame: pd.DataFrame) -> np.ndarray:
            return (np.asarray(model.predict(preprocessor.transform(frame))) == code).astype(float)

        return predicted_share, {"type": "label", "class": label}, 0.01

    def prediction(frame: pd.DataFrame) -> np.ndarray:
        return np.asarray(model.predict(preprocessor.transform(frame)), dtype=float)

    y_numeric = pd.to_numeric(y_raw, errors="coerce")
    tolerance = 0.02 * float(np.nanstd(y_numeric)) if y_numeric.notna().any() else 0.0
    return prediction, {"type": "prediction", "class": None}, tolerance


def _effect_grid(series: pd.Series) -> tuple[str, list[dict[str, Any]]]:
    """
    Values a column is set to: quantiles (or every value) of a numeric column, the most frequent categories otherwise.
    """
    values = series.dropna()
    if values.empty:
        return "numeric", []

    if _is_numeric(series):
        numbers = values.to_numpy(dtype=float)
        unique = np.unique(numbers)
        if len(unique) <= EFFECT_GRID:
            grid = unique
        else:
            grid = np.unique(np.quantile(numbers, np.linspace(0.05, 0.95, EFFECT_GRID)))
            if np.all(np.mod(unique, 1) == 0):
                grid = np.unique(np.round(grid))
        return "numeric", [{"raw": float(v), "value": _json_value(v)} for v in grid]

    counts = values.value_counts().head(EFFECT_MAX_CATEGORIES)
    return "categorical", [
        {"raw": value, "value": _json_value(value), "share": _round(count / len(series), 4)}
        for value, count in counts.items()
    ]


def _trend(kind: str, averages: np.ndarray, tolerance: float) -> str | None:
    if float(averages.max() - averages.min()) <= tolerance:
        return "flat"
    if kind != "numeric" or len(averages) < 3:
        return None
    ranks = pd.Series(averages).rank().to_numpy()
    if np.std(ranks) == 0:
        return "flat"
    rho = float(np.corrcoef(ranks, np.arange(len(averages)))[0, 1])
    if rho >= TREND_MIN_CORRELATION:
        return "increasing"
    if rho <= -TREND_MIN_CORRELATION:
        return "decreasing"
    return "mixed"


def feature_effects(
    model: Any,
    preprocessor: Any,
    problem_type: str,
    X_raw: pd.DataFrame,
    y_raw: pd.Series,
    features: list[str],
    max_rows: int = EFFECT_ROWS,
    random_state: int = RANDOM_STATE,
) -> dict[str, Any]:
    """
    Partial dependence (Friedman, 2001): the model's average output when every sampled row gets the same value of one
    column, for a grid of values. Shows the direction of a column's effect, which importance alone does not.
    """
    value_fn, explained, tolerance = _effect_value_function(model, preprocessor, problem_type, y_raw)
    rows = X_raw.sample(n=max_rows, random_state=random_state) if len(X_raw) > max_rows else X_raw
    rows = rows.reset_index(drop=True)
    skipped = text_columns(preprocessor)

    effects = []
    for name in features:
        if name in skipped or name not in rows.columns:
            continue
        kind, grid = _effect_grid(X_raw[name])
        if len(grid) < 2:
            continue

        frames = []
        for point in grid:
            frame = rows.copy()
            frame[name] = point["raw"]
            frames.append(frame)
        batch = _align_columns(pd.concat(frames, ignore_index=True), rows)
        averages = value_fn(batch).reshape(len(grid), len(rows)).mean(axis=1)

        effects.append({
            "name": name,
            "kind": kind,
            "trend": _trend(kind, averages, tolerance),
            "spread": _round(averages.max() - averages.min()),
            "max_at": grid[int(np.argmax(averages))]["value"],
            "min_at": grid[int(np.argmin(averages))]["value"],
            "points": [
                {key: v for key, v in {**point, "average": _round(avg)}.items() if key != "raw"}
                for point, avg in zip(grid, averages)
            ],
        })

    return {"explained": explained, "n_rows": int(len(rows)), "features": effects}


def _out_of_fold(
    model: Any, X: np.ndarray, y: np.ndarray, is_classification: bool, folds: int, random_state: int,
) -> tuple[np.ndarray, str]:
    """
    Predictions for rows the model did not see (same model and hyperparameters, refit per fold). Falls back to the
    fitted model's own predictions, which look better than they are, when the model cannot be refit.
    """
    try:
        if is_classification:
            _, counts = np.unique(y, return_counts=True)
            n_splits = int(min(folds, counts.min()))
            if n_splits < 2:
                raise ValueError("a class has fewer than 2 rows")
            cv = StratifiedKFold(n_splits=n_splits, shuffle=True, random_state=random_state)
        else:
            cv = KFold(n_splits=min(folds, len(y)), shuffle=True, random_state=random_state)
        return np.asarray(cross_val_predict(clone(model), X, y, cv=cv)), "out_of_fold"
    except Exception as exc:
        logger.info(f"Out-of-fold predictions unavailable, using in-sample predictions: {exc}")
        return np.asarray(model.predict(X)), "in_sample"


def _slice_labels(series: pd.Series) -> pd.Series:
    """
    One label per row: a quantile range for numeric columns with many values, the value itself otherwise.
    """
    labels = pd.Series("(trống)", index=series.index, dtype=object)
    present = series.notna()

    if _is_numeric(series) and series.nunique(dropna=True) > 2 * ERROR_NUMERIC_BINS:
        codes = pd.qcut(series[present], q=ERROR_NUMERIC_BINS, labels=False, duplicates="drop")
        for code in np.unique(codes):
            members = codes.index[codes == code]
            low, high = series[members].min(), series[members].max()
            labels[members] = f"{_format_number(low)} – {_format_number(high)}"
        return labels

    values = series[present].astype(str)
    frequent = set(values.value_counts().head(EFFECT_MAX_CATEGORIES).index)
    labels[present] = values.where(values.isin(frequent), "(khác)")
    return labels


def error_analysis(
    model: Any,
    preprocessor: Any,
    problem_type: str,
    X_raw: pd.DataFrame,
    y_raw: pd.Series,
    folds: int = ERROR_FOLDS,
    random_state: int = RANDOM_STATE,
) -> dict[str, Any]:
    """
    Where the model is wrong: error rate (classification) or absolute error (regression) per class and per slice of
    each original column, on out-of-fold predictions. Only slices clearly worse than average are kept.
    """
    is_classification = problem_type == constants.ProblemType.CLASSIFICATION
    X_raw = X_raw.reset_index(drop=True)
    y_raw = y_raw.reset_index(drop=True)

    if is_classification:
        labels = y_raw.astype(str)
        encoder = getattr(preprocessor, "target_encoder", None)
        if encoder is not None:
            known = labels.isin({str(c) for c in encoder.classes_}).to_numpy()
            X_raw, labels = X_raw[known].reset_index(drop=True), labels[known].reset_index(drop=True)
            y = encoder.transform(labels)
        else:
            y = labels.to_numpy()
    else:
        numeric = pd.to_numeric(y_raw, errors="coerce")
        keep = numeric.notna().to_numpy()
        X_raw, y = X_raw[keep].reset_index(drop=True), numeric[keep].to_numpy(dtype=float)

    if len(y) < 2 * ERROR_MIN_SLICE:
        raise ValueError(f"Too few labelled rows ({len(y)}) for an error analysis.")

    X = preprocessor.transform(X_raw)
    predicted, source = _out_of_fold(model, X, y, is_classification, folds, random_state)
    errors = (predicted != y).astype(float) if is_classification else np.abs(predicted.astype(float) - y)
    overall = float(errors.mean())
    n_rows = len(y)

    slices = []
    min_rows = max(ERROR_MIN_SLICE, int(math.ceil(ERROR_MIN_SLICE_SHARE * n_rows)))
    skipped = text_columns(preprocessor)
    for name in X_raw.columns:
        if name in skipped:
            continue
        groups = _slice_labels(X_raw[name])
        for label, members in groups.groupby(groups).indices.items():
            count = len(members)
            if count < min_rows or count == n_rows:
                continue
            error = float(errors[members].mean())
            lift = error / overall if overall > 0 else 0.0
            if lift < ERROR_MIN_LIFT:
                continue
            slices.append({
                "feature": str(name),
                "slice": str(label),
                "n": int(count),
                "share": _round(count / n_rows, 4),
                "error": _round(error),
                "lift": _round(lift, 3),
                "_rank": (error - overall) * math.sqrt(count),
            })
    slices.sort(key=lambda s: s["_rank"], reverse=True)
    for entry in slices:
        entry.pop("_rank")

    result: dict[str, Any] = {
        "source": source,
        "n_rows": int(n_rows),
        "metric": "error_rate" if is_classification else "mae",
        "overall": _round(overall),
        "slices": slices[:ERROR_TOP_SLICES],
        "confusion": None,
        "classes": None,
    }

    if is_classification:
        codes = np.unique(np.concatenate([y, predicted]))
        decoded = [str(v) for v in preprocessor.inverse_transform_target(codes)]
        result["classes"] = [
            {
                "label": label,
                "n": int((y == code).sum()),
                "error": _round(float((predicted[y == code] != code).mean())) if (y == code).any() else None,
            }
            for code, label in zip(codes, decoded)
        ]
        if len(codes) <= ERROR_MAX_CONFUSION_CLASSES:
            # rows: actual class, columns: predicted class
            matrix = confusion_matrix(y, predicted, labels=codes)
            result["confusion"] = {"labels": decoded, "matrix": matrix.astype(int).tolist()}

    return result


def explain_extras(
    model: Any,
    preprocessor: Any,
    problem_type: str,
    df: pd.DataFrame,
    feature_names: list[str],
    target_col: str,
    importance: list[dict[str, Any]],
    random_state: int = RANDOM_STATE,
) -> dict[str, Any]:
    """
    Feature effects and error analysis for the explain node. Each part is optional: a failure is reported in
    `warnings` and leaves the other parts (and the feature importance) intact.
    """
    extras: dict[str, Any] = {"effects": None, "errors": None, "warnings": []}
    X_raw, y_raw = raw_sample(df, feature_names, target_col, ERROR_ROWS, random_state)
    top = [f["name"] for f in importance if f.get("share", 0) > 0][:EFFECT_TOP_FEATURES]

    try:
        extras["effects"] = feature_effects(model, preprocessor, problem_type, X_raw, y_raw, top,
                                            random_state=random_state)
    except Exception as exc:
        logger.warning(f"Could not compute feature effects: {exc}", exc_info=True)
        extras["warnings"].append(f"Could not compute feature effects: {exc}")

    try:
        extras["errors"] = error_analysis(model, preprocessor, problem_type, X_raw, y_raw, random_state=random_state)
    except Exception as exc:
        logger.warning(f"Could not compute the error analysis: {exc}", exc_info=True)
        extras["warnings"].append(f"Could not compute the error analysis: {exc}")

    return extras


# ---------------------------------------------------------------------------------------------------------------------
# Local explanation: Shapley values estimated by permutation sampling, on the original columns
# ---------------------------------------------------------------------------------------------------------------------

def _align_columns(frame: pd.DataFrame, background: pd.DataFrame) -> pd.DataFrame:
    """
    Gives the composite rows the background's dtypes so the fitted preprocessor sees the same column types.
    """
    out = frame.copy()
    for column in background.columns:
        if pd.api.types.is_numeric_dtype(background[column]):
            out[column] = pd.to_numeric(out[column], errors="coerce")
        else:
            out[column] = out[column].astype(object)
    return out


def _build_value_function(model: Any, preprocessor: Any, problem_type: str) -> tuple[Callable, dict[str, Any]]:
    """
    The quantity being explained: probability of a class, a 0/1 indicator of a class (no predict_proba),
    or the predicted value (regression).
    """
    if problem_type == constants.ProblemType.CLASSIFICATION:
        classes = list(getattr(model, "classes_", []))
        if hasattr(model, "predict_proba") and classes:

            def value(df: pd.DataFrame, target: Any) -> np.ndarray:
                proba = model.predict_proba(preprocessor.transform(df))
                return proba[:, classes.index(target)]

            return value, {"type": "probability", "description": "probability of the predicted class"}

        def value(df: pd.DataFrame, target: Any) -> np.ndarray:
            return (np.asarray(model.predict(preprocessor.transform(df))) == target).astype(float)

        return value, {"type": "label", "description": "1 if the model predicts this class, 0 otherwise"}

    def value(df: pd.DataFrame, target: Any) -> np.ndarray:
        return np.asarray(model.predict(preprocessor.transform(df)), dtype=float)

    return value, {"type": "prediction", "description": "predicted value"}


def explain_records(
    model: Any,
    preprocessor: Any,
    problem_type: str,
    background: pd.DataFrame | None,
    records: list[dict[str, Any]],
    n_samples: int = LOCAL_DEFAULT_SAMPLES,
    top_k: int = LOCAL_DEFAULT_TOP_K,
    random_state: int = RANDOM_STATE,
    max_eval_rows: int = LOCAL_MAX_EVAL_ROWS,
) -> dict[str, Any]:
    """
    Shapley values of each original column for each record, estimated by permutation sampling
    (Strumbelj & Kononenko, 2014). For every sample a random background row is turned into the record one column at a
    time in a random order; the change in the explained value at each step is credited to that column. The base value is
    the mean over the sampled background rows, so base_value + sum(contributions) + other_features == output_value.
    """
    if problem_type == constants.ProblemType.TIME_SERIES:
        raise ExplanationUnavailable("Explanations are not available for time series models yet.")
    if preprocessor is None or background is None or len(background) == 0:
        raise ExplanationUnavailable(
            "This model was trained before explanations were available. Retrain it to enable explanations."
        )
    if not records:
        return {"explained_output": None, "items": [], "n_samples": 0}

    feature_names = [str(c) for c in background.columns]
    n_features = len(feature_names)
    rows = _align_columns(pd.DataFrame(records).reindex(columns=feature_names), background)

    budget = max_eval_rows // max(1, len(rows) * (n_features + 1))
    k = int(max(LOCAL_MIN_SAMPLES, min(n_samples, budget)))

    value_fn, explained_output = _build_value_function(model, preprocessor, problem_type)
    is_classification = problem_type == constants.ProblemType.CLASSIFICATION
    raw_predictions = np.asarray(model.predict(preprocessor.transform(rows)))
    decoded_predictions = preprocessor.inverse_transform_target(raw_predictions)

    rng = np.random.default_rng(random_state)
    background_values = background.to_numpy(dtype=object)
    items: list[dict[str, Any]] = []

    for i in range(len(rows)):
        x = rows.iloc[i].to_numpy(dtype=object)
        permutations = np.array([rng.permutation(n_features) for _ in range(k)])
        current = background_values[rng.integers(0, len(background_values), size=k)].copy()

        # composite[s, j] is sample j after switching the first s features of its permutation to the record's values
        composite = np.empty((n_features + 1, k, n_features), dtype=object)
        composite[0] = current
        sample_index = np.arange(k)
        for step in range(n_features):
            columns = permutations[:, step]
            current[sample_index, columns] = x[columns]
            composite[step + 1] = current

        frame = _align_columns(pd.DataFrame(composite.reshape(-1, n_features), columns=feature_names), background)
        target = raw_predictions[i] if is_classification else None
        values = value_fn(frame, target).reshape(n_features + 1, k)

        phi = np.zeros(n_features)
        deltas = values[1:] - values[:-1]
        for step in range(n_features):
            np.add.at(phi, permutations[:, step], deltas[step])
        phi /= k

        base_value = float(values[0].mean())
        output_value = float(values[-1][0])

        order = np.argsort(-np.abs(phi), kind="stable")
        shown = order[:top_k]
        contributions = [
            {
                "feature": feature_names[j],
                "value": _json_value(x[j]),
                "contribution": _round(phi[j]),
            }
            for j in shown
        ]
        other = float(phi[order[top_k:]].sum()) if len(order) > top_k else 0.0

        prediction = _json_value(decoded_predictions[i])
        items.append({
            "prediction": prediction,
            "explained_class": (str(prediction) if is_classification else None),
            "base_value": _round(base_value),
            "output_value": _round(output_value),
            "contributions": contributions,
            "other_features": _round(other),
        })

    return {"explained_output": explained_output, "items": items, "n_samples": k}


# ---------------------------------------------------------------------------------------------------------------------
# Counterfactuals: the fewest column changes that give the desired prediction
# ---------------------------------------------------------------------------------------------------------------------

def _counterfactual_candidates(
    background: pd.DataFrame, record: pd.Series, columns: list[str],
) -> tuple[list[tuple[str, Any]], dict[str, float]]:
    """
    Values each column may take, drawn from the training rows (quantiles of numeric columns, observed categories),
    and the scale used to measure how far a numeric change goes.
    """
    candidates: list[tuple[str, Any]] = []
    scales: dict[str, float] = {}
    for name in columns:
        values = background[name].dropna()
        if values.empty:
            continue
        current = record[name]
        if _is_numeric(background[name]):
            numbers = values.to_numpy(dtype=float)
            grid = np.unique(np.quantile(numbers, np.linspace(0, 1, CF_NUMERIC_POINTS)))
            if np.all(np.mod(numbers, 1) == 0):
                grid = np.unique(np.round(grid))
            q1, q3 = np.quantile(numbers, [0.25, 0.75])
            scales[name] = float(q3 - q1) or float(np.std(numbers)) or 1.0
            has_current = current is not None and not pd.isna(current)
            candidates += [
                (name, float(v)) for v in grid
                if not (has_current and math.isclose(float(v), float(current), rel_tol=1e-9, abs_tol=1e-12))
            ]
        else:
            candidates += [(name, v) for v in pd.unique(values) if str(v) != str(current)]
    return candidates, scales


def counterfactual(
    model: Any,
    preprocessor: Any,
    problem_type: str,
    background: pd.DataFrame | None,
    record: dict[str, Any],
    desired_class: str | None = None,
    desired_min: float | None = None,
    desired_max: float | None = None,
    features_to_vary: list[str] | None = None,
    max_changes: int = CF_DEFAULT_CHANGES,
    max_results: int = CF_MAX_RESULTS,
) -> dict[str, Any]:
    """
    Searches, with a beam over the number of changed columns, the smallest changes to a record (values taken from the
    training rows) for which the model predicts the desired class, or a value inside [desired_min, desired_max].
    Describes how the MODEL responds, not what would happen in reality.
    """
    if problem_type == constants.ProblemType.TIME_SERIES:
        raise ExplanationUnavailable("Counterfactuals are not available for time series models yet.")
    if preprocessor is None or background is None or len(background) == 0:
        raise ExplanationUnavailable(
            "This model was trained before explanations were available. Retrain it to enable explanations."
        )

    feature_names = [str(c) for c in background.columns]
    unknown = [c for c in features_to_vary or [] if c not in feature_names]
    if unknown:
        raise ValueError(f"Unknown feature columns: {unknown}")
    max_changes = int(min(max(max_changes, 1), CF_MAX_CHANGES))

    row = _align_columns(pd.DataFrame([record]).reindex(columns=feature_names), background)
    x = row.iloc[0]
    is_classification = problem_type == constants.ProblemType.CLASSIFICATION

    if is_classification:
        classes, decoded = _class_labels(model, preprocessor)
        current_code = np.asarray(model.predict(preprocessor.transform(row)))[0]
        current_label = decoded[classes.index(current_code)]
        has_proba = hasattr(model, "predict_proba")
        if desired_class is None:
            others = [label for label in decoded if label != current_label]
            if len(others) == 1:
                desired = others[0]
            elif has_proba:
                proba = model.predict_proba(preprocessor.transform(row))[0]
                desired = max(others, key=lambda label: proba[decoded.index(label)])
            else:
                raise ValueError(f"desired_class is required for this model. Classes: {decoded}")
        else:
            desired = str(desired_class)
            if desired not in decoded:
                raise ValueError(f"Unknown class '{desired_class}'. Classes: {decoded}")
        code = classes[decoded.index(desired)]
        column = classes.index(code)
        target = {"type": "class", "class": desired}
        explained = "probability" if has_proba else "label"

        def evaluate(frame: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
            transformed = preprocessor.transform(frame)
            predicted = np.asarray(model.predict(transformed))
            score = model.predict_proba(transformed)[:, column] if has_proba else (predicted == code).astype(float)
            return predicted, score, predicted == code
    else:
        if desired_min is None and desired_max is None:
            raise ValueError("desired_min or desired_max is required for regression models.")
        low = -math.inf if desired_min is None else float(desired_min)
        high = math.inf if desired_max is None else float(desired_max)
        if low > high:
            raise ValueError("desired_min must not be greater than desired_max.")
        target = {"type": "range", "min": desired_min, "max": desired_max}
        explained = "prediction"

        def evaluate(frame: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
            predicted = np.asarray(model.predict(preprocessor.transform(frame)), dtype=float)
            distance = np.maximum(low - predicted, 0) + np.maximum(predicted - high, 0)
            return predicted, -distance, (predicted >= low) & (predicted <= high)

    def decode(value: Any) -> Any:
        return _json_value(preprocessor.inverse_transform_target(np.asarray([value]))[0])

    def build(changesets: list[tuple[tuple[str, Any], ...]]) -> pd.DataFrame:
        frame = pd.DataFrame([x.to_dict()] * len(changesets), columns=feature_names)
        for i, changes in enumerate(changesets):
            for name, value in changes:
                frame.at[i, name] = value
        return _align_columns(frame, background)

    original_pred, original_score, original_ok = evaluate(row)
    result: dict[str, Any] = {
        "explained": explained,
        "target": target,
        "original": {"prediction": decode(original_pred[0]), "score": _round(original_score[0])},
        "counterfactuals": [],
        "already_satisfied": bool(original_ok[0]),
        "found": bool(original_ok[0]),
        "evaluated": 0,
    }
    if original_ok[0]:
        return result

    skipped = text_columns(preprocessor)
    columns = [c for c in (features_to_vary or feature_names) if c not in skipped]
    singles, scales = _counterfactual_candidates(background, x, columns)

    def cost(changes: tuple[tuple[str, Any], ...]) -> float:
        total = 0.0
        for name, value in changes:
            current = x[name]
            if name in scales and current is not None and not pd.isna(current):
                total += abs(float(value) - float(current)) / scales[name]
            else:
                total += 1.0
        return total

    frontier: list[tuple[tuple[str, Any], ...]] = [()]
    seen: set = set()
    found: list[dict[str, Any]] = []
    for _ in range(max_changes):
        expansions = []
        for base in frontier:
            used = {name for name, _ in base}
            for name, value in singles:
                if name in used:
                    continue
                changes = tuple(sorted(base + ((name, value),), key=lambda pair: pair[0]))
                key = tuple((n, repr(v)) for n, v in changes)
                if key not in seen:
                    seen.add(key)
                    expansions.append(changes)
        if not expansions:
            break

        predicted, scores, ok = evaluate(build(expansions))
        result["evaluated"] += len(expansions)
        ranked = []
        for changes, pred, score, success in zip(expansions, predicted, scores, ok):
            if success:
                found.append({"changes": changes, "prediction": pred, "score": float(score), "cost": cost(changes)})
            else:
                ranked.append((float(score), -cost(changes), changes))
        if found:  # fewest changes first: stop at the first depth with a solution
            break
        ranked.sort(key=lambda item: (item[0], item[1]), reverse=True)
        frontier = [changes for _, _, changes in ranked[:CF_BEAM]]

    # Cheapest solution per set of changed columns, so the suggestions differ in what they change
    best: dict[tuple[str, ...], dict[str, Any]] = {}
    for solution in found:
        columns_key = tuple(name for name, _ in solution["changes"])
        if columns_key not in best or (solution["cost"], -solution["score"]) < (best[columns_key]["cost"], -best[columns_key]["score"]):
            best[columns_key] = solution

    for solution in sorted(best.values(), key=lambda s: (s["cost"], -s["score"]))[:max_results]:
        result["counterfactuals"].append({
            "changes": [
                {"feature": name, "from": _json_value(x[name]), "to": _json_value(value)}
                for name, value in solution["changes"]
            ],
            "prediction": decode(solution["prediction"]),
            "score": _round(solution["score"]),
        })
    result["found"] = bool(result["counterfactuals"])
    return result
