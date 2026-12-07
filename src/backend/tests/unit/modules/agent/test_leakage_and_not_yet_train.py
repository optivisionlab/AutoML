"""
Lỗi từng gặp khi chạy agent với LLM thật, khoá hành vi đã sửa.

- Người dùng ép dùng mọi cột kể cả GPA (quyết định GradeClass) và StudentID. Agent giữ đúng config người
  dùng chốt nhưng không cảnh báo rò rỉ target / cột định danh, và báo điểm như kết quả bình thường. Một nguyên
  nhân: `looks_like_id` không nhận tên kiểu CamelCase (`StudentID`, `PlayerID`), nên config không có cảnh báo.
- Agent hứa "lưu lại mẫu" - việc hệ thống không làm được.
"""
import json

import pytest

from tests.unit.modules.agent.test_agent import session  # noqa: F401 - fixture dùng chung

from src.modules.agent.engine import tools
from src.modules.agent.engine.skills import load_skills


def _validate_module():
    return tools._load_skill_script("model-agent", "validate_config")


@pytest.mark.parametrize("column", ["StudentID", "PlayerID", "CustomerId", "userID", "user_id", "ID", "id_khach",
                                    "Order2ID", "uuid"])
def test_id_columns_are_recognised(column):
    assert _validate_module().looks_like_id(column)


@pytest.mark.parametrize("column", ["paid", "valid", "Fluid", "Humidity", "GPA", "AVID", "Age", "Android"])
def test_ordinary_columns_are_not_ids(column):
    assert not _validate_module().looks_like_id(column)


def test_config_with_camelcase_id_feature_carries_warning():
    module = _validate_module()
    schema = {"columns": [{"name": n, "dtype": "float64"} for n in ("StudentID", "GPA", "Age", "GradeClass")],
              "target_candidates": ["GradeClass"], "problem_type": "classification"}
    config = {"choose": "new_model", "problem_type": "classification", "target": "GradeClass",
              "list_feature": ["StudentID", "GPA", "Age"], "metric_sort": "f1_macro",
              "search_algorithm": "random_search", "max_time": 900}
    result = module.validate_config(config, schema, ["f1_macro", "accuracy"])
    assert any("StudentID" in w for w in result["warnings"])


def _skill_text(name):
    return next(s for s in load_skills() if s.name == name).instructions


def test_model_agent_reports_risky_user_forced_features():
    text = _skill_text("model-agent")
    assert "rò rỉ" in text and "người dùng chỉ định" in text.lower()


def test_manager_relays_leakage_warnings_and_does_not_overpromise():
    text = _skill_text("agent-manager")
    assert "rò rỉ" in text and "thổi phồng" in text
    assert "lưu" in text and "không hứa" in text.lower()


def test_job_done_event_repeats_config_warnings(session):
    """Cảnh báo có ở lượt chốt config nhưng báo kết quả job lại quên - sự kiện job xong
    phải mang theo cảnh báo của chính config job đó."""
    from tests.unit.modules.agent.test_agent import SUCCESS_JOB
    warning = "Cột 'StudentID' trông như khoá định danh, thường không mang thông tin dự đoán."
    session.team.handoff.configs["cfg_abc123"] = {"config_id": "cfg_abc123", "config": {}, "warnings": [warning]}
    session.team.handoff.jobs["job-9"] = "cfg_abc123"
    session._on_job_finished({**SUCCESS_JOB, "job_id": "job-9"})
    session._on_job_finished({**SUCCESS_JOB, "job_id": "job-other"})
    assert "StudentID" in session.pending_events[0] and "thổi phồng" in session.pending_events[0]
    assert "StudentID" not in session.pending_events[1]


# ---------------------------------------------------------------- dòng dự đoán, khoảng giá trị số, "chưa train"
# - Operation Agent chép lại dòng 500 cột của người dùng sai 2 giá trị (V361 470 -> 487, V362 524 -> 518).
# - Người dùng dặn "Chưa train" mà vẫn đề nghị huấn luyện (thẻ xác nhận).
# - sample_values sắp theo CHUỖI ("10.0" < "9.0"), LLM đọc 5 giá trị đầu như khoảng giá trị.

from src.modules.agent.engine import rows as rows_module


def test_user_rows_are_read_from_message_json():
    text = 'Dự đoán mẫu sau: [{"A": 1.5, "B": "x"}, {"A": 2, "B": "y"}]. Không tạo job mới.'
    assert rows_module.user_rows([text]) == [{"A": 1.5, "B": "x"}, {"A": 2, "B": "y"}]


def test_miscopied_row_is_restored_from_user_message():
    user = {f"V{i}": float(i * 3) for i in range(1, 501)}
    sent = dict(user, V361=487.0, V362=518.0)
    fixed, changed = rows_module.canonical_rows([sent], [user])
    assert fixed == [user] and changed == 2


