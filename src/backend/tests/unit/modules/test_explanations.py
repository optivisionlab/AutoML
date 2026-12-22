import unittest

import numpy as np
import pandas as pd
from sklearn.linear_model import LinearRegression, LogisticRegression
from sklearn.svm import SVC
from sklearn.tree import DecisionTreeClassifier

from src.core import constants
from src.modules.explanations import (
    ExplanationUnavailable,
    background_sample,
    column_groups,
    counterfactual,
    error_analysis,
    explain_extras,
    explain_global,
    explain_records,
    feature_effects,
    permutation_importance,
)
from src.modules.preprocessing import FittedPreprocessor
from src.modules.preprocessing.utils import build_feature_column_transformer


def _mixed_frame(n: int = 300, seed: int = 0) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    words = [f"token{i}" for i in range(80)]
    return pd.DataFrame({
        "x1": rng.normal(size=n),
        "x2": rng.normal(size=n),
        "color": rng.choice(["red", "green", "blue"], size=n),
        "note": [" ".join(rng.choice(words, size=3)) for _ in range(n)],
    })


def _fitted(df: pd.DataFrame, numeric, categorical, text, target_name="y", problem_type=constants.ProblemType.CLASSIFICATION):
    transformer = build_feature_column_transformer(numeric, categorical, text)
    features = numeric + categorical + text
    transformer.fit(df[features])
    return FittedPreprocessor(
        feature_names=features,
        target_name=target_name,
        problem_type=problem_type,
        preprocessor=transformer,
    )


class TestColumnGroups(unittest.TestCase):
    def test_every_transformed_column_maps_to_exactly_one_original_column(self):
        df = _mixed_frame()
        prep = _fitted(df, ["x1", "x2"], ["color"], ["note"])
        X = prep.transform(df)

        groups = column_groups(prep.preprocessor, prep.feature_names, X.shape[1])

        self.assertEqual(list(groups), ["x1", "x2", "color", "note"])
        self.assertEqual(len(groups["x1"]), 1)
        self.assertEqual(len(groups["x2"]), 1)
        self.assertEqual(len(groups["color"]), 3)  # one-hot: red, green, blue
        self.assertGreater(len(groups["note"]), 1)  # TF-IDF vocabulary
        all_indices = sorted(i for idx in groups.values() for i in idx)
        self.assertEqual(all_indices, list(range(X.shape[1])))

    def test_without_preprocessor_each_column_is_its_own_group(self):
        groups = column_groups(None, ["a", "b"], 2)
        self.assertEqual(groups, {"a": [0], "b": [1]})

    def test_mismatched_width_raises(self):
        with self.assertRaises(ValueError):
            column_groups(None, ["a", "b"], 3)


class TestPermutationImportance(unittest.TestCase):
    def test_informative_column_ranks_first_and_shares_sum_to_one(self):
        rng = np.random.default_rng(1)
        X = rng.normal(size=(400, 3))
        y = (X[:, 0] > 0).astype(int)
        model = DecisionTreeClassifier(max_depth=1, random_state=0).fit(X, y)

        result = permutation_importance(model, X, y, {"a": [0], "b": [1], "c": [2]}, "accuracy")

        names = [f["name"] for f in result["features"]]
        self.assertEqual(names[0], "a")
        self.assertEqual(result["baseline_score"], 1.0)
        self.assertGreater(result["features"][0]["importance"], 0.3)
        self.assertEqual(result["features"][1]["importance"], 0.0)
        self.assertAlmostEqual(sum(f["share"] for f in result["features"]), 1.0, places=5)

    def test_error_metric_reports_increase_in_error_as_positive_importance(self):
        rng = np.random.default_rng(2)
        X = rng.normal(size=(300, 2))
        y = 3.0 * X[:, 0] + 0.01 * rng.normal(size=300)
        model = LinearRegression().fit(X, y)

        result = permutation_importance(model, X, y, {"signal": [0], "noise": [1]}, "mse")

        self.assertEqual(result["features"][0]["name"], "signal")
        self.assertGreater(result["features"][0]["importance"], 1.0)
        self.assertGreaterEqual(result["baseline_score"], 0.0)

    def test_column_without_outputs_has_zero_importance(self):
        X = np.array([[0.0], [1.0], [0.0], [1.0]])
        y = np.array([0, 1, 0, 1])
        model = DecisionTreeClassifier().fit(X, y)

        result = permutation_importance(model, X, y, {"a": [0], "dropped": []}, "accuracy")

        dropped = next(f for f in result["features"] if f["name"] == "dropped")
        self.assertEqual(dropped, {"name": "dropped", "importance": 0.0, "std": 0.0, "share": 0.0})


