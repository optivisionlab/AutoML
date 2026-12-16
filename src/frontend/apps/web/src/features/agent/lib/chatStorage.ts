/**
 * Phần còn lại của việc lưu chat agent trong trình duyệt. Hiển thị chat và session_id giờ lấy từ server
 * (lịch sử phiên, `?s=` trên URL - session_history_design.md §7.1): sessionStorage không còn giữ gì cho agent.
 *
 * - isStaleAction: sự kiện thẻ xác nhận đã nằm trong lịch sử trang vừa nạp thì không dựng lại thẻ.
 * - clearAgentTabStorage: đăng xuất xoá các khoá agent mà bản cũ (lưu chat trong tab) có thể còn để lại.
 *
 * Mọi truy cập storage đều có thể ném lỗi (chế độ riêng tư, bị chặn) nên không hàm nào ở đây ném lỗi ra ngoài.
 * Không import từ hooks/ hay "@/" để test biên dịch được bằng tsc thuần.
 */

/** Mọi khoá agent trong sessionStorage của tab (bản cũ lưu chat + session_id ở đây). */
const AGENT_KEY_PREFIX = "hautoml:agent-";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Storage duyệt được các khoá (window.sessionStorage có length + key()). */
export interface EnumerableStorage extends StorageLike {
  readonly length: number;
  key(index: number): string | null;
}

function defaultStorage(): EnumerableStorage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * Sự kiện thẻ xác nhận (action_pending / action_resolved) đã nằm trong phần lịch sử trang đã nạp (seq <= mốc). Tới lại
 * thì bỏ: thẻ còn chờ thật về qua pending_actions của `hello` (kèm token mới). restoredSeq null = xử lý như thường.
 */
export function isStaleAction(eventSeq: unknown, restoredSeq: number | null): boolean {
  return typeof restoredSeq === "number" && typeof eventSeq === "number" && eventSeq <= restoredSeq;
}

/** Đăng xuất: xoá mọi khoá agent của tab - máy dùng chung không còn lại gì. */
export function clearAgentTabStorage(storage: EnumerableStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key && key.startsWith(AGENT_KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // storage bị chặn: không có gì để xoá
  }
}
