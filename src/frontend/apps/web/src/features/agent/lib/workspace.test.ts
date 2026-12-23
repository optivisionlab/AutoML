/**
 * Test cho vùng thao tác cạnh khung chat: tab, thẻ mở màn hình, nhãn trạng thái dữ liệu.
 * Biên dịch và chạy bằng tsc thuần + node:test (xem eventAdapter.test.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { applyTurnEvent, emptyTrace, type JobView } from "./eventAdapter";
import { rebuildTimeline } from "./timeline";
import {
  EMPTY_WORKSPACE,
  jobsForView,
  liveState,
  offerFromEvent,
  tabKey,
  workspaceReducer as reduce,
  type WorkspaceState,
  type WorkspaceTarget,
} from "./workspace";

const db: WorkspaceTarget = { view: "database" };
const flow = (jobId: string): WorkspaceTarget => ({ view: "workflow", jobId });
const open = (...targets: WorkspaceTarget[]) =>
  targets.reduce<WorkspaceState>((state, target) => reduce(state, { type: "open", target }), EMPTY_WORKSPACE);
const keys = (state: WorkspaceState) => state.tabs.map((tab) => tab.key);

test("mở trùng loại + job chỉ chuyển sang tab có sẵn", () => {
  const state = reduce(open(flow("a"), flow("b"), db), { type: "open", target: { ...flow("a"), dataset: "churn" } });
  assert.deepEqual(keys(state), ["workflow:a", "workflow:b", "database"]);
  assert.equal(state.active, "workflow:a");
  assert.equal(state.tabs[0].dataset, "churn");
});

test("đóng tab đang xem thì sang tab kế bên; đóng tab khác thì giữ tab đang xem", () => {
  const three = reduce(open(flow("a"), flow("b"), db), { type: "select", key: "workflow:b" });
  assert.equal(reduce(three, { type: "close", key: "workflow:b" }).active, "database");
  assert.equal(reduce(three, { type: "close", key: "workflow:a" }).active, "workflow:b");
  assert.equal(reduce(open(flow("a"), db), { type: "close", key: "database" }).active, "workflow:a");
});

test("đóng tab cuối hoặc đóng tất cả thì về bố cục cũ", () => {
  assert.deepEqual(reduce(open(db), { type: "close", key: "database" }), EMPTY_WORKSPACE);
  assert.deepEqual(reduce(open(db, flow("a")), { type: "closeAll" }), EMPTY_WORKSPACE);
});

test("keepOnly giữ tab database đang gõ dở khi nút Back đổi phiên", () => {
  assert.deepEqual(keys(reduce(open(flow("a"), db), { type: "keepOnly", key: "database" })), ["database"]);
  assert.deepEqual(reduce(open(flow("a")), { type: "keepOnly", key: "database" }), EMPTY_WORKSPACE);
});

test("chọn hay đóng tab không tồn tại không đổi gì", () => {
  const state = open(db);
  assert.equal(reduce(state, { type: "select", key: "workflow:x" }), state);
  assert.equal(reduce(state, { type: "close", key: "workflow:x" }), state);
});

test("thẻ: bỏ view lạ và thẻ job thiếu job_id", () => {
  assert.equal(offerFromEvent({ type: "workspace_offered", view: "terminal" }), null);
  assert.equal(offerFromEvent({ type: "workspace_offered", view: "workflow" }), null);
  // Dataset chỉ mở bằng nút, agent không đưa thẻ
  assert.equal(offerFromEvent({ type: "workspace_offered", view: "dataset", dataset_id: "d" }), null);
  assert.deepEqual(
    offerFromEvent({ type: "workspace_offered", view: "workflow", job_id: "j", dataset: "churn", dataset_id: "d" }),
    { view: "workflow", jobId: "j", dataset: "churn", datasetId: "d" },
  );
});

test("lượt chat giữ mỗi thẻ một lần và không hiện tool offer_workspace trên timeline", () => {
  const event = { type: "workspace_offered", agent: "agent-manager", view: "workflow", job_id: "j" };
  let trace = applyTurnEvent(emptyTrace(), { type: "tool_start", agent: "agent-manager", name: "offer_workspace" });
  trace = applyTurnEvent(applyTurnEvent(trace, event), event);
  trace = applyTurnEvent(trace, { type: "workspace_offered", view: "database" });
  trace = applyTurnEvent(trace, { type: "workspace_offered", view: "terminal" });
  assert.deepEqual(trace.steps, []);
  assert.deepEqual(trace.workspaces.map(tabKey), ["workflow:j", "database"]);
});

test("tải lại trang: thẻ dựng lại từ nhật ký", () => {
  const { items } = rebuildTimeline([
    { seq: 1, type: "turn_start", turn_id: "t", message: "xem workflow", time: 1 },
    { seq: 2, type: "workspace_offered", view: "workflow", job_id: "j", time: 2 },
    { seq: 3, type: "turn_done", turn_id: "t", reply: "Bấm Mở", time: 3 },
  ]);
  const last = items[items.length - 1];
  assert.equal(last.kind, "agent");
  assert.deepEqual(last.kind === "agent" && last.trace.workspaces, [{ view: "workflow", jobId: "j" }]);
});

test("job chọn được trong menu +: mới nhất trước, giải thích chỉ có job xong và không phải chuỗi thời gian", () => {
  const job = (jobId: string, submittedAt: number, extra: Partial<JobView>): JobView =>
    ({ jobId, submittedAt, status: "completed", ...extra }) as JobView;
  const jobs = Object.fromEntries(
    [job("a", 1, {}), job("b", 3, { status: "running" }), job("c", 2, { problemType: "time_series" })].map((j) => [j.jobId, j]),
  );
  assert.deepEqual(jobsForView(jobs, "workflow").map((j) => j.jobId), ["b", "c", "a"]);
  assert.deepEqual(jobsForView(jobs, "explanation").map((j) => j.jobId), ["a"]);
});

test("nhãn trạng thái dữ liệu", () => {
  const base = { terminal: false, mqttConnected: false, failed: false };
  assert.equal(liveState({ ...base, mqttConnected: true }), "live");
  assert.equal(liveState(base), "polling");
  assert.equal(liveState({ ...base, failed: true }), "lost");
  // MQTT vẫn nối thì một lần gọi API lỗi chưa phải mất kết nối
  assert.equal(liveState({ ...base, mqttConnected: true, failed: true }), "live");
  assert.equal(liveState({ terminal: true, mqttConnected: false, failed: true }), "done");
});