class TestExplainGlobal(unittest.TestCase):
    def setUp(self):
        df = _mixed_frame(500)
        df["y"] = (df["x1"] > 0).astype(int)
        self.prep = _fitted(df, ["x1", "x2"], ["color"], [])
        self.X = self.prep.transform(df)
        self.y = df["y"].to_numpy()
        self.model = DecisionTreeClassifier(max_depth=2, random_state=0).fit(self.X, self.y)

    def test_uses_train_sample_without_holdout_and_caps_rows(self):
        params, output = explain_global(
            self.model, "DecisionTreeClassifier", self.prep, self.prep.feature_names,
            train_data=(self.X, self.y), test_data=None, metric="accuracy", max_rows=200,
        )

        self.assertEqual(params, {
            "method": "permutation_importance",
            "scoring": "accuracy",
            "data": "train_sample",
            "n_rows": 200,
            "n_repeats": 5,
            "random_state": 42,
        })
        self.assertEqual(output["model_name"], "DecisionTreeClassifier")
        self.assertEqual(output["features"][0]["name"], "x1")
        self.assertEqual({f["name"] for f in output["features"]}, {"x1", "x2", "color"})

    def test_uses_holdout_when_available(self):
        params, _ = explain_global(
            self.model, "DecisionTreeClassifier", self.prep, self.prep.feature_names,
            train_data=(self.X, self.y), test_data=(self.X[:50], self.y[:50]), metric="accuracy",
        )
        self.assertEqual(params["data"], "holdout")
        self.assertEqual(params["n_rows"], 50)


class TestBackgroundSample(unittest.TestCase):
    def test_keeps_feature_columns_of_labelled_rows_only(self):
        df = pd.DataFrame({"a": range(100), "b": range(100), "target": [None] * 10 + list(range(90))})
        bg = background_sample(df, ["a", "b"], "target", n_rows=20)

        self.assertEqual(list(bg.columns), ["a", "b"])
        self.assertEqual(len(bg), 20)
        self.assertTrue((bg["a"] >= 10).all())


