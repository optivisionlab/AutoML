"""Lưu / nạp phiên agent qua MongoDB (mongomock): nạp lại sau restart, 404 cho phiên lạ, đẩy phiên rảnh khỏi RAM."""
import asyncio
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx
import mongomock
import pytest
from fastapi import HTTPException
from pymongo.errors import ServerSelectionTimeoutError

import src.main
from src.config.settings import settings
from src.modules.agent import persistence, router, service
from src.modules.agent.clients import providers
from src.modules.agent.engine.chat import ChatSession
from src.modules.agent.repository import SESSIONS, SessionRepository

from .test_agent import Backend, _sse_events, fast_llm_retries, no_tracing, request, response  # noqa: F401

TOKENS = {"token": "user-1", "other": "user-2"}


@pytest.fixture
def db():
    return mongomock.MongoClient().db


@pytest.fixture
def store(db, monkeypatch):
    repo = SessionRepository(db)
    monkeypatch.setattr(service, "_STORE", repo)
    return repo


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    """Phiên của test nằm trong dict riêng (đóng hết khi xong); token giả -> owner; circuit MongoDB đóng."""
    monkeypatch.setattr(service, "_sessions", {})
    monkeypatch.setattr(service, "_owner_of", TOKENS.get)
    monkeypatch.setattr(service, "_store_open_until", 0.0)
    yield
    for entry in list(service._sessions.values()):
        entry.session.close()


@pytest.fixture
def llm(monkeypatch):
    """ChatSession service dựng (phiên mới lẫn phiên nạp lại) dùng backend + LLM giả; ghi lại messages Manager nhận."""
    seen = []

    def create(**kwargs):
        seen.append(json.loads(json.dumps(kwargs["messages"], default=str)))
        return response(f"Trả lời {len(seen)}")

    def build(**kwargs):
        assert kwargs.get("auto_login") is False
        session = ChatSession(api=Backend(), auto_login=False, verbose=False)
        session.api.access_token = kwargs.get("access_token")
        session._config = SimpleNamespace(model="test-model", name="test")
        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        return session

    monkeypatch.setattr(service, "ChatSession", build)
    return seen


def chat(message, session_id=None, token="token"):
    body = {"message": message, "access_token": token}
    if session_id:
        body["session_id"] = session_id
    return request("POST", "/api/v1/agent/chat", json=body)


def drop_from_ram(session_id):
    """Như server vừa khởi động lại: phiên không còn trong RAM (không ghi gì thêm)."""
    service._sessions.pop(session_id).session.close()


def history_text(messages) -> str:
    return json.dumps(messages, ensure_ascii=False)


class SlowStore:
    """Bọc repository thật: đếm số lần load, làm load chậm (Mongo chậm) và ghi lại lúc load trả về."""

    def __init__(self, inner, delay):
        self.inner, self.delay, self.loads = inner, delay, 0
        self.returned_at = None
        self._lock = threading.Lock()

    def load(self, session_id, owner):
        with self._lock:
            self.loads += 1
        time.sleep(self.delay)
        try:
            return self.inner.load(session_id, owner)
        finally:
            self.returned_at = time.monotonic()

    def __getattr__(self, name):
        return getattr(self.inner, name)


class DeadStore:
    """MongoDB chết: mọi lệnh hết thời gian chọn server."""

    def insert(self, doc):
        raise ServerSelectionTimeoutError("mongo down")

    def update(self, *args, **kwargs):
        raise ServerSelectionTimeoutError("mongo down")

    def load(self, *args, **kwargs):
        raise ServerSelectionTimeoutError("mongo down")


class FailingSlowStore:
    """MongoDB chết kiểu chậm: mỗi lệnh chờ 0,3 s rồi mới lỗi (như hết serverSelectionTimeoutMS)."""

    def __init__(self):
        self.calls = 0

    def _fail(self):
        self.calls += 1
        time.sleep(0.3)
        raise ServerSelectionTimeoutError("mongo down")

    def insert(self, doc):
        self._fail()

    def update(self, *args, **kwargs):
        self._fail()

    def load(self, *args, **kwargs):
        self._fail()


