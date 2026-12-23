"""
Nhật ký sự kiện của phiên (tbl_AgentEvent, mongomock): lọc theo danh sách cho phép, ghi theo lô, xả trước snapshot,
seq tiếp tục sau khi nạp lại, gia hạn mỗi ngày một lần, dự phòng khi snapshot hỏng. Không gọi LLM / backend thật.
"""
import asyncio
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import mongomock
import pytest
from fastapi import HTTPException
from pymongo.errors import ServerSelectionTimeoutError

from src.modules.agent import event_log, persistence, router, service
from src.modules.agent.engine import chat as chat_module
from src.modules.agent.engine.chat import ChatSession
from src.modules.agent.engine.events import EventBus
from src.modules.agent.engine.prompts import SYSTEM_PROMPT
from src.modules.agent.repository import EVENTS, SESSIONS, EventRepository, SessionRepository

from .test_agent import Backend, _sse_events, fast_llm_retries, no_tracing, request, response  # noqa: F401

TOKENS = {"token": "user-1", "other": "user-2"}
RESTORED_NOTE = "Phiên được khôi phục từ lịch sử; thông tin cấu hình cũ cần kiểm lại"

# Các loại sự kiện spec §5.2 cho phép lưu (kể cả hai mốc mới session_reset / session_restored_partial).
SPEC_TYPES = {
    "turn_start", "turn_done", "turn_failed", "turn_cancelled", "turn_budget_exceeded",
    "agent_start", "agent_done", "tool_start", "tool_call", "config_checked", "id_corrected", "dataset_imported",
    "action_pending", "action_resolved", "job_started", "job_watch", "job_status", "job_done", "job_failed",
    "job_watch_timeout", "job_watch_warning", "job_watch_resumed", "auto_activate_changed", "model_activation",
    "dataset_uploaded", "session_reset", "session_restored_partial",
    "workspace_offered",
}


class UploadBackend(Backend):
    """Backend giả có thêm upload dataset."""

    def upload_dataset_content(self, data_name, filename, content, mime_type):
        return {"_id": "ds-9", "dataName": data_name}


class RecordingEvents(EventRepository):
    """EventRepository thật (mongomock); ghi lại thread nào chạy lệnh gia hạn nhật ký."""

    def __init__(self, db):
        super().__init__(db)
        self.extended: list[str] = []

    def extend_expiry(self, session_id, expires_at):
        modified = super().extend_expiry(session_id, expires_at)
        self.extended.append(threading.current_thread().name)          # sau khi update_many đã chạy xong
        return modified


class FlakyEvents(EventRepository):
    """MongoDB chết đúng `failures` lần ghi nhật ký đầu (hết thời gian chọn server), sau đó bình thường."""

    def __init__(self, db, failures):
        super().__init__(db)
        self.failures, self.calls = failures, 0

    def append(self, *args, **kwargs):
        self.calls += 1
        if self.calls <= self.failures:
            raise ServerSelectionTimeoutError("mongo down")
        return super().append(*args, **kwargs)


@pytest.fixture
def db():
    return mongomock.MongoClient().db


@pytest.fixture
def events_repo(db, monkeypatch):
    """Lưu phiên và nhật ký vào cùng một MongoDB giả."""
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    repo = RecordingEvents(db)
    monkeypatch.setattr(service, "_EVENTS", repo)
    return repo


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    """Phiên riêng của test, token giả -> owner, circuit MongoDB đóng; xong thì đóng hết và không để rò thread ghi."""
    monkeypatch.setattr(service, "_sessions", {})
    monkeypatch.setattr(service, "_owner_of", TOKENS.get)
    monkeypatch.setattr(service, "_store_open_until", 0.0)
    yield
    for entry in list(service._sessions.values()):
        entry.session.close()
    assert not event_log._FLUSHER._writers, "writer nhật ký chưa được đóng"
    for thread in threading.enumerate():
        if thread.name == "agent-event-log":
            thread.join(timeout=2)
            assert not thread.is_alive(), "thread ghi nhật ký không tự thoát khi không còn writer"


