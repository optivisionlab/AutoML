/**
 * Test cho API lịch sử phiên (lib/sessionsApi.ts) với fetch giả: không gọi mạng thật.
 * Biên dịch và chạy bằng tsc thuần + node:test (xem eventAdapter.test.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  HistoryUnavailableError,
  SessionNotFoundError,
  SessionsApiError,
  createSessionsApi,
  isSessionNotFound,
  isTransientSessionsError,
} from "./sessionsApi";

const BASE = "http://agent.test";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** fetch giả: trả lần lượt các response đã định, ghi lại mọi lời gọi. */
function fakeFetch(responses: { status: number; body: unknown }[]) {
  const calls: Call[] = [];
  let index = 0;
  const fetch = async (input: unknown, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    calls.push({ url: String(input), method: init.method ?? "GET", headers: { ...(init.headers ?? {}) }, body: init.body });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "Content-Type": "application/json" } });
  };
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

const api = (responses: { status: number; body: unknown }[]) => {
  const fake = fakeFetch(responses);
  return { calls: fake.calls, client: createSessionsApi({ apiUrl: () => `${BASE}/api/v1`, fetch: fake.fetch }) };
};

const SUMMARY = {
  session_id: "s1",
  title: "Glass",
  preview: "Xong",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_100,
  turn_count: 2,
  active: false,
};

test("getSessionEvents gộp đúng nhiều trang, mỗi trang hỏi tiếp từ last_seq", async () => {
  const { calls, client } = api([
    { status: 200, body: { events: [{ seq: 1, type: "turn_start" }, { seq: 2, type: "turn_done" }], last_seq: 2, has_more: true } },
    { status: 200, body: { events: [{ seq: 3, type: "turn_start" }], last_seq: 3, has_more: true } },
    { status: 200, body: { events: [{ seq: 4, type: "turn_done" }], last_seq: 4, has_more: false } },
  ]);
  const result = await client.getSessionEvents("tok", "s1");
  assert.deepEqual(result.events.map((event) => event.seq), [1, 2, 3, 4]);
  assert.equal(result.lastSeq, 4);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      `${BASE}/api/v1/agent/sessions/s1/events?after=0&limit=500`,
      `${BASE}/api/v1/agent/sessions/s1/events?after=2&limit=500`,
      `${BASE}/api/v1/agent/sessions/s1/events?after=3&limit=500`,
    ],
  );
});

test("getSessionEvents: trang báo has_more mà last_seq không tăng thì dừng (không lặp mãi)", async () => {
  const { calls, client } = api([
    { status: 200, body: { events: [{ seq: 1 }], last_seq: 1, has_more: true } },
    { status: 200, body: { events: [], last_seq: 1, has_more: true } },
  ]);
  const result = await client.getSessionEvents("tok", "s1");
  assert.deepEqual(result.events.map((event) => event.seq), [1]);
  assert.equal(result.lastSeq, 1);
  assert.equal(calls.length, 2);
});

test("mọi hàm gửi header Authorization: Bearer <token>", async () => {
  const { calls, client } = api([
    { status: 200, body: { items: [SUMMARY], next_before: null } },
    { status: 200, body: SUMMARY },
    { status: 200, body: { events: [], last_seq: 0, has_more: false } },
    { status: 200, body: { ...SUMMARY, title: "Tên mới" } },
    { status: 200, body: { ok: true } },
  ]);
  await client.listSessions("tok-1");
  await client.getSession("tok-1", "s1");
  await client.getSessionEvents("tok-1", "s1");
  await client.renameSession("tok-1", "s1", "Tên mới");
  await client.deleteSession("tok-1", "s1");
  assert.equal(calls.length, 5);
  for (const call of calls) assert.equal(call.headers.Authorization, "Bearer tok-1", call.url);
});

test("deleteSession gọi DELETE đúng ${BASE}/api/v1/agent/sessions/{id}", async () => {
  const { calls, client } = api([{ status: 200, body: { ok: true } }]);
  await client.deleteSession("tok", "abc123");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "DELETE");
  assert.equal(calls[0].url, `${BASE}/api/v1/agent/sessions/abc123`);
});

