/**
 * Giữ hiển thị chat khi tải lại trang: lưu danh sách tin nhắn và trạng thái thẻ job vào
 * sessionStorage của tab (cùng chỗ với session_id - đóng tab là hết). Không bao giờ lưu token.
 *
 * Lịch sử chat thật (lưu server, nhiều thiết bị) là việc khác - ở đây chỉ để reload không
 * làm trống màn hình trong khi agent vẫn nhớ ngữ cảnh.
 *
 * Mọi truy cập storage đều có thể ném lỗi (chế độ riêng tư, bị chặn, đầy) nên không hàm
 * nào ở đây ném lỗi ra ngoài: storage hỏng thì trang chạy như khi chưa có tính năng này.
 * Không import từ hooks/ hay "@/" để test biên dịch được bằng tsc thuần.
 *
 * ĐỔI CẤU TRÚC ChatItem / JobView / TurnTrace / ActiveDataset thì tăng VERSION (bản lưu cũ bị bỏ qua)
 * và sửa isValidChatItem / isValidJob bên dưới cho khớp.
 */

export const MAX_STORED_ITEMS = 200;
const VERSION = 1;
/** Mọi khoá agent trong sessionStorage của tab: chat (ở đây) và session_id (hooks/useAgentSession.ts). */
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

/** Lượt bị đứt luồng đang chờ kết quả (lib/orphanTurns.ts) - lưu để reload vẫn nhận được câu trả lời. */
export interface PendingTurn {
  turnId: string;
  itemId?: number;
  confirmed: boolean;
}

/** Dataset đang làm việc (chip ở ô soạn tin + panel ngữ cảnh). */
export interface StoredDataset {
  id: string;
  name?: string;
  problemType?: string;
}

export interface StoredChat<TItem, TJob, TDataset extends StoredDataset = StoredDataset> {
  sessionId: string | null;
  items: TItem[];
  jobs: Record<string, TJob>;
  pendingTurns?: PendingTurn[];
  activeDataset?: TDataset | null;
  /**
   * seq cuối của EventBus mà trang đã xử lý lúc lưu. Reload phát lại sự kiện từ đầu bộ đệm của phiên - kể cả
   * của cuộc trò chuyện TRƯỚC "Cuộc trò chuyện mới" (server xoá lịch sử nhưng không xoá bộ đệm): sự kiện thẻ
   * xác nhận có seq <= mốc này không được dựng lại thẻ (xem isStaleAction).
   */
  lastSeq?: number;
}

/** Phần của một ChatItem mà bước khôi phục cần đọc. */
export interface RestorableItem {
  id: number;
  kind: string;
  retryText?: string;
  jobId?: string;
}

/** Trạng thái job đã có kết quả cuối (thẻ kết quả đã hiện). */
const FINISHED_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);
/** Item chỉ là thông báo, không phải nội dung hội thoại. */
const NOTICE_KINDS = new Set(["notice", "restored"]);

export function chatStorageKey(userKey: string): string {
  return `hautoml:agent-chat:${userKey}`;
}

function defaultStorage(): EnumerableStorage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

const isObject = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTrace = (value: unknown): boolean =>
  isObject(value) && Array.isArray(value.steps) && Array.isArray(value.configs) && Array.isArray(value.jobIds);

/** Đúng cấu trúc ChatItem (hooks/useAgentSession.ts) tới mức giao diện cần để render mà không vỡ. */
export function isValidChatItem(value: unknown): boolean {
  if (!isObject(value) || typeof value.id !== "number" || typeof value.kind !== "string") return false;
  if (value.at !== undefined && typeof value.at !== "number") return false;
  switch (value.kind) {
    case "user":
      return typeof value.text === "string";
    case "agent":
      return typeof value.text === "string" && Array.isArray(value.agents) && isTrace(value.trace);
    case "upload":
      return isObject(value.dataset) && typeof value.dataset.id === "string";
    case "error":
      return isObject(value.error) && typeof value.error.code === "string" && (value.trace === undefined || isTrace(value.trace));
    case "job":
      return typeof value.jobId === "string";
    case "restored":
      return Array.isArray(value.jobIds) && value.jobIds.every((id: unknown) => typeof id === "string");
    case "notice":
      return typeof value.code === "string";
    default:
      return false;
  }
}

/** Đúng cấu trúc JobView (lib/eventAdapter.ts) tới mức thẻ job cần. */
export function isValidJob(value: unknown): boolean {
  return isObject(value) && typeof value.jobId === "string" && typeof value.status === "string";
}

function readDataset(value: unknown): StoredDataset | null {
  if (!isObject(value) || typeof value.id !== "string" || !value.id) return null;
  return {
    id: value.id,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.problemType === "string" ? { problemType: value.problemType } : {}),
  };
}

/**
 * Lưu (đè) bản ghi chat của người dùng. Danh sách rỗng (cuộc trò chuyện mới) vẫn ghi bản rỗng: reload biết
 * trang trống là có chủ ý. Storage đầy thì bỏ dần tin cũ.
 */
export function saveChat<TItem, TJob, TDataset extends StoredDataset = StoredDataset>(
  userKey: string,
  chat: StoredChat<TItem, TJob, TDataset>,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  const key = chatStorageKey(userKey);
  try {
    let items = chat.items.slice(-MAX_STORED_ITEMS);
    for (;;) {
      try {
        storage.setItem(
          key,
          JSON.stringify({
            v: VERSION,
            sessionId: chat.sessionId,
            items,
            jobs: chat.jobs,
            pendingTurns: chat.pendingTurns ?? [],
            activeDataset: chat.activeDataset ?? null,
            ...(typeof chat.lastSeq === "number" ? { lastSeq: chat.lastSeq } : {}),
          }),
        );
        return;
      } catch {
        if (items.length <= 1) break;
        items = items.slice(Math.ceil(items.length / 2)); // bỏ nửa cũ, giữ phần mới nhất
      }
    }
    storage.removeItem(key); // không vừa nổi: đừng để lại bản cũ lệch với màn hình
  } catch {
    // storage bị chặn: bỏ qua
  }
}

