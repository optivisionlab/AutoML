"""
Tầng MongoDB của agent: phiên chat (snapshot), nhật ký sự kiện và trạng thái theo dõi job (watch).

Mọi truy vấn lọc theo owner: phiên của người khác coi như không tồn tại. Client Mongo tạo LAZY ở lần dùng đầu
(import module này không kết nối gì) và đóng bằng close_client() khi tắt agent.
"""
import logging
import threading
import time
from datetime import datetime

import pymongo
from pymongo.errors import BulkWriteError, DuplicateKeyError

# Local modules
from src.config.settings import settings

SESSIONS, EVENTS, WATCHES = "tbl_AgentSession", "tbl_AgentEvent", "tbl_AgentWatch"

DEFAULT_TTL_DAYS = 30
RECORD_TTL_SECONDS = 7 * 24 * 3600  # bản ghi watch không ai nhận sau chừng này thì bỏ (job chắc chắn đã xong)
_DUPLICATE_KEY = 11000

_log = logging.getLogger("agent.repository")
_client = None
_client_lock = threading.Lock()
_index_lock = threading.Lock()
_indexes_ready = False
# ensure_indexes lỗi (Mongo chưa sẵn sàng / chết) thì chỉ thử lại sau INDEX_RETRY_SECONDS: mỗi lần thử chờ tới
# serverSelectionTimeoutMS, thử ở MỌI get_db() là mọi lần đọc / ghi phiên chịu thêm 2 giây.
INDEX_RETRY_SECONDS = 60
_index_retry_at = 0.0  # time.monotonic(); trước lúc này không thử lại


def session_ttl_seconds() -> int:
    """AGENT_SESSION_TTL_DAYS hợp lệ (số nguyên > 0) nhân 86400; thiếu hoặc sai thì 30 ngày."""
    raw = settings.AGENT.SESSION_TTL_DAYS
    try:
        days = int(str(raw).strip())
    except (TypeError, ValueError):
        days = 0
    if days <= 0:
        days = DEFAULT_TTL_DAYS
    return days * 86400


def get_db():
    """Database của ứng dụng; tạo MongoClient duy nhất ở lần gọi đầu (thread-safe).

    Index chỉ được coi là xong khi ensure_indexes thành công; lỗi thì get_db thử lại sau INDEX_RETRY_SECONDS.
    ensure_indexes chạy NGOÀI _client_lock và mỗi lúc chỉ một luồng thử (luồng khác trả db ngay, không chờ), nên Mongo
    chết không chặn ai.
    """
    global _client, _indexes_ready, _index_retry_at
    with _client_lock:
        if _client is None:
            _client = pymongo.MongoClient(settings.MONGODB.CONNECT, maxPoolSize=10, serverSelectionTimeoutMS=2000)
        db = _client[settings.MONGODB.NAME]
    if not _indexes_ready and time.monotonic() >= _index_retry_at and _index_lock.acquire(blocking=False):
        try:
            if not _indexes_ready and time.monotonic() >= _index_retry_at:
                try:
                    ensure_indexes(db)
                    _indexes_ready = True
                except Exception as error:  # Mongo chậm / chết: vẫn trả db, chỗ dùng tự xử lý lỗi ghi
                    _index_retry_at = time.monotonic() + INDEX_RETRY_SECONDS
                    _log.warning("agent_mongo_index_error (thử lại sau %d giây): %s", INDEX_RETRY_SECONDS, error)
        finally:
            _index_lock.release()
    return db


def close_client() -> None:
    global _client, _indexes_ready, _index_retry_at
    with _client_lock:
        client, _client = _client, None
        _indexes_ready = False
        _index_retry_at = 0.0
    if client is not None:
        client.close()


def ensure_indexes(db) -> None:
    db[SESSIONS].create_index([("owner", pymongo.ASCENDING), ("updated_at", pymongo.DESCENDING)])
    db[SESSIONS].create_index("expires_at", expireAfterSeconds=0)
    db[EVENTS].create_index([("session_id", pymongo.ASCENDING), ("seq", pymongo.ASCENDING)], unique=True)
    db[EVENTS].create_index("expires_at", expireAfterSeconds=0)
    db[WATCHES].create_index([("owner", pymongo.ASCENDING), ("job_id", pymongo.ASCENDING)], unique=True)
    db[WATCHES].create_index("updated_at")