class GatedStore:
    """Repository thật, nhưng insert đứng chờ tới khi test cho đi tiếp (giữ một lệnh đang chạy giữa chừng)."""

    def __init__(self, inner):
        self.inner, self.calls = inner, 0
        self.entered, self.go = threading.Event(), threading.Event()

    def insert(self, doc):
        self.calls += 1
        self.entered.set()
        assert self.go.wait(5)
        return self.inner.insert(doc)

    def __getattr__(self, name):
        return getattr(self.inner, name)


def fake_shutdown_pools(monkeypatch):
    """shutdown_agent trong test: không tắt pool thật của module (các test sau còn dùng), không đóng client thật."""
    monkeypatch.setattr(service, "close_client", lambda: None)
    monkeypatch.setattr(service, "_TURN_POOL", ThreadPoolExecutor(max_workers=1))
    monkeypatch.setattr(service, "_UPLOAD_POOL", ThreadPoolExecutor(max_workers=1))


def test_store_is_chosen_lazily_from_settings(monkeypatch, db):
    monkeypatch.setattr(service, "_STORE", service._UNRESOLVED)
    opened = []
    monkeypatch.setattr(service, "get_db", lambda: opened.append(True) or db)
    monkeypatch.setattr(settings.AGENT, "SESSION_STORE", "memory")
    assert service._store() is None and opened == []
    monkeypatch.setattr(settings.AGENT, "SESSION_STORE", None)        # mặc định: MongoDB
    assert isinstance(service._store(), SessionRepository) and isinstance(service._store(), SessionRepository)
    assert len(opened) == 2      # mỗi lần dùng đều qua get_db (client dùng chung, index chưa xong thì thử lại)


def test_restart_then_events_loads_session(store, llm, db, monkeypatch):
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0.2)
    first = chat("Chào bạn, tôi muốn train model")
    assert first.status_code == 200
    sid = first.json()["session_id"]
    entry = service._sessions[sid]
    card = entry.session.team.actions.propose(
        "activate", key="activation:job-1", params={"job_id": "job-1", "activate": True},
        summary={"job_id": "job-1"}, api=entry.session.api,
    )
    service._persist(entry, sid, "test")

    # Server khởi động lại: RAM trống, chỉ còn MongoDB.
    for key in list(service._sessions):
        drop_from_ram(key)

    events = request("POST", "/api/v1/agent/events", json={"session_id": sid, "access_token": "token", "after": 0})
    assert events.status_code == 200
    name, hello = _sse_events(events.text)[0]
    assert name == "hello"
    [restored] = hello["pending_actions"]
    assert restored["action_id"] == card.action_id and restored["token"] and restored["token"] != card.token
    assert sid in service._sessions

    second = chat("Còn bước nào nữa?", session_id=sid)
    assert second.status_code == 200 and second.json()["session_id"] == sid
    seen = history_text(llm[-1])
    assert "Chào bạn, tôi muốn train model" in seen and "Trả lời 1" in seen
    assert db[SESSIONS].find_one({"_id": sid})["turn_count"] == 2


def test_unknown_or_foreign_session_is_404(store, llm, db, monkeypatch):
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0)
    in_ram = chat("Phiên của người khác", token="other").json()["session_id"]
    only_db = chat("Phiên khác của người khác", token="other").json()["session_id"]
    drop_from_ram(only_db)
    ram_before, docs_before, calls_before = sorted(service._sessions), list(db[SESSIONS].find()), len(llm)

    extras = {
        "/api/v1/agent/chat": {"message": "Xin chào"},
        "/api/v1/agent/chat/stream": {"message": "Xin chào"},
        "/api/v1/agent/events": {"after": 0},
        "/api/v1/agent/confirm": {"action_id": "act-1", "token": "t", "decision": "confirm"},
        "/api/v1/agent/reset": {"message": "reset"},
        "/api/v1/agent/token": {},
        "/api/v1/agent/cancel": {},
        "/api/v1/agent/auto-activate": {"job_id": "job-1", "enabled": False},
    }
    for sid in ("khong-co-phien-nay", in_ram, only_db):
        for path, extra in extras.items():
            result = request("POST", path, json={"session_id": sid, "access_token": "token", **extra})
            assert (path, result.status_code, result.json()) == (path, 404, {"detail": "session_not_found"})

    # Không tạo, không nạp, không chạy lượt nào, không ghi gì.
    assert sorted(service._sessions) == ram_before
    assert list(db[SESSIONS].find()) == docs_before
    assert len(llm) == calls_before