@pytest.fixture
def llm(monkeypatch):
    """ChatSession service dựng (mới lẫn nạp lại) dùng backend + LLM giả; ghi lại messages Manager nhận."""
    seen = []

    def create(**kwargs):
        seen.append(json.loads(json.dumps(kwargs["messages"], default=str)))
        return response(f"Trả lời {len(seen)}")

    def build(**kwargs):
        session = ChatSession(api=UploadBackend(), auto_login=False, verbose=False)
        session.api.access_token = kwargs.get("access_token")
        session._config = SimpleNamespace(model="test-model", name="test")
        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        return session

    monkeypatch.setattr(service, "ChatSession", build)
    return seen


@pytest.fixture
def no_background(monkeypatch):
    """Thread ghi nền không tự ghi trong lúc test (hạn 60 s, lô 10 000): chỉ còn các lần xả đồng bộ."""
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 60.0)
    monkeypatch.setattr(event_log, "BATCH_EVENTS", 10_000)


def chat(message, session_id=None, token="token", turn_id=None):
    body = {"message": message, "access_token": token}
    if session_id:
        body["session_id"] = session_id
    if turn_id:
        body["turn_id"] = turn_id
    return request("POST", "/api/v1/agent/chat", json=body)


def logged(db, session_id):
    return list(db[EVENTS].find({"session_id": session_id}).sort("seq", 1))


def drop_from_ram(session_id):
    """Như server vừa khởi động lại: phiên không còn trong RAM."""
    service._sessions.pop(session_id).session.close()


