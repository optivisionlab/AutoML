"""
Trạng thái và logic phiên của agent: phiên chat, hạn mức theo người dùng, xác định chủ phiên, lượt chat, upload.

Phiên đang dùng nằm trong RAM của tiến trình backend - backend phải chạy MỘT tiến trình. Mỗi phiên còn được lưu
MongoDB (`tbl_AgentSession`, qua `_persist`) ở cuối lượt và sau mỗi thao tác đổi trạng thái (phiên chưa từng ghi thì ghi
cả trước lượt đầu - _persist_before_first_turn), nên phiên bị đẩy khỏi RAM
hay server khởi động lại vẫn mở lại được (`_open_entry`). router.py chỉ nhận request và gọi vào đây (luôn qua
`service.<tên>` để gán lại / monkeypatch ở đây là có hiệu lực ở router).
"""

# Standard libraries
import asyncio
import base64
import concurrent.futures
import contextlib
import functools
import json
import logging
import re
import threading
import time
import uuid
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

# Third party libraries
from dotenv import load_dotenv
from fastapi import HTTPException, Request
from pymongo.errors import ConfigurationError, ConnectionFailure, ExecutionTimeout, WTimeoutError
from starlette.datastructures import UploadFile

# Local modules
from src.config.settings import settings
from src.modules.agent import event_log, persistence, uploads
from src.modules.agent.clients.api_client import ApiError, HAutoMLClient
from src.modules.agent.engine import tools
from src.modules.agent.engine.agent_openai import describe_error, log_exception
from src.modules.agent.engine.chat import ChatSession, history_from_turns
from src.modules.agent.engine.events import EventBus
from src.modules.agent.engine.team import _user_text
from src.modules.agent.jobs import watch_store
from src.modules.agent.repository import (
    EventRepository, SessionRepository, close_client, get_db, session_ttl_seconds,
)
from src.modules.agent.schemas import ChatResponse


# Load file .env
load_dotenv()


# Phiên không dùng tới quá lâu thì dọn, tránh giữ token trong RAM vô hạn.
SESSION_TTL_SECONDS = 60 * 60
MAX_SESSIONS = 200
# Hạn mức theo NGƯỜI DÙNG: không có thì một tài khoản gửi hàng trăm request không
# kèm session_id là chiếm hết pool lượt chat, tiêu key LLM của hệ thống và đẩy phiên của người khác ra.
MAX_SESSIONS_PER_OWNER = 8
MAX_BUSY_TURNS_PER_OWNER = 2


def _user_hourly_tokens() -> int:
    """Trần token LLM mỗi người dùng trong 60 phút gần nhất (AGENT_USER_TOKENS_PER_HOUR, 0 = tắt)."""
    raw = (settings.AGENT.USER_TOKENS_PER_HOUR or "").strip()
    return int(raw) if raw.isdigit() else 1_000_000


# owner -> các (thời điểm, số token) của lượt chat trong giờ qua. Hạn mức 2 lượt bận / người chặn song song,
# nhưng một tài khoản chạy liên tục 2 lượt x trần token mỗi lượt vẫn đốt key LLM của hệ thống.
_owner_spend: dict[str, deque] = {}
_spend_lock = threading.Lock()


def _spent_last_hour(owner: str) -> int:
    cutoff = time.time() - 3600
    with _spend_lock:
        history = _owner_spend.get(owner)
        if not history:
            return 0
        while history and history[0][0] < cutoff:
            history.popleft()
        return sum(tokens for _, tokens in history)


def _record_spend(owner: str, tokens: int) -> None:
    if tokens <= 0:
        return
    with _spend_lock:
        _owner_spend.setdefault(owner, deque()).append((time.time(), tokens))


# Phiên đang theo dõi job thì giữ lâu hơn - dọn đi là watcher chết theo. Vẫn
# có trần để một job treo không giữ phiên mãi.
WATCHING_TTL_SECONDS = 26 * 60 * 60


def _turn_workers() -> int:
    raw = (settings.AGENT.MAX_CONCURRENT_TURNS or "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else 32


# Lượt chat chạy hàng phút: pool riêng, để các việc ngắn dùng asyncio.to_thread
# (xác minh token, upload) không phải chờ sau chúng.
_TURN_POOL = ThreadPoolExecutor(max_workers=_turn_workers(), thread_name_prefix="agent-turn")
# Lượt đang chạy + đang xếp hàng của MỌI người dùng: quá ngưỡng thì trả 503 thay vì xếp hàng vô hạn.
MAX_PENDING_TURNS = _turn_workers() * 4
# Upload gọi backend tới 120 giây: pool riêng, không chiếm pool mặc định mà việc xác minh token dùng.
_UPLOAD_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="agent-upload")


class _Entry:
    def __init__(self, session: ChatSession, owner: str):
        self.session = session
        # user_id của chủ phiên. Mọi request vào phiên này phải mang token của
        # đúng người đó - session_id thôi không đủ (xem _resolve_owner).
        self.owner = owner
        self.touched = time.time()
        # Một phiên chỉ chạy một lượt chat mỗi lúc: hai lượt song song sẽ ghi
        # xen vào cùng lịch sử hội thoại.
        self.turn_lock = threading.Lock()
        # Số upload đang chạy trên phiên này (gọi backend tới 120 giây): phiên bận, không được dọn - dọn là
        # đóng HTTP client giữa lúc đang gửi file.
        self.uploads = 0
        # Lưu MongoDB (_persist): mỗi lúc một lần ghi; `version` là version của document đã ghi (0 = chưa ghi lần nào).
        self.persist_lock = threading.Lock()
        self.version = 0
        self.created_at = time.time()
        # Số lượt chat đã hoàn tất, và tiêu đề (tự đặt từ câu hỏi đầu, trừ khi người dùng đã đổi tên).
        self.turn_count = 0
        self.title = ""
        self.title_set_by_user = False
        # Số request đang cầm phiên này (_in_use, đổi dưới _LOAD_LOCK): từ lúc phiên được giao cho request tới khi
        # request xong. Đang có người cầm thì không bị đẩy khỏi RAM - không thì lượt chat có thể bắt đầu trên một
        # phiên vừa bị đóng và bỏ khỏi _sessions.
        self.pins = 0
        # Lần gần nhất gia hạn nhật ký sự kiện của phiên (time.time(), lưu trong document); None = chưa lần nào.
        self.events_extended_at: float | None = None
        # Watcher của phiên còn lệnh ghi tbl_AgentWatch chưa ghi được sau lần _write_session gần nhất: chưa được đẩy
        # khỏi RAM (đóng phiên là mất lệnh đó - job đã xong bị theo dõi lại, lời hứa đã huỷ sống lại).
        self.watch_writes_pending = False
        # Bản này đã rời _sessions (bị đẩy khỏi RAM, bị bỏ vì persist_conflict, hay người dùng xoá phiên; đổi dưới
        # persist_lock - _leave_ram, _retire): không bao giờ ghi MongoDB nữa. Lần ghi đến muộn (kết quả job còn xếp
        # hàng, request còn cầm phiên) không được vượt version của bản nạp lại sau đó - bản đang sống sẽ
        # persist_conflict, bị bỏ và mất lượt - hay dựng lại document đã xoá.
        self.retired = False

    def busy(self) -> bool:
        return self.turn_lock.locked() or self.uploads > 0 or self.pins > 0


_sessions: dict[str, _Entry] = {}

# Chỉ dùng cho _LOADING và các thay đổi cấu trúc của _sessions (chọn / thêm / bỏ phiên). KHÔNG BAO GIỜ giữ khoá này
# khi gọi MongoDB hay đóng phiên: Mongo chậm thì mọi request đứng chờ theo.
_LOAD_LOCK = threading.RLock()


class _Loading(concurrent.futures.Future):
    """Một lần nạp phiên từ MongoDB đang chạy; request đến sau chờ đúng lần nạp này. `owner`: người yêu cầu nạp."""

    def __init__(self, owner: str) -> None:
        super().__init__()
        self.owner = owner


# session_id -> lần nạp đang chạy: mỗi phiên chỉ được đọc MongoDB và dựng ChatSession MỘT lần dù nhiều request
# (mở trang: /events, /token, /chat gần như cùng lúc) cùng hỏi.
_LOADING: dict[str, concurrent.futures.Future] = {}

# Nơi lưu phiên. Mặc định (_UNRESOLVED) do _store() xác định LƯỜI theo AGENT_SESSION_STORE ở mỗi lần dùng: import
# module không kết nối MongoDB. Test gán thẳng bằng monkeypatch: SessionRepository (mongomock) hoặc None (chỉ RAM).
_UNRESOLVED = object()
_STORE = _UNRESOLVED


class StoreUnavailable(RuntimeError):
    """MongoDB vừa lỗi kết nối, circuit đang mở: không gọi nó cho tới hết STORE_COOLDOWN_SECONDS."""


# Circuit breaker cho MongoDB. Mongo chết thì mỗi lệnh chờ tới serverSelectionTimeoutMS (2 giây) rồi mới lỗi: không có
# breaker thì MỌI lượt chat (ghi cuối lượt, lúc còn giữ turn_lock), mọi lượt dọn RAM và từng phiên khi tắt server đều
# chịu lại 2 giây đó. Lỗi kết nối đầu tiên mở circuit STORE_COOLDOWN_SECONDS; trong lúc mở, _store() báo
# StoreUnavailable ngay: ghi phiên bị bỏ qua (phiên vẫn trong RAM, lần ghi thành công sau ghi đủ snapshot), nạp phiên
# trả 503. Hết thời gian chờ thì MỘT lệnh được thử lại (lệnh khác vẫn bị từ chối thêm một khoảng chờ): Mongo trả lời
# thì circuit đóng, lỗi kết nối thì mở lại. Chỉ dựa vào thời gian, không có cờ "đang thử": người thử chết giữa chừng
# thì khoảng chờ đó cũng tự hết. Lỗi của riêng một document (quá lớn, sai dữ liệu) không mở circuit.
STORE_COOLDOWN_SECONDS = 30
_STORE_OUTAGE_ERRORS = (ConnectionFailure, ConfigurationError, ExecutionTimeout, WTimeoutError)
_breaker_lock = threading.Lock()
_store_open_until = 0.0  # time.monotonic() tới lúc hết chờ; 0 = circuit đóng


def _check_store_circuit() -> None:
    global _store_open_until
    with _breaker_lock:
        if not _store_open_until:
            return
        now = time.monotonic()
        if now < _store_open_until:
            raise StoreUnavailable("MongoDB tạm thời không phản hồi (circuit open)")
        _store_open_until = now + STORE_COOLDOWN_SECONDS  # lệnh này đi thử lại; lệnh khác chờ thêm


def _store_failed(error: BaseException) -> None:
    """Lệnh MongoDB lỗi: lỗi kết nối / hết thời gian thì mở circuit."""
    global _store_open_until
    if isinstance(error, _STORE_OUTAGE_ERRORS):
        with _breaker_lock:
            _store_open_until = time.monotonic() + STORE_COOLDOWN_SECONDS


def _store_answered() -> None:
    """MongoDB vừa trả lời một lệnh: circuit đóng."""
    global _store_open_until
    with _breaker_lock:
        _store_open_until = 0.0


def _store_disabled() -> bool:
    """AGENT_SESSION_STORE=memory (hoặc test gán _STORE = None): chỉ RAM, không lưu / nạp gì."""
    if _STORE is None:
        return True
    return _STORE is _UNRESOLVED and (settings.AGENT.SESSION_STORE or "mongo").strip().lower() == "memory"


