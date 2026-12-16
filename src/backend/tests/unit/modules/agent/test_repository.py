"""Tầng MongoDB của agent (phiên, nhật ký sự kiện, watch) chạy trên mongomock."""
import time
from datetime import datetime, timedelta, timezone

import mongomock
import pytest

from src.config.settings import settings
from src.modules.agent import repository as repo


@pytest.fixture
def db():
    return mongomock.MongoClient().db


def session_doc(sid="s1", owner="alice", updated_at=1.0, **extra):
    return {"_id": sid, "owner": owner, "version": 1, "title": "t", "created_at": updated_at,
            "updated_at": updated_at, "snapshot": {"messages": [1, 2]}, **extra}


def test_ttl_defaults_and_bad_values(monkeypatch):
    day = 86400
    for value, expected in ((None, 30 * day), ("abc", 30 * day), ("0", 30 * day), ("-3", 30 * day), ("7", 7 * day)):
        monkeypatch.setattr(settings.AGENT, "SESSION_TTL_DAYS", value)
        assert repo.session_ttl_seconds() == expected


def test_import_creates_no_client_and_get_db_is_lazy(monkeypatch):
    created = []

    class FakeClient:
        def __init__(self, url, **kwargs):
            created.append((url, kwargs))
            self.db = mongomock.MongoClient().db

        def __getitem__(self, name):
            return self.db

        def close(self):
            created.append("closed")

    monkeypatch.setattr(repo, "_client", None)
    monkeypatch.setattr(repo.pymongo, "MongoClient", FakeClient)
    assert created == []
    db1 = repo.get_db()
    db2 = repo.get_db()
    assert db1 is db2 and len(created) == 1
    assert created[0][1] == {"maxPoolSize": 10, "serverSelectionTimeoutMS": 2000}
    repo.close_client()
    assert created[-1] == "closed" and repo._client is None


def test_get_db_survives_index_error(monkeypatch):
    class FakeClient:
        def __init__(self, url, **kwargs):
            pass

        def __getitem__(self, name):
            return mongomock.MongoClient().db

        def close(self):
            pass

    def boom(db):
        raise RuntimeError("no mongo")

    monkeypatch.setattr(repo, "_client", None)
    monkeypatch.setattr(repo.pymongo, "MongoClient", FakeClient)
    monkeypatch.setattr(repo, "ensure_indexes", boom)
    assert repo.get_db() is not None
    repo.close_client()


def test_ensure_indexes_is_idempotent(db):
    repo.ensure_indexes(db)
    repo.ensure_indexes(db)
    assert "owner_1_updated_at_-1" in db[repo.SESSIONS].index_information()
    events = db[repo.EVENTS].index_information()
    assert any(v.get("unique") for v in events.values())


def test_insert_then_conditional_update(db):
    sessions = repo.SessionRepository(db)
    assert sessions.insert(session_doc()) is True
    assert sessions.insert(session_doc()) is False
    assert sessions.update("s1", "alice", 1, {"title": "new"}) == 2
    assert sessions.update("s1", "alice", 1, {"title": "again"}) is None
    assert sessions.update("s1", "bob", 2, {"title": "x"}) is None
    assert sessions.load("s1", "alice")["title"] == "new"


def test_load_and_list_filter_owner(db):
    sessions = repo.SessionRepository(db)
    for i, sid in enumerate(("a", "b", "c"), start=1):
        sessions.insert(session_doc(sid, updated_at=float(i)))
    sessions.insert(session_doc("z", owner="bob", updated_at=9.0))
    assert sessions.load("a", "bob") is None
    assert "snapshot" in sessions.load("a", "alice")
    listed = sessions.list("alice", 10, None)
    assert [d["_id"] for d in listed] == ["c", "b", "a"]
    assert all("snapshot" not in d for d in listed)
    assert [d["_id"] for d in sessions.list("alice", 10, 3.0)] == ["b", "a"]
    assert [d["_id"] for d in sessions.list("alice", 1, None)] == ["c"]
    assert sessions.owners_session_exists("a", "alice") is True
    assert sessions.owners_session_exists("a", "bob") is False