class TestExplainRecords(unittest.TestCase):
    def _classification_setup(self, model):
        df = _mixed_frame(400)
        df["y"] = np.where(df["x1"] > 0, "yes", "no")
        prep = _fitted(df, ["x1", "x2"], ["color"], [], target_name="y")
        from sklearn.preprocessing import LabelEncoder
        prep.target_encoder = LabelEncoder().fit(df["y"].astype(str))
        y = prep.target_encoder.transform(df["y"].astype(str))
        model.fit(prep.transform(df), y)
        background = background_sample(df, prep.feature_names, "y")
        records = df[prep.feature_names].head(3).to_dict(orient="records")
        return prep, background, records

    def test_contributions_add_up_to_the_explained_probability(self):
        model = LogisticRegression()
        prep, background, records = self._classification_setup(model)

        result = explain_records(model, prep, constants.ProblemType.CLASSIFICATION, background, records,
                                 n_samples=32, top_k=2)

        self.assertEqual(result["explained_output"]["type"], "probability")
        self.assertEqual(result["n_samples"], 32)
        self.assertEqual(len(result["items"]), 3)
        for item in result["items"]:
            self.assertIn(item["prediction"], ["yes", "no"])
            self.assertEqual(item["explained_class"], item["prediction"])
            self.assertEqual(len(item["contributions"]), 2)
            total = item["base_value"] + sum(c["contribution"] for c in item["contributions"]) + item["other_features"]
            self.assertAlmostEqual(total, item["output_value"], places=4)
            self.assertGreaterEqual(item["output_value"], 0.5)  # probability of the predicted class

    def test_unused_column_gets_exactly_zero(self):
        model = DecisionTreeClassifier(max_depth=1, random_state=0)
        prep, background, records = self._classification_setup(model)

        result = explain_records(model, prep, constants.ProblemType.CLASSIFICATION, background, records,
                                 n_samples=16, top_k=3)

        for item in result["items"]:
            by_name = {c["feature"]: c["contribution"] for c in item["contributions"]}
            self.assertEqual(by_name["x2"], 0.0)
            self.assertEqual(by_name["color"], 0.0)
            self.assertIn(item["contributions"][0]["feature"], ["x1"])

    def test_model_without_predict_proba_explains_the_label(self):
        model = SVC()
        prep, background, records = self._classification_setup(model)

        result = explain_records(model, prep, constants.ProblemType.CLASSIFICATION, background, records[:1],
                                 n_samples=8)

        item = result["items"][0]
        self.assertEqual(result["explained_output"]["type"], "label")
        self.assertEqual(item["output_value"], 1.0)

    def test_regression_explains_the_predicted_value(self):
        df = _mixed_frame(200)
        df["y"] = 2.0 * df["x1"] - df["x2"]
        prep = _fitted(df, ["x1", "x2"], ["color"], [], target_name="y", problem_type=constants.ProblemType.REGRESSION)
        model = LinearRegression().fit(prep.transform(df), df["y"])
        background = background_sample(df, prep.feature_names, "y")
        records = [{"x1": 1.5, "x2": -0.5, "color": "red"}]

        result = explain_records(model, prep, constants.ProblemType.REGRESSION, background, records, n_samples=16)

        item = result["items"][0]
        self.assertEqual(result["explained_output"]["type"], "prediction")
        self.assertIsNone(item["explained_class"])
        self.assertAlmostEqual(item["output_value"], 3.5, places=3)
        total = item["base_value"] + sum(c["contribution"] for c in item["contributions"]) + item["other_features"]
        self.assertAlmostEqual(total, item["output_value"], places=4)
        self.assertEqual(item["contributions"][0]["feature"], "x1")
        self.assertEqual(item["contributions"][0]["value"], 1.5)

    def test_sample_count_is_lowered_to_stay_within_the_row_budget(self):
        model = LogisticRegression()
        prep, background, records = self._classification_setup(model)

        result = explain_records(model, prep, constants.ProblemType.CLASSIFICATION, background, records,
                                 n_samples=200, max_eval_rows=3 * 4 * 10)

        self.assertEqual(result["n_samples"], 10)

    def test_old_artifact_without_background_is_unavailable(self):
        model = LogisticRegression()
        prep, _, records = self._classification_setup(model)

        with self.assertRaises(ExplanationUnavailable):
            explain_records(model, prep, constants.ProblemType.CLASSIFICATION, None, records)

    def test_time_series_is_unavailable(self):
        with self.assertRaises(ExplanationUnavailable):
            explain_records(object(), object(), constants.ProblemType.TIME_SERIES, pd.DataFrame({"a": [1]}), [{"a": 1}])


def _classified(df: pd.DataFrame, model, numeric=("x1", "x2"), categorical=("color",), text=()):
    """Fits model on df (target column y, labels as text) the way training does."""
    from sklearn.preprocessing import LabelEncoder

    prep = _fitted(df, list(numeric), list(categorical), list(text), target_name="y")
    prep.target_encoder = LabelEncoder().fit(df["y"].astype(str))
    model.fit(prep.transform(df), prep.target_encoder.transform(df["y"].astype(str)))
    return prep


class _NoCloneModel:
    """A fitted model sklearn cannot clone (no get_params), and without classes_."""

    def __init__(self, model):
        self._model = model

    def predict(self, X):
        return self._model.predict(X)


class TestFeatureEffects(unittest.TestCase):
    def test_classification_effect_follows_the_rare_class_probability(self):
        df = _mixed_frame(400)
        df["y"] = np.where(df["x1"] > 0.8, "yes", "no")   # "yes" is the rare class
        model = LogisticRegression()
        prep = _classified(df, model, text=("note",))

        result = feature_effects(model, prep, constants.ProblemType.CLASSIFICATION, df[prep.feature_names], df["y"],
                                 ["x1", "x2", "color", "note"], max_rows=100)

        self.assertEqual(result["explained"], {"type": "probability", "class": "yes"})
        self.assertEqual(result["n_rows"], 100)
        by_name = {f["name"]: f for f in result["features"]}
        self.assertNotIn("note", by_name)                    # free text is skipped
        x1 = by_name["x1"]
        self.assertEqual(x1["kind"], "numeric")
        self.assertEqual(x1["trend"], "increasing")
        self.assertLessEqual(len(x1["points"]), 20)
        averages = [p["average"] for p in x1["points"]]
        self.assertGreater(averages[-1], averages[0])
        self.assertEqual(x1["max_at"], x1["points"][-1]["value"])
        color = by_name["color"]
        self.assertEqual(color["kind"], "categorical")
        self.assertEqual({p["value"] for p in color["points"]}, {"red", "green", "blue"})
        self.assertAlmostEqual(sum(p["share"] for p in color["points"]), 1.0, places=3)

    def test_regression_effect_is_decreasing_and_unused_column_is_flat(self):
        df = _mixed_frame(300)
        df["y"] = -3.0 * df["x1"]
        prep = _fitted(df, ["x1", "x2"], ["color"], [], target_name="y", problem_type=constants.ProblemType.REGRESSION)
        model = LinearRegression().fit(prep.transform(df), df["y"])

        result = feature_effects(model, prep, constants.ProblemType.REGRESSION, df[prep.feature_names], df["y"],
                                 ["x1", "x2"])

        self.assertEqual(result["explained"]["type"], "prediction")
        by_name = {f["name"]: f for f in result["features"]}
        self.assertEqual(by_name["x1"]["trend"], "decreasing")
        self.assertEqual(by_name["x2"]["trend"], "flat")


