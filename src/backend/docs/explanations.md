# Giải thích mô hình (xAI)

Các lời giải thích cho mô hình tốt nhất của một job:

| Trả lời câu hỏi | Phương pháp | Tính lúc nào | Ở đâu |
| --- | --- | --- | --- |
| "Mô hình dựa vào cột nào?" | Tầm quan trọng hoán vị (permutation importance) | Một lần, ngay sau `select_best` | Node `explain`: `output.features` |
| "Cột X tác động theo hướng nào?" | Đồ thị phụ thuộc riêng phần (partial dependence, Friedman 2001) | Cùng lúc | Node `explain`: `output.effects` |
| "Mô hình hay sai ở đâu?" | Lỗi trên dự đoán ngoài fold, theo lớp và theo nhóm giá trị của từng cột | Cùng lúc | Node `explain`: `output.errors` |
| "Vì sao dòng này ra kết quả Y?" | Giá trị Shapley ước lượng bằng lấy mẫu hoán vị (Štrumbelj & Kononenko, 2014) | Mỗi khi gọi API | `POST /api/v1/inference/models/{job_id}/explain` |
| "Cần đổi gì để thành Y?" | Counterfactual: tìm theo chùm (beam search) ít thay đổi nhất | Mỗi khi gọi API | `POST /api/v1/inference/models/{job_id}/counterfactual` |

Node `explain` nằm trong pipeline JSON (`GET /api/v1/inference/jobs/{job_id}`).

Cả hai đều tính **theo cột gốc** của người dùng: các cột one-hot của một cột phân loại, các cột TF-IDF của một cột văn bản được
xử lý cùng nhau như một cột. Chuỗi thời gian chưa được hỗ trợ.

Code: [`src/modules/explanations/service.py`](../src/modules/explanations/service.py). Gọi từ
`TrainingService._explain_best_model()` (node `explain`), `ModelInferenceActor.explain()` và
`ModelInferenceActor.counterfactual()` (API).

## Node `explain` (toàn cục)

Node thứ 8 của pipeline JSON (từ `version` `"2.1.0"`), phụ thuộc `select_best`. Định nghĩa các key chung:
[training-pipeline.md](training-pipeline.md).

- Bước này **không làm hỏng job**: lỗi thì node là `failed` kèm `error`, job vẫn `succeeded`.
- Chuỗi thời gian: node là `skipped`.
- Job cũ dựng lại (`source: "legacy"`): node là `skipped`. Pipeline lưu trước bản `2.1.0` không có key `explain`.
- Frontend/agent: chỉ hiển thị khi `explain.status` là `"succeeded"`.

Cách tính: xáo trộn cùng lúc mọi cột biến đổi của một cột gốc, đo điểm `metric_sort` giảm bao nhiêu (với metric càng nhỏ càng tốt
như `mse`: đo sai số tăng bao nhiêu), lặp `n_repeats` lần. Dữ liệu là tập holdout nếu có (> 10.000 dòng), ngược lại một mẫu
của tập train (tối đa 1.000 dòng).

| Key | Ý nghĩa |
| --- | --- |
| `params.method` | `"permutation_importance"` |
| `params.scoring` | Metric dùng để đo, bằng `model_selection.params.metric_sort` |
| `params.data` | `"holdout"` hoặc `"train_sample"` |
| `params.n_rows` | Số dòng đã dùng |
| `params.n_repeats` | Số lần xáo trộn mỗi cột (`5`) |
| `params.random_state` | Hạt giống ngẫu nhiên (`42`) |
| `output.model_name` | Mô hình được giải thích, bằng `select_best.output.best_model` |
| `output.baseline_score` | Điểm của mô hình trên dữ liệu chưa xáo trộn (metric lỗi ghi giá trị dương) |
| `output.features` | **Mọi cột gốc**, sắp theo `importance` giảm dần |
| `output.features[].name` | Tên cột gốc (cột trong `preprocessing.params.list_feature`) |
| `output.features[].importance` | Mức giảm điểm trung bình khi xáo trộn cột; có thể âm (cột gần như không có ích) |
| `output.features[].std` | Độ lệch chuẩn của `importance` qua các lần xáo trộn |
| `output.features[].share` | Tỉ lệ trên tổng các `importance` dương (0–1), cột có `importance` ≤ 0 là `0`; tổng bằng `1` |

```json
"explain": {
  "name": "Explain model",
  "kind": "explanation",
  "depends_on": ["select_best"],
  "status": "succeeded",
  "started_at": "2026-12-18T03:10:42Z",
  "finished_at": "2026-12-18T03:10:45Z",
  "error": null,
  "params": {"method": "permutation_importance", "scoring": "accuracy", "data": "train_sample",
             "n_rows": 552, "n_repeats": 5, "random_state": 42},
  "output": {
    "model_name": "LogisticRegression",
    "baseline_score": 0.8732,
    "features": [
      {"name": "A8", "importance": 0.184, "std": 0.0121, "share": 0.5526},
      {"name": "A9", "importance": 0.0612, "std": 0.0088, "share": 0.1838},
      "...",
      {"name": "A11", "importance": -0.0011, "std": 0.0013, "share": 0.0}
    ]
  }
}
```

