"""
Theo dõi job huấn luyện - phần CHẠY BẰNG CODE của Operation Agent.

Train mất từ vài phút tới hàng giờ, nên không thể bắt LLM ngồi hỏi "xong chưa".
Sau khi start_training trả job_id, một thread nền hỏi get_job_info định kỳ tới
khi status ≠ 0 (mũi tên "theo dõi job" trong sơ đồ), rồi:

  1. Kiểm định kết quả so với ràng buộc trong R (vd "accuracy ≥ 0.9") - bằng
     code, không tốn token.
  2. Phát sự kiện ra frontend (SSE) và ghi vào phiên chat, để lượt chat kế tiếp
     Agent Manager biết job đã xong mà không phải hỏi lại backend.

Không gọi LLM. Lần hỏi thường chỉ đọc pipeline của MỘT job (GET /inference/jobs/{id}); danh sách job đầy đủ
(GET /inference/jobs, lật trang) chỉ đọc lúc đầu, khi pipeline báo kết thúc / không đọc được, và định kỳ
FULL_CHECK_EVERY lần một.
"""

# Standard libraries
import copy
import logging
import threading
import time

# Local modules
from src.config.settings import settings
from src.modules.agent.engine import tools
from src.modules.agent.clients import tracing
from src.modules.agent.engine.agent_openai import log_exception


_log = logging.getLogger("agent.watcher")

DEFAULT_POLL_SECONDS = 20
# Config không có timeout thì backend chạy tới khi mọi model xong, không giới
# hạn. Watcher vẫn phải có hạn để thread không sống mãi.
_BACKEND_DEFAULT_MAX_TIME = 4 * 60 * 60
# Ngoài max_time (backend chỉ tính thời gian chờ các task model), job còn đọc dữ liệu, tiền xử lý và gộp kết quả.
_GRACE_SECONDS = 15 * 60
# Hạn tuyệt đối của việc theo dõi một job, khớp WATCHING_TTL_SECONDS của server: job nằm "queued" mãi (gửi Kafka
# hỏng) thì thread vẫn phải dừng.
_MAX_WATCH_SECONDS = 26 * 60 * 60
# Lần hỏi thường chỉ đọc pipeline của job (rẻ). Danh sách job đầy đủ đọc lại mỗi bấy nhiêu lần (~2 phút với nhịp 20 s):
# huỷ job (POST /inference/jobs/{id}/cancel) chỉ đổi status trong bản ghi job, KHÔNG đổi pipeline.status - không có
# lần kiểm này thì job bị huỷ trông như vẫn chạy tới hết hạn.
FULL_CHECK_EVERY = 6
# Job nằm "queued" quá lâu (worker / Kafka hỏng) thì thôi theo dõi, không gia hạn tới trần 26 giờ.
MAX_QUEUED_SECONDS = 2 * 60 * 60
# Token người dùng (15 phút) hết hạn khi họ rời trang: hỏi tiếp chỉ ra 401. Quá chừng này thì TẠM DỪNG (giữ lời
# hứa tự kích hoạt) và theo dõi lại khi có token mới; trong lúc chờ thì giãn nhịp hỏi tới MAX_BACKOFF_SECONDS.
AUTH_LOST_AFTER_SECONDS = 15 * 60
MAX_BACKOFF_SECONDS = 300
# Ghi tbl_AgentWatch lỗi vì chính bản ghi (không phải mất kết nối / circuit mở - những lỗi đó store trả False và lệnh
# được ghi lại mãi): thử lại tối đa chừng này lần rồi bỏ lệnh, không để một bản ghi hỏng chặn các lệnh khác, giữ phiên
# trong RAM và ghi log lỗi mãi.
MAX_STORE_WRITE_FAILURES = 5
_TIMEOUT_ERRORS = {
    "deadline": "Quá thời gian chờ mà job chưa kết thúc. Hỏi lại sau để xem trạng thái.",
    "queued": (
        "Job nằm trong hàng đợi quá 2 giờ mà chưa chạy (worker hoặc Kafka có thể đang hỏng). "
        "Kiểm tra lại sau hoặc huỷ và tạo lại job."
    ),
    "auth_lost": (
        "Mất phiên đăng nhập nên chưa theo dõi tiếp được. Job có thể đã xong; mở lại trang để cập nhật kết quả."
    ),
}

# Metric "càng nhỏ càng tốt" (một nguồn duy nhất: tools).
LOWER_IS_BETTER = tools.LOWER_IS_BETTER

_OPS = {
    ">=": lambda score, value: score >= value,
    ">": lambda score, value: score > value,
    "<=": lambda score, value: score <= value,
    "<": lambda score, value: score < value,
}


def poll_seconds() -> float:
    raw = (settings.AGENT.JOB_POLL_SECONDS or "").strip()
    try:
        return max(2.0, float(raw)) if raw else DEFAULT_POLL_SECONDS
    except ValueError:
        return DEFAULT_POLL_SECONDS


def job_score(job: dict, metric: str) -> float | None:
    """
    Điểm của model tốt nhất theo một metric.

    best_score chỉ là điểm theo metric_sort. Metric khác phải tìm trong
    orther_model_scores (tên trường backend viết sai chính tả, giữ nguyên).
    """
    metric = (metric or "").strip().lower()
    config = job.get("config") or {}
    if metric == (config.get("metric_sort") or "").strip().lower():
        score = job.get("best_score")
        return float(score) if isinstance(score, (int, float)) else None

    for entry in job.get("orther_model_scores") or []:
        if entry.get("model_name") == job.get("best_model"):
            score = (entry.get("scores") or {}).get(metric)
            return float(score) if isinstance(score, (int, float)) else None
    return None