def test_memory_mode_unknown_session_is_404(llm):
    # conftest: _STORE = None (AGENT_SESSION_STORE=memory) - phiên lạ cũng không lặng lẽ tạo mới.
    result = chat("Xin chào", session_id="khong-co-phien-nay")
    assert result.status_code == 404 and result.json() == {"detail": "session_not_found"}
    assert service._sessions == {} and llm == []


def test_no_session_id_creates_new(store, llm, db):
    result = chat("Chào bạn")
    assert result.status_code == 200
    sid = result.json()["session_id"]
    entry = service._sessions[sid]
    doc = db[SESSIONS].find_one({"_id": sid})
    # version 2: một lần ghi trước lượt đầu (phiên có document ngay từ đầu lượt) + lần ghi cuối lượt.
    assert doc["owner"] == "user-1" and doc["version"] == 2 and doc["turn_count"] == 1
    assert doc["title"] == "Chào bạn" and doc["title_set_by_user"] is False and doc["preview"] == "Trả lời 1"
    assert doc["last_event_seq"] == entry.session.events.last_seq > 0
    assert doc["snapshot"]["schema_version"] == persistence.SCHEMA_VERSION
    assert doc["created_at"] <= doc["updated_at"]
    expires = doc["expires_at"]
    expires = expires if expires.tzinfo else expires.replace(tzinfo=timezone.utc)
    assert timedelta(days=29) < expires - datetime.now(timezone.utc) <= timedelta(days=30)

    again = chat("Tiếp nhé", session_id=sid)
    assert again.status_code == 200
    doc = db[SESSIONS].find_one({"_id": sid})
    assert doc["version"] == 3 and doc["turn_count"] == 2 and doc["title"] == "Chào bạn"

    # Không kèm session_id thì luôn là phiên mới.
    other = chat("Phiên thứ hai").json()["session_id"]
    assert other != sid and db[SESSIONS].count_documents({"owner": "user-1"}) == 2


def test_persist_writes_title_preview_and_keeps_user_title(store, llm, db):
    sid, session = service._get_session(None, "token", "user-1")
    entry = service._sessions[sid]
    question, answer = "Phân tích   dữ liệu " * 10, "Kết quả\nrất dài " * 30
    session.messages += [
        {"role": "user", "content": f"[Sự kiện] Người dùng vừa tải lên dataset demo\n\n{question}"},
        {"role": "assistant", "content": answer},
    ]
    service._persist(entry, sid, "test")
    doc = db[SESSIONS].find_one({"_id": sid})
    assert doc["title"] == " ".join(question.split())[:80] and "Sự kiện" not in doc["title"]
    assert doc["preview"] == " ".join(answer.split())[:160]

    # Người dùng đổi tên: lần ghi sau không đè tiêu đề.
    store.rename(sid, "user-1", "Tên tôi đặt")
    session.messages += [{"role": "user", "content": "Câu khác"}, {"role": "assistant", "content": "Đáp"}]
    service._persist(entry, sid, "test")
    doc = db[SESSIONS].find_one({"_id": sid})
    assert doc["title"] == "Tên tôi đặt" and doc["title_set_by_user"] is True
    assert doc["preview"] == "Đáp" and doc["version"] == 2


