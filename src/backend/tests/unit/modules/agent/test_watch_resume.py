"""
Job đang theo dõi lưu MongoDB (tbl_AgentWatch, mongomock) và báo về ĐÚNG phiên đã tạo nó (spec §7.7): sau restart,
người dùng mở phiên B thì watcher của phiên A (phiên tạo job) chạy lại trong A; A đã bị xoá thì B nhận lại. Không gọi
LLM / backend thật.
"""
import asyncio
import concurrent.futures
import logging
import threading
import time
from types import SimpleNamespace

import httpx
import mongomock
import pytest
from pymongo.errors import OperationFailure, ServerSelectionTimeoutError

import src.main
from src.config.settings import settings
from src.modules.agent import router, service
from src.modules.agent.engine.chat import ChatSession
from src.modules.agent.jobs import watch_store
from src.modules.agent.jobs import watcher as watcher_module
from src.modules.agent.jobs.watcher import JobWatcher
from src.modules.agent.repository import (
    EVENTS, SESSIONS, WATCHES, EventRepository, SessionRepository, WatchRepository,
)

from .test_agent import SUCCESS_JOB, Backend, fast_llm_retries, no_tracing, request, response  # noqa: F401

TOKENS = {"token": "user-1"}
JOB = "job-r001"
WATCH_THREAD = f"job-watch-{JOB[:8]}"


class JobBackend(Backend):
    """Backend giả: một job của user-1; trạng thái đọc từ `state` dùng chung (test đổi khi job xong trên backend)."""

    def __init__(self, state):
        super().__init__()
        self.state = state

    def list_jobs(self):
        return [{**SUCCESS_JOB, "_id": JOB, "status": self.state["status"]}]

    def activate_model(self, job_id, activate):
        return {}


@pytest.fixture
def db():
    return mongomock.MongoClient().db


@pytest.fixture
def watches(db, monkeypatch):
    """Phiên, nhật ký và bản ghi theo dõi job cùng nằm trong một MongoDB giả."""
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    monkeypatch.setattr(service, "_EVENTS", EventRepository(db))
    repo = WatchRepository(db)
    monkeypatch.setattr(service, "_WATCH_STORE", repo)
    return repo


def watch_threads():
    return [thread for thread in threading.enumerate() if thread.name == WATCH_THREAD and thread.is_alive()]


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


@pytest.fixture
def job(monkeypatch):
    """ChatSession service dựng (mới lẫn nạp lại) dùng backend + LLM giả. Trả trạng thái job trên backend giả."""
    state = {"status": 0}

    def build(**kwargs):
        session = ChatSession(api=JobBackend(state), auto_login=False, verbose=False)
        session.api.access_token = kwargs.get("access_token")
        session._config = SimpleNamespace(model="test-model", name="test")
        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
            create=lambda **kw: response("Đã rõ."),
        )))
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


def chat(message, session_id=None):
    body = {"message": message, "access_token": "token"}
    if session_id:
        body["session_id"] = session_id
    result = request("POST", "/api/v1/agent/chat", json=body)
    assert result.status_code == 200
    return result.json()["session_id"]


def open_session(session_id):
    """Người dùng mở phiên từ thanh bên: kênh sự kiện nền nạp phiên vào RAM."""
    return request("POST", "/api/v1/agent/events", json={"session_id": session_id, "access_token": "token", "after": 0})


def session_watching_job():
    """Phiên A: một lượt chat rồi theo dõi job JOB đang chạy (như sau khi người dùng xác nhận thẻ train)."""
    sid = chat("Huấn luyện mô hình giúp tôi")
    assert service._sessions[sid].session.watcher.watch(JOB, max_time=600)
    return sid


def restart():
    """Như server khởi động lại: mọi phiên rời RAM (watcher dừng); bản ghi theo dõi vẫn còn trong tbl_AgentWatch."""
    for sid in list(service._sessions):
        service._sessions.pop(sid).session.close()
    join_watch_threads()