### `output.effects`: cột tác động theo hướng nào

Với tối đa 6 cột quan trọng nhất (`share > 0`, bỏ cột văn bản): gán cùng một giá trị cho cột đó ở mọi dòng của một mẫu 300
dòng, lấy trung bình kết quả của mô hình, lặp cho một lưới giá trị. Cột số: 20 mốc phân vị 5%–95% (hoặc mọi giá trị nếu ít
hơn 20); cột phân loại: 12 giá trị phổ biến nhất. Đây là phản ứng của mô hình, không phải quan hệ nhân quả.

| Key | Ý nghĩa |
| --- | --- |
| `effects.explained.type` | `"probability"`: xác suất của lớp `class`; `"label"`: tỉ lệ dòng được dự đoán là `class` (mô hình không có `predict_proba`); `"prediction"`: giá trị dự đoán (hồi quy) |
| `effects.explained.class` | Lớp được theo dõi: lớp hiếm nhất trong dữ liệu (thường là lớp người dùng quan tâm), `null` với hồi quy |
| `effects.n_rows` | Số dòng trong mẫu |
| `effects.features[]` | Theo thứ tự `importance` |
| `.name`, `.kind` | Tên cột; `"numeric"` hoặc `"categorical"` |
| `.points[]` | `value`, `average` (kết quả trung bình); cột phân loại thêm `share` (tỉ lệ dòng có giá trị đó) |
| `.trend` | Cột số: `"increasing"` / `"decreasing"` (tương quan hạng Spearman với thứ tự lưới ≥ 0,8 / ≤ −0,8), `"mixed"`; mọi cột: `"flat"` khi chênh lệch ≤ 1 điểm phần trăm (hồi quy: ≤ 2% độ lệch chuẩn của mục tiêu). Cột phân loại không phẳng: `null` |
| `.spread` | Chênh lệch giữa `average` lớn nhất và nhỏ nhất |
| `.max_at`, `.min_at` | Giá trị cho `average` lớn nhất / nhỏ nhất |

### `output.errors`: mô hình hay sai ở đâu

Trên mọi dòng có nhãn (tối đa 10.000 dòng, lấy mẫu nếu nhiều hơn): dự đoán ngoài fold (`cross_val_predict`, 5 fold, phân tầng với phân loại) của cùng
mô hình và siêu tham số, nên đo trên dòng mô hình không được học. Mô hình không huấn luyện lại được thì dùng dự đoán của chính
mô hình (`source: "in_sample"`, lạc quan hơn thực tế). Nhóm: cột số chia 4 khoảng theo phân vị, cột phân loại theo giá trị
(12 giá trị phổ biến nhất, còn lại là `"(khác)"`, ô trống là `"(trống)"`). Chỉ giữ nhóm có ít nhất 20 dòng và 3% mẫu, lỗi gấp
≥ 1,2 lần mức chung; sắp theo `(lỗi nhóm − lỗi chung) × √số dòng`, lấy 8.

| Key | Ý nghĩa |
| --- | --- |
| `errors.source` | `"out_of_fold"` hoặc `"in_sample"` |
| `errors.n_rows` | Số dòng đã đo |
| `errors.metric` | `"error_rate"` (phân loại: tỉ lệ dự đoán sai) hoặc `"mae"` (hồi quy) |
| `errors.overall` | Lỗi trên toàn mẫu |
| `errors.slices[]` | `feature`, `slice` (giá trị, hoặc khoảng `"a – b"` của cột số), `n`, `share`, `error`, `lift` (= `error / overall`) |
| `errors.confusion` | Phân loại, tối đa 15 lớp: `labels`, `matrix` (hàng: lớp thực tế, cột: lớp dự đoán); ngược lại `null` |
| `errors.classes[]` | Phân loại: `label`, `n`, `error` (tỉ lệ dòng của lớp bị dự đoán sai); hồi quy: `null` |

`output.warnings`: lỗi của riêng phần `effects` / `errors` (phần đó là `null`), không ảnh hưởng `features`. Job huấn luyện
trước khi có hai phần này không có key `effects` / `errors`.

