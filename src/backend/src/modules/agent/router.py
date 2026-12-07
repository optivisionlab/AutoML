"""
HTTP API của agent - các endpoint /api/v1/agent/*, gắn vào backend trong src/main.py.

Xác thực: frontend đã đăng nhập bằng NextAuth và có sẵn access_token, nên nó
gửi kèm token đó xuống đây. Agent dùng luôn token ấy, KHÔNG tự đăng nhập lại -
agent thao tác đúng với quyền của người đang dùng web. NextAuth làm mới token
thì frontend gửi token mới qua POST /api/v1/agent/token, kể cả giữa một lượt chat.

Báo tiến độ (SSE): một lượt chat có thể gọi LLM hàng chục lần qua 5 agent, và
job huấn luyện chạy nền hàng giờ. Hai luồng sự kiện:

    POST /api/v1/agent/chat/stream   tiến độ của MỘT lượt chat, kết thúc bằng `reply`
    POST /api/v1/agent/events        sự kiện nền (job đổi trạng thái, job xong) - giữ
                                     mở ~1 phút rồi đóng, frontend mở lại kèm token mới

Dùng POST thay vì EventSource (GET) để gửi token trong body chứ không phải trên
URL - URL hay bị ghi vào log.
"""

# Standard libraries
import asyncio
import json
import logging
import time

# Third party libraries
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

# Local modules
from src.modules.agent import service, uploads
from src.modules.agent.clients import providers
from src.modules.agent.engine.actions import ActionError
from src.modules.agent.schemas import (
    AutoActivateRequest, CancelRequest, ChatRequest, ChatResponse, ConfirmRequest, EventsRequest, TokenRequest,
)


router = APIRouter(prefix="/agent", tags=["Agent"])


# Một kết nối /api/v1/agent/events sống bao lâu trước khi bảo frontend mở lại. Ngắn
# hơn hạn token (15 phút) để token mới kịp được gửi lên cho watcher dùng.
EVENTS_STREAM_SECONDS = 55
# Luồng chat im lặng quá lâu (một lời gọi LLM dài) thì proxy như nginx cắt kết
# nối (mặc định 60 giây) - gửi comment SSE giữ kết nối.
CHAT_PING_SECONDS = 15
# Chờ sự kiện bằng cách hỏi bus định kỳ trong event loop, KHÔNG chiếm thread:
# trước đây mỗi kết nối SSE giữ một thread của pool mặc định (16 thread trên máy
# 12 nhân), vài chục tab đang theo dõi job là mọi request khác phải xếp hàng.
_EVENT_POLL_SECONDS = 0.25


@router.get("/health")
async def health() -> dict:
    # Liveness không phụ thuộc cấu hình LLM: upload vẫn dùng được khi thiếu key.
    result = {
        "status": "ok",
        "llm_ready": False,
        "provider": None,
        "model": None,
    }
    try:
        config = providers.resolve()
    except (RuntimeError, ValueError) as error:
        # /health không cần đăng nhập: chi tiết (tên biến môi trường thiếu...) chỉ vào log server.
        logging.getLogger("agent.server").warning("Cấu hình LLM lỗi: %s", error)
        result.update(status="degraded", configuration_error="Agent chưa cấu hình được LLM - xem log của agent server.")
    else:
        result.update(llm_ready=True, provider=config.name, model=config.model)
    return result


async def _wait_events(bus, after: int, timeout: float) -> list[dict]:
    """Sự kiện mới hơn `after`, chờ tối đa `timeout` giây mà không giữ thread nào."""
    deadline = time.monotonic() + timeout
    while True:
        happened = bus.since(after)
        if happened or time.monotonic() >= deadline:
            return happened
        await asyncio.sleep(_EVENT_POLL_SECONDS)


@router.post("/chat", response_model=ChatResponse)
async def chat(request: ChatRequest) -> ChatResponse:
    owner = await service._resolve_owner(request.access_token)
    session_id, session = service._get_session(request.session_id, request.access_token, owner)
    # shield: request bị huỷ thì lượt vẫn chạy nốt (như luồng SSE), không bị huỷ giữa hàng đợi.
    return await asyncio.shield(service._start_turn(session_id, service._sessions[session_id], request.message, request.turn_id))


def _sse(event: str, data: dict, event_id: int | None = None) -> str:
    lines = [f"id: {event_id}"] if event_id is not None else []
    lines += [f"event: {event}", f"data: {json.dumps(data, ensure_ascii=False, default=str)}"]
    return "\n".join(lines) + "\n\n"


_SSE_HEADERS = {
    "Cache-Control": "no-cache",
    # Nginx mặc định gom response lại rồi mới gửi - tắt đi để sự kiện tới ngay.
    "X-Accel-Buffering": "no",
}