def test_subset_of_columns_keeps_agent_columns_only():
    user = {"PlayerID": 9001, "Gender": "Male", **{f"F{i}": i for i in range(11)}}
    sent = {k: v for k, v in user.items() if k != "PlayerID"}           # bỏ PlayerID ...
    sent["F7"] = 70                                                       # ... và chép sai một giá trị
    fixed, changed = rows_module.canonical_rows([sent], [user])
    assert fixed == [{k: v for k, v in user.items() if k != "PlayerID"}] and changed == 1


@pytest.mark.parametrize("sent", [
    {"A": 9, "B": 9, "C": 9, "D": 9},          # khác hẳn: dòng người dùng tự soạn mới, không phải bản chép
    {"A": 1, "B": 2},                           # quá ít cột để chắc chắn
])
def test_rows_not_close_enough_are_left_alone(sent):
    user = {"A": 1, "B": 2, "C": 3, "D": 4} if len(sent) == 4 else {"A": 1, "B": 3}
    fixed, changed = rows_module.canonical_rows([sent], [user])
    assert fixed == [sent] and changed == 0


def test_ambiguous_match_is_left_alone():
    a = {"A": 1, "B": 2, "C": 3, "D": 4, "E": 5}
    b = {"A": 1, "B": 2, "C": 3, "D": 4, "E": 6}
    sent = {"A": 1, "B": 2, "C": 3, "D": 4, "E": 7}
    assert rows_module.canonical_rows([sent], [a, b]) == ([sent], 0)


def test_numeric_preview_range_is_numeric_not_lexicographic():
    rows = [{"Age": v, "Sex": s} for v, s in ((9.0, "M"), (10.0, "F"), (11.0, "M"), (14.0, "F"), (15.5, "M"))]
    col, sex = tools._summarize_columns(["Age", "Sex"], {}, rows, None)
    assert col["min_in_preview"] == 9.0 and col["max_in_preview"] == 15.5
    assert col["sample_values"][0] == 9.0          # sắp theo giá trị số, không theo chuỗi
    assert "min_in_preview" not in sex             # cột chữ không có khoảng số


def test_prompt_agent_and_operation_respect_do_not_train(session):
    from src.modules.agent.engine.team import normalize_requirements
    raw = {"user": {"intent": "train"}, "dataset": {"id": "dataset-1"}, "service": {"train_now": "false"}}
    requirements, _, _ = normalize_requirements(raw, [{"id": "dataset-1", "name": "d"}])
    assert requirements["service"]["train_now"] is False
    unknown, _, _ = normalize_requirements({"user": {"intent": "train"}, "service": {}}, [])
    assert unknown["service"]["train_now"] is None


def test_start_training_refused_when_user_said_not_yet(session):
    session.team.begin_turn()
    session.team.handoff.requirements = {"service": {"train_now": False}}
    session.team._turn_requirements = True
    result = session.team.start_training(session.api, config_id="cfg_000000")
    assert result["ok"] is False and result["user_declined_training"]
    session.team.begin_turn()            # lượt sau (người dùng có thể đã đổi ý): không chặn nữa
    assert not session.team.start_training(session.api, config_id="cfg_000000").get("user_declined_training")


def test_team_predict_sends_user_values_and_records_them(session, monkeypatch):
    user = {f"V{i}": float(i) for i in range(1, 21)}
    session.messages.append({"role": "user", "content": f"Gọi predict cho mẫu sau: {json.dumps([user])}."})
    sent_rows = [dict(user, V7=70.0)]
    seen = {}
    monkeypatch.setattr(tools, "predict", lambda api, job_id, rows: seen.setdefault("rows", rows) and {"ok": True})
    result = session.team.predict(session.api, job_id="job-1", rows=sent_rows)
    assert seen["rows"] == [user] and sent_rows == [user]          # list gốc (bản ghi lời gọi tool) cũng đã sửa
    assert result["rows_restored_from_user_message"] == 1


def test_data_agent_reads_ranges_only_from_preview_min_max():
    text = _skill_text("data-agent")
    assert "min_in_preview" in text and "sample_values" in text


def test_start_training_tool_hidden_when_user_said_not_yet(session):
    from src.modules.agent.engine.prompts import OPERATION_AGENT
    session.team.begin_turn()
    assert "start_training" in session.team.tools_for(OPERATION_AGENT)[1]
    session.team.handoff.requirements = {"service": {"train_now": False}}
    session.team._turn_requirements = True
    schemas, dispatch = session.team.tools_for(OPERATION_AGENT)
    assert "start_training" not in dispatch
    assert "start_training" not in {(schema.get("function") or schema).get("name") for schema in schemas}
    assert "activate_model" in dispatch                      # các tool khác giữ nguyên
    session.team.begin_turn()                                 # lượt sau: có lại
    assert "start_training" in session.team.tools_for(OPERATION_AGENT)[1]