def wait_for(predicate, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


def history_text(messages) -> str:
    return json.dumps(messages, ensure_ascii=False)


# ---------------------------------------------------------------------------------------------- lọc sự kiện


def test_project_event_allowlist():
    project = event_log.project_event
    assert set(event_log.ALLOWED) == SPEC_TYPES
    assert all({"seq", "type", "time", "agent", "turn_id"} <= fields for fields in event_log.ALLOWED.values())
    assert event_log.ID_ARGUMENT_KEYS == {"dataset_id", "job_id", "config_id", "connection_id", "action_id"}

    # llm_call (đo token) và loại lạ: không lưu.
    assert project({"seq": 1, "type": "llm_call", "time": 1.0, "agent": "manager", "total_tokens": 15}) is None
    assert project({"seq": 2, "type": "something_new", "time": 1.0, "secret": "x"}) is None

    # tool_call: arguments chỉ còn khoá ID (khoá khác có thể chứa dữ liệu người dùng); trường lạ bị bỏ.
    call = project({
        "seq": 3, "type": "tool_call", "time": 2.0, "agent": "data-agent", "name": "get_dataset_schema",
        "arguments": {"dataset_id": "d1", "rows": [[1, "Nguyễn Văn A"]], "query": "select * from users"},
        "ok": True, "error": None, "debug": "bỏ",
    })
    assert call == {
        "seq": 3, "type": "tool_call", "time": 2.0, "agent": "data-agent", "name": "get_dataset_schema",
        "arguments": {"dataset_id": "d1"}, "ok": True, "error": None,
    }
    started = project({
        "seq": 4, "type": "tool_start", "time": 2.0, "agent": "operation-agent", "name": "x",
        "arguments": {"job_id": "j1", "config_id": "c1", "connection_id": "k1", "action_id": "a1", "sql": "drop"},
    })
    assert started["arguments"] == {"job_id": "j1", "config_id": "c1", "connection_id": "k1", "action_id": "a1"}

    # action_pending: KHÔNG lưu token của thẻ.
    summary = {"dataset_id": "d1", "target": "y", "features": ["x"]}
    pending = project({
        "seq": 5, "type": "action_pending", "time": 3.0, "action_id": "act-1", "kind": "train", "status": "pending",
        "summary": summary, "offers": {"auto_activate": True}, "expires_at": 1999, "token": "bi-mat",
    })
    assert "token" not in pending
    assert pending["action_id"] == "act-1" and pending["kind"] == "train" and pending["summary"] == summary
    assert pending["offers"] == {"auto_activate": True} and pending["expires_at"] == 1999

    # turn_start giữ câu người dùng; turn_done giữ reply + agents (không cần total_tokens).
    turn = {"seq": 6, "type": "turn_start", "time": 4.0, "agent": "manager", "turn_id": "t-1", "message": "Train giúp tôi"}
    assert project(turn) == turn
    done = project({
        "seq": 7, "type": "turn_done", "time": 5.0, "agent": "manager", "turn_id": "t-1", "reply": "Xong",
        "agents": ["data-agent"], "total_tokens": 99,
    })
    assert done == {
        "seq": 7, "type": "turn_done", "time": 5.0, "agent": "manager", "turn_id": "t-1", "reply": "Xong",
        "agents": ["data-agent"],
    }

    # Giá trị lạ (tuple, set...) thành dạng thuần JSON - lưu được vào MongoDB.
    job = project({"seq": 8, "type": "job_done", "time": 6.0, "job_id": "j1", "leaderboard": ({"model": "RF"},)})
    assert job["leaderboard"] == [{"model": "RF"}]


# ---------------------------------------------------------------------------------------------- writer


def test_writer_flushes_and_orders(db):
    repo = EventRepository(db)
    expires = datetime.now(timezone.utc) + timedelta(days=90)
    writer = event_log.EventLogWriter(repo, "s-1", "user-1", lambda: expires)
    bus = EventBus()
    bus.subscribe(writer)
    try:
        for i in range(250):
            if i % 5 == 4:
                bus.emit("llm_call", agent="manager", total_tokens=10)
            else:
                bus.emit("job_status", agent="operation-agent", job_id=f"job-{i}", status=0, elapsed=i, phase="running")
        writer.flush()
        rows = list(db[EVENTS].find({"session_id": "s-1"}))      # thứ tự ghi
    finally:
        writer.close()

    expected = [event["seq"] for event in bus.since(0) if event["type"] != "llm_call"]
    assert len(expected) == 200
    assert [row["seq"] for row in rows] == expected                # đủ, tăng dần, không trùng
    assert all(row["owner"] == "user-1" and row["type"] == "job_status" for row in rows)
    assert all("phase" not in row["data"] and row["data"]["status"] == 0 for row in rows)
    page, more = repo.page("s-1", "user-1", 0, 1000)
    assert not more and [event["seq"] for event in page] == expected
    assert page[0] == {
        "seq": expected[0], "type": "job_status", "time": page[0]["time"], "agent": "operation-agent",
        "job_id": "job-0", "status": 0, "elapsed": 0,
    }


def test_writer_keeps_events_when_insert_fails_and_overflow_drops_oldest(db, monkeypatch, caplog, no_background):
    flaky = FlakyEvents(db, failures=1)
    expires = datetime.now(timezone.utc) + timedelta(days=90)
    monkeypatch.setattr(event_log, "MAX_QUEUE", 10)
    writer = event_log.EventLogWriter(flaky, "s-1", "user-1", lambda: expires)
    bus = EventBus()
    bus.subscribe(writer)
    try:
        with caplog.at_level(logging.WARNING, logger="agent.server"):
            for i in range(5):
                bus.emit("job_status", job_id="job-1", status=0, elapsed=i)
            writer.flush()                                        # lỗi: không raise, sự kiện ở lại hàng đợi
            assert "event_log_error" in caplog.text and db[EVENTS].count_documents({}) == 0
            for i in range(5, 15):                                # hàng đợi tối đa 10: bỏ sự kiện CŨ NHẤT
                bus.emit("job_status", job_id="job-1", status=0, elapsed=i)
            assert caplog.text.count("event_log_dropped") == 1    # cảnh báo một lần, không mỗi sự kiện
            writer.flush()
    finally:
        writer.close()
    assert [row["data"]["elapsed"] for row in db[EVENTS].find().sort("seq", 1)] == list(range(5, 15))


def test_writer_skips_fast_while_store_circuit_is_open(events_repo, db, monkeypatch):
    calls = Mock(side_effect=events_repo.append)
    monkeypatch.setattr(events_repo, "append", calls)
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() + 30)       # MongoDB vừa lỗi kết nối
    writer = event_log.EventLogWriter(
        events_repo, "s-1", "user-1", lambda: datetime.now(timezone.utc), circuit=service._StoreCircuit,
    )
    try:
        writer({"seq": 1, "type": "job_status", "time": 1.0, "job_id": "job-1", "status": 0})
        started = time.monotonic()
        writer.flush()
        assert time.monotonic() - started < 0.1 and calls.call_count == 0             # không gọi MongoDB
        monkeypatch.setattr(service, "_store_open_until", 0.0)                         # MongoDB trả lời lại
        writer.flush()
        assert calls.call_count == 1 and [row["seq"] for row in logged(db, "s-1")] == [1]
    finally:
        writer.close()