def _store() -> "SessionRepository | None":
    """
    SessionRepository (MongoDB), hoặc None khi AGENT_SESSION_STORE=memory (chỉ RAM - CLI, test). Không giữ repository
    lại: get_db() dùng chung một client (tạo ở lần đầu) và thử tạo lại index nếu lần trước Mongo chưa sẵn sàng (mỗi
    INDEX_RETRY_SECONDS một lần).

    Raises:
        StoreUnavailable: circuit đang mở (xem STORE_COOLDOWN_SECONDS) - không gọi cả get_db().
    """
    if _store_disabled():
        return None
    _check_store_circuit()
    return _STORE if _STORE is not _UNRESOLVED else SessionRepository(get_db())


# Nhật ký sự kiện (tbl_AgentEvent, event_log.py): cùng MongoDB và cùng chế độ với _STORE (memory thì không ghi). Test
# gán EventRepository (mongomock), hoặc None để chỉ lưu phiên mà không ghi nhật ký.
_EVENTS = _UNRESOLVED
# Gia hạn nhật ký theo hạn của phiên (spec §6): tối đa một lần mỗi ngày mỗi phiên.
EVENT_EXTEND_SECONDS = 24 * 3600
# Dòng [Sự kiện] cho Manager khi phiên được dựng lại từ nhật ký vì snapshot hỏng (spec §7.3).
_RESTORED_NOTE = "Phiên được khôi phục từ lịch sử; thông tin cấu hình cũ cần kiểm lại"
# Lỗi restore_into coi là snapshot HỎNG (schema_version lạ, thiếu khoá, sai kiểu) -> dựng lại từ nhật ký. Lỗi khác là
# lỗi của code: 500, không đụng tới snapshot.
_SNAPSHOT_DATA_ERRORS = (ValueError, KeyError, TypeError)


def _events_disabled() -> bool:
    return _EVENTS is None or _store_disabled()


def _events_repo_now() -> EventRepository:
    return _EVENTS if _EVENTS is not _UNRESOLVED else EventRepository(get_db())


def _event_repo() -> "EventRepository | None":
    """
    EventRepository của nhật ký, None khi không ghi nhật ký. Như _store(): lấy lại ở mỗi lần dùng.

    Raises:
        StoreUnavailable: circuit đang mở.
    """
    if _events_disabled():
        return None
    _check_store_circuit()
    return _events_repo_now()


class _LazyEventRepository:
    """Repository của writer nhật ký ở chế độ MongoDB thật: lấy lại ở mỗi lần ghi (client dùng chung, thử lại index)."""

    def append(self, *args):
        return _events_repo_now().append(*args)

    def extend_expiry(self, *args):
        return _events_repo_now().extend_expiry(*args)


class _StoreCircuit:
    """
    Hook circuit breaker cho writer nhật ký: CÙNG trạng thái với lưu phiên (Mongo chết thì cả hai bỏ qua ngay). Truyền
    vào writer thay vì để event_log.py import ngược service.
    """

    @staticmethod
    def check() -> None:
        _check_store_circuit()

    @staticmethod
    def failed(error: BaseException) -> bool:
        """Mở circuit nếu là lỗi mất kết nối / hết thời gian; True khi đúng là lỗi đó (writer giữ sự kiện để ghi lại)."""
        _store_failed(error)
        return isinstance(error, _STORE_OUTAGE_ERRORS)

    @staticmethod
    def answered() -> None:
        _store_answered()


def _expires_at(now: float) -> datetime:
    """Hạn của phiên (TTL) nếu được dùng lần cuối lúc `now`."""
    return datetime.fromtimestamp(now, timezone.utc) + timedelta(seconds=session_ttl_seconds())


def _attach_event_log(session: ChatSession, session_id: str, owner: str) -> None:
    """Ghi nhật ký sự kiện của phiên vào tbl_AgentEvent (không làm gì ở chế độ memory)."""
    if _events_disabled():
        return
    repo = _EVENTS if _EVENTS is not _UNRESOLVED else _LazyEventRepository()
    session.attach_event_log(event_log.EventLogWriter(
        repo, session_id, owner, lambda: _expires_at(time.time()), circuit=_StoreCircuit,
    ))


# Đọc / ghi MongoDB là đồng bộ (tới 2 giây khi Mongo chậm): router chạy các hàm có I/O Mongo trên pool riêng này,
# không chạy thẳng trong event loop - nếu không mọi request khác, kể cả luồng SSE, đứng chờ.
_STORE_POOL = ThreadPoolExecutor(max_workers=16, thread_name_prefix="agent-store")


async def _off_loop(fn, *args):
    """Chạy `fn(*args)` (có thể đọc / ghi MongoDB) trên _STORE_POOL và chờ kết quả mà không chặn event loop."""
    return await asyncio.get_running_loop().run_in_executor(_STORE_POOL, functools.partial(fn, *args))


def _session_not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="session_not_found")


_TITLE_CHARS = 80
_PREVIEW_CHARS = 160
# Ghi vì dọn RAM / tắt server, không phải vì người dùng làm gì: không đổi `updated_at` (thứ tự ở thanh bên).
_QUIET_REASONS = frozenset({"evict", "shutdown"})


def _one_line(text: str, limit: int) -> str:
    return " ".join(text.split())[:limit]


def _title_from(text: str) -> str:
    """Tiêu đề tự đặt từ một câu người dùng gửi: bỏ các dòng [Sự kiện] hệ thống chèn vào, một dòng, tối đa 80 ký tự."""
    return _one_line(_user_text(text), _TITLE_CHARS)


def _title_of(session: ChatSession) -> str:
    """Tiêu đề tự đặt từ câu hỏi đầu tiên của người dùng trong lịch sử (_title_from)."""
    for message in session.messages:
        content = message.get("content")
        if message.get("role") == "user" and isinstance(content, str):
            title = _title_from(content)
            if title:
                return title
    return ""


def _preview_of(session: ChatSession) -> str:
    """Câu trả lời cuối của Manager, một dòng, tối đa 160 ký tự."""
    for message in reversed(session.messages):
        content = message.get("content")
        if message.get("role") == "assistant" and not message.get("tool_calls") and isinstance(content, str):
            preview = _one_line(content, _PREVIEW_CHARS)
            if preview:
                return preview
    return ""


def _leave_ram(session_id: str, entry: "_Entry", touched: float | None = None) -> bool:
    """
    Bỏ `entry` khỏi _sessions - chỉ khi `session_id` vẫn đúng là bản này (không đụng bản nạp lại sau đó) - và đánh dấu
    nó `retired` CÙNG LÚC, dưới persist_lock: không lần ghi nào của bản này chen được vào giữa lúc nó rời RAM và lúc nó
    thôi ghi (rời RAM rồi là mở lại được từ document - bản cũ mà còn ghi thì vượt version của bản mới). Thứ tự khoá
    persist_lock -> _LOAD_LOCK: _LOAD_LOCK chỉ giữ chốc lát, không I/O; không chỗ nào giữ _LOAD_LOCK mà chờ persist_lock.
    `touched` (dọn phiên): chỉ bỏ khi phiên vẫn rảnh và không ai chạm vào kể từ lúc được chọn. True: đã bỏ - người gọi
    đóng phiên.
    """
    with entry.persist_lock:
        with _LOAD_LOCK:
            removed = _sessions.get(session_id) is entry and (
                touched is None or (not entry.busy() and entry.touched == touched)
            )
            if removed:
                del _sessions[session_id]
                entry.retired = True
    return removed


def _drop(session_id: str, entry: "_Entry") -> None:
    """Bỏ phiên khỏi RAM và đóng nó - chỉ khi `session_id` vẫn đúng là phiên này (không đụng phiên nạp lại sau đó)."""
    if _leave_ram(session_id, entry):
        entry.session.close()


def _persist(entry: "_Entry", session_id: str, reason: str) -> None:
    """
    Ghi phiên xuống MongoDB: snapshot bộ nhớ agent + siêu dữ liệu, dựng từ trạng thái trong RAM NGAY LÚC GHI. Một
    writer mỗi phiên (entry.persist_lock). Lần ghi đầu (version 0) là insert, sau đó là update có điều kiện version.

    KHÔNG BAO GIỜ raise: lệch version (tiến trình khác đã ghi phiên này, hoặc phiên đã bị xoá) -> log
    `persist_conflict` và bỏ phiên khỏi RAM (bản trong RAM đã cũ); lỗi khác (Mongo chết, dữ liệu không lưu được)
    -> log `persist_error`, phiên vẫn chạy tiếp, chỉ mất bản lưu bền.
    """
    _write_session(entry, session_id, reason)


def _nothing_to_save(entry: "_Entry", reason: str) -> bool:
    """
    Phiên chưa từng ghi, chưa xong lượt nào và không có sự kiện chờ (vd _start_turn bị 429 / 503, upload hỏng), bị dọn
    khỏi RAM hay tắt server: không tạo document - nó chỉ hiện thành một cuộc trò chuyện trống không tên ở thanh bên.
    Ghi vì thao tác của người dùng (cuối lượt, upload, xác nhận, reset...) thì vẫn ghi.
    """
    return (
        reason in _QUIET_REASONS and entry.version == 0 and entry.turn_count == 0
        and not entry.session.pending_events
    )


def _persist_before_first_turn(entry: "_Entry", session_id: str, message: str) -> None:
    """
    Lượt sắp chạy trên một phiên CHƯA từng ghi MongoDB (lượt đầu của phiên mới; hoặc mọi lần ghi trước đều hỏng): ghi
    ngay một snapshot sạch - chụp TRƯỚC khi lượt đụng vào lịch sử - với tiêu đề tạm lấy từ `message` đúng như tiêu đề
    cuối lượt (_title_from). Lượt đầu là lượt dài (huấn luyện chạy hàng phút): không có bước này thì trong suốt lượt đó
    phiên chưa có document - F5 / tab mới / mở link trên máy khác nhận 404 (frontend bỏ ?s= và tin sau mở phiên thứ
    hai), thanh bên không có nó, và server chết giữa lượt là mất cả cuộc trò chuyện. Có rồi thì server chết giữa lượt
    phát lại lượt đó thành lượt dở dang (turn_start không có kết thúc).

    Thứ tự: chỉ gọi trong _run_turn, trên thread của lượt, khi ĐÃ giữ turn_lock và TRƯỚC session.send - lượt chờ lần
    ghi này xong (không chạy trên event loop). Nên nó không bao giờ chen với lần ghi cuối lượt (cùng thread, tuần tự),
    và lần ghi nền nào đã lọt qua kiểm tra "rảnh" trước đó thì xong trước (cùng persist_lock; version đọc dưới khoá ->
    insert rồi update, không persist_conflict). Như mọi lần ghi: qua circuit breaker, không bao giờ raise (MongoDB
    chết thì lượt vẫn chạy, chỉ log `persist_error`). Lượt bị từ chối / huỷ khi còn xếp hàng không tới đây: phiên chưa
    chạy lượt nào không có document.
    """
    if entry.version == 0:
        _write_session(entry, session_id, "turn_start", title_hint=_title_from(message))


