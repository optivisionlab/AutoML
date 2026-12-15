"""
API lịch sử phiên (spec §8): liệt kê, xem, đọc nhật ký, đổi tên, xoá phiên - mongomock, backend + LLM giả, không gọi gì
thật. Chỉ ĐỌC lịch sử thì không nạp phiên, không nhận lại job (§7.7); phiên của người khác / không có là 404; không lưu
phiên (memory) hay MongoDB không phản hồi là 503. Job xong thì phiên sở hữu được ghi ngay (updated_at, ghi chú Manager).
"""
import asyncio
import concurrent.futures
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx
import mongomock
import pytest
from fastapi import HTTPException
from pymongo.errors import OperationFailure, ServerSelectionTimeoutError

import src.main
from src.modules.agent import event_log, router, service
from src.modules.agent.clients import providers
from src.modules.agent.engine.chat import ChatSession
from src.modules.agent.jobs import watcher as watcher_module
from src.modules.agent.repository import EVENTS, SESSIONS, EventRepository, SessionRepository, WatchRepository

from .test_agent import SUCCESS_JOB, Backend, fast_llm_retries, no_tracing, request, response  # noqa: F401

TOKENS = {"token": "user-1", "other": "user-2"}
PREFIX = "/api/v1/agent"
JOB = "job-h001"
GONE_JOB = "job-gone"


class HistoryBackend(Backend):
    """Backend giả: một job của user-1 (trạng thái đọc từ `state`, test đổi khi job xong), upload dataset được."""

    def __init__(self, state):
        super().__init__()
        self.state = state

    def list_jobs(self):
        return [{**SUCCESS_JOB, "_id": JOB, "status": self.state["status"]}]

    def activate_model(self, job_id, activate):
        return {}

    def upload_dataset_content(self, data_name, filename, content, mime_type):
        return {"_id": "ds-9", "dataName": data_name}


class CountingEvents(EventRepository):
    """EventRepository thật (mongomock), đếm số lần đọc một trang nhật ký."""

    def __init__(self, db):
        super().__init__(db)
        self.pages = 0

    def page(self, *args):
        self.pages += 1
        return super().page(*args)


@pytest.fixture
def db():
    return mongomock.MongoClient().db


@pytest.fixture
def history(db, monkeypatch):
    """Phiên, nhật ký và bản ghi theo dõi job cùng nằm trong một MongoDB giả. Trả WatchRepository."""
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    monkeypatch.setattr(service, "_EVENTS", EventRepository(db))
    watches = WatchRepository(db)
    monkeypatch.setattr(service, "_WATCH_STORE", watches)
    return watches


def watch_threads():
    return [thread for thread in threading.enumerate() if thread.name.startswith("job-watch-") and thread.is_alive()]


def join_watch_threads():
    for thread in watch_threads():
        thread.join(timeout=5)
        assert not thread.is_alive(), "thread theo dõi job không dừng"


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    """Phiên riêng của test, token giả -> owner, circuit MongoDB đóng, kênh /events đóng ngay; không rò thread."""
    monkeypatch.setattr(service, "_sessions", {})
    monkeypatch.setattr(service, "_owner_of", TOKENS.get)
    monkeypatch.setattr(service, "_store_open_until", 0.0)
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0)
    # Watcher hỏi job nhanh (mặc định 20 s): job xong là thread báo và dừng ngay trong test.
    monkeypatch.setattr(watcher_module, "poll_seconds", lambda: 0.02)
    yield
    for entry in list(service._sessions.values()):
        entry.session.close()
    join_watch_threads()
    # Phiên đã xoá cũng phải đóng nhật ký của nó: không còn writer, thread ghi nền tự thoát.
    assert not event_log._FLUSHER._writers, "writer nhật ký chưa được đóng"
    for thread in threading.enumerate():
        if thread.name == "agent-event-log":
            thread.join(timeout=2)
            assert not thread.is_alive(), "thread ghi nhật ký không tự thoát khi không còn writer"


@pytest.fixture
def llm(monkeypatch):
    """
    ChatSession service dựng (mới lẫn nạp lại) dùng backend + LLM giả. Trả trạng thái dùng chung: `job` (trạng thái
    job trên backend giả), `gate` (đặt Event thì lời gọi LLM chờ nó - lượt đang chạy), `entered` (LLM vừa được gọi).
    """
    state = SimpleNamespace(job={"status": 0}, gate=None, entered=threading.Event(), calls=0)

    def create(**kwargs):
        state.calls += 1
        state.entered.set()
        if state.gate is not None:
            assert state.gate.wait(10)
        return response(f"Trả lời {state.calls}")

    def build(**kwargs):
        session = ChatSession(api=HistoryBackend(state.job), auto_login=False, verbose=False)
        session.api.access_token = kwargs.get("access_token")
        session._config = SimpleNamespace(model="test-model", name="test")
        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        return session

    monkeypatch.setattr(service, "ChatSession", build)
    return state


@pytest.fixture
def resumes(monkeypatch):
    """Future của mỗi lần _resume_owner_watches (request KHÔNG chờ nó - chạy nền), để test chờ được."""
    futures = []
    real = service._resume_owner_watches

    def record(*args):
        future = real(*args)
        futures.append(future)
        return future

    monkeypatch.setattr(service, "_resume_owner_watches", record)
    return futures


def settle(futures):
    """Chờ mọi lần nhận lại job chạy nền xong (None = lần đó bỏ qua vì đang có lần khác chạy)."""
    pending = [future for future in futures if future is not None]
    _, not_done = concurrent.futures.wait(pending, timeout=10)
    assert not not_done
    for future in pending:
        future.result()


def auth(token="token"):
    return {"Authorization": f"Bearer {token}"} if token else {}


def api(method, path, token="token", **kwargs):
    return request(method, PREFIX + path, headers=auth(token), **kwargs)


