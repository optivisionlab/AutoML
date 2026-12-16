"""
Ảnh chụp (snapshot) trí nhớ làm việc của một phiên chat, để lưu MongoDB cuối mỗi lượt và nạp lại khi người dùng
mở lại chat cũ sau khi backend khởi động lại - agent tiếp tục với đúng bộ nhớ cũ.

Snapshot là dict thuần JSON. KHÔNG chứa: token đăng nhập, token thẻ gốc (chỉ SHA-256), `sample_rows`
(Handoff.profiles chỉ lưu danh sách dataset_id; Model Agent tự đọc lại schema khi thiếu), system prompt của Manager
(gần nửa dung lượng snapshot; nạp lại luôn dùng prompt của bản đang chạy, không dùng prompt cũ lúc lưu).
`restore_into` không chạy lượt nào, không gọi LLM / backend, không phát sự kiện.
"""

# Standard libraries
import copy
import dataclasses
import datetime
import json
import time

# Local Libraries
from src.modules.agent.engine.prompts import SYSTEM_PROMPT

# 2: messages không còn system prompt. 1: messages[0] là system prompt lúc lưu - vẫn nạp được, prompt cũ bị bỏ.
SCHEMA_VERSION = 2
_READABLE_VERSIONS = (1, SCHEMA_VERSION)


def _default(obj):
    """Kiểu đã biết -> dạng thuần JSON; kiểu lạ raise TypeError (không âm thầm đổi thành chuỗi làm hỏng bộ nhớ)."""
    if isinstance(obj, (set, frozenset)):
        return sorted(obj, key=str)
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return dataclasses.asdict(obj)
    if hasattr(obj, "model_dump") and callable(obj.model_dump):
        return obj.model_dump()
    if isinstance(obj, (datetime.datetime, datetime.date)):
        return obj.isoformat()
    raise TypeError(f"không lưu được đối tượng kiểu {type(obj).__name__} trong snapshot phiên")


def _plain(value):
    """Ép về dạng JSON thuần (tuple -> list, set -> list đã sắp xếp, ...); bản sao độc lập. Kiểu lạ: TypeError."""
    return json.loads(json.dumps(value, default=_default, ensure_ascii=False))


def _drop_key(value, key: str):
    if isinstance(value, dict):
        return {k: _drop_key(v, key) for k, v in value.items() if k != key}
    if isinstance(value, list):
        return [_drop_key(v, key) for v in value]
    return value


def _without_system(messages) -> list:
    """Bỏ các system message ở đầu lịch sử (system prompt của Manager)."""
    messages = list(messages)
    while messages and isinstance(messages[0], dict) and messages[0].get("role") == "system":
        messages.pop(0)
    return messages


def _messages_plain(messages) -> list:
    """messages dạng thuần JSON; kết quả tool (content là chuỗi JSON) bị bỏ mọi khoá `sample_rows` ở mọi độ sâu."""
    out = []
    for message in _plain(messages):
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str) and "sample_rows" in content:
            try:
                parsed = json.loads(content)
            except ValueError:
                parsed = None
            if isinstance(parsed, (dict, list)):
                message["content"] = json.dumps(_drop_key(parsed, "sample_rows"), ensure_ascii=False)
        out.append(message)
    return out


def snapshot_of(session) -> dict:
    """Chụp trạng thái phiên. Gọi lúc phiên rảnh (cuối lượt); đọc dưới khoá của danh sách sự kiện chờ."""
    team = session.team
    handoff = team.handoff
    with session._pending_lock:
        pending_events = list(session.pending_events)
    return {
        "schema_version": SCHEMA_VERSION,
        "messages": _messages_plain(_without_system(session.messages)),
        "pending_events": _plain(pending_events),
        "trace_session_id": session.trace_session_id,
        "handoff": {
            "requirements": _plain(handoff.requirements),
            "profile_ids": [str(k) for k in handoff.profiles],
            "configs": _plain(handoff.configs),
            "jobs": _plain(handoff.jobs),
            "imported_datasets": _plain(handoff.imported_datasets),
        },
        "pending_actions": _plain(team.actions.snapshot()),
        "unresolved_creates": _plain(team._unresolved_creates),
    }


def restore_into(session, snapshot: dict, now: float | None = None) -> None:
    """
    Đặt lại bộ nhớ của `session` (ChatSession mới) theo snapshot. Raise ValueError nếu schema_version lạ.
    Lịch sử luôn bắt đầu bằng system prompt HIỆN TẠI (snapshot schema 1 còn prompt cũ: bỏ).
    Thẻ chờ: còn hạn thì token mới, quá hạn thì `expired` (xem PendingActions.restore).
    """
    if snapshot.get("schema_version") not in _READABLE_VERSIONS:
        raise ValueError(f"schema_version không hỗ trợ: {snapshot.get('schema_version')!r}")
    now = time.time() if now is None else now
    team = session.team
    handoff_data = snapshot.get("handoff") or {}
    handoff = team.handoff
    handoff.requirements = copy.deepcopy(handoff_data.get("requirements"))
    handoff.profiles = {}
    handoff.configs = copy.deepcopy(handoff_data.get("configs") or {})
    handoff.jobs = copy.deepcopy(handoff_data.get("jobs") or {})
    handoff.imported_datasets = copy.deepcopy(handoff_data.get("imported_datasets") or {})
    team._unresolved_creates = copy.deepcopy(snapshot.get("unresolved_creates") or [])
    team.actions.restore(snapshot.get("pending_actions") or [], now, api=session.api)
    turns = copy.deepcopy(_without_system(snapshot["messages"]))
    session.messages = [{"role": "system", "content": SYSTEM_PROMPT}, *turns]
    with session._pending_lock:
        session.pending_events = list(snapshot.get("pending_events") or [])
    if snapshot.get("trace_session_id"):
        session.trace_session_id = snapshot["trace_session_id"]