def _write_session(entry: "_Entry", session_id: str, reason: str, title_hint: str = "") -> bool:
    """
    Như _persist; trả False khi store lỗi / circuit đang mở (`persist_error`), True khi đã ghi / không cần ghi /
    persist_conflict. `title_hint`: tiêu đề tự đặt khi lịch sử chưa có câu hỏi nào (_persist_before_first_turn).
    """
    logger = logging.getLogger("agent.server")
    # Lệnh ghi tbl_AgentWatch còn chờ của watcher (MongoDB lỗi / circuit mở lúc đó): thử ghi lại một lần (circuit mở
    # thì bỏ qua ngay).
    entry.watch_writes_pending = not _flush_watch_store(entry)
    if _store_disabled() or _nothing_to_save(entry, reason):
        return True
    conflict = False
    log = entry.session.event_log
    try:
        if log is not None:
            # Xả nhật ký TRƯỚC khi ghi snapshot: snapshot không "đi trước" nhật ký. Không raise; circuit mở thì bỏ qua
            # ngay, xả lỗi thì mở circuit và lần ghi phiên dưới đây cũng bỏ qua (mỗi lần ghi chịu tối đa một lỗi).
            log.flush()
        store = _store()
        if store is None:
            return True
        with entry.persist_lock:
            if entry.retired:
                # Bản đã rời RAM: phiên có thể đã được nạp lại (ghi nữa là vượt version của bản đang sống) hay đã bị
                # xoá (ghi nữa là dựng lại document người dùng vừa xoá). Lần đẩy khỏi RAM đã ghi mọi thứ của nó.
                return True
            session = entry.session
            now = time.time()
            snapshot = persistence.snapshot_of(session)
            # Tiêu đề chỉ tự đặt MỘT lần (khi chưa có); đã có thì không ghi lại - không đè tên người dùng đổi qua API.
            title = entry.title or ("" if entry.title_set_by_user else (_title_of(session) or title_hint))
            expires_at = _expires_at(now)
            fields = {
                "snapshot": snapshot,
                "preview": _preview_of(session),
                "turn_count": entry.turn_count,
                "created_at": entry.created_at,
                "expires_at": expires_at,
                # LUÔN là seq cuối của bus, kể cả khi xả nhật ký vừa lỗi: seq phải tăng mãi qua các lần nạp lại
                # (frontend bỏ sự kiện có seq <= seq đã nhận) - xả lỗi chỉ để lại một khoảng trống trong nhật ký.
                "last_event_seq": session.events.last_seq,
            }
            # Nhật ký không được hết hạn trước phiên: mỗi ngày tối đa một lần, gia hạn mọi sự kiện đã lưu theo hạn mới
            # của phiên. Lệnh chạy trên thread ghi nhật ký (không chặn lượt chat), mốc ghi cùng lần ghi phiên này.
            extend = log is not None and (
                entry.events_extended_at is None or now - entry.events_extended_at >= EVENT_EXTEND_SECONDS
            )
            if extend:
                fields["events_extended_at"] = now
            if reason not in _QUIET_REASONS or entry.version == 0:
                fields["updated_at"] = now
            if entry.version == 0:
                document = {
                    "_id": session_id, "owner": entry.owner, "version": 1,
                    "title": title, "title_set_by_user": entry.title_set_by_user, **fields,
                }
                version = 1 if store.insert(document) else None
            else:
                if title != entry.title:
                    fields["title"] = title
                version = store.update(session_id, entry.owner, entry.version, fields)
            _store_answered()
            if version is None:
                conflict = True
            else:
                entry.version = version
                entry.title = title
                if extend:
                    entry.events_extended_at = now
                    log.extend_expiry(expires_at)
    except StoreUnavailable:
        logger.warning(
            "persist_error session=%s reason=%s: bỏ qua - MongoDB tạm thời không phản hồi (circuit open), phiên vẫn "
            "trong RAM", session_id, reason,
        )
        return False
    except Exception as error:  # noqa: BLE001 - lưu hỏng không được làm hỏng lượt chat / request
        _store_failed(error)
        log_exception(logger, "persist_error session=%s reason=%s", session_id, reason)
        return False
    if conflict:
        logger.warning(
            "persist_conflict session=%s reason=%s: phiên đã bị ghi / xoá ở nơi khác - bỏ bản trong RAM",
            session_id, reason,
        )
        _drop(session_id, entry)
    return True


def _flush_watch_store(entry: "_Entry") -> bool:
    """Ghi các lệnh tbl_AgentWatch còn chờ của watcher phiên này. False khi vẫn còn lệnh chờ. Không raise."""
    try:
        return entry.session.watcher.flush_store() is not False
    except Exception:  # noqa: BLE001
        log_exception(logging.getLogger("agent.server"), "watch_store_error: ghi lại trạng thái theo dõi job lỗi")
        return False


def _persist_if_idle(entry: "_Entry", session_id: str, reason: str) -> None:
    """
    Ghi phiên nếu không có lượt chat / xác nhận / reset nào đang giữ nó. Đang có thì bỏ qua: việc đó tự ghi khi xong,
    và snapshot không bao giờ chụp giữa lượt (lịch sử dở dang - tool_calls chưa có kết quả - nạp lại sẽ hỏng).
    """
    if not entry.turn_lock.locked():
        _persist(entry, session_id, reason)


# Ghi phiên vì kết quả job (_persist_on_job_result) chạy nền trên pool riêng: thread theo dõi job không chờ MongoDB
# (job_done tới frontend ngay), và việc ghi nền không chiếm _STORE_POOL mà request đang chờ.
_JOB_EVENT_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="agent-job-event")


def _persist_on_job_result(entry: "_Entry", session_id: str) -> None:
    """
    Job của phiên có kết quả cuối (job_done / job_failed / job_watch_timeout): ghi phiên (reason "job_event") -
    `updated_at` đổi nên phiên lên đầu thanh bên (spec §5.1), và dòng [Sự kiện] cho Manager vào snapshot (server chết
    trước lượt sau cũng không mất). Bọc on_finish của watcher: chạy SAU khi phiên đã ghi dòng [Sự kiện] - ở mọi nhánh,
    kể cả job_failed / job_watch_timeout phát trước on_finish. Việc ghi xếp vào _JOB_EVENT_POOL, không chạy trên thread
    theo dõi: watcher gọi on_finish TRƯỚC khi phát job_done, MongoDB chậm không được làm job_done tới muộn. Lúc ghi mà có
    lượt / xác nhận / reset đang giữ phiên thì bỏ qua: việc đó tự ghi khi xong. Trong lúc xếp hàng, thread theo dõi đã
    thoát (watcher hết active) nên phiên có thể bị đẩy khỏi RAM rồi mở lại: bản cũ đã `retired`, lần ghi bị bỏ qua (lần
    đẩy ra đã ghi dòng [Sự kiện] - on_finish chạy khi thread còn sống, phiên chưa đẩy ra được).
    """
    watcher = entry.session.watcher
    report = watcher._on_finish

    def on_finish(summary: dict) -> None:
        try:
            report(summary)
        finally:
            try:
                _JOB_EVENT_POOL.submit(_persist_if_idle, entry, session_id, "job_event")
            except RuntimeError:    # pool đã tắt (server đang tắt): _persist_all_idle ghi mọi phiên
                logging.getLogger("agent.server").info(
                    "persist_skipped session=%s reason=job_event: server đang tắt", session_id,
                )

    watcher._on_finish = on_finish


def _default_watch_store() -> "watch_store.WatchRepository | None":
    """
    Trạng thái theo dõi job lưu qua restart: MongoDB tbl_AgentWatch, lấy LƯỜI ở lần dùng đầu (import không kết nối
    gì) và dùng chung circuit breaker với lưu phiên. None = chỉ trong RAM (AGENT_SESSION_STORE=memory).
    """
    return watch_store.default_store(circuit=_StoreCircuit)


# Test gán WatchRepository (mongomock) hoặc None.
_WATCH_STORE = _default_watch_store()

# Nhận lại job đang theo dõi (_resume_owner_watches) chạy nền trên pool riêng: có thể phải nạp phiên khác từ MongoDB,
# request không chờ việc đó. Mỗi owner mỗi lúc chỉ một lần chạy; request đến trong lúc đó thì bỏ qua, không chờ.
_RESUME_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="agent-resume")
_OWNER_RESUME_LOCKS: dict[str, threading.Lock] = {}
_OWNER_RESUME_GUARD = threading.Lock()


def _owner_resume_lock(owner: str) -> threading.Lock:
    with _OWNER_RESUME_GUARD:
        return _OWNER_RESUME_LOCKS.setdefault(owner, threading.Lock())


def _log_watch_error(error: BaseException, message: str, *args) -> None:
    """Lỗi khi nhận lại job: chỉ log (không chặn người dùng); bản ghi còn nguyên để lần sau thử lại."""
    logger = logging.getLogger("agent.server")
    if isinstance(error, StoreUnavailable):
        logger.warning(message + ": MongoDB tạm thời không phản hồi (circuit open)", *args)
        return
    _store_failed(error)
    log_exception(logger, message, *args)


def _resume_own_watches(session_id: str, session: ChatSession, owner: str) -> None:
    """
    Phiên vừa nạp từ MongoDB (_load_entry): theo dõi lại job của CHÍNH phiên này (spec §7.2) - nó vào RAM rồi thì
    _resume_owner_watches để yên các bản ghi của nó. Không bao giờ raise.
    """
    if _WATCH_STORE is None:
        return
    try:
        records = [record for record in _WATCH_STORE.for_owner(owner) if record.get("session_id") == session_id]
        if records:
            _log_watch_resumed(session_id, session.watcher.resume(records))
    except Exception as error:  # noqa: BLE001 - nhận lại hỏng không được chặn việc mở phiên
        _log_watch_error(error, "watch_resume_error session=%s", session_id)


def _resume_owner_watches(
    owner: str, access_token: str | None, current_session_id: str | None,
) -> "concurrent.futures.Future | None":
    """
    Job đang theo dõi của `owner` mà phiên sở hữu chưa có trong RAM (server vừa restart, phiên bị đẩy khỏi RAM) được
    theo dõi lại TRONG phiên sở hữu - kết quả job báo về đúng cuộc trò chuyện đã tạo nó (spec §7.7). Phiên sở hữu đã
    bị xoá / hết hạn thì phiên `current_session_id` nhận lại.

    Chỉ gọi ở endpoint GẮN VỚI PHIÊN (qua _in_use), sau khi đã có phiên; KHÔNG gọi trong _open_entry / _load_entry
    (nạp nền phiên sở hữu đi qua _open_entry). Chạy nền trên _RESUME_POOL, request không chờ. Trả Future của lần
    chạy, hoặc None khi không làm gì: không lưu watch (memory), hay owner này đang có một lần khác chạy (bỏ qua).
    Không bao giờ raise.
    """
    if _WATCH_STORE is None:
        return None
    lock = _owner_resume_lock(owner)
    if not lock.acquire(blocking=False):
        return None
    try:
        work = _RESUME_POOL.submit(_resume_owner_watches_now, owner, access_token, current_session_id)
    except Exception:  # noqa: BLE001 - pool đã tắt (server đang tắt)
        lock.release()
        log_exception(logging.getLogger("agent.server"), "watch_resume_error owner=%s: không xếp được việc", owner)
        return None
    work.add_done_callback(lambda _work: lock.release())
    return work


