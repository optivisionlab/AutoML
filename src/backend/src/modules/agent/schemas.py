"""
Model request/response của API agent (/api/v1/agent/*).
"""

# Standard libraries
from typing import Literal

# Third party libraries
from pydantic import BaseModel, Field


MAX_MESSAGE_CHARS = 20_000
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
