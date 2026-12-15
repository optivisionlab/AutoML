"""
Model request/response của API agent (/api/v1/agent/*).
"""

# Standard libraries
from typing import Annotated, Literal

# Third party libraries
from pydantic import BaseModel, Field, StringConstraints


MAX_MESSAGE_CHARS = 20_000
MAX_TITLE_CHARS = 120
_MAX_ID_CHARS = 64
_MAX_TOKEN_CHARS = 8192


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=MAX_MESSAGE_CHARS)
    session_id: str | None = Field(default=None, max_length=_MAX_ID_CHARS)
    access_token: str | None = Field(default=None, max_length=_MAX_TOKEN_CHARS)
    # seq cuối frontend đã nhận. /api/v1/agent/chat/stream phát lại các sự kiện sau mốc
    # này - sự kiện nền (vd job_done) rơi vào lúc luồng /api/v1/agent/events đang chờ
    # kết nối lại không bị bỏ qua.
    after: int | None = None
    # Mã lượt do frontend tạo, server gắn lại vào turn_start / turn_done / turn_failed.
    turn_id: str | None = Field(default=None, max_length=64)


class ChatResponse(BaseModel):
    session_id: str
    reply: str
    # Tool các sub-agent đã gọi trong lượt này, theo thứ tự.
    tools: list[str]
    # Sub-agent Manager đã giao việc trong lượt này, theo thứ tự.
    agents: list[str]
    total_tokens: int
    # job_id đang được theo dõi nền.
    watching: list[str]
    # Thẻ đang chờ người dùng bấm xác nhận (kèm token) - client không nghe SSE vẫn xác nhận được.
    pending_actions: list[dict] = Field(default_factory=list)
    # seq của EventBus lúc chụp pending_actions: thẻ có action_pending mới hơn mốc này không bị coi là đã hết.
    pending_seq: int | None = None


class EventsRequest(BaseModel):
    session_id: str = Field(..., max_length=_MAX_ID_CHARS)
    access_token: str | None = Field(default=None, max_length=_MAX_TOKEN_CHARS)
    # seq của sự kiện cuối frontend đã nhận.
    after: int = 0


class AutoActivateRequest(BaseModel):
    session_id: str = Field(..., max_length=_MAX_ID_CHARS)
    access_token: str | None = Field(default=None, max_length=_MAX_TOKEN_CHARS)
    job_id: str = Field(..., min_length=1, max_length=64)
    enabled: bool


class TokenRequest(BaseModel):
    session_id: str = Field(..., max_length=_MAX_ID_CHARS)
    access_token: str | None = Field(default=None, max_length=_MAX_TOKEN_CHARS)


class CancelRequest(BaseModel):
    session_id: str = Field(..., max_length=_MAX_ID_CHARS)
    access_token: str | None = Field(default=None, max_length=_MAX_TOKEN_CHARS)
    # Lượt muốn dừng (frontend biết turn_id của lượt nó gửi): không khớp lượt đang chạy thì không dừng gì.
    turn_id: str | None = Field(default=None, max_length=64)


class ConfirmRequest(BaseModel):
    session_id: str = Field(..., max_length=_MAX_ID_CHARS)
    access_token: str | None = Field(default=None, max_length=_MAX_TOKEN_CHARS)
    action_id: str = Field(..., min_length=1, max_length=64)
    # Mã một lần của thẻ - chỉ có trong sự kiện action_pending gửi frontend, LLM không bao giờ thấy.
    token: str = Field(..., min_length=1, max_length=128)
    decision: Literal["confirm", "reject"]
    # Thẻ huấn luyện có đề nghị tự kích hoạt: người dùng chọn nút "huấn luyện + tự kích hoạt".
    auto_activate: bool | None = None


# ---------------------------------------------------------------- lịch sử phiên (GET/PATCH/DELETE /sessions)


class SessionSummary(BaseModel):
    """Siêu dữ liệu một phiên ở thanh bên (không có snapshot)."""

    session_id: str
    title: str
    # Câu trả lời cuối của agent, một dòng, tối đa 160 ký tự.
    preview: str
    created_at: float
    # Lần dùng cuối (mỗi lượt, mỗi kết quả job): thứ tự ở thanh bên.
    updated_at: float
    turn_count: int
    # Đang chạy một lượt, hoặc có job đang được theo dõi (trong RAM hoặc trong tbl_AgentWatch).
    active: bool


class SessionList(BaseModel):
    items: list[SessionSummary]
    # `before` của trang sau (= updated_at của phiên cuối trang này); None khi không còn trang sau.
    next_before: float | None = None


class SessionEvents(BaseModel):
    # Sự kiện đúng dạng của EventBus ({seq, type, time, ...}), seq tăng dần.
    events: list[dict]
    # seq của sự kiện cuối trang (trang rỗng: chính `after`) - `after` của trang sau.
    last_seq: int
    has_more: bool


class RenameRequest(BaseModel):
    # Bỏ khoảng trắng hai đầu TRƯỚC khi kiểm độ dài: chỉ có khoảng trắng là 422.
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_TITLE_CHARS)]