class SessionRepository:
    def __init__(self, db) -> None:
        self._coll = db[SESSIONS]

    def insert(self, doc: dict) -> bool:
        try:
            self._coll.insert_one(doc)
        except DuplicateKeyError:
            return False
        return True

    def update(self, session_id: str, owner: str, expected_version: int, fields: dict) -> int | None:
        """Ghi có điều kiện theo version (khoá lạc quan). Trả version mới, hoặc None khi lệch version / không có."""
        updated = self._coll.find_one_and_update(
            {"_id": session_id, "owner": owner, "version": expected_version},
            {"$set": {**fields, "version": expected_version + 1}},
            projection={"version": 1},
            return_document=pymongo.ReturnDocument.AFTER,
        )
        return updated["version"] if updated else None

    def load(self, session_id: str, owner: str) -> dict | None:
        return self._coll.find_one({"_id": session_id, "owner": owner})

    def summary(self, session_id: str, owner: str) -> dict | None:
        """Như load nhưng KHÔNG đọc snapshot (siêu dữ liệu cho API lịch sử)."""
        return self._coll.find_one({"_id": session_id, "owner": owner}, {"snapshot": 0})

    def list(self, owner: str, limit: int, before: float | None) -> list[dict]:
        query: dict = {"owner": owner}
        if before is not None:
            query["updated_at"] = {"$lt": before}
        cursor = self._coll.find(query, {"snapshot": 0}).sort("updated_at", pymongo.DESCENDING).limit(limit)
        return list(cursor)

    def rename(self, session_id: str, owner: str, title: str) -> dict | None:
        """Đổi tên do người dùng đặt; không đổi version để không làm hỏng lần lưu đang chạy."""
        return self._coll.find_one_and_update(
            {"_id": session_id, "owner": owner},
            {"$set": {"title": title, "title_set_by_user": True}},
            projection={"snapshot": 0},
            return_document=pymongo.ReturnDocument.AFTER,
        )

    def delete(self, session_id: str, owner: str) -> bool:
        return self._coll.delete_one({"_id": session_id, "owner": owner}).deleted_count > 0

    def owners_session_exists(self, session_id: str, owner: str) -> bool:
        return self._coll.count_documents({"_id": session_id, "owner": owner}, limit=1) > 0


class EventRepository:
    def __init__(self, db) -> None:
        self._coll = db[EVENTS]

    def append(self, session_id: str, owner: str, events: list[dict], expires_at: datetime) -> None:
        """Ghi sự kiện (dạng phẳng của EventBus). seq trùng bị bỏ qua, các sự kiện còn lại vẫn được ghi."""
        if not events:
            return
        docs = []
        for event in events:
            data = {key: value for key, value in event.items() if key not in ("seq", "type", "time")}
            docs.append({
                "session_id": session_id, "owner": owner, "seq": event["seq"], "type": event["type"],
                "time": event.get("time"), "data": data, "expires_at": expires_at,
            })
        try:
            self._coll.insert_many(docs, ordered=False)
        except BulkWriteError as error:
            errors = (error.details or {}).get("writeErrors", [])
            if not errors or any(item.get("code") != _DUPLICATE_KEY for item in errors):
                raise

    def page(self, session_id: str, owner: str, after: int, limit: int) -> tuple[list[dict], bool]:
        """Tối đa `limit` sự kiện có seq > after (tăng dần), cùng cờ còn nữa không; trả lại đúng dạng sự kiện sống."""
        rows = list(
            self._coll.find({"session_id": session_id, "owner": owner, "seq": {"$gt": after}})
            .sort("seq", pymongo.ASCENDING).limit(limit + 1)
        )
        has_more = len(rows) > limit
        return [{"seq": row["seq"], "type": row["type"], "time": row.get("time"), **row.get("data", {})}
                for row in rows[:limit]], has_more

    def max_seq(self, session_id: str) -> int:
        top = self._coll.find_one({"session_id": session_id}, {"seq": 1}, sort=[("seq", pymongo.DESCENDING)])
        return top["seq"] if top else 0

    def delete_session(self, session_id: str, owner: str) -> None:
        self._coll.delete_many({"session_id": session_id, "owner": owner})

    def extend_expiry(self, session_id: str, expires_at: datetime) -> int:
        return self._coll.update_many({"session_id": session_id}, {"$set": {"expires_at": expires_at}}).modified_count


class WatchRepository:
    """Trạng thái theo dõi job theo (owner, job_id): save / remove / for_owner / purge (jobs/watch_store.py)."""

    def __init__(self, db) -> None:
        self._coll = db[WATCHES]

    def save(self, owner: str, job_id: str, session_id: str, record: dict) -> None:
        self._coll.update_one(
            {"owner": owner, "job_id": job_id},
            {"$set": {"session_id": session_id, "record": record, "worker_id": None, "lease_until": None,
                      "updated_at": time.time()}},
            upsert=True,
        )

    def remove(self, owner: str, job_id: str) -> None:
        self._coll.delete_one({"owner": owner, "job_id": job_id})

    def for_owner(self, owner: str) -> list[dict]:
        rows = self._coll.find({"owner": owner}).sort("updated_at", pymongo.ASCENDING)
        return [{**row["record"], "job_id": row["job_id"], "session_id": row["session_id"]} for row in rows]

    def purge(self, older_than_seconds: float = RECORD_TTL_SECONDS) -> int:
        return self._coll.delete_many({"updated_at": {"$lt": time.time() - older_than_seconds}}).deleted_count
