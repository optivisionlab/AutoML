"""Explanation tools of the agent (explain_model, explain_prediction, what_if, counterfactual); no backend or LLM."""
import pytest

from src.modules.agent.clients.api_client import ApiError
from src.modules.agent.engine import agent_openai, skills, tools

FEATURES = ["duration", "poutcome", "age"]
EXPLAIN_NODE = {
    "name": "Explain model",
    "kind": "explanation",
    "depends_on": ["select_best"],
    "status": "succeeded",
    "error": None,
    "params": {"method": "permutation_importance", "scoring": "balanced_accuracy", "data": "train_sample",
               "n_rows": 1000, "n_repeats": 5, "random_state": 42},
    "output": {
        "model_name": "GaussianNB",
        "baseline_score": 0.6706,
        "features": [
            {"name": "poutcome", "importance": 0.0394, "std": 0.0133, "share": 0.55},
            {"name": "duration", "importance": 0.0300, "std": 0.0073, "share": 0.44},
            {"name": "age", "importance": 0.0007, "std": 0.0030, "share": 0.01},
        ],
        "effects": {
            "explained": {"type": "probability", "class": "yes"},
            "n_rows": 300,
            "features": [
                {"name": "duration", "kind": "numeric", "trend": "increasing", "spread": 0.55, "max_at": 1500,
                 "min_at": 10, "points": [{"value": v, "average": 0.05 + 0.55 * i / 9} for i, v in
                                          enumerate([10, 50, 100, 150, 200, 300, 450, 700, 1000, 1500])]},
                {"name": "poutcome", "kind": "categorical", "trend": None, "spread": 0.5, "max_at": "success",
                 "min_at": "unknown", "points": [{"value": "unknown", "average": 0.1, "share": 0.8},
                                                 {"value": "success", "average": 0.6, "share": 0.05}]},
            ],
        },
        "errors": {
            "source": "out_of_fold", "n_rows": 1000, "metric": "error_rate", "overall": 0.17,
            "slices": [
                {"feature": "duration", "slice": "300 – 4000", "n": 250, "share": 0.25, "error": 0.41, "lift": 2.41},
                {"feature": "poutcome", "slice": "success", "n": 40, "share": 0.04, "error": 0.35, "lift": 2.06},
                {"feature": "age", "slice": "60 – 90", "n": 60, "share": 0.06, "error": 0.3, "lift": 1.76},
                {"feature": "age", "slice": "18 – 25", "n": 50, "share": 0.05, "error": 0.25, "lift": 1.47},
            ],
            "confusion": {"labels": ["no", "yes"], "matrix": [[800, 85], [85, 30]]},
            "classes": [{"label": "no", "n": 885, "error": 0.096}, {"label": "yes", "n": 115, "error": 0.739}],
        },
    },
}


def _explain_response(rows):
    items = []
    for row in rows:
        long_call = float(row.get("duration") or 0) > 500
        items.append({
            "prediction": "yes" if long_call else "no",
            "explained_class": "yes" if long_call else "no",
            "base_value": 0.5,
            "output_value": 0.8 if long_call else 0.9,
            "contributions": [
                {"feature": "duration", "value": row.get("duration"), "contribution": 0.25 if long_call else 0.3},
                {"feature": "poutcome", "value": row.get("poutcome"), "contribution": 0.05 if long_call else 0.1},
            ],
            "other_features": 0.0,
        })
    return {"job_id": "job-1", "model_name": "GaussianNB",
            "explained_output": {"type": "probability", "description": "probability of the predicted class"},
            "items": items, "n_samples": 16, "latency_ms": 12.0}