def _resume_owner_watches_now(owner: str, access_token: str | None, current_session_id: str | None) -> None:
    """Phần chạy nền của _resume_owner_watches (đang giữ khoá của owner). Không raise."""
    try:
        records = _WATCH_STORE.for_owner(owner) if _WATCH_STORE is not None else []
    except Exception as error:  # noqa: BLE001
        _log_watch_error(error, "watch_resume_error owner=%s: không đọc được tbl_AgentWatch", owner)
        return
    with _LOAD_LOCK:
        # Phiên sở hữu đang trong RAM: watcher của chính nó lo (nó tự theo dõi lại lúc được nạp - _resume_own_watches).
        waiting = [record for record in records if record.get("session_id") not in _sessions]
    by_session: dict[str, list[dict]] = {}
    for record in waiting:
        by_session.setdefault(str(record.get("session_id") or ""), []).append(record)
    orphans: list[dict] = []
    for session_id, group in by_session.items():
        try:
            if not _resume_in_owning_session(session_id, group, owner, access_token):
                orphans.extend(group)
        except Exception as error:  # noqa: BLE001 - giữ bản ghi, request sau thử lại
            _log_watch_error(error, "watch_resume_error session=%s", session_id)
    if orphans:
        _adopt_watches(orphans, owner, current_session_id)


def _resume_in_owning_session(session_id: str, records: list[dict], owner: str, access_token: str | None) -> bool:
    """
    Nạp nền phiên sở hữu `session_id` (nếu còn trong tbl_AgentSession) và theo dõi lại `records` trong đó. False khi
    phiên đó không còn (đã xoá / hết hạn): người gọi để phiên hiện tại nhận lại. True khi đã xong hoặc để lần sau
    (hết chỗ - 429 / 503, MongoDB lỗi): bản ghi giữ nguyên.

    Raises:
        StoreUnavailable / lỗi MongoDB: không biết phiên còn hay không - người gọi log và giữ bản ghi.
    """
    if not session_id:
        return False
    with _LOAD_LOCK:
        if session_id in _sessions:        # vừa được nạp (request khác): watcher của nó lo
            return True
    store = _store()
    if store is None:
        return False
    exists = store.owners_session_exists(session_id, owner)
    _store_answered()
    if not exists:
        return False
    try:
        # Cầm phiên trong lúc làm: không bị đẩy khỏi RAM trước khi watcher chạy (sau đó nó là phiên đang theo dõi job,
        # không bị đẩy để nhường chỗ). Tính vào trần MAX_SESSIONS_PER_OWNER như mọi phiên.
        entry = _open_entry(session_id, owner, access_token, pin=True)
    except HTTPException as error:
        if error.status_code == 404:       # vừa bị xoá / hết hạn
            return False
        logging.getLogger("agent.server").warning(
            "watch_resume_deferred session=%s status=%s: %s - giữ bản ghi, thử lại ở request sau",
            session_id, error.status_code, error.detail,
        )
        return True
    try:
        _refresh_token(entry.session, access_token)
        _log_watch_resumed(session_id, entry.session.watcher.resume(records))
    finally:
        _release(entry)
    return True


def _log_watch_resumed(session_id: str | None, started: list[str]) -> None:
    if started:
        logging.getLogger("agent.server").info("watch_resumed session=%s jobs=%s", session_id, ",".join(started))


def _adopt_watches(records: list[dict], owner: str, current_session_id: str | None) -> None:
    """
    Phiên sở hữu không còn: phiên hiện tại theo dõi tiếp (lời hứa tự kích hoạt không bị bỏ rơi). Watcher của nó ghi
    lại bản ghi theo session_id của nó (attach_store), nên lần sau job báo về đây.
    """
    with _LOAD_LOCK:
        entry = _sessions.get(current_session_id) if current_session_id else None
        if entry is not None and entry.owner == owner:
            entry.pins += 1
        else:
            entry = None
    if entry is None:
        logging.getLogger("agent.server").warning(
            "watch_resume_deferred session=%s: phiên hiện tại không còn trong RAM - thử lại ở request sau",
            current_session_id,
        )
        return
    try:
        _log_watch_resumed(current_session_id, entry.session.watcher.resume(records))
    except Exception as error:  # noqa: BLE001
        _log_watch_error(error, "watch_resume_error session=%s", current_session_id)
    finally:
        _release(entry)


def _evict(victims: list[tuple[str, "_Entry", float]]) -> None:
    """
    Đẩy phiên khỏi RAM SAU KHI đã ghi MongoDB (mở lại được, không mất gì). `victims`: (session_id, entry, touched lúc
    chọn). Trong lúc ghi mà phiên được dùng lại (bận / có request đang cầm, hoặc có request chạm vào) thì giữ nguyên.

    Store lỗi (Mongo chết / chậm) thì dừng ngay lượt dọn này: phiên chưa ghi được ở lại RAM và được thử lại ở lượt dọn
    sau - mỗi lượt dọn chịu tối đa MỘT lần lỗi của store (tới ~2 giây; circuit mở thì không chịu lần nào, xem
    STORE_COOLDOWN_SECONDS), và không mất phiên nào. RAM vẫn có trần: _make_room_for trả 429 / 503 khi hết chỗ.
    """
    for key, entry, touched in victims:
        if not _write_session(entry, key, "evict"):
            return
        if entry.watch_writes_pending:
            logging.getLogger("agent.server").warning(
                "watch_store_error session=%s: còn trạng thái theo dõi job chưa ghi được - giữ phiên trong RAM, thử lại "
                "ở lượt dọn sau", key,
            )
            continue
        if _leave_ram(key, entry, touched):
            entry.session.close()


def _sweep() -> None:
    """Dọn phiên hết hạn khỏi RAM (đã ghi MongoDB trước). Gọi trước mỗi request, đủ cho quy mô hiện tại."""
    now = time.time()
    with _LOAD_LOCK:
        items = dict(_sessions)
        # Phiên đang chạy một lượt chat thì không bao giờ dọn: close() giữa chừng
        # làm đứt mọi lời gọi backend của lượt đó.
        busy = {key for key, entry in items.items() if entry.busy()}
        dead = [
            key
            for key, entry in items.items()
            if key not in busy and now - entry.touched > (
                WATCHING_TTL_SECONDS if entry.session.watcher.active() else SESSION_TTL_SECONDS
            )
        ]

        # Quá nhiều phiên thì bỏ những phiên RẢNH cũ nhất, chặn rò rỉ bộ nhớ. Phiên đang theo dõi job
        # KHÔNG bao giờ bị dọn để nhường chỗ (watcher chết, lời hứa tự kích hoạt mất, người dùng không
        # được báo) - hết chỗ thì phiên MỚI bị từ chối (_get_session trả 503).
        if len(items) - len(dead) > MAX_SESSIONS:
            alive = sorted(
                (k for k in items if k not in dead and k not in busy and not items[k].session.watcher.active()),
                key=lambda k: items[k].touched,
            )
            dead.extend(alive[: max(0, len(items) - len(dead) - MAX_SESSIONS)])
        victims = [(key, items[key], items[key].touched) for key in dead]

    _evict(victims)


def _token_exp(token: str | None) -> float | None:
    """
    `exp` trong phần payload của JWT, KHÔNG kiểm chữ ký - chỉ để so token nào mới hơn. Danh tính vẫn
    do backend xác nhận qua /me; token không phải JWT / không đọc được thì None.
    """
    try:
        payload = str(token or "").split(".")[1]
        data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        exp = data.get("exp")
        return float(exp) if isinstance(exp, (int, float)) and not isinstance(exp, bool) else None
    except (IndexError, ValueError, TypeError, AttributeError):
        return None


def _adopt_token(api, access_token: str | None) -> None:
    """
    Gán token (đã được backend xác minh là của đúng chủ phiên) cho client của phiên - trừ khi nó CŨ hơn token đang
    giữ: tab cũ còn mở gửi token sắp hết hạn không được hạ cấp token mà watcher đang dùng.
    """
    if not access_token:
        return
    current_exp, new_exp = _token_exp(api.access_token), _token_exp(access_token)
    if current_exp is not None and new_exp is not None and new_exp < current_exp:
        return
    api.access_token = access_token


# token -> (user_id, hết hạn cache). Xác minh qua backend tốn một request, nên
# nhớ ngắn hạn: frontend gửi cùng token ở mọi lượt chat / kết nối SSE.
def _refresh_token(session: ChatSession, access_token: str | None) -> None:
    """Nhận token mới cho phiên, rồi theo dõi lại các job đã tạm dừng vì mất đăng nhập."""
    _adopt_token(session.api, access_token)
    if session.api.access_token:
        try:
            session.watcher.resume_paused()
        except Exception:  # noqa: BLE001 - theo dõi lại hỏng không được làm hỏng request
            log_exception(logging.getLogger("agent.server"), "theo dõi lại job sau khi nhận token mới lỗi")


_OWNER_CACHE_SECONDS = 60
_BAD_TOKEN_CACHE_SECONDS = 5


class _OwnerCache:
    """
    Cache token -> user_id có hạn dùng, bỏ mục ÍT DÙNG NHẤT khi đầy. Trước đây đầy là xoá sạch: tràn token rác là
    xoá luôn phiên hợp lệ, mọi request thật lại phải hỏi /me.
    """

    def __init__(self, maxsize: int = 1000) -> None:
        self._maxsize = maxsize
        self._items: OrderedDict[str, tuple[str, float]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, token: str, now: float) -> str | None:
        """user_id, "" (token đã bị backend từ chối gần đây), hoặc None (chưa có / đã hết hạn)."""
        with self._lock:
            item = self._items.get(token)
            if item is None:
                return None
            if item[1] <= now:
                del self._items[token]
                return None
            self._items.move_to_end(token)
            return item[0]

    def put(self, token: str, owner: str, expires: float) -> None:
        with self._lock:
            self._items[token] = (owner, expires)
            self._items.move_to_end(token)
            while len(self._items) > self._maxsize:
                self._items.popitem(last=False)


_owner_cache = _OwnerCache()
_JWT_SHAPE = re.compile(r"^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$")
# Hỏi /me trên pool riêng: tràn token rác không chiếm hết executor mặc định của event loop.
_AUTH_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="agent-auth")


def _looks_like_jwt(token: str) -> bool:
    return bool(_JWT_SHAPE.match(token or ""))


def _token_expiry(token: str) -> float:
    """
    `exp` của JWT (giây epoch); không đọc được thì vô hạn. Không kiểm chữ ký nên CHỈ dùng để rút ngắn cache của
    token mà backend đã xác nhận, không dùng để tin token.
    """
    try:
        payload = token.split(".")[1]
        return float(json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["exp"])
    except (IndexError, KeyError, TypeError, ValueError):
        return float("inf")


def _owner_of(access_token: str) -> str | None:
    """
    user_id của token, do BACKEND xác nhận qua /me. Token sai/hết hạn -> None.

    Không tự đọc trường `sub` trong JWT: không kiểm chữ ký thì ai cũng tự viết
    được một token mang `sub` của người khác. Chuỗi không có dạng JWT thì từ chối luôn, không hỏi backend.
    """
    if not _looks_like_jwt(access_token):
        return None
    now = time.time()
    cached = _owner_cache.get(access_token, now)
    if cached is not None:
        # "" = token sai vừa bị backend từ chối: không gọi lại /me liên tục cho cùng token rác.
        return cached or None

    client = HAutoMLClient()
    client.access_token = access_token
    try:
        user = client.get_me()
    except ApiError as error:
        # Chỉ 401/403 mới là token sai/hết hạn. Backend không tới được hoặc lỗi 5xx
        # mà trả 401 thì frontend bảo người dùng đăng nhập lại - sai, và mất tin nhắn.
        if error.status_code in (401, 403):
            _owner_cache.put(access_token, "", now + _BAD_TOKEN_CACHE_SECONDS)
            return None
        raise BackendUnavailable(error.detail) from error
    finally:
        client.close()

    owner = str(user.get("_id") or user.get("id") or "")
    if not owner:
        return None
    # Không nhớ quá hạn của chính token: token vừa hết hạn mà vẫn qua cửa thì /agent/confirm tiêu mất thẻ xác nhận
    # rồi mới hỏng vì backend trả 401.
    _owner_cache.put(access_token, owner, min(now + _OWNER_CACHE_SECONDS, _token_expiry(access_token)))
    return owner


