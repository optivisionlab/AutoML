"""
Trạng thái và logic phiên của agent: phiên chat, hạn mức theo người dùng, xác định chủ phiên, lượt chat, upload.

Phiên nằm trong RAM của tiến trình backend - backend phải chạy MỘT tiến trình. router.py chỉ nhận request và
gọi vào đây (luôn qua `service.<tên>` để gán lại / monkeypatch ở đây là có hiệu lực ở router).
"""

# Standard libraries
import asyncio
import base64
import functools
import json
import logging
import re
import threading
import time
import uuid
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor

# Third party libraries
from dotenv import load_dotenv
from fastapi import HTTPException, Request
from starlette.datastructures import UploadFile

# Local modules
from src.config.settings import settings
from src.modules.agent import uploads
from src.modules.agent.clients.api_client import ApiError, HAutoMLClient
from src.modules.agent.engine import tools
from src.modules.agent.engine.agent_openai import describe_error, log_exception
from src.modules.agent.engine.chat import ChatSession
from src.modules.agent.jobs import watch_store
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

    def busy(self) -> bool:
        return self.turn_lock.locked() or self.uploads > 0


_sessions: dict[str, _Entry] = {}

# Trạng thái theo dõi job lưu qua restart (AGENT_STATE_DIR); None = chỉ trong RAM.
_WATCH_STORE = watch_store.default_store()


def _resume_orphaned_watches(session_id: str, session: ChatSession, owner: str) -> list[str]:
    """
    Theo dõi lại (trong phiên này) các job của `owner` đã lưu mà phiên theo dõi cũ không còn sống - server vừa
    restart, hoặc phiên cũ đã bị dọn. Job do một phiên khác CÒN sống theo dõi thì để nguyên phiên đó.
    """
    if _WATCH_STORE is None:
        return []
    try:
        records = [
            record for record in _WATCH_STORE.for_owner(owner)
            if record.get("session_id") == session_id or record.get("session_id") not in _sessions
        ]
        return session.watcher.resume(records) if records else []
    except Exception:  # noqa: BLE001 - khôi phục hỏng không được chặn người dùng chat
        log_exception(logging.getLogger("agent.server"), "khôi phục theo dõi job cho %s lỗi", owner)
        return []


def _sweep() -> None:
    """Dọn phiên hết hạn. Gọi trước mỗi request, đủ cho quy mô hiện tại."""
    now = time.time()
    # Phiên đang chạy một lượt chat thì không bao giờ dọn: close() giữa chừng
    # làm đứt mọi lời gọi backend của lượt đó.
    busy = {key for key, entry in _sessions.items() if entry.busy()}
    dead = [
        key
        for key, entry in _sessions.items()
        if key not in busy and now - entry.touched > (
            WATCHING_TTL_SECONDS if entry.session.watcher.active() else SESSION_TTL_SECONDS
        )
    ]

    # Quá nhiều phiên thì bỏ những phiên RẢNH cũ nhất, chặn rò rỉ bộ nhớ. Phiên đang theo dõi job
    # KHÔNG bao giờ bị dọn để nhường chỗ (watcher chết, lời hứa tự kích hoạt mất, người dùng không
    # được báo) - hết chỗ thì phiên MỚI bị từ chối (_get_session trả 503).
    if len(_sessions) - len(dead) > MAX_SESSIONS:
        alive = sorted(
            (k for k in _sessions if k not in dead and k not in busy and not _sessions[k].session.watcher.active()),
            key=lambda k: _sessions[k].touched,
        )
        dead.extend(alive[: max(0, len(_sessions) - len(dead) - MAX_SESSIONS)])

    for key in dead:
        _sessions.pop(key).session.close()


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
    _owner_cache.put(access_token, owner, now + _OWNER_CACHE_SECONDS)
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
    """Phiên của đúng người này. Phiên của người khác coi như không tồn tại."""
    entry = _sessions.get(session_id) if session_id else None
    if entry is None or entry.owner != owner:
        return None
    return entry