@router.post("/chat/stream")
async def chat_stream(request: ChatRequest) -> StreamingResponse:
    """
    Như /api/v1/agent/chat nhưng trả SSE: các sự kiện tiến độ trong lúc chạy, rồi một
    sự kiện `reply` (cùng nội dung ChatResponse) hoặc `error` ở cuối.
    """
    owner = await service._resolve_owner(request.access_token)
    session_id, session = service._get_session(request.session_id, request.access_token, owner)
    entry = service._sessions[session_id]
    start = session.events.last_seq
    # Phát lại sự kiện frontend chưa nhận - chỉ khi vẫn là phiên cũ của nó (phiên
    # mới thì seq của frontend thuộc phiên khác, không so được).
    replay_from = start
    if request.after is not None and request.session_id == session_id:
        replay_from = max(0, min(start, request.after))

    # Bắt đầu lượt NGAY, không đợi luồng SSE được đọc: phiên đang bận thì trả 409
    # thẳng, và client ngắt trước khi đọc luồng thì lượt vẫn chạy và nhả khoá.
    turn = service._start_turn(session_id, entry, request.message, request.turn_id)
    # Frontend ngắt giữa chừng thì lượt chat vẫn chạy nốt và vào lịch sử;
    # đọc exception để asyncio không cảnh báo "never retrieved".
    turn.add_done_callback(lambda task: task.cancelled() or task.exception())

    async def stream():
        # start_seq: sự kiện có seq <= mốc này là phát lại, không thuộc lượt này.
        yield _sse("session", {"session_id": session_id, "start_seq": start})
        last = replay_from
        quiet_since = time.monotonic()

        while True:
            happened = await _wait_events(session.events, last, 0.5)
            for event in happened:
                last = event["seq"]
                yield _sse(event["type"], event, event["seq"])
            if happened:
                quiet_since = time.monotonic()
            elif time.monotonic() - quiet_since >= CHAT_PING_SECONDS:
                yield ": ping\n\n"
                quiet_since = time.monotonic()

            if turn.done():
                for event in session.events.since(last):
                    last = event["seq"]
                    yield _sse(event["type"], event, event["seq"])
                try:
                    yield _sse("reply", turn.result().model_dump(), last)
                except HTTPException as error:
                    yield _sse("error", {"status_code": error.status_code, "detail": error.detail})
                return

    return StreamingResponse(stream(), media_type="text/event-stream", headers=_SSE_HEADERS)


@router.post("/events")
async def background_events(request: EventsRequest, http: Request) -> StreamingResponse:
    """
    Sự kiện nền của một phiên (job đổi trạng thái, job xong), kể từ seq `after`.

    Đóng sau EVENTS_STREAM_SECONDS bằng sự kiện `reconnect`. Frontend mở lại kèm
    token mới nhất - đó là cách token tới được watcher đang theo dõi job hàng giờ.
    """
    owner = await service._resolve_owner(request.access_token)
    entry = service._find_entry(request.session_id, owner)
    if entry is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên.")

    entry.touched = time.time()
    service._refresh_token(entry.session, request.access_token)
    bus = entry.session.events

    async def stream():
        last = request.after
        deadline = time.monotonic() + EVENTS_STREAM_SECONDS
        # Mốc seq hiện tại của phiên: frontend vừa tải lại trang mà chưa phát lại được lịch sử
        # biết những sự kiện có seq <= mốc này là CŨ (chỉ cập nhật job, không báo lại). Kèm job
        # đang theo dõi và lời hứa tự kích hoạt: phiên dài thì sự kiện của job có thể đã trôi
        # khỏi bộ đệm, thẻ job vẫn phải dựng lại được (kèm nút huỷ).
        watcher = entry.session.watcher
        yield _sse("hello", {
            "last_seq": bus.last_seq, "watching": watcher.active(), "auto_activate": watcher.auto_activate_map(),
            # Điều kiện sẽ kiểm trước khi tự kích hoạt (rỗng = bất kể điểm) - thẻ job hiện đúng.
            "auto_activate_constraints": watcher.auto_activate_constraints_map(),
            # Lượt đang chạy: trang vừa tải lại không biết turn_id của nó - phải chờ kết quả.
            "turn_id": entry.session.current_turn_id,
            # Thẻ đang chờ xác nhận: trang vừa tải lại dựng lại được nút Xác nhận / Từ chối.
            "pending_actions": entry.session.team.actions.pending(),
        })

        while time.monotonic() < deadline:
            if await http.is_disconnected():
                return
            # Không chờ quá hạn đóng kênh: frontend mở lại đúng nhịp (kèm token mới).
            happened = await _wait_events(bus, last, max(0.0, min(5.0, deadline - time.monotonic())))
            for event in happened:
                last = event["seq"]
                yield _sse(event["type"], event, event["seq"])
            if not happened:
                # Comment SSE giữ kết nối không bị proxy cắt vì im lặng.
                yield ": ping\n\n"

        # Chụp trạng thái TRƯỚC, rồi gửi nốt sự kiện còn lại: job vừa xong giữa hai lần đọc vẫn
        # có job_done trong luồng này, không bị một danh sách watching mới hơn che mất (frontend
        # thôi nghe trước khi nhận kết quả).
        watching = entry.session.watcher.active()
        auto = entry.session.watcher.auto_activate_map()
        auto_constraints = entry.session.watcher.auto_activate_constraints_map()
        pending_seq = bus.last_seq
        pending_actions = entry.session.team.actions.pending()
        for event in bus.since(last):
            last = event["seq"]
            yield _sse(event["type"], event, event["seq"])
        yield _sse("reconnect", {
            "after": last, "watching": watching, "auto_activate": auto, "auto_activate_constraints": auto_constraints,
            "pending_actions": pending_actions, "pending_seq": pending_seq,
        })

    return StreamingResponse(stream(), media_type="text/event-stream", headers=_SSE_HEADERS)