class BackendUnavailable(RuntimeError):
    """Không xác minh được token vì backend HAutoML không phản hồi (không phải token sai)."""


async def _resolve_owner(access_token: str | None) -> str:
    """Chặn request không có token hợp lệ. Chạy trong thread: gọi HTTP đồng bộ."""
    if not access_token:
        raise HTTPException(
            status_code=401,
            detail="Chưa đăng nhập. Frontend phải gửi access_token của phiên người dùng.",
        )
    try:
        owner = await asyncio.get_running_loop().run_in_executor(_AUTH_POOL, _owner_of, access_token)
    except BackendUnavailable as error:
        raise HTTPException(
            status_code=503, detail="Backend HAutoML tạm thời không phản hồi, thử lại sau.",
        ) from error
    if owner is None:
        raise HTTPException(status_code=401, detail="Token không hợp lệ hoặc đã hết hạn. Đăng nhập lại.")
    return owner


def _find_entry(session_id: str | None, owner: str) -> _Entry | None:
    """Phiên của đúng người này, CHỈ tìm trong RAM (không nạp MongoDB). Phiên của người khác coi như không tồn tại."""
    entry = _sessions.get(session_id) if session_id else None
    if entry is None or entry.owner != owner:
        return None
    return entry


def _make_room_for(owner: str) -> None:
    """
    Trước khi đưa thêm một phiên vào RAM (tạo mới hoặc nạp lại): mỗi người dùng tối đa MAX_SESSIONS_PER_OWNER phiên
    - vượt thì đẩy phiên rảnh, không theo dõi job, cũ nhất của CHÍNH người đó ra khỏi RAM (đã ghi MongoDB trước, mở
    lại được). Không đẩy được (mọi phiên đều bận / đang được request cầm / đang theo dõi job, hoặc MongoDB không ghi
    được) thì 429; cả server hết chỗ thì 503. Không bao giờ đẩy phiên của người khác để nhường chỗ.
    """
    with _LOAD_LOCK:
        mine = [(key, entry) for key, entry in _sessions.items() if entry.owner == owner]
        victims = []
        if len(mine) >= MAX_SESSIONS_PER_OWNER:
            idle = sorted(
                (item for item in mine if not item[1].busy() and not item[1].session.watcher.active()),
                key=lambda item: item[1].touched,
            )
            victims = [(key, entry, entry.touched) for key, entry in idle[: len(mine) - MAX_SESSIONS_PER_OWNER + 1]]

    _evict(victims)

    with _LOAD_LOCK:
        if sum(1 for entry in _sessions.values() if entry.owner == owner) >= MAX_SESSIONS_PER_OWNER:
            raise HTTPException(
                status_code=429,
                detail="Bạn đang có quá nhiều phiên chat đang chạy / theo dõi job. Dùng lại phiên hiện có hoặc thử lại sau.",
            )
        if len(_sessions) >= MAX_SESSIONS:
            raise HTTPException(status_code=503, detail="Agent đang quá tải, thử lại sau ít phút.")


def _new_chat_session(access_token: str | None) -> ChatSession:
    # auto_login=False là bắt buộc ở đây: frontend phải gửi token của người dùng
    # đã đăng nhập. Nếu cho phép tự đăng nhập bằng AGENT_USER trong .env thì một
    # người CHƯA đăng nhập sẽ thao tác dưới danh nghĩa tài khoản đó.
    return ChatSession(verbose=False, access_token=access_token, auto_login=False)


def _store_read_failed(error: Exception, session_id: str) -> HTTPException:
    """Đọc MongoDB lỗi khi nạp phiên: log, mở circuit nếu là lỗi kết nối. 503 - KHÔNG phải 404 (frontend coi là mất phiên)."""
    logger = logging.getLogger("agent.server")
    if isinstance(error, StoreUnavailable):
        logger.warning("session_load_error session=%s: MongoDB tạm thời không phản hồi (circuit open)", session_id)
    else:
        _store_failed(error)
        log_exception(logger, "session_load_error session=%s", session_id)
    return HTTPException(status_code=503, detail="Tạm thời không đọc được lịch sử phiên, thử lại sau ít phút.")


def _new_loaded_session(access_token: str | None, session_id: str, start_seq: int) -> ChatSession:
    session = _new_chat_session(access_token)
    session.trace_session_id = session_id
    # seq tiếp tục sau mọi seq đã có của phiên (snapshot lẫn nhật ký).
    session.use_event_bus(EventBus(start_seq=start_seq))
    return session


def _logged_events(session_id: str, owner: str):
    """Mọi sự kiện đã lưu của phiên theo seq tăng dần, đọc từng trang (không nạp cả nhật ký vào RAM một lúc)."""
    repo = _event_repo()
    if repo is None:
        return
    after = 0
    while True:
        page, more = repo.page(session_id, owner, after, 1000)
        yield from page
        if not more or not page:
            return
        after = page[-1]["seq"]


def _restore_session(document: dict, session_id: str, owner: str, access_token: str | None,
                     start_seq: int) -> tuple[ChatSession, bool]:
    """
    Dựng lại phiên từ snapshot - không chạy lại lượt nào, không gọi LLM / backend; thẻ còn chờ nhận token mới. Trả
    (phiên, partial). Snapshot hỏng (schema_version lạ, dữ liệu sai dạng): dựng bộ nhớ tối thiểu từ nhật ký (spec §7.3)
    - lịch sử chỉ gồm các cặp hỏi-đáp, Handoff trống, một dòng [Sự kiện] cho Manager - và partial = True.

    Raises:
        HTTPException 500 `session_restore_failed`: lỗi KHÁC lỗi dữ liệu (lỗi lập trình trong restore_into). Không dựng
            từ nhật ký: version của document được giữ nên lần ghi sau sẽ đè vĩnh viễn snapshot gốc còn tốt. Document
            không bị động tới, phiên không vào RAM; request sau thử nạp lại.
    """
    logger = logging.getLogger("agent.server")
    session = _new_loaded_session(access_token, session_id, start_seq)
    try:
        persistence.restore_into(session, document.get("snapshot") or {})
        return session, False
    except _SNAPSHOT_DATA_ERRORS:
        log_exception(logger, "session_restore_error session=%s: snapshot hỏng - dựng lại từ nhật ký", session_id)
        session.close()     # restore_into có thể đã sửa dở phiên này: bỏ, dựng phiên mới
    except Exception as error:  # noqa: BLE001
        log_exception(logger, "session_restore_failed session=%s: lỗi không phải do snapshot hỏng", session_id)
        session.close()
        raise HTTPException(status_code=500, detail="session_restore_failed") from error
    except BaseException:
        session.close()
        raise

    session = _new_loaded_session(access_token, session_id, start_seq)
    try:
        session.messages = history_from_turns(event_log.turn_pairs(_logged_events(session_id, owner)))
        _store_answered()
    except Exception as error:  # noqa: BLE001 - Mongo chậm / chết
        session.close()
        raise _store_read_failed(error, session_id) from error
    session.add_event(_RESTORED_NOTE)
    return session, True


def _load_entry(session_id: str, owner: str, access_token: str | None) -> _Entry:
    """Đọc phiên của `owner` từ MongoDB và dựng lại nó (chưa đưa vào _sessions). Không có -> 404."""
    try:
        store = _store()
        document, logged_seq = None, 0
        if store is not None:
            document = store.load(session_id, owner)
            _store_answered()
            events = _event_repo() if document and document.get("owner") == owner else None
            if events is not None:
                # Thread ghi nền có thể đã lưu sự kiện mới hơn snapshot (của watcher giữa hai lần ghi phiên, của lượt
                # bị cắt ngang khi restart): bắt đầu từ mốc thấp hơn thì sự kiện mới trùng khoá và mất khỏi nhật ký.
                logged_seq = events.max_seq(session_id)
    except Exception as error:  # noqa: BLE001
        raise _store_read_failed(error, session_id) from error
    if not document or document.get("owner") != owner:
        raise _session_not_found()
    start_seq = max(int(document.get("last_event_seq") or 0), int(logged_seq or 0))

    session, partial = _restore_session(document, session_id, owner, access_token, start_seq)
    try:
        entry = _Entry(session, owner)
        # Giữ version của document: lần ghi sau đè lên (cả snapshot hỏng, nếu có).
        entry.version = int(document.get("version") or 0)
        entry.created_at = float(document.get("created_at") or entry.created_at)
        entry.turn_count = int(document.get("turn_count") or 0)
        entry.title = str(document.get("title") or "")
        entry.title_set_by_user = bool(document.get("title_set_by_user"))
        extended_at = document.get("events_extended_at")
        if isinstance(extended_at, (int, float)) and not isinstance(extended_at, bool):
            entry.events_extended_at = float(extended_at)
        if _WATCH_STORE is not None:
            session.watcher.attach_store(_WATCH_STORE, owner, session_id)
        _attach_event_log(session, session_id, owner)
        # Trước khi theo dõi lại job: job đã xong lúc không ai theo dõi báo ngay ở lần hỏi đầu.
        _persist_on_job_result(entry, session_id)
        _make_room_for(owner)
        if partial:
            # Mốc trong nhật ký: phát lại hiện "phiên được khôi phục một phần" đúng chỗ.
            session.events.emit("session_restored_partial")
        # Sau cùng (không còn bước nào hỏng được): job của chính phiên này theo dõi lại ngay khi nó vào RAM.
        _resume_own_watches(session_id, session, owner)
    except BaseException:
        session.close()
        raise
    return entry


def _open_entry(session_id: str | None, owner: str, access_token: str | None = None, pin: bool = False) -> _Entry:
    """
    Phiên `session_id` của `owner`: trong RAM thì dùng luôn, không thì nạp từ MongoDB rồi đưa vào RAM. Mọi endpoint
    có session_id đi qua đây. Không có, hết hạn, hoặc của NGƯỜI KHÁC -> 404 `session_not_found` (không nạp, không
    lặng lẽ tạo phiên mới, không lộ là phiên có tồn tại). Có I/O MongoDB: router gọi qua _off_loop / _in_use.

    Mỗi phiên chỉ nạp MỘT lần: request đến khi phiên đang được nạp thì chờ đúng lần nạp đó (_LOADING).
    pin=True: phiên được cầm (entry.pins) ngay trong lúc lấy ra, dưới cùng khoá với việc dọn RAM - người gọi PHẢI
    _release(entry) khi xong (dùng _in_use).
    """
    if not session_id:
        raise _session_not_found()
    while True:
        with _LOAD_LOCK:
            entry = _sessions.get(session_id)
            if entry is not None:
                if entry.owner != owner:
                    raise _session_not_found()
                entry.touched = time.time()
                if pin:
                    entry.pins += 1
                return entry
            loading = _LOADING.get(session_id)
            leader = loading is None
            if leader:
                loading = _LOADING[session_id] = _Loading(owner)
        if leader:
            try:
                entry = _load_entry(session_id, owner, access_token)
            except BaseException as error:
                # Lần nạp hỏng không được kẹt lại: request sau được nạp lại từ đầu.
                with _LOAD_LOCK:
                    _LOADING.pop(session_id, None)
                loading.set_exception(error)
                raise
            with _LOAD_LOCK:
                _sessions[session_id] = entry
                del _LOADING[session_id]
                entry.touched = time.time()
                if pin:
                    entry.pins += 1
            loading.set_result(entry)
            return entry
        if loading.owner == owner:
            # Lỗi của lần nạp (404, 503, 429...) raise ở đây cho mọi request chờ. Nạp xong thì lấy phiên từ RAM ở
            # vòng sau (cầm phiên dưới khoá, như mọi lần lấy).
            loading.result()
        else:
            # Lần nạp của NGƯỜI KHÁC: kết quả / lỗi của họ không áp cho mình. Chờ xong rồi xét lại từ đầu - phiên của
            # họ thì 404 ở trên; họ không phải chủ (404) thì mình tự nạp.
            concurrent.futures.wait([loading])