def test_close_reports_events_it_could_not_write(events_repo, db, monkeypatch, caplog):
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() + 30)       # MongoDB đang chết lúc đóng phiên
    writer = event_log.EventLogWriter(
        events_repo, "s-1", "user-1", lambda: datetime.now(timezone.utc), circuit=service._StoreCircuit,
    )
    writer({"seq": 1, "type": "job_status", "time": 1.0, "job_id": "job-1", "status": 0})
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        writer.close()
    assert "event_log_dropped" in caplog.text and logged(db, "s-1") == []


# ---------------------------------------------------------------------------------------------- service


def test_persist_flushes_before_snapshot(events_repo, llm, db, no_background, monkeypatch):
    # Nhật ký đã ghi tới đâu NGAY LÚC snapshot được ghi (thread nền không tự ghi trong test này).
    store, at_write = service._STORE, []
    real_insert, real_update = store.insert, store.update

    def insert(doc):
        at_write.append((doc["last_event_seq"], EventRepository(db).max_seq(doc["_id"])))
        return real_insert(doc)

    def update(session_id, owner, expected_version, fields):
        at_write.append((fields["last_event_seq"], EventRepository(db).max_seq(session_id)))
        return real_update(session_id, owner, expected_version, fields)

    monkeypatch.setattr(store, "insert", insert)
    monkeypatch.setattr(store, "update", update)
    result = chat("Chào bạn", turn_id="t-1")
    assert result.status_code == 200
    sid = result.json()["session_id"]
    # Phiên mới: một lần ghi trước lượt đầu (chưa có sự kiện nào) rồi lần ghi cuối lượt.
    [(first_seq, _), (snapshot_seq, logged_seq)] = at_write
    assert first_seq == 0
    assert all(seq <= logged for seq, logged in at_write)        # không lần ghi nào "đi trước" nhật ký
    assert 0 < snapshot_seq <= logged_seq
    doc = db[SESSIONS].find_one({"_id": sid})
    top = EventRepository(db).max_seq(sid)
    assert 0 < doc["last_event_seq"] <= top
    assert doc["last_event_seq"] == service._sessions[sid].session.events.last_seq
    types = [row["type"] for row in logged(db, sid)]
    assert types == ["turn_start", "turn_done"]                   # llm_call không vào nhật ký
    start = logged(db, sid)[0]
    assert start["data"]["message"] == "Chào bạn" and start["data"]["turn_id"] == "t-1"