def job_types(events):
    return [event["type"] for event in events if str(event["type"]).startswith("job_")]


def test_job_result_goes_to_owning_session(watches, job, resumes, db):
    a = session_watching_job()
    b = chat("Một cuộc trò chuyện khác")
    settle(resumes)
    assert [(r["job_id"], r["session_id"]) for r in watches.for_owner("user-1")] == [(JOB, a)]
    restart()
    job["status"] = 1                                   # job xong trên backend lúc không ai theo dõi

    assert open_session(b).status_code == 200           # người dùng mở phiên B, KHÔNG phải A
    settle(resumes)
    assert a in service._sessions                       # A được nạp nền vì có job đang theo dõi
    join_watch_threads()

    entry_a, entry_b = service._sessions[a], service._sessions[b]
    assert job_types(entry_a.session.events.since(0)) == ["job_watch", "job_status", "job_done"]
    assert any(JOB in note for note in entry_a.session.pending_events)          # [Sự kiện] cho Manager của A
    assert job_types(entry_b.session.events.since(0)) == []
    assert not any(JOB in note for note in entry_b.session.pending_events)

    entry_a.session.event_log.flush()
    entry_b.session.event_log.flush()
    logged = {sid: [doc["type"] for doc in db[EVENTS].find({"session_id": sid})] for sid in (a, b)}
    assert "job_done" in logged[a]
    assert job_types({"type": kind} for kind in logged[b]) == []
    assert watches.for_owner("user-1") == []            # job đã có kết quả: bản ghi xoá


def test_deleted_owner_session_adopted_by_current(watches, job, resumes, db):
    a = session_watching_job()
    b = chat("Một cuộc trò chuyện khác")
    settle(resumes)
    restart()
    db[SESSIONS].delete_one({"_id": a})                 # người dùng xoá phiên A; bản ghi watch được giữ (spec §7.4)

    assert open_session(b).status_code == 200
    settle(resumes)
    assert a not in service._sessions
    entry_b = service._sessions[b]
    assert entry_b.session.watcher.active() == [JOB]
    # Phiên nhận lại ghi bản ghi theo session_id của nó: lần sau job báo về B.
    assert [(r["job_id"], r["session_id"]) for r in watches.for_owner("user-1")] == [(JOB, b)]

    job["status"] = 1
    join_watch_threads()
    assert job_types(entry_b.session.events.since(0))[0] == "job_watch"
    assert job_types(entry_b.session.events.since(0))[-1] == "job_done"
    assert any(JOB in note for note in entry_b.session.pending_events)
    assert watches.for_owner("user-1") == []


def test_reopening_owning_session_resumes_its_own_job(watches, job, resumes):
    """Mở lại chính phiên A sau restart: nạp A là theo dõi lại job của A (spec §7.2) - A trong RAM rồi thì bước nhận
    lại theo owner để yên bản ghi của nó."""
    a = session_watching_job()
    settle(resumes)
    restart()
    job["status"] = 1

    assert open_session(a).status_code == 200
    settle(resumes)
    join_watch_threads()
    assert job_types(service._sessions[a].session.events.since(0)) == ["job_watch", "job_status", "job_done"]
    assert watches.for_owner("user-1") == []


def test_cancel_and_reset_do_not_resume_watches(watches, job, resumes):
    a = session_watching_job()
    b = chat("Một cuộc trò chuyện khác")
    settle(resumes)
    restart()

    before = len(resumes)
    for path, extra in (("/api/v1/agent/cancel", {}), ("/api/v1/agent/reset", {"message": "reset"})):
        result = request("POST", path, json={"session_id": b, "access_token": "token", **extra})
        assert result.status_code == 200
    assert len(resumes) == before                        # không phải endpoint nhận lại job (spec §7.7)
    assert a not in service._sessions and watch_threads() == []
    assert [(r["job_id"], r["session_id"]) for r in watches.for_owner("user-1")] == [(JOB, a)]