def _get_entry(session_id: str | None, access_token: str, owner: str, pin: bool = False) -> tuple[str, _Entry]:
    """
    Có session_id: phiên đó của `owner` (nạp từ MongoDB nếu không còn trong RAM). session_id lạ / của người khác
    -> 404 `session_not_found` - KHÔNG lặng lẽ tạo phiên mới. Không có session_id: tạo phiên mới.
    pin=True: phiên trả về đã được cầm (xem _open_entry) - người gọi phải _release.
    """
    _sweep()

    if session_id:
        entry = _open_entry(session_id, owner, access_token, pin=pin)
        try:
            # Token được làm mới phía frontend sau mỗi 15 phút.
            _refresh_token(entry.session, access_token)
        except BaseException:
            if pin:
                _release(entry)
            raise
        return session_id, entry

    _make_room_for(owner)
    session = _new_chat_session(access_token)

    new_id = uuid.uuid4().hex
    session.trace_session_id = new_id
    if _WATCH_STORE is not None:
        session.watcher.attach_store(_WATCH_STORE, owner, new_id)
    _attach_event_log(session, new_id, owner)
    entry = _Entry(session, owner)
    _persist_on_job_result(entry, new_id)
    entry.pins = 1 if pin else 0
    with _LOAD_LOCK:
        _sessions[new_id] = entry
    return new_id, entry


def _get_session(session_id: str | None, access_token: str, owner: str) -> tuple[str, ChatSession]:
    """
    Như _get_entry (không cầm phiên), trả (session_id, ChatSession). Có I/O MongoDB (dọn phiên, nạp phiên): không
    gọi thẳng trong event loop. Endpoint dùng _in_use để phiên không bị đẩy khỏi RAM giữa chừng.
    """
    session_id, entry = _get_entry(session_id, access_token, owner)
    return session_id, entry.session


def _claim(session_id: str | None, access_token: str | None, owner: str, create: bool) -> tuple[str, _Entry]:
    if create:
        return _get_entry(session_id, access_token, owner, pin=True)
    return session_id, _open_entry(session_id, owner, access_token, pin=True)


def _release(entry: _Entry) -> None:
    with _LOAD_LOCK:
        entry.pins -= 1


def _release_claim(work: concurrent.futures.Future) -> None:
    """Request bị huỷ khi _claim còn chạy trong thread: phiên lấy được (đã cầm) phải được nhả."""
    if not work.cancelled() and work.exception() is None:
        _release(work.result()[1])


@contextlib.asynccontextmanager
async def _in_use(
    session_id: str | None, owner: str, access_token: str | None, create: bool = False, resume: bool = True,
):
    """
    `async with _in_use(...) as (session_id, entry)`: phiên cho MỘT request, được cầm từ lúc lấy ra (dưới cùng khoá
    với việc dọn RAM) tới khi request xong - _sweep / _make_room_for không thể đẩy nó ra giữa lúc request còn dùng
    (vd giữa lúc lấy phiên và lúc lượt chat giữ turn_lock). create=True (chat, upload): không có session_id thì tạo
    phiên mới. Lấy phiên có thể đọc / ghi MongoDB: chạy trên _STORE_POOL, không chặn event loop.

    resume=True (endpoint gắn với phiên: /chat, /chat/stream, /events, /upload, /confirm, /auto-activate, /token):
    có phiên rồi thì nhận lại job đang theo dõi của người dùng về đúng phiên sở hữu (_resume_owner_watches, chạy nền,
    request không chờ). /cancel và /reset truyền False.
    """
    work = _STORE_POOL.submit(_claim, session_id, access_token, owner, create)
    try:
        session_id, entry = await asyncio.wrap_future(work)
    except asyncio.CancelledError:
        work.add_done_callback(_release_claim)
        raise
    try:
        if resume:
            _resume_owner_watches(owner, access_token, session_id)
        yield session_id, entry
    finally:
        _release(entry)


def _persist_all_idle(reason: str) -> None:
    """
    Ghi mọi phiên rảnh (tắt server). MongoDB lỗi thì dừng ngay ở phiên đầu tiên không ghi được: thử tiếp từng phiên
    là mỗi phiên chờ thêm tới 2 giây và tiến trình bị kill giữa chừng.
    """
    items = list(_sessions.items())
    for done, (session_id, entry) in enumerate(items, start=1):
        if entry.turn_lock.locked():
            # Như _persist_if_idle: không chụp snapshot giữa lượt. Nhật ký thì chỉ ghi thêm - sự kiện của lượt đang
            # chạy vẫn ghi được (circuit mở thì bỏ qua ngay).
            log = getattr(entry.session, "event_log", None)
            if log is not None:
                log.flush()
            _flush_watch_store(entry)
            continue
        if not _write_session(entry, session_id, reason):
            logging.getLogger("agent.server").error(
                "persist_skipped reason=%s: MongoDB không ghi được - bỏ qua %d phiên còn lại", reason, len(items) - done,
            )
            return


async def shutdown_agent() -> None:
    """Gọi trong lifespan của backend (src/main.py) khi tắt."""
    # Không nhận lại job nữa: lần đang xếp hàng bị huỷ (lần đang chạy dở tự xong - có hạn, như một lần nạp phiên).
    _RESUME_POOL.shutdown(wait=False, cancel_futures=True)
    # Tắt server: dừng mọi lượt và watcher có trật tự. Bản ghi theo dõi đã lưu (tbl_AgentWatch) được giữ để lần khởi
    # động sau theo dõi lại khi chủ phiên quay lại.
    for entry in list(_sessions.values()):
        try:
            entry.session.request_cancel()
            entry.session.watcher.stop()
        except Exception:  # noqa: BLE001
            log_exception(logging.getLogger("agent.server"), "dừng phiên khi tắt server lỗi")
    # Lần ghi nền vì kết quả job còn xếp hàng: huỷ (_persist_all_idle dưới đây ghi mọi phiên); lần đang ghi dở thì chờ
    # xong - không ghi gì tới MongoDB sau khi đóng client.
    await asyncio.to_thread(_JOB_EVENT_POOL.shutdown, wait=True, cancel_futures=True)
    # Ghi mọi phiên rảnh xuống MongoDB. Phiên đang có lượt chạy thì không chụp giữa lượt (lịch sử dở dang): bản đã
    # ghi ở cuối lượt trước vẫn còn, và lượt đó tự ghi nếu kịp xong.
    try:
        await asyncio.to_thread(_persist_all_idle, "shutdown")
    finally:
        _TURN_POOL.shutdown(wait=False, cancel_futures=True)
        _UPLOAD_POOL.shutdown(wait=False, cancel_futures=True)
        try:
            # Đóng nhật ký của mọi phiên (ghi nốt, circuit mở thì bỏ qua ngay) và dừng thread ghi nền TRƯỚC khi đóng
            # client: sự kiện phát muộn của lượt bị huỷ không được dựng lại client MongoDB qua get_db().
            await asyncio.to_thread(event_log.shutdown)
        except Exception:  # noqa: BLE001
            log_exception(logging.getLogger("agent.server"), "event_log_error: đóng nhật ký khi tắt server lỗi")
        try:
            await asyncio.to_thread(close_client)
        except Exception:  # noqa: BLE001
            log_exception(logging.getLogger("agent.server"), "đóng client MongoDB lỗi")


# ---------------------------------------------------------------- API lịch sử phiên (router: /sessions)
#
# Chỉ ĐỌC (liệt kê, xem, đọc nhật ký) thì đọc thẳng MongoDB: KHÔNG nạp phiên vào RAM và không nhận lại job (spec §7.7)
# - mở một phiên để chat tiếp là việc của POST /events. Mọi hàm dưới đây có I/O MongoDB: router gọi qua _history (ngoài
# event loop). Phiên của người khác / không có -> 404 session_not_found; không lưu phiên (AGENT_SESSION_STORE=memory)
# hay MongoDB không phản hồi -> 503 history_unavailable.


def _history_unavailable() -> HTTPException:
    return HTTPException(status_code=503, detail="history_unavailable")


def _history_store() -> SessionRepository:
    """
    Raises:
        StoreUnavailable: circuit MongoDB đang mở (_history đổi thành 503).
        HTTPException 503 `history_unavailable`: không lưu phiên (memory).
    """
    store = _store()
    if store is None:
        raise _history_unavailable()
    return store


def _history_call(fn, *args):
    """Chạy một thao tác lịch sử (trong thread): MongoDB lỗi / circuit mở -> 503 (lỗi kết nối mở circuit)."""
    try:
        return fn(*args)
    except HTTPException:
        raise
    except Exception as error:  # noqa: BLE001
        logger = logging.getLogger("agent.server")
        if isinstance(error, StoreUnavailable):
            logger.warning("history_error op=%s: MongoDB tạm thời không phản hồi (circuit open)", fn.__name__)
        else:
            _store_failed(error)
            log_exception(logger, "history_error op=%s", fn.__name__)
        raise _history_unavailable() from error


async def _history(fn, *args):
    """`fn(*args)` (một thao tác lịch sử của người đã xác thực) trên _STORE_POOL, không chặn event loop."""
    if _store_disabled():
        raise _history_unavailable()
    return await _off_loop(_history_call, fn, *args)


def _ram_activity(owner: str) -> dict[str, bool]:
    """session_id -> phiên trong RAM của `owner` có đang chạy lượt / theo dõi job không. Không I/O."""
    with _LOAD_LOCK:
        mine = [(key, entry) for key, entry in _sessions.items() if entry.owner == owner]
    return {key: entry.turn_lock.locked() or bool(entry.session.watcher.active()) for key, entry in mine}


def _watched_sessions(owner: str) -> set[str]:
    """
    session_id có bản ghi tbl_AgentWatch của `owner` - job còn chạy trên backend, kể cả khi phiên sở hữu chưa được
    nạp lại (sau restart). MỘT truy vấn cho cả trang. Đọc lỗi thì chỉ thiếu chấm "đang chạy": log, trả rỗng.
    """
    if _WATCH_STORE is None:
        return set()
    try:
        return {str(record.get("session_id") or "") for record in _WATCH_STORE.for_owner(owner)}
    except Exception as error:  # noqa: BLE001
        _log_watch_error(error, "history_error owner=%s: không đọc được tbl_AgentWatch", owner)
        return set()


def _summary_of(document: dict, active: bool) -> dict:
    """SessionSummary từ document phiên (đã bỏ snapshot)."""
    return {
        "session_id": str(document["_id"]),
        "title": str(document.get("title") or ""),
        "preview": str(document.get("preview") or ""),
        "created_at": float(document.get("created_at") or 0.0),
        "updated_at": float(document.get("updated_at") or 0.0),
        "turn_count": int(document.get("turn_count") or 0),
        "active": active,
    }


