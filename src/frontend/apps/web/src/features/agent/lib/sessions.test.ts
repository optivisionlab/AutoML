/**
 * Test cho lib/sessions.ts: nhóm phiên theo lịch địa phương (Hôm nay / 7 / 30 ngày / Cũ hơn) và gộp trang danh sách.
 * Biên dịch và chạy bằng tsc thuần + node:test (xem eventAdapter.test.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  openSessionId,
  clampTitle,
  filterSessions,
  groupSessions,
  markNewResults,
  mergePage,
  refreshLimit,
  replaceList,
  MAX_TITLE_LENGTH,
} from "./sessions";
import type { SessionSummary } from "./sessionsApi";

const mk = (id: string, updatedMs: number): SessionSummary => ({
  session_id: id,
  title: id,
  preview: "",
  created_at: 0,
  updated_at: updatedMs / 1000,
  turn_count: 1,
  active: false,
});

const NOW = new Date(2026, 5, 15, 14, 30, 0, 0); // 15/06/2026 14:30 local
const SOD = new Date(2026, 5, 15).getTime();
const D7 = new Date(2026, 5, 15 - 7).getTime();
const D30 = new Date(2026, 5, 15 - 30).getTime();
const ids = (xs: SessionSummary[]) => xs.map((s) => s.session_id);

test("groupSessions: đúng 00:00 hôm nay -> today, sớm hơn 1ms -> week", () => {
  const g = groupSessions([mk("a", SOD), mk("b", SOD - 1)], NOW);
  assert.deepEqual(ids(g.today), ["a"]);
  assert.deepEqual(ids(g.week), ["b"]);
});

test("groupSessions: mốc 7 ngày (lịch) là week, sớm hơn 1ms là month", () => {
  const g = groupSessions([mk("a", D7), mk("b", D7 - 1)], NOW);
  assert.deepEqual(ids(g.week), ["a"]);
  assert.deepEqual(ids(g.month), ["b"]);
});

test("groupSessions: mốc 30 ngày là month, sớm hơn 1ms là older", () => {
  const g = groupSessions([mk("a", D30), mk("b", D30 - 1)], NOW);
  assert.deepEqual(ids(g.month), ["a"]);
  assert.deepEqual(ids(g.older), ["b"]);
});

test("groupSessions: tương lai (lệch đồng hồ) -> today; giữ thứ tự đầu vào trong từng nhóm", () => {
  const g = groupSessions([mk("f", NOW.getTime() + 3600_000), mk("t2", SOD + 5), mk("t1", SOD + 9), mk("o", 0)], NOW);
  assert.deepEqual(ids(g.today), ["f", "t2", "t1"]);
  assert.deepEqual(ids(g.older), ["o"]);
  assert.deepEqual(g.week, []);
});

test("groupSessions: qua DST dùng ngày lịch, không phải bội của 86400s", () => {
  // 29/03/2026 là chuyển giờ mùa hè ở châu Âu; ở múi giờ khác vẫn phải bằng new Date(y,m,d-7).
  const now = new Date(2026, 2, 30, 10, 0, 0);
  const boundary = new Date(2026, 2, 30 - 7).getTime();
  const g = groupSessions([mk("a", boundary), mk("b", boundary - 1)], now);
  assert.deepEqual(ids(g.week), ["a"]);
  assert.deepEqual(ids(g.month), ["b"]);
});

test("refreshLimit: min(100, max(30, loaded))", () => {
  assert.equal(refreshLimit(0), 30);
  assert.equal(refreshLimit(45), 45);
  assert.equal(refreshLimit(500), 100);
});

test("replaceList: thay danh sách, bỏ trùng session_id (giữ bản đầu), lấy next_before của phản hồi", () => {
  const r = replaceList({ items: [mk("a", 3000), mk("b", 2000), mk("a", 1000)], next_before: 7 });
  assert.deepEqual(ids(r.items), ["a", "b"]);
  assert.equal(r.items[0].updated_at, 3);
  assert.equal(r.nextBefore, 7);
});

test("mergePage: nối trang sau, bỏ trùng, giữ thứ tự, lấy next_before mới", () => {
  const cur = [mk("a", 3000), mk("b", 2000)];
  const r = mergePage(cur, { items: [mk("b", 2000), mk("c", 1000)], next_before: null });
  assert.deepEqual(ids(r.items), ["a", "b", "c"]);
  assert.equal(r.nextBefore, null);
});

test("clampTitle: cắt khoảng trắng; rỗng hoặc quá dài -> null", () => {
  assert.equal(clampTitle("  abc  "), "abc");
  assert.equal(clampTitle("   "), null);
  assert.equal(clampTitle("x".repeat(MAX_TITLE_LENGTH)), "x".repeat(MAX_TITLE_LENGTH));
  assert.equal(clampTitle("x".repeat(MAX_TITLE_LENGTH + 1)), null);
});

test("openSessionId: đang nạp -> phiên trên URL; hook đã có id thì ưu tiên; không nạp / không URL -> null", () => {
  assert.equal(openSessionId(null, "u1", true), "u1");
  assert.equal(openSessionId("h1", "u1", true), "h1");
  assert.equal(openSessionId("h1", null, false), "h1");
  assert.equal(openSessionId(null, "u1", false), null); // chat mới: URL cũ chưa kịp đồng bộ
  assert.equal(openSessionId(null, null, true), null);
});

// ------------------------------------------------------------------ chấm "có kết quả mới" (§7.7 mục 2)

const at = (id: string, updatedSec: number): SessionSummary => ({ ...mk(id, 0), updated_at: updatedSec });

test("markNewResults: lần nạp đầu chỉ ghi nhận mốc, không chấm nào", () => {
  const marks = markNewResults(null, [at("a", 10), at("b", 20)], "a");
  assert.deepEqual(marks.fresh, []);
  assert.deepEqual(marks.seen, { a: 10, b: 20 });
});

test("markNewResults: phiên KHÔNG đang mở có updated_at tăng -> chấm; phiên đang mở tăng -> không chấm, mốc theo kịp", () => {
  const first = markNewResults(null, [at("a", 10), at("b", 20)], "b");
  const next = markNewResults(first, [at("a", 15), at("b", 25)], "b");
  assert.deepEqual(next.fresh, ["a"]);
  assert.equal(next.seen.b, 25);
  // Chấm giữ qua các lần làm mới sau (không tăng thêm) tới khi mở phiên đó.
  const later = markNewResults(next, [at("a", 15), at("b", 25)], "b");
  assert.deepEqual(later.fresh, ["a"]);
});

test("markNewResults: mở phiên có chấm thì xoá chấm và cập nhật mốc; tăng lại sau khi rời thì chấm lại", () => {
  let marks = markNewResults(null, [at("a", 10), at("b", 20)], "b");
  marks = markNewResults(marks, [at("a", 15), at("b", 20)], "b");
  assert.deepEqual(marks.fresh, ["a"]);
  marks = markNewResults(marks, [at("a", 15), at("b", 20)], "a");
  assert.deepEqual(marks.fresh, []);
  assert.equal(marks.seen.a, 15);
  marks = markNewResults(marks, [at("a", 15), at("b", 20)], "b");
  assert.deepEqual(marks.fresh, []);
  marks = markNewResults(marks, [at("a", 30), at("b", 20)], "b");
  assert.deepEqual(marks.fresh, ["a"]);
});

test("markNewResults: phiên chưa từng thấy (mới tạo, trang 'Tải thêm') không chấm; updated_at không tăng thì không chấm", () => {
  let marks = markNewResults(null, [at("a", 10)], null);
  marks = markNewResults(marks, [at("n", 50), at("a", 10), at("old", 1)], null);
  assert.deepEqual(marks.fresh, []);
  assert.deepEqual(marks.seen, { a: 10, n: 50, old: 1 });
  marks = markNewResults(marks, [at("n", 40), at("a", 10)], null); // lùi (lệch đồng hồ): không chấm
  assert.deepEqual(marks.fresh, []);
});

test("markNewResults: mở phiên có chấm nhưng nó không nằm trong danh sách đang hiện vẫn xoá chấm", () => {
  let marks = markNewResults(null, [at("a", 10), at("b", 20)], "b");
  marks = markNewResults(marks, [at("a", 15), at("b", 20)], "b");
  marks = markNewResults(marks, [at("b", 20)], "a");
  assert.deepEqual(marks.fresh, []);
});

test("markNewResults: không có gì đổi -> trả lại đúng object cũ (không vẽ lại thanh bên)", () => {
  const marks = markNewResults(markNewResults(null, [at("a", 10)], "a"), [at("a", 12)], "a");
  assert.equal(markNewResults(marks, [at("a", 12)], "a"), marks);
});

test("filterSessions: tìm không phân biệt hoa thường trên title / preview; từ khoá trống giữ nguyên tham chiếu", () => {
  const list: SessionSummary[] = [
    { ...mk("a", 0), title: "Huấn luyện dự đoán Churn", preview: "F1 đạt 0.89" },
    { ...mk("b", 0), title: "Phân tích bảng doanh thu", preview: "12 cột số" },
  ];
  assert.equal(filterSessions(list, "   "), list);
  assert.deepEqual(filterSessions(list, "CHURN").map((s) => s.session_id), ["a"]);
  assert.deepEqual(filterSessions(list, "12 cột").map((s) => s.session_id), ["b"]);
  assert.deepEqual(filterSessions(list, "không tồn tại"), []);
});

import { listErrorStatus } from "./sessions";
import { HistoryUnavailableError, SessionsApiError } from "./sessionsApi";

test("listErrorStatus: 401 (token đang được làm mới) giữ nguyên trạng thái, không hiện lỗi", () => {
  assert.equal(listErrorStatus(new SessionsApiError(401, "Unauthorized"), "ready"), "ready");
  assert.equal(listErrorStatus(new SessionsApiError(401, ""), "loading"), "loading");
  assert.equal(listErrorStatus(new HistoryUnavailableError(), "ready"), "unavailable");
  assert.equal(listErrorStatus(new SessionsApiError(500, "boom"), "ready"), "error");
  assert.equal(listErrorStatus(new TypeError("Failed to fetch"), "ready"), "error");
});