def chat_raw(message, session_id=None, token="token"):
    body = {"message": message, "access_token": token}
    if session_id:
        body["session_id"] = session_id
    return request("POST", PREFIX + "/chat", json=body)


def chat(message, session_id=None, token="token"):
    result = chat_raw(message, session_id, token)
    assert result.status_code == 200, result.text
    return result.json()["session_id"]


def restart():
    """Như server khởi động lại: mọi phiên rời RAM (watcher dừng); bản ghi theo dõi vẫn còn trong tbl_AgentWatch."""
    for sid in list(service._sessions):
        service._sessions.pop(sid).session.close()
    join_watch_threads()


def stored_watches(watches):
    return [(record["job_id"], record["session_id"]) for record in watches.for_owner("user-1")]


def endpoints(session_id):
    """(method, path, kwargs) của 5 endpoint lịch sử."""
    return [
        ("GET", "/sessions", {}),
        ("GET", f"/sessions/{session_id}", {}),
        ("GET", f"/sessions/{session_id}/events", {}),
        ("PATCH", f"/sessions/{session_id}", {"json": {"title": "Tên mới"}}),
        ("DELETE", f"/sessions/{session_id}", {}),
    ]


def version_of(db, session_id):
    doc = db[SESSIONS].find_one({"_id": session_id})
    return None if doc is None else doc["version"]


def wait_until(check, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.01)
    return check()


def listed_ids(token="token", **params):
    result = api("GET", "/sessions", token=token, params=params)
    assert result.status_code == 200, result.text
    return [item["session_id"] for item in result.json()["items"]]


# ---------------------------------------------------------------- liệt kê


def test_list_sessions_owner_only_and_paged(history, llm, db):
    first = chat("Câu hỏi một")
    second = chat("Câu hỏi hai")
    third = chat("Câu hỏi ba")
    foreign = chat("Của người khác", token="other")

    body = api("GET", "/sessions").json()
    assert [item["session_id"] for item in body["items"]] == [third, second, first]     # mới dùng nhất lên đầu
    assert body["next_before"] is None
    top = body["items"][0]
    assert set(top) == {"session_id", "title", "preview", "created_at", "updated_at", "turn_count", "active"}
    doc = db[SESSIONS].find_one({"_id": third})
    assert top == {
        "session_id": third, "title": "Câu hỏi ba", "preview": doc["preview"], "created_at": doc["created_at"],
        "updated_at": doc["updated_at"], "turn_count": 1, "active": False,
    }
    assert top["preview"].startswith("Trả lời")

    page = api("GET", "/sessions", params={"limit": 2}).json()
    assert [item["session_id"] for item in page["items"]] == [third, second]
    assert page["next_before"] == page["items"][-1]["updated_at"]
    rest = api("GET", "/sessions", params={"limit": 2, "before": page["next_before"]}).json()
    assert [item["session_id"] for item in rest["items"]] == [first] and rest["next_before"] is None
    exact = api("GET", "/sessions", params={"limit": 3}).json()
    assert len(exact["items"]) == 3 and exact["next_before"] is None                  # vừa đủ: không còn trang sau

    assert listed_ids(token="other") == [foreign]
    for bad in (0, 101):
        assert api("GET", "/sessions", params={"limit": bad}).status_code == 422


# ---------------------------------------------------------------- lượt đầu của phiên mới (có document ngay từ đầu lượt)


def start_turn(llm, message, session_id=None, token="token"):
    """
    Gửi một tin trong thread, LLM giả đứng chờ (`llm.gate`): trả (thread, results, session_id) khi lượt ĐANG chạy.
    Người gọi phải release_turn.
    """
    llm.gate, llm.entered = threading.Event(), threading.Event()
    known = set(service._sessions)
    results = []
    thread = threading.Thread(
        target=lambda: results.append(chat_raw(message, session_id, token)), name="test-running-turn",
    )
    thread.start()
    assert llm.entered.wait(5), "lượt không chạy tới LLM"
    sid = session_id or next(key for key in service._sessions if key not in known)
    return thread, results, sid


def release_turn(llm, thread):
    llm.gate.set()
    thread.join(10)
    assert not thread.is_alive()


def turn_messages(events):
    return [event.get("message") for event in events if event["type"] == "turn_start"]


class GatedInsert(SessionRepository):
    """Repository thật (mongomock), nhưng insert đứng chờ tới khi test cho đi tiếp."""

    def __init__(self, db):
        super().__init__(db)
        self.inserts = 0
        self.entered, self.go = threading.Event(), threading.Event()

    def insert(self, doc):
        self.inserts += 1
        self.entered.set()
        assert self.go.wait(5)
        return super().insert(doc)


def test_first_turn_session_is_readable_while_running(history, llm, db, monkeypatch):
    """
    Phiên mới đang chạy lượt đầu (huấn luyện có thể chạy hàng phút): F5 / tab mới / điện thoại mở link ?s= phải thấy
    cuộc trò chuyện - có document (tiêu đề tạm từ câu hỏi), có trong danh sách, nhật ký có câu vừa gửi.
    """
    # Thread ghi nền không kịp ghi nhật ký: chỉ lần xả đồng bộ của GET .../events đưa được turn_start xuống MongoDB.
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 60)
    message = "Huấn luyện   mô hình\ndự đoán giá nhà giúp tôi"
    thread, results, sid = start_turn(llm, message)
    try:
        logged = api("GET", f"/sessions/{sid}/events")
        assert logged.status_code == 200, logged.text
        assert turn_messages(logged.json()["events"]) == [message]
        one = api("GET", f"/sessions/{sid}")
        assert one.status_code == 200, one.text
        summary = one.json()
        assert summary["title"] == "Huấn luyện mô hình dự đoán giá nhà giúp tôi"     # như tiêu đề cuối lượt
        assert summary["active"] is True and summary["turn_count"] == 0
        assert listed_ids() == [sid]
    finally:
        release_turn(llm, thread)
    assert results[0].status_code == 200 and results[0].json()["session_id"] == sid
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["title"], doc["turn_count"], doc["preview"]) == (summary["title"], 1, "Trả lời 1")