def _make_room_for(owner: str) -> None:
    """
    Trước khi tạo phiên MỚI: mỗi người dùng tối đa MAX_SESSIONS_PER_OWNER phiên - vượt thì dọn phiên
    rảnh, không theo dõi job, cũ nhất của CHÍNH người đó. Không dọn được (mọi phiên đều bận / đang theo
    dõi job) thì 429; cả server hết chỗ thì 503. Không bao giờ dọn phiên của người khác để nhường chỗ.
    """
    mine = [key for key, entry in _sessions.items() if entry.owner == owner]
    if len(mine) >= MAX_SESSIONS_PER_OWNER:
        idle = sorted(
            (k for k in mine if not _sessions[k].busy() and not _sessions[k].session.watcher.active()),
            key=lambda k: _sessions[k].touched,
        )
        for key in idle[: len(mine) - MAX_SESSIONS_PER_OWNER + 1]:
            _sessions.pop(key).session.close()
        if sum(1 for entry in _sessions.values() if entry.owner == owner) >= MAX_SESSIONS_PER_OWNER:
            raise HTTPException(
                status_code=429,
                detail="Bạn đang có quá nhiều phiên chat đang chạy / theo dõi job. Dùng lại phiên hiện có hoặc thử lại sau.",
            )
    if len(_sessions) >= MAX_SESSIONS:
        raise HTTPException(status_code=503, detail="Agent đang quá tải, thử lại sau ít phút.")


def _get_session(session_id: str | None, access_token: str, owner: str) -> tuple[str, ChatSession]:
    """
    Lấy phiên cũ nếu nó thuộc về `owner`, không thì tạo phiên mới.

    Gửi session_id của người khác kèm token của mình KHÔNG lấy được phiên đó:
    nhận về một phiên mới tinh, không thấy lịch sử của họ.
    """
    _sweep()

    entry = _find_entry(session_id, owner)
    if entry is not None:
        entry.touched = time.time()
        # Token được làm mới phía frontend sau mỗi 15 phút.
        _refresh_token(entry.session, access_token)
        _resume_orphaned_watches(session_id, entry.session, owner)
        return session_id, entry.session

    _make_room_for(owner)

    # auto_login=False là bắt buộc ở đây: frontend phải gửi token của người dùng
    # đã đăng nhập. Nếu cho phép tự đăng nhập bằng AGENT_USER trong .env thì một
    # người CHƯA đăng nhập sẽ thao tác dưới danh nghĩa tài khoản đó.
    session = ChatSession(verbose=False, access_token=access_token, auto_login=False)

    new_id = uuid.uuid4().hex
    session.trace_session_id = new_id
    if _WATCH_STORE is not None:
        session.watcher.attach_store(_WATCH_STORE, owner, new_id)
    _sessions[new_id] = _Entry(session, owner)
    _resume_orphaned_watches(new_id, session, owner)
    return new_id, session


async def shutdown_agent() -> None:
    """Gọi trong lifespan của backend (src/main.py) khi tắt."""
    # Tắt server: dừng mọi lượt và watcher có trật tự. Bản ghi theo dõi đã lưu (nếu bật AGENT_STATE_DIR) được giữ
    # để lần khởi động sau theo dõi lại khi chủ phiên quay lại.
    for entry in list(_sessions.values()):
        try:
            entry.session.request_cancel()
            entry.session.watcher.stop()
        except Exception:  # noqa: BLE001
            log_exception(logging.getLogger("agent.server"), "dừng phiên khi tắt server lỗi")
    _TURN_POOL.shutdown(wait=False, cancel_futures=True)
    _UPLOAD_POOL.shutdown(wait=False, cancel_futures=True)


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
    busy = [e for e in _sessions.values() if e.turn_lock.locked()]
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
        start = session.events.last_seq
        reply = session.send(message, turn_id=turn_id)
    except HTTPException:
        raise
    except Exception as error:  # noqa: BLE001 - trả lỗi có cấu trúc cho frontend
        # Chi tiết đầy đủ chỉ vào log server; người dùng nhận bản đã lược.
        log_exception(logging.getLogger("agent.server"), "lượt chat lỗi")
        raise HTTPException(status_code=502, detail=describe_error(error))
    finally:
        _record_spend(entry.owner, session.usage["total_tokens"] - tokens_before)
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

    session_id, session = _get_session(str(form.get("session_id") or "") or None, access_token, owner)

    # Gọi HTTP đồng bộ (tới 120 giây) - chạy trong thread để không chặn event
    # loop, nếu không mọi request khác kể cả luồng SSE đều đứng chờ.
    entry = _sessions[session_id]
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
    session.add_event(
        f"Người dùng vừa tải lên dataset '{dataset['name']}' (id: {dataset['id']}, "
        f"loại bài toán người dùng chọn khi tải lên: {dataset['type']}, file: {check.clean_name}). Dataset này "
        "đã nằm trong kho của họ. Dùng id này luôn nếu họ hỏi về nó, không cần "
        "liệt kê lại."
    )

    return {
        "ok": True,
        "session_id": session_id,
        "dataset": {**dataset, "filename": check.clean_name, "size_bytes": len(content)},
    }