def test_watch_repository_used_by_default(monkeypatch, db):
    opened = []
    monkeypatch.setattr(watch_store, "get_db", lambda: opened.append(True) or db)
    monkeypatch.setattr(settings.AGENT, "SESSION_STORE", "memory")
    assert watch_store.default_store() is None
    for value in (None, "mongo"):                        # mặc định: MongoDB
        monkeypatch.setattr(settings.AGENT, "SESSION_STORE", value)
        store = watch_store.default_store()
        assert isinstance(store, WatchRepository)
    assert opened == []                                  # lazy: dựng store không kết nối MongoDB

    stale = time.time() - watch_store.RECORD_TTL_SECONDS - 60
    db[WATCHES].insert_one({"owner": "u9", "job_id": "old", "session_id": "s9", "record": {}, "updated_at": stale})
    store.save("user-1", "job-1", "s1", {"auto_state": "off"})
    assert opened                                        # lần dùng đầu mới lấy db
    assert db[WATCHES].count_documents({"job_id": "old"}) == 0      # và dọn bản ghi quá hạn một lần
    assert store.for_owner("user-1") == [{"auto_state": "off", "job_id": "job-1", "session_id": "s1"}]
    store.remove("user-1", "job-1")
    assert store.for_owner("user-1") == []


def test_watch_store_honours_store_circuit(monkeypatch, db, caplog):
    monkeypatch.setattr(settings.AGENT, "SESSION_STORE", None)
    store = service._default_watch_store()               # đúng store mà service dựng lúc import
    opened = []
    monkeypatch.setattr(watch_store, "get_db", lambda: opened.append(True) or db)
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() + service.STORE_COOLDOWN_SECONDS)

    started = time.monotonic()
    with caplog.at_level(logging.WARNING, logger="agent.watch_store"):
        assert store.save("user-1", "job-1", "s1", {}) is False      # circuit mở: bỏ qua ngay, chỉ log
        assert store.remove("user-1", "job-1") is False
        with pytest.raises(service.StoreUnavailable):
            store.for_owner("user-1")                    # đọc thì người gọi phải biết là không đọc được
    assert opened == [] and time.monotonic() - started < 0.2
    assert "circuit open" in caplog.text

    def dead():
        raise ServerSelectionTimeoutError("mongo down")

    monkeypatch.setattr(service, "_store_open_until", 0.0)
    monkeypatch.setattr(watch_store, "get_db", dead)
    assert store.save("user-1", "job-1", "s1", {}) is False          # chưa ghi: watcher giữ lệnh, ghi lại sau
    assert service._store_open_until > 0                 # lỗi kết nối mở circuit chung (lưu phiên cũng bỏ qua)

    monkeypatch.setattr(service, "_store_open_until", time.monotonic() - 1)        # hết thời gian chờ
    monkeypatch.setattr(watch_store, "get_db", lambda: db)
    assert store.save("user-1", "job-1", "s1", {}) is True
    assert service._store_open_until == 0.0              # Mongo trả lời: circuit đóng
    assert [r["job_id"] for r in store.for_owner("user-1")] == ["job-1"]