def test_seq_continues_after_reload(events_repo, llm, db, monkeypatch):
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0)
    first = chat("Chào bạn", turn_id="t-1")
    sid = first.json()["session_id"]
    entry = service._sessions[sid]
    snap_seq = db[SESSIONS].find_one({"_id": sid})["last_event_seq"]
    # Sau lần ghi snapshot cuối, thread ghi nền đã lưu thêm sự kiện của watcher (seq > last_event_seq) rồi server tắt.
    for _ in range(3):
        entry.session.events.emit("job_status", agent="operation-agent", job_id="job-0", status=0)
    entry.session.event_log.flush()
    top = EventRepository(db).max_seq(sid)
    assert top == snap_seq + 3
    drop_from_ram(sid)
    calls = len(llm)

    # Mở lại từ thanh bên (POST /events): nạp từ MongoDB, không lượt nào chạy lại.
    opened = request("POST", "/api/v1/agent/events", json={"session_id": sid, "access_token": "token", "after": 0})
    assert opened.status_code == 200
    name, hello = _sse_events(opened.text)[0]
    assert name == "hello" and hello["last_seq"] == top
    assert len(llm) == calls
    session = service._sessions[sid].session

    # Sự kiện của watcher và của thẻ xác nhận sau khi nạp: vào bus đang sống, seq tiếp tục, vào nhật ký.
    session.watcher.watch("job-1", max_time=60)                   # phát job_watch ngay, thread hỏi job sau đó
    card = session.team.actions.propose(
        "activate", key="activation:job-1", params={"job_id": "job-1", "activate": True},
        summary={"job_id": "job-1"}, api=session.api,
    )
    session.watcher._threads["job-1"].join(timeout=5)
    second = chat("Tiếp nhé", session_id=sid, turn_id="t-2")
    assert second.status_code == 200 and len(llm) == calls + 1

    rows = logged(db, sid)
    seqs = [row["seq"] for row in rows]
    assert seqs == sorted(set(seqs))
    new = [row for row in rows if row["seq"] > top]
    assert new[0]["seq"] == top + 1 and new[0]["type"] == "job_watch"          # không bị nuốt vì trùng khoá
    assert {"job_watch", "job_done", "action_pending", "turn_start", "turn_done"} <= {row["type"] for row in new}
    [pending] = [row for row in new if row["type"] == "action_pending"]
    assert pending["data"]["action_id"] == card.action_id and "token" not in pending["data"]
    [start] = [row for row in new if row["type"] == "turn_start"]
    assert start["data"]["message"] == "Tiếp nhé" and start["data"]["turn_id"] == "t-2"
    assert all(event["seq"] > top for event in session.events.since(0))
    assert db[SESSIONS].find_one({"_id": sid})["last_event_seq"] == session.events.last_seq == seqs[-1]


def test_upload_and_reset_events_logged(events_repo, llm, db):
    result = request(
        "POST", "/api/v1/agent/upload", headers={"Authorization": "Bearer token"},
        files={"file": ("iris.csv", b"x,y\n1,2\n")}, data={"data_type": "regression"},
    )
    assert result.status_code == 200, result.text
    sid = result.json()["session_id"]
    [uploaded] = [row for row in logged(db, sid) if row["type"] == "dataset_uploaded"]
    assert uploaded["data"] == {
        "dataset_id": "ds-9", "name": "iris", "data_type": "regression", "filename": "iris.csv", "size_bytes": 8,
    }

    session = service._sessions[sid].session
    bus = session.events
    reset = request("POST", "/api/v1/agent/reset", json={"message": "reset", "session_id": sid, "access_token": "token"})
    assert reset.status_code == 200 and reset.json() == {"ok": True}
    [marker] = [row for row in logged(db, sid) if row["type"] == "session_reset"]
    assert marker["seq"] > uploaded["seq"]
    # Mốc reset sống sót qua reset: cùng bus, seq tiếp tục.
    assert session.events is bus and bus.emit("job_status", job_id="job-1", status=0)["seq"] > marker["seq"]


def test_event_expiry_extended_once_per_day(events_repo, llm, db):
    sid = chat("Chào").json()["session_id"]
    assert wait_for(lambda: len(events_repo.extended) == 1)
    assert events_repo.extended == ["agent-event-log"]             # chạy trên thread ghi, không trên lượt chat
    mark = db[SESSIONS].find_one({"_id": sid})["events_extended_at"]
    assert isinstance(mark, float)

    assert chat("Lượt hai cùng ngày", session_id=sid).status_code == 200
    drop_from_ram(sid)                                             # mốc gia hạn được nạp lại cùng phiên
    assert chat("Lượt ba sau khi nạp lại, vẫn cùng ngày", session_id=sid).status_code == 200
    time.sleep(0.3)
    assert events_repo.extended == ["agent-event-log"]
    assert db[SESSIONS].find_one({"_id": sid})["events_extended_at"] == mark

    # Qua ngày: mốc trong document đã cũ hơn 1 ngày.
    db[SESSIONS].update_one({"_id": sid}, {"$set": {"events_extended_at": mark - 2 * 86400}})
    drop_from_ram(sid)
    assert chat("Hôm sau", session_id=sid).status_code == 200
    assert wait_for(lambda: len(events_repo.extended) == 2)
    assert events_repo.extended == ["agent-event-log"] * 2
    doc = db[SESSIONS].find_one({"_id": sid})
    assert doc["events_extended_at"] > mark - 2 * 86400
    expires = {row["expires_at"].replace(tzinfo=None) for row in logged(db, sid)}
    assert len(expires) == 1 and expires == {doc["expires_at"].replace(tzinfo=None)}


