"""
Client cho Ollama tự host, gọi API gốc `/api/chat`.

Agent nói chuẩn OpenAI Chat Completions (`client.chat.completions.create`). Ollama cũng có `/v1` chuẩn OpenAI,
nhưng server tự host thường chỉ mở `/api/*`, và qua `/v1` KHÔNG đặt được độ dài context theo từng request - Ollama
mặc định chỉ vài nghìn token và cắt prompt không báo lỗi, trong khi một lượt của agent cần hàng chục nghìn. API gốc
nhận `options.num_ctx` và `keep_alive` trong từng request, nên agent tự đặt được mà không cần vào server.

OllamaClient phơi đúng giao diện engine đang dùng: nhận request dạng OpenAI, đổi sang dạng Ollama, gọi /api/chat,
đổi kết quả về `ChatCompletion` của thư viện openai. Engine (vòng tool, đếm token, thử lại) không đổi gì.

HTTP đi qua `openai.OpenAI(...).post()` (client đã che bí mật - providers._sanitized) thay vì tự gọi httpx: lỗi HTTP
ra đúng các lớp openai.*Error có `status_code` và header `Retry-After`, lỗi mạng / timeout ra `APIConnectionError` /
`APITimeoutError` - vòng thử lại của agent_openai.create_completion và describe_error dùng lại nguyên.

Ollama không báo lỗi khi prompt dài hơn num_ctx mà âm thầm bỏ bớt tin nhắn cũ - agent "quên" mà không ai biết.
Vì vậy trước khi gửi, client ước lượng prompt (cùng cách engine ước lượng, ~3 ký tự / token); vượt num_ctx (trừ phần
chừa cho câu trả lời) thì raise lỗi 400 "context_length_exceeded" như provider khác - engine nhận ra
(is_context_overflow), rút gọn lịch sử rồi chạy lại.

Cấu hình (đọc mỗi request, trong .env):
    OLLAMA_NUM_CTX     độ dài context gửi kèm (token), mặc định 65536
    OLLAMA_KEEP_ALIVE  thời gian giữ model trong bộ nhớ sau lời gọi, mặc định "30m"; số nguyên = số giây (-1 = mãi)
"""

# Standard libraries
import json
import logging
import os
import re
import time
import uuid
from types import SimpleNamespace

# Third party libraries
import httpx
import openai
from openai.types.chat import ChatCompletion


_log = logging.getLogger(__name__)

DEFAULT_NUM_CTX = 65536
DEFAULT_KEEP_ALIVE = "30m"
# Phần context chừa cho câu trả lời (và template chat của model): tối đa 8192 token, không quá 1/8 num_ctx.
_REPLY_RESERVE_MAX = 8192


class OllamaResponseError(RuntimeError):
    """Server trả 200 nhưng không phải kết quả /api/chat (vd trang HTML của proxy đăng nhập)."""


def native_base_url(url: str) -> str:
    """`https://host`, `https://host/api`, `https://host/v1` (có / không `/` cuối) -> `https://host/api`."""
    base = url.strip().rstrip("/")
    base = re.sub(r"/(api|v1)$", "", base)
    return f"{base}/api"


