"""
Khôi phục dòng dữ liệu mà người dùng đã gửi nguyên văn khi LLM chép lại sai vào lời gọi predict.

Benchmark hautoml-v6-01 (G04_r01): người dùng gửi một dòng 500 cột, Operation Agent chép lại sai 2 giá trị
(V361 470 -> 487, V362 524 -> 518) nên mô hình dự đoán trên một mẫu người dùng không đưa. Như `ids.py`, hàm ở đây
sửa tất định, không gọi LLM: một dòng LLM gửi mà gần như trùng (>= MIN_SHARE số cột bằng nhau) với DUY NHẤT một
dòng JSON trong tin nhắn người dùng thì lấy lại đúng giá trị của dòng đó. Dòng khác hẳn (người dùng nhờ soạn mẫu
mới), quá ít cột, hay khớp nhiều dòng như nhau thì để nguyên.
"""
from __future__ import annotations

import json
import math

# Tối thiểu bao nhiêu phần cột phải trùng thì mới coi là bản chép của dòng người dùng.
MIN_SHARE = 0.9
# Dòng quá ít cột thì "gần trùng" không đủ chắc để sửa.
MIN_COLUMNS = 4
# Không quét tin nhắn khổng lồ.
_MAX_TEXT = 400_000


def _same(a, b) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return math.isclose(float(a), float(b), rel_tol=1e-9, abs_tol=1e-12)
    return a == b or str(a).strip() == str(b).strip()


def user_rows(texts: list[str]) -> list[dict]:
    """Mọi object JSON {cột: giá trị} (đứng riêng hoặc trong mảng) xuất hiện trong các tin nhắn, theo thứ tự."""
    decoder = json.JSONDecoder()
    found: list[dict] = []
    for text in texts or []:
        text = (text or "")[:_MAX_TEXT]
        position = 0
        while True:
            starts = [i for i in (text.find("[", position), text.find("{", position)) if i != -1]
            if not starts:
                break
            start = min(starts)
            try:
                value, end = decoder.raw_decode(text, start)
            except ValueError:
                position = start + 1
                continue
            items = value if isinstance(value, list) else [value]
            found += [item for item in items if isinstance(item, dict) and item]
            position = end
    return found


def canonical_rows(sent: list, candidates: list[dict]) -> tuple[list, int]:
    """
    (dòng đã khôi phục, số giá trị đã sửa). Chỉ sửa giá trị của các cột LLM gửi (LLM được bỏ cột thừa như ID);
    không thêm cột, không đổi thứ tự dòng.
    """
    if not isinstance(sent, list) or not candidates:
        return sent, 0
    fixed, changed = [], 0
    for row in sent:
        if not isinstance(row, dict) or len(row) < MIN_COLUMNS:
            fixed.append(row)
            continue
        scored = []
        for candidate in candidates:
            if not set(row) <= set(candidate):
                continue
            equal = sum(_same(row[key], candidate[key]) for key in row)
            scored.append((equal / len(row), equal, candidate))
        scored.sort(key=lambda item: item[0], reverse=True)
        best = scored[0] if scored else None
        unique = best is not None and (len(scored) == 1 or scored[1][0] < best[0])
        if best is None or best[0] < MIN_SHARE or best[0] == 1.0 or not unique:
            fixed.append(row)
            continue
        restored = {key: best[2][key] for key in row}
        changed += len(row) - best[1]
        fixed.append(restored)
    return fixed, changed