def test_evict_idle_persists_then_reopens(store, llm, db):
    ids = []
    for i in range(service.MAX_SESSIONS_PER_OWNER):
        result = chat(f"Câu hỏi số {i}")
        assert result.status_code == 200
        ids.append(result.json()["session_id"])
    oldest = service._sessions[ids[0]]
    oldest.touched = time.time() - 60                        # rảnh lâu nhất (chưa quá hạn 1 giờ)
    oldest.session.add_event("Job job-1 vừa xong.")         # đổi SAU lần ghi cuối lượt: chỉ còn trong RAM

    ninth = chat("Câu hỏi số 8")
    assert ninth.status_code == 200                          # không 429: phiên rảnh bị đẩy ra
    assert ids[0] not in service._sessions
    assert sum(1 for e in service._sessions.values() if e.owner == "user-1") == service.MAX_SESSIONS_PER_OWNER
    saved = db[SESSIONS].find_one({"_id": ids[0]})
    assert any("Job job-1 vừa xong." in event for event in saved["snapshot"]["pending_events"])

    reopened = chat("Nhắc lại câu đầu của tôi", session_id=ids[0])
    assert reopened.status_code == 200 and ids[0] in service._sessions
    seen = history_text(llm[-1])
    assert "Câu hỏi số 0" in seen and "Job job-1 vừa xong." in seen


def test_persist_conflict_drops_session(store, llm, db, caplog):
    sid = chat("Chào").json()["session_id"]
    entry = service._sessions[sid]
    db[SESSIONS].update_one({"_id": sid}, {"$set": {"version": 7}})     # tiến trình khác đã ghi phiên này
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        service._persist(entry, sid, "test")
    assert "persist_conflict" in caplog.text and sid not in service._sessions
    assert db[SESSIONS].find_one({"_id": sid})["version"] == 7          # không trộn, không đè

    # Ghi lần đầu (insert) mà _id đã có cũng là conflict.
    caplog.clear()
    dup, _ = service._get_session(None, "token", "user-1")
    db[SESSIONS].insert_one({"_id": dup, "owner": "user-1", "version": 1})
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        service._persist(service._sessions[dup], dup, "test")
    assert "persist_conflict" in caplog.text and dup not in service._sessions


def test_dropped_session_never_writes_again(store, llm, db, monkeypatch, caplog):
    """Bản bị bỏ vì persist_conflict đã rời RAM: lần ghi đến muộn của nó (kết quả job xếp hàng) không chạm MongoDB."""
    sid = chat("Chào").json()["session_id"]
    dropped = service._sessions[sid]
    db[SESSIONS].update_one({"_id": sid}, {"$set": {"version": 7}})
    service._persist(dropped, sid, "test")
    assert sid not in service._sessions
    assert chat("Tiếp tục", session_id=sid).status_code == 200          # bản đang sống, nạp lại từ document
    live = service._sessions[sid]
    assert live is not dropped and live.version == 8

    writes = []

    class CountingStore(SessionRepository):
        def insert(self, doc):
            writes.append("insert")
            return super().insert(doc)

        def update(self, *args, **kwargs):
            writes.append("update")
            return super().update(*args, **kwargs)

    monkeypatch.setattr(service, "_STORE", CountingStore(db))
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        service._persist(dropped, sid, "job_event")
    assert writes == [] and "persist_conflict" not in caplog.text
    assert service._sessions[sid] is live and db[SESSIONS].find_one({"_id": sid})["version"] == 8


def test_store_failure_does_not_break_chat(llm, monkeypatch, caplog):
    monkeypatch.setattr(service, "_STORE", DeadStore())
    with caplog.at_level(logging.ERROR, logger="agent.server"):
        first = chat("Chào")
        assert first.status_code == 200 and first.json()["reply"] == "Trả lời 1"
        sid = first.json()["session_id"]
        again = chat("Tiếp", session_id=sid)                       # phiên vẫn trong RAM
        assert again.status_code == 200
        # Không đọc được MongoDB: KHÔNG được trả 404 (frontend sẽ coi là mất phiên) - báo tạm thời không phục vụ.
        missing = request("POST", "/api/v1/agent/events", json={"session_id": "trong-db", "access_token": "token"})
        assert missing.status_code == 503
    assert "persist_error" in caplog.text and sid in service._sessions


