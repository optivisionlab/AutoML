"""
Nhật ký hiển thị của một phiên chat (MongoDB `tbl_AgentEvent`, chỉ ghi thêm): đủ để frontend phát lại một cuộc trò
chuyện cũ đúng như lúc chat trực tiếp (spec session_history_design.md §5.2).

- `project_event`: chỉ giữ các loại sự kiện trong ALLOWED, mỗi loại đúng các trường frontend đọc khi hiển thị
  (lib/eventAdapter.ts, lib/actions.ts, lib/orphanTurns.ts, hooks/useAgentSession.ts). KHÔNG lưu: `llm_call`, token
  của thẻ xác nhận, khoá không phải ID trong `arguments` của tool (có thể chứa dữ liệu người dùng).
- `EventLogWriter`: listener của EventBus. Lượt chat, watcher, request chỉ đưa sự kiện vào hàng đợi của phiên (không
  I/O); MỘT thread nền dùng chung cho mọi phiên ("agent-event-log") ghi theo lô mỗi FLUSH_SECONDS hoặc khi đủ
  BATCH_EVENTS sự kiện, và tự thoát khi không còn phiên nào. `flush()` ghi đồng bộ (service gọi trước khi ghi snapshot
  để snapshot không "đi trước" nhật ký). `shutdown()` (tắt server) đóng mọi writer và dừng hẳn thread ghi.
- MongoDB lỗi: log `event_log_error`, sự kiện ở lại hàng đợi để ghi lại (ghi trùng seq bị bỏ qua - unique
  (session_id, seq)); không bao giờ raise ra lượt chat. Circuit breaker do service truyền vào (`circuit`) là CHUNG với
  việc lưu phiên: đang mở thì bỏ qua ngay, không chờ MongoDB.
"""

# Standard libraries
import itertools
import json
import logging
import threading
import time
from collections import deque

# Local modules
from src.modules.agent.engine.agent_openai import log_exception


_log = logging.getLogger("agent.server")

# Ghi theo lô: mỗi FLUSH_SECONDS, hoặc ngay khi hàng đợi của phiên có BATCH_EVENTS sự kiện (spec §5.2).
FLUSH_SECONDS = 1.0
BATCH_EVENTS = 50
# Trần hàng đợi mỗi phiên (MongoDB chết lâu): đầy thì bỏ sự kiện CŨ NHẤT, log `event_log_dropped`.
MAX_QUEUE = 5000
# Số sự kiện tối đa mỗi lệnh insert_many.
_INSERT_CHUNK = 500
# Lỗi KHÔNG phải mất kết nối (dữ liệu không ghi được) lặp lại chừng này lần với cùng lô đầu hàng đợi thì bỏ lô đó: ghi
# lại mãi không bao giờ được, và nó chặn mọi sự kiện sau.
_MAX_ATTEMPTS = 3
# Giá trị khoá ID trong `arguments` dài hơn chừng này không phải ID: không lưu.
_MAX_ID_CHARS = 200

ID_ARGUMENT_KEYS = frozenset({"dataset_id", "job_id", "config_id", "connection_id", "action_id"})

# Trường luôn giữ (nếu sự kiện có).
_BASE = frozenset({"seq", "type", "time", "agent", "turn_id"})
# applyJobEvent đọc các trường này ở MỌI sự kiện job (ngoài model_activation không có thì thôi).
_JOB = frozenset({"job_id", "dataset_id", "problem_type", "auto_activate", "auto_activate_constraints"})