def test_cancel_events_carry_turn_id():
    session = ChatSession(api=Backend(), auto_login=False, verbose=False)
    session._config = SimpleNamespace(model="test-model", name="test")
    try:
        def step(**_):
            session.request_cancel()                               # bấm Dừng giữa lượt
            return response(tool="list_my_datasets")

        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=step))))
        assert session.send("Tôi có dataset nào?", turn_id="turn-7").startswith("Đã dừng theo yêu cầu")
        events = session.events.since(0)
        types = [event["type"] for event in events]
        cancelled, done = events[types.index("turn_cancelled")], events[types.index("turn_done")]
        assert cancelled["turn_id"] == done["turn_id"] == "turn-7"
        assert types.index("turn_cancelled") < types.index("turn_done")
        assert done["reply"].startswith("Đã dừng theo yêu cầu")

        # Vượt trần token giữa lượt: turn_budget_exceeded cũng mang turn_id.
        session.turn_budget = 1
        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
            create=Mock(return_value=response(tool="list_my_datasets")),
        )))
        session.send("Liệt kê lại", turn_id="turn-8")
        [exceeded] = [event for event in session.events.since(done["seq"]) if event["type"] == "turn_budget_exceeded"]
        assert exceeded["turn_id"] == "turn-8"
    finally:
        session.close()


def test_turn_events_carry_message_and_agents():
    session = ChatSession(api=Backend(), auto_login=False, verbose=False)
    session._config = SimpleNamespace(model="test-model", name="test")
    try:
        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=Mock(side_effect=[
            response(tool="ask_data_agent", arguments={"task": "Liệt kê dataset"}),
            response(tool="list_my_datasets"),
            response("Có dataset demo"),
            response("Bạn có dataset demo"),
        ]))))
        session.add_event("Người dùng vừa tải lên dataset demo")
        session.send("  Tôi có dataset nào?  ", turn_id="t-1")
        by_type = {event["type"]: event for event in session.events.since(0)}
        # Câu người dùng gõ, đã bỏ các dòng [Sự kiện] hệ thống chèn vào.
        assert by_type["turn_start"]["message"] == "Tôi có dataset nào?"
        assert by_type["turn_done"]["agents"] == ["data-agent"]
    finally:
        session.close()


def test_corrupt_snapshot_falls_back_to_log(events_repo, llm, db, monkeypatch):
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0)
    sid = chat("Câu hỏi một", turn_id="t-1").json()["session_id"]
    service._sessions[sid].session.add_event("Người dùng vừa tải lên dataset demo")
    assert chat("Câu hỏi hai", session_id=sid, turn_id="t-2").status_code == 200
    top = EventRepository(db).max_seq(sid)
    version = db[SESSIONS].find_one({"_id": sid})["version"]
    db[SESSIONS].update_one({"_id": sid}, {"$set": {"snapshot.schema_version": 99}})
    drop_from_ram(sid)
    calls = len(llm)

    opened = request("POST", "/api/v1/agent/events", json={"session_id": sid, "access_token": "token", "after": 0})
    assert opened.status_code == 200
    entry = service._sessions[sid]
    session = entry.session
    assert session.messages == [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": "Câu hỏi một"}, {"role": "assistant", "content": "Trả lời 1"},
        {"role": "user", "content": "Câu hỏi hai"}, {"role": "assistant", "content": "Trả lời 2"},
    ]
    assert session.pending_events == [RESTORED_NOTE]
    assert session.team.handoff.configs == {} and session.team.handoff.jobs == {}
    assert len(llm) == calls                                      # không lượt nào chạy lại, không gọi LLM
    [marker] = [event for event in session.events.since(0) if event["type"] == "session_restored_partial"]
    assert marker["seq"] == top + 1
    assert "session_restored_partial" in [name for name, _ in _sse_events(opened.text)]
    assert entry.version == version                               # lần ghi sau đè snapshot hỏng

    assert chat("Câu hỏi ba", session_id=sid).status_code == 200
    assert f"[Sự kiện] {RESTORED_NOTE}" in history_text(llm[-1])
    doc = db[SESSIONS].find_one({"_id": sid})
    assert doc["snapshot"]["schema_version"] == persistence.SCHEMA_VERSION and doc["version"] == version + 1
    assert "session_restored_partial" in [row["type"] for row in logged(db, sid)]