def verify_result(job: dict, requirements: dict | None) -> dict:
    """
    Kiểm định kết quả job theo ràng buộc người dùng đặt ra trong R.problem.constraints.

    Returns:
        {"passed": True | False | None, "checks": [...]}. None nghĩa là không có
        ràng buộc nào kiểm được - KHÔNG phải trượt.
    """
    constraints = ((requirements or {}).get("problem") or {}).get("constraints") or []
    checks = []

    for constraint in constraints:
        metric = constraint.get("metric")
        op = constraint.get("op")
        value = constraint.get("value")
        score = job_score(job, metric)

        check = {"metric": metric, "op": op, "value": value, "score": score}
        if score is None or op not in _OPS or not isinstance(value, (int, float)):
            check["passed"] = None
            check["note"] = "Job không có điểm cho metric này."
        else:
            check["passed"] = _OPS[op](score, value)
        checks.append(check)

    # False nếu có ràng buộc trượt; True chỉ khi MỌI ràng buộc đạt; còn lại (có ràng buộc không
    # kiểm được) là None - "chưa kiểm đủ", không phải "đạt hết".
    results = [c["passed"] for c in checks]
    if any(result is False for result in results):
        passed = False
    elif results and all(result is True for result in results):
        passed = True
    else:
        passed = None
    return {"passed": passed, "checks": checks}


def _round(scores: dict) -> dict:
    return {k: round(v, 4) if isinstance(v, float) else v for k, v in (scores or {}).items()}


def summarize_job(job: dict, requirements: dict | None = None, score_source: str | None = None) -> dict:
    """
    Tóm tắt kết quả job cho Manager và frontend.

    PHẢI kèm điểm đầy đủ: best_score chỉ là điểm theo metric_sort, các metric
    khác (precision, recall, f1...) nằm trong orther_model_scores. Thiếu phần này
    thì agent kết luận sai là "hệ thống không có các chỉ số khác".

    score_source: "holdout" | "cv" | None - điểm đo trên tập kiểm tra riêng hay là điểm
    cross-validation lạc quan (dataset ≤ 10.000 dòng). Luôn kèm, để không ai báo điểm CV như hiệu năng thật.
    """
    config = job.get("config") or {}
    metric = (config.get("metric_sort") or "").strip().lower()
    summary = {
        "job_id": job.get("job_id"),
        "status": job.get("status"),
        "dataset": (job.get("data") or {}).get("name"),
        # Frontend cần hai trường này để dựng form dự đoán đúng loại (time_series) và
        # lấy kiểu cột của dataset, kể cả khi không thấy sự kiện job_started.
        "dataset_id": (job.get("data") or {}).get("id"),
        "problem_type": config.get("problem_type"),
        "metric_sort": config.get("metric_sort"),
    }
    if job.get("status") == 1:
        entries = job.get("orther_model_scores") or []
        best = next((e for e in entries if e.get("model_name") == job.get("best_model")), {})
        # Xếp hạng theo metric_sort; metric sai số thì nhỏ hơn là tốt hơn.
        ranked = sorted(
            (e for e in entries if isinstance((e.get("scores") or {}).get(metric), (int, float))),
            key=lambda e: e["scores"][metric],
            reverse=metric not in LOWER_IS_BETTER,
        )
        summary.update({
            "best_model": job.get("best_model"),
            "best_score": job.get("best_score"),
            "best_model_scores": _round(best.get("scores")),
            "leaderboard": [
                {"model": e.get("model_name"), metric: round(e["scores"][metric], 4)} for e in ranked
            ],
            "best_params": job.get("best_params"),
            # Hết max_time thì model chưa xong bị huỷ: số model ít hơn danh mục
            # nghĩa là bảng xếp hạng chưa đủ.
            "models_scored": len(entries),
            "not_available": "Backend không lưu ma trận nhầm lẫn hay đường ROC - chỉ có các metric trong best_model_scores.",
            "score_source": score_source,
            "score_note": tools.SCORE_SOURCE_NOTES[score_source if score_source in tools.SCORE_SOURCES else None],
        })
        # Chỉ kèm kiểm định khi người dùng có đặt ràng buộc - không thì agent
        # dễ diễn giải "checks rỗng" thành "chưa kiểm định được".
        verification = verify_result(job, requirements)
        if verification["checks"]:
            summary["verification"] = verification
    elif job.get("status") == tools.JOB_CANCELLED:
        summary["error"] = job.get("infor") or "Job đã bị huỷ."
        summary["cancelled"] = True
    elif job.get("status") == tools.JOB_FAILED:
        summary["error"] = job.get("infor")
    return summary


