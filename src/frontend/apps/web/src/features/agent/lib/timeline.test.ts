/**
 * Test cho rebuildTimeline: dựng lại giao diện chat từ nhật ký sự kiện của phiên.
 * Biên dịch và chạy bằng tsc thuần + node:test (xem eventAdapter.test.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { rebuildTimeline } from "./timeline";
import type { AgentEvent } from "./events";

const T = (n: number) => 1_700_000_000 + n;

const TRAIN_TURN: AgentEvent[] = [
  { seq: 1, type: "turn_start", agent: "manager", time: T(1), turn_id: "t1", message: "Train giúp tôi" },
  { seq: 2, type: "agent_start", agent: "model-agent", time: T(2), task: "tạo config" },
  { seq: 3, type: "tool_call", agent: "model-agent", time: T(3), name: "get_dataset_profile", ok: true, arguments: { dataset_id: "ds-1" } },
  { seq: 4, type: "config_checked", agent: "model-agent", time: T(4), ok: true, config_id: "c1", config: { a: 1 }, errors: [], warnings: [] },
  { seq: 5, type: "agent_done", agent: "model-agent", time: T(5), ok: true },
  { seq: 6, type: "action_pending", agent: "manager", time: T(6), action_id: "a1", kind: "train", summary: "Train", expires_at: T(1800) },
  { seq: 7, type: "turn_done", agent: "manager", time: T(7), turn_id: "t1", reply: "Xác nhận nhé", agents: ["model-agent"] },
];

test("lượt train tới thẻ xác nhận: [user, agent], trace có configs, không có thẻ nào", () => {
  const r = rebuildTimeline(TRAIN_TURN);
  assert.deepEqual(r.items.map((i) => i.kind), ["user", "agent"]);
  assert.deepEqual(r.items.map((i) => i.id), [1, 2]);
  const [user, agent] = r.items;
  assert.equal(user.kind === "user" && user.text, "Train giúp tôi");
  assert.equal(user.at, T(1) * 1000);
  assert.ok(agent.kind === "agent");
  if (agent.kind === "agent") {
    assert.equal(agent.text, "Xác nhận nhé");
    assert.deepEqual(agent.agents, ["model-agent"]);
    assert.equal(agent.trace.configs.length, 1);
    assert.equal(agent.trace.configs[0].configId, "c1");
    assert.equal(agent.trace.activeDatasetId, "ds-1");
    assert.equal(agent.at, T(7) * 1000);
  }
  assert.equal(r.openTurnId, null);
  assert.equal(r.lastSeq, 7);
});

test("action_pending không sinh item hay state thẻ nào", () => {
  const r = rebuildTimeline(TRAIN_TURN);
  assert.equal(r.items.some((i) => (i.kind as string) === "action"), false);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.jobs, {});
  assert.equal(JSON.stringify(r).includes("a1"), false);
});

test("xác nhận train ra job ngay sau; job_done sau đó không tạo thẻ thứ hai", () => {
  const events: AgentEvent[] = [
    ...TRAIN_TURN,
    { seq: 8, type: "action_resolved", time: T(8), action_id: "a1", kind: "train", status: "done", result: { ok: true, job_id: "j1" } },
    { seq: 9, type: "job_started", time: T(9), job_id: "j1", config_id: "c1" },
    { seq: 10, type: "job_done", time: T(10), job_id: "j1", status: 1 },
  ];
  const r = rebuildTimeline(events);
  assert.deepEqual(r.items.map((i) => i.kind), ["user", "agent", "job"]);
  const job = r.items[2];
  assert.ok(job.kind === "job" && job.jobId === "j1");
  assert.equal(job.at, T(8) * 1000);
  assert.ok(r.jobs["j1"]);
  assert.equal(r.items.filter((i) => i.kind === "job").length, 1);
});

test("action_resolved bị từ chối / thất bại không ra job", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "action_resolved", time: T(1), action_id: "a", kind: "train", status: "rejected" },
    { seq: 2, type: "action_resolved", time: T(2), action_id: "b", kind: "train", status: "failed", error: "x" },
    { seq: 3, type: "action_resolved", time: T(3), action_id: "c", kind: "activate", status: "done", result: { job_id: "j9" } },
  ]);
  assert.deepEqual(r.items, []);
});

test("job_done của job chưa có item thì ra job, mỗi job một lần", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "job_started", time: T(1), job_id: "j2" },
    { seq: 2, type: "job_done", time: T(2), job_id: "j2" },
    { seq: 3, type: "job_watch_timeout", time: T(3), job_id: "j3" },
    { seq: 4, type: "job_failed", time: T(4), job_id: "j3" },
  ]);
  assert.deepEqual(r.items.map((i) => (i.kind === "job" ? i.jobId : i.kind)), ["j2", "j3"]);
  assert.deepEqual(r.items.map((i) => i.id), [1, 2]);
});

test("turn_failed ra error server, không có retryText", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "turn_start", time: T(1), turn_id: "t1", message: "hi" },
    { seq: 2, type: "turn_failed", time: T(2), turn_id: "t1", error: "boom" },
  ]);
  assert.deepEqual(r.items.map((i) => i.kind), ["user", "error"]);
  const err = r.items[1];
  assert.ok(err.kind === "error");
  if (err.kind === "error") {
    assert.deepEqual(err.error, { code: "server", detail: "boom" });
    assert.equal(err.retryText, undefined);
    assert.equal("retryText" in err, false);
  }
  assert.equal(r.openTurnId, null);
});

test("upload ra item upload, data_type map sang type", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "dataset_uploaded", time: T(1), dataset_id: "d1", name: "Iris", data_type: "classification", filename: "iris.csv", size_bytes: 123 },
  ]);
  assert.deepEqual(r.items.length, 1);
  const up = r.items[0];
  assert.ok(up.kind === "upload");
  if (up.kind === "upload") {
    assert.deepEqual(up.dataset, { id: "d1", name: "Iris", type: "classification", filename: "iris.csv", size_bytes: 123 });
  }
});

test("session_reset và session_restored_partial ra notice", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "session_reset", time: T(1) },
    { seq: 2, type: "session_restored_partial", time: T(2) },
  ]);
  assert.deepEqual(
    r.items.map((i) => (i.kind === "notice" ? i.code : i.kind)),
    ["sessionReset", "sessionRestoredPartial"],
  );
});

test("hai lượt xen sự kiện job ra đúng thứ tự", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "turn_start", time: T(1), turn_id: "t1", message: "một" },
    { seq: 2, type: "turn_done", time: T(2), turn_id: "t1", reply: "r1", agents: [] },
    { seq: 3, type: "job_done", time: T(3), job_id: "j1" },
    { seq: 4, type: "turn_start", time: T(4), turn_id: "t2", message: "hai" },
    { seq: 5, type: "turn_done", time: T(5), turn_id: "t2", reply: "r2", agents: [] },
  ]);
  assert.deepEqual(
    r.items.map((i) => i.kind),
    ["user", "agent", "job", "user", "agent"],
  );
  assert.deepEqual(r.items.map((i) => i.id), [1, 2, 3, 4, 5]);
  assert.equal(r.lastSeq, 5);
});

test("lastSeq là seq lớn nhất", () => {
  const r = rebuildTimeline([
    { seq: 4, type: "session_reset", time: T(1) },
    { seq: 9, type: "session_reset", time: T(2) },
    { seq: 6, type: "session_reset", time: T(3) },
  ]);
  assert.equal(r.lastSeq, 9);
});

test("lượt bị Dừng: agent 'Đã dừng…', trace đánh dấu cancelled, không coi là đang chạy", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "turn_start", time: T(1), turn_id: "t1", message: "làm đi" },
    { seq: 2, type: "agent_start", agent: "data-agent", time: T(2), task: "x" },
    { seq: 3, type: "turn_cancelled", time: T(3), turn_id: "t1" },
    { seq: 4, type: "turn_done", time: T(4), turn_id: "t1", reply: "Đã dừng theo yêu cầu.", agents: [] },
  ]);
  assert.deepEqual(r.items.map((i) => i.kind), ["user", "agent"]);
  const a = r.items[1];
  assert.ok(a.kind === "agent");
  if (a.kind === "agent") {
    assert.match(a.text, /^Đã dừng/);
    assert.equal(a.trace.error, "cancelled");
  }
  assert.equal(r.openTurnId, null);
});

test("turn_budget_exceeded đánh dấu trace có error", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "turn_start", time: T(1), turn_id: "t1", message: "q" },
    { seq: 2, type: "turn_budget_exceeded", time: T(2), turn_id: "t1" },
    { seq: 3, type: "turn_done", time: T(3), turn_id: "t1", reply: "hết ngân sách", agents: [] },
  ]);
  const a = r.items[1];
  assert.ok(a.kind === "agent");
  if (a.kind === "agent") assert.equal(a.trace.error, "budget");
});

test("lượt dở dang ở cuối: error noReply không retryText, openTurnId đúng", () => {
  const r = rebuildTimeline([
    { seq: 1, type: "turn_start", time: T(1), turn_id: "t1", message: "xong" },
    { seq: 2, type: "turn_done", time: T(2), turn_id: "t1", reply: "ok", agents: [] },
    { seq: 3, type: "turn_start", time: T(3), turn_id: "t2", message: "dở" },
    { seq: 4, type: "agent_start", agent: "data-agent", time: T(4), task: "x" },
  ]);
  assert.deepEqual(r.items.map((i) => i.kind), ["user", "agent", "user", "error"]);
  const err = r.items[3];
  assert.ok(err.kind === "error");
  if (err.kind === "error") {
    assert.equal(err.error.code, "noReply");
    assert.equal("retryText" in err, false);
  }
  assert.equal(r.openTurnId, "t2");
});

test("mảng rỗng ra items rỗng", () => {
  const r = rebuildTimeline([]);
  assert.deepEqual(r, { items: [], jobs: {}, lastSeq: 0, openTurnId: null });
});