def test_first_turn_session_is_hidden_from_other_users(history, llm, db, monkeypatch):
    """Phiên trong RAM của người khác (đang chạy lượt đầu): mọi endpoint đọc vẫn 404, không xả nhật ký của họ."""
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 60)
    events = CountingEvents(db)
    monkeypatch.setattr(service, "_EVENTS", events)
    thread, results, sid = start_turn(llm, "Phiên của người khác", token="other")
    try:
        entry = service._sessions[sid]
        queued = len(entry.session.event_log._events)
        for path in (f"/sessions/{sid}", f"/sessions/{sid}/events"):
            result = api("GET", path)
            assert result.status_code == 404 and result.json()["detail"] == "session_not_found", path
        assert listed_ids() == []
        assert events.pages == 0                                     # 404 trước khi đọc nhật ký
        assert queued and len(entry.session.event_log._events) == queued  # không xả nhật ký của người khác
    finally:
        release_turn(llm, thread)
    assert results[0].status_code == 200


def test_first_turn_answers_when_session_write_fails(history, llm, db, monkeypatch, caplog):
    """
    Ghi phiên trước lượt đầu hỏng (MongoDB lỗi): lượt vẫn trả lời, không lỗi nào lọt ra; phiên trong RAM của chính chủ
    vẫn đọc được nhật ký (không 404 dù chưa có document).
    """
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 60)

    class FirstInsertFails(SessionRepository):
        inserts = 0

        def insert(self, doc):
            FirstInsertFails.inserts += 1
            if FirstInsertFails.inserts == 1:
                raise OperationFailure("disk full")             # lỗi của document, không phải mất kết nối
            return super().insert(doc)

    monkeypatch.setattr(service, "_STORE", FirstInsertFails(db))
    with caplog.at_level(logging.ERROR, logger="agent.server"):
        thread, results, sid = start_turn(llm, "Xin chào agent")
        try:
            assert db[SESSIONS].count_documents({"_id": sid}) == 0  # lần ghi trước lượt đã hỏng
            logged = api("GET", f"/sessions/{sid}/events")
            assert logged.status_code == 200, logged.text
            assert turn_messages(logged.json()["events"]) == ["Xin chào agent"]
        finally:
            release_turn(llm, thread)
    assert results[0].status_code == 200 and results[0].json()["reply"] == "Trả lời 1"
    assert "persist_error" in caplog.text and "reason=turn_start" in caplog.text
    doc = db[SESSIONS].find_one({"_id": sid})                     # lần ghi cuối lượt vẫn ghi đủ
    assert (doc["version"], doc["turn_count"], doc["title"]) == (1, 1, "Xin chào agent")


def test_rejected_first_turn_writes_no_document(history, llm, db, monkeypatch):
    """Phiên mới mà lượt đầu bị từ chối (hết hạn mức) chưa từng chạy lượt nào: không có document "ma"."""
    monkeypatch.setattr(service, "_spent_last_hour", lambda owner: 10 ** 12)
    result = chat_raw("Xin chào")
    assert result.status_code == 429
    assert db[SESSIONS].count_documents({}) == 0 and llm.calls == 0


def test_first_turn_write_finishes_before_the_turn_runs(history, llm, db, monkeypatch, caplog):
    """
    Thứ tự (I1): lần ghi trước lượt đầu chạy XONG rồi lượt mới chạy (cùng thread của lượt, cùng persist_lock) - không
    bao giờ chen với lần ghi cuối lượt: không persist_conflict, không đè snapshot cuối lượt, không mất phiên / lượt.
    """
    gated = GatedInsert(db)
    monkeypatch.setattr(service, "_STORE", gated)
    results = []
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        thread = threading.Thread(target=lambda: results.append(chat_raw("Phân tích dữ liệu bán hàng")))
        thread.start()
        try:
            assert gated.entered.wait(5)                          # lần ghi trước lượt đang chạy (Mongo chậm)
            [sid] = list(service._sessions)
            entry = service._sessions[sid]
            time.sleep(0.2)
            assert not llm.entered.is_set()                      # lượt chưa chạy: chờ lần ghi đó xong
            # Kết quả job tới đúng lúc này: lượt đang giữ phiên nên lần ghi nền bỏ qua (lượt tự ghi khi xong).
            service._persist_if_idle(entry, sid, "job_event")
            assert gated.inserts == 1
        finally:
            gated.go.set()
            thread.join(10)
    assert results[0].status_code == 200 and results[0].json()["reply"] == "Trả lời 1"
    assert "persist_conflict" not in caplog.text and "persist_error" not in caplog.text
    assert service._sessions.get(sid) is entry and entry.version == 2
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["version"], doc["turn_count"], doc["preview"]) == (2, 1, "Trả lời 1")
    assert any(m.get("content") == "Trả lời 1" for m in doc["snapshot"]["messages"])   # snapshot cuối lượt thắng