def test_unexpected_restore_error_is_500_and_keeps_snapshot(events_repo, llm, db, monkeypatch, caplog):
    """Chỉ snapshot HỎNG (lỗi dữ liệu) mới dựng lại từ nhật ký; lỗi lập trình thì 500, snapshot gốc còn nguyên."""
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0)
    sid = chat("Câu hỏi một", turn_id="t-1").json()["session_id"]
    drop_from_ram(sid)
    stored, rows, calls = db[SESSIONS].find_one({"_id": sid}), logged(db, sid), len(llm)
    real_restore, attempts = persistence.restore_into, []

    def broken(session, snapshot, now=None):
        attempts.append(1)
        time.sleep(0.2)                                           # request đến trong lúc này chờ đúng lần nạp đó
        raise RuntimeError("lỗi lập trình trong restore_into")

    monkeypatch.setattr(persistence, "restore_into", broken)
    barrier = threading.Barrier(3)

    def open_it(_):
        barrier.wait()
        try:
            service._open_entry(sid, "user-1", "token")
        except HTTPException as error:
            return error.status_code, error.detail
        return 200, None

    with caplog.at_level(logging.ERROR, logger="agent.server"), ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(open_it, range(3)))
    assert results == [(500, "session_restore_failed")] * 3 and len(attempts) == 1     # người chờ nhận cùng lỗi
    assert "session_restore_failed" in caplog.text and "RuntimeError" in caplog.text    # log kèm traceback
    assert sid not in service._sessions and sid not in service._LOADING
    assert db[SESSIONS].find_one({"_id": sid}) == stored         # document không bị động tới
    assert logged(db, sid) == rows                               # không có session_restored_partial
    assert len(llm) == calls

    # Request sau thử nạp lại (lỗi đã hết): phiên đầy đủ, không phải bản dựng từ nhật ký.
    monkeypatch.setattr(persistence, "restore_into", real_restore)
    opened = request("POST", "/api/v1/agent/events", json={"session_id": sid, "access_token": "token", "after": 0})
    assert opened.status_code == 200
    session = service._sessions[sid].session
    assert RESTORED_NOTE not in session.pending_events
    assert "session_restored_partial" not in [event["type"] for event in session.events.since(0)]


def test_log_fallback_keeps_compaction_shape_and_cap():
    turns = [(f"Câu hỏi {i}", f"Trả lời {i}") for i in range(35)]
    messages = chat_module.history_from_turns(turns)
    assert messages[0] == {"role": "system", "content": SYSTEM_PROMPT}
    assert "lược bớt 5 lượt" in messages[1]["content"] and messages[2]["role"] == "assistant"
    assert messages[3:5] == [{"role": "user", "content": "Câu hỏi 5"}, {"role": "assistant", "content": "Trả lời 5"}]
    assert len(messages) == 1 + 2 + 2 * 30
    # Lượt lỗi / dở dang không vào lịch sử; reset xoá các lượt trước nó.
    events = [
        {"type": "turn_start", "turn_id": "a", "message": "cũ"}, {"type": "turn_done", "turn_id": "a", "reply": "x"},
        {"type": "session_reset"},
        {"type": "turn_start", "turn_id": "b", "message": "hỏng"}, {"type": "turn_failed", "turn_id": "b"},
        {"type": "turn_start", "turn_id": "c", "message": "mới"}, {"type": "turn_done", "turn_id": "c", "reply": "y"},
        {"type": "turn_start", "turn_id": "d", "message": "dở dang"},
    ]
    assert event_log.turn_pairs(events) == [("mới", "y")]