/** Bản ghi của đúng phiên đang nối lại (session_id null khớp null), hoặc null. */
export function loadChat<TItem, TJob, TDataset extends StoredDataset = StoredDataset>(
  userKey: string,
  sessionId: string | null,
  storage: StorageLike | null = defaultStorage(),
): StoredChat<TItem, TJob, TDataset> | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(chatStorageKey(userKey));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || data.v !== VERSION || !Array.isArray(data.items)) return null;
    if ((data.sessionId ?? null) !== sessionId) return null;
    // Bản lưu từ code cũ có thể lệch cấu trúc: bỏ từng phần sai thay vì để giao diện vỡ ở mỗi lần reload.
    const items = data.items.filter(isValidChatItem);
    const jobs: Record<string, any> = {};
    if (isObject(data.jobs)) {
      for (const [jobId, job] of Object.entries(data.jobs)) if (isValidJob(job)) jobs[jobId] = job;
    }
    const pendingTurns: PendingTurn[] = (Array.isArray(data.pendingTurns) ? data.pendingTurns : [])
      .filter((turn: any) => turn && typeof turn.turnId === "string" && typeof turn.confirmed === "boolean")
      .map((turn: any) => ({
        turnId: turn.turnId,
        itemId: typeof turn.itemId === "number" ? turn.itemId : undefined,
        confirmed: turn.confirmed,
      }));
    const activeDataset = readDataset(data.activeDataset) as TDataset | null;
    return {
      sessionId: data.sessionId ?? null,
      items,
      jobs,
      pendingTurns,
      activeDataset,
      ...(typeof data.lastSeq === "number" ? { lastSeq: data.lastSeq } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Chuẩn bị các item đọc lại sau reload:
 * - bỏ nút "Gửi lại" của tin lỗi cũ: gửi lại một lượt đã qua có thể chạy nó lần hai (vd tạo job trùng);
 * - bỏ thông báo "đã nối lại phiên" của lần reload trước, để không chồng lên nhau;
 * - chỉ còn thông báo (không có tin thật) thì coi như không có gì: tránh treo mãi một dòng "agent không còn
 *   nhớ phần phía trên" mà phía trên trống;
 * - nextId: id kế tiếp cho item mới;
 * - reportedJobIds: job đã có KẾT QUẢ cuối (thẻ job lúc mới bắt đầu chưa tính) - job_done tới sau không chèn thẻ trùng;
 * - pendingTurns: lượt đang chờ kết quả mà item của nó còn trên màn hình - đăng ký lại để câu trả lời vẫn tới.
 */
export function prepareRestored<T extends RestorableItem>(
  items: T[],
  jobs: Record<string, { status?: string } | undefined> = {},
  pendingTurns: PendingTurn[] = [],
): { items: T[]; nextId: number; reportedJobIds: string[]; pendingTurns: PendingTurn[] } {
  const kept: T[] = [];
  const reportedJobIds: string[] = [];
  let maxId = 0;
  for (const item of items) {
    if (item.kind === "restored") continue;
    let next = item;
    if (item.retryText !== undefined) {
      next = { ...item };
      delete next.retryText;
    }
    if (item.kind === "job" && typeof item.jobId === "string" && FINISHED_JOB_STATUSES.has(jobs[item.jobId]?.status ?? "")) {
      reportedJobIds.push(item.jobId);
    }
    if (typeof item.id === "number" && item.id > maxId) maxId = item.id;
    kept.push(next);
  }
  if (!kept.some((item) => !NOTICE_KINDS.has(item.kind))) {
    return { items: [], nextId: maxId + 1, reportedJobIds: [], pendingTurns: [] };
  }
  const keptIds = new Set(kept.map((item) => item.id));
  const pending = pendingTurns.filter((turn) => turn.itemId !== undefined && keptIds.has(turn.itemId));
  return { items: kept, nextId: maxId + 1, reportedJobIds, pendingTurns: pending };
}

/**
 * Thông báo "đã nối lại phiên" (nói tin cũ không hiện lại được) chỉ dùng khi KHÔNG khôi phục được chat
 * (storage bị chặn...). Đã hiện lại chat thì thông báo đó sai, và danh sách job của nó lặp thẻ job đã có.
 */
export function restoredNotice(chatRestored: boolean, jobIds: string[]): { kind: "restored"; jobIds: string[] } | null {
  return chatRestored ? null : { kind: "restored", jobIds };
}

/**
 * Sự kiện thẻ xác nhận (action_pending / action_resolved) đã nằm trong phần trang thấy trước khi reload - hoặc
 * thuộc cuộc trò chuyện trước khi bấm "Cuộc trò chuyện mới". Phát lại thì bỏ: thẻ còn chờ thật vẫn về qua
 * pending_actions của `hello`. restoredSeq null (không có bản lưu) = xử lý như cũ.
 */
export function isStaleAction(eventSeq: unknown, restoredSeq: number | null): boolean {
  return typeof restoredSeq === "number" && typeof eventSeq === "number" && eventSeq <= restoredSeq;
}

/** Đăng xuất: xoá mọi khoá agent của tab (nội dung chat + session_id) - máy dùng chung không còn lại gì. */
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