class ExplainBackend:
    access_token = "test-token"
    user_id = "user-1"

    def __init__(self, status=1, activate=1, node=EXPLAIN_NODE, problem_type="classification"):
        self.job = {"_id": "job-1", "user": {"id": "user-1"}, "status": status, "activate": activate,
                    "best_model": "GaussianNB",
                    "config": {"target": "y", "problem_type": problem_type, "list_feature": FEATURES}}
        self.node = node
        self.explain_calls = []
        self.cf_calls = []

    def list_jobs(self):
        return [self.job, {"_id": "job-2", "user": {"id": "user-2"}, "status": 1}]

    def get_job_pipeline(self, job_id):
        pipeline = {"job_id": job_id, "status": "succeeded"}
        if self.node is not None:
            pipeline["explain"] = self.node
        return pipeline

    def explain(self, job_id, rows, n_samples=64, top_k=8):
        self.explain_calls.append({"job_id": job_id, "rows": rows, "n_samples": n_samples, "top_k": top_k})
        return _explain_response(rows)

    def counterfactual(self, job_id, row, desired_class=None, features_to_vary=None, max_changes=2):
        self.cf_calls.append({"row": row, "desired_class": desired_class, "features_to_vary": features_to_vary,
                              "max_changes": max_changes})
        if features_to_vary and "duration" not in features_to_vary:
            suggestions = []
        else:
            suggestions = [{"changes": [{"feature": "duration", "from": row["duration"], "to": 900}],
                            "prediction": "yes", "score": 0.71}]
        return {"job_id": job_id, "model_name": "GaussianNB", "explained": "probability",
                "target": {"type": "class", "class": desired_class or "yes"},
                "original": {"prediction": "no", "score": 0.08}, "counterfactuals": suggestions,
                "already_satisfied": False, "found": bool(suggestions), "evaluated": 160, "latency_ms": 30.0}

    def close(self):
        pass


ROW = {"duration": 120, "poutcome": "failure", "age": 35}


def test_explain_model_reads_the_backend_node():
    result = tools.explain_model(ExplainBackend(), "job-1", top=2)

    assert result["ok"] and result["available"]
    assert result["model"] == "GaussianNB"
    assert result["metric"] == "balanced_accuracy"
    assert result["measured_on"] == "train_sample"
    assert [f["column"] for f in result["top_features"]] == ["poutcome", "duration"]
    assert result["top_features"][0]["share_percent"] == 55.0
    assert result["top3_share_percent"] == 100.0
    assert result["negligible_columns"] == ["age"]
    assert "nhân quả" in result["note"]


def test_explain_model_flags_rankings_within_noise():
    node = {**EXPLAIN_NODE, "output": {**EXPLAIN_NODE["output"], "features": [
        {"name": "age", "importance": 0.002, "std": 0.004, "share": 1.0},
    ]}}
    result = tools.explain_model(ExplainBackend(node=node), "job-1")
    assert result["top_features"][0]["within_noise"] is True


@pytest.mark.parametrize("node,expected", [
    (None, "huấn luyện lại"),
    ({**EXPLAIN_NODE, "status": "skipped", "output": {}}, "chuỗi thời gian"),
    ({**EXPLAIN_NODE, "status": "failed", "error": {"message": "boom"}, "output": {}}, "boom"),
])
def test_explain_model_reports_why_there_is_no_explanation(node, expected):
    result = tools.explain_model(ExplainBackend(node=node), "job-1")
    assert result["ok"] and result["available"] is False
    assert expected in result["reason"]


def test_explain_model_only_for_own_finished_jobs():
    assert tools.explain_model(ExplainBackend(), "job-2")["ok"] is False          # someone else's job
    assert tools.explain_model(ExplainBackend(status=0), "job-1")["ok"] is False  # still training
    result = tools.explain_model(ExplainBackend(problem_type="time_series"), "job-1")
    assert result["ok"] is False and "chuỗi thời gian" in result["error"]


def test_explain_model_does_not_need_an_active_model():
    assert tools.explain_model(ExplainBackend(activate=0), "job-1")["available"] is True


def test_explain_prediction_returns_contributions_in_percent():
    api = ExplainBackend()
    result = tools.explain_prediction(api, "job-1", [ROW], top=2)

    assert result["ok"]
    assert result["explained"] == "probability"
    item = result["items"][0]
    assert item["prediction"] == "no"
    assert item["base_value"] == 50.0 and item["output_value"] == 90.0
    assert item["contributions"][0] == {"column": "duration", "value": 120, "contribution": 30.0}
    assert api.explain_calls[0]["top_k"] == 2
    assert list(api.explain_calls[0]["rows"][0]) == FEATURES   # only the model's columns, in order
    assert "what_if" in result["note"]   # contributions must not be used to guess a changed row