class TestErrorAnalysis(unittest.TestCase):
    def _noisy_red(self, model):
        """Label follows x1 except for red rows, where it is random: the model must be wrong there."""
        df = _mixed_frame(600, seed=1)
        rng = np.random.default_rng(3)
        clean = np.where(df["x1"] > 0, "yes", "no")
        df["y"] = np.where(df["color"] == "red", rng.choice(["yes", "no"], size=len(df)), clean)
        return df, _classified(df, model)

    def test_finds_the_slice_where_the_model_is_wrong(self):
        model = LogisticRegression()
        df, prep = self._noisy_red(model)

        result = error_analysis(model, prep, constants.ProblemType.CLASSIFICATION, df[prep.feature_names], df["y"])

        self.assertEqual(result["source"], "out_of_fold")
        self.assertEqual(result["metric"], "error_rate")
        self.assertEqual(result["n_rows"], 600)
        top = result["slices"][0]
        self.assertEqual((top["feature"], top["slice"]), ("color", "red"))
        self.assertGreaterEqual(top["lift"], 1.2)
        self.assertGreater(top["error"], result["overall"])
        self.assertEqual(result["confusion"]["labels"], ["no", "yes"])
        self.assertEqual(sum(map(sum, result["confusion"]["matrix"])), 600)
        wrong = sum(result["confusion"]["matrix"][i][j] for i in range(2) for j in range(2) if i != j)
        self.assertAlmostEqual(wrong / 600, result["overall"], places=6)
        self.assertEqual({c["label"] for c in result["classes"]}, {"no", "yes"})

    def test_numeric_slices_are_value_ranges(self):
        model = LogisticRegression()
        df, prep = self._noisy_red(model)
        result = error_analysis(model, prep, constants.ProblemType.CLASSIFICATION, df[prep.feature_names], df["y"])
        numeric = [s for s in result["slices"] if s["feature"] in ("x1", "x2")]
        for entry in numeric:
            self.assertIn(" – ", entry["slice"])

    def test_model_that_cannot_be_refit_uses_in_sample_predictions(self):
        model = LogisticRegression()
        df, prep = self._noisy_red(model)
        result = error_analysis(_NoCloneModel(model), prep, constants.ProblemType.CLASSIFICATION,
                                df[prep.feature_names], df["y"])
        self.assertEqual(result["source"], "in_sample")

    def test_regression_reports_mean_absolute_error(self):
        df = _mixed_frame(300)
        df["y"] = 2.0 * df["x1"] + np.where(df["color"] == "blue", 5 * np.sin(7 * df["x2"]), 0.0)
        prep = _fitted(df, ["x1", "x2"], ["color"], [], target_name="y", problem_type=constants.ProblemType.REGRESSION)
        model = LinearRegression().fit(prep.transform(df), df["y"])

        result = error_analysis(model, prep, constants.ProblemType.REGRESSION, df[prep.feature_names], df["y"])

        self.assertEqual(result["metric"], "mae")
        self.assertIsNone(result["confusion"])
        self.assertEqual((result["slices"][0]["feature"], result["slices"][0]["slice"]), ("color", "blue"))

    def test_too_few_rows_raises(self):
        model = LogisticRegression()
        df, prep = self._noisy_red(model)
        with self.assertRaises(ValueError):
            error_analysis(model, prep, constants.ProblemType.CLASSIFICATION, df[prep.feature_names].head(10),
                           df["y"].head(10))


