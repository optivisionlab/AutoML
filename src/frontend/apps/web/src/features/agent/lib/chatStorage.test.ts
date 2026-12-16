/**
 * Phần còn lại của lib/chatStorage.ts: xoá khoá agent của tab khi đăng xuất, và bỏ sự kiện thẻ xác nhận đã có trong
 * lịch sử vừa nạp.
 *
 * Chạy (từ src/frontend):
 *   npx tsc --module commonjs --target es2020 --moduleResolution node --esModuleInterop --skipLibCheck \
 *     --lib es2020,dom --types node --outDir node_modules/.cache/review-test --rootDir apps/web/src \
 *     apps/web/src/features/agent/lib/chatStorage.test.ts
 *   node --test "$PWD/node_modules/.cache/review-test/features/agent/lib/chatStorage.test.js"
 */
import test from "node:test";
import assert from "node:assert/strict";
import { clearAgentTabStorage, isStaleAction, type EnumerableStorage } from "./chatStorage";

class FakeStorage implements EnumerableStorage {
  data = new Map<string, string>();
  get length(): number {
    if (this.options.broken) throw new Error("SecurityError");
    return this.data.size;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  constructor(private options: { broken?: boolean } = {}) {}
  getItem(key: string): string | null {
    if (this.options.broken) throw new Error("SecurityError");
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    if (this.options.broken) throw new Error("SecurityError");
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    if (this.options.broken) throw new Error("SecurityError");
    this.data.delete(key);
  }
}

test("đăng xuất: xoá mọi khoá agent của tab (chat + session_id của bản cũ), giữ khoá khác", () => {
  const storage = new FakeStorage();
  storage.setItem("hautoml:agent-chat:u1", "x");
  storage.setItem("hautoml:agent-session:u1", "s1");
  storage.setItem("other-key", "y");
  clearAgentTabStorage(storage);
  assert.deepEqual([...storage.data.keys()], ["other-key"]);
  assert.doesNotThrow(() => clearAgentTabStorage(new FakeStorage({ broken: true })));
});

test("isStaleAction: sự kiện thẻ xác nhận đã có trong lịch sử vừa nạp (seq <= mốc) bị bỏ", () => {
  assert.equal(isStaleAction(10, 42), true);
  assert.equal(isStaleAction(42, 42), true);
  assert.equal(isStaleAction(43, 42), false);
  assert.equal(isStaleAction(10, null), false); // chưa nạp lịch sử: xử lý như thường
  assert.equal(isStaleAction(undefined, 42), false);
});