def test_explain_prediction_needs_an_active_model_and_all_columns():
    inactive = tools.explain_prediction(ExplainBackend(activate=0), "job-1", [ROW])
    assert inactive["ok"] is False and "activate_model" in inactive["error"]

    missing = tools.explain_prediction(ExplainBackend(), "job-1", [{"duration": 1}])
    assert missing["ok"] is False and "poutcome" in missing["error"]

    too_many = tools.explain_prediction(ExplainBackend(), "job-1", [ROW] * 21)
    assert too_many["ok"] is False


def test_explain_prediction_passes_backend_errors_through(monkeypatch):
    monkeypatch.setattr(tools, "_RETRY_DELAYS", ())
    api = ExplainBackend()

    def failing(*_, **__):
        raise ApiError(400, "This model was trained before explanations were available.")

    api.explain = failing
    result = tools.explain_prediction(api, "job-1", [ROW])
    assert result["ok"] is False
    assert "trained before explanations" in str(result)


def test_what_if_compares_the_original_and_changed_row():
    api = ExplainBackend()
    result = tools.what_if(api, "job-1", ROW, {"duration": 900})

    assert result["ok"]
    assert result["before"]["prediction"] == "no"
    assert result["after"]["prediction"] == "yes"
    assert result["prediction_changed"] is True
    assert result["after"]["confidence_percent"] == 80.0
    assert result["after"]["changed_columns"] == [{"column": "duration", "value": 900, "contribution": 25.0}]
    sent = api.explain_calls[0]["rows"]
    assert sent[0]["duration"] == 120 and sent[1]["duration"] == 900


def test_what_if_rejects_unknown_columns_and_empty_changes():
    assert tools.what_if(ExplainBackend(), "job-1", ROW, {"salary": 1})["ok"] is False
    assert tools.what_if(ExplainBackend(), "job-1", ROW, {})["ok"] is False


def test_explain_tools_are_registered_for_the_operation_agent():
    names = {"explain_model", "explain_prediction", "what_if", "counterfactual"}
    assert names <= agent_openai.known_tools()
    operation = next(s for s in skills.load_skills() if s.name == "operation-agent")
    assert names <= set(operation.tools)


def test_operation_agent_result_carries_explanation_facts_for_the_manager():
    """Real activation state reaches the Manager from code, not from the sub-agent's wording."""
    from types import SimpleNamespace

    from src.modules.agent.engine.chat import ChatSession

    api = ExplainBackend()
    session = ChatSession(api=api, auto_login=False, verbose=False)
    session._config = SimpleNamespace(model="test-model", name="test")
    try:
        crew = session.team
        offered = []
        emit = crew._emit
        crew._emit = lambda type, **data: (offered.append(data) if type == "workspace_offered" else None, emit(type, **data))

        def fake_subagent(agent, task, context=""):
            crew.explain_model(api, "job-1")
            crew.what_if(api, "job-1", ROW, {"duration": 900})
            crew.counterfactual(api, "job-1", ROW, "yes")
            crew.explain_model(api, "job-2")          # someone else's job: not recorded
            return {"ok": True, "agent": agent, "report": "Model chưa kích hoạt."}   # wrong on purpose

        crew._run_subagent = fake_subagent
        result = crew.ask_operation_agent(api, "Giải thích kết quả job job-1")

        facts = result["explanations"]
        assert [f["kind"] for f in facts] == ["model", "what_if", "counterfactual"]
        assert facts[2]["found"] is True and facts[2]["suggestions"][0]["prediction"] == "yes"
        assert facts[0]["model_active"] is True
        assert facts[1]["prediction_changed"] is True and facts[1]["after"]["prediction"] == "yes"
        # both cards come from code, once each, and the answer carries no link to another page
        assert [(e["view"], e["job_id"]) for e in offered] == [("workflow", "job-1"), ("explanation", "job-1")]
        assert "CHỈ TÓM TẮT" not in result["explanation_note"]     # what-if / counterfactual answers need their numbers
        assert "Đã hiện thẻ" in result["explanation_note"] and "training-history" not in str(result)
        assert "Model ĐÃ được kích hoạt" in result["explanation_note"]     # overrides the wrong report
        assert "Không tự kết luận rò rỉ" in result["explanation_note"]

        inactive = ExplainBackend(activate=0)
        crew._run_subagent = lambda agent, task, context="": (
            crew.explain_model(inactive, "job-1"), {"ok": True, "agent": agent, "report": "Xong."})[1]
        assert "Model CHƯA được kích hoạt" in crew.ask_operation_agent(inactive, "Giải thích job-1")["explanation_note"]

        crew._run_subagent = lambda agent, task, context="": {"ok": True, "agent": agent, "report": "Xong."}
        assert "explanations" not in crew.ask_operation_agent(api, "Liệt kê job")   # not carried over
    finally:
        session.close()