# Loại sự kiện -> trường được giữ (đã gồm _BASE). Loại không có ở đây không được lưu.
ALLOWED: dict[str, frozenset[str]] = {kind: _BASE | fields for kind, fields in {
    # Lượt chat
    "turn_start": {"message"},
    "turn_done": {"reply", "agents"},
    "turn_failed": {"error"},
    "turn_cancelled": {"error"},
    "turn_budget_exceeded": {"error"},
    # Timeline của lượt (applyTurnEvent)
    "agent_start": {"task"},
    "agent_done": {"ok", "error", "missing"},
    "tool_start": {"name", "arguments"},
    "tool_call": {"name", "arguments", "ok", "error"},
    "config_checked": {"ok", "errors", "warnings", "config_id", "config"},
    "id_corrected": set(),
    "dataset_imported": set(),
    # Thẻ mở màn hình cạnh khung chat (offer_workspace)
    "workspace_offered": {"view", "job_id", "dataset", "dataset_id"},
    # Thẻ xác nhận (applyActionEvent / parseAction) - KHÔNG có token
    "action_pending": {"action_id", "kind", "summary", "offers", "expires_at"},
    "action_resolved": {"action_id", "kind", "status", "result", "error"},
    # Job (applyJobEvent)
    "job_started": _JOB | {"config_id", "config", "dataset"},
    "job_watch": _JOB,
    "job_status": _JOB | {"status", "elapsed"},
    "job_done": _JOB | {
        "dataset", "metric_sort", "best_model", "best_score", "best_model_scores", "leaderboard", "models_scored",
        "verification", "score_source", "activation", "summary_error",
    },
    "job_failed": _JOB | {"cancelled", "dataset", "error"},
    "job_watch_timeout": _JOB | {"error", "auto_activate_skipped"},
    "job_watch_warning": _JOB | {"error"},
    "job_watch_resumed": _JOB,
    "auto_activate_changed": _JOB | {"enabled"},
    "model_activation": _JOB | {"activated"},
    # Upload (/upload thành công) và các mốc của phiên
    "dataset_uploaded": {"dataset_id", "name", "data_type", "filename", "size_bytes"},
    "session_reset": set(),
    "session_restored_partial": set(),
}.items()}


def _id_arguments(arguments) -> dict:
    """Chỉ các khoá ID (applyTurnEvent đọc arguments.dataset_id để dựng thẻ config và dataset đang làm việc)."""
    if not isinstance(arguments, dict):
        return {}
    return {
        key: value for key, value in arguments.items()
        if key in ID_ARGUMENT_KEYS and isinstance(value, (str, int, float))
        and not (isinstance(value, str) and len(value) > _MAX_ID_CHARS)
    }


def project_event(event: dict) -> dict | None:
    """
    Bản lưu của một sự kiện EventBus: None nếu loại này không được lưu (vd llm_call); không thì chỉ còn các trường
    trong ALLOWED (luôn gồm seq, type, time, agent, turn_id nếu có), `arguments` của tool chỉ còn khoá ID, dạng thuần
    JSON (lưu được vào MongoDB).
    """
    fields = ALLOWED.get(event.get("type"))
    if fields is None:
        return None
    kept = {key: value for key, value in event.items() if key in fields}
    if "arguments" in kept:
        kept["arguments"] = _id_arguments(kept["arguments"])
    return json.loads(json.dumps(kept, ensure_ascii=False, default=str))


def turn_pairs(events) -> list[tuple[str, str]]:
    """
    (câu người dùng, câu trả lời) của các lượt đã xong, theo thứ tự - từ turn_start.message / turn_done.reply của
    nhật ký (dự phòng khi snapshot phiên hỏng, spec §7.3). Như lịch sử thật của Manager: lượt lỗi / dở dang không có;
    `session_reset` xoá mọi lượt trước nó (agent đã quên chúng).
    """
    pairs: list[tuple[str, str]] = []
    open_turn = None
    for event in events:
        kind = event.get("type")
        if kind == "turn_start":
            open_turn = (event.get("turn_id"), str(event.get("message") or "").strip())
        elif kind in ("turn_done", "turn_failed") and open_turn and event.get("turn_id") == open_turn[0]:
            if kind == "turn_done" and open_turn[1]:
                pairs.append((open_turn[1], str(event.get("reply") or "")))
            open_turn = None
        elif kind == "session_reset":
            pairs, open_turn = [], None
    return pairs


def _seq(event: dict) -> int:
    return event["seq"]