@router.post("/upload")
async def upload(request: Request) -> dict:
    """
    Nhận file dataset từ khung chat và đưa vào kho dataset của người dùng.

    Header: Authorization: Bearer <access_token> (kiểm TRƯỚC khi đọc body).
    Form (multipart): file, session_id (tuỳ chọn),
                      data_name (tuỳ chọn), data_type = classification | regression | time_series

    Giới hạn 20 MB được chặn HAI lớp, vì Starlette KHÔNG giới hạn dung lượng
    file (max_part_size của nó chỉ áp cho trường chữ):
      1. Content-Length, kiểm tra TRƯỚC khi đọc body - chặn sớm, rẻ.
      2. Đếm byte ngay khi nhận từ socket (_limit_body) - chặn cả khi client
         không gửi Content-Length hoặc gửi sai, trước khi kịp ghi xuống đĩa.
    """
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > service._MAX_UPLOAD_BODY:
        raise HTTPException(
            status_code=413,
            detail=f"File vượt giới hạn {uploads.MAX_UPLOAD_MB} MB.",
        )

    # Xác thực TRƯỚC khi nhận slot và đọc body (token ở header): người chưa đăng nhập không giữ được slot upload
    # bằng các kết nối gửi body thật chậm.
    access_token = _bearer_token(request)
    owner = await service._resolve_owner(access_token)

    if service._UPLOADS_IN_FLIGHT.locked():
        raise HTTPException(status_code=503, detail="Đang có quá nhiều tệp được tải lên, thử lại sau ít phút.")
    async with service._UPLOADS_IN_FLIGHT:
        return await service._read_and_store_upload(request, owner, access_token)


def _bearer_token(request: Request) -> str | None:
    """Token trong header `Authorization: Bearer <token>`, hoặc None."""
    scheme, _, token = (request.headers.get("authorization") or "").strip().partition(" ")
    token = token.strip()
    return token if scheme.lower() == "bearer" and token else None


@router.post("/token")
async def update_token(request: TokenRequest) -> dict:
    """
    Nhận access token mới ngay khi frontend vừa làm mới phiên đăng nhập.

    Token chỉ tới agent theo request: lượt chat kéo dài qua lúc token hết hạn
    (15 phút) mà chưa có job nào được theo dõi - nên /api/v1/agent/events chưa mở - thì
    agent cứ dùng token cũ và nhận 401 giữa lượt. Không chờ turn_lock: thay token
    giữa lượt chính là mục đích; lượt chat đọc token mỗi lần gọi API.
    """
    owner = await service._resolve_owner(request.access_token)
    entry = service._find_entry(request.session_id, owner)
    if entry is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên.")
    entry.touched = time.time()
    service._refresh_token(entry.session, request.access_token)
    return {"ok": True}


@router.post("/auto-activate")
async def auto_activate(request: AutoActivateRequest) -> dict:
    """
    Bật/tắt tự kích hoạt model khi một job đang chạy xong - nút "Huỷ tự kích hoạt" trên thẻ job.
    Không chờ turn_lock: đổi ý giữa lúc agent đang trả lời vẫn phải có hiệu lực ngay.
    """
    owner = await service._resolve_owner(request.access_token)
    entry = service._find_entry(request.session_id, owner)
    if entry is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên.")
    entry.touched = time.time()
    # Token vừa được xác minh là mới nhất: watcher dùng nó khi kích hoạt (token cũ có thể đã hết hạn).
    service._refresh_token(entry.session, request.access_token)
    # Cùng một đường (có khoá) với tool set_auto_activate; ghi mốc huỷ và báo Manager ở lượt sau.
    outcome = entry.session.team.change_auto_activate(request.job_id, request.enabled, by_button=True)
    if outcome == "in_progress":
        raise HTTPException(status_code=409, detail="Model đang được kích hoạt - không huỷ được nữa.")
    if outcome == "finished":
        raise HTTPException(status_code=409, detail="Lời hứa tự kích hoạt của job này đã xử lý xong hoặc đã hết hiệu lực.")
    if outcome != "ok":
        raise HTTPException(status_code=404, detail="Job không còn được theo dõi trong phiên này.")
    return {"ok": True, "job_id": request.job_id, "auto_activate": request.enabled}


