"""
So engine HAutoML với Bảng 2 của bài HAutoML 2.0 (CITA 2025) theo ĐÚNG giao thức của bài đó.

Bảng 2 (CITA) báo balanced accuracy (mean ± std) qua 5-fold stratified CV trên toàn bộ 6 dataset:
Wilt, Adult, Madelon, Digits, Online Gaming (OGB), Student Performance (SP). Benchmark agent thì chấm trên một
tập test 20% cố định, với random search và chọn mô hình theo F1/accuracy, nên hai bảng không đặt cạnh nhau được.
Lệnh này dựng lại giao thức của CITA trên engine hiện tại:

- Dữ liệu: ghép train + test đã khoá hash của prepare_extra (= toàn bộ dataset, không đổi giá trị nào), rồi chia
  5 fold phân tầng theo target (seed 42, không cần sklearn). Feature lấy như oracle của benchmark
  (engine_baseline.oracle_tasks): Student bỏ StudentID và GPA (GPA làm lộ target), Gaming theo ca G08.
- Mỗi fold: upload phần train của fold lên tài khoản (một lần, dùng chung cho mọi thuật toán), train bằng
  thuật toán dò siêu tham số đã chọn (mặc định bayesian_search và genetic_algorithm), chọn mô hình theo
  balanced_accuracy, max_time 900 s; kích hoạt, predict fold giữ lại, chấm, rồi TẮT model.
- Báo mean ± std (độ lệch chuẩn mẫu, n-1) qua 5 fold cho từng (thuật toán, dataset), cạnh số của CITA.

Dùng backend thật (tốn tài nguyên worker), KHÔNG dùng LLM. Upload 30 dataset và tạo tới 60 job: chạy bằng một
TÀI KHOẢN RIÊNG (AGENT_USER / AGENT_PASSWORD) để không làm dài danh sách dataset/job của tài khoản benchmark agent.
Chạy lại cùng --id thì bỏ qua fold đã xong (kể cả dataset đã upload), nên ngắt giữa chừng không mất gì.

    $PY benchmark/bench.py cita-cv --id cita-01                  # chạy (hoặc chạy tiếp) rồi in bảng
    $PY benchmark/bench.py cita-cv --id cita-01 --report-only    # chỉ in bảng từ kết quả đã có
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import random
import statistics as st
from datetime import datetime, timezone
from pathlib import Path

from benchmark.common import ARTIFACTS

DATASETS = ("wilt", "adult", "madelon", "digits", "gaming", "student")
ALGORITHMS = ("bayesian_search", "genetic_algorithm")
METRIC = "balanced_accuracy"
FOLDS = 5
SEED = 42
EXTRA_DIR = ARTIFACTS / "datasets" / "extra"
METHOD_PREFIX = "cita_cv"

# Bảng 2 của HAutoML 2.0 (CITA 2025): balanced accuracy (%) mean ± std, 5-fold stratified CV.
CITA_TABLE2 = {
    "wilt":    {"NNI": (91.77, 3.31), "H2O AutoML": (96.41, 1.32), "Auto-sklearn": (87.87, 5.30),
                "HAMLET": (89.18, 10.58), "HAutoML (CITA)": (98.22, 2.59)},
    "adult":   {"NNI": (82.59, 0.41), "H2O AutoML": (83.84, 0.56), "Auto-sklearn": (79.07, 0.44),
                "HAMLET": (80.03, 0.47), "HAutoML (CITA)": (84.55, 0.37)},
    "madelon": {"NNI": (86.80, 1.31), "H2O AutoML": (87.60, 1.62), "Auto-sklearn": (85.80, 2.66),
                "HAMLET": (78.30, 2.12), "HAutoML (CITA)": (89.65, 1.39)},
    "digits":  {"NNI": (97.53, 0.56), "H2O AutoML": (97.54, 0.53), "Auto-sklearn": (98.60, 0.47),
                "HAMLET": (96.26, 1.12), "HAutoML (CITA)": (95.71, 0.76)},
    "gaming":  {"NNI": (90.65, 0.18), "H2O AutoML": (90.71, 0.19), "Auto-sklearn": (91.04, 0.21),
                "HAMLET": (90.48, 0.36), "HAutoML (CITA)": (91.06, 0.44)},
    "student": {"NNI": (55.52, 2.53), "H2O AutoML": (54.60, 3.24), "Auto-sklearn": (53.89, 2.12),
                "HAMLET": (53.34, 8.16), "HAutoML (CITA)": (56.66, 9.89)},
}
DATASET_LABEL = {"wilt": "Wilt", "adult": "Adult", "madelon": "Madelon", "digits": "Digits",
                 "gaming": "OGB (Gaming)", "student": "SP (Student)"}


# --------------------------------------------------------------------------- dữ liệu và fold (không gọi backend)

def read_full(dataset: str, extra_dir: Path = EXTRA_DIR) -> tuple[list[str], list[list[str]]]:
    """Header và toàn bộ dòng = train rồi test của prepare_extra, giữ nguyên chuỗi giá trị."""
    header: list[str] | None = None
    rows: list[list[str]] = []
    for part in ("train", "test"):
        with (extra_dir / f"{dataset}_{part}.csv").open(newline="", encoding="utf-8") as f:
            reader = csv.reader(f)
            head = next(reader)
            if header is None:
                header = head
            elif head != header:
                raise ValueError(f"{dataset}: header của train và test khác nhau")
            rows.extend(reader)
    assert header is not None
    return header, rows


def stratified_folds(labels: list[str], k: int = FOLDS, seed: int = SEED) -> list[int]:
    """Fold (0..k-1) của từng dòng: trong mỗi lớp xáo trộn cố định theo seed rồi chia vòng tròn, nên mỗi fold
    có tỷ lệ lớp gần như toàn bộ dữ liệu và cỡ fold lệch nhau tối đa vài dòng. Tất định, không cần sklearn."""
    rng = random.Random(seed)
    fold = [-1] * len(labels)
    by_class: dict[str, list[int]] = {}
    for i, label in enumerate(labels):
        by_class.setdefault(label, []).append(i)
    offset = 0
    for label in sorted(by_class):
        members = by_class[label]
        rng.shuffle(members)
        for j, i in enumerate(members):
            fold[i] = (offset + j) % k
        offset += len(members)  # lớp sau bắt đầu ở fold kế tiếp: cỡ các fold cân hơn
    return fold


def to_csv_bytes(header: list[str], rows: list[list[str]]) -> bytes:
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(rows)
    return buffer.getvalue().encode("utf-8")


def fold_split(header: list[str], rows: list[list[str]], target: str, k: int = FOLDS,
               seed: int = SEED) -> list[tuple[list[list[str]], list[list[str]]]]:
    """[(train_rows, test_rows)] cho từng fold."""
    column = header.index(target)
    fold = stratified_folds([r[column] for r in rows], k, seed)
    return [([r for r, f in zip(rows, fold) if f != i], [r for r, f in zip(rows, fold) if f == i]) for i in range(k)]


# --------------------------------------------------------------------------- báo cáo (không gọi backend)

def collect(root: Path) -> dict:
    """{thuật toán: {dataset: [balanced accuracy (%) từng fold đã xong]}} từ các metrics.json của đợt."""
    out: dict = {}
    for path in sorted(root.glob(f"{METHOD_PREFIX}_*/*_f*/metrics.json")):
        record = json.loads(path.read_text(encoding="utf-8"))
        if record.get("status") != "ok":
            continue
        out.setdefault(record["algorithm"], {}).setdefault(record["dataset"], []).append(
            100.0 * record["metrics"][METRIC])
    return out


def summarize(results: dict, folds: int = FOLDS) -> str:
    """Bảng markdown: 5 hệ của CITA + engine hiện tại theo từng thuật toán; mean ± std (n-1) qua các fold."""
    algorithms = [a for a in ALGORITHMS if a in results] + sorted(set(results) - set(ALGORITHMS))
    systems = list(next(iter(CITA_TABLE2.values())))
    head = ["Dataset", *systems, *[f"Engine hiện tại, {a}" for a in algorithms]]
    lines = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    for ds in DATASETS:
        cells = [DATASET_LABEL[ds]] + [f"{m:.2f} ± {s:.2f}" for m, s in CITA_TABLE2[ds].values()]
        for a in algorithms:
            values = results.get(a, {}).get(ds, [])
            if not values:
                cells.append("—")
                continue
            sd = st.stdev(values) if len(values) > 1 else 0.0
            note = "" if len(values) == folds else f" ({len(values)}/{folds} fold)"
            cells.append(f"{st.mean(values):.2f} ± {sd:.2f}{note}")
        lines.append("| " + " | ".join(cells) + " |")
    lines += ["", f"Balanced accuracy (%), {folds}-fold stratified CV trên toàn bộ dataset; std là độ lệch chuẩn "
              "mẫu qua các fold. Cột CITA chép từ Bảng 2 của bài HAutoML 2.0; cột engine do lệnh cita-cv đo."]
    return "\n".join(lines)


# --------------------------------------------------------------------------- chạy trên backend

def _upload(api, state_path: Path, state: dict, key: str, data_name: str, content: bytes,
            rows: int, columns: set[str]) -> str:
    from benchmark.setup_account import _check_schema

    if state.get(key):
        return state[key]
    result = api.upload_dataset_content(data_name, f"{data_name}.csv", content)
    dataset_id = result.get("_id") or result.get("id")
    if not dataset_id:
        raise RuntimeError(f"Upload {data_name} không trả ID: {result}")
    _check_schema(api, dataset_id, rows, columns)
    state[key] = dataset_id
    state_path.write_text(json.dumps(state, indent=1), encoding="utf-8")
    return dataset_id


def run(cfg: dict, cases_doc: dict, run_id: str, algorithms: list[str], datasets: list[str],
        max_time: int, folds: int = FOLDS) -> Path:
    from agent import tools
    from agent.api_client import HAutoMLClient

    from benchmark.auth import install_reauthentication
    from benchmark.engine_baseline import _restore_if_left_on, oracle_tasks, run_one
    from benchmark.protocol import file_hash
    from benchmark.runner import assert_idle

    unknown = sorted(set(datasets) - set(DATASETS))
    if unknown:
        raise ValueError(f"Dataset không thuộc Bảng 2 của CITA: {unknown}")
    tasks = oracle_tasks(cases_doc)
    root = ARTIFACTS / "baselines" / run_id
    root.mkdir(parents=True, exist_ok=True)
    state_path = root / f"{METHOD_PREFIX}_uploads.json"
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {}
    max_wait = float(cfg.get("max_wait_seconds", 600)) + float(max_time)

    with HAutoMLClient() as api:
        login = tools.ensure_login(api)
        if not login.get("ok"):
            raise SystemExit(f"Không đăng nhập được: {login.get('error')}")
        install_reauthentication(api)
        for path in sorted(root.glob(f"{METHOD_PREFIX}_*/*/metrics.json")):
            _restore_if_left_on(api, path)
        for dataset in datasets:
            base_task = tasks[dataset]
            header, rows = read_full(dataset)
            sources = {p.name: file_hash(p) for p in (EXTRA_DIR / f"{dataset}_train.csv",
                                                      EXTRA_DIR / f"{dataset}_test.csv")}
            for k, (train_rows, test_rows) in enumerate(fold_split(header, rows, base_task["target"], folds), 1):
                fold_dir = root / f"{METHOD_PREFIX}_folds" / f"{dataset}_f{k}"
                fold_dir.mkdir(parents=True, exist_ok=True)
                train_bytes = to_csv_bytes(header, train_rows)
                test_path = fold_dir / "fold_test.csv"
                test_path.write_bytes(to_csv_bytes(header, test_rows))
                for algorithm in algorithms:
                    out = root / f"{METHOD_PREFIX}_{algorithm}" / f"{dataset}_f{k}"
                    if (out / "metrics.json").exists():
                        print(f"  = {algorithm}/{dataset} fold {k}: đã có, bỏ qua")
                        continue
                    print(f"  ▶ {algorithm}/{dataset} fold {k}/{folds} "
                          f"({len(train_rows)} dòng train, {len(test_rows)} dòng chấm)")
                    assert_idle(api)  # còn job đang chạy thì dừng: không ghi lỗi hạ tầng thành kết quả
                    task = {**base_task, "metric": METRIC, "search_algorithm": algorithm, "max_time": max_time,
                            "problem_type": "classification"}
                    try:
                        dataset_id = _upload(api, state_path, state, f"{dataset}_f{k}",
                                             f"{METHOD_PREFIX}_{dataset}_f{k}", train_bytes,
                                             len(train_rows), set(header))
                        result = run_one(api, task, dataset_id, test_path, max_wait)
                    except Exception as error:  # noqa: BLE001 - một fold lỗi được ghi lại, không dừng cả đợt
                        result = {"status": "error", "error": f"{type(error).__name__}: {error}"}
                    out.mkdir(parents=True, exist_ok=True)
                    y_true, y_pred = result.pop("y_true", None), result.pop("y_pred", None)
                    if y_true is not None:
                        with (out / "predictions.csv").open("w", newline="", encoding="utf-8") as f:
                            writer = csv.writer(f)
                            writer.writerow(["row", "y_true", "y_pred"])
                            writer.writerows((i, a, p) for i, (a, p) in enumerate(zip(y_true, y_pred)))
                    record = {"method": f"{METHOD_PREFIX}_{algorithm}", "algorithm": algorithm, "dataset": dataset,
                              "fold": k, "folds": folds, "seed": SEED, "run_id": run_id,
                              "time_budget_seconds": max_time, "oracle_case": base_task["case_id"],
                              "config": {key: task[key] for key in ("target", "features", "metric", "problem_type",
                                                                    "search_algorithm", "max_time")},
                              "n_train": len(train_rows), "n_test": len(test_rows),
                              "fold_train_sha256": hashlib.sha256(train_bytes).hexdigest(),
                              "fold_test_sha256": file_hash(test_path), "source_sha256": sources,
                              "finished_at": datetime.now(timezone.utc).isoformat(), **result}
                    (out / "metrics.json").write_text(json.dumps(record, ensure_ascii=False, indent=1, default=str),
                                                      encoding="utf-8")
                    score = record.get("metrics", {}).get(METRIC)
                    print(f"    {record['status']} " + (f"{METRIC}={score:.4f}" if score is not None
                                                        else str(record.get("error") or "")))
                    if record.get("deactivated") is False:
                        print(f"    CẢNH BÁO: chưa tắt lại được model job {record.get('job_id')}; chạy lại lệnh.")
    return root


def report(run_id: str) -> str:
    root = ARTIFACTS / "baselines" / run_id
    if not root.is_dir():
        raise SystemExit(f"Chưa có kết quả cho --id {run_id} ({root}). Chạy `cita-cv --id {run_id}` trước.")
    table = summarize(collect(root))
    (root / f"{METHOD_PREFIX}_summary.md").write_text(table + "\n", encoding="utf-8")
    return table