def test_concurrent_requests_resume_once(watches, job, resumes, monkeypatch):
    a = session_watching_job()
    b = chat("Một cuộc trò chuyện khác")
    settle(resumes)
    restart()

    started = []
    real_watch = JobWatcher.watch

    def counting_watch(self, job_id, **kwargs):
        ok = real_watch(self, job_id, **kwargs)
        if ok:
            started.append(job_id)
        return ok

    monkeypatch.setattr(JobWatcher, "watch", counting_watch)
    real_for_owner = watches.for_owner

    def slow_for_owner(owner):
        time.sleep(0.1)                                  # MongoDB chậm: các request chồng lên nhau
        return real_for_owner(owner)

    monkeypatch.setattr(watches, "for_owner", slow_for_owner)

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=src.main.app), base_url="http://agent") as client:
            return await asyncio.gather(
                client.post("/api/v1/agent/events", json={"session_id": b, "access_token": "token", "after": 0}),
                client.post("/api/v1/agent/token", json={"session_id": b, "access_token": "token"}),
                client.post("/api/v1/agent/events", json={"session_id": a, "access_token": "token", "after": 0}),
            )

    before = len(resumes)
    results = asyncio.run(scenario())
    assert [result.status_code for result in results] == [200, 200, 200]
    settle(resumes)
    assert len(resumes) - before == 3                    # cả ba request đều đi qua bước nhận lại job
    assert len(watch_threads()) == 1 and started == [JOB]               # mỗi job đúng MỘT watcher
    assert service._sessions[a].session.watcher.active() == [JOB]
    assert service._sessions[b].session.watcher.active() == []

    # Đang có lần nhận lại của owner này chạy: request khác bỏ qua, không chờ.
    lock = service._owner_resume_lock("user-1")
    assert lock.acquire(blocking=False)
    try:
        assert service._resume_owner_watches("user-1", "token", b) is None
    finally:
        lock.release()


def test_stale_record_does_not_rewatch_a_finished_job(watches):
    """Bản ghi đọc TRƯỚC khi job xong (đọc chậm, chạy song song) không được làm watcher báo job lần hai."""
    events = []
    api = JobBackend({"status": 1})
    watcher = JobWatcher(api, lambda type, **data: events.append(type), lambda summary: None, poll=0.01)
    watcher.attach_store(watches, "user-1", "s1")
    # Bản ghi như for_owner trả về lúc job còn đang được theo dõi.
    stale = [{"max_time": 60, "requirements": None, "dataset_id": None, "problem_type": None, "auto_state": "off",
              "added_constraints": [], "paused": False, "job_id": JOB, "session_id": "s1"}]
    watcher.watch(JOB, max_time=60)
    join_watch_threads()
    assert events.count("job_done") == 1 and watches.for_owner("user-1") == []

    assert watcher.resume(stale) == []
    join_watch_threads()
    assert events.count("job_done") == 1 and watches.for_owner("user-1") == []


# ---------------------------------------------------------------- ghi tbl_AgentWatch: ngoài khoá watcher, ghi lại khi lỗi


class GatedStore:
    """tbl_AgentWatch trả lời chậm (Mongo chậm, không chết: circuit không mở): mỗi lệnh ghi chờ tới khi test cho đi."""

    def __init__(self, inner=None):
        self.inner = inner
        self.entered, self.go = threading.Event(), threading.Event()

    def _gate(self):
        self.entered.set()
        assert self.go.wait(5)

    def save(self, *args):
        self._gate()
        return self.inner.save(*args) if self.inner else None

    def remove(self, *args):
        self._gate()
        return self.inner.remove(*args) if self.inner else None

    def for_owner(self, owner):
        return self.inner.for_owner(owner) if self.inner else []


class FlakyWatches(WatchRepository):
    """
    WatchRepository thật (mongomock); `fail_saves` lần save kế tiếp hết thời gian chọn server, `fail_removes` lần remove
    kế tiếp lỗi kiểu khác (không phải mất kết nối: circuit không mở).
    """

    def __init__(self, db):
        super().__init__(db)
        self.fail_saves = self.fail_removes = 0

    def save(self, *args):
        if self.fail_saves:
            self.fail_saves -= 1
            raise ServerSelectionTimeoutError("mongo down")
        return super().save(*args)

    def remove(self, *args):
        if self.fail_removes:
            self.fail_removes -= 1
            raise OperationFailure("not primary")
        return super().remove(*args)


class TwoJobBackend(Backend):
    """Backend giả: user-1 có hai job đang chạy."""

    def list_jobs(self):
        return [{**SUCCESS_JOB, "_id": job_id, "status": 0} for job_id in (BAD_JOB, JOB)]


BAD_JOB = "job-bad1"


