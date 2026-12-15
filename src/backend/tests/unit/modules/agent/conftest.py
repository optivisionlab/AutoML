"""Fixture chung cho test agent."""
from concurrent.futures import ThreadPoolExecutor

import pytest

from src.modules.agent import event_log, service


@pytest.fixture(autouse=True)
def memory_session_store(monkeypatch):
    """
    Mặc định mọi test agent chạy chế độ "memory": không lưu phiên, không ghi nhật ký sự kiện, không theo dõi job qua
    restart, không test nào tự kết nối MongoDB (test chạy với --network none). Test cần MongoDB tự gán
    `service._STORE` / `service._EVENTS` / `service._WATCH_STORE` (mongomock) sau fixture này.
    """
    monkeypatch.setattr(service, "_STORE", None)
    monkeypatch.setattr(service, "_EVENTS", None)
    monkeypatch.setattr(service, "_WATCH_STORE", None)
    # Thread ghi nhật ký dùng chung riêng cho từng test: shutdown_agent dừng nó hẳn (như lúc tắt server thật).
    monkeypatch.setattr(event_log, "_FLUSHER", event_log._Flusher())
    # Pool nhận lại job và khoá theo owner riêng cho từng test: shutdown_agent tắt pool hẳn; xong test thì chờ việc
    # nền của nó xong (không rò thread sang test sau).
    resume_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="agent-resume")
    monkeypatch.setattr(service, "_RESUME_POOL", resume_pool)
    monkeypatch.setattr(service, "_OWNER_RESUME_LOCKS", {})
    # Pool ghi phiên vì kết quả job (chạy nền) riêng cho từng test: xong test thì chờ các lần ghi đó xong, TRƯỚC khi
    # monkeypatch trả lại store thật (lần ghi muộn không được tự kết nối MongoDB ở test sau).
    job_event_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="agent-job-event")
    monkeypatch.setattr(service, "_JOB_EVENT_POOL", job_event_pool)
    yield
    resume_pool.shutdown(wait=True)
    job_event_pool.shutdown(wait=True)
