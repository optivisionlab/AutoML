/**
 * Logic thuần của thanh bên danh sách phiên: nhóm theo ngày (lịch địa phương), gộp / thay trang danh sách, kiểm tra
 * tên. Chỉ import tương đối để test biên dịch được bằng tsc thuần + node:test.
 */
import { HistoryUnavailableError, SessionsApiError, type SessionList, type SessionSummary } from "./sessionsApi";

export const MAX_TITLE_LENGTH = 120;
export const PAGE_SIZE = 30;
export const MAX_PAGE_SIZE = 100;
/** Chu kỳ hỏi lại danh sách khi có ít nhất một phiên đang chạy (30–60 giây, spec §7.7). */
export const ACTIVE_POLL_MS = 45_000;

export interface SessionGroups {
  today: SessionSummary[];
  week: SessionSummary[];
  month: SessionSummary[];
  older: SessionSummary[];
}

/**
 * Nhóm theo `updated_at` so với lịch địa phương của `now`. Mốc tính bằng số học lịch (new Date(y, m, d - n)) nên đúng
 * cả khi qua giờ mùa hè. Mốc là đóng ở đúng thời điểm đó; thời điểm tương lai (lệch đồng hồ) vào "today". Giữ thứ tự
 * đầu vào trong từng nhóm.
 */
export function groupSessions(items: SessionSummary[], now: Date): SessionGroups {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  const startToday = new Date(y, m, d).getTime();
  const startWeek = new Date(y, m, d - 7).getTime();
  const startMonth = new Date(y, m, d - 30).getTime();
  const groups: SessionGroups = { today: [], week: [], month: [], older: [] };
  for (const item of items) {
    const at = item.updated_at * 1000;
    if (at >= startToday) groups.today.push(item);
    else if (at >= startWeek) groups.week.push(item);
    else if (at >= startMonth) groups.month.push(item);
    else groups.older.push(item);
  }
  return groups;
}

/** Số phiên xin khi làm mới từ đầu: giữ nguyên số đã nạp (tối thiểu một trang, tối đa giới hạn của server). */
export function refreshLimit(loadedCount: number): number {
  return Math.min(MAX_PAGE_SIZE, Math.max(PAGE_SIZE, loadedCount));
}

function dedupe(items: SessionSummary[]): SessionSummary[] {
  const seen = new Set<string>();
  const out: SessionSummary[] = [];
  for (const item of items) {
    if (seen.has(item.session_id)) continue;
    seen.add(item.session_id);
    out.push(item);
  }
  return out;
}

export interface ListState {
  items: SessionSummary[];
  nextBefore: number | null;
}

/** Làm mới từ đầu: thay cả danh sách, bỏ trùng, lấy next_before của phản hồi. */
export function replaceList(page: SessionList): ListState {
  return { items: dedupe(page.items), nextBefore: page.next_before };
}

/** "Tải thêm": nối trang tiếp, bỏ trùng (phiên đã có giữ nguyên vị trí), lấy next_before của trang mới. */
export function mergePage(current: SessionSummary[], page: SessionList): ListState {
  return { items: dedupe([...current, ...page.items]), nextBefore: page.next_before };
}

/** Tên hợp lệ sau khi cắt khoảng trắng: 1..120 ký tự; ngược lại null. */
export function clampTitle(raw: string): string | null {
  const title = raw.trim();
  return title.length >= 1 && title.length <= MAX_TITLE_LENGTH ? title : null;
}

/** Lọc nhanh các phiên đã tải theo tiêu đề / preview (không phân biệt hoa thường); từ khoá trống trả nguyên danh sách. */
export function filterSessions(items: SessionSummary[], query: string): SessionSummary[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return items;
  return items.filter(
    (item) =>
      item.title.toLocaleLowerCase().includes(needle) ||
      (item.preview ? item.preview.toLocaleLowerCase().includes(needle) : false),
  );
}

/**
 * Phiên "đang mở" mà thanh bên thấy: phiên hook đang giữ, hoặc - trong lúc nạp lịch sử, khi hook chưa có sessionId
 * (dropSession đặt null tới khi /events trả về) - phiên trên URL (?s= được ghi đồng bộ khi mở). null: màn chào / chat mới.
 */
export function openSessionId(hookSessionId: string | null, urlSessionId: string | null, historyLoading: boolean): string | null {
  if (hookSessionId) return hookSessionId;
  return historyLoading ? urlSessionId || null : null;
}

export interface ResultMarks {
  seen: Record<string, number>;
  fresh: string[];
}

/**
 * Quyết định chấm "có kết quả mới" trên thanh bên (§7.7 mục 2):
 * - Lần nạp đầu (`prev === null`): ghi nhận `updated_at` của mọi phiên đang có, không bật chấm nào.
 * - Các lần sau: phiên đã biết mà `updated_at` tăng lên, và KHÔNG phải phiên đang mở (`openId`), thì bật chấm và giữ
 *   qua các lần làm mới tới khi người dùng mở phiên đó (`openId` trùng -> xoá chấm, kể cả khi phiên không nằm trong
 *   trang đang hiển thị). Phiên mới thấy lần đầu (vừa tạo, hoặc nạp từ "Tải thêm") chỉ ghi nhận mốc, không chấm.
 * - Không có gì đổi -> trả lại chính `prev` để tránh vẽ lại thanh bên.
 */
export function markNewResults(
  prev: ResultMarks | null,
  items: SessionSummary[],
  openId: string | null,
): ResultMarks {
  if (prev === null) {
    const seen: Record<string, number> = {};
    for (const item of items) seen[item.session_id] = item.updated_at;
    return { seen, fresh: [] };
  }

  let seenChanged = false;
  const seen: Record<string, number> = { ...prev.seen };
  const freshSet = new Set(prev.fresh);
  let freshChanged = false;

  if (openId !== null && freshSet.delete(openId)) {
    freshChanged = true;
  }

  for (const item of items) {
    const id = item.session_id;
    const at = item.updated_at;
    const last = seen[id];
    if (last === undefined) {
      seen[id] = at;
      seenChanged = true;
    } else if (at > last) {
      seen[id] = at;
      seenChanged = true;
      if (id !== openId && !freshSet.has(id)) {
        freshSet.add(id);
        freshChanged = true;
      }
    }
  }

  if (!seenChanged && !freshChanged) return prev;
  return {
    seen: seenChanged ? seen : prev.seen,
    fresh: freshChanged ? [...freshSet] : prev.fresh,
  };
}

export type SessionListStatus = "loading" | "ready" | "unavailable" | "error";

/**
 * Trạng thái thanh bên sau khi tải danh sách lỗi. 401: access token vừa hết hạn và NextAuth đang làm mới - token mới
 * tới thì danh sách tự tải lại, nên giữ nguyên trạng thái (danh sách cũ / khung đang tải) thay vì hiện lỗi. 503
 * `history_unavailable`: kho lịch sử không trả lời. Còn lại: lỗi, có nút Thử lại.
 */
export function listErrorStatus(error: unknown, current: SessionListStatus): SessionListStatus {
  if (error instanceof HistoryUnavailableError) return "unavailable";
  if (error instanceof SessionsApiError && error.status === 401) return current;
  return "error";
}