class RejectingWatches(WatchRepository):
    """MongoDB trả lời nhưng từ chối mãi bản ghi của BAD_JOB (lỗi không phải mất kết nối); job khác ghi bình thường."""

    def __init__(self, db):
        super().__init__(db)
        self.rejected = 0

    def save(self, owner, job_id, *args):
        if job_id == BAD_JOB:
            self.rejected += 1
            raise OperationFailure("document failed validation")
        return super().save(owner, job_id, *args)


@pytest.fixture
def lazy_watches(db, monkeypatch):
    """Như production: store dựng bởi service (lazy, qua get_db), dùng chung circuit breaker với lưu phiên."""
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    monkeypatch.setattr(service, "_EVENTS", EventRepository(db))
    monkeypatch.setattr(watch_store, "get_db", lambda: db)
    monkeypatch.setattr(settings.AGENT, "SESSION_STORE", None)
    repo = service._default_watch_store()
    monkeypatch.setattr(service, "_WATCH_STORE", repo)
    return repo


def stored(db):
    """(session_id, auto_state) của bản ghi JOB trong tbl_AgentWatch, hoặc None khi không có."""
    doc = db[WATCHES].find_one({"owner": "user-1", "job_id": JOB})
    return None if doc is None else (doc["session_id"], doc["record"].get("auto_state"))


def wait_until(check, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.02)
    return check()


def timed(fn):
    started = time.monotonic()
    fn()
    return time.monotonic() - started


def test_slow_watch_store_never_blocks_watcher_readers(monkeypatch):
    """
    Ghi tbl_AgentWatch chậm KHÔNG được giữ khoá của watcher: event loop đọc watcher (hello của /events) và nhả phiên
    (_release, sau _LOAD_LOCK mà _sweep giữ khi gọi watcher.active()) ở cuối mọi request.
    """
    store = GatedStore()
    watcher = JobWatcher(JobBackend({"status": 0}), lambda type, **data: None, lambda summary: None, poll=60)
    watcher.attach_store(store, "user-1", "s1")
    service._sessions["s1"] = service._Entry(SimpleNamespace(watcher=watcher, close=lambda: None), "user-1")
    other = service._Entry(SimpleNamespace(close=lambda: None), "user-1")
    other.pins = 1
    safety = threading.Timer(1.0, store.go.set)          # code cũ: không có cái này thì test treo
    safety.start()
    try:
        starting = threading.Thread(target=watcher.watch, args=(JOB,), kwargs={"max_time": 60})
        starting.start()
        assert store.entered.wait(2)                     # đang có một lần ghi tbl_AgentWatch dở
        sweeping = threading.Thread(target=service._sweep)  # như _claim của /chat: giữ _LOAD_LOCK, gọi watcher.active()
        sweeping.start()
        time.sleep(0.05)
        release_wait = timed(lambda: service._release(other))   # event loop, cuối mọi request qua _in_use
        hello_wait = timed(lambda: (watcher.active(), watcher.auto_activate_map(),
                                    watcher.auto_activate_constraints_map()))
        store.go.set()
        starting.join(5)
        sweeping.join(5)

        store.entered.clear()
        store.go.clear()
        safety = threading.Timer(1.0, store.go.set)
        safety.start()
        cancelling = threading.Thread(target=watcher.set_auto_activate, args=(JOB, False))
        cancelling.start()
        assert store.entered.wait(2)
        cancel_wait = timed(lambda: (watcher.active(), watcher.auto_activate_map()))
        store.go.set()
        cancelling.join(5)
    finally:
        store.go.set()
        safety.cancel()
        watcher.stop()
    assert release_wait < 0.3 and hello_wait < 0.3 and cancel_wait < 0.3, (release_wait, hello_wait, cancel_wait)
    assert watcher.auto_state(JOB) == "cancelled"