def num_ctx() -> int:
    """OLLAMA_NUM_CTX: số nguyên dương, không đặt hoặc sai thì 65536."""
    raw = (os.getenv("OLLAMA_NUM_CTX") or "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else DEFAULT_NUM_CTX


def keep_alive() -> int | str:
    """
    OLLAMA_KEEP_ALIVE: chuỗi thời lượng ("30m", "2h") hoặc số giây ("-1" = giữ mãi), không đặt thì "30m".

    Số phải gửi dạng số: Ollama đọc chuỗi bằng time.ParseDuration của Go, chuỗi "-1" (không đơn vị) bị từ chối.
    """
    raw = (os.getenv("OLLAMA_KEEP_ALIVE") or "").strip()
    if not raw:
        return DEFAULT_KEEP_ALIVE
    return int(raw) if re.fullmatch(r"-?\d+", raw) else raw


def _text(content) -> str:
    """content của OpenAI có thể là chuỗi, None hoặc list phần (chỉ lấy phần chữ)."""
    if content is None:
        return ""
    if isinstance(content, list):
        return "".join(part.get("text", "") for part in content if isinstance(part, dict))
    return str(content)


def _arguments(raw) -> dict:
    """arguments của OpenAI là chuỗi JSON; Ollama cần object. Hỏng thì {} - lượt đó agent đã báo lỗi cho LLM."""
    if isinstance(raw, dict):
        return raw
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def to_ollama_messages(messages: list[dict]) -> list[dict]:
    """
    Lịch sử chuẩn OpenAI -> Ollama. Không sửa list gốc (engine giữ nó làm lịch sử).

    Tool message của Ollama cần `tool_name` (OpenAI chỉ có `tool_call_id`): tra từ các tool_calls trước đó.
    """
    names: dict[str, str] = {}
    converted = []
    for message in messages:
        role = message.get("role")
        if role == "assistant" and message.get("tool_calls"):
            calls = []
            for call in message["tool_calls"]:
                function = call.get("function") or {}
                if call.get("id"):
                    names[call["id"]] = function.get("name") or ""
                entry = {"function": {"name": function.get("name") or "", "arguments": _arguments(function.get("arguments"))}}
                if call.get("id"):
                    entry = {"id": call["id"], **entry}
                calls.append(entry)
            converted.append({"role": "assistant", "content": _text(message.get("content")), "tool_calls": calls})
        elif role == "tool":
            entry = {"role": "tool", "content": _text(message.get("content"))}
            call_id = message.get("tool_call_id")
            if call_id in names:
                entry["tool_name"] = names[call_id]
            if call_id:
                entry["tool_call_id"] = call_id
            converted.append(entry)
        else:
            converted.append({"role": role, "content": _text(message.get("content"))})
    return converted


def to_ollama_request(model: str, messages: list[dict], tools=None, tool_choice=None, temperature=None,
                      max_tokens=None) -> dict:
    """Body cho POST /api/chat (không stream)."""
    options: dict = {"num_ctx": num_ctx()}
    if temperature is not None:
        options["temperature"] = temperature
    if max_tokens is not None:
        options["num_predict"] = max_tokens
    body = {
        "model": model,
        "messages": to_ollama_messages(messages),
        "stream": False,
        "options": options,
        "keep_alive": keep_alive(),
    }
    # Ollama không có tool_choice: "none" (xin trả lời bằng chữ) = không gửi tool nào.
    if tools and tool_choice != "none":
        body["tools"] = tools
    return body


def prompt_budget(context: int) -> int:
    """Số token prompt tối đa với num_ctx = context (phần còn lại chừa cho câu trả lời)."""
    return context - min(_REPLY_RESERVE_MAX, context // 8)


def estimate_prompt_tokens(body: dict) -> int:
    """Ước lượng token của messages + tools (~3 ký tự / token, như agent_openai.estimate_tokens)."""
    payload = [body.get("messages") or [], body.get("tools") or []]
    return len(json.dumps(payload, ensure_ascii=False, default=str)) // 3


def _context_overflow(estimate: int, context: int, url: str) -> openai.BadRequestError:
    message = (
        f"context_length_exceeded: prompt ước lượng ~{estimate} token vượt context Ollama (num_ctx={context}, "
        f"tối đa ~{prompt_budget(context)} cho prompt). Tăng OLLAMA_NUM_CTX hoặc hạ AGENT_HISTORY_TOKEN_BUDGET."
    )
    response = httpx.Response(400, request=httpx.Request("POST", url))
    return openai.BadRequestError(message, response=response, body={"error": message})


def to_chat_completion(data) -> ChatCompletion:
    """Kết quả /api/chat -> ChatCompletion. Bỏ `thinking`: gửi ngược lại ở lượt sau chỉ làm phình context."""
    message = data.get("message") if isinstance(data, dict) else None
    if not isinstance(message, dict):
        detail = data.get("error") if isinstance(data, dict) and data.get("error") else str(data)[:200]
        raise OllamaResponseError(
            f"Ollama không trả kết quả /api/chat hợp lệ (thiếu 'message'): {detail!r}. "
            "Kiểm tra OLLAMA_BASE_URL có trỏ đúng server Ollama (không phải trang của proxy)."
        )
    calls = []
    for call in message.get("tool_calls") or []:
        function = call.get("function") or {}
        arguments = function.get("arguments")
        calls.append({
            "id": call.get("id") or f"call_{uuid.uuid4().hex[:12]}",
            "type": "function",
            "function": {
                "name": function.get("name") or "",
                "arguments": arguments if isinstance(arguments, str) else json.dumps(arguments or {}, ensure_ascii=False),
            },
        })
    reply = {"role": "assistant", "content": message.get("content") or ""}
    if calls:
        reply["tool_calls"] = calls
    finish = "tool_calls" if calls else ("length" if data.get("done_reason") == "length" else "stop")
    choices = [{"index": 0, "message": reply, "finish_reason": finish}]

    usage = None
    prompt, completion = data.get("prompt_eval_count"), data.get("eval_count")
    # Thiếu số token prompt thì để engine tự ước lượng cả lời gọi (prompt = 0 làm trần token của lượt đếm hụt).
    if prompt is not None:
        # prompt_eval_count là TỔNG token đầu vào; prompt_eval_cached_count là phần trong đó lấy từ cache.
        usage = {"prompt_tokens": prompt, "completion_tokens": completion or 0,
                 "total_tokens": prompt + (completion or 0)}
        if data.get("prompt_eval_cached_count") is not None:
            usage["prompt_tokens_details"] = {"cached_tokens": data["prompt_eval_cached_count"]}

    return ChatCompletion.model_validate({
        "id": f"ollama-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": data.get("model") or "",
        "choices": choices,
        "usage": usage,
    })


class OllamaClient:
    """
    `client.chat.completions.create(**request_openai)` -> ChatCompletion, gọi qua `/api/chat` của Ollama.

    http: client openai.OpenAI có base_url = `<gốc>/api` (providers.build_client dựng, đã che bí mật).
    """

    def __init__(self, http):
        self.http = http
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    def _create(self, *, model: str, messages: list[dict], tools=None, tool_choice=None, temperature=None,
                max_tokens=None, timeout=None, **_ignored) -> ChatCompletion:
        body = to_ollama_request(model, messages, tools=tools, tool_choice=tool_choice, temperature=temperature,
                                 max_tokens=max_tokens)
        context = body["options"]["num_ctx"]
        estimate = estimate_prompt_tokens(body)
        if estimate > prompt_budget(context):
            raise _context_overflow(estimate, context, f"{self.http.base_url}chat")
        options = {"timeout": timeout} if timeout is not None else {}
        data = self.http.post("/chat", body=body, cast_to=object, options=options)
        used = (data.get("prompt_eval_count") or 0) + (data.get("eval_count") or 0) if isinstance(data, dict) else 0
        if used >= context:
            # Ước lượng ~3 ký tự / token có thể hụt (tiếng Việt tốn token hơn): báo để chỉnh cấu hình.
            _log.warning("Ollama dùng hết context (%s / num_ctx=%s token): prompt có thể đã bị cắt - tăng "
                         "OLLAMA_NUM_CTX hoặc hạ AGENT_HISTORY_TOKEN_BUDGET", used, context)
        return to_chat_completion(data)
