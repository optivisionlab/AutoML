"""offer_workspace: the card that opens a screen next to the chat (database, workflow, explanation); no backend or LLM."""
from types import SimpleNamespace

import pytest

from src.modules.agent import event_log
from src.modules.agent.engine.skills import get_skill
from src.modules.agent.engine.team import AgentTeam

EXPLAINED = {"status": "succeeded", "params": {}, "output": {"model_name": "SVC", "features": []}}


def job(job_id, status=1, problem_type="classification", owner="user-1"):
    return {"_id": job_id, "user": {"id": owner}, "status": status, "data": {"id": "ds-1", "name": "churn"},
            "config": {"problem_type": problem_type}}


class JobsBackend:
    access_token = "test-token"
    user_id = "user-1"

    def __init__(self, *jobs, nodes=None):
        self.jobs = list(jobs)
        self.nodes = nodes or {}

    def list_jobs(self):
        return self.jobs

    def get_job_pipeline(self, job_id):
        node = self.nodes.get(job_id, EXPLAINED)
        return {"job_id": job_id, **({"explain": node} if node else {})}


@pytest.fixture
def team():
    sent = []
    session = SimpleNamespace(messages=[], events=SimpleNamespace(emit=lambda type, **data: sent.append({"type": type, **data})))
    made = AgentTeam(session)
    made.begin_turn()
    made.sent = sent
    return made


def offers(team):
    return [event for event in team.sent if event["type"] == "workspace_offered"]


def test_database_card_needs_no_job(team):
    result = team.offer_workspace(JobsBackend(), "database")
    assert result["ok"] and "CHƯA mở" in result["note"]
    assert [(e["view"], e.get("job_id")) for e in offers(team)] == [("database", None)]


@pytest.mark.parametrize("view", ["workflow", "explanation"])
def test_job_card_names_the_job_and_its_dataset(team, view):
    assert team.offer_workspace(JobsBackend(job("job-1")), view, "job-1")["ok"]
    event = offers(team)[-1]
    assert (event["view"], event["job_id"], event["dataset"], event["dataset_id"]) == (view, "job-1", "churn", "ds-1")


def test_unknown_view_is_refused(team):
    assert not team.offer_workspace(JobsBackend(), "terminal")["ok"]
    assert offers(team) == []


@pytest.mark.parametrize("view", ["workflow", "explanation"])
def test_other_users_job_is_refused(team, view):
    assert not team.offer_workspace(JobsBackend(job("job-2", owner="user-2")), view, "job-2")["ok"]
    assert offers(team) == []


@pytest.mark.parametrize("backend", [
    JobsBackend(job("job-1", status=0)),
    JobsBackend(job("job-1", status=-1)),
    JobsBackend(job("job-1", problem_type="time_series")),
    JobsBackend(job("job-1"), nodes={"job-1": None}),
    JobsBackend(job("job-1"), nodes={"job-1": {"status": "failed", "error": "hết bộ nhớ"}}),
    JobsBackend(job("job-1"), nodes={"job-1": {"status": "skipped"}}),
])
def test_no_explanation_card_without_an_explanation(team, backend):
    result = team.offer_workspace(backend, "explanation", "job-1")
    assert not result["ok"] and result["error"]
    assert offers(team) == []


def test_running_job_still_gets_a_workflow_card(team):
    assert team.offer_workspace(JobsBackend(job("job-1", status=0)), "workflow", "job-1")["ok"]


def test_without_job_id_never_falls_back_to_an_old_account_job(team):
    result = team.offer_workspace(JobsBackend(job("old-job")), "workflow")
    assert not result["ok"] and "job nào" in result["error"]
    assert offers(team) == []


def test_without_job_id_uses_the_newest_job_of_this_chat(team):
    team.handoff.jobs = {"job-1": "c1", "job-2": "c2"}
    backend = JobsBackend(job("job-1"), job("job-2", status=0), job("old-job"))
    team.offer_workspace(backend, "workflow")
    team.offer_workspace(backend, "explanation")
    # job-2 is newer but still training: only a finished job can be explained
    # and its explanation comes with its own workflow card
    assert [(e["view"], e["job_id"]) for e in offers(team)] == [
        ("workflow", "job-2"), ("workflow", "job-1"), ("explanation", "job-1")]


def test_same_card_once_per_turn(team):
    backend = JobsBackend(job("job-1"))
    assert team.offer_workspace(backend, "workflow", "job-1")["ok"]
    assert team.offer_workspace(backend, "workflow", "job-1")["ok"]
    assert len(offers(team)) == 1
    team.begin_turn()
    team.offer_workspace(backend, "workflow", "job-1")
    assert len(offers(team)) == 2


def test_manager_has_the_tool(team):
    assert "offer_workspace" in get_skill("agent-manager").tools
    schemas, dispatch = team.tools_for("agent-manager")
    assert "offer_workspace" in dispatch
    assert "offer_workspace" in [schema["function"]["name"] for schema in schemas]


def test_event_survives_in_the_session_log():
    event = {"seq": 3, "type": "workspace_offered", "time": 1.0, "agent": "agent-manager", "view": "workflow",
             "job_id": "job-1", "dataset": "churn", "dataset_id": "ds-1", "secret": "x"}
    assert event_log.project_event(event) == {k: v for k, v in event.items() if k != "secret"}