def test_first_turn_waits_for_a_write_already_running(history, llm, db, monkeypatch, caplog):
    """
    Lần ghi nền (kết quả job) đã qua kiểm tra "rảnh" và đang insert khi tin đầu tới: lần ghi trước lượt chờ nó
    (persist_lock), đọc version mới dưới khoá rồi update - không insert trùng (persist_conflict), không mất phiên.
    """
    sid, entry = service._get_entry(None, "token", "user-1")
    entry.session.add_event("Người dùng vừa tải lên dataset 'demo' (id: ds-9)")     # có thứ cần ghi
    gated = GatedInsert(db)
    monkeypatch.setattr(service, "_STORE", gated)
    results = []
    with caplog.at_level(logging.WARNING, logger="agent.server"), \
            concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        background = pool.submit(service._persist_if_idle, entry, sid, "job_event")
        assert gated.entered.wait(5)                              # đang insert, giữ persist_lock
        thread = threading.Thread(target=lambda: results.append(chat_raw("Phân tích dataset vừa tải", sid)))
        thread.start()
        try:
            time.sleep(0.3)
            assert not llm.entered.is_set()                      # lượt chờ lần ghi đang chạy + lần ghi trước lượt
        finally:
            gated.go.set()
            background.result(5)
            thread.join(10)
    assert results[0].status_code == 200 and results[0].json()["session_id"] == sid
    assert "persist_conflict" not in caplog.text and "persist_error" not in caplog.text
    assert gated.inserts == 1 and service._sessions.get(sid) is entry
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["version"], doc["turn_count"], doc["title"]) == (3, 1, "Phân tích dataset vừa tải")
    assert doc["snapshot"]["pending_events"] == []               # dòng [Sự kiện] đã vào lượt, snapshot cuối lượt thắng


def test_events_include_message_sent_just_now(history, llm, db, monkeypatch):
    """Phiên đã có: câu vừa gửi (chưa tới hạn ghi nền ~1 s) có ngay trong GET .../events - phiên trong RAM được xả."""
    sid = chat("Câu hỏi đầu")
    monkeypatch.setattr(event_log, "FLUSH_SECONDS", 60)
    thread, _, _ = start_turn(llm, "Câu hỏi thứ hai", session_id=sid)
    try:
        logged = api("GET", f"/sessions/{sid}/events")
        assert logged.status_code == 200, logged.text
        assert turn_messages(logged.json()["events"]) == ["Câu hỏi đầu", "Câu hỏi thứ hai"]
    finally:
        release_turn(llm, thread)


# ---------------------------------------------------------------- nhật ký


def test_events_endpoint_pages(history, db):
    sid = "s-events"
    db[SESSIONS].insert_one({
        "_id": sid, "owner": "user-1", "title": "Phiên dài", "title_set_by_user": False, "preview": "",
        "created_at": 1.0, "updated_at": 2.0, "turn_count": 40, "version": 3, "snapshot": {},
    })
    uploaded = {"seq": 1, "type": "dataset_uploaded", "time": 1.5, "dataset_id": "ds-9", "name": "iris",
                "data_type": "regression", "filename": "iris.csv", "size_bytes": 8}
    statuses = [{"seq": n, "type": "job_status", "time": float(n), "agent": "operation-agent", "job_id": JOB,
                 "status": 0} for n in range(2, 1201)]
    EventRepository(db).append(sid, "user-1", [uploaded, *statuses], datetime.now(timezone.utc) + timedelta(days=1))

    pages, after = [], 0
    while True:
        result = api("GET", f"/sessions/{sid}/events", params={"after": after})
        assert result.status_code == 200, result.text
        pages.append(result.json())
        after = pages[-1]["last_seq"]
        if not pages[-1]["has_more"] or len(pages) > 5:
            break
    assert [len(page["events"]) for page in pages] == [500, 500, 200]
    assert [(page["last_seq"], page["has_more"]) for page in pages] == [(500, True), (1000, True), (1200, False)]
    assert [event["seq"] for page in pages for event in page["events"]] == list(range(1, 1201))
    # Đúng dạng sự kiện sống của EventBus (dataset_uploaded mang data_type - `type` là loại sự kiện).
    assert pages[0]["events"][:2] == [uploaded, statuses[0]]

    assert api("GET", f"/sessions/{sid}/events", params={"after": 1200}).json() == {
        "events": [], "last_seq": 1200, "has_more": False,
    }
    big = api("GET", f"/sessions/{sid}/events", params={"limit": 1000}).json()
    assert len(big["events"]) == 1000 and big["last_seq"] == 1000 and big["has_more"] is True
    for bad in ({"limit": 0}, {"limit": 1001}, {"after": -1}):
        assert api("GET", f"/sessions/{sid}/events", params=bad).status_code == 422


# ---------------------------------------------------------------- đổi tên, xoá