class EventLogWriter:
    """
    Ghi nhật ký của MỘT phiên. Listener của EventBus (`bus.subscribe(writer)`): chỉ lọc rồi đưa vào hàng đợi, thread
    nền ghi. Mọi phương thức không raise.

    Args:
        repo: EventRepository (append / extend_expiry).
        expires_at_fn: () -> datetime, `expires_at` gắn cho sự kiện lúc ghi (= hạn của phiên).
        circuit: hook circuit breaker MongoDB dùng chung với lưu phiên: `check()` raise khi đang mở, `failed(error)`
            trả True nếu là lỗi mất kết nối (circuit vừa mở), `answered()` khi MongoDB trả lời. None = không có.
    """

    def __init__(self, repo, session_id: str, owner: str, expires_at_fn, circuit=None) -> None:
        self._repo = repo
        self.session_id = session_id
        self._owner = owner
        self._expires_at_fn = expires_at_fn
        self._circuit = circuit
        self._lock = threading.Lock()       # hàng đợi và cờ trạng thái - giữ rất ngắn, không I/O
        self._io_lock = threading.Lock()    # mỗi lúc một lệnh MongoDB của writer này (thread nền / flush / close)
        self._events: deque[dict] = deque()
        self._since = 0.0                   # time.monotonic() lúc hàng đợi có sự kiện đầu: đến hạn sau FLUSH_SECONDS
        self._extend = None                 # expires_at chờ gia hạn nhật ký (lệnh mới thay lệnh cũ)
        self._retry_at = 0.0                # ghi lỗi / circuit mở: thread nền thử lại từ mốc này
        self._attempts = 0                  # lần lỗi liên tiếp (không phải mất kết nối) của lô đầu hàng đợi
        self._failing = False               # đang trong một đợt lỗi: chỉ log lần đầu
        self._dropped = 0                   # sự kiện bị bỏ vì hàng đợi đầy, từ lần ghi được gần nhất
        self._closed = False                # gán TRƯỚC add(): thread nền đọc nó ngay khi writer vào danh sách
        if not _FLUSHER.add(self):
            # Server đang tắt (shutdown() đã chạy - vd phiên còn đang nạp dở): writer đóng ngay, không ghi gì.
            self._closed = True

    # ------------------------------------------------------------------ dùng từ bên ngoài

    def __call__(self, event: dict) -> None:
        """Listener của EventBus (chạy trên thread phát sự kiện - lượt chat, watcher, event loop): không I/O."""
        try:
            projected = project_event(event)
        except Exception:  # noqa: BLE001 - sự kiện lạ không được làm hỏng nơi phát
            log_exception(_log, "event_log_error session=%s: bỏ sự kiện không đọc được", self.session_id)
            return
        if projected is None:
            return
        with self._lock:
            if self._closed:
                return
            overflow = len(self._events) >= MAX_QUEUE
            if overflow:
                self._events.popleft()
                self._dropped += 1
            if not self._events:
                self._since = time.monotonic()
            self._events.append(projected)
            size = len(self._events)
            first_drop = overflow and self._dropped == 1
        if first_drop:
            _log.warning(
                "event_log_dropped session=%s: hàng đợi nhật ký đầy (%d sự kiện, MongoDB không ghi được) - bỏ sự kiện "
                "cũ nhất", self.session_id, MAX_QUEUE,
            )
        if size == 1 or size == BATCH_EVENTS:
            _FLUSHER.wake()

    def flush(self) -> None:
        """
        Ghi đồng bộ mọi sự kiện đang chờ. Circuit MongoDB mở thì bỏ qua ngay (sự kiện ở lại hàng đợi). Lệnh gia hạn
        KHÔNG chạy ở đây (chỉ trên thread nền): flush được gọi từ lượt chat.
        """
        try:
            self._write_events()
        except Exception:  # noqa: BLE001
            log_exception(_log, "event_log_error session=%s", self.session_id)

    def extend_expiry(self, expires_at) -> None:
        """Gia hạn `expires_at` của mọi sự kiện đã lưu của phiên: đưa vào hàng đợi, chạy trên thread ghi nền."""
        with self._lock:
            if self._closed:
                return
            self._extend = expires_at
        _FLUSHER.wake()

    def close(self) -> None:
        """Phiên bị đóng: ghi nốt những gì đang chờ (cả lệnh gia hạn), rồi thôi nhận sự kiện và rời thread nền."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
        try:
            self._write_events()
            self._run_extend()
        except Exception:  # noqa: BLE001
            log_exception(_log, "event_log_error session=%s", self.session_id)
        finally:
            _FLUSHER.discard(self)
            with self._lock:
                lost = len(self._events)
                self._events.clear()
                self._extend = None
            if lost:
                # MongoDB không ghi được (circuit mở / lỗi) lúc đóng phiên: không còn ai ghi lại.
                _log.warning("event_log_dropped session=%s: phiên đóng khi còn %d sự kiện chưa ghi được", self.session_id, lost)

    # ------------------------------------------------------------------ thread nền

    def _due_in(self, now: float) -> float | None:
        """Còn bao lâu tới lần ghi kế tiếp (0 = ngay); None = không có gì để ghi."""
        with self._lock:
            if self._closed or (not self._events and self._extend is None):
                return None     # đã đóng: close() tự ghi nốt
            if now < self._retry_at:
                return self._retry_at - now
            if self._extend is not None or len(self._events) >= BATCH_EVENTS:
                return 0.0
            return max(0.0, self._since + FLUSH_SECONDS - now)

    def _background_flush(self) -> None:
        with self._lock:
            if self._closed:
                return
        self._write_events()
        self._run_extend()

    def _back_off(self) -> None:
        with self._lock:
            self._retry_at = time.monotonic() + FLUSH_SECONDS

    # ------------------------------------------------------------------ ghi MongoDB

    def _circuit_closed(self) -> bool:
        if self._circuit is None:
            return True
        try:
            self._circuit.check()
        except Exception:  # noqa: BLE001 - circuit đang mở: giữ nguyên hàng đợi, thử lại sau
            self._back_off()
            return False
        return True

    def _write_events(self) -> None:
        """Ghi hàng đợi theo thứ tự, từng lô; lô ghi được mới rời hàng đợi."""
        with self._io_lock:
            with self._lock:
                if not self._events:
                    return
            if not self._circuit_closed():
                return
            while True:
                with self._lock:
                    batch = list(itertools.islice(self._events, _INSERT_CHUNK))
                if not batch:
                    return
                try:
                    self._repo.append(self.session_id, self._owner, sorted(batch, key=_seq), self._expires_at_fn())
                except Exception as error:  # noqa: BLE001 - MongoDB lỗi không được lan ra lượt chat
                    self._insert_failed(error, batch)
                    return
                if self._circuit is not None:
                    self._circuit.answered()
                with self._lock:
                    self._remove(batch)
                    self._since = time.monotonic()
                    self._attempts = 0
                    self._failing = False
                    dropped, self._dropped = self._dropped, 0
                if dropped:
                    _log.warning("event_log_dropped session=%s: đã bỏ %d sự kiện vì hàng đợi đầy", self.session_id, dropped)

    def _remove(self, batch: list[dict]) -> None:
        """Bỏ khỏi đầu hàng đợi các sự kiện vừa ghi (gọi khi giữ _lock; hàng đợi đầy có thể đã bỏ bớt đầu lô)."""
        written = {event["seq"] for event in batch}
        while self._events and self._events[0]["seq"] in written:
            self._events.popleft()

    def _insert_failed(self, error: Exception, batch: list[dict]) -> None:
        """Gọi trong khối except: lỗi mất kết nối thì giữ lô để ghi lại; lỗi dữ liệu lặp lại thì bỏ lô."""
        outage = bool(self._circuit.failed(error)) if self._circuit is not None else False
        with self._lock:
            self._retry_at = time.monotonic() + FLUSH_SECONDS
            if not outage:
                self._attempts += 1
            give_up = self._attempts >= _MAX_ATTEMPTS
            if give_up:
                self._remove(batch)
                self._attempts = 0
            first = not self._failing
            self._failing = True
        if give_up:
            log_exception(
                _log, "event_log_dropped session=%s: ghi %d sự kiện lỗi %d lần liền - bỏ lô này",
                self.session_id, len(batch), _MAX_ATTEMPTS,
            )
        elif first:
            log_exception(_log, "event_log_error session=%s: sự kiện ở lại hàng đợi, sẽ ghi lại", self.session_id)

    def _run_extend(self) -> None:
        with self._lock:
            expires_at = self._extend
        if expires_at is None:
            return
        with self._io_lock:
            if not self._circuit_closed():
                return
            try:
                self._repo.extend_expiry(self.session_id, expires_at)
            except Exception as error:  # noqa: BLE001
                outage = bool(self._circuit.failed(error)) if self._circuit is not None else False
                with self._lock:
                    self._retry_at = time.monotonic() + FLUSH_SECONDS
                    if not outage and self._extend is expires_at:
                        # Lỗi không phải mất kết nối: thử lại không giúp gì; lần ghi phiên của ngày sau gia hạn lại.
                        self._extend = None
                log_exception(_log, "event_log_error session=%s: gia hạn nhật ký lỗi", self.session_id)
                return
            if self._circuit is not None:
                self._circuit.answered()
            with self._lock:
                if self._extend is expires_at:
                    self._extend = None


class _Flusher:
    """
    MỘT thread nền cho mọi writer: ngủ tới khi có writer đến hạn (FLUSH_SECONDS sau sự kiện đầu hàng đợi, đủ
    BATCH_EVENTS, có lệnh gia hạn), ghi, rồi ngủ tiếp. Không còn writer nào thì thread thoát; writer mới thì dựng lại.
    stop() (tắt server) thì dừng hẳn: không nhận writer mới nữa.
    """

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._writers: set[EventLogWriter] = set()
        self._thread: threading.Thread | None = None
        self._stopped = False

    def add(self, writer: EventLogWriter) -> bool:
        """False nếu đã stop(): writer không được ghi gì."""
        with self._cond:
            if self._stopped:
                return False
            self._writers.add(writer)
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name="agent-event-log", daemon=True)
                self._thread.start()
            self._cond.notify_all()
            return True

    def discard(self, writer: EventLogWriter) -> None:
        with self._cond:
            self._writers.discard(writer)
            self._cond.notify_all()

    def wake(self) -> None:
        with self._cond:
            self._cond.notify_all()

    def stop(self, timeout: float) -> None:
        """Đóng mọi writer (mỗi writer ghi nốt những gì ghi được) rồi chờ thread nền thoát (tối đa `timeout` giây)."""
        with self._cond:
            self._stopped = True
            writers = list(self._writers)
            thread = self._thread
        for writer in writers:
            writer.close()      # không raise; tự rời _writers
        with self._cond:
            self._cond.notify_all()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout)

    def _run(self) -> None:
        while True:
            with self._cond:
                while True:
                    if not self._writers:
                        self._thread = None
                        return
                    now = time.monotonic()
                    due, wait = [], None
                    for writer in self._writers:
                        left = writer._due_in(now)
                        if left is None:
                            continue
                        if left <= 0:
                            due.append(writer)
                        else:
                            wait = left if wait is None else min(wait, left)
                    if due:
                        break
                    self._cond.wait(wait)
            for writer in due:
                try:
                    writer._background_flush()
                except Exception:  # noqa: BLE001 - thread nền không bao giờ chết
                    writer._back_off()
                    log_exception(_log, "event_log_error session=%s", writer.session_id)


_FLUSHER = _Flusher()


def shutdown(timeout: float = 5.0) -> None:
    """
    Tắt server (service.shutdown_agent, TRƯỚC close_client): đóng mọi writer - ghi nốt sự kiện đang chờ, circuit
    MongoDB mở thì bỏ qua ngay - và dừng hẳn thread ghi nền. Sau đó không lệnh ghi nào tới MongoDB nữa: sự kiện phát
    muộn (lượt bị huỷ lúc tắt) bị bỏ, writer mới (phiên đang nạp dở) đóng ngay - không dựng lại client đã đóng.
    """
    _FLUSHER.stop(timeout)
