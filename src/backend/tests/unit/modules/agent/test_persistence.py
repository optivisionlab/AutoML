"""Session snapshot: what survives a backend restart, and what must never be stored."""
import json
import time
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from src.modules.agent import persistence
from src.modules.agent.engine.actions import ActionError
from src.modules.agent.engine.chat import ChatSession
from src.modules.agent.engine.prompts import SYSTEM_PROMPT

from .test_agent import Backend, response, session, no_tracing, fast_llm_retries, train  # noqa: F401


def _fresh():
    other = ChatSession(api=Backend(), auto_login=False, verbose=False)
    other._config = SimpleNamespace(model="test-model", name="test")
    return other


def _busy_session(session, monkeypatch):
    """Một phiên có R, config, job, dataset nhập, sự kiện chờ và một thẻ đang chờ."""
    monkeypatch.setattr(session.watcher, "watch", Mock(return_value=True))
    create = Mock(side_effect=[response("Xin chào")])
    session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    session.send("Chào")
    session.team.handoff.requirements = {"problem": {"type": "classification"}, "service": {"train_now": True}}
    session.team.handoff.profiles = {"dataset-1": {"columns": [], "sample_rows": [{"x": 1}]}}
    session.team.handoff.imported_datasets = {"dataset-2": {"data_name": "d2", "columns": ["a", "b"]}}
    prepared = session.team.submit_config(session.api, "dataset-1", "y", ["x"], "accuracy", "classification", max_time=120)
    assert train(session, session.api, prepared["config_id"])["ok"]
    session.add_event("Job job-1 xong.")
    session.team._unresolved_creates.append({
        "record_id": "r1", "dataset_id": "dataset-1", "key": "k", "started_at": 1.0, "possible_job_ids": ["j9"],
    })
    session.team.actions.propose("activate", key="activation:job-1", params={"job_id": "job-1", "activate": True},
                                 summary={"job_id": "job-1"}, api=session.api)
    return session


def test_snapshot_roundtrip_keeps_memory(session, monkeypatch):
    _busy_session(session, monkeypatch)
    snap = json.loads(json.dumps(persistence.snapshot_of(session)))
    assert snap["schema_version"] == persistence.SCHEMA_VERSION
    other = _fresh()
    try:
        persistence.restore_into(other, snap)
        old, new = session.team, other.team
        assert other.messages == session.messages
        assert new.handoff.requirements == old.handoff.requirements
        assert new.handoff.configs == old.handoff.configs
        assert new.handoff.jobs == old.handoff.jobs and new.handoff.jobs
        assert new.handoff.imported_datasets == old.handoff.imported_datasets
        assert other.pending_events == session.pending_events and other.pending_events
        assert new._unresolved_creates == old._unresolved_creates
        assert other.trace_session_id == session.trace_session_id
        assert new.handoff.profiles == {}
        assert snap["handoff"]["profile_ids"] == ["dataset-1"]
    finally:
        other.close()


def test_snapshot_never_contains_secrets(session, monkeypatch):
    _busy_session(session, monkeypatch)
    text = json.dumps(persistence.snapshot_of(session))
    for action in session.team.actions._actions.values():
        assert action.token not in text
    assert session.api.access_token not in text
    assert "sample_rows" not in text
    assert "token_sha256" in text


def test_restore_reissues_pending_tokens(session, monkeypatch):
    _busy_session(session, monkeypatch)
    old = session.team.actions.pending()[0]
    snap = json.loads(json.dumps(persistence.snapshot_of(session)))
    other = _fresh()
    try:
        events = []
        other.events.subscribe(lambda event: events.append(event))
        persistence.restore_into(other, snap)
        assert events == []
        new = other.team.actions.pending()[0]
        assert new["action_id"] == old["action_id"] and new["token"] != old["token"]
        assert other.team.actions.get(old["action_id"]).api is other.api
        with pytest.raises(ActionError) as error:
            other.team.actions.claim(old["action_id"], old["token"])
        assert error.value.code == "bad_token"
        assert other.team.actions.claim(new["action_id"], new["token"]).status == "executing"
    finally:
        other.close()


