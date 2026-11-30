"""Kiểm phần offline của cita_cv (chia fold, đọc dữ liệu, bảng so với CITA). Không gọi backend, không LLM."""

import json
import sys
from collections import Counter
from pathlib import Path

_REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(_REPO), str(_REPO / "src" / "backend")]

import pytest  # noqa: E402

from benchmark import cita_cv  # noqa: E402
from benchmark.common import load_json  # noqa: E402
from benchmark.engine_baseline import oracle_tasks  # noqa: E402


def test_folds_are_deterministic_disjoint_and_stratified():
    labels = ["a"] * 53 + ["b"] * 31 + ["c"] * 7
    fold = cita_cv.stratified_folds(labels, k=5, seed=42)
    assert fold == cita_cv.stratified_folds(labels, k=5, seed=42)
    assert set(fold) == set(range(5))
    sizes = Counter(fold)
    assert max(sizes.values()) - min(sizes.values()) <= 1
    for label, n in Counter(labels).items():  # mỗi lớp chia đều cho các fold (lệch tối đa 1 dòng)
        per_fold = Counter(f for f, y in zip(fold, labels) if y == label)
        assert max(per_fold.values()) - min(per_fold.get(i, 0) for i in range(5)) <= 1, label


def test_fold_split_covers_every_row_once():
    header = ["x", "y"]
    rows = [[str(i), "pq"[i % 3 == 0]] for i in range(40)]
    splits = cita_cv.fold_split(header, rows, "y", k=5)
    assert len(splits) == 5
    seen = Counter()
    for train, test in splits:
        assert len(train) + len(test) == len(rows)
        assert not ({tuple(r) for r in train} & {tuple(r) for r in test})
        seen.update(tuple(r) for r in test)
    assert all(count == 1 for count in seen.values()) and len(seen) == len(rows)


@pytest.mark.parametrize("dataset", cita_cv.DATASETS)
def test_full_data_is_train_plus_test_of_the_manifest(dataset):
    manifest = load_json(cita_cv.EXTRA_DIR / "manifest_extra.json")["datasets"][dataset]
    header, rows = cita_cv.read_full(dataset)
    assert len(rows) == int(manifest["n_train"]) + int(manifest["n_test"])
    assert manifest["target"] in header


def test_oracle_features_drop_leaking_student_columns():
    tasks = oracle_tasks(load_json(_REPO / "benchmark" / "cases.json"))
    assert set(cita_cv.DATASETS) <= set(tasks)
    assert not {"GPA", "StudentID"} & set(tasks["student"]["features"])


def test_collect_and_summarize(tmp_path):
    for k, score in enumerate((0.90, 0.92, 0.94, 0.96, 0.98), 1):
        out = tmp_path / "cita_cv_bayesian_search" / f"wilt_f{k}"
        out.mkdir(parents=True)
        (out / "metrics.json").write_text(json.dumps({"status": "ok", "algorithm": "bayesian_search",
                                                      "dataset": "wilt", "metrics": {"balanced_accuracy": score}}))
    failed = tmp_path / "cita_cv_bayesian_search" / "adult_f1"
    failed.mkdir(parents=True)
    (failed / "metrics.json").write_text(json.dumps({"status": "error", "algorithm": "bayesian_search",
                                                     "dataset": "adult"}))
    results = cita_cv.collect(tmp_path)
    assert results == {"bayesian_search": {"wilt": pytest.approx([90.0, 92.0, 94.0, 96.0, 98.0])}}
    table = cita_cv.summarize(results)
    assert "| Wilt | 91.77 ± 3.31 |" in table
    assert "94.00 ± 3.16 |" in table          # mean 94, độ lệch chuẩn mẫu sqrt(10) = 3.16
    assert "| Adult |" in table and "—" in table  # fold lỗi không được tính