def _summary_with_activity(document: dict, owner: str) -> dict:
    session_id = str(document["_id"])
    active = _ram_activity(owner).get(session_id, False) or session_id in _watched_sessions(owner)
    return _summary_of(document, active)


def _list_sessions(owner: str, limit: int, before: float | None) -> dict:
    """Phiên của `owner`, mới dùng nhất trước (updated_at giảm dần), tối đa `limit`, cũ hơn `before` (nếu có)."""
    store = _history_store()
    documents = store.list(owner, limit + 1, before)      # thừa một: biết còn trang sau không
    _store_answered()
    more = len(documents) > limit
    documents = documents[:limit]
    running = _ram_activity(owner)
    watched = _watched_sessions(owner) if documents else set()
    items = [
        _summary_of(document, running.get(str(document["_id"]), False) or str(document["_id"]) in watched)
        for document in documents
    ]
    return {"items": items, "next_before": items[-1]["updated_at"] if more else None}


def _session_summary(session_id: str, owner: str) -> dict:
    store = _history_store()
    document = store.summary(session_id, owner)
    _store_answered()
    if document is None:
        raise _session_not_found()
    return _summary_with_activity(document, owner)


def _session_events(session_id: str, owner: str, after: int, limit: int) -> dict:
    """
    Một trang nhật ký (seq > after, tăng dần), đúng dạng sự kiện của EventBus.

    Phiên đang trong RAM của CHÍNH người này (chỉ tìm trong RAM, không nạp): xả nhật ký của nó trước khi đọc - câu vừa
    gửi (thread ghi nền chỉ ghi mỗi ~1 giây) có ngay trong trang (F5 / tab mới giữa lượt) - và coi đó là bằng chứng
    phiên tồn tại: lần ghi phiên trước lượt đầu hỏng (chưa có document) cũng không làm F5 nhận 404. Phiên trong RAM của
    người khác thì như không có: không xả, không đọc, 404.
    """
    store = _history_store()
    entry = _find_entry(session_id, owner)
    if entry is not None:
        log = entry.session.event_log
        if log is not None:
            log.flush()             # đồng bộ (đang ở _STORE_POOL, ngoài event loop); circuit mở thì bỏ qua; không raise
    else:
        # Chủ phiên TRƯỚC: phiên của người khác / không có thì 404 mà không đọc nhật ký.
        exists = store.owners_session_exists(session_id, owner)
        _store_answered()
        if not exists:
            raise _session_not_found()
    repo = _event_repo()
    events, more = repo.page(session_id, owner, after, limit) if repo is not None else ([], False)
    _store_answered()
    return {"events": events, "last_seq": events[-1]["seq"] if events else after, "has_more": more}


def _settled_entry(session_id: str, owner: str) -> "_Entry | None":
    """Phiên `session_id` của `owner` trong RAM, sau khi lần nạp đang chạy của nó (nếu có) xong. None: không có."""
    while True:
        with _LOAD_LOCK:
            entry = _sessions.get(session_id)
            loading = _LOADING.get(session_id) if entry is None else None
        if loading is None:
            return entry if entry is not None and entry.owner == owner else None
        concurrent.futures.wait([loading])


def _rename_session(session_id: str, owner: str, title: str) -> dict:
    """
    Đổi tên do người dùng đặt: chỉ $set title + title_set_by_user, KHÔNG tăng version (không xung đột với _persist).
    Phiên đang trong RAM thì đổi cả tên trong RAM, dưới persist_lock: lần ghi sau không tự đặt lại tên (kể cả phiên
    chưa có tên tự đặt, vd mới chỉ upload) và lần ghi đang chạy không chen vào giữa. Không nạp phiên.
    """
    store = _history_store()
    entry = _settled_entry(session_id, owner)
    with entry.persist_lock if entry is not None else contextlib.nullcontext():
        document = store.rename(session_id, owner, title)
        if document is not None and entry is not None:
            entry.title, entry.title_set_by_user = title, True
    _store_answered()
    if document is None:
        raise _session_not_found()
    late = _find_entry(session_id, owner)
    if late is not None and late is not entry:
        # Vừa được nạp vào RAM trong lúc đổi tên, có thể từ document cũ: cho nó biết tên mới.
        with late.persist_lock:
            late.title, late.title_set_by_user = title, True
    return _summary_with_activity(document, owner)


def _delete_session(session_id: str, owner: str) -> dict:
    """
    Xoá phiên (spec §7.4-7.5): phiên trong RAM thì bỏ khỏi RAM và dừng hẳn (_take_for_delete, _retire; 409 nếu đang
    chạy lượt), rồi xoá document phiên (từ đây không mở lại được: 404), sau cùng xoá nhật ký (lỗi / dở dang thì TTL dọn
    nốt). Trong lúc xoá, mở phiên phải chờ (mộ bia trong _LOADING) rồi nhận 404. Bản ghi tbl_AgentWatch GIỮ lại: job
    vẫn chạy trên backend, phiên khác của người dùng nhận lại và báo khi job xong.
    """
    logger = logging.getLogger("agent.server")
    store = _history_store()
    entry, tombstone = _take_for_delete(session_id, owner)
    try:
        if entry is not None:
            _retire(session_id, entry)
        deleted = store.delete(session_id, owner)
        _store_answered()
    except BaseException:
        # Xoá hỏng: document còn đó - request đang chờ (và sau này) nạp phiên lại bình thường.
        _end_tombstone(session_id, tombstone, None)
        raise
    # Document đã xoá (hoặc không có): request đang chờ nhận 404; mộ bia rời _LOADING, lần mở sau đọc MongoDB -> 404.
    _end_tombstone(session_id, tombstone, _session_not_found())
    if not deleted and entry is None:
        raise _session_not_found()
    # Từ đây phiên ĐÃ bị xoá: xoá nhật ký lỗi chỉ log, TTL dọn nốt (spec §7.5) - không trả lỗi cho một lần xoá đã xong.
    # Phiên trong RAM chưa ghi lần nào (không có document) vẫn có thể đã có nhật ký: xoá luôn.
    try:
        events = _event_repo()
        if events is not None:
            events.delete_session(session_id, owner)
            _store_answered()
    except Exception as error:  # noqa: BLE001
        if isinstance(error, StoreUnavailable):
            logger.warning("history_error op=delete_events session=%s: MongoDB tạm thời không phản hồi (circuit open) "
                           "- TTL sẽ dọn nhật ký", session_id)
        else:
            _store_failed(error)
            log_exception(logger, "history_error op=delete_events session=%s: TTL sẽ dọn nhật ký", session_id)
    logger.info("session_deleted session=%s", session_id)
    return {"ok": True}


def _take_for_delete(session_id: str, owner: str) -> "tuple[_Entry | None, _Loading | None]":
    """
    Giành phiên `session_id` cho việc xoá, nguyên tử dưới _LOAD_LOCK (sau khi lần nạp đang chạy của nó, nếu có, xong):
    phiên của `owner` trong RAM thì bỏ khỏi RAM (giữ turn_lock của nó). Cùng lúc đó đặt một "mộ bia" (_Loading của
    owner) vào _LOADING: từ đây tới khi xoá xong document, mọi lần mở phiên (/events của chính phiên này, nhận lại job
    nền...) CHỜ thay vì nạp lại document sắp bị xoá thành một phiên "ma" trong RAM. Người gọi PHẢI _end_tombstone.

    Returns:
        (entry đã rời RAM hoặc None, mộ bia hoặc None). Phiên trong RAM của NGƯỜI KHÁC: (None, None) - không đụng tới,
        store.delete (lọc owner) không xoá gì -> 404.

    Raises:
        HTTPException 409 `session_busy`: phiên đang có lượt chat (hay xác nhận / reset) chạy.
    """
    while True:
        with _LOAD_LOCK:
            entry = _sessions.get(session_id)
            loading = _LOADING.get(session_id) if entry is None else None
            if loading is None:
                if entry is not None and entry.owner != owner:
                    return None, None
                if entry is not None:
                    # Giữ MÃI (không ai nhả - phiên đã rời RAM): request còn cầm phiên từ trước (pins) không bắt đầu
                    # được lượt / xác nhận / reset nào trên nó (409); request sau đó không tìm thấy nó.
                    if not entry.turn_lock.acquire(blocking=False):
                        raise HTTPException(status_code=409, detail="session_busy")
                    del _sessions[session_id]
                tombstone = _LOADING[session_id] = _Loading(owner)
                return entry, tombstone
        concurrent.futures.wait([loading])


def _end_tombstone(session_id: str, tombstone: "_Loading | None", error: "HTTPException | None") -> None:
    """Bỏ mộ bia khỏi _LOADING rồi trả kết quả cho request đang chờ: lỗi `error` (404), hoặc None = nạp lại bình thường."""
    if tombstone is None:
        return
    with _LOAD_LOCK:
        if _LOADING.get(session_id) is tombstone:
            del _LOADING[session_id]
    if error is None:
        tombstone.set_result(None)
    else:
        tombstone.set_exception(error)


def _retire(session_id: str, entry: _Entry) -> None:
    """
    Dừng hẳn phiên sắp xoá (đã rời RAM, turn_lock đang giữ - _take_for_delete). Đánh dấu `retired` dưới persist_lock:
    chờ lần ghi đang chạy xong, sau đó không lần ghi nào tới MongoDB. Đánh dấu sau khi rời RAM (_take_for_delete giữ
    _LOAD_LOCK, không được chờ persist_lock) vẫn an toàn: mộ bia trong _LOADING chặn mọi lần nạp lại tới khi xoá xong
    document (lần ghi lọt vào giữa thì bị xoá theo), và xoá hỏng thì mộ bia chỉ được gỡ SAU khi đã đánh dấu ở đây.
    """
    with entry.persist_lock:
        entry.retired = True
    session = entry.session
    session.request_cancel()            # như spec §7.4 (đang giữ turn_lock nên không còn lượt nào để huỷ)
    session.watcher.stop()              # chỉ dừng thread theo dõi: KHÔNG xoá bản ghi tbl_AgentWatch
    # Ghi nốt lệnh tbl_AgentWatch còn chờ (vd xoá bản ghi của job vừa xong): phiên nhận lại job thấy đúng trạng thái.
    if not _flush_watch_store(entry):
        logging.getLogger("agent.server").warning(
            "watch_store_error session=%s: phiên bị xoá khi còn trạng thái theo dõi job chưa ghi được (MongoDB lỗi) - "
            "bỏ trạng thái đó", session_id,
        )
    session.close()                     # đóng nhật ký (ghi nốt hàng đợi) TRƯỚC khi xoá sự kiện, đóng HTTP client