class JobWatcher:
    """
    Mỗi job một thread daemon. Dừng khi job xong, hết hạn chờ, hoặc phiên đóng.

    Token người dùng chỉ sống 15 phút (ACCESS_EXPIRE) trong khi job có thể chạy
    hàng giờ. Gặp 401 thì KHÔNG bỏ cuộc: frontend gửi token mới mỗi lần gọi
    agent, server gán lại vào cùng client, lần hỏi sau sẽ qua.
    """

    def __init__(self, api, emit, on_finish, poll: float | None = None) -> None:
        self._api = api
        self._emit = emit
        self._on_finish = on_finish
        self._poll = poll or poll_seconds()
        self._threads: dict[str, threading.Thread] = {}
        # job_id -> trạng thái tự kích hoạt model khi job xong:
        #   "pending"    sẽ kích hoạt khi job xong (nếu đạt ràng buộc)
        #   "cancelled"  người dùng đã huỷ
        #   "activating" đang kích hoạt (đã nhận việc - huỷ lúc này bị từ chối)
        #   "done"       đã xử lý xong lời hứa (kích hoạt, hoặc bỏ vì không đạt / job hỏng / bị xoá)
        #   "expired"    hết giờ theo dõi trước khi job xong - lời hứa HẾT HIỆU LỰC
        #   "off"        không ai yêu cầu
        # Đặt MỘT lần khi bắt đầu theo dõi job lần đầu; theo dõi lại không tính lại từ R - lựa
        # chọn huỷ của người dùng không được bị ghi đè. Lời hứa chỉ sống khi watcher còn theo
        # dõi job: không có đường nào kích hoạt "về sau" mà người dùng không thấy / không huỷ được.
        self._auto: dict[str, str] = {}
        # R lúc hứa: ràng buộc để kiểm khi kích hoạt (reset phiên không làm mất nó).
        self._promise_requirements: dict[str, dict | None] = {}
        # Điều kiện người dùng nêu khi BẬT tự kích hoạt lúc job đang chạy ("đạt accuracy >= 0.9
        # thì kích hoạt"): cộng vào ràng buộc của R (thay ràng buộc cùng metric), dùng cả khi
        # kiểm định kết quả lẫn khi quyết định kích hoạt - không thì kích hoạt bất kể điểm.
        self._added_constraints: dict[str, list[dict]] = {}
        # Trạng thái trước khi hết giờ theo dõi (off / cancelled): theo dõi lại thì khôi phục -
        # chỉ lời hứa đang chờ (pending) mới thật sự hết hiệu lực.
        self._before_expiry: dict[str, str] = {}
        # Tham số của lần watch gần nhất (để theo dõi lại) và các job đang tạm dừng vì mất đăng nhập.
        self._watch_args: dict[str, dict] = {}
        self._paused: set[str] = set()
        # Job được theo dõi LẠI (sau mất đăng nhập / restart): nếu lần hỏi đầu thấy job đã xong thì nó xong lúc
        # không ai theo dõi - lời hứa tự kích hoạt thành thẻ xác nhận, không tự kích hoạt muộn.
        self._resumed: set[str] = set()
        # Lưu trạng thái theo dõi qua restart (MongoDB tbl_AgentWatch, xem watch_store); None = chỉ trong RAM.
        self._store = None
        self._owner: str | None = None
        self._session_id: str | None = None
        # Lệnh ghi store còn chờ: job_id -> (op "save" | "remove", bản ghi, thế hệ). Đổi dưới self._lock (chỉ RAM);
        # ghi thật ở flush_store, NGOÀI self._lock - MongoDB chậm không được chặn ai đọc trạng thái watcher (event
        # loop đọc nó ở hello của /events, _sweep đọc nó khi giữ _LOAD_LOCK). Ghi lỗi / bị bỏ qua (circuit mở) thì lệnh
        # ở lại đây và được ghi lại sau (nhịp hỏi kế tiếp, lần lưu phiên); thế hệ mới nhất thắng.
        self._dirty: dict[str, tuple[str, dict | None, int]] = {}
        self._write_failures: dict[str, int] = {}     # job_id -> số lần lệnh đang chờ của nó ghi lỗi
        self._generation = 0
        # Mỗi lúc một lần ghi store, theo thứ tự (không bao giờ giữ khi đang giữ self._lock).
        self._store_lock = threading.Lock()
        self._lock = threading.Lock()
        self._stopped = threading.Event()

    def watch(
        self,
        job_id: str,
        max_time: int | None = None,
        requirements: dict | None = None,
        trace_context: dict | None = None,
        dataset_id: str | None = None,
        problem_type: str | None = None,
        auto_activate: bool | None = None,
    ) -> bool:
        """
        Bắt đầu theo dõi. Trả False nếu job này đang được theo dõi rồi.

        dataset_id / problem_type chỉ để gắn vào sự kiện job_watch cho frontend.
        auto_activate: tự kích hoạt model khi xong; None = theo R.service.deploy.

        trace_context: vị trí trong trace Langfuse của tool đã tạo job (xem
            tracing.current_context) - sự kiện job được ghi làm con của nó,
            nên mở trace là thấy cả lúc tạo lẫn lúc xong.
        """
        with self._lock:
            thread = self._threads.get(job_id)
            if thread is not None and thread.is_alive():
                return False
            # Theo dõi lại mà không có R (vd sau khi reset phiên): kiểm định theo R lúc hứa.
            if requirements is None:
                requirements = self._promise_requirements.get(job_id)

            self._watch_args[job_id] = {
                "max_time": max_time, "requirements": requirements, "dataset_id": dataset_id,
                "problem_type": problem_type,
            }
            self._paused.discard(job_id)
            budget = (max_time or _BACKEND_DEFAULT_MAX_TIME) + _GRACE_SECONDS
            deadline = time.time() + budget
            thread = threading.Thread(
                target=self._run,
                args=(job_id, deadline, requirements, trace_context, budget),
                name=f"job-watch-{job_id[:8]}",
                daemon=True,
            )
            self._threads[job_id] = thread
            if job_id not in self._auto:
                wanted = wants_deploy(requirements) if auto_activate is None else bool(auto_activate)
                self._auto[job_id] = "pending" if wanted else "off"
                self._promise_requirements[job_id] = requirements
            elif self._auto[job_id] == "expired" and self._before_expiry.get(job_id) in ("off", "cancelled"):
                self._auto[job_id] = self._before_expiry.pop(job_id)
            elif self._auto[job_id] == "expired":
                # Lời hứa đang chờ đã hết hiệu lực khi hết giờ: theo dõi lại KHÔNG tự sống lại ("off"),
                # nhưng người dùng yêu cầu lại thì bật được (team.watch_job đặt mốc cho lời mới).
                self._auto[job_id] = "off"
            self._queue_save_locked(job_id)
            # Phát job_watch TRƯỚC khi thread chạy: thread có thể phát ngay job_watch_warning /
            # job_status, và frontend phải thấy "bắt đầu theo dõi" trước mọi sự kiện của job.
            self._emit(
                "job_watch", agent="operation-agent", job_id=job_id, deadline=deadline,
                dataset_id=dataset_id, problem_type=problem_type, auto_activate=self._auto[job_id] == "pending",
                auto_activate_constraints=self._constraints_locked(job_id),
            )
            thread.start()
        self.flush_store()
        return True

    def auto_activate(self, job_id: str) -> bool:
        """Job này còn lời hứa tự kích hoạt chưa thực hiện."""
        with self._lock:
            return self._auto.get(job_id) == "pending"

    def auto_state(self, job_id: str) -> str:
        """pending | cancelled | activating | done | expired | off (job chưa từng theo dõi: off)."""
        with self._lock:
            return self._auto.get(job_id, "off")

    def auto_activate_constraints_map(self) -> dict[str, list[dict]]:
        """job_id đang theo dõi còn lời hứa -> điều kiện sẽ kiểm (rỗng = kích hoạt bất kể điểm)."""
        with self._lock:
            return {
                job_id: self._constraints_locked(job_id)
                for job_id, thread in self._threads.items()
                if thread.is_alive() and self._auto.get(job_id) == "pending"
            }

    def auto_activate_map(self) -> dict[str, bool]:
        """job_id đang theo dõi -> còn lời hứa tự kích hoạt không (cho hello / reconnect)."""
        with self._lock:
            return {
                job_id: self._auto.get(job_id) == "pending"
                for job_id, thread in self._threads.items()
                if thread.is_alive()
            }

    def set_auto_activate(
        self, job_id: str, enabled: bool, constraints: list[dict] | None = None, only_if_pending: bool = False,
    ) -> str:
        """
        Bật/tắt tự kích hoạt cho một job ĐANG được theo dõi (người dùng đổi ý sau khi job đã
        chạy: nút trên thẻ job, thẻ xác nhận, hoặc tool set_auto_activate khi TẮT / siết điều kiện).

        constraints (chỉ khi bật): điều kiện người dùng vừa nêu, đã chuẩn hoá - cộng vào ràng
        buộc được kiểm lúc job xong (thay ràng buộc cùng metric).
        only_if_pending: chỉ đổi khi lời hứa ĐANG chờ - kiểm và đổi trong cùng khoá, nên người dùng
            vừa bấm Huỷ thì việc siết điều kiện từ tool không bật lại lời hứa.

        Returns:
            "ok" | "not_watched" (job không còn được theo dõi) | "in_progress" (đang kích
            hoạt) | "finished" (lời hứa đã xử lý xong hoặc đã hết hiệu lực) | "not_pending".
        """
        with self._lock:
            thread = self._threads.get(job_id)
            if thread is None or not thread.is_alive():
                return "not_watched"
            state = self._auto.get(job_id)
            if state == "activating":
                return "in_progress"
            if state in ("done", "expired"):
                return "finished"
            if only_if_pending and state != "pending":
                return "not_pending"
            self._auto[job_id] = "pending" if enabled else "cancelled"
            if enabled and constraints:
                self._added_constraints[job_id] = _merge_constraints(self._added_constraints.get(job_id) or [], constraints)
            self._queue_save_locked(job_id)
            # Phát trong khoá: thứ tự sự kiện khớp thứ tự đổi trạng thái.
            self._emit(
                "auto_activate_changed", agent="operation-agent", job_id=job_id, enabled=bool(enabled),
                auto_activate_constraints=self._constraints_locked(job_id),
            )
        self.flush_store()
        return "ok"

    def activate_promised(
        self, job_id: str, summary: dict, job: dict | None = None, finished_unwatched: bool = False,
    ) -> dict | None:
        """
        Thực hiện lời hứa tự kích hoạt của job (đúng MỘT lần): None nếu không có lời hứa nào
        đang chờ (không yêu cầu, đã huỷ, đã làm, hết hiệu lực). Nhận việc trong khoá
        (pending -> activating), nên huỷ đúng lúc job xong bị từ chối rõ ràng thay vì "ok" mà
        vẫn kích hoạt. Không có lời hứa thì chốt luôn trạng thái cuối trong CÙNG khoá - một lần
        bật lọt vào ngay sau đó sẽ bị từ chối ("finished") thay vì "ok" rồi bị bỏ im lặng.

        job: bản ghi job - kiểm định lại theo đúng R vừa nhận việc và ghi vào summary, để điều
        hiện cho người dùng và điều quyết định kích hoạt là một.
        """
        with self._lock:
            state = self._auto.get(job_id)
            if state != "pending":
                if state in ("cancelled", "off", None):
                    self._auto[job_id] = "done"
                return None
            if finished_unwatched:
                # Job xong trong lúc không ai theo dõi (có thể đã lâu, người dùng có thể đã kích hoạt model khác):
                # không thay model đang phục vụ mà người dùng không thấy - để họ xác nhận.
                self._auto[job_id] = "done"
                return {
                    "ok": False,
                    "skipped": True,
                    "needs_confirmation": True,
                    "error": (
                        "Không tự kích hoạt: job đã xong trong lúc agent không theo dõi (mất đăng nhập hoặc server "
                        "khởi động lại). Cần người dùng xác nhận trước khi kích hoạt."
                    ),
                }
            self._auto[job_id] = "activating"
            requirements = self._with_added(job_id, self._promise_requirements.get(job_id))
        if job is not None and "summary_error" not in summary:
            # Như summarize_job: chỉ kèm "verification" khi CÓ ràng buộc (không có = "không đặt ràng
            # buộc nào", không phải "chưa kiểm đủ").
            summary.pop("verification", None)
            try:
                verification = verify_result(job, requirements)
                if verification["checks"]:
                    summary["verification"] = verification
            except Exception:  # noqa: BLE001 - không kiểm được: activate_if_allowed từ chối (có ràng buộc mà không có kết quả kiểm)
                log_exception(_log, "kiểm định lại job %s lỗi", job_id)
                if ((requirements or {}).get("problem") or {}).get("constraints"):
                    summary["summary_error"] = "Không kiểm định được kết quả job theo ràng buộc người dùng đặt."
        try:
            return self.activate_if_allowed(job_id, summary, requirements)
        finally:
            with self._lock:
                self._auto[job_id] = "done"

    def checked_constraints(self, job_id: str) -> list[dict]:
        """Các ràng buộc sẽ được kiểm khi job xong (R lúc hứa + điều kiện thêm sau)."""
        with self._lock:
            return self._constraints_locked(job_id)

    def _constraints_locked(self, job_id: str) -> list[dict]:
        """checked_constraints khi đang giữ self._lock (khoá không vào lại được)."""
        requirements = self._with_added(job_id, self._promise_requirements.get(job_id))
        return [dict(c) for c in ((requirements or {}).get("problem") or {}).get("constraints") or []]

    def _with_added(self, job_id: str, requirements: dict | None) -> dict | None:
        """R kèm điều kiện thêm sau của job (gọi khi đang giữ self._lock)."""
        added = self._added_constraints.get(job_id)
        if not added:
            return requirements
        requirements = dict(requirements or {})
        problem = dict(requirements.get("problem") or {})
        problem["constraints"] = _merge_constraints(problem.get("constraints") or [], added)
        requirements["problem"] = problem
        return requirements

    def requirements_now(self, job_id: str, requirements: dict | None) -> dict | None:
        """R để kiểm định kết quả lúc job xong: R của lần theo dõi + điều kiện thêm sau."""
        with self._lock:
            return self._with_added(job_id, requirements)

    def drop_promise(self, job_id: str, state: str = "done") -> bool:
        """
        Kết thúc việc theo dõi: mọi trạng thái chưa cuối (pending / cancelled / off) thành
        trạng thái cuối (job xong / hỏng / bị xoá: done; hết giờ theo dõi: expired) - không
        bật lại được trong lúc thread đang dừng. True nếu một lời hứa ĐANG chờ bị bỏ.
        """
        with self._lock:
            previous = self._auto.get(job_id)
            if previous in ("pending", "cancelled", "off", None):
                self._auto[job_id] = state
                if state == "expired" and previous in ("cancelled", "off"):
                    self._before_expiry[job_id] = previous
            return previous == "pending"

    def active(self) -> list[str]:
        with self._lock:
            return [job_id for job_id, thread in self._threads.items() if thread.is_alive()]

    def stop(self) -> None:
        self._stopped.set()

    def attach_store(self, store, owner: str, session_id: str) -> None:
        """Lưu trạng thái theo dõi của phiên `session_id` (chủ `owner`) vào `store` để sống qua restart."""
        with self._lock:
            self._store, self._owner, self._session_id = store, owner, session_id

    def _queue_save_locked(self, job_id: str) -> None:
        """
        (Đang giữ self._lock) Bản ghi theo dõi MỚI NHẤT của job cần lưu - chỉ chụp trong RAM; người gọi ghi bằng
        flush_store() SAU KHI nhả khoá.
        """
        if self._store is None:
            return
        record = copy.deepcopy({
            **(self._watch_args.get(job_id) or {}),
            "auto_state": self._auto.get(job_id),
            "added_constraints": self._added_constraints.get(job_id) or [],
            "paused": job_id in self._paused,
        })
        self._generation += 1
        self._dirty[job_id] = ("save", record, self._generation)
        self._write_failures.pop(job_id, None)

    def _queue_remove_locked(self, job_id: str) -> None:
        """(Đang giữ self._lock) Bản ghi của job cần xoá; thay mọi lệnh lưu còn chờ của job đó."""
        if self._store is None:
            return
        self._generation += 1
        self._dirty[job_id] = ("remove", None, self._generation)
        self._write_failures.pop(job_id, None)

    def flush_store(self, blocking: bool = True) -> bool:
        """
        Ghi các lệnh lưu / xoá còn chờ xuống store, NGOÀI self._lock, mỗi lúc một lần ghi (self._store_lock) - một lệnh
        cũ đang ghi dở không đè được lệnh mới hơn của cùng job, và bản ghi đã xoá không sống lại: lệnh chỉ rời hàng
        chờ khi chưa có lệnh mới hơn thay nó. Store trả False (MongoDB không phản hồi / circuit mở) thì dừng lượt ghi
        này, mọi lệnh còn lại chờ lần sau. Store raise thì log, ghi tiếp các lệnh khác; lệnh đó thử lại ở lần sau, tối
        đa MAX_STORE_WRITE_FAILURES lần. Không raise.

        blocking=False: đang có lượt ghi khác thì bỏ qua (nhịp hỏi của thread theo dõi không phải chờ MongoDB).
        Returns:
            True khi không còn lệnh nào chờ.
        """
        if not self._store_lock.acquire(blocking=blocking):
            return False
        try:
            with self._lock:
                store, owner, session_id = self._store, self._owner, self._session_id
                pending = sorted(self._dirty.items(), key=lambda item: item[1][2])
            for job_id, (op, record, generation) in pending:
                try:
                    if op == "save":
                        written = store.save(owner, job_id, session_id, record) is not False
                    else:
                        written = store.remove(owner, job_id) is not False
                except Exception:  # noqa: BLE001 - lỗi ghi không làm hỏng việc theo dõi: giữ lệnh, ghi lại sau
                    log_exception(_log, "ghi trạng thái theo dõi job %s lỗi (%s)", job_id, op)
                    self._write_failed(job_id, generation)
                    continue
                if not written:
                    break
                with self._lock:
                    if job_id in self._dirty and self._dirty[job_id][2] == generation:
                        del self._dirty[job_id]
                        self._write_failures.pop(job_id, None)
        finally:
            self._store_lock.release()
        with self._lock:
            return not self._dirty

    def _write_failed(self, job_id: str, generation: int) -> None:
        """Lệnh `generation` của job ghi lỗi: giữ để ghi lại, quá MAX_STORE_WRITE_FAILURES lần thì bỏ."""
        with self._lock:
            if job_id not in self._dirty or self._dirty[job_id][2] != generation:
                return      # đã có lệnh mới hơn thay: lệnh mới đếm lại từ đầu
            failures = self._write_failures.get(job_id, 0) + 1
            if failures < MAX_STORE_WRITE_FAILURES:
                self._write_failures[job_id] = failures
                return
            del self._dirty[job_id]
            self._write_failures.pop(job_id, None)
        _log.error("watch_store_error job=%s: bỏ lệnh ghi trạng thái theo dõi sau %d lần lỗi", job_id, failures)

    def _flush_if_dirty(self) -> None:
        """Nhịp hỏi của thread theo dõi: ghi lại lệnh còn chờ (nếu có, và không ai đang ghi)."""
        with self._lock:
            dirty = bool(self._dirty)
        if dirty:
            self.flush_store(blocking=False)

    def _forget(self, job_id: str) -> None:
        """Job đã có kết quả cuối (hoặc hết hạn theo dõi): xoá bản ghi; job tạm dừng vì mất đăng nhập thì giữ."""
        with self._lock:
            if self._store is None or job_id in self._paused:
                return
            self._queue_remove_locked(job_id)
        self.flush_store()

    def resume(self, records: list[dict]) -> list[str]:
        """
        Theo dõi lại các job từ bản ghi đã lưu (phiên trước của cùng chủ đã chết, hoặc server vừa restart): khôi
        phục trạng thái tự kích hoạt và điều kiện thêm, rồi watch. Job đang được theo dõi thì bỏ qua; job watcher
        này đã theo dõi tới kết quả cuối / hết hạn cũng bỏ qua (bản ghi đọc trước lúc đó là bản cũ - theo dõi lại sẽ
        báo job lần hai). Chỉ job đang tạm dừng vì mất đăng nhập mới được theo dõi lại.
        """
        started = []
        for record in records:
            job_id = record.get("job_id")
            if not job_id:
                continue
            with self._lock:
                thread = self._threads.get(job_id)
                if thread is not None and (thread.is_alive() or job_id not in self._paused):
                    continue
                if record.get("auto_state"):
                    self._auto[job_id] = record["auto_state"]
                    self._promise_requirements[job_id] = record.get("requirements")
                if record.get("added_constraints"):
                    self._added_constraints[job_id] = record["added_constraints"]
                self._resumed.add(job_id)
            if self.watch(
                job_id, max_time=record.get("max_time"), requirements=record.get("requirements"),
                dataset_id=record.get("dataset_id"), problem_type=record.get("problem_type"),
            ):
                started.append(job_id)
        return started

    def resume_paused(self) -> list[str]:
        """
        Theo dõi lại các job đã tạm dừng vì mất đăng nhập (gọi khi phiên nhận token mới). Trạng thái tự kích hoạt
        giữ nguyên ("pending" vẫn là pending). Trả các job_id đã theo dõi lại.
        """
        with self._lock:
            paused, self._paused = sorted(self._paused), set()
            args = {job_id: dict(self._watch_args.get(job_id) or {}) for job_id in paused}
            self._resumed.update(paused)
        return [job_id for job_id in paused if self.watch(job_id, **args[job_id])]

    @staticmethod
    def _backoff(wait: float | None, poll: float) -> float:
        """Nhịp hỏi kế tiếp khi lỗi đăng nhập kéo dài: gấp đôi, tối đa MAX_BACKOFF_SECONDS."""
        return min(MAX_BACKOFF_SECONDS, (wait or poll) * 2)

    def _run(
        self, job_id: str, deadline: float, requirements: dict | None, trace_context: dict | None = None,
        budget: float | None = None,
    ) -> None:
        def emit(type: str, level: str | None = None, with_auto: bool = False, **data) -> None:
            if with_auto:
                # Chụp trạng thái tự kích hoạt và phát TRONG khoá (như set_auto_activate): một lần huỷ
                # chen giữa không bị sự kiện mang trạng thái cũ (seq lớn hơn) che lại trên thẻ job.
                with self._lock:
                    data["auto_activate"] = self._auto.get(job_id) == "pending"
                    data["auto_activate_constraints"] = self._constraints_locked(job_id)
                    self._emit(type, agent="operation-agent", **data)
            else:
                self._emit(type, agent="operation-agent", **data)
            tracing.log_event(type, trace_context, data, level=level)

        started = time.time()
        state = {
            "started": started, "last_status": None, "warned": None, "polls": 0, "phase": None,
            # Hạn tính từ lúc job THẬT SỰ chạy: còn "queued" (xếp hàng worker) thì hạn lùi theo,
            # trong trần tuyệt đối _MAX_WATCH_SECONDS.
            "deadline": deadline, "budget": budget, "hard_deadline": started + _MAX_WATCH_SECONDS,
        }

        while not self._stopped.is_set():
            # Lệnh ghi tbl_AgentWatch chưa ghi được (MongoDB lỗi / circuit mở) ghi lại ở mỗi nhịp hỏi.
            self._flush_if_dirty()
            # Bọc cả lần hỏi: một lỗi ngoài dự kiến (bản ghi job dị dạng, client
            # đã đóng...) không được giết thread trong im lặng - thread chết thì
            # job biến khỏi active() và người dùng không bao giờ được báo.
            try:
                if self._poll_once(job_id, requirements, emit, state):
                    self._forget(job_id)
                    return
            except Exception:  # noqa: BLE001
                log_exception(_log, "theo dõi job %s lỗi", job_id)
                self._warn(emit, state, job_id, "error", "Lỗi tạm thời khi theo dõi job, sẽ thử lại.")

            if time.time() >= min(state["deadline"], state["hard_deadline"]):
                reason = state.get("timeout_reason", "deadline")
                summary = {
                    "job_id": job_id,
                    "status": state["last_status"],
                    "reason": reason,
                    "error": _TIMEOUT_ERRORS[reason],
                }
                if self.drop_promise(job_id, "expired"):
                    # Đã hứa tự kích hoạt mà thôi theo dõi: lời hứa hết hiệu lực - nói rõ là CHƯA
                    # kích hoạt và sẽ không tự kích hoạt về sau (người dùng kích hoạt thủ công).
                    summary["auto_activate_skipped"] = True
                emit("job_watch_timeout", level="WARNING", **summary)
                self._finish(summary)
                self._forget(job_id)
                return

            self._stopped.wait(state.get("wait") or self._poll)

    @staticmethod
    def _warn(emit, state: dict, job_id: str, kind: str, error: str) -> None:
        """Báo một lần cho mỗi đợt lỗi; lần hỏi thành công sau đó phát job_watch_resumed."""
        if state["warned"] == kind:
            return
        emit("job_watch_warning", level="WARNING", job_id=job_id, error=error)
        state["warned"] = kind

    def _finish(self, summary: dict) -> None:
        try:
            self._on_finish(summary)
        except Exception:  # noqa: BLE001 - lỗi ghi sự kiện không được làm treo thread
            log_exception(_log, "on_finish lỗi cho job %s", summary.get("job_id"))

    def _poll_once(self, job_id: str, requirements: dict | None, emit, state: dict) -> bool:
        """
        Hỏi trạng thái job một lần. True khi việc theo dõi đã kết thúc.

        Lần đầu và mỗi FULL_CHECK_EVERY lần: đọc bản ghi job từ danh sách job của người dùng (xác nhận chủ job,
        thấy job bị huỷ / bị xoá). Các lần còn lại chỉ đọc pipeline của job; pipeline còn queued / running là
        xong lần hỏi, pipeline kết thúc hay không đọc được thì đọc bản ghi đầy đủ ngay.
        """
        state["polls"] += 1
        if state["polls"] > 1 and (state["polls"] - 1) % FULL_CHECK_EVERY != 0:
            phase = tools.job_pipeline_phase(self._api, job_id)
            if phase in ("queued", "running"):
                self._note_phase(state, phase)
                state["auth_failing_since"] = state["wait"] = None
                if state["warned"]:
                    emit("job_watch_resumed", job_id=job_id)
                    state["warned"] = None
                if state["last_status"] != tools.JOB_RUNNING:
                    emit("job_status", job_id=job_id, status=tools.JOB_RUNNING, phase=phase,
                         elapsed=round(time.time() - state["started"]), with_auto=True)
                    state["last_status"] = tools.JOB_RUNNING
                return False
        job, problem = tools.find_own_job(self._api, job_id)
        with self._lock:
            resumed_first_poll = job_id in self._resumed and problem is None
            if problem is None:
                self._resumed.discard(job_id)

        if problem is None:
            state["auth_failing_since"] = state["wait"] = None
            if state["warned"]:
                emit("job_watch_resumed", job_id=job_id)
                state["warned"] = None
            status = job.get("status")
            if status != state["last_status"]:
                emit(
                    "job_status",
                    job_id=job_id,
                    status=status,
                    elapsed=round(time.time() - state["started"]),
                    # Kèm trạng thái tự kích hoạt hiện tại (auto_activate + điều kiện): thẻ job dựng lại
                    # được kể cả khi job_started / job_watch đã trôi khỏi bộ đệm sự kiện.
                    with_auto=True,
                )
                state["last_status"] = status

            if status in tools.JOB_FINISHED:
                # Nguồn điểm (holdout / cv) đọc MỘT lần khi job xong - quyết định cả câu báo lẫn việc tự kích hoạt.
                source = tools.job_score_source(self._api, job_id) if status == tools.JOB_SUCCESS else None
                try:
                    summary = summarize_job(job, self.requirements_now(job_id, requirements), score_source=source)
                except Exception:  # noqa: BLE001 - bản ghi dị dạng: vẫn phải báo job đã xong
                    log_exception(_log, "tóm tắt job %s lỗi", job_id)
                    summary = {
                        "job_id": job_id,
                        "status": status,
                        "error": job.get("infor"),
                        # Không đọc được kết quả - KHÔNG phải "không có ràng buộc" hay "thiếu điểm".
                        "summary_error": "Không đọc được kết quả chi tiết của job (bản ghi dị dạng).",
                    }
                if status == tools.JOB_SUCCESS:
                    activation = self.activate_promised(job_id, summary, job, finished_unwatched=resumed_first_poll)
                    if activation is not None:
                        summary["activation"] = activation
                self.drop_promise(job_id)
                failed = status != tools.JOB_SUCCESS or (summary.get("verification") or {}).get("passed") is False
                # Báo phiên (sự kiện cho Manager, thẻ xác nhận kích hoạt nếu có) TRƯỚC job_done: frontend thôi nghe
                # kênh nền ngay khi nhận job_done của job cuối cùng - thẻ phát sau đó sẽ bị lỡ.
                self._finish(summary)
                emit("job_done" if status == tools.JOB_SUCCESS else "job_failed", level="WARNING" if failed else None, **summary)
                return True
            return False

        if problem.get("status_code") == 404:
            # Job không còn trong danh sách của người dùng: bị xoá hoặc ID sai.
            self.drop_promise(job_id)
            summary = {"job_id": job_id, "status": None, "error": problem.get("error")}
            emit("job_failed", level="ERROR", **summary)
            self._finish(summary)
            return True

        if problem.get("status_code") in (401, 403):
            self._warn(emit, state, job_id, "auth", "Phiên đăng nhập hết hạn, sẽ thử lại khi có token mới.")
            now = time.time()
            since = state.get("auth_failing_since") or now
            state["auth_failing_since"] = since
            state["wait"] = self._backoff(state.get("wait"), self._poll)
            if now - since >= AUTH_LOST_AFTER_SECONDS:
                # TẠM DỪNG, không phải hết hạn: lời hứa tự kích hoạt giữ nguyên, theo dõi lại khi có token mới.
                with self._lock:
                    self._paused.add(job_id)
                    self._queue_save_locked(job_id)
                self.flush_store()
                summary = {"job_id": job_id, "status": state["last_status"], "reason": "auth_lost",
                           "error": _TIMEOUT_ERRORS["auth_lost"]}
                emit("job_watch_timeout", level="WARNING", **summary)
                self._finish(summary)
                return True
        # Lỗi khác (mất mạng, backend khởi động lại) coi là tạm thời: hỏi lại sau.
        return False

    @staticmethod
    def _note_phase(state: dict, phase: str) -> None:
        """Pipeline còn xếp hàng (hoặc vừa bắt đầu chạy): hạn theo dõi tính lại từ lúc này, trong trần tuyệt đối."""
        now = time.time()
        if phase == "queued":
            state["queued_since"] = state.get("queued_since") or now
            if now - state["queued_since"] >= MAX_QUEUED_SECONDS:
                # Kẹt hàng đợi: thôi gia hạn, hết hạn ngay với lý do riêng.
                state["deadline"] = now
                state["timeout_reason"] = "queued"
                state["phase"] = phase
                return
        else:
            state["queued_since"] = None
        if state.get("budget") and (phase == "queued" or state["phase"] != "running"):
            state["deadline"] = min(state["hard_deadline"], max(state["deadline"], now + state["budget"]))
        state["phase"] = phase

    def activate_if_allowed(self, job_id: str, summary: dict, requirements: dict | None) -> dict:
        """
        Người dùng đã dặn "train xong kích hoạt luôn" (R.service.deploy): kích hoạt
        ngay khi job xong, không chờ lượt chat sau. Job không đạt ràng buộc người
        dùng đặt ra thì KHÔNG kích hoạt - để người dùng quyết.
        """
        # Mọi ràng buộc phải ĐẠT thật. passed của verify_result bỏ qua ràng buộc không
        # kiểm được (job không có điểm cho metric đó), nên không dùng nó ở đây.
        checks = (summary.get("verification") or {}).get("checks") or []
        if any(check.get("passed") is False for check in checks):
            return {
                "ok": False,
                "skipped": True,
                "error": "Không tự kích hoạt vì kết quả không đạt ràng buộc người dùng đặt ra.",
            }
        unchecked = [str(check.get("metric")) for check in checks if check.get("passed") is not True]
        # Có ràng buộc mà không có kết quả kiểm định nào (tóm tắt job lỗi vì bản ghi dị
        # dạng): chưa ràng buộc nào được kiểm - không được coi như đạt.
        constraints = ((requirements or {}).get("problem") or {}).get("constraints") or []
        # Ràng buộc của lời hứa mà bản kiểm định không có (kiểm theo R khác): cũng là chưa kiểm.
        checked_metrics = {str(check.get("metric")) for check in checks}
        unchecked += sorted({str(c.get("metric")) for c in constraints} - checked_metrics)
        if constraints and not checks:
            return {
                "ok": False,
                "skipped": True,
                "error": "Không tự kích hoạt vì không đọc được kết quả job để kiểm định ràng buộc người dùng đặt ra.",
            }
        if unchecked:
            return {
                "ok": False,
                "skipped": True,
                "error": (
                    f"Không tự kích hoạt vì không kiểm được ràng buộc theo {', '.join(unchecked)} "
                    "(job không có điểm cho metric đó)."
                ),
            }
        source = summary.get("score_source")
        if checks and source != "holdout":
            # Ràng buộc chỉ "đạt" theo điểm cross-validation (dataset ≤ 10.000 dòng: model thắng được
            # chọn bằng chính điểm đó, không có tập kiểm tra riêng) hoặc không rõ nguồn điểm - con số lạc quan,
            # không đủ để TỰ đưa model vào phục vụ. Người dùng quyết định qua thẻ xác nhận kích hoạt.
            return {
                "ok": False,
                "skipped": True,
                "needs_confirmation": True,
                "score_source": source,
                "error": (
                    "Không tự kích hoạt: các ràng buộc chỉ đạt theo "
                    + ("điểm cross-validation trên chính dữ liệu dùng để chọn model (không có tập kiểm tra riêng)"
                       if source == "cv" else "điểm không rõ có đo trên tập kiểm tra riêng hay không")
                    + " - có thể lạc quan. Người dùng tự quyết định kích hoạt."
                ),
            }
        try:
            result = tools.activate_model(self._api, job_id)
        except Exception as error:  # noqa: BLE001
            log_exception(_log, "tự kích hoạt job %s lỗi", job_id)
            return {"ok": False, "error": f"Lỗi nội bộ khi kích hoạt ({type(error).__name__})."}
        if not result.get("ok"):
            return {"ok": False, "error": str(result.get("error") or "Không kích hoạt được.")}
        return {"ok": True, "endpoint_url": result.get("endpoint_url")}


def _merge_constraints(existing: list[dict], added: list[dict]) -> list[dict]:
    """Ràng buộc mới thay ràng buộc cùng metric (lời mới nhất của người dùng), giữ phần còn lại."""
    metrics = {c.get("metric") for c in added}
    return [c for c in existing if c.get("metric") not in metrics] + [dict(c) for c in added]


def wants_deploy(requirements: dict | None) -> bool:
    """R.service.deploy: người dùng muốn dùng model ngay sau khi train."""
    value = ((requirements or {}).get("service") or {}).get("deploy")
    return value is True or str(value).strip().lower() == "true"