def test_rename_keeps_version(db):
    sessions = repo.SessionRepository(db)
    sessions.insert(session_doc())
    renamed = sessions.rename("s1", "alice", "Tên mới")
    assert renamed["title"] == "Tên mới" and renamed["title_set_by_user"] is True and renamed["version"] == 1
    assert sessions.update("s1", "alice", 1, {"title": "x"}) == 2
    assert sessions.rename("s1", "bob", "hack") is None


def test_delete_is_owner_scoped(db):
    sessions = repo.SessionRepository(db)
    sessions.insert(session_doc())
    assert sessions.delete("s1", "bob") is False
    assert sessions.delete("s1", "alice") is True
    assert sessions.load("s1", "alice") is None


def _expiry(days):
    # Mongo lưu datetime theo mili-giây và trả về naive UTC; mongomock giống hệt.
    return (datetime.now(timezone.utc) + timedelta(days=days)).replace(microsecond=0)


def _naive(value):
    return value.replace(tzinfo=None)


def _ev(seq, **extra):
    return {"seq": seq, "type": "tool_call", "time": float(seq), "agent": "data-agent", "turn_id": "t1", **extra}


def test_event_page_and_max_seq(db):
    events = repo.EventRepository(db)
    repo.ensure_indexes(db)
    expires = datetime.now(timezone.utc) + timedelta(days=1)
    assert events.max_seq("s1") == 0
    events.append("s1", "alice", [], expires)  # rỗng: no-op
    events.append("s1", "alice", [_ev(1), _ev(2), _ev(3), _ev(4)], expires)
    events.append("s1", "alice", [_ev(4), _ev(5)], expires)  # seq 4 trùng: nuốt, seq 5 vẫn ghi
    assert events.max_seq("s1") == 5
    page, more = events.page("s1", "alice", 2, 2)
    assert [e["seq"] for e in page] == [3, 4] and more is True
    page, more = events.page("s1", "alice", 4, 2)
    assert [e["seq"] for e in page] == [5] and more is False
    assert events.page("s1", "bob", 0, 10) == ([], False)


def test_event_round_trip_keeps_live_shape(db):
    events = repo.EventRepository(db)
    expires = _expiry(1)
    live = _ev(3, name="train", args={"a": 1})
    events.append("s1", "alice", [live], expires)
    stored = db[repo.EVENTS].find_one({})
    assert stored["data"] == {"agent": "data-agent", "turn_id": "t1", "name": "train", "args": {"a": 1}}
    assert stored["owner"] == "alice" and stored["session_id"] == "s1" and stored["expires_at"] == _naive(expires)
    page, _ = events.page("s1", "alice", 0, 10)
    assert page == [live]


def test_event_duplicate_ignored_but_other_errors_raise(db):
    from pymongo.errors import BulkWriteError

    events = repo.EventRepository(db)
    err = BulkWriteError({"writeErrors": [{"code": 121, "errmsg": "x"}]})

    class Coll:
        def insert_many(self, *a, **k):
            raise err

    events._coll = Coll()
    with pytest.raises(BulkWriteError):
        events.append("s1", "alice", [_ev(1)], datetime.now(timezone.utc))


def test_event_delete_and_extend_expiry(db):
    events = repo.EventRepository(db)
    old = _expiry(1)
    new = _expiry(6)
    events.append("s1", "alice", [_ev(1), _ev(2)], old)
    events.append("s2", "alice", [_ev(1)], old)
    assert events.extend_expiry("s1", new) == 2
    assert {d["expires_at"] for d in db[repo.EVENTS].find({"session_id": "s1"})} == {_naive(new)}
    events.delete_session("s1", "mallory")              # mọi truy vấn lọc theo owner: không xoá nhật ký người khác
    assert events.max_seq("s1") == 2
    events.delete_session("s1", "alice")
    assert events.max_seq("s1") == 0 and events.max_seq("s2") == 1