def test_concurrent_open_loads_once(store, llm, monkeypatch):
    sid = chat("Chào").json()["session_id"]
    drop_from_ram(sid)
    slow = SlowStore(store, 0.2)
    monkeypatch.setattr(service, "_STORE", slow)
    barrier = threading.Barrier(3)

    def open_it(_):
        barrier.wait()
        return service._open_entry(sid, "user-1", "token")

    with ThreadPoolExecutor(max_workers=3) as pool:
        entries = list(pool.map(open_it, range(3)))
    assert slow.loads == 1
    assert entries[0] is entries[1] is entries[2] is service._sessions[sid]


def test_foreign_open_in_flight_does_not_404_the_owner(store, llm, monkeypatch):
    sid = chat("Chào").json()["session_id"]
    drop_from_ram(sid)
    slow = SlowStore(store, 0.3)
    monkeypatch.setattr(service, "_STORE", slow)

    def open_as(owner):
        try:
            return service._open_entry(sid, owner, "token")
        except HTTPException as error:
            return error.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        stranger = pool.submit(open_as, "user-2")       # nạp trước, không phải chủ phiên
        time.sleep(0.1)
        owner = pool.submit(open_as, "user-1")          # chủ phiên đến khi lần nạp kia còn chạy
        assert stranger.result() == 404
        entry = owner.result()
    assert isinstance(entry, service._Entry) and entry.owner == "user-1" and service._sessions[sid] is entry