def test_rename_and_delete(history, llm, db, resumes):
    sid = chat("Huấn luyện mô hình giúp tôi")
    renamed = api("PATCH", f"/sessions/{sid}", json={"title": "  Dự đoán giá nhà  "})
    assert renamed.status_code == 200, renamed.text
    body = renamed.json()
    assert body["session_id"] == sid and body["title"] == "Dự đoán giá nhà" and body["turn_count"] == 1
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["title"], doc["title_set_by_user"], doc["version"]) == ("Dự đoán giá nhà", True, 2)  # version giữ
    entry = service._sessions[sid]
    assert (entry.title, entry.title_set_by_user) == ("Dự đoán giá nhà", True)       # phiên trong RAM biết tên mới

    chat("Lượt sau", session_id=sid)                     # lượt sau không đè tên, không lệch version
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["title"], doc["title_set_by_user"], doc["version"], doc["turn_count"]) == (
        "Dự đoán giá nhà", True, 3, 2,
    )
    assert api("GET", f"/sessions/{sid}").json()["title"] == "Dự đoán giá nhà"
    for bad in ("", "   ", "x" * 121):
        assert api("PATCH", f"/sessions/{sid}", json={"title": bad}).status_code == 422
    assert api("PATCH", f"/sessions/{sid}", json={"title": " " + "x" * 120 + " "}).json()["title"] == "x" * 120

    # Xoá phiên đang theo dõi job.
    assert entry.session.watcher.watch(JOB, max_time=600)
    settle(resumes)
    assert stored_watches(history) == [(JOB, sid)]
    assert api("GET", f"/sessions/{sid}").json()["active"] is True
    entry.session.event_log.flush()
    assert db[EVENTS].count_documents({"session_id": sid}) > 0
    # Một sự kiện còn trong hàng đợi của writer (chưa tới hạn ghi): đóng writer ghi nốt nó - phải TRƯỚC khi xoá nhật ký.
    entry.session.events.emit("job_watch_warning", agent="operation-agent", job_id=JOB, error="mạng chập chờn")

    deleted = api("DELETE", f"/sessions/{sid}")
    assert deleted.status_code == 200 and deleted.json() == {"ok": True}
    assert sid not in service._sessions
    join_watch_threads()                                 # watcher của phiên đã xoá dừng
    for method, path, extra in endpoints(sid)[1:]:
        assert api(method, path, **extra).status_code == 404
    assert chat_raw("Còn đó không?", session_id=sid).status_code == 404
    assert db[SESSIONS].count_documents({"_id": sid}) == 0
    assert db[EVENTS].count_documents({"session_id": sid}) == 0
    assert stored_watches(history) == [(JOB, sid)]       # bản ghi watch GIỮ lại: job vẫn chạy trên backend

    # Phiên khác của cùng người dùng nhận lại job và được báo khi job xong.
    other = chat("Một cuộc trò chuyện khác")
    settle(resumes)
    assert service._sessions[other].session.watcher.active() == [JOB]
    assert stored_watches(history) == [(JOB, other)]
    llm.job["status"] = 1
    join_watch_threads()
    assert stored_watches(history) == []
    assert any(JOB in note for note in service._sessions[other].session.pending_events)
    assert db[SESSIONS].count_documents({"_id": sid}) == 0 and db[EVENTS].count_documents({"session_id": sid}) == 0


def test_rename_before_first_auto_title(history, llm, db):
    """Phiên tạo bằng upload chưa có câu hỏi nào (tiêu đề rỗng): đổi tên rồi chat thì tên tự đặt không đè tên đã đổi."""
    uploaded = request(
        "POST", PREFIX + "/upload", headers=auth(), files={"file": ("iris.csv", b"x,y\n1,2\n")},
        data={"data_type": "regression"},
    )
    assert uploaded.status_code == 200, uploaded.text
    sid = uploaded.json()["session_id"]
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["title"], doc["title_set_by_user"]) == ("", False)

    assert api("PATCH", f"/sessions/{sid}", json={"title": "Dữ liệu iris"}).status_code == 200
    chat("Phân tích dataset vừa tải lên giúp tôi", session_id=sid)
    doc = db[SESSIONS].find_one({"_id": sid})
    assert (doc["title"], doc["title_set_by_user"], doc["turn_count"]) == ("Dữ liệu iris", True, 1)

    # Phiên không còn trong RAM: đổi tên chỉ ghi document, không nạp phiên; nạp lại thì giữ tên.
    restart()
    renamed = api("PATCH", f"/sessions/{sid}", json={"title": "Iris v2"})
    assert renamed.status_code == 200 and renamed.json()["title"] == "Iris v2"
    assert sid not in service._sessions
    chat("Thêm một câu", session_id=sid)
    assert db[SESSIONS].find_one({"_id": sid})["title"] == "Iris v2"


def test_delete_running_session_409(history, llm, db):
    sid = chat("Xin chào")
    llm.gate, llm.entered = threading.Event(), threading.Event()
    results = []
    running = threading.Thread(target=lambda: results.append(chat_raw("Một câu dài", session_id=sid)))
    running.start()
    try:
        assert llm.entered.wait(5)                       # lượt đang chạy (đang chờ LLM)
        assert api("GET", f"/sessions/{sid}").json()["active"] is True
        refused = api("DELETE", f"/sessions/{sid}")
        assert refused.status_code == 409 and refused.json()["detail"] == "session_busy"
        assert sid in service._sessions and db[SESSIONS].count_documents({"_id": sid}) == 1
    finally:
        llm.gate.set()
        running.join(10)
    assert results and results[0].status_code == 200
    assert api("GET", f"/sessions/{sid}").json()["active"] is False
    assert db[SESSIONS].find_one({"_id": sid})["turn_count"] == 2

    assert api("DELETE", f"/sessions/{sid}").status_code == 200
    assert sid not in service._sessions and db[SESSIONS].count_documents({"_id": sid}) == 0


def test_deleted_session_is_never_written_again(history, llm, db):
    """Kết quả job / lần ghi đến muộn của phiên đã xoá không dựng lại document (kể cả phiên chưa ghi lần nào)."""
    sid, entry = service._get_entry(None, "token", "user-1")
    assert entry.version == 0 and db[SESSIONS].count_documents({"_id": sid}) == 0
    assert api("DELETE", f"/sessions/{sid}").status_code == 200       # phiên trong RAM của chính chủ
    assert sid not in service._sessions

    entry.session.watcher._on_finish({"job_id": JOB, "status": None, "error": "đã huỷ"})   # thread theo dõi hỏi dở
    service._persist(entry, sid, "turn_end")
    service._JOB_EVENT_POOL.shutdown(wait=True)          # lần ghi nền vì kết quả job (nếu có) đã chạy xong
    assert db[SESSIONS].count_documents({"_id": sid}) == 0
    assert db[EVENTS].count_documents({"session_id": sid}) == 0


def opener(sid, result, token_owner="user-1"):
    """Thread mở phiên `sid` (như /events của chính phiên đó, hay nhận lại job nền) - ghi entry hoặc mã lỗi vào result."""

    def run():
        try:
            result["entry"] = service._open_entry(sid, token_owner, "token")
        except HTTPException as error:
            result["error"] = error.status_code

    thread = threading.Thread(target=run, name="test-opener")
    result["thread"] = thread
    thread.start()
    thread.join(0.3)
    # Nạp từ mongomock mất vài mili-giây: sau 0,3 s mà thread còn chạy là nó đang CHỜ lần xoá.
    result["waited"] = thread.is_alive()