test("listSessions: limit / before trên query, trả items + next_before", async () => {
  const { calls, client } = api([
    { status: 200, body: { items: [SUMMARY], next_before: 1_700_000_100 } },
    { status: 200, body: { items: [], next_before: null } },
  ]);
  const first = await client.listSessions("tok");
  assert.deepEqual(first, { items: [SUMMARY], next_before: 1_700_000_100 });
  await client.listSessions("tok", { limit: 10, before: 1_700_000_100.5 });
  assert.equal(calls[0].url, `${BASE}/api/v1/agent/sessions?limit=30`);
  assert.equal(calls[1].url, `${BASE}/api/v1/agent/sessions?limit=10&before=1700000100.5`);
});

test("renameSession: PATCH kèm JSON {title}, trả siêu dữ liệu mới", async () => {
  const { calls, client } = api([{ status: 200, body: { ...SUMMARY, title: "Glass v2" } }]);
  const summary = await client.renameSession("tok", "s1", "Glass v2");
  assert.equal(summary.title, "Glass v2");
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].url, `${BASE}/api/v1/agent/sessions/s1`);
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].body ?? "null"), { title: "Glass v2" });
});

test("session_id được mã hoá trên đường dẫn", async () => {
  const { calls, client } = api([{ status: 200, body: SUMMARY }]);
  await client.getSession("tok", "a/b?c");
  assert.equal(calls[0].url, `${BASE}/api/v1/agent/sessions/a%2Fb%3Fc`);
});

test("404 session_not_found -> SessionNotFoundError (không phải lỗi tạm thời)", async () => {
  for (const call of [
    (client: ReturnType<typeof createSessionsApi>) => client.getSessionEvents("tok", "gone"),
    (client: ReturnType<typeof createSessionsApi>) => client.getSession("tok", "gone"),
    (client: ReturnType<typeof createSessionsApi>) => client.deleteSession("tok", "gone"),
  ]) {
    const { client } = api([{ status: 404, body: { detail: "session_not_found" } }]);
    await assert.rejects(call(client), (error: unknown) => {
      assert.ok(error instanceof SessionNotFoundError);
      assert.ok(error instanceof SessionsApiError);
      assert.equal(error.status, 404);
      assert.equal(error.detail, "session_not_found");
      assert.equal(isTransientSessionsError(error), false);
      return true;
    });
  }
});

test("503 history_unavailable -> HistoryUnavailableError, là lỗi tạm thời", async () => {
  const { client } = api([{ status: 503, body: { detail: "history_unavailable" } }]);
  await assert.rejects(client.getSessionEvents("tok", "s1"), (error: unknown) => {
    assert.ok(error instanceof HistoryUnavailableError);
    assert.equal(error.status, 503);
    assert.equal(isTransientSessionsError(error), true);
    return true;
  });
});

test("lỗi mạng / 401 / 5xx là tạm thời; 409 / 422 thì không", async () => {
  assert.equal(isTransientSessionsError(new TypeError("Failed to fetch")), true);
  assert.equal(isTransientSessionsError(new SessionsApiError(401, "")), true);
  assert.equal(isTransientSessionsError(new SessionsApiError(502, "")), true);
  assert.equal(isTransientSessionsError(new SessionsApiError(409, "session_busy")), false);
  assert.equal(isTransientSessionsError(new SessionsApiError(422, "")), false);

  const { client } = api([{ status: 409, body: { detail: "session_busy" } }]);
  await assert.rejects(client.deleteSession("tok", "s1"), (error: unknown) => {
    assert.ok(error instanceof SessionsApiError);
    assert.equal(error instanceof SessionNotFoundError, false);
    assert.equal(error.status, 409);
    assert.equal(error.detail, "session_busy");
    return true;
  });
});

test("isSessionNotFound: chỉ 404 kèm detail session_not_found (các endpoint cũ còn 404 khác)", () => {
  assert.equal(isSessionNotFound(404, { detail: "session_not_found" }), true);
  assert.equal(isSessionNotFound(404, { detail: { code: "not_found", message: "Thẻ không còn" } }), false);
  assert.equal(isSessionNotFound(404, { detail: "Job không còn được theo dõi trong phiên này." }), false);
  assert.equal(isSessionNotFound(404, null), false);
  assert.equal(isSessionNotFound(409, { detail: "session_not_found" }), false);
});
