/**
 * Test cho lib/sessionHistory.ts: nhật ký phiên -> state ban đầu của hook khi mở một phiên cũ (lượt dở dang cuối, job
 * đã báo kết quả, dataset đang làm việc, bộ nhớ nạp một phần), nạp lịch sử (thử lại hay dừng), và ?s= trên URL.
 * Biên dịch và chạy bằng tsc thuần + node:test (xem eventAdapter.test.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  attemptHistory,
  historyRetryDelay,
  prepareHistory,
  sessionFromSearch,
  sessionSwitch,
  urlWithSession,
  type SessionUrlMode,
} from "./sessionHistory";
import { HistoryUnavailableError, SessionNotFoundError, SessionsApiError } from "./sessionsApi";
import type { AgentEvent } from "./events";

const T = (n: number) => 1_700_000_000 + n;

const DONE_TURN: AgentEvent[] = [
  { seq: 1, type: "turn_start", agent: "manager", time: T(1), turn_id: "t1", message: "Xem dataset" },
  { seq: 2, type: "agent_start", agent: "data-agent", time: T(2), task: "đọc schema" },
  { seq: 3, type: "tool_call", agent: "data-agent", time: T(3), name: "get_dataset_schema", ok: true, arguments: { dataset_id: "ds-1" } },
  { seq: 4, type: "agent_done", agent: "data-agent", time: T(4), ok: true },
  { seq: 5, type: "turn_done", agent: "manager", time: T(5), turn_id: "t1", reply: "Có 10 cột", agents: ["data-agent"] },
];

test("lượt dở dang cuối nhật ký: openTurn trỏ đúng item noReply của nó, kèm trace đã có", () => {
  const events: AgentEvent[] = [
    ...DONE_TURN,
    { seq: 6, type: "turn_start", agent: "manager", time: T(6), turn_id: "t2", message: "Train đi" },
    { seq: 7, type: "agent_start", agent: "model-agent", time: T(7), task: "tạo config" },
  ];
  const history = prepareHistory(events);
  assert.deepEqual(history.items.map((item) => item.kind), ["user", "agent", "user", "error"]);
  const last = history.items[history.items.length - 1];
  assert.ok(last.kind === "error" && last.error.code === "noReply");
  assert.ok(history.openTurn);
  assert.equal(history.openTurn?.turnId, "t2");
  assert.equal(history.openTurn?.itemId, last.id);
  assert.equal(history.openTurn?.trace.steps.length, 1);
  assert.equal(history.lastSeq, 7);
});

test("mọi lượt đã xong, hoặc lượt dở dang không phải lượt cuối: không có openTurn", () => {
  assert.equal(prepareHistory(DONE_TURN).openTurn, null);
  const superseded: AgentEvent[] = [
    { seq: 1, type: "turn_start", time: T(1), turn_id: "t0", message: "lượt bị cắt (server restart)" },
    ...DONE_TURN.map((event) => ({ ...event, seq: (event.seq ?? 0) + 1 })),
  ];
  const history = prepareHistory(superseded);
  assert.deepEqual(history.items.map((item) => item.kind), ["user", "error", "user", "agent"]);
  assert.equal(history.openTurn, null);
});

test("lượt dở dang không có turn_id: không nhận lại được, không có openTurn", () => {
  const history = prepareHistory([{ seq: 1, type: "turn_start", time: T(1), message: "hi" }]);
  assert.deepEqual(history.items.map((item) => item.kind), ["user", "error"]);
  assert.equal(history.openTurn, null);
});

test("finishedJobIds: job đã có kết quả cuối; job hết giờ chờ rồi được theo dõi lại thì chưa", () => {
  const events: AgentEvent[] = [
    { seq: 1, type: "job_started", time: T(1), job_id: "j1" },
    { seq: 2, type: "job_done", time: T(2), job_id: "j1", status: 1 },
    { seq: 3, type: "job_started", time: T(3), job_id: "j2" },
    { seq: 4, type: "job_watch_timeout", time: T(4), job_id: "j2" },
    { seq: 5, type: "job_watch", time: T(5), job_id: "j2" },
    { seq: 6, type: "job_started", time: T(6), job_id: "j3" },
    { seq: 7, type: "job_failed", time: T(7), job_id: "j4" },
  ];
  assert.deepEqual(prepareHistory(events).finishedJobIds.sort(), ["j1", "j4"]);
});

test("activeDataset: dataset của lượt / lần tải lên gần nhất; không có thì null", () => {
  assert.equal(prepareHistory([]).activeDataset, null);
  const upload: AgentEvent = {
    seq: 6,
    type: "dataset_uploaded",
    time: T(6),
    dataset_id: "ds-up",
    name: "glass",
    data_type: "classification",
    filename: "glass.csv",
    size_bytes: 10,
  };
  assert.deepEqual(prepareHistory([...DONE_TURN, upload]).activeDataset, { id: "ds-up", name: "glass", problemType: "classification" });
  // Lượt sau lần tải lên dùng dataset khác: dataset đó là dataset đang làm việc.
  const later = DONE_TURN.map((event) => ({ ...event, seq: (event.seq ?? 0) + 10 }));
  assert.deepEqual(prepareHistory([{ ...upload, seq: 1 }, ...later]).activeDataset, { id: "ds-1" });
});

test("restoredPartial: notice nạp-một-phần mới nhất chưa có lượt nào sau nó", () => {
  const partial: AgentEvent = { seq: 6, type: "session_restored_partial", time: T(6) };
  assert.equal(prepareHistory(DONE_TURN).restoredPartial, false);
  // Không có lượt nào sau: bộ nhớ agent vẫn đang thiếu.
  assert.equal(prepareHistory([...DONE_TURN, partial]).restoredPartial, true);
  // Có lượt mới sau notice: thôi báo.
  const later = DONE_TURN.map((event) => ({ ...event, seq: (event.seq ?? 0) + 10 }));
  assert.equal(prepareHistory([...DONE_TURN, partial, ...later]).restoredPartial, false);
  // Nạp một phần lần nữa sau lượt đó: lại báo.
  assert.equal(prepareHistory([...DONE_TURN, partial, ...later, { ...partial, seq: 20 }]).restoredPartial, true);
});

test("sessionSwitch: ?s= vừa render -> giữ / dọn / mở phiên / chờ lần render sau", () => {
  // I1: đang nạp X thì ?s= bị bỏ - phải dọn (tắt trạng thái đang tải), không được giữ.
  assert.equal(sessionSwitch({ rendered: null, live: null, loading: "X", shown: null }), "clear");
  assert.equal(sessionSwitch({ rendered: null, live: null, loading: null, shown: "S" }), "clear");
  // Đang nạp / đang hiện đúng phiên đó (kể cả tiếng vọng lần ghi của chính hook): giữ, không nạp lại.
  assert.equal(sessionSwitch({ rendered: "X", live: "X", loading: "X", shown: null }), "keep");
  assert.equal(sessionSwitch({ rendered: "S", live: "S", loading: null, shown: "S" }), "keep");
  assert.equal(sessionSwitch({ rendered: null, live: null, loading: null, shown: null }), "keep");
  // Người dùng mở phiên khác (link, nút Back): mở, kể cả khi đang nạp phiên khác.
  assert.equal(sessionSwitch({ rendered: "Y", live: "Y", loading: null, shown: "S" }), "open");
  assert.equal(sessionSwitch({ rendered: "Y", live: "Y", loading: "X", shown: null }), "open");
  // Lần render cũ (URL thật đã đổi tiếp): chờ lần render mang giá trị mới nhất.
  assert.equal(sessionSwitch({ rendered: "Z", live: null, loading: null, shown: null }), "wait");
});

test("urlWithSession: chỉ đổi ?s=, giữ tham số khác và hash; không đổi gì thì null", () => {
  const at = (href: string) => {
    const url = new URL(href, "http://x");
    return { pathname: url.pathname, search: url.search, hash: url.hash };
  };
  assert.equal(urlWithSession(at("/agent?prompt=hi#end"), "Z"), "/agent?prompt=hi&s=Z#end");
  assert.equal(urlWithSession(at("/agent?s=A&prompt=hi#end"), "B"), "/agent?s=B&prompt=hi#end");
  assert.equal(urlWithSession(at("/agent?s=A&prompt=hi#end"), null), "/agent?prompt=hi#end");
  assert.equal(urlWithSession(at("/agent?s=A"), null), "/agent");
  assert.equal(urlWithSession(at("/agent?s=a%2Fb"), "a/b"), null);
  assert.equal(urlWithSession(at("/agent?x=1"), null), null);
  assert.equal(sessionFromSearch("?prompt=hi&s=a%2Fb"), "a/b");
  assert.equal(sessionFromSearch("?s="), null);
  assert.equal(sessionFromSearch(""), null);
});

test("ghi ?s= liên tiếp: lần ghi cuối thắng, tiếng vọng tới trễ của lần ghi cũ không đè lần mới", () => {
  // URL thật, đổi đồng bộ như history.replaceState (AgentWorkspace).
  const location = { pathname: "/agent", search: "?prompt=hi", hash: "#end" };
  const write = (id: string | null) => {
    const next = urlWithSession(location, id);
    if (next === null) return;
    const url = new URL(next, "http://x");
    location.search = url.search;
    location.hash = url.hash;
  };
  // Tin nhắn đầu: server cấp Z (adoptSession); ngay sau đó phiên Z không còn (markSessionMissing -> null).
  write("Z");
  write(null);
  assert.equal(`${location.pathname}${location.search}${location.hash}`, "/agent?prompt=hi#end");
  const live = sessionFromSearch(location.search);
  // Router render trễ giá trị Z: lần render cũ - không mở lại Z.
  assert.equal(sessionSwitch({ rendered: "Z", live, loading: null, shown: null }), "wait");
  // Rồi render giá trị cuối (null): trùng màn hình hiện tại.
  assert.equal(sessionSwitch({ rendered: null, live, loading: null, shown: null }), "keep");
});

test("nút Back / Forward: mở phiên & chat mới dùng pushState, server cấp phiên / xoá phiên dùng replaceState, không lặp", () => {
  // Mô phỏng lịch sử trình duyệt + state của hook (loading / shown).
  const stack: string[] = ["/agent?prompt=hi#top"];
  let cursor = 0;
  let loading: string | null = null;
  let shown: string | null = null;

  const currentLocation = () => {
    const url = new URL(stack[cursor], "http://x");
    return { pathname: url.pathname, search: url.search, hash: url.hash };
  };
  const writeUrl = (id: string | null, mode: SessionUrlMode) => {
    const next = urlWithSession(currentLocation(), id);
    if (next === null) return;
    if (mode === "push") {
      stack.splice(cursor + 1);
      stack.push(next);
      cursor += 1;
    } else {
      stack[cursor] = next;
    }
  };
  const onUrlRender = () => {
    const live = sessionFromSearch(currentLocation().search);
    const action = sessionSwitch({ rendered: live, live, loading, shown });
    if (action === "open") {
      loading = live;
      shown = null;
    } else if (action === "clear") {
      loading = null;
      shown = null;
    }
    return action;
  };

  // 1. Tin đầu ở màn chào -> server cấp A (replaceState): không tạo mục trống phía trước, giữ nguyên ?prompt & hash.
  shown = "A";
  writeUrl("A", "replace");
  assert.deepEqual(stack, ["/agent?prompt=hi&s=A#top"]);
  assert.equal(onUrlRender(), "keep"); // không nạp lại lần hai

  // 2. Bấm "Cuộc trò chuyện mới" (pushState) -> mục mới không có ?s=.
  shown = null;
  writeUrl(null, "push");
  assert.deepEqual(stack, ["/agent?prompt=hi&s=A#top", "/agent?prompt=hi#top"]);
  assert.equal(onUrlRender(), "keep");

  // 3. Bấm Back -> quay về A, nạp lại A đúng một lần.
  cursor -= 1;
  assert.equal(onUrlRender(), "open");
  assert.equal(loading, "A");
  loading = null;
  shown = "A";
  assert.equal(onUrlRender(), "keep");

  // 4. Bấm Forward -> về màn chào của cuộc mới, rồi gửi tin đầu -> server cấp B (replaceState đè lên mục trống).
  cursor += 1;
  assert.equal(onUrlRender(), "clear");
  shown = "B";
  writeUrl("B", "replace");
  assert.deepEqual(stack, ["/agent?prompt=hi&s=A#top", "/agent?prompt=hi&s=B#top"]);

  // 5. Mở A từ thanh bên (pushState), rồi Back về B, rồi xoá B (replaceState null) -> Back tiếp về A, không về B đã xoá.
  loading = "A";
  shown = null;
  writeUrl("A", "push");
  assert.equal(onUrlRender(), "keep");
  cursor -= 1; // Back về B
  assert.equal(onUrlRender(), "open");
  loading = null;
  shown = "B";
  // Xoá B đang mở -> openSession(null) ghi replaceState
  shown = null;
  writeUrl(null, "replace");
  assert.deepEqual(stack, ["/agent?prompt=hi&s=A#top", "/agent?prompt=hi#top", "/agent?prompt=hi&s=A#top"]);
  cursor -= 1; // Back -> về thẳng A đầu tiên
  assert.equal(onUrlRender(), "open");
  assert.equal(loading, "A");
});

test("attemptHistory: lỗi mạng / API mới thử lại; dựng lịch sử hỏng thì dừng (không thử lại)", async () => {
  const events: AgentEvent[] = DONE_TURN;
  const ok = await attemptHistory(async () => ({ events, lastSeq: 5 }), prepareHistory);
  assert.equal(ok.kind, "ok");
  assert.equal(ok.kind === "ok" && ok.value.items.length, 2);

  // I3: một sự kiện hỏng làm prepareHistory ném lỗi - không phải lỗi tạm thời.
  const malformed = [...DONE_TURN, null as unknown as AgentEvent];
  const broken = await attemptHistory(async () => ({ events: malformed, lastSeq: 6 }), prepareHistory);
  assert.equal(broken.kind, "broken");
  assert.equal(broken.kind === "broken" && broken.lastSeq, 6);
  assert.equal(broken.kind === "broken" && broken.events, malformed);

  const fail = (error: unknown) => attemptHistory(() => Promise.reject(error), prepareHistory);
  assert.equal((await fail(new SessionNotFoundError())).kind, "missing");
  assert.equal((await fail(new SessionsApiError(422, "bad id"))).kind, "missing");
  assert.equal((await fail(new HistoryUnavailableError())).kind, "retry");
  assert.equal((await fail(new SessionsApiError(401, ""))).kind, "retry");
  assert.equal((await fail(new TypeError("Failed to fetch"))).kind, "retry");
});

test("historyRetryDelay: lỗi tạm thời thì chờ lâu dần rồi thử lại, quá số lần thì thôi (ô soạn tin không bị khoá mãi)", () => {
  assert.deepEqual([1, 2, 3, 4].map(historyRetryDelay), [2_000, 4_000, 6_000, 8_000]);
  assert.equal(historyRetryDelay(5), null);
  assert.equal(historyRetryDelay(50), null);
});