def test_reopen_during_delete_waits_and_gets_404(history, llm, db, resumes, monkeypatch):
    """
    Mở lại phiên (document vẫn còn) đúng lúc DELETE đang dọn phiên trong RAM: chờ lần xoá rồi nhận 404 - không nạp lại
    thành phiên "ma" trong RAM (theo dõi job, ghi nhật ký sau khi đã xoá, rồi nuốt kết quả job).
    """
    sid = chat("Huấn luyện mô hình giúp tôi")
    entry = service._sessions[sid]
    assert entry.session.watcher.watch(JOB, max_time=600)
    settle(resumes)
    real_flush = service._flush_watch_store
    opened = {}

    def flush_then_reopen(target):
        ok = real_flush(target)
        if target is entry and "thread" not in opened:
            opener(sid, opened)                          # phiên đã rời _sessions, document chưa xoá
        return ok

    monkeypatch.setattr(service, "_flush_watch_store", flush_then_reopen)
    assert api("DELETE", f"/sessions/{sid}").status_code == 200
    opened["thread"].join(5)
    assert opened["waited"] and opened.get("error") == 404 and "entry" not in opened
    assert sid not in service._sessions and sid not in service._LOADING        # không còn mộ bia nào
    join_watch_threads()
    assert stored_watches(history) == [(JOB, sid)]       # không ai theo dõi rồi xoá bản ghi của job
    assert db[EVENTS].count_documents({"session_id": sid}) == 0
    with pytest.raises(HTTPException) as later:          # lần mở sau: thẳng tới MongoDB, không có document -> 404
        service._open_entry(sid, "user-1", "token")
    assert later.value.status_code == 404


def test_open_during_delete_of_unloaded_session_gets_404(history, llm, db, resumes, monkeypatch):
    sid = chat("Huấn luyện mô hình giúp tôi")
    assert service._sessions[sid].session.watcher.watch(JOB, max_time=600)
    settle(resumes)
    restart()                                            # phiên chỉ còn trong MongoDB
    opened = {}

    class OpenDuringDelete(SessionRepository):
        def delete(self, session_id, owner):
            opener(session_id, opened)                   # request khác mở phiên khi document còn đó
            return super().delete(session_id, owner)

    monkeypatch.setattr(service, "_STORE", OpenDuringDelete(db))
    assert api("DELETE", f"/sessions/{sid}").status_code == 200
    opened["thread"].join(5)
    assert opened["waited"] and opened.get("error") == 404
    assert service._sessions == {} and sid not in service._LOADING and watch_threads() == []
    assert stored_watches(history) == [(JOB, sid)]


def test_failed_delete_leaves_session_openable(history, llm, db, resumes, monkeypatch):
    sid = chat("Xin chào")
    restart()
    opened = {}

    class FailingDelete(SessionRepository):
        def delete(self, session_id, owner):
            opener(session_id, opened)
            raise OperationFailure("not primary")        # lỗi của MongoDB (không phải mất kết nối)

    monkeypatch.setattr(service, "_STORE", FailingDelete(db))
    result = api("DELETE", f"/sessions/{sid}")
    assert result.status_code == 503 and result.json()["detail"] == "history_unavailable"
    opened["thread"].join(5)
    assert opened["waited"] and "error" not in opened    # chờ lần xoá; xoá hỏng thì nạp phiên bình thường
    assert service._sessions[sid] is opened["entry"] and sid not in service._LOADING
    assert db[SESSIONS].count_documents({"_id": sid}) == 1


def test_failed_delete_of_loaded_session_leaves_it_openable(history, llm, db, resumes, monkeypatch):
    """
    Xoá phiên ĐANG trong RAM mà xoá document hỏng: bản trong RAM đã bị dừng (không dùng lại được, không ghi nữa), phiên
    mở lại từ document - chat tiếp, ghi tiếp, job của nó được theo dõi lại.
    """
    sid = chat("Huấn luyện mô hình giúp tôi")
    entry = service._sessions[sid]
    assert entry.session.watcher.watch(JOB, max_time=600)
    settle(resumes)
    saved = db[SESSIONS].find_one({"_id": sid})

    class FailingDelete(SessionRepository):
        def delete(self, session_id, owner):
            raise OperationFailure("not primary")

    monkeypatch.setattr(service, "_STORE", FailingDelete(db))
    result = api("DELETE", f"/sessions/{sid}")
    assert result.status_code == 503 and result.json()["detail"] == "history_unavailable"
    assert sid not in service._sessions and sid not in service._LOADING
    assert stored_watches(history) == [(JOB, sid)]       # bản ghi theo dõi job còn nguyên
    service._persist(entry, sid, "turn_end")             # bản cũ đã dừng: không bao giờ ghi nữa
    assert version_of(db, sid) == saved["version"]

    chat("Tiếp tục", session_id=sid)                     # mở lại từ document
    live = service._sessions[sid]
    assert live is not entry and live.turn_count == 2
    reloaded = db[SESSIONS].find_one({"_id": sid})
    assert reloaded["version"] == saved["version"] + 1 and reloaded["turn_count"] == 2
    settle(resumes)
    assert wait_until(lambda: JOB in live.session.watcher.active())     # job được theo dõi lại trong phiên mở lại


