/**
 * Mở một phiên cũ (session_history_design.md §7.1): nhật ký sự kiện của phiên -> state ban đầu của hook
 * (hooks/useAgentSession.ts). Dựng items / jobs bằng rebuildTimeline, thêm những gì hook cần để chat tiếp:
 * - openTurn: lượt dở dang CUỐI nhật ký. `hello` của /agent/events quyết định nó còn chạy (bỏ item noReply, chờ kết
 *   quả) hay không (giữ item noReply);
 * - finishedJobIds: job đã có kết quả cuối - job_done tới lại không chèn thẻ thứ hai (như lúc chat trực tiếp);
 * - activeDataset: dataset đang làm việc (chip ở ô soạn tin), như lúc chat trực tiếp đặt;
 * - restoredPartial: bộ nhớ agent của phiên đang thiếu (dòng báo trên đầu khung chat).
 * attemptHistory: một lần nạp lịch sử - thử lại hay dừng. sessionSwitch / urlWithSession: ?s= trên URL.
 *
 * Hàm thuần, chỉ import module tương đối: test chạy bằng tsc + node:test.
 */
import type { TurnTrace } from "./eventAdapter";
import type { AgentEvent, UploadedDataset } from "./events";
import { SessionNotFoundError, isTransientSessionsError } from "./sessionsApi";
import { rebuildTimeline, type ChatItemLike, type RebuiltTimeline } from "./timeline";

export interface OpenTurn {
  turnId: string;
  /** Item noReply của lượt (item cuối). */
  itemId: number;
  /** Trace dựng tới cuối nhật ký: sự kiện tới sau qua /agent/events nối tiếp vào đây. */
  trace: TurnTrace;
}

export interface HistoryDataset {
  id: string;
  name?: string;
  problemType?: UploadedDataset["type"];
}

export interface PreparedHistory extends RebuiltTimeline<ChatItemLike> {
  openTurn: OpenTurn | null;
  finishedJobIds: string[];
  activeDataset: HistoryDataset | null;
  /**
   * Lần nạp phiên gần nhất chỉ khôi phục được một phần bộ nhớ agent (session_restored_partial) và chưa có lượt nào
   * sau đó (turn_start): còn báo trên đầu khung chat.
   */
  restoredPartial: boolean;
}

const JOB_END = new Set(["job_done", "job_failed", "job_watch_timeout"]);

export function prepareHistory(events: AgentEvent[]): PreparedHistory {
  const timeline = rebuildTimeline(events);
  const { items, openTurnId } = timeline;

  // Lượt dở dang cuối nhật ký là lượt duy nhất có item noReply ở CUỐI danh sách (lượt sau một lượt dở dang luôn
  // thêm item của nó); openTurnId là lượt dở dang gần nhất.
  const last = items[items.length - 1];
  const openTurn: OpenTurn | null =
    openTurnId && last?.kind === "error" && last.error.code === "noReply" && last.trace
      ? { turnId: openTurnId, itemId: last.id, trace: last.trace }
      : null;

  // Cùng luật với ingest của hook: kết thúc -> đã báo; được theo dõi lại (job_started / job_watch) -> chưa.
  const finished = new Set<string>();
  let restoredPartial = false;
  for (const event of events) {
    if (event.type === "session_restored_partial") restoredPartial = true;
    else if (event.type === "turn_start") restoredPartial = false;
    if (!event.job_id || !event.type) continue;
    const jobId = String(event.job_id);
    if (JOB_END.has(event.type)) finished.add(jobId);
    else if (event.type === "job_started" || event.type === "job_watch") finished.delete(jobId);
  }

  let activeDataset: HistoryDataset | null = null;
  for (let index = items.length - 1; index >= 0 && !activeDataset; index -= 1) {
    const item = items[index];
    if (item.kind === "upload" && item.dataset.id) {
      activeDataset = { id: item.dataset.id, name: item.dataset.name || undefined, problemType: item.dataset.type };
    } else if (item.kind === "agent" && item.trace.activeDatasetId) {
      activeDataset = { id: item.trace.activeDatasetId };
    }
  }

  return { ...timeline, openTurn, finishedJobIds: [...finished], activeDataset, restoredPartial };
}

/**
 * Kết quả một lần nạp lịch sử (GET /agent/sessions/{id}/events rồi dựng state):
 * - ok: dựng xong;
 * - missing: 404 session_not_found, hoặc lỗi API không tạm thời (vd id hỏng - 422): thử lại cũng vậy;
 * - retry: lỗi mạng / API tạm thời (503 history_unavailable, 401 lúc token đang làm mới, 5xx): thử lại sau;
 * - broken: tải được nhưng dựng lỗi (sự kiện hỏng làm `build` ném lỗi) - lỗi phía trình duyệt, thử lại vẫn hỏng.
 * Chỉ lỗi của `fetchEvents` mới có thể là retry.
 */
