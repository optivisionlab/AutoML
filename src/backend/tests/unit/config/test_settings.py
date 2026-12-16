# Standard Libraries
import unittest

# Local Libraries
from src.config.settings import settings


class TestSettings(unittest.TestCase):
    def test_project_info(self):
        self.assertIsNotNone(settings.PROJECT.NAME)
        self.assertIsNotNone(settings.PROJECT.VERSION)

    def test_database_settings(self):
        self.assertIsNotNone(settings.MONGODB.CONNECT)
        self.assertEqual(settings.MONGODB.NAME, "AutoML")

    def test_cors_origins(self):
        self.assertIsInstance(settings.BACKEND_CORS_ORIGINS, list)
        self.assertGreater(len(settings.BACKEND_CORS_ORIGINS), 0)

    def test_mail_settings(self):
        self.assertIsNotNone(settings.MAIL.USERNAME)
        self.assertIsNotNone(settings.MAIL.PASSWORD)
        self.assertIsNotNone(settings.MAIL.LOGO)
        self.assertTrue(settings.MAIL.LOGO.startswith("http"))

    def test_backend_settings(self):
        self.assertIsNotNone(settings.BACKEND.HOST)
        self.assertIsInstance(settings.BACKEND.PORT, int)
        self.assertGreater(settings.BACKEND.PORT, 0)

    def test_ray_settings(self):
        self.assertIn(settings.RAY.MODE, ["cluster", "local"])
        self.assertIsNotNone(settings.RAY.HEAD_ADDRESS)
        if settings.RAY.ACTOR_IDLE_TIMEOUT is not None:
            self.assertGreaterEqual(settings.RAY.ACTOR_IDLE_TIMEOUT, 0)


def test_agent_settings_read_the_agent_env_names(monkeypatch):
    # Cùng tên biến môi trường như trước khi agent vào backend; giữ giá trị THÔ, chỗ dùng tự đọc và rơi về mặc định.
    from src.config.settings import AgentSettings

    monkeypatch.setenv("HAUTOML_BASE_URL", "http://backend:9999")
    monkeypatch.setenv("AGENT_TURN_TOKEN_BUDGET", "123")
    monkeypatch.setenv("LLM_PROVIDER", "google")
    monkeypatch.setenv("AGENT_SESSION_TTL_DAYS", "7")
    monkeypatch.setenv("AGENT_SESSION_STORE", "memory")
    agent = AgentSettings(_env_file=None)
    assert agent.SESSION_TTL_DAYS == "7" and agent.SESSION_STORE == "memory"
    assert agent.BASE_URL == "http://backend:9999"
    assert agent.TURN_TOKEN_BUDGET == "123"
    assert agent.LLM_PROVIDER == "google"
    assert not hasattr(agent, "STATE_DIR")      # job đang theo dõi lưu MongoDB (tbl_AgentWatch), không còn SQLite


def test_agent_settings_defaults_and_bad_values_never_break_startup(monkeypatch):
    from src.config.settings import AgentSettings

    for name in ("HAUTOML_BASE_URL", "HAUTOML_API_PREFIX", "LLM_PROVIDER", "AGENT_TEMPERATURE",
                 "AGENT_SESSION_TTL_DAYS", "AGENT_SESSION_STORE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AGENT_HISTORY_TOKEN_BUDGET", "nhiều lắm")  # gõ nhầm: backend vẫn khởi động
    agent = AgentSettings(_env_file=None)
    assert agent.BASE_URL == "http://localhost:9999"
    assert agent.API_PREFIX == "/api/v1"
    assert agent.LLM_PROVIDER is None and agent.TEMPERATURE is None
    assert agent.SESSION_TTL_DAYS is None and agent.SESSION_STORE is None
    assert agent.HISTORY_TOKEN_BUDGET == "nhiều lắm"


def test_settings_has_agent_group():
    from src.config.settings import AgentSettings

    assert isinstance(settings.AGENT, AgentSettings)