def test_no_cards_when_there_is_nothing_to_show():
    from types import SimpleNamespace

    from src.modules.agent.engine.chat import ChatSession

    api = ExplainBackend(node=None)
    session = ChatSession(api=api, auto_login=False, verbose=False)
    session._config = SimpleNamespace(model="test-model", name="test")
    try:
        crew = session.team
        crew._run_subagent = lambda agent, task, context="": (
            crew.explain_model(api, "job-1"), {"ok": True, "agent": agent, "report": "Xong."})[1]
        result = crew.ask_operation_agent(api, "Giải thích job-1")
        assert result["explanations"][0]["available"] is False
        assert "Đã hiện thẻ" not in result["explanation_note"] and not crew._turn_offers
    finally:
        session.close()


def test_explain_model_summarises_effects_and_weak_spots_in_percent():
    result = tools.explain_model(ExplainBackend(), "job-1")

    effects = result["effects"]
    assert "'yes'" in effects["explains"]
    duration, poutcome = effects["columns"]
    assert duration["trend"] == "càng lớn thì kết quả càng tăng"
    assert len(duration["points"]) == 5                                   # thinned for the LLM, ends kept
    assert duration["points"][0] == {"value": 10, "predicted_percent": 5.0}
    assert duration["points"][-1] == {"value": 1500, "predicted_percent": 60.0}
    assert "KHÔNG phải tỉ lệ đoán sai" in effects["how_to_read"]
    assert duration["spread"] == 55.0
    assert poutcome["points"][0]["value"] == "success"                     # highest first
    assert poutcome["trend"] is None

    weak = result["weak_spots"]
    assert weak["overall"] == 17.0 and weak["in_sample"] is False
    assert len(weak["worst_slices"]) == 3
    assert weak["worst_slices"][0] == {"column": "duration", "slice": "300 – 4000", "rows": 250,
                                       "wrong_percent": 41.0, "times_worse": 2.41}
    yes = next(c for c in weak["per_class_error"] if c["class"] == "yes")
    assert yes["rows"] == 115 and yes["wrong_percent"] == 73.9
    assert yes["wrong_rows"] == 85                                         # 115 x 0.739, counted by code
    assert yes["meaning"] == "85 trên 115 dòng thật sự là 'yes' (73.9%) bị mô hình đoán thành lớp khác"


def test_explain_model_without_effects_or_errors_says_null():
    node = {**EXPLAIN_NODE, "output": {k: v for k, v in EXPLAIN_NODE["output"].items() if k not in ("effects", "errors")}}
    result = tools.explain_model(ExplainBackend(node=node), "job-1")
    assert result["effects"] is None and result["weak_spots"] is None


