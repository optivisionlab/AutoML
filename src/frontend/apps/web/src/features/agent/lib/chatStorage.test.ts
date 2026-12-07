/**
 * Lưu / khôi phục hiển thị chat qua sessionStorage (lib/chatStorage.ts): reload cùng tab
 * vẫn thấy lại tin nhắn, storage hỏng / đầy không làm hỏng trang.
 *
 * Chạy (từ src/frontend):
 *   npx tsc --module commonjs --target es2020 --moduleResolution node --esModuleInterop --skipLibCheck \
 *     --lib es2020,dom --types node --outDir node_modules/.cache/review-test --rootDir apps/web/src \
 *     apps/web/src/features/agent/lib/chatStorage.test.ts
 *   node --test "$PWD/node_modules/.cache/review-test/features/agent/lib/chatStorage.test.js"
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_STORED_ITEMS,
  chatStorageKey,
  clearAgentTabStorage,
  isStaleAction,
  loadChat,
  prepareRestored,
  restoredNotice,
  saveChat,
  type StorageLike,
} from "./chatStorage";
import { OrphanTurns } from "./orphanTurns";

class FakeStorage implements StorageLike {
  data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  constructor(private options: { limit?: number; broken?: boolean } = {}) {}
  getItem(key: string): string | null {
    if (this.options.broken) throw new Error("SecurityError");
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    if (this.options.broken) throw new Error("SecurityError");
    if (this.options.limit !== undefined && value.length > this.options.limit) throw new Error("QuotaExceededError");
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    if (this.options.broken) throw new Error("SecurityError");
    this.data.delete(key);
  }
}

type Item = { id: number; kind: string; text?: string; retryText?: string; jobId?: string };
const items = (n: number, from = 1): Item[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + i, kind: "user", text: `tin nhắn số ${from + i}` }));

test("round trip: cùng phiên đọc lại đúng items và jobs", () => {
  const storage = new FakeStorage();
  const chat = {
    sessionId: "s1",
    items: [{ id: 1, kind: "user", text: "hi" }],
    jobs: { j1: { jobId: "j1", status: "running" } },
    activeDataset: { id: "d1", name: "glass", problemType: "classification" },
  };
  saveChat("u1", chat, storage);
  assert.deepEqual(loadChat("u1", "s1", storage), { ...chat, pendingTurns: [] }); // đọc ra luôn có pendingTurns
});

test("khác phiên thì không khôi phục; phiên null khớp phiên null", () => {
  const storage = new FakeStorage();
  saveChat("u1", { sessionId: "s1", items: items(2), jobs: {} }, storage);
  assert.equal(loadChat("u1", "s2", storage), null);
  assert.equal(loadChat("u2", "s1", storage), null);
  saveChat("u1", { sessionId: null, items: items(1), jobs: {} }, storage);
  assert.deepEqual(loadChat("u1", null, storage)?.items, items(1));
});

test(`chỉ giữ ${MAX_STORED_ITEMS} item cuối`, () => {
  const storage = new FakeStorage();
  saveChat("u1", { sessionId: "s1", items: items(250), jobs: {} }, storage);
  const loaded = loadChat<Item, unknown>("u1", "s1", storage);
  assert.equal(loaded?.items.length, 200);
  assert.equal(loaded?.items[0].id, 51);
  assert.equal(loaded?.items[199].id, 250);
});

test("storage đầy: bỏ tin cũ, giữ đoạn cuối", () => {
  const oneItem = JSON.stringify(items(1)[0]).length;
  const storage = new FakeStorage({ limit: oneItem * 10 + 200 });
  saveChat("u1", { sessionId: "s1", items: items(50), jobs: {} }, storage);
  const loaded = loadChat<Item, unknown>("u1", "s1", storage);
  assert.ok(loaded && loaded.items.length > 0 && loaded.items.length < 50);
  assert.equal(loaded.items[loaded.items.length - 1].id, 50);
  const ids = loaded.items.map((item) => item.id);
  assert.deepEqual(ids, items(ids.length, 51 - ids.length).map((item) => item.id)); // đoạn đuôi liền mạch
});

test("storage bị chặn: không ném lỗi, đọc ra null", () => {
  const storage = new FakeStorage({ broken: true });
  assert.doesNotThrow(() => saveChat("u1", { sessionId: "s1", items: items(3), jobs: {} }, storage));
  assert.equal(loadChat("u1", "s1", storage), null);
});

test("dữ liệu hỏng hoặc khác phiên bản: null", () => {
  const storage = new FakeStorage();
  storage.setItem(chatStorageKey("u1"), "{");
  assert.equal(loadChat("u1", "s1", storage), null);
  storage.setItem(chatStorageKey("u1"), JSON.stringify({ v: 2, sessionId: "s1", items: items(1), jobs: {} }));
  assert.equal(loadChat("u1", "s1", storage), null);
  storage.setItem(chatStorageKey("u1"), JSON.stringify({ v: 1, sessionId: "s1", items: "x", jobs: {} }));
  assert.equal(loadChat("u1", "s1", storage), null);
});

test("lưu danh sách rỗng (cuộc trò chuyện mới) giữ bản ghi rỗng: reload không hiện lại tin cũ", () => {
  const storage = new FakeStorage();
  saveChat("u1", { sessionId: "s1", items: items(2), jobs: {} }, storage);
  saveChat("u1", { sessionId: "s1", items: [], jobs: {} }, storage);
  const loaded = loadChat("u1", "s1", storage);
  assert.ok(loaded, "vẫn có bản ghi - để biết chat đã được lưu (trang trống là có chủ ý)");
  assert.deepEqual(loaded.items, []);
});

test("prepareRestored: bỏ nút Gửi lại, bỏ thông báo khôi phục cũ, tính id kế tiếp và job đã báo", () => {
  const restored = prepareRestored<Item>([
    { id: 3, kind: "error", retryText: "x" },
    { id: 5, kind: "restored" },
    { id: 7, kind: "job", jobId: "j9" },
    { id: 8, kind: "user" },
  ], { j9: { status: "completed" } });
  assert.deepEqual(restored.items.map((item) => item.id), [3, 7, 8]);
  assert.equal("retryText" in restored.items[0], false);
  assert.equal(restored.nextId, 9);
  assert.deepEqual(restored.reportedJobIds, ["j9"]);
  assert.deepEqual(prepareRestored<Item>([]), { items: [], nextId: 1, reportedJobIds: [], pendingTurns: [] });
});

test("prepareRestored: chỉ coi là đã báo kết quả khi job đã xong (thẻ job lúc bắt đầu chưa tính)", () => {
  const restored = prepareRestored<Item>(
    [
      { id: 1, kind: "job", jobId: "running" },
      { id: 2, kind: "job", jobId: "done" },
      { id: 3, kind: "job", jobId: "failed" },
      { id: 4, kind: "job", jobId: "cancelled" },
      { id: 5, kind: "job", jobId: "missing" },
    ],
    { running: { status: "running" }, done: { status: "completed" }, failed: { status: "failed" }, cancelled: { status: "cancelled" } },
  );
  assert.deepEqual(restored.reportedJobIds, ["done", "failed", "cancelled"]);
});

test("prepareRestored: chỉ còn thông báo (không có tin thật) thì coi như không có gì để khôi phục", () => {
  const restored = prepareRestored<Item>([{ id: 1, kind: "notice" }, { id: 2, kind: "restored" }]);
  assert.deepEqual(restored.items, []);
  assert.deepEqual(restored.pendingTurns, []);
});

test("prepareRestored: giữ lượt đang chờ kết quả có item còn trên màn hình", () => {
  const restored = prepareRestored<Item>(
    [{ id: 3, kind: "error" }, { id: 4, kind: "user" }],
    {},
    [
      { turnId: "t1", itemId: 3, confirmed: true },
      { turnId: "t2", itemId: 99, confirmed: true },
      { turnId: "t3", confirmed: true },
    ],
  );
  assert.deepEqual(restored.pendingTurns, [{ turnId: "t1", itemId: 3, confirmed: true }]);
});

test("lượt đang chờ được lưu cùng chat; bản ghi hỏng bị bỏ", () => {
  const storage = new FakeStorage();
  const pendingTurns = [{ turnId: "t1", itemId: 3, confirmed: false }];
  saveChat("u1", { sessionId: "s1", items: items(3), jobs: {}, pendingTurns }, storage);
  assert.deepEqual(loadChat("u1", "s1", storage)?.pendingTurns, pendingTurns);
  storage.setItem(
    chatStorageKey("u1"),
    JSON.stringify({ v: 1, sessionId: "s1", items: items(1), jobs: {}, pendingTurns: [{ turnId: 5 }, "x", { turnId: "ok", itemId: 1, confirmed: true }] }),
  );
  assert.deepEqual(loadChat("u1", "s1", storage)?.pendingTurns, [{ turnId: "ok", itemId: 1, confirmed: true }]);
});

test("restoredNotice: đã khôi phục được chat thì không chèn thông báo 'không hiện lại được tin cũ'", () => {
  assert.equal(restoredNotice(true, ["j1"]), null);
  assert.deepEqual(restoredNotice(false, ["j1"]), { kind: "restored", jobIds: ["j1"] });
});

test("OrphanTurns.pending: chụp các lượt đang chờ để lưu", () => {
  const orphans = new OrphanTurns();
  orphans.add("t1", 3, true);
  orphans.add("t2", undefined, false);
  assert.deepEqual(orphans.pending(), [
    { turnId: "t1", itemId: 3, confirmed: true },
    { turnId: "t2", itemId: undefined, confirmed: false },
  ]);
});

test("bỏ item / job / dataset sai cấu trúc (bản lưu cũ sau khi đổi code) thay vì làm vỡ trang", () => {
  const storage = new FakeStorage();
  const trace = { steps: [], configs: [], jobIds: [] };
  const good = [
    { id: 1, at: 1, kind: "user", text: "a" },
    { id: 2, at: 2, kind: "agent", text: "b", trace, agents: [] },
    { id: 3, at: 3, kind: "upload", dataset: { id: "d1", name: "x" } },
    { id: 4, at: 4, kind: "error", error: { code: "network" } },
    { id: 5, at: 5, kind: "error", error: { code: "server" }, trace },
    { id: 6, at: 6, kind: "job", jobId: "j1" },
    { id: 7, at: 7, kind: "restored", jobIds: ["j1"] },
    { id: 8, at: 8, kind: "notice", code: "sessionLost" },
  ];
  const bad = [
    { id: 9, kind: "agent", text: "không có trace", agents: [] },
    { id: 10, kind: "agent", text: "trace hỏng", trace: { steps: "x" }, agents: [] },
    { id: 11, kind: "user" },
    { id: "12", kind: "user", text: "id không phải số" },
    { id: 13, kind: "upload", dataset: null },
    { id: 14, kind: "error", error: {} },
    { id: 15, kind: "job" },
    { id: 16, kind: "lạ", text: "x" },
    { id: 17, at: "hôm qua", kind: "user", text: "at sai kiểu" },
    null,
  ];
  storage.setItem(
    chatStorageKey("u1"),
    JSON.stringify({
      v: 1,
      sessionId: "s1",
      items: [...good, ...bad],
      jobs: { j1: { jobId: "j1", status: "completed" }, j2: { jobId: "j2" }, j3: "x" },
      activeDataset: { name: "không có id" },
    }),
  );
  const loaded = loadChat<{ id: number }, unknown>("u1", "s1", storage);
  assert.deepEqual(loaded?.items.map((item) => item.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(Object.keys(loaded?.jobs ?? {}), ["j1"]);
  assert.equal(loaded?.activeDataset, null);
});

test("đăng xuất: xoá mọi khoá agent của tab (chat + session_id), giữ khoá khác", () => {
  const storage = new FakeStorage();
  storage.setItem("hautoml:agent-chat:u1", "x");
  storage.setItem("hautoml:agent-session:u1", "s1");
  storage.setItem("other-key", "y");
  clearAgentTabStorage(storage);
  assert.deepEqual([...storage.data.keys()], ["other-key"]);
  assert.doesNotThrow(() => clearAgentTabStorage(new FakeStorage({ broken: true })));
});

test("lastSeq (mốc sự kiện đã thấy) được lưu và đọc lại; sai kiểu thì bỏ", () => {
  const storage = new FakeStorage();
  saveChat("u1", { sessionId: "s1", items: items(1), jobs: {}, lastSeq: 42 }, storage);
  assert.equal(loadChat("u1", "s1", storage)?.lastSeq, 42);
  storage.setItem(chatStorageKey("u1"), JSON.stringify({ v: 1, sessionId: "s1", items: items(1), jobs: {}, lastSeq: "42" }));
  assert.equal(loadChat("u1", "s1", storage)?.lastSeq, undefined);
});

test("isStaleAction: sự kiện thẻ xác nhận cũ hơn mốc đã lưu (gồm cuộc trò chuyện trước) bị bỏ khi phát lại", () => {
  assert.equal(isStaleAction(10, 42), true);
  assert.equal(isStaleAction(42, 42), true);
  assert.equal(isStaleAction(43, 42), false);
  assert.equal(isStaleAction(10, null), false); // không có bản lưu: xử lý như cũ
  assert.equal(isStaleAction(undefined, 42), false);
});
