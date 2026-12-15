"""Provider `ollama`: agent gọi thẳng /api/chat của Ollama. Server Ollama giả bằng httpx.MockTransport (offline)."""

# Standard libraries
import json

# Third party libraries
import httpx
import openai
import pytest

# Local modules
from src.config.settings import settings
from src.modules.agent.clients import ollama, providers
from src.modules.agent.engine import agent_openai


BASE = "http://ollama.test/api"


def _reply(content="", tool_calls=None, **extra) -> dict:
    message = {"role": "assistant", "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    return {"model": "mimo-v2.6", "created_at": "2026-12-15T07:43:58Z", "message": message, "done": True,
            "done_reason": "stop", **extra}


class FakeOllama:
    """Trả lần lượt các response đã soạn, ghi lại body mỗi request."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests: list[dict] = []
        self.headers: list[httpx.Headers] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/chat"
        self.requests.append(json.loads(request.content))
        self.headers.append(request.headers)
        response = self.responses.pop(0)
        return response if isinstance(response, httpx.Response) else httpx.Response(200, json=response)

    def client(self, api_key="ollama", wrap=openai.OpenAI) -> ollama.OllamaClient:
        http = wrap(api_key=api_key, base_url=BASE, max_retries=0,
                    http_client=httpx.Client(transport=httpx.MockTransport(self.handler)))
        return ollama.OllamaClient(http)


USER = [{"role": "user", "content": "Thời tiết Hà Nội thế nào?"}]
WEATHER_TOOL = {"type": "function", "function": {
    "name": "get_weather", "description": "Lấy thời tiết",
    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
}}


# ------------------------------------------------------------------ response -> ChatCompletion

def test_text_reply_becomes_a_chat_completion_with_usage():
    fake = FakeOllama(_reply("Xin chào", thinking="suy nghĩ dài", prompt_eval_count=120,
                             prompt_eval_cached_count=100, eval_count=7))
    response = fake.client().chat.completions.create(model="mimo-v2.6", messages=USER)

    message = agent_openai.first_message(response)
    assert message.content == "Xin chào"
    assert response.choices[0].finish_reason == "stop"
    assert response.model == "mimo-v2.6"
    # prompt_eval_count là TỔNG token đầu vào; phần lấy từ cache chỉ là một phần trong đó.
    assert (response.usage.prompt_tokens, response.usage.completion_tokens, response.usage.total_tokens) == (120, 7, 127)
    assert agent_openai.cached_prompt_tokens(response.usage) == 100
    # thinking không được gửi ngược lại ở lượt sau (không phình context).
    assert "thinking" not in agent_openai._assistant_message(message)


def test_tool_calls_come_back_in_openai_shape():
    fake = FakeOllama(_reply(tool_calls=[{"function": {"index": 0, "name": "get_weather", "arguments": {"city": "Hà Nội"}}}]))
    response = fake.client().chat.completions.create(model="mimo-v2.6", messages=USER, tools=[WEATHER_TOOL],
                                                     tool_choice="auto")

    call = agent_openai.first_message(response).tool_calls[0]
    assert call.function.name == "get_weather"
    assert json.loads(call.function.arguments) == {"city": "Hà Nội"}
    assert "Hà Nội" in call.function.arguments          # không bị escape thành \u...
    assert call.id.startswith("call_")
    assert response.choices[0].finish_reason == "tool_calls"


def test_tool_call_ids_from_ollama_are_kept_and_generated_ones_are_unique():
    fake = FakeOllama(_reply(tool_calls=[
        {"id": "call_rstbjkm5", "function": {"name": "get_weather", "arguments": {"city": "A"}}},
        {"function": {"name": "get_weather", "arguments": {"city": "B"}}},
        {"function": {"name": "get_weather", "arguments": {"city": "C"}}},
    ]))
    calls = agent_openai.first_message(fake.client().chat.completions.create(model="m", messages=USER)).tool_calls
    assert calls[0].id == "call_rstbjkm5"
    assert len({call.id for call in calls}) == 3


def test_truncated_reply_reports_length():
    fake = FakeOllama({**_reply("dở dang"), "done_reason": "length"})
    assert fake.client().chat.completions.create(model="m", messages=USER).choices[0].finish_reason == "length"


def test_reply_without_counts_has_no_usage_so_the_agent_estimates():
    fake = FakeOllama(_reply("ok"))
    response = fake.client().chat.completions.create(model="m", messages=USER)
    assert response.usage is None
    assert agent_openai.usage_or_estimate(response, USER).prompt_tokens > 0


@pytest.mark.parametrize("body", [
    {"model": "m", "done": True},
    httpx.Response(200, headers={"content-type": "text/html"}, text="<html>Đăng nhập proxy</html>"),
])
def test_reply_that_is_not_an_ollama_chat_reply_raises_a_clear_error(body):
    fake = FakeOllama(body)
    with pytest.raises(ollama.OllamaResponseError, match="Ollama"):
        fake.client().chat.completions.create(model="m", messages=USER)


def test_reply_without_prompt_count_lets_the_agent_estimate_the_prompt():
    fake = FakeOllama(_reply("ok", eval_count=5))
    response = fake.client().chat.completions.create(model="m", messages=USER)
    assert response.usage is None
    assert agent_openai.usage_or_estimate(response, USER).prompt_tokens > 0


def test_tool_call_with_null_name_does_not_break_the_reply():
    fake = FakeOllama(_reply(tool_calls=[{"function": {"name": None, "arguments": {}}}]))
    call = agent_openai.first_message(fake.client().chat.completions.create(model="m", messages=USER)).tool_calls[0]
    assert call.function.name == ""


# ------------------------------------------------------------------ request OpenAI -> Ollama

def test_request_sends_context_window_keep_alive_and_temperature(monkeypatch):
    monkeypatch.setenv("OLLAMA_NUM_CTX", "32768")
    monkeypatch.setenv("OLLAMA_KEEP_ALIVE", "-1")
    fake = FakeOllama(_reply("ok"))
    fake.client().chat.completions.create(model="mimo-v2.6", messages=USER, temperature=0.2, timeout=30)

    body = fake.requests[0]
    assert body["model"] == "mimo-v2.6"
    assert body["stream"] is False
    assert body["options"] == {"num_ctx": 32768, "temperature": 0.2}
    assert body["keep_alive"] == -1                     # số giây: Ollama không nhận chuỗi "-1"
    assert body["messages"] == USER


@pytest.mark.parametrize("raw", [None, "", "abc", "0", "-5"])
def test_context_window_defaults_when_unset_or_invalid(monkeypatch, raw):
    if raw is None:
        monkeypatch.delenv("OLLAMA_NUM_CTX", raising=False)
    else:
        monkeypatch.setenv("OLLAMA_NUM_CTX", raw)
    monkeypatch.delenv("OLLAMA_KEEP_ALIVE", raising=False)
    fake = FakeOllama(_reply("ok"))
    fake.client().chat.completions.create(model="m", messages=USER)
    assert fake.requests[0]["options"] == {"num_ctx": 65536}
    assert fake.requests[0]["keep_alive"] == "30m"


def test_history_with_tool_calls_is_converted_for_ollama():
    history = [
        {"role": "system", "content": "Bạn là trợ lý"},
        *USER,
        {"role": "assistant", "content": "", "tool_calls": [{
            "id": "call_1", "type": "function",
            "function": {"name": "get_weather", "arguments": "{\"city\": \"Hà Nội\"}"},
        }]},
        {"role": "tool", "tool_call_id": "call_1", "content": "{\"ok\": true, \"temp\": 30}"},
    ]
    fake = FakeOllama(_reply("30 độ"))
    fake.client().chat.completions.create(model="m", messages=history, tools=[WEATHER_TOOL], tool_choice="auto")

    sent = fake.requests[0]["messages"]
    assert sent[:2] == history[:2]
    assert sent[2]["tool_calls"][0]["function"] == {"name": "get_weather", "arguments": {"city": "Hà Nội"}}
    assert sent[3] == {"role": "tool", "content": "{\"ok\": true, \"temp\": 30}", "tool_name": "get_weather",
                       "tool_call_id": "call_1"}
    assert fake.requests[0]["tools"] == [WEATHER_TOOL]
    assert history[2]["tool_calls"][0]["function"]["arguments"] == "{\"city\": \"Hà Nội\"}"   # không sửa list gốc


def test_invalid_tool_arguments_in_history_do_not_break_the_request():
    history = [*USER, {"role": "assistant", "content": None, "tool_calls": [
        {"id": "c", "type": "function", "function": {"name": "get_weather", "arguments": "{hỏng"}}]},
        {"role": "tool", "tool_call_id": "c", "content": "lỗi"}]
    fake = FakeOllama(_reply("ok"))
    fake.client().chat.completions.create(model="m", messages=history)
    assert fake.requests[0]["messages"][1] == {"role": "assistant", "content": "", "tool_calls": [
        {"id": "c", "function": {"name": "get_weather", "arguments": {}}}]}


def test_tool_choice_none_sends_no_tools():
    fake = FakeOllama(_reply("báo cáo"))
    fake.client().chat.completions.create(model="m", messages=USER, tools=[WEATHER_TOOL], tool_choice="none")
    assert "tools" not in fake.requests[0]


# ------------------------------------------------------------------ lỗi HTTP: cùng lớp lỗi openai -> thử lại như cũ

def test_rate_limit_is_a_retryable_openai_error_with_retry_after():
    fake = FakeOllama(httpx.Response(429, headers={"retry-after": "3"}, json={"error": "server busy"}))
    with pytest.raises(openai.RateLimitError) as error:
        fake.client().chat.completions.create(model="m", messages=USER)
    assert error.value.status_code == 429
    assert agent_openai._retry_delay(error.value, 0) == 3.0


def test_unknown_model_is_not_retried():
    fake = FakeOllama(httpx.Response(404, json={"error": "model 'x' not found"}))
    with pytest.raises(openai.NotFoundError) as error:
        fake.client().chat.completions.create(model="x", messages=USER)
    assert "not found" in str(error.value.body)


def test_server_error_is_retried_by_create_completion():
    fake = FakeOllama(httpx.Response(502, json={"error": "bad gateway"}), _reply("ok"))
    response = agent_openai.create_completion(fake.client(), model="m", messages=USER)
    assert agent_openai.first_message(response).content == "ok"
    assert len(fake.requests) == 2


def test_per_attempt_timeout_reaches_the_http_request():
    seen = []

    def handler(request):
        seen.append(request.extensions["timeout"])
        raise httpx.ReadTimeout("chậm", request=request)

    http = openai.OpenAI(api_key="ollama", base_url=BASE, max_retries=0,
                         http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    with pytest.raises(openai.APITimeoutError):
        ollama.OllamaClient(http).chat.completions.create(model="m", messages=USER, timeout=30)
    assert seen[0]["read"] == 30


def test_connection_error_is_retried_by_create_completion():
    attempts = []

    def handler(request):
        attempts.append(request)
        if len(attempts) == 1:
            raise httpx.ConnectError("không kết nối được", request=request)
        return httpx.Response(200, json=_reply("ok"))

    http = openai.OpenAI(api_key="ollama", base_url=BASE, max_retries=0,
                         http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    response = agent_openai.create_completion(ollama.OllamaClient(http), model="m", messages=USER)
    assert agent_openai.first_message(response).content == "ok"
    assert len(attempts) == 2


# ------------------------------------------------------------------ prompt vượt num_ctx: báo như provider khác

def test_prompt_larger_than_the_context_window_is_reported_as_context_overflow(monkeypatch):
    monkeypatch.setenv("OLLAMA_NUM_CTX", "4096")
    fake = FakeOllama(_reply("không được gọi"))
    long_history = [{"role": "user", "content": "x" * 3 * 4096}]
    with pytest.raises(openai.BadRequestError) as error:
        fake.client().chat.completions.create(model="m", messages=long_history)
    assert fake.requests == []                          # Ollama sẽ cắt prompt im lặng: không gửi
    # Engine nhận ra đúng như lỗi context của provider khác -> rút gọn lịch sử rồi chạy lại.
    assert agent_openai.is_context_overflow(error.value)


def test_tool_schemas_count_toward_the_context_window(monkeypatch):
    monkeypatch.setenv("OLLAMA_NUM_CTX", "4096")
    big_tool = {"type": "function", "function": {"name": "t", "description": "d" * 3 * 4096, "parameters": {}}}
    with pytest.raises(openai.BadRequestError):
        FakeOllama(_reply("x")).client().chat.completions.create(model="m", messages=USER, tools=[big_tool])
    # tool_choice="none" không gửi tool -> không tính.
    fake = FakeOllama(_reply("ok"))
    fake.client().chat.completions.create(model="m", messages=USER, tools=[big_tool], tool_choice="none")
    assert len(fake.requests) == 1


def test_prompt_that_fits_is_sent(monkeypatch):
    monkeypatch.setenv("OLLAMA_NUM_CTX", "4096")
    fake = FakeOllama(_reply("ok"))
    fake.client().chat.completions.create(model="m", messages=[{"role": "user", "content": "x" * 3 * 2000}])
    assert len(fake.requests) == 1


def test_reply_that_used_the_whole_context_is_logged(monkeypatch, caplog):
    monkeypatch.setenv("OLLAMA_NUM_CTX", "4096")
    fake = FakeOllama(_reply("ok", prompt_eval_count=4000, eval_count=96))
    with caplog.at_level("WARNING", logger=ollama.__name__):
        fake.client().chat.completions.create(model="m", messages=USER)
    assert "OLLAMA_NUM_CTX" in caplog.text


def test_api_key_is_sent_as_bearer_and_redacted_from_errors(monkeypatch):
    monkeypatch.setenv("OLLAMA_API_KEY", "ollama-secret-123456")
    fake = FakeOllama(httpx.Response(401, json={"error": "bad key ollama-secret-123456"}))
    client = fake.client(api_key="ollama-secret-123456", wrap=providers._sanitized(openai.OpenAI))
    with pytest.raises(openai.AuthenticationError) as error:
        client.chat.completions.create(model="m", messages=USER)
    assert fake.headers[0]["authorization"] == "Bearer ollama-secret-123456"
    assert "ollama-secret" not in str(error.value) and "ollama-secret" not in json.dumps(error.value.body)


# ------------------------------------------------------------------ cấu hình provider

@pytest.mark.parametrize("url", [
    "https://llm.example.org", "https://llm.example.org/", "https://llm.example.org/api",
    "https://llm.example.org/api/", "https://llm.example.org/v1", " https://llm.example.org/v1/ ",
])
def test_base_url_is_normalized_to_the_native_api(url):
    assert ollama.native_base_url(url) == "https://llm.example.org/api"


@pytest.fixture
def ollama_env(monkeypatch):
    monkeypatch.setattr(settings.AGENT, "LLM_MODEL", None)
    monkeypatch.setenv("OLLAMA_BASE_URL", "https://llm.example.org/")
    monkeypatch.delenv("OLLAMA_API_KEY", raising=False)
    return monkeypatch


def test_resolve_ollama_without_api_key(ollama_env):
    config = providers.resolve("ollama", "mimo-v2.6")
    assert (config.name, config.kind, config.model) == ("ollama", "ollama", "mimo-v2.6")
    assert config.base_url == "https://llm.example.org/api"
    assert config.api_key == "ollama"


def test_resolve_ollama_uses_the_api_key_when_set(ollama_env):
    ollama_env.setenv("OLLAMA_API_KEY", "k-123456")
    assert providers.resolve("ollama", "mimo-v2.6").api_key == "k-123456"
    assert "OLLAMA_API_KEY" in providers._SECRET_ENVS


def test_resolve_ollama_requires_base_url(ollama_env):
    ollama_env.delenv("OLLAMA_BASE_URL")
    with pytest.raises(RuntimeError, match="OLLAMA_BASE_URL"):
        providers.resolve("ollama", "mimo-v2.6")


def test_resolve_ollama_requires_model(ollama_env):
    with pytest.raises(RuntimeError, match="LLM_MODEL"):
        providers.resolve("ollama")


def test_build_client_returns_an_ollama_client(ollama_env):
    client = providers.build_client(providers.resolve("ollama", "mimo-v2.6"))
    assert isinstance(client, ollama.OllamaClient)
    assert str(client.http.base_url) == "https://llm.example.org/api/"
    assert client.http.max_retries == 0                 # thử lại nằm ở create_completion, không ở SDK
    assert client.http.timeout == providers.llm_timeout()
    assert "ollama" in providers.SUPPORTED


# ------------------------------------------------------------------ một vòng agent thật qua server giả

def test_tool_loop_runs_end_to_end_against_ollama():
    fake = FakeOllama(
        _reply(tool_calls=[{"function": {"name": "get_weather", "arguments": {"city": "Hà Nội"}}}],
               prompt_eval_count=50, eval_count=10),
        _reply("Hà Nội đang 30 độ.", prompt_eval_count=80, eval_count=8),
    )
    seen = []

    def get_weather(api, city):
        seen.append(city)
        return {"ok": True, "temp": 30}

    usage = agent_openai._new_usage()
    reply = agent_openai.run_tool_loop(
        fake.client(), "mimo-v2.6", [*USER], [WEATHER_TOOL], {"get_weather": get_weather}, api=None, usage=usage,
    )

    assert reply == "Hà Nội đang 30 độ."
    assert seen == ["Hà Nội"]
    assert usage["prompt_tokens"] == 130 and usage["completion_tokens"] == 18
    follow_up = fake.requests[1]["messages"]
    assert follow_up[1]["tool_calls"][0]["function"]["arguments"] == {"city": "Hà Nội"}
    assert follow_up[2]["role"] == "tool" and follow_up[2]["tool_name"] == "get_weather"
    assert "30" in follow_up[2]["content"]