def test_delete_ok_when_event_cleanup_fails(history, llm, db, monkeypatch, caplog):
    """Document đã xoá thì phiên đã xoá: xoá nhật ký lỗi chỉ log (TTL dọn nốt, spec §7.5), không trả 503."""
    sid = chat("Xin chào")
    service._sessions[sid].session.event_log.flush()

    class BrokenCleanup(EventRepository):
        def delete_session(self, *args):
            raise ServerSelectionTimeoutError("mongo down")

    monkeypatch.setattr(service, "_EVENTS", BrokenCleanup(db))
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        result = api("DELETE", f"/sessions/{sid}")
    assert result.status_code == 200 and result.json() == {"ok": True}
    assert "delete_events" in caplog.text
    assert db[SESSIONS].count_documents({"_id": sid}) == 0 and sid not in service._sessions
    monkeypatch.setattr(service, "_store_open_until", 0.0)
    assert api("GET", f"/sessions/{sid}").status_code == 404


# ---------------------------------------------------------------- chủ phiên, xác thực


def test_history_endpoints_reject_foreign_and_anonymous(history, llm, db, monkeypatch):
    events = CountingEvents(db)
    monkeypatch.setattr(service, "_EVENTS", events)
    theirs = chat("Phiên của người khác", token="other")
    mine = chat("Phiên của tôi")
    service._sessions[theirs].session.event_log.flush()
    their_doc = db[SESSIONS].find_one({"_id": theirs})
    their_events = db[EVENTS].count_documents({"session_id": theirs})
    assert their_events

    for method, path, extra in endpoints(theirs):
        assert api(method, path, token=None, **extra).status_code == 401
        assert api(method, path, token="bad", **extra).status_code == 401
    for sid in (theirs, "khong-co-phien-nay"):
        for method, path, extra in endpoints(sid)[1:]:
            result = api(method, path, **extra)
            assert result.status_code == 404 and result.json()["detail"] == "session_not_found", (method, path)
    assert events.pages == 0                             # 404 TRƯỚC, không đọc nhật ký của người khác
    assert listed_ids() == [mine]
    assert db[SESSIONS].find_one({"_id": theirs}) == their_doc          # không đổi tên, không xoá
    assert db[EVENTS].count_documents({"session_id": theirs}) == their_events
    assert theirs in service._sessions                   # phiên của người khác vẫn chạy

    restart()                                            # phiên của người khác chỉ còn trong MongoDB: không nạp
    for method, path, extra in endpoints(theirs)[1:]:
        assert api(method, path, **extra).status_code == 404
    assert service._sessions == {}


# ---------------------------------------------------------------- chỉ đọc: không nạp phiên, không nhận lại job (R11)


def test_history_reads_do_not_resume_watches(history, llm, db, resumes, monkeypatch):
    sid = chat("Huấn luyện mô hình giúp tôi")
    assert service._sessions[sid].session.watcher.watch(JOB, max_time=600)
    settle(resumes)
    restart()                                            # job còn chạy: bản ghi còn trong tbl_AgentWatch

    def forbidden(*args, **kwargs):
        raise AssertionError("API chỉ đọc lịch sử không được nạp / tạo phiên")

    for name in ("_open_entry", "_load_entry", "_get_entry", "_get_session", "_claim", "_in_use"):
        monkeypatch.setattr(service, name, forbidden)
    before = len(resumes)
    listed = api("GET", "/sessions")
    one = api("GET", f"/sessions/{sid}")
    logged = api("GET", f"/sessions/{sid}/events")
    assert [result.status_code for result in (listed, one, logged)] == [200, 200, 200]
    assert listed.json()["items"][0]["active"] is True and one.json()["active"] is True    # theo tbl_AgentWatch
    assert "job_watch" in [event["type"] for event in logged.json()["events"]]
    assert len(resumes) == before                        # không nhận lại job
    assert service._sessions == {} and watch_threads() == []
    assert stored_watches(history) == [(JOB, sid)]


# ---------------------------------------------------------------- job xong: ghi phiên sở hữu (R13)


def test_job_result_persists_owning_session(history, llm, db):
    a = chat("Huấn luyện mô hình giúp tôi")
    b = chat("Một cuộc trò chuyện khác")
    assert listed_ids() == [b, a]
    watcher = service._sessions[a].session.watcher
    before = db[SESSIONS].find_one({"_id": a})

    # Job không còn trên backend: job_failed phát TRƯỚC khi phiên ghi dòng [Sự kiện] - lần ghi vẫn có dòng đó.
    assert watcher.watch(GONE_JOB, max_time=600)
    join_watch_threads()
    assert wait_until(lambda: version_of(db, a) == before["version"] + 1)       # ghi nền, sau job_failed
    failed = db[SESSIONS].find_one({"_id": a})
    assert failed["updated_at"] > before["updated_at"]
    assert any(GONE_JOB in note for note in failed["snapshot"]["pending_events"])
    assert listed_ids() == [a, b]                        # phiên có kết quả job lên đầu thanh bên

    chat("Còn gì nữa không?", session_id=b)
    assert listed_ids() == [b, a]
    llm.job["status"] = 1
    assert watcher.watch(JOB, max_time=600)
    join_watch_threads()
    assert wait_until(lambda: version_of(db, a) == failed["version"] + 1)
    done = db[SESSIONS].find_one({"_id": a})
    assert done["updated_at"] > failed["updated_at"]
    assert any(JOB in note and "huấn luyện xong" in note for note in done["snapshot"]["pending_events"])
    assert listed_ids() == [a, b]