def test_in_flight_save_never_overwrites_newer_state(db):
    """Lần ghi cũ đang dở không đè trạng thái mới hơn, và không làm sống lại bản ghi đã xoá."""
    store = GatedStore(WatchRepository(db))
    watcher = JobWatcher(JobBackend({"status": 0}), lambda type, **data: None, lambda summary: None, poll=60)
    watcher.attach_store(store, "user-1", "s1")
    try:
        starting = threading.Thread(target=watcher.watch, args=(JOB,), kwargs={"max_time": 60, "auto_activate": True})
        starting.start()
        assert store.entered.wait(2)                     # bản ghi "pending" đang ghi dở
        cancelling = threading.Thread(target=watcher.set_auto_activate, args=(JOB, False))
        cancelling.start()
        cancelling.join(0.2)
        store.go.set()
        starting.join(5)
        cancelling.join(5)
        assert stored(db) == ("s1", "cancelled")         # trạng thái MỚI thắng

        store.go.clear()
        store.entered.clear()
        resaving = threading.Thread(target=watcher.set_auto_activate, args=(JOB, True))
        resaving.start()
        assert store.entered.wait(2)                     # bản ghi "pending" đang ghi dở...
        forgetting = threading.Thread(target=watcher._forget, args=(JOB,))   # ...thì job có kết quả cuối
        forgetting.start()
        forgetting.join(0.2)
        store.go.set()
        resaving.join(5)
        forgetting.join(5)
        assert stored(db) is None                        # bản ghi đã xoá không sống lại
    finally:
        store.go.set()
        watcher.stop()


def test_skipped_remove_is_replayed_before_eviction(lazy_watches, job, resumes, db, monkeypatch):
    sid = session_watching_job()
    settle(resumes)
    entry = service._sessions[sid]
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() + 3600)     # MongoDB vừa lỗi: circuit mở
    job["status"] = 1
    join_watch_threads()                                 # job xong: lệnh xoá bản ghi bị bỏ qua
    assert job_types(entry.session.events.since(0))[-1] == "job_done"
    assert stored(db) == (sid, "off")

    entry.touched = 0.0
    service._sweep()                                     # circuit mở: không ghi được gì, phiên ở lại RAM
    assert sid in service._sessions

    monkeypatch.setattr(service, "_store_open_until", 0.0)                         # MongoDB trả lời lại
    service._sweep()                                     # ghi phiên + ghi lại lệnh xoá còn chờ, rồi mới rời RAM
    assert stored(db) is None and sid not in service._sessions

    assert open_session(sid).status_code == 200          # mở lại: job đã xong không bị theo dõi / báo lần hai
    settle(resumes)
    join_watch_threads()
    assert job_types(service._sessions[sid].session.events.since(0)) == []


def test_auto_activate_change_is_replayed_after_store_failure(lazy_watches, job, resumes, db, monkeypatch):
    sid = chat("Huấn luyện rồi tự kích hoạt giúp tôi")
    assert service._sessions[sid].session.watcher.watch(JOB, max_time=600, auto_activate=True)
    settle(resumes)
    assert stored(db) == (sid, "pending")

    def dead():
        raise ServerSelectionTimeoutError("mongo down")

    monkeypatch.setattr(watch_store, "get_db", dead)
    result = request("POST", "/api/v1/agent/auto-activate",
                     json={"session_id": sid, "access_token": "token", "job_id": JOB, "enabled": False})
    assert result.status_code == 200
    settle(resumes)
    assert service._sessions[sid].session.watcher.auto_state(JOB) == "cancelled"
    assert stored(db) == (sid, "pending")                # chưa ghi được: restart lúc này sẽ khôi phục lời hứa đã huỷ

    monkeypatch.setattr(watch_store, "get_db", lambda: db)
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() - 1)        # hết thời gian chờ
    assert wait_until(lambda: stored(db) == (sid, "cancelled"))   # nhịp hỏi kế tiếp của watcher ghi lại