def test_watch_repository_contract(db):
    """save / for_owner / remove / purge: hợp đồng watcher dùng (như bản SQLite cũ), giá trị mong đợi viết rõ."""
    store = repo.WatchRepository(db)
    store.save("alice", "j1", "s1", {"kind": "train", "n": 1})
    store.save("alice", "j2", "s1", {"kind": "train", "n": 2})
    store.save("alice", "j1", "s2", {"kind": "train", "n": 3})  # ghi đè theo (owner, job_id)
    store.save("bob", "j1", "s9", {"kind": "x"})
    store.remove("alice", "j2")
    store.remove("alice", "nope")                                # không có: không lỗi

    assert store.for_owner("alice") == [{"kind": "train", "n": 3, "job_id": "j1", "session_id": "s2"}]
    assert store.for_owner("bob") == [{"kind": "x", "job_id": "j1", "session_id": "s9"}]
    assert store.for_owner("carol") == []
    assert db[repo.WATCHES].count_documents({}) == 2
    doc = db[repo.WATCHES].find_one({"owner": "alice", "job_id": "j1"})
    assert doc["worker_id"] is None and doc["lease_until"] is None

    # for_owner theo thứ tự ghi (updated_at tăng dần)
    store.save("alice", "j0", "s3", {"n": 0})
    db[repo.WATCHES].update_one({"owner": "alice", "job_id": "j0"}, {"$set": {"updated_at": time.time() + 10}})
    assert [row["job_id"] for row in store.for_owner("alice")] == ["j1", "j0"]

    db[repo.WATCHES].update_one({"owner": "bob", "job_id": "j1"}, {"$set": {"updated_at": time.time() - 100}})
    assert store.purge(older_than_seconds=50) == 1
    assert store.for_owner("bob") == []
    assert store.purge() == 0
    assert [row["job_id"] for row in store.for_owner("alice")] == ["j1", "j0"]


def test_get_db_retries_indexes_until_success_and_does_not_hold_lock(monkeypatch):
    class FakeClient:
        def __init__(self, url, **kwargs):
            pass

        def __getitem__(self, name):
            return mongomock.MongoClient().db

        def close(self):
            pass

    calls = []

    def flaky(db):
        calls.append(1)
        if len(calls) == 1:
            # ensure_indexes chạy ngoài _client_lock: lock phải còn rảnh lúc này
            assert repo._client_lock.acquire(blocking=False)
            repo._client_lock.release()
            raise RuntimeError("mongo down")

    monkeypatch.setattr(repo, "_client", None)
    monkeypatch.setattr(repo, "_indexes_ready", False)
    monkeypatch.setattr(repo, "INDEX_RETRY_SECONDS", 0)  # không chờ giữa hai lần thử (xem test ngay dưới)
    monkeypatch.setattr(repo.pymongo, "MongoClient", FakeClient)
    monkeypatch.setattr(repo, "ensure_indexes", flaky)
    assert repo.get_db() is not None and len(calls) == 1
    assert repo.get_db() is not None and len(calls) == 2  # thử lại sau lần lỗi
    assert repo.get_db() is not None and len(calls) == 2  # đã xong: không gọi lại
    repo.close_client()
    assert repo._indexes_ready is False


def test_get_db_waits_before_retrying_failed_indexes(monkeypatch):
    """Mongo chết: mỗi lần ensure_indexes chờ tới 2 giây - không thử lại ở MỌI get_db, chỉ sau INDEX_RETRY_SECONDS."""

    class FakeClient:
        def __init__(self, url, **kwargs):
            pass

        def __getitem__(self, name):
            return mongomock.MongoClient().db

        def close(self):
            pass

    calls = []

    def down(db):
        calls.append(1)
        raise RuntimeError("mongo down")

    monkeypatch.setattr(repo, "_client", None)
    monkeypatch.setattr(repo.pymongo, "MongoClient", FakeClient)
    monkeypatch.setattr(repo, "ensure_indexes", down)
    repo.close_client()                                  # trạng thái sạch: chưa có index, chưa hẹn thử lại
    for _ in range(5):
        assert repo.get_db() is not None
    assert len(calls) == 1
    assert repo._index_retry_at - time.monotonic() > repo.INDEX_RETRY_SECONDS - 5

    repo._index_retry_at = time.monotonic() - 1          # đã qua INDEX_RETRY_SECONDS
    assert repo.get_db() is not None and len(calls) == 2
    assert repo.get_db() is not None and len(calls) == 2
    repo.close_client()                                  # client mới thì thử lại ngay
    assert repo._index_retry_at == 0.0 and repo._indexes_ready is False