def test_restore_expires_overdue_cards(session, monkeypatch):
    _busy_session(session, monkeypatch)
    snap = json.loads(json.dumps(persistence.snapshot_of(session)))
    expires = max(card["expires_at"] for card in snap["pending_actions"])
    other = _fresh()
    try:
        persistence.restore_into(other, snap, now=expires + 1)
        card = other.team.actions.get("" + [c for c in snap["pending_actions"] if c["status"] == "pending"][0]["action_id"])
        assert card.status == "expired"
        assert other.team.actions.pending() == []
        resolved = [c for c in snap["pending_actions"] if c["status"] != "pending"]
        for item in resolved:
            assert other.team.actions.get(item["action_id"]).status == item["status"]
    finally:
        other.close()


def test_snapshot_omits_system_prompt(session, monkeypatch):
    _busy_session(session, monkeypatch)
    snap = persistence.snapshot_of(session)
    assert all(message.get("role") != "system" for message in snap["messages"])
    assert SYSTEM_PROMPT not in json.dumps(snap, ensure_ascii=False)
    assert snap["messages"] == json.loads(json.dumps(session.messages[1:]))
    assert session.messages[0] == {"role": "system", "content": SYSTEM_PROMPT}   # phiên sống không bị đổi


def test_restore_prepends_current_system_prompt(session, monkeypatch):
    _busy_session(session, monkeypatch)
    snap = json.loads(json.dumps(persistence.snapshot_of(session)))
    other = _fresh()
    try:
        persistence.restore_into(other, snap)
        assert other.messages[0] == {"role": "system", "content": SYSTEM_PROMPT}
        assert other.messages[1:] == snap["messages"]
    finally:
        other.close()


def test_restore_old_snapshot_replaces_stale_system_prompt(session, monkeypatch):
    """Snapshot schema 1 (đã lưu kèm system prompt): prompt cũ bị bỏ, phiên chạy với prompt hiện tại."""
    _busy_session(session, monkeypatch)
    snap = json.loads(json.dumps(persistence.snapshot_of(session)))
    turns = snap["messages"]
    snap["schema_version"] = 1
    snap["messages"] = [{"role": "system", "content": "PROMPT CŨ của bản deploy trước"}, *turns]
    other = _fresh()
    try:
        persistence.restore_into(other, snap)
        assert other.messages == [{"role": "system", "content": SYSTEM_PROMPT}, *turns]
    finally:
        other.close()


def test_restore_rejects_other_schema_version(session):
    snap = persistence.snapshot_of(session)
    snap["schema_version"] = 999
    with pytest.raises(ValueError):
        persistence.restore_into(_fresh(), snap)


def test_snapshot_strips_sample_rows_from_tool_messages(session):
    payload = {"ok": True, "schema": {"columns": [{"name": "x", "sample_rows": [{"x": 1}]}], "sample_rows": [{"x": 2}]},
               "rows": 5}
    session.messages.append({"role": "tool", "tool_call_id": "c1", "content": json.dumps(payload)})
    session.messages.append({"role": "tool", "tool_call_id": "c2", "content": "không phải JSON, sample_rows ở đây"})
    snap = persistence.snapshot_of(session)
    stripped = json.loads(snap["messages"][-2]["content"])
    assert "sample_rows" not in json.dumps(stripped)
    assert stripped["rows"] == 5 and stripped["schema"]["columns"][0]["name"] == "x"
    assert snap["messages"][-1]["content"] == "không phải JSON, sample_rows ở đây"
    assert "sample_rows" in session.messages[-2]["content"]  # phiên sống không bị đổi


def test_snapshot_converts_known_types_and_rejects_unknown(session):
    session.team.handoff.imported_datasets = {"d": {"cols": {"b", "a"}, "pair": (1, 2)}}
    snap = persistence.snapshot_of(session)
    assert snap["handoff"]["imported_datasets"] == {"d": {"cols": ["a", "b"], "pair": [1, 2]}}
    session.messages.append({"role": "assistant", "content": object()})
    with pytest.raises(TypeError):
        persistence.snapshot_of(session)


def test_restore_fails_cards_that_were_executing(session, monkeypatch):
    _busy_session(session, monkeypatch)
    action = session.team.actions.pending()[0]
    session.team.actions.claim(action["action_id"], action["token"])
    snap = json.loads(json.dumps(persistence.snapshot_of(session)))
    other = _fresh()
    try:
        persistence.restore_into(other, snap)
        card = other.team.actions.get(action["action_id"])
        assert card.status == "failed"
        assert "khởi động lại" in card.error
    finally:
        other.close()