class TestExplainExtras(unittest.TestCase):
    def test_a_failing_part_is_reported_and_the_other_part_still_runs(self):
        df = _mixed_frame(300)
        df["y"] = np.where(df["x1"] > 0, "yes", "no")
        model = LogisticRegression()
        prep = _classified(df, model)
        importance = [{"name": "x1", "share": 0.9}, {"name": "color", "share": 0.1}, {"name": "x2", "share": 0.0}]

        ok = explain_extras(model, prep, constants.ProblemType.CLASSIFICATION, df, prep.feature_names, "y", importance)
        self.assertEqual([f["name"] for f in ok["effects"]["features"]], ["x1", "color"])  # share > 0 only
        self.assertIsNotNone(ok["errors"])
        self.assertEqual(ok["warnings"], [])

        broken = explain_extras(_NoCloneModel(model), prep, constants.ProblemType.CLASSIFICATION, df,
                                prep.feature_names, "y", importance)
        self.assertIsNone(broken["effects"])                  # no classes_: effects cannot pick a class
        self.assertIsNotNone(broken["errors"])
        self.assertEqual(len(broken["warnings"]), 1)


class TestCounterfactual(unittest.TestCase):
    def setUp(self):
        self.df = _mixed_frame(400)
        self.df["y"] = np.where(self.df["x1"] > 0, "yes", "no")
        self.model = LogisticRegression()
        self.prep = _classified(self.df, self.model)
        self.background = background_sample(self.df, self.prep.feature_names, "y")
        self.record = {"x1": -1.5, "x2": 0.0, "color": "red"}

    def _run(self, **kwargs):
        return counterfactual(self.model, self.prep, constants.ProblemType.CLASSIFICATION, self.background,
                              self.record, **kwargs)

    def test_finds_the_smallest_change_to_the_other_class(self):
        result = self._run()

        self.assertEqual(result["original"]["prediction"], "no")
        self.assertEqual(result["target"], {"type": "class", "class": "yes"})
        self.assertTrue(result["found"])
        best = result["counterfactuals"][0]
        self.assertEqual(len(best["changes"]), 1)
        change = best["changes"][0]
        self.assertEqual((change["feature"], change["from"]), ("x1", -1.5))
        self.assertGreater(change["to"], 0)
        self.assertEqual(best["prediction"], "yes")
        self.assertGreater(best["score"], 0.5)

    def test_reports_nothing_when_only_irrelevant_columns_may_change(self):
        result = self._run(features_to_vary=["x2", "color"], max_changes=2)
        self.assertFalse(result["found"])
        self.assertEqual(result["counterfactuals"], [])
        self.assertGreater(result["evaluated"], 0)

    def test_already_predicted_class_needs_no_change(self):
        result = self._run(desired_class="no")
        self.assertTrue(result["already_satisfied"])
        self.assertEqual(result["counterfactuals"], [])

    def test_rejects_unknown_class_and_columns(self):
        with self.assertRaises(ValueError):
            self._run(desired_class="maybe")
        with self.assertRaises(ValueError):
            self._run(features_to_vary=["salary"])

    def test_regression_reaches_the_desired_range(self):
        df = _mixed_frame(300)
        df["y"] = 2.0 * df["x1"]
        prep = _fitted(df, ["x1", "x2"], ["color"], [], target_name="y", problem_type=constants.ProblemType.REGRESSION)
        model = LinearRegression().fit(prep.transform(df), df["y"])
        background = background_sample(df, prep.feature_names, "y")

        result = counterfactual(model, prep, constants.ProblemType.REGRESSION, background,
                                {"x1": 0.0, "x2": 0.0, "color": "red"}, desired_min=2.0)

        self.assertTrue(result["found"])
        self.assertGreaterEqual(result["counterfactuals"][0]["prediction"], 2.0)
        self.assertEqual(result["counterfactuals"][0]["changes"][0]["feature"], "x1")
        with self.assertRaises(ValueError):
            counterfactual(model, prep, constants.ProblemType.REGRESSION, background, {"x1": 0.0})

    def test_old_artifact_is_unavailable(self):
        with self.assertRaises(ExplanationUnavailable):
            counterfactual(self.model, self.prep, constants.ProblemType.CLASSIFICATION, None, self.record)


if __name__ == "__main__":
    unittest.main()