def test_failed_adoption_save_is_replayed_under_new_session(db, job, resumes, monkeypatch):
    flaky = FlakyWatches(db)
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    monkeypatch.setattr(service, "_EVENTS", EventRepository(db))
    monkeypatch.setattr(service, "_WATCH_STORE", flaky)
    a = session_watching_job()
    b = chat("Một cuộc trò chuyện khác")
    settle(resumes)
    restart()
    db[SESSIONS].delete_one({"_id": a})

    flaky.fail_saves = 1                                 # lần ghi lại theo phiên nhận lại (B) bị lỗi
    assert open_session(b).status_code == 200
    settle(resumes)
    assert flaky.fail_saves == 0
    assert service._sessions[b].session.watcher.active() == [JOB]
    assert wait_until(lambda: stored(db) == (b, "off"))  # ghi lại ở nhịp hỏi sau: lần sau job báo về B, không về A


def test_rejected_watch_record_neither_blocks_others_nor_retries_forever(db, caplog):
    """
    Một bản ghi MongoDB từ chối mãi không chặn ghi bản ghi của job khác, và bị bỏ sau MAX_STORE_WRITE_FAILURES lần
    (không giữ phiên trong RAM và ghi log lỗi mãi). Mất kết nối / circuit mở thì khác: ghi lại tới khi được.
    """
    store = RejectingWatches(db)
    watcher = JobWatcher(TwoJobBackend(), lambda type, **data: None, lambda summary: None, poll=60)
    watcher.attach_store(store, "user-1", "s1")
    try:
        assert watcher.watch(BAD_JOB, max_time=60)
        assert watcher.watch(JOB, max_time=60)
        assert stored(db) is not None and stored(db)[0] == "s1"      # job sau vẫn được ghi
        with caplog.at_level(logging.ERROR, logger=watcher_module._log.name):
            drained = [watcher.flush_store() for _ in range(watcher_module.MAX_STORE_WRITE_FAILURES)]
    finally:
        watcher.stop()
    assert drained[-1] is True and watcher.flush_store() is True
    assert store.rejected == watcher_module.MAX_STORE_WRITE_FAILURES
    assert any("bỏ lệnh" in record.getMessage() and BAD_JOB in record.getMessage() for record in caplog.records)


def test_session_with_unsaved_watch_state_stays_in_ram(db, job, resumes, monkeypatch):
    """Ghi phiên được nhưng lệnh xoá bản ghi watch lỗi: chưa đẩy phiên khỏi RAM (đóng phiên là mất lệnh đó)."""
    flaky = FlakyWatches(db)
    monkeypatch.setattr(service, "_STORE", SessionRepository(db))
    monkeypatch.setattr(service, "_EVENTS", EventRepository(db))
    monkeypatch.setattr(service, "_WATCH_STORE", flaky)
    sid = session_watching_job()
    settle(resumes)
    flaky.fail_removes = 1000                            # MongoDB từ chối mọi lệnh xoá bản ghi watch, tới khi hồi lại
    job["status"] = 1
    join_watch_threads()
    assert stored(db) == (sid, "off")
    # Lần ghi phiên khi job xong (reason job_event, chạy nền) đã tới: lượt dọn dưới đây là lần ghi kế tiếp.
    assert wait_until(lambda: any(JOB in note for note in db[SESSIONS].find_one({"_id": sid})["snapshot"]["pending_events"]))
    written = db[SESSIONS].find_one({"_id": sid})["version"]
    failed_before = flaky.fail_removes

    service._sessions[sid].touched = 0.0
    service._sweep()
    assert sid in service._sessions and flaky.fail_removes == failed_before - 1    # thử ghi lại, vẫn lỗi: ở lại RAM
    assert db[SESSIONS].find_one({"_id": sid})["version"] == written + 1     # phiên vẫn được ghi
    flaky.fail_removes = 0                               # MongoDB nhận lệnh xoá trở lại
    service._sweep()                                     # lượt dọn sau: ghi lại được, rồi mới rời RAM
    assert stored(db) is None and sid not in service._sessions