def test_slow_store_does_not_block_event_loop(store, llm, monkeypatch):
    monkeypatch.setattr(providers, "resolve", lambda: SimpleNamespace(name="test", model="test-model"))
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0.1)
    sid = chat("Chào").json()["session_id"]
    drop_from_ram(sid)
    slow = SlowStore(store, 1.0)
    monkeypatch.setattr(service, "_STORE", slow)

    async def scenario():
        transport = httpx.ASGITransport(app=src.main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://agent") as client:
            # Đo từ TRƯỚC khi /events bắt đầu nạp: load mà chạy trên event loop thì chính sleep(0.15) dưới đây đã phải
            # chờ hết 1 s - đo từ sau sleep thì không thấy được.
            started = time.monotonic()
            events = asyncio.create_task(
                client.post("/api/v1/agent/events", json={"session_id": sid, "access_token": "token", "after": 0}),
            )
            await asyncio.sleep(0.15)                    # /events đang nạp phiên (load chậm 1 s)
            loading = slow.loads == 1 and not events.done()
            health = await client.get("/api/v1/agent/health")
            answered = time.monotonic()
            return loading, health, answered - started, answered, await events

    loading, health, took, answered, events = asyncio.run(scenario())
    assert loading
    # /health được trả lời TRONG LÚC load còn chạy.
    assert health.status_code == 200 and took < 0.5 and answered < slow.returned_at
    assert events.status_code == 200 and sid in service._sessions


def test_shutdown_persists_sessions_and_closes_client(store, llm, db, monkeypatch):
    sid = chat("Chào").json()["session_id"]
    service._sessions[sid].session.add_event("Job job-1 vừa xong.")
    closed = []
    monkeypatch.setattr(service, "close_client", lambda: closed.append(True))
    # Không tắt pool thật của module (các test sau còn dùng).
    monkeypatch.setattr(service, "_TURN_POOL", ThreadPoolExecutor(max_workers=1))
    monkeypatch.setattr(service, "_UPLOAD_POOL", ThreadPoolExecutor(max_workers=1))
    asyncio.run(service.shutdown_agent())
    doc = db[SESSIONS].find_one({"_id": sid})
    assert doc["version"] == 3 and any("Job job-1 vừa xong." in e for e in doc["snapshot"]["pending_events"])
    assert closed == [True]


def test_session_handed_to_a_request_is_never_evicted(store, llm, monkeypatch):
    ids = [chat(f"Câu hỏi số {i}").json()["session_id"] for i in range(service.MAX_SESSIONS_PER_OWNER)]
    target = ids[3]
    entry = service._sessions[target]
    real_refresh = service._refresh_token
    raced = []

    def refresh_then_race(session, token):
        real_refresh(session, token)
        if session is entry.session and not raced:
            # Phiên vừa được giao cho request /chat, lượt chưa giữ turn_lock: một thread khác dọn RAM đúng lúc này,
            # và phiên đích là phiên rảnh cũ nhất, đã quá hạn.
            raced.append(True)
            entry.touched = 0.0
            service._sweep()
            service._make_room_for("user-1")

    monkeypatch.setattr(service, "_refresh_token", refresh_then_race)
    result = chat("Tiếp tục nhé", session_id=target)
    assert raced and result.status_code == 200 and result.json()["session_id"] == target
    assert service._sessions[target] is entry                     # không bị đẩy ra giữa chừng
    assert sum(1 for e in service._sessions.values() if e.owner == "user-1") == service.MAX_SESSIONS_PER_OWNER - 1
    assert not entry.busy()                                       # request xong thì phiên được nhả


def test_dead_store_costs_one_failure_per_sweep(llm, monkeypatch, caplog):
    ids = [service._get_session(None, "token", "user-1")[0] for _ in range(3)]
    for sid in ids:
        service._sessions[sid].turn_count = 1                     # đã có lượt chat: có thứ cần ghi
        service._sessions[sid].touched = 0.0                      # đều đã quá hạn giữ trong RAM
    dead = FailingSlowStore()
    monkeypatch.setattr(service, "_STORE", dead)
    with caplog.at_level(logging.ERROR, logger="agent.server"):
        service._sweep()
    assert dead.calls == 1
    assert all(sid in service._sessions for sid in ids)           # chưa ghi được: ở lại RAM, lượt dọn sau thử lại
    assert caplog.text.count("persist_error") == 1


def test_dead_store_make_room_falls_back_to_429(llm, monkeypatch):
    ids = [service._get_session(None, "token", "user-1")[0] for _ in range(service.MAX_SESSIONS_PER_OWNER)]
    for sid in ids:
        service._sessions[sid].turn_count = 1                     # đã có lượt chat: có thứ cần ghi
    dead = FailingSlowStore()
    monkeypatch.setattr(service, "_STORE", dead)
    with pytest.raises(HTTPException) as error:
        service._make_room_for("user-1")
    assert error.value.status_code == 429 and dead.calls == 1
    assert sorted(service._sessions) == sorted(ids)


def test_dead_store_opens_circuit_one_failure_in_total(llm, monkeypatch, caplog):
    """
    Mongo chết: ghi cuối lượt chịu MỘT lần lỗi (0,3 s) rồi circuit mở. Nạp phiên, dọn RAM và tắt server sau đó không
    gọi store nữa (không chịu thêm lần chờ nào) và không phiên nào rời RAM.
    """
    dead = FailingSlowStore()
    monkeypatch.setattr(service, "_STORE", dead)
    first = chat("Chào")                                          # ghi cuối lượt: lỗi lần đầu
    assert first.status_code == 200 and dead.calls == 1
    ids = [first.json()["session_id"]] + [service._get_session(None, "token", "user-1")[0] for _ in range(2)]
    for sid in ids:
        service._sessions[sid].turn_count = max(1, service._sessions[sid].turn_count)
        service._sessions[sid].touched = 0.0                      # đều đã quá hạn giữ trong RAM
    fake_shutdown_pools(monkeypatch)

    started = time.monotonic()
    with caplog.at_level(logging.WARNING, logger="agent.server"):
        missing = request("POST", "/api/v1/agent/events", json={"session_id": "trong-db", "access_token": "token"})
        service._sweep()
        asyncio.run(service.shutdown_agent())
    assert missing.status_code == 503                             # nạp phiên: báo tạm thời không phục vụ, ngay
    assert dead.calls == 1 and time.monotonic() - started < 0.3
    assert all(sid in service._sessions for sid in ids)
    assert "circuit open" in caplog.text


def test_circuit_retries_once_after_cooldown_and_success_closes_it(store, llm, db, monkeypatch):
    first, second = (service._get_session(None, "token", "user-1")[0] for _ in range(2))
    for sid in (first, second):
        service._sessions[sid].turn_count = 1
    monkeypatch.setattr(service, "_store_open_until", time.monotonic() + service.STORE_COOLDOWN_SECONDS)
    assert service._write_session(service._sessions[first], first, "turn_end") is False      # đang mở: bỏ qua
    assert db[SESSIONS].count_documents({}) == 0

    monkeypatch.setattr(service, "_store_open_until", time.monotonic() - 1)                   # hết thời gian chờ
    gated = GatedStore(store)
    monkeypatch.setattr(service, "_STORE", gated)
    with ThreadPoolExecutor(max_workers=1) as pool:
        probe = pool.submit(service._write_session, service._sessions[first], first, "turn_end")
        assert gated.entered.wait(5)
        # Một lệnh đang thử lại Mongo: lệnh khác vẫn bị từ chối ngay, không dồn vào cùng chờ.
        assert service._write_session(service._sessions[second], second, "turn_end") is False
        assert gated.calls == 1
        gated.go.set()
        assert probe.result(5) is True
    assert service._store_open_until == 0.0                       # thành công: circuit đóng
    assert service._write_session(service._sessions[second], second, "turn_end") is True
    assert db[SESSIONS].count_documents({}) == 2


def test_session_without_turns_leaves_no_empty_document(store, llm, db, monkeypatch):
    """
    Phiên chưa xong lượt nào (vd _start_turn bị 429 / 503, upload hỏng): dọn RAM hay tắt server không tạo document rỗng
    (hiện thành cuộc trò chuyện trống không tên ở thanh bên). Thao tác của người dùng thì vẫn ghi.
    """
    idle, _ = service._get_session(None, "token", "user-1")
    service._sessions[idle].touched = 0.0
    service._sweep()
    assert idle not in service._sessions                          # vẫn được dọn khỏi RAM
    kept, _ = service._get_session(None, "token", "user-1")
    noted, _ = service._get_session(None, "token", "user-1")
    service._sessions[noted].session.add_event("Job job-1 vừa xong.")     # có sự kiện chờ: không phải phiên rỗng
    fake_shutdown_pools(monkeypatch)
    asyncio.run(service.shutdown_agent())
    assert [doc["_id"] for doc in db[SESSIONS].find()] == [noted]

    service._persist(service._sessions[kept], kept, "reset")      # thao tác của người dùng: vẫn ghi
    assert db[SESSIONS].find_one({"_id": kept})["version"] == 1


def test_events_stream_delivers_new_events_when_client_after_ahead_after_crash(store, llm, db, monkeypatch):
    """
    Server chết (SIGKILL / OOM) khi vài sự kiện cuối đã gửi ra SSE nhưng chưa kịp ghi MongoDB: tab đang mở giữ `after`
    cao hơn `last_seq` của phiên vừa nạp lại. Kênh `/events` phải lùi mốc đọc về `last_seq` hiện tại để không nuốt các sự
    kiện mới phát ra ngay sau `hello` (khớp với `rewind` phía frontend).
    """
    monkeypatch.setattr(router, "EVENTS_STREAM_SECONDS", 0.35)
    first = chat("Chào bạn")
    assert first.status_code == 200
    sid = first.json()["session_id"]
    saved_seq = db[SESSIONS].find_one({"_id": sid})["last_event_seq"]
    assert saved_seq > 0
    drop_from_ram(sid)

    # Giả lập tab đã nhận tới saved_seq + 5 trước khi server crash, rồi sự kiện mới phát ngay sau khi phiên nạp lại.
    real_open = service._open_entry

    def open_and_emit_soon(*args, **kwargs):
        loaded = real_open(*args, **kwargs)
        timer = threading.Timer(0.08, lambda: loaded.session.events.emit("job_done", job_id="job-after-crash", status=1))
        timer.start()
        return loaded

    monkeypatch.setattr(service, "_open_entry", open_and_emit_soon)
    events = request(
        "POST", "/api/v1/agent/events",
        json={"session_id": sid, "access_token": "token", "after": saved_seq + 5},
    )
    assert events.status_code == 200
    frames = _sse_events(events.text)
    assert frames[0][0] == "hello" and frames[0][1]["last_seq"] == saved_seq
    job_frames = [payload for name, payload in frames if name == "job_done"]
    assert len(job_frames) == 1 and job_frames[0]["job_id"] == "job-after-crash"
    assert job_frames[0]["seq"] == saved_seq + 1

