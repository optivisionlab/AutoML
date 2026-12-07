"""
Giới hạn kích thước body cho các route agent (/api/v1/agent/*).
"""

# Standard libraries
import json


# Body JSON (mọi endpoint agent trừ upload): chặn TRƯỚC khi FastAPI đọc body và trước khi kiểm token,
# người chưa đăng nhập không làm server hết RAM được bằng một body vài GB.
MAX_JSON_BODY_BYTES = 256 * 1024


# Middleware gắn cho CẢ backend (src/main.py) nhưng chỉ áp cho route agent: upload dataset và mọi route
# khác của backend đi thẳng.
AGENT_PATH_PREFIX = "/api/v1/agent"
_UPLOAD_PATH = AGENT_PATH_PREFIX + "/upload"


class AgentBodyLimitMiddleware:
    """
    Middleware ASGI: body của mọi endpoint agent (trừ /api/v1/agent/upload có giới hạn riêng) tối đa
    MAX_JSON_BODY_BYTES. Đọc và đếm body TRƯỚC khi FastAPI parse JSON (vốn chạy trước handler kiểm
    token), vượt trần thì trả 413 ngay - kể cả gửi chunked không có Content-Length.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path") or ""
        if scope["type"] != "http" or not path.startswith(AGENT_PATH_PREFIX + "/") or path == _UPLOAD_PATH:
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers") or [])
        declared = headers.get(b"content-length", b"")
        if declared.isdigit() and int(declared) > MAX_JSON_BODY_BYTES:
            return await self._too_large(send)
        chunks, size, more = [], 0, True
        while more:
            message = await receive()
            if message["type"] != "http.request":
                return  # client ngắt giữa chừng
            chunk = message.get("body", b"")
            size += len(chunk)
            if size > MAX_JSON_BODY_BYTES:
                return await self._too_large(send)
            chunks.append(chunk)
            more = message.get("more_body", False)
        replayed = False

        async def replay():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": b"".join(chunks), "more_body": False}
            return await receive()  # sau body: chờ http.disconnect như bình thường (SSE cần)

        return await self.app(scope, replay, send)

    @staticmethod
    async def _too_large(send):
        body = json.dumps({"detail": f"Request quá lớn (tối đa {MAX_JSON_BODY_BYTES // 1024} KB)."}).encode()
        await send({"type": "http.response.start", "status": 413,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})
