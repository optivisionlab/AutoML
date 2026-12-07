"""Agent chạy trong backend: route nằm dưới /api/v1/agent, middleware không đụng route khác, không cần key LLM."""
import asyncio

import src.main
from src.config.settings import settings
from src.modules.agent import middlewares

AGENT_PATHS = {
    "/api/v1/agent/health", "/api/v1/agent/chat", "/api/v1/agent/chat/stream", "/api/v1/agent/events",
    "/api/v1/agent/upload", "/api/v1/agent/token", "/api/v1/agent/auto-activate", "/api/v1/agent/cancel",
    "/api/v1/agent/confirm", "/api/v1/agent/reset",
}
LLM_KEYS = ("GEMINI_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AZURE_OPENAI_API_KEY", "FPT_API_KEY")


def _run_middleware(path: str, body: bytes) -> tuple:
    """Cho body (2 chunk) qua AgentBodyLimitMiddleware: ("passed", số byte app phía sau nhận) hoặc (status, None)."""
    received = {"bytes": 0}

    async def inner(scope, receive, send):
        while True:
            message = await receive()
            received["bytes"] += len(message.get("body", b""))
            if not message.get("more_body"):
                break
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    half = len(body) // 2
    messages = [
        {"type": "http.request", "body": body[:half], "more_body": True},
        {"type": "http.request", "body": body[half:], "more_body": False},
    ]
    sent = []

    async def receive():
        return messages.pop(0) if messages else {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "path": path, "headers": []}
    asyncio.run(middlewares.AgentBodyLimitMiddleware(inner)(scope, receive, send))
    status = sent[0]["status"]
    return ("passed", received["bytes"]) if status == 200 else (status, None)


def test_agent_routes_live_under_api_v1():
    # FastAPI 0.141 gói router đã include thành _IncludedRouter (không có .path): đọc từ OpenAPI.
    paths = set(src.main.app.openapi()["paths"])
    assert AGENT_PATHS <= paths
    assert not any(path.startswith("/agent") for path in paths)


def test_body_limit_ignores_non_agent_paths():
    one_mb = b"x" * (1024 * 1024)
    for path in ("/api/v1/datasets/upload", "/api/v1/agent/upload", "/api/v1/agentx", "/"):
        assert _run_middleware(path, one_mb) == ("passed", len(one_mb))
    assert _run_middleware("/api/v1/agent/chat", b"x" * (300 * 1024)) == (413, None)
    assert _run_middleware("/api/v1/agent/chat", b"x" * 1024) == ("passed", 1024)


def test_backend_starts_without_llm_keys(test_client, monkeypatch):
    for key in LLM_KEYS:
        monkeypatch.setenv(key, "")
    monkeypatch.setattr(settings.AGENT, "LLM_PROVIDER", "google")
    assert test_client.get("/").status_code == 200
    health = test_client.get("/api/v1/agent/health")
    assert health.status_code == 200
    assert health.json()["status"] == "degraded" and health.json()["llm_ready"] is False


def test_agent_413_keeps_cors_headers():
    # Như server agent cũ: 413 vẫn mang header CORS, trình duyệt đọc được "Request quá lớn" thay vì lỗi mạng.
    import httpx
    from src.config import settings

    origin = settings.BACKEND_CORS_ORIGINS[0]
    big = {"message": "x" * (middlewares.MAX_JSON_BODY_BYTES + 10)}

    async def send():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=src.main.app), base_url="http://agent") as client:
            return await client.post("/api/v1/agent/chat", json=big, headers={"Origin": origin})

    response = asyncio.run(send())
    assert response.status_code == 413
    assert response.headers.get("access-control-allow-origin") == origin
