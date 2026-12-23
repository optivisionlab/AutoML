"""The manager copied an earlier answer ("press Open on the card") without calling any tool: that turn is run again."""
import json
from types import SimpleNamespace

import pytest

from src.modules.agent.clients import providers
from src.modules.agent.engine.chat import ChatSession

EXPLAINED = {"status": "succeeded", "params": {}, "output": {"model_name": "RF", "features": [{"name": "Ba", "share": 1.0}]}}
QUESTION = "Tại sao mô hình này lại tốt nhất bạn có thể giải thích được ko"
PHANTOM = "Tôi đã chuẩn bị màn hình **Giải thích mô hình** cho job `job-1`. Bạn bấm **Mở** trên thẻ để xem."


class Backend:
    access_token = "test-token"
    user_id = "user-1"

    def __init__(self, node=EXPLAINED):
        self.node = node

    def list_datasets(self):
        return []

    def list_jobs(self):
        return [{"_id": "job-1", "user": {"id": "user-1"}, "status": 1, "activate": 0, "best_model": "RF",
                 "data": {"id": "ds-1", "name": "glass"}, "config": {"problem_type": "classification"}}]

    def get_job_pipeline(self, job_id):
        return {"job_id": job_id, **({"explain": self.node} if self.node else {})}

    def close(self):
        pass


def say(content="", tool=None, **arguments):
    calls = [SimpleNamespace(id="c", model_extra={}, function=SimpleNamespace(name=tool, arguments=json.dumps(arguments)))]
    message = SimpleNamespace(content=content, tool_calls=calls if tool else None, model_extra={})
    return SimpleNamespace(choices=[SimpleNamespace(message=message)],
                           usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1, total_tokens=2))


@pytest.fixture
def chat(monkeypatch):
    monkeypatch.setattr(providers, "tracing_enabled", lambda: False)
    opened = []

    def start(*replies, node=EXPLAINED, jobs=("job-1",)):
        session = ChatSession(api=Backend(node), auto_login=False, verbose=False)
        opened.append(session)
        session._config = SimpleNamespace(model="test-model", name="test")
        session.team.handoff.jobs = {job: "cfg" for job in jobs}
        queue, session.seen = list(replies), []

        def create(**kwargs):
            session.seen.append(json.dumps(kwargs["messages"], ensure_ascii=False))
            return queue.pop(0)

        session.llm = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
        return session

    yield start
    for session in opened:
        session.close()


def cards(session):
    return [(e["view"], e["job_id"]) for e in session.events.since(0) if e["type"] == "workspace_offered"]


BOTH = [("workflow", "job-1"), ("explanation", "job-1")]


def test_answer_without_any_tool_is_run_again(chat):
    session = chat(say(PHANTOM), say(tool="ask_operation_agent", task="Giải thích job-1"),
                   say(tool="explain_model", job_id="job-1"), say("Dựa vào Ba."), say("RF dựa chủ yếu vào Ba."))
    assert session.send(QUESTION) == "RF dựa chủ yếu vào Ba."
    assert cards(session) == BOTH
    # the reminder reaches the model once and leaves no trace in the history
    assert "CHƯA gọi tool nào" in session.seen[1]
    assert session.messages[1] == {"role": "user", "content": QUESTION}
    assert "chuẩn bị màn hình" not in str(session.messages)
    assert "CHỈ TÓM TẮT" in session.seen[-1]                # details live in the cards, the chat gets a summary


def test_plain_talk_is_run_again_only_once(chat):
    session = chat(say("Không có gì!"), say("Không có gì, bạn cần gì thêm không?"))
    assert session.send("cảm ơn") == "Không có gì, bạn cần gì thêm không?"
    assert len(session.seen) == 2 and cards(session) == []
    assert "CHƯA gọi tool nào" not in str(session.messages)


def test_no_second_run_before_the_chat_has_a_job(chat):
    session = chat(say("Xin chào"), jobs=())
    assert session.send("chào") == "Xin chào" and len(session.seen) == 1


def test_no_second_run_after_a_tool_call(chat):
    session = chat(say(tool="offer_workspace", view="workflow", job_id="job-1"), say("Bấm Mở trên thẻ."))
    assert session.send("cho xem sơ đồ") == "Bấm Mở trên thẻ."
    assert len(session.seen) == 2 and cards(session) == [("workflow", "job-1")]


def test_no_card_for_a_job_without_an_explanation(chat):
    session = chat(say(tool="offer_workspace", view="explanation", job_id="job-1"), say("Job này chưa có."), node=None)
    session.send(QUESTION)
    assert cards(session) == []


def failing(session, after):
    """The LLM answers `after` calls, then the provider is down."""
    create = session.llm.chat.completions.create

    def flaky(**kwargs):
        if len(session.seen) >= after:
            raise RuntimeError("provider down")
        return create(**kwargs)

    session.llm.chat.completions.create = flaky


def test_first_answer_is_kept_when_the_second_run_fails(chat):
    session = chat(say("Không có gì!"))
    failing(session, 1)
    assert session.send("cảm ơn") == "Không có gì!"
    assert [m["content"] for m in session.messages[1:]] == ["cảm ơn", "Không có gì!"]


def test_failure_after_a_tool_ran_is_still_reported(chat):
    session = chat(say(PHANTOM), say(tool="offer_workspace", view="workflow", job_id="job-1"))
    failing(session, 2)
    with pytest.raises(RuntimeError):
        session.send("cho xem sơ đồ")