```json
"effects": {
  "explained": {"type": "probability", "class": "yes"},
  "n_rows": 300,
  "features": [
    {"name": "duration", "kind": "numeric", "trend": "increasing", "spread": 0.55, "max_at": 1500, "min_at": 10,
     "points": [{"value": 10, "average": 0.05}, "...", {"value": 1500, "average": 0.6}]},
    {"name": "poutcome", "kind": "categorical", "trend": null, "spread": 0.5, "max_at": "success", "min_at": "unknown",
     "points": [{"value": "unknown", "average": 0.1, "share": 0.8}, {"value": "success", "average": 0.6, "share": 0.05}]}
  ]
},
"errors": {
  "source": "out_of_fold", "n_rows": 1000, "metric": "error_rate", "overall": 0.17,
  "slices": [{"feature": "duration", "slice": "300 – 4000", "n": 250, "share": 0.25, "error": 0.41, "lift": 2.41}],
  "confusion": {"labels": ["no", "yes"], "matrix": [[800, 85], [85, 30]]},
  "classes": [{"label": "no", "n": 885, "error": 0.096}, {"label": "yes", "n": 115, "error": 0.739}]
},
"warnings": []
```

## API giải thích một dự đoán

```
POST /api/v1/inference/models/{job_id}/explain
Authorization: Bearer <token>
```

Cùng điều kiện như `predict`: job của chính người dùng, mô hình đang được kích hoạt (`activate = 1`).

| Request | Bắt buộc | Ý nghĩa |
| --- | --- | --- |
| `data` | có | 1–20 dòng, cùng dạng với `predict` |
| `n_samples` | không | Số lần lấy mẫu cho mỗi dòng, mặc định `64`, `1`–`200`. Được tự giảm (tối thiểu `8`) để mỗi lần gọi không quá 200.000 dòng đưa vào mô hình |
| `top_k` | không | Số cột trả riêng, mặc định `8`, `1`–`50`; các cột còn lại cộng vào `other_features` |

| Response (`data`) | Ý nghĩa |
| --- | --- |
| `job_id`, `model_name` | Job và mô hình |
| `explained_output.type` | `"probability"`: xác suất của lớp được dự đoán; `"label"`: 1/0 mô hình có dự đoán lớp đó không (mô hình không có `predict_proba`, ví dụ `SVC` mặc định); `"prediction"`: giá trị dự đoán (hồi quy) |
| `items[]` | Một phần tử cho mỗi dòng của `data`, cùng thứ tự |
| `items[].prediction` | Kết quả dự đoán, giống `predict` |
| `items[].explained_class` | Lớp được giải thích (phân loại), `null` với hồi quy |
| `items[].base_value` | Giá trị trung bình của đại lượng được giải thích trên các dòng nền đã lấy mẫu |
| `items[].output_value` | Giá trị của đại lượng được giải thích cho dòng này |
| `items[].contributions[]` | Tối đa `top_k` cột, sắp theo trị tuyệt đối giảm dần: `feature`, `value` (giá trị trong dòng), `contribution` (dương: kéo kết quả lên) |
| `items[].other_features` | Tổng đóng góp các cột còn lại |
| `n_samples` | Số lần lấy mẫu thực tế |
| `latency_ms` | Thời gian xử lý |

Luôn đúng (sai số làm tròn): `base_value + Σ contribution + other_features = output_value`.

Dữ liệu nền: 50 dòng train (cột gốc) lưu trong file model lúc huấn luyện (khoá `background` của artifact).
Model huấn luyện trước tính năng này không có dữ liệu nền: API trả `400`, cần huấn luyện lại.

```json
{
  "success": true,
  "message": "Explanation computed successfully",
  "data": {
    "job_id": "6b0a1f2c9e4d3a7b8c5d1e20",
    "model_name": "LogisticRegression",
    "explained_output": {"type": "probability", "description": "probability of the predicted class"},
    "items": [
      {
        "prediction": "1",
        "explained_class": "1",
        "base_value": 0.4442,
        "output_value": 0.903,
        "contributions": [
          {"feature": "A8", "value": 0, "contribution": 0.312},
          {"feature": "A9", "value": 0, "contribution": 0.0815}
        ],
        "other_features": 0.0653
      }
    ],
    "n_samples": 64,
    "latency_ms": 184.6
  }
}
```

| HTTP | `error_code` | Khi nào |
| --- | --- | --- |
| `400` | `BAD_REQUEST` | Dòng thiếu cột; mô hình chuỗi thời gian; model cũ không có dữ liệu nền; lỗi khi tính |
| `401` | `UNAUTHORIZED` | Thiếu hoặc sai token |
| `403` | `FORBIDDEN` | Job không thuộc người dùng, hoặc mô hình chưa được kích hoạt |
| `404` | `NOT_FOUND` | Không có job |
| `422` | `VALIDATION_ERROR` | `data` rỗng hoặc quá 20 dòng, `n_samples` / `top_k` ngoài khoảng |

## API counterfactual: cần đổi gì