def test_job_done_not_delayed_by_slow_session_write(history, llm, db, monkeypatch):
    """Ghi phiên vì kết quả job chạy nền: MongoDB chậm không làm job_done tới frontend muộn theo."""
    sid = chat("Huấn luyện mô hình giúp tôi")
    entry = service._sessions[sid]
    before = db[SESSIONS].find_one({"_id": sid})

    class SlowWrites(SessionRepository):
        def update(self, *args, **kwargs):
            time.sleep(0.5)
            return super().update(*args, **kwargs)

    monkeypatch.setattr(service, "_STORE", SlowWrites(db))
    llm.job["status"] = 1                                # job đã xong: lần hỏi đầu báo ngay
    started = time.monotonic()
    assert entry.session.watcher.watch(JOB, max_time=600)
    assert wait_until(lambda: "job_done" in [event["type"] for event in entry.session.events.since(0)])
    took = time.monotonic() - started
    assert took < 0.3, took                              # không chờ lần ghi 0,5 s
    assert wait_until(lambda: version_of(db, sid) == before["version"] + 1)    # lần ghi vẫn tới, sau đó
    done = db[SESSIONS].find_one({"_id": sid})
    assert done["updated_at"] > before["updated_at"]
    assert any(JOB in note for note in done["snapshot"]["pending_events"])


def test_evicted_entry_never_writes_after_reload(history, llm, db, resumes, monkeypatch, caplog):
    """
    Lần ghi nền vì kết quả job còn xếp hàng khi phiên bị đẩy khỏi RAM rồi được mở lại: bản cũ (đã đẩy ra) không được
    ghi nữa - ghi là vượt version của bản đang sống, lượt sau của nó persist_conflict, bị bỏ và mất lượt đó.
    """
    sid = chat("Huấn luyện mô hình giúp tôi")
    entry = service._sessions[sid]
    assert entry.session.watcher.watch(JOB, max_time=600)
    settle(resumes)
    gate = threading.Event()
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="test-job-event")
    pool.submit(gate.wait, 10)                           # pool ghi nền đang bận (MongoDB chậm / nhiều job cùng xong)
    monkeypatch.setattr(service, "_JOB_EVENT_POOL", pool)

    llm.job["status"] = 1
    join_watch_threads()                                 # job xong: lần ghi vì kết quả job xếp hàng sau việc đang chạy
    assert not entry.session.watcher.active()
    entry.touched = 0.0
    service._sweep()                                     # rảnh, không theo dõi job -> ghi rồi đẩy khỏi RAM
    assert sid not in service._sessions
    evicted = db[SESSIONS].find_one({"_id": sid})
    assert any(JOB in note for note in evicted["snapshot"]["pending_events"])   # lần đẩy ra đã ghi dòng [Sự kiện]

    live = service._open_entry(sid, "user-1", "token")   # người dùng mở lại từ thanh bên
    assert live is not entry and live.version == evicted["version"]
    gate.set()
    pool.shutdown(wait=True)                             # lần ghi đã xếp hàng của bản cũ chạy lúc này
    assert version_of(db, sid) == evicted["version"]

    with caplog.at_level(logging.WARNING, logger="agent.server"):
        chat("Tiếp tục", session_id=sid)
    assert "persist_conflict" not in caplog.text
    assert service._sessions.get(sid) is live
    saved = db[SESSIONS].find_one({"_id": sid})
    assert saved["version"] == evicted["version"] + 1 and saved["turn_count"] == live.turn_count == 2


# ---------------------------------------------------------------- không có store / MongoDB lỗi (R14)


def test_history_unavailable_without_store(llm):
    """conftest: chế độ memory (không lưu phiên) - API lịch sử trả 503 history_unavailable, xác thực vẫn trước."""
    chat("Xin chào")
    for method, path, extra in endpoints("bat-ky"):
        result = api(method, path, **extra)
        assert result.status_code == 503 and result.json()["detail"] == "history_unavailable", (method, path)
        assert api(method, path, token=None, **extra).status_code == 401


def test_history_503_when_store_unavailable(history, llm, db, monkeypatch):
    sid = chat("Xin chào")
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() + 3600)        # circuit đang mở
    for method, path, extra in endpoints(sid):
        result = api(method, path, **extra)
        assert result.status_code == 503 and result.json()["detail"] == "history_unavailable", (method, path)
    assert sid in service._sessions and db[SESSIONS].count_documents({"_id": sid}) == 1   # xoá bị từ chối trước

    class DeadSessions(SessionRepository):
        def list(self, *args, **kwargs):
            raise ServerSelectionTimeoutError("mongo down")

    monkeypatch.setattr(service, "_store_open_until", 0.0)
    monkeypatch.setattr(service, "_STORE", DeadSessions(db))
    result = api("GET", "/sessions")
    assert result.status_code == 503 and result.json()["detail"] == "history_unavailable"
    assert service._store_open_until > 0                 # lỗi kết nối mở circuit chung


def test_history_reads_run_off_the_event_loop(history, db, monkeypatch):
    """MongoDB chậm không làm đứng event loop: request khác vẫn được trả lời trong lúc liệt kê đang chờ."""
    monkeypatch.setattr(providers, "resolve", lambda: SimpleNamespace(name="test", model="test-model"))

    class SlowSessions(SessionRepository):
        entered, returned_at = threading.Event(), None

        def list(self, *args, **kwargs):
            self.entered.set()
            time.sleep(1.0)
            try:
                return super().list(*args, **kwargs)
            finally:
                SlowSessions.returned_at = time.monotonic()

    monkeypatch.setattr(service, "_STORE", SlowSessions(db))

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=src.main.app), base_url="http://agent") as client:
            # Đo từ TRƯỚC khi liệt kê bắt đầu: chạy trên event loop thì chính sleep dưới đây đã phải chờ hết 1 s.
            started = time.monotonic()
            slow = asyncio.create_task(client.get(PREFIX + "/sessions", headers=auth()))
            await asyncio.sleep(0.15)
            listing = SlowSessions.entered.is_set() and not slow.done()
            health = await client.get(PREFIX + "/health")
            answered = time.monotonic()
            return listing, health, answered - started, answered, await slow

    listing, health, took, answered, slow = asyncio.run(scenario())
    assert listing
    assert health.status_code == 200 and took < 0.5 and answered < SlowSessions.returned_at
    assert slow.status_code == 200
