"""
Lưu trạng thái theo dõi job (watch) vào MongoDB (`tbl_AgentWatch`, repository.WatchRepository) để sống qua lần
restart / deploy của backend.

Watcher chạy trong RAM: restart là mất job đang theo dõi, lời hứa tự kích hoạt và mọi việc phải báo người dùng.
Mỗi bản ghi là một (owner, job_id) cùng phiên đã tạo nó và các tham số để theo dõi lại; bản ghi bị xoá khi job có
kết quả cuối. Khi chủ phiên quay lại, server theo dõi lại job trong đúng phiên sở hữu (service._resume_owner_watches).

Cùng chế độ với lưu phiên: AGENT_SESSION_STORE=memory (CLI, test) thì tắt (chỉ RAM), mặc định là MongoDB.
"""
import logging
import threading

# Local modules
from src.config.settings import settings
from src.modules.agent.repository import RECORD_TTL_SECONDS, WATCHES, WatchRepository, get_db

_log = logging.getLogger("agent.watch_store")


class LazyWatchRepository(WatchRepository):
    """
    WatchRepository không kết nối MongoDB lúc dựng: mỗi lệnh lấy collection qua get_db() (client dùng chung, tạo ở lần
    dùng đầu). Lần dùng đầu tiên dọn bản ghi quá RECORD_TTL_SECONDS một lần (không dọn lúc dựng: dựng lúc import).

    `circuit`: hook circuit breaker dùng chung với lưu phiên (service._StoreCircuit: check / failed / answered). Circuit
    đang mở thì không gọi MongoDB: save / remove bỏ qua ngay, log và trả False (watcher giữ lệnh đó để ghi lại sau,
    không chờ 2 giây mỗi lần); MongoDB mất kết nối / hết thời gian giữa lệnh cũng vậy (mở circuit, trả False).
    for_owner / purge raise lỗi của check() để người gọi biết là không đọc được. Lỗi khác của MongoDB được báo cho
    circuit rồi raise lại (watcher thử lại có giới hạn rồi bỏ lệnh, service log).
    """

    def __init__(self, circuit=None) -> None:  # noqa: D107 - không gọi super(): chưa có db
        self._circuit = circuit
        self._purge_lock = threading.Lock()
        self._purged = False

    @property
    def _coll(self):
        return get_db()[WATCHES]

    def save(self, owner: str, job_id: str, session_id: str, record: dict) -> bool:
        """True: đã ghi; False: bỏ qua vì circuit đang mở (người gọi ghi lại sau)."""
        if self._open("save", owner, job_id):
            return False
        return self._write("save", owner, job_id, super().save, owner, job_id, session_id, record)

    def remove(self, owner: str, job_id: str) -> bool:
        """True: đã xoá (hoặc không có gì để xoá); False: bỏ qua vì circuit đang mở."""
        if self._open("remove", owner, job_id):
            return False
        return self._write("remove", owner, job_id, super().remove, owner, job_id)

    def for_owner(self, owner: str) -> list[dict]:
        self._check()
        return self._run(super().for_owner, owner)

    def purge(self, older_than_seconds: float = RECORD_TTL_SECONDS) -> int:
        self._check()
        return self._run(super().purge, older_than_seconds)

    def _check(self) -> None:
        """Raise (StoreUnavailable của service) khi circuit đang mở."""
        if self._circuit is not None:
            self._circuit.check()

    def _open(self, op: str, owner: str, job_id: str) -> bool:
        """Circuit đang mở: log rồi trả True (người gọi bỏ qua lệnh ghi)."""
        try:
            self._check()
        except Exception:  # noqa: BLE001 - check() chỉ raise khi circuit mở
            _log.warning(
                "watch_store_error op=%s owner=%s job=%s: chưa ghi - MongoDB tạm thời không phản hồi (circuit open), "
                "sẽ ghi lại", op, owner, job_id,
            )
            return True
        return False

    def _write(self, op: str, owner: str, job_id: str, call, *args) -> bool:
        """Như _run cho save / remove: MongoDB mất kết nối / hết thời gian thì mở circuit và trả False (ghi lại sau)."""
        try:
            self._purge_once()
            call(*args)
        except Exception as error:
            if self._circuit is not None and self._circuit.failed(error):
                _log.warning(
                    "watch_store_error op=%s owner=%s job=%s: chưa ghi - MongoDB không phản hồi (%s), sẽ ghi lại",
                    op, owner, job_id, error,
                )
                return False
            raise
        if self._circuit is not None:
            self._circuit.answered()
        return True

    def _run(self, call, *args):
        try:
            self._purge_once()
            result = call(*args)
        except Exception as error:
            if self._circuit is not None:
                self._circuit.failed(error)
            raise
        if self._circuit is not None:
            self._circuit.answered()
        return result

    def _purge_once(self) -> None:
        """Dọn bản ghi quá hạn ở lần dùng đầu (lỗi thì lần dùng sau thử lại). Luôn chạy ngoài event loop như mọi lệnh."""
        if self._purged:
            return
        with self._purge_lock:
            if self._purged:
                return
            removed = WatchRepository.purge(self)
            self._purged = True
        if removed:
            _log.info("watch_store_purged: bỏ %d bản ghi theo dõi job quá %d ngày", removed, RECORD_TTL_SECONDS // 86400)


def default_store(circuit=None) -> WatchRepository | None:
    """
    WatchRepository (MongoDB, lazy - xem LazyWatchRepository), hoặc None khi AGENT_SESSION_STORE=memory (chỉ RAM).
    Không kết nối MongoDB ở đây: service gọi hàm này lúc import.
    """
    if (settings.AGENT.SESSION_STORE or "mongo").strip().lower() == "memory":
        return None
    return LazyWatchRepository(circuit)