```
POST /api/v1/inference/models/{job_id}/counterfactual
Authorization: Bearer <token>
```

Cùng điều kiện và mã lỗi như `explain`. Tìm ít cột phải đổi nhất (rồi thay đổi nhỏ nhất) để mô hình cho kết quả mong muốn.
Giá trị thử lấy từ dữ liệu nền (50 dòng train): cột số dùng 11 mốc phân vị 0–100%, cột phân loại dùng các giá trị đã gặp; bỏ
cột văn bản. Tìm theo chùm (giữ 8 tổ hợp gần đạt nhất ở mỗi bước), dừng ở số thay đổi nhỏ nhất có lời giải. Chi phí: cột số
`|mới − cũ| / IQR`, cột phân loại `1`. Mỗi tập cột chỉ giữ gợi ý rẻ nhất. Đây là phản ứng của mô hình, không phải lời khuyên.

| Request | Bắt buộc | Ý nghĩa |
| --- | --- | --- |
| `data` | có | Một dòng, cùng dạng với một dòng của `predict` |
| `desired_class` | không | Phân loại: lớp muốn đạt. Mặc định: lớp còn lại (2 lớp) hoặc lớp có xác suất cao thứ hai |
| `desired_min`, `desired_max` | hồi quy: ít nhất một | Khoảng giá trị dự đoán muốn đạt |
| `features_to_vary` | không | Chỉ các cột được đổi (mặc định mọi cột); bỏ các cột người dùng không đổi được |
| `max_changes` | không | Số cột đổi tối đa trong một gợi ý, mặc định `2`, `1`–`3` |

| Response (`data`) | Ý nghĩa |
| --- | --- |
| `explained` | `"probability"`, `"label"` hoặc `"prediction"`, như `explain` |
| `target` | `{"type": "class", "class": ...}` hoặc `{"type": "range", "min": ..., "max": ...}` |
| `original` | `prediction` và `score` của dòng gốc (`score`: xác suất lớp mong muốn; hồi quy: `−khoảng cách` tới khoảng mong muốn) |
| `counterfactuals[]` | Tối đa 3 gợi ý, rẻ nhất trước: `changes[]` (`feature`, `from`, `to`), `prediction`, `score` |
| `already_satisfied` | Dòng gốc đã cho kết quả mong muốn (không có gợi ý) |
| `found` | Đạt được kết quả mong muốn: có ít nhất một gợi ý, hoặc dòng gốc đã đạt sẵn |
| `evaluated` | Số tổ hợp đã thử |

Lớp không tồn tại, cột lạ, hồi quy thiếu `desired_min` / `desired_max`: `400`.

```json
{
  "success": true,
  "message": "Counterfactuals computed successfully",
  "data": {
    "job_id": "6b0a1f2c9e4d3a7b8c5d1e20", "model_name": "GaussianNB", "explained": "probability",
    "target": {"type": "class", "class": "yes"},
    "original": {"prediction": "no", "score": 0.08},
    "counterfactuals": [
      {"changes": [{"feature": "poutcome", "from": "unknown", "to": "success"}], "prediction": "yes", "score": 0.97}
    ],
    "already_satisfied": false, "found": true, "evaluated": 160, "latency_ms": 42.1
  }
}
```

## Agent

Operation Agent có bốn tool đọc số liệu trên (`src/modules/agent/engine/tools.py`); agent không tự tính gì:

| Tool | Dùng khi | Nguồn |
|---|---|---|
| `explain_model(job_id)` | "Giải thích kết quả job", "mô hình dựa vào cột nào" | node `explain` |
| `explain_prediction(job_id, rows)` | "Vì sao mẫu này ra kết quả đó" (model phải đang kích hoạt) | `POST .../explain` |
| `what_if(job_id, row, changes)` | "Nếu đổi cột X thì sao" (một lời gọi cho cả mẫu gốc và mẫu đã sửa) | `POST .../explain` |
| `counterfactual(job_id, row, desired_class?, locked_columns?, features_to_vary?, max_changes?)` | "Cần đổi gì để thành X" (chỉ phân loại) | `POST .../counterfactual` |

`explain_model` trả thêm `effects` (chiều tác động, vài điểm mốc, đổi sang %) và `weak_spots` (lỗi chung, 3 nhóm sai nhiều
nhất, lỗi theo lớp) rút gọn từ `output.effects` / `output.errors`; `null` với job cũ.

Kết quả trả cho Manager có trường `explanations` do code ghi (`detail_link`, `model_active`, `before` / `after`,
`prediction_changed`, `found`, `suggestions`), để câu trả lời không phụ thuộc vào việc LLM chép lại đúng. Câu trả lời kết thúc bằng liên
kết tới `/training-history/{job_id}#giai-thich`, khối "Giải thích mô hình" trên trang chi tiết job.