def test_memory_mode_has_no_event_log(llm):
    # conftest: _STORE = None (AGENT_SESSION_STORE=memory) - không gắn writer, không thread ghi.
    result = chat("Chào")
    assert result.status_code == 200
    assert service._sessions[result.json()["session_id"]].session.event_log is None
    assert not event_log._FLUSHER._writers


def test_dead_event_log_does_not_break_chat(llm, db, monkeypatch, caplog):
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    flaky = FlakyEvents(db, failures=1)
    monkeypatch.setattr(service, "_EVENTS", flaky)
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        first = chat("Chào")
    assert first.status_code == 200 and first.json()["reply"] == "Trả lời 1"          # chat vẫn trả lời
    assert "event_log_error" in caplog.text
    sid = first.json()["session_id"]
    assert logged(db, sid) == []
    monkeypatch.setattr(service, "_store_open_until", 0.0)                             # MongoDB trả lời lại
    assert chat("Tiếp", session_id=sid).status_code == 200
    types = [row["type"] for row in logged(db, sid)]
    assert types == ["turn_start", "turn_done", "turn_start", "turn_done"]               # không mất sự kiện nào


def test_shutdown_closes_event_logs_before_closing_client(llm, db, monkeypatch):
    # Chế độ MongoDB thật: writer lấy DB qua get_db ở mỗi lần ghi (_LazyEventRepository).
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    monkeypatch.setattr(service, "_EVENTS", service._UNRESOLVED)
    calls = []
    monkeypatch.setattr(service, "get_db", lambda: calls.append("get_db") or db)
    monkeypatch.setattr(service, "close_client", lambda: calls.append("close_client"))
    # Không tắt pool thật của module (các test sau còn dùng).
    monkeypatch.setattr(service, "_TURN_POOL", ThreadPoolExecutor(max_workers=1))
    monkeypatch.setattr(service, "_UPLOAD_POOL", ThreadPoolExecutor(max_workers=1))
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 60.0)
    sid = chat("Chào", turn_id="t-1").json()["session_id"]
    session = service._sessions[sid].session
    assert wait_for(lambda: session.event_log._extend is None)    # lệnh gia hạn cuối lượt đã chạy xong
    session.events.emit("job_status", agent="operation-agent", job_id="job-1", status=0)   # thread nền chưa tới hạn
    asyncio.run(service.shutdown_agent())
    assert calls[-1] == "close_client"
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 0.05)        # thread nền (nếu còn) sẽ ghi gần như ngay
    assert [row["type"] for row in logged(db, sid)] == ["turn_start", "turn_done", "job_status"]
    assert not event_log._FLUSHER._writers

    # Lượt bị huỷ lúc tắt vẫn phát sự kiện SAU khi client đã đóng: không ghi, không dựng lại client MongoDB.
    calls.clear()
    session.events.emit("turn_cancelled", agent="manager", error="shutdown", turn_id="t-2")
    session.events.emit("turn_done", agent="manager", reply="Đã dừng", turn_id="t-2")
    session.event_log.flush()
    late = service._new_chat_session("token")                     # phiên đang nạp dở lúc tắt server
    service._attach_event_log(late, "late-session", "user-1")
    late.events.emit("job_status", agent="operation-agent", job_id="job-2", status=0)
    time.sleep(0.3)
    late.close()
    assert calls == [] and len(logged(db, sid)) == 3 and logged(db, "late-session") == []
    assert not event_log._FLUSHER._writers
    assert not any(thread.name == "agent-event-log" for thread in threading.enumerate())