def _start_turn(session_id: str, entry: "_Entry", message: str, turn_id: str | None = None) -> asyncio.Future:
    """
    Giữ phiên (turn_lock) NGAY lúc nhận lượt chat rồi mới xếp vào pool.

    Giữ khoá bên trong thread thì lượt đang XẾP HÀNG (pool đầy) để phiên trống:
    tin thứ hai không bị 409 mà xếp hàng chạy nối tiếp, /api/v1/agent/reset xoá được
    phiên rồi lượt huấn luyện đang chờ vẫn chạy sau đó, và _sweep có thể dọn
    phiên đó. Khoá được nhả trong _run_turn (threading.Lock nhả được từ thread khác).

    Raises:
        HTTPException 409: phiên đang có lượt chạy hoặc đang chờ chạy.
    """
    if entry.turn_lock.locked():
        raise HTTPException(status_code=409, detail="Phiên này đang xử lý một tin nhắn khác.")
    # Đếm rồi giữ khoá liền nhau trong event loop (không có await ở giữa) nên không có race.
    # list(): thread nạp / dọn phiên có thể đổi _sessions cùng lúc.
    busy = [e for e in list(_sessions.values()) if e.turn_lock.locked()]
    if sum(1 for e in busy if e.owner == entry.owner) >= MAX_BUSY_TURNS_PER_OWNER:
        raise HTTPException(
            status_code=429, detail="Bạn đang có tin nhắn khác chưa xử lý xong ở phiên khác - đợi xong rồi gửi tiếp.",
        )
    if len(busy) >= MAX_PENDING_TURNS:
        raise HTTPException(status_code=503, detail="Agent đang quá tải, thử lại sau ít phút.")
    budget = _user_hourly_tokens()
    if budget and _spent_last_hour(entry.owner) >= budget:
        raise HTTPException(
            status_code=429,
            detail="Bạn đã dùng hết hạn mức xử lý của agent trong 1 giờ qua - thử lại sau ít phút.",
        )
    if not entry.turn_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="Phiên này đang xử lý một tin nhắn khác.")
    # Lượt đang XẾP HÀNG cũng là lượt đang chạy với trang vừa tải lại (hello báo turn_id), và nhận nút Dừng.
    entry.session.current_turn_id = turn_id
    entry.session.turn_pending = True

    def never_ran() -> None:
        try:
            entry.session.end_turn()
        finally:
            # Lỗi ở đâu cũng phải nhả khoá, không thì phiên kẹt 409 mãi.
            entry.turn_lock.release()

    try:
        work = _TURN_POOL.submit(_run_turn, session_id, entry, message, turn_id)
    except BaseException:
        never_ran()
        raise

    def release_if_never_ran(future) -> None:
        # Bị huỷ khi còn xếp hàng (request bị huỷ, server tắt): _run_turn không bao giờ
        # chạy nên không nhả khoá - nhả ở đây, không thì phiên kẹt 409 mãi.
        if future.cancelled():
            never_ran()

    work.add_done_callback(release_if_never_ran)
    return asyncio.wrap_future(work)


def _run_turn(session_id: str, entry: _Entry, message: str, turn_id: str | None = None) -> ChatResponse:
    """
    Chạy một lượt chat. ĐỒNG BỘ - gọi qua thread, không chạy thẳng trong event loop.

    Một lượt có thể gọi LLM hàng chục lần; chạy trong event loop thì mọi request
    khác (kể cả luồng SSE) đứng chờ tới khi xong. Chỉ gọi qua _start_turn: khi
    vào đây turn_lock ĐÃ được giữ, và được nhả khi lượt xong.
    """
    session = entry.session
    tokens_before = session.usage["total_tokens"]
    try:
        # Phiên chưa từng ghi: có document NGAY từ đầu lượt (xong rồi lượt mới chạy; không raise).
        _persist_before_first_turn(entry, session_id, message)
        start = session.events.last_seq
        reply = session.send(message, turn_id=turn_id)
        entry.turn_count += 1
    except HTTPException:
        raise
    except Exception as error:  # noqa: BLE001 - trả lỗi có cấu trúc cho frontend
        # Chi tiết đầy đủ chỉ vào log server; người dùng nhận bản đã lược.
        log_exception(logging.getLogger("agent.server"), "lượt chat lỗi")
        raise HTTPException(status_code=502, detail=describe_error(error))
    finally:
        _record_spend(entry.owner, session.usage["total_tokens"] - tokens_before)
        try:
            # Ghi khi VẪN giữ turn_lock: lượt sau chưa chen vào được, snapshot là trạng thái trọn vẹn cuối lượt. Lượt
            # lỗi cũng ghi (sự kiện trả lại hàng đợi, job đã tạo giữa chừng). _persist không raise.
            _persist(entry, session_id, "turn_end")
        finally:
            entry.turn_lock.release()

    happened = session.events.since(start)
    agents: list[str] = []
    for event in happened:
        if event["type"] == "agent_start" and event.get("agent") not in agents:
            agents.append(event["agent"])

    return ChatResponse(
        session_id=session_id,
        reply=reply,
        # Tool sub-agent thực sự gọi, để frontend hiện "đã làm gì". Bỏ các tool
        # ask_* của Manager - đã có trong `agents`.
        tools=[
            event["name"]
            for event in happened
            if event["type"] == "tool_call" and not str(event.get("name", "")).startswith("ask_")
        ],
        agents=agents,
        total_tokens=session.usage["total_tokens"],
        watching=session.watcher.active(),
        # Chụp seq TRƯỚC danh sách: thẻ tạo giữa hai lần đọc có trong danh sách, hoặc mới hơn mốc.
        pending_seq=session.events.last_seq,
        pending_actions=session.team.actions.pending(),
    )


# Phần dư ngoài nội dung file trong một request multipart: boundary, tên trường,
# data_name, access_token... 64 KB là thừa thãi, chỉ để không chặn nhầm file
# dung đúng 20 MB.
_MULTIPART_OVERHEAD = 64 * 1024
_MAX_DATASET_NAME = 100
_MAX_UPLOAD_BODY = uploads.MAX_UPLOAD_BYTES + _MULTIPART_OVERHEAD


def _limit_body(receive, limit: int):
    """
    Bọc `receive` của ASGI để đếm byte NGAY KHI nhận từ socket.

    request.form() của Starlette ghi cả file xuống file tạm trước khi trả về,
    nên đếm byte sau đó là quá muộn: gửi không kèm Content-Length (chunked)
    vẫn ghi được file vài GB xuống đĩa. Ở đây vượt trần là dừng đọc luôn.
    """
    received = 0

    async def limited():
        nonlocal received
        message = await receive()
        if message["type"] == "http.request":
            received += len(message.get("body", b""))
            if received > limit:
                raise HTTPException(
                    status_code=413,
                    detail=f"File vượt giới hạn {uploads.MAX_UPLOAD_MB} MB.",
                )
        return message

    return limited


def _release_upload(entry: "_Entry") -> None:
    entry.uploads = max(0, entry.uploads - 1)


# Giới hạn số upload đang xử lý cùng lúc (form tới 20 MB, ghi tạm xuống đĩa); chỉ người đã xác thực mới chiếm slot.
_UPLOADS_IN_FLIGHT = asyncio.Semaphore(8)
# Hạn đọc xong body upload (tối đa 20 MB): kết nối gửi nhỏ giọt không giữ slot mãi.
UPLOAD_READ_SECONDS = 120


async def _read_and_store_upload(request: Request, owner: str, access_token: str) -> dict:
    request = Request(request.scope, _limit_body(request.receive, _MAX_UPLOAD_BODY))
    try:
        form = await asyncio.wait_for(request.form(max_files=1, max_fields=10), UPLOAD_READ_SECONDS)
    except asyncio.TimeoutError as error:
        raise HTTPException(status_code=408, detail="Tải tệp quá chậm, thử lại.") from error
    except HTTPException:
        raise
    except Exception as error:  # noqa: BLE001 - form hỏng thì báo 400, đừng để 500
        raise HTTPException(status_code=400, detail=f"Không đọc được form tải lên: {error}")

    try:
        return await _store_upload(form, owner, access_token)
    finally:
        # Starlette không tự đóng form của Request dựng lại ở trên: đóng để xoá
        # file tạm ngay, kể cả khi trả lỗi giữa chừng.
        await form.close()


async def _store_upload(form, owner: str, access_token: str) -> dict:
    """Phần sau khi đã đọc form (người gửi đã được xác thực bằng header): kiểm tra file, đưa vào kho dataset."""
    file = form.get("file")
    if not isinstance(file, UploadFile):
        raise HTTPException(status_code=400, detail="Thiếu trường 'file'.")

    data_type = str(form.get("data_type") or "classification").strip().lower()
    if data_type not in uploads.DATA_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"data_type phải là một trong: {', '.join(uploads.DATA_TYPES)}.",
        )

    # Đọc tối đa 20 MB + 1 byte: đủ để biết có vượt không mà không phải nạp cả
    # một file khổng lồ vào RAM.
    content = await file.read(uploads.MAX_UPLOAD_BYTES + 1)
    await file.close()

    check = await asyncio.to_thread(uploads.check_dataset_file, file.filename or "", content)
    if not check.ok:
        raise HTTPException(status_code=check.status_code, detail=check.error)

    data_name = str(form.get("data_name") or "").strip() or uploads.default_dataset_name(check.clean_name)
    data_name = data_name[:_MAX_DATASET_NAME]

    # session_id lạ / của người khác: 404 (không tạo phiên mới). Phiên được cầm tới khi xong (không bị đẩy khỏi RAM).
    requested = str(form.get("session_id") or "") or None
    async with _in_use(requested, owner, access_token, create=True) as (session_id, entry):
        return await _upload_into(session_id, entry, check, content, data_name, data_type)


async def _upload_into(session_id: str, entry: _Entry, check, content: bytes, data_name: str, data_type: str) -> dict:
    session = entry.session
    # Gọi HTTP đồng bộ (tới 120 giây) - chạy trong thread để không chặn event
    # loop, nếu không mọi request khác kể cả luồng SSE đều đứng chờ.
    loop = asyncio.get_running_loop()
    entry.uploads += 1
    # Bộ đếm giảm khi THREAD gửi file thật sự xong - client ngắt (coroutine bị huỷ) thì thread vẫn đang dùng
    # HTTP client của phiên, phiên phải còn "bận" tới lúc đó.
    work = _UPLOAD_POOL.submit(functools.partial(
        tools.upload_dataset_file,
        session.api,
        filename=check.clean_name,
        content=content,
        data_name=data_name,
        data_type=data_type,
        mime_type=check.mime_type,
    ))
    work.add_done_callback(lambda _: loop.call_soon_threadsafe(_release_upload, entry))
    result = await asyncio.wrap_future(work)
    if not result["ok"] and result.get("outcome_unknown"):
        raise HTTPException(status_code=502, detail=result.get("error"))
    if not result["ok"]:
        code = result.get("status_code") or 502
        # status 0 = không tới được backend. 401/403 giữ nguyên. Mọi lỗi khác
        # của backend ở đây đều là "không đọc được file" (backend trả 404 cho
        # trường hợp này, nghe rất khó hiểu với người dùng).
        status = 502 if code == 0 else code if code in (401, 403) else 422
        raise HTTPException(status_code=status, detail=result.get("error"))

    dataset = result["dataset"]
    # Nhật ký: phát lại hiện thẻ tải lên đúng chỗ. `data_type`, không phải `type`: `type` là loại sự kiện.
    session.events.emit(
        "dataset_uploaded", dataset_id=dataset["id"], name=dataset["name"], data_type=dataset["type"],
        filename=check.clean_name, size_bytes=len(content),
    )
    session.add_event(
        f"Người dùng vừa tải lên dataset '{dataset['name']}' (id: {dataset['id']}, "
        f"loại bài toán người dùng chọn khi tải lên: {dataset['type']}, file: {check.clean_name}). Dataset này "
        "đã nằm trong kho của họ. Dùng id này luôn nếu họ hỏi về nó, không cần "
        "liệt kê lại."
    )
    # shield: client ngắt giữa chừng thì việc ghi vẫn chạy nốt.
    await asyncio.shield(_off_loop(_persist_if_idle, entry, session_id, "upload"))

    return {
        "ok": True,
        "session_id": session_id,
        "dataset": {**dataset, "filename": check.clean_name, "size_bytes": len(content)},
    }