@router.post("/cancel")
async def cancel_turn(request: CancelRequest) -> dict:
    """
    Nút Dừng: lượt đang chạy (hoặc đang xếp hàng) của phiên dừng ở ranh giới bước kế tiếp - trước
    lời gọi LLM tiếp theo của bất kỳ agent nào. Lời gọi LLM / tool ĐANG chạy không bị cắt ngang (tối đa
    AGENT_LLM_TIMEOUT); lượt kết thúc bằng turn_done như thường, kèm câu "Đã dừng theo yêu cầu".
    """
    owner = await service._resolve_owner(request.access_token)
    entry = service._find_entry(request.session_id, owner)
    if entry is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên.")
    entry.touched = time.time()
    if not entry.session.request_cancel(request.turn_id):
        return {"ok": False, "detail": "Không có lượt nào đang chạy."}
    return {"ok": True}


# Mã lỗi xác nhận -> HTTP: thẻ không có / sai mã là 404 / 403; đã xử lý / hết hạn là 409 (frontend cập nhật thẻ).
_ACTION_ERROR_STATUS = {"not_found": 404, "bad_token": 403, "expired": 409, "resolved": 409, "bad_option": 400}


@router.post("/confirm")
async def confirm_action(request: ConfirmRequest) -> dict:
    """
    Người dùng bấm Xác nhận / Từ chối trên thẻ hành động - đường DUY NHẤT để huấn luyện, bật / tắt
    model, bật tự kích hoạt. Kiểm chủ phiên (token người dùng qua backend), mã một lần của thẻ, hạn và trạng thái;
    team kiểm lại điều kiện của hành động rồi mới thực thi.

    Xác nhận giữ turn_lock: hành động đọc / ghi dữ liệu chuyển giữa các agent (config, job) - không chen giữa một
    lượt chat đang chạy. Từ chối thì không cần (không đổi gì ngoài thẻ).
    """
    owner = await service._resolve_owner(request.access_token)
    entry = service._find_entry(request.session_id, owner)
    if entry is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiên.")
    entry.touched = time.time()
    service._refresh_token(entry.session, request.access_token)
    team = entry.session.team
    # detail có `code` máy đọc được: frontend phân biệt "agent đang bận, bấm lại sau" (thẻ còn dùng được) với
    # "thẻ đã xử lý / hết hạn" (thẻ hết hiệu lực) - cả hai đều là 409.
    try:
        if request.decision == "reject":
            return team.reject_action(request.action_id, request.token)
        if not entry.turn_lock.acquire(blocking=False):
            raise HTTPException(status_code=409, detail={
                "code": "busy", "message": "Agent đang trả lời - đợi xong rồi bấm xác nhận lại.",
            })
        # Nhả khoá khi việc thực thi THẬT SỰ xong (callback của future trong thread), không ở finally của request:
        # client ngắt kết nối giữa chừng huỷ coroutine nhưng thread vẫn đang tạo job - lượt chat mới không được chen.
        try:
            work = service._TURN_POOL.submit(team.confirm_action, request.action_id, request.token, request.auto_activate)
        except BaseException:
            entry.turn_lock.release()
            raise
        work.add_done_callback(lambda _future: entry.turn_lock.release())
        return await asyncio.shield(asyncio.wrap_future(work))
    except ActionError as error:
        raise HTTPException(status_code=_ACTION_ERROR_STATUS.get(error.code, 409), detail={
            "code": error.code, "status": error.status, "message": str(error),
        }) from error


@router.post("/reset")
async def reset(request: ChatRequest) -> dict:
    owner = await service._resolve_owner(request.access_token)
    entry = service._find_entry(request.session_id, owner)
    if entry is None:
        return {"ok": False, "detail": "Không tìm thấy phiên."}
    # Reset giữa lượt chat sẽ xoá dữ liệu chuyển giữa các agent ngay lúc chúng
    # đang dùng (start_training mất config_id) và làm mất câu trả lời của lượt đó.
    if not entry.turn_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="Phiên đang xử lý một tin nhắn, thử lại sau khi xong.")
    try:
        entry.session.reset()
    finally:
        entry.turn_lock.release()
    return {"ok": True}