export type HistoryAttempt<T> =
  | { kind: "ok"; events: AgentEvent[]; lastSeq: number; value: T }
  | { kind: "missing"; error: unknown }
  | { kind: "retry"; error: unknown }
  | { kind: "broken"; events: AgentEvent[]; lastSeq: number; error: unknown };

export async function attemptHistory<T>(
  fetchEvents: () => Promise<{ events: AgentEvent[]; lastSeq: number }>,
  build: (events: AgentEvent[]) => T,
): Promise<HistoryAttempt<T>> {
  let page: { events: AgentEvent[]; lastSeq: number };
  try {
    page = await fetchEvents();
  } catch (error) {
    if (error instanceof SessionNotFoundError || !isTransientSessionsError(error)) return { kind: "missing", error };
    return { kind: "retry", error };
  }
  try {
    return { kind: "ok", ...page, value: build(page.events) };
  } catch (error) {
    return { kind: "broken", ...page, error };
  }
}

// Nạp lịch sử lỗi tạm thời: thử tối đa ngần này lần (chờ 2, 4, 6, 8 giây giữa các lần - khoảng 20 giây).
const HISTORY_MAX_ATTEMPTS = 5;

/**
 * Lần nạp lịch sử thứ `failures` vừa lỗi tạm thời (kho lịch sử 503, mạng, 401 lúc token đang làm mới): chờ bao nhiêu
 * ms rồi thử lại. null: thôi thử - kho lịch sử chết lâu thì không giữ khung chat ở trạng thái tải (ô soạn tin bị khoá)
 * mãi.
 */
export function historyRetryDelay(failures: number): number | null {
  return failures < HISTORY_MAX_ATTEMPTS ? 2_000 * failures : null;
}

/** Tham số URL mang phiên đang mở: /agent?s=<session_id>. */
export const SESSION_PARAM = "s";

/**
 * Cách ghi `?s=` lên lịch sử trình duyệt:
 * - "push": điều hướng tường minh của người dùng (chọn phiên ở thanh bên, bấm "Cuộc trò chuyện mới") -> nút Back quay
 *   về cuộc trò chuyện trước;
 * - "replace": đồng bộ do server / trạng thái (nhận id phiên mới ở tin đầu, phiên không còn 404, xoá phiên đang mở).
 */
export type SessionUrlMode = "push" | "replace";

/** ?s= trong một chuỗi search (window.location.search); rỗng = không có. */
export function sessionFromSearch(search: string): string | null {
  return new URLSearchParams(search).get(SESSION_PARAM) || null;
}

/**
 * URL mới khi đặt ?s= thành `sessionId` (null = bỏ), giữ nguyên các tham số khác và hash. null = URL đã đúng như vậy.
 */
export function urlWithSession(
  location: { pathname: string; search: string; hash: string },
  sessionId: string | null,
): string | null {
  const params = new URLSearchParams(location.search);
  if ((params.get(SESSION_PARAM) || null) === sessionId) return null;
  if (sessionId) params.set(SESSION_PARAM, sessionId);
  else params.delete(SESSION_PARAM);
  const query = params.toString();
  return `${location.pathname}${query ? `?${query}` : ""}${location.hash}`;
}

/**
 * ?s= vừa render ra `rendered` (useSearchParams): hook làm gì.
 * - live: ?s= thật lúc này (window.location). Hook ghi URL bằng history.pushState / replaceState - đồng bộ, nên `live`
 *   luôn là giá trị mới nhất; render khác `live` là render CŨ (hook vừa ghi giá trị mới hơn, hoặc người dùng vừa đổi
 *   tiếp) -> "wait": lần render sau mang giá trị mới nhất. Tiếng vọng tới trễ của một lần ghi cũ rơi vào đây, không đè
 *   lần ghi mới.
 * - loading / shown: phiên hook đang nạp / đang hiện (null: màn hình chào, hoặc phiên đã mất).
 * "keep": URL trùng cuộc trò chuyện hiện tại (kể cả tiếng vọng của chính hook); "clear": bỏ ?s= -> màn hình chào
 * (kể cả khi đang nạp dở một phiên); "open": nạp phiên khác.
 */
export function sessionSwitch(state: {
  rendered: string | null;
  live: string | null;
  loading: string | null;
  shown: string | null;
}): "wait" | "keep" | "clear" | "open" {
  const { rendered, live, loading, shown } = state;
  if (rendered !== live) return "wait";
  if (rendered === (loading ?? shown)) return "keep";
  return rendered ? "open" : "clear";
}