def test_counterfactual_returns_suggestions_in_percent():
    api = ExplainBackend()
    result = tools.counterfactual(api, "job-1", {**ROW, "extra": 1}, desired_class="yes", max_changes=5)

    assert result["ok"] and result["found"]
    assert result["target_class"] == "yes"
    assert result["original"] == {"prediction": "no", "target_class_percent": "8.0%"}
    assert result["suggestions"] == [{"changes": [{"feature": "duration", "from": 120, "to": 900}],
                                      "prediction": "yes", "target_class_percent": "71.0%"}]
    call = api.cf_calls[0]
    assert list(call["row"]) == FEATURES          # only the model's columns are sent
    assert call["max_changes"] == 3               # clamped


def test_counterfactual_respects_columns_the_user_cannot_change():
    api = ExplainBackend()
    result = tools.counterfactual(api, "job-1", ROW, features_to_vary=["poutcome"])
    assert result["ok"] and result["found"] is False and result["suggestions"] == []
    assert api.cf_calls[0]["features_to_vary"] == ["poutcome"]


def test_counterfactual_locked_columns_are_never_sent_as_changeable():
    api = ExplainBackend()
    result = tools.counterfactual(api, "job-1", ROW, locked_columns=["duration"])
    assert result["ok"] and result["locked_columns"] == ["duration"]
    assert "duration" not in api.cf_calls[0]["features_to_vary"]
    assert set(api.cf_calls[0]["features_to_vary"]) == set(FEATURES) - {"duration"}
    assert tools.counterfactual(api, "job-1", ROW, locked_columns=FEATURES)["ok"] is False
    assert tools.counterfactual(api, "job-1", ROW, locked_columns=["salary"])["ok"] is False


def test_counterfactual_checks_before_calling_the_backend():
    api = ExplainBackend(activate=0)
    assert "activate_model" in tools.counterfactual(api, "job-1", ROW)["error"]
    assert tools.counterfactual(ExplainBackend(problem_type="regression"), "job-1", ROW)["ok"] is False
    assert "age" in tools.counterfactual(ExplainBackend(), "job-1", {"duration": 1, "poutcome": "x"})["error"]
    assert tools.counterfactual(ExplainBackend(), "job-1", ROW, features_to_vary=["salary"])["ok"] is False
    assert api.cf_calls == []


def test_counterfactual_small_probabilities_keep_the_percent_sign():
    """0.000583 must reach the LLM as "0.06%", not as a bare 0.1 that reads like 10 %."""
    api = ExplainBackend()
    original = api.counterfactual

    def tiny(*args, **kwargs):
        result = original(*args, **kwargs)
        return {**result, "original": {"prediction": "no", "score": 0.000583}}

    api.counterfactual = tiny
    assert tools.counterfactual(api, "job-1", ROW)["original"]["target_class_percent"] == "0.06%"


def test_get_job_info_points_to_explain_model_for_finished_jobs():
    assert "explain_model" in tools.get_job_info(ExplainBackend(), "job-1")["explain_hint"]
    assert "explain_hint" not in tools.get_job_info(ExplainBackend(status=0), "job-1")


def test_manager_is_told_when_a_change_question_skipped_the_counterfactual_tool():
    from types import SimpleNamespace

    from src.modules.agent.engine.chat import ChatSession

    api = ExplainBackend()
    session = ChatSession(api=api, auto_login=False, verbose=False)
    session._config = SimpleNamespace(model="test-model", name="test")
    try:
        crew = session.team
        crew._run_subagent = lambda agent, task, context="": (
            crew.explain_prediction(api, "job-1", [ROW]), {"ok": True, "agent": agent, "report": "Đổi duration."})[1]
        result = crew.ask_operation_agent(api, "Với job job-1, cần đổi gì để mô hình dự đoán yes?")
        assert "counterfactual" in result["required_tool_missing"]

        crew._run_subagent = lambda agent, task, context="": (
            crew.counterfactual(api, "job-1", ROW, "yes"), {"ok": True, "agent": agent, "report": "Xong."})[1]
        assert "required_tool_missing" not in crew.ask_operation_agent(api, "Cần đổi gì để thành yes, job-1")
        assert "required_tool_missing" not in crew.ask_operation_agent(api, "Giải thích kết quả job job-1")
    finally:
        session.close()
