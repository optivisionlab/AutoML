"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getSession } from "next-auth/react";
import {
  AgentHttpError,
  defaultDatasetName,
  fetchHealth,
  getSessionEvents,
  postJson,
  readSSE,
  uploadWithProgress,
} from "../lib/agentApi";
import {
  applyJobEvent,
  applyTurnEvent,
  applyWatchState,
  createSeqTracker,
  emptyTrace,
  markJobsLost,
  mergeJobFromApi,
  type JobView,
  type TurnTrace,
} from "../lib/eventAdapter";
import { OrphanTurns, isTurnEnd, turnEnd } from "../lib/orphanTurns";
import { applyActionEvent, hideResolvedActions, reconcileActions, type PendingActionView } from "../lib/actions";
import { isStaleAction } from "../lib/chatStorage";
import {
  attemptHistory,
  historyRetryDelay,
  prepareHistory,
  sessionFromSearch,
  sessionSwitch,
  type PreparedHistory,
  type SessionUrlMode,
} from "../lib/sessionHistory";
import { isSessionNotFound } from "../lib/sessionsApi";
import type { AgentEvent, ChatReply, HealthInfo, UploadedDataset } from "../lib/events";

// Cùng danh sách PROBLEM_TYPES của agent (src/backend/src/modules/agent/engine/tools.py).
export const PROBLEM_TYPES = ["classification", "regression", "time_series"] as const;
export type ProblemType = (typeof PROBLEM_TYPES)[number];
export const isProblemType = (value: unknown): value is ProblemType =>
  typeof value === "string" && (PROBLEM_TYPES as readonly string[]).includes(value);

export interface PendingUpload {
  file: File;
  name: string;
  dataType: ProblemType;
}

/** Kết quả bấm Xác nhận / Từ chối trên thẻ hành động - mã để dịch (Agent.action.errors.*). */
export type ActionOutcome = "ok" | "busy" | "auth" | "gone" | "network" | "server" | "staleToken";

/**
 * Lỗi hiển thị cho người dùng: mã để dịch (Agent.errors.*) + chi tiết từ server nếu có.
 * historyUnreadable: tải được lịch sử của phiên nhưng không dựng lại được (sự kiện hỏng) - chỉ hook tạo.
 * historyUnavailable: thử nạp lịch sử nhiều lần vẫn lỗi tạm thời (kho lịch sử 503, mạng) - chỉ hook tạo.
 */
export interface AgentError {
  code:
    | "busy"
    | "auth"
    | "server"
    | "disconnected"
    | "network"
    | "noReply"
    | "maybeReceived"
    | "historyUnreadable"
    | "historyUnavailable";
  detail?: string;
}

/**
 * Thông báo về phiên (Agent.notice.*):
 * - sessionLost: server cấp phiên khác giữa chừng - agent không nhớ phần phía trên;
 * - sessionMissing: phiên không còn (bị xoá, hết hạn, không phải của mình) - tin sau mở phiên mới;
 * - sessionReset: từ đây agent bắt đầu lại (/agent/reset), không nhớ phần phía trên;
 * - sessionRestoredPartial: agent chỉ khôi phục được một phần bộ nhớ của phiên.
 */
export type NoticeCode = "sessionLost" | "sessionMissing" | "sessionReset" | "sessionRestoredPartial";

// lib/timeline.ts (ChatItemLike) dựng đúng cấu trúc này từ lịch sử phiên: đổi một bên thì đổi cả bên kia (trừ các mã
// lỗi chỉ hook tạo, xem AgentError).
export type ChatItem =
  | { id: number; kind: "user"; at: number; text: string }
  | { id: number; kind: "agent"; at: number; text: string; trace: TurnTrace; agents: string[] }
  | { id: number; kind: "upload"; at: number; dataset: UploadedDataset }
  | { id: number; kind: "error"; at: number; error: AgentError; retryText?: string; trace?: TurnTrace }
  /** Job vừa kết thúc - hiện thẻ kết quả ở cuối hội thoại. */
  | { id: number; kind: "job"; at: number; jobId: string }
  | { id: number; kind: "notice"; at: number; code: NoticeCode };

// Omit không phân phối qua union - cần bản này để push() nhận đúng từng loại item.
type NewChatItem = ChatItem extends infer T ? (T extends ChatItem ? Omit<T, "id" | "at"> : never) : never;

export type HealthState =
  | { state: "checking" }
  | { state: "ok"; info: HealthInfo }
  | { state: "degraded"; info: HealthInfo }
  | { state: "offline" };

/** Kênh sự kiện nền: chỉ mở khi có job đang được theo dõi. */
export type StreamState = "idle" | "live" | "reconnecting";

export interface ActiveDataset {
  id: string;
  name?: string;
  problemType?: ProblemType;
}

/** Thông báo cho trình đọc màn hình (aria-live). `n` tăng để đọc lại cùng nội dung. */
export interface Announcement {
  code: "reply" | "jobStarted" | "jobDone" | "jobFailed" | "jobTimeout";
  values?: Record<string, string>;
  n: number;
}

/**
 * Lượt dở dang ở cuối lịch sử vừa nạp (lib/sessionHistory.ts). `hello` của /agent/events quyết định:
 * running = true: lượt vẫn chạy trên server - item noReply đã bỏ (itemId null), chờ kết quả;
 * running = false: không chạy - giữ item noReply, kết thúc tới muộn (lịch sử chưa kịp ghi) vẫn thay được nó;
 * running = null: chưa có hello.
 */
interface OpenTurnState {
  turnId: string;
  itemId: number | null;
  trace: TurnTrace;
  running: boolean | null;
}

const HEALTH_INTERVAL_MS = 60_000;
const END_EVENTS = new Set(["job_done", "job_failed", "job_watch_timeout"]);
// Mở phiên: chờ `hello` của kênh sự kiện tối đa ngần này (server còn kiểm token, nạp phiên vào RAM), rồi hiện lịch
// sử đã tải và mở khoá ô soạn tin - kênh vẫn tiếp tục ở nền.
const HELLO_WAIT_MS = 10_000;
/** Mã lượt chat (server gắn lại vào turn_done / turn_failed). randomUUID chỉ có ở trang https/localhost. */
function newTurnId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
// /agent/token thất bại (mạng chập chờn, agent khởi động lại) thì thử lại vài lần.
const TOKEN_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];

/** Chờ `ms`, hoặc tới khi `signal` bị huỷ. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * Toàn bộ trạng thái một phiên chat với agent. Giao diện chỉ đọc state và gọi
 * action - không tự gọi API agent hay đọc SSE.
 *
 * Phiên đang mở nằm trên URL (`?s=<session_id>`, AgentWorkspace đọc / ghi): `sessionIdFromUrl` đổi thì nạp lịch sử
 * của phiên đó từ server (GET /agent/sessions/{id}/events -> lib/sessionHistory.ts) rồi mở kênh sự kiện để chat tiếp
 * - F5, tab mới, máy khác đều thấy cùng cuộc trò chuyện, agent vẫn nhớ ngữ cảnh. Hook báo phiên server vừa cấp (tin
 * nhắn đầu) hoặc phiên không còn (null) qua `onSessionChange` với mode `"replace"`; thao tác điều hướng tường minh
 * (chọn phiên ở thanh bên, bấm "Cuộc trò chuyện mới") dùng `"push"` để nút Back quay về cuộc trước. Cả hai đều đồng
 * bộ trên window.location (xem sessionSwitch). Không lưu gì trong sessionStorage.
 *
 * Giao diện đổi cuộc trò chuyện CHỈ qua `openSession(id)` (thanh bên: mở phiên id; null: về màn hình chào, vd vừa xoá
 * phiên đang mở) và `reset()` (nút "Cuộc trò chuyện mới") - không tự ghi ?s=.
 */
export function useAgentSession(
  token: string,
  sessionIdFromUrl: string | null,
  onSessionChange: (sessionId: string | null, mode?: SessionUrlMode) => void,
  /** Gọi ngay trước khi hook đổi phiên theo URL. */
  onUrlSwitch: { readonly current: () => void },
) {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // Đang nạp lịch sử của phiên trên URL (tới khi kênh sự kiện chào `hello`): khung chat hiện trạng thái tải, ô soạn
  // tin bị khoá. Bắt đầu true khi trang mở với ?s=: không nháy màn hình chào trước lần vẽ đầu.
  const [historyLoading, setHistoryLoading] = useState(() => !!sessionIdFromUrl);
  // Nạp lịch sử vừa lỗi tạm thời và đang thử lại.
  const [historyRetrying, setHistoryRetrying] = useState(false);
  // Tăng khi server cấp phiên mới và khi một lượt kết thúc: thanh bên làm mới danh sách phiên.
  const [historyRevision, setHistoryRevision] = useState(0);
  // Phiên đang mở chỉ khôi phục được một phần bộ nhớ agent và chưa có lượt nào sau đó: dòng báo trên đầu khung chat.
  const [restoredPartial, setRestoredPartial] = useState(false);
  const [liveTrace, setLiveTrace] = useState<TurnTrace | null>(null);
  const [jobs, setJobs] = useState<Record<string, JobView>>({});
  // Thẻ xác nhận hành động thật (huấn luyện, bật / tắt model, bật tự kích hoạt).
  const [pendingActions, setPendingActions] = useState<Record<string, PendingActionView>>({});
  const actionsRef = useRef(pendingActions);
  actionsRef.current = pendingActions;
  const [watching, setWatching] = useState<string[]>([]);
  const [stream, setStream] = useState<StreamState>("idle");
  const [health, setHealth] = useState<HealthState>({ state: "checking" });
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [activeDataset, setActiveDataset] = useState<ActiveDataset | null>(null);
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  // Vừa mở phiên từ lịch sử: mở kênh nền một lần kể cả khi chưa biết job nào đang chạy - `hello` mang thẻ đang
  // chờ, job đang theo dõi và lượt đang chạy; `reconnect` cuối kênh mang danh sách watching thật.
  const [probeEvents, setProbeEvents] = useState(false);
  // Tăng khi cần mở lại /agent/events ngay lập tức (vd 403 bad_token cần lấy `hello` mang token thẻ mới).
  const [eventsNonce, setEventsNonce] = useState(0);
  // Đã bấm Dừng, chờ lượt kết thúc.
  const [stopping, setStopping] = useState(false);

  const nextId = useRef(1);
  // Trang đã rời đi: không cập nhật state nữa, và huỷ luồng lượt chat đang đọc.
  const unmounted = useRef(false);
  const sendController = useRef<AbortController | null>(null);
  // Token mới nhất cho kênh sự kiện nền: kênh mở lại mỗi phút và phải gửi token
  // còn hạn, để watcher theo dõi job hàng giờ không bị 401.
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;
  // Hai luồng SSE (lượt chat và kênh nền) cùng đọc một EventBus nên một sự kiện
  // có thể tới hai lần - xử lý mỗi seq đúng một lần.
  const seq = useRef(createSeqTracker());
  const turnActive = useRef(false);
  // seq cuối của server lúc lượt chat đang chạy bắt đầu (sự kiện `session`, start_seq).
  // null = chưa biết / server cũ: mọi sự kiện trong lúc lượt chạy thuộc về lượt đó.
  const turnStartSeq = useRef<number | null>(null);
  const traceRef = useRef<TurnTrace>(emptyTrace());
  const finishedJobs = useRef(new Set<string>());
  // Lượt có luồng đứt giữa chừng: turn_id -> số lần kênh nền đã mở lại trong lúc chờ. Lượt
  // vẫn chạy xong trên server và kết thúc bằng turn_done / turn_failed mang ĐÚNG turn_id đó.
  const orphans = useRef(new OrphanTurns());
  // seq cuối của lịch sử vừa nạp. Sự kiện thẻ xác nhận cũ hơn mốc này không dựng lại thẻ: thẻ chỉ lấy từ
  // hello.pending_actions (kèm token mới). null = chưa nạp lịch sử (phiên mới tạo ở trang này).
  const restoredSeq = useRef<number | null>(null);
  // Lượt đang chạy, và kết thúc của nó nếu turn_done / turn_failed đã tới trước khi luồng đứt.
  const currentTurnId = useRef<string | null>(null);
  const activeTurnEnd = useRef<{ reply?: string; error?: string } | null>(null);
  // turn_start của lượt hiện tại đã tới (qua kênh nào cũng được): server chắc chắn đã nhận lượt.
  const currentTurnStarted = useRef(false);
  // Tăng khi bỏ phiên đang nghe (đổi phiên, phiên không còn, server cấp phiên khác): luồng SSE của phiên cũ có thể
  // còn đẩy sự kiện trước khi effect kịp đóng nó - sự kiện đó không được lọt vào phiên mới.
  const generation = useRef(0);
  // Tăng mỗi lần đổi cuộc trò chuyện trên màn hình (mở phiên khác, "Cuộc trò chuyện mới", phiên không còn): phản hồi
  // tới muộn của lượt chat / tải lên / thẻ / lần nạp lịch sử của cuộc trước không được chạm vào cuộc hiện tại.
  const epoch = useRef(0);
  // session_id đang dùng, đọc được ngay trong callback SSE (state sessionId thì chưa kịp đổi).
  const sessionRef = useRef<string | null>(null);
  // Phiên đang được nạp lịch sử (null = không nạp), và lần nạp đó (dropSession / rời trang huỷ nó).
  const loadingFor = useRef<string | null>(null);
  const loadController = useRef<AbortController | null>(null);
  const openTurn = useRef<OpenTurnState | null>(null);

  const uploading = uploadProgress !== null;
  // Đang chờ server thực thi một thẻ xác nhận: server giữ phiên (409 nếu gửi tin lúc này).
  const confirming = Object.values(pendingActions).some((action) => action.status === "submitting");
  const busy = sending || uploading || confirming || historyLoading;

  const push = useCallback((item: NewChatItem): number => {
    const id = nextId.current++;
    setItems((prev) => [...prev, { ...item, at: Date.now(), id } as ChatItem]);
    return id;
  }, []);

  /** Sửa một item đã có (vd bỏ nút "Gửi lại" khi biết server đã nhận lượt đó). */
  const updateItem = useCallback((id: number | undefined, patch: (item: ChatItem) => ChatItem) => {
    if (id === undefined) return;
    setItems((prev) => prev.map((item) => (item.id === id ? patch(item) : item)));
  }, []);

  /** Thay hẳn một item, giữ vị trí (vd kết quả của lượt dở dang thay item "không hoàn tất" của nó). */
  const replaceItem = useCallback((id: number, item: NewChatItem) => {
    setItems((prev) => prev.map((existing) => (existing.id === id ? ({ ...item, at: Date.now(), id } as ChatItem) : existing)));
  }, []);

  const removeItem = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  /** Chèn ngay sau một item (vd kết quả của lượt bị đứt, ngay dưới thông báo đứt của chính nó). */
  const insertAfter = useCallback((afterId: number | undefined, item: NewChatItem) => {
    const id = nextId.current++;
    const entry = { ...item, at: Date.now(), id } as ChatItem;
    setItems((prev) => {
      const index = afterId === undefined ? -1 : prev.findIndex((existing) => existing.id === afterId);
      return index < 0 ? [...prev, entry] : [...prev.slice(0, index + 1), entry, ...prev.slice(index + 1)];
    });
  }, []);

  const announce = useCallback((code: Announcement["code"], values?: Record<string, string>) => {
    setAnnouncement((prev) => ({ code, values, n: (prev?.n ?? 0) + 1 }));
  }, []);

  const bumpRevision = useCallback(() => setHistoryRevision((n) => n + 1), []);

  /** Báo phiên đang hiện lên URL (AgentWorkspace ghi ?s=, đồng bộ: push cho điều hướng, replace cho đồng bộ server). */
  const reportSession = useCallback((id: string | null, mode: SessionUrlMode = "replace") => {
    onSessionChangeRef.current(id, mode);
  }, []);

  /** Server vừa crash rồi nạp lại phiên ở seq thấp hơn seq tab này từng thấy: quên các seq phía trên để không bỏ sự kiện mới. */
  const rewindSeq = useCallback((serverSeq: unknown) => {
    if (seq.current.rewind(serverSeq) && restoredSeq.current !== null && restoredSeq.current > seq.current.last) {
      restoredSeq.current = seq.current.last;
    }
  }, []);

  /**
   * Server không còn phiên cũ: job đang chạy không còn ai theo dõi (đánh dấu để
   * thẻ không quay mãi) và agent không nhớ phần hội thoại phía trên - báo rõ,
   * nhưng giữ nguyên các tin cũ trên màn hình.
   */
  const markSessionLost = useCallback(() => {
    setJobs((prev) => markJobsLost(prev));
    push({ kind: "notice", code: "sessionLost" });
  }, [push]);

  /** Bỏ các lượt đang chờ kết quả (phiên đổi / cuộc trò chuyện mới); notify = báo người dùng. */
  const dropOrphans = useCallback(
    (notify: boolean) => {
      const itemIds = orphans.current.clear();
      if (notify) for (const itemId of itemIds) insertAfter(itemId, { kind: "error", error: { code: "noReply" } });
    },
    [insertAfter],
  );

  /**
   * Server báo một lượt đang chạy mà trang này không gửi (vd vừa tải lại trang giữa lượt): chờ
   * kết quả của nó như lượt bị đứt luồng, giữ kênh nền mở tới khi nó kết thúc.
   */
  const adoptRunningTurn = useCallback(
    (turnId: unknown) => {
      if (typeof turnId !== "string" || !turnId || turnId === currentTurnId.current) return;
      if (orphans.current.has(turnId)) {
        // Lượt lỗi mạng trước khi có phản hồi mà server báo đang chạy / xếp hàng: chắc chắn đã nhận.
        const confirmed = orphans.current.confirm(turnId);
        if (confirmed) {
          updateItem(confirmed.itemId, (item) =>
            item.kind === "error" ? { ...item, retryText: undefined, error: { code: "disconnected" } } : item,
          );
        }
        return;
      }
      orphans.current.add(turnId, undefined, true);
      setProbeEvents(true);
    },
    [updateItem],
  );

  /**
   * `hello` đầu tiên sau khi mở phiên: lượt dở dang cuối lịch sử còn chạy (hello.turn_id trùng) thì bỏ item
   * "không hoàn tất" của nó, hiện tiến độ và chờ kết quả như lượt bị đứt luồng; không thì giữ item đó.
   */
  const settleOpenTurn = useCallback(
    (runningTurnId: unknown) => {
      const open = openTurn.current;
      if (!open || open.running !== null) return;
      if (runningTurnId !== open.turnId) {
        open.running = false;
        return;
      }
      if (open.itemId !== null) removeItem(open.itemId);
      open.itemId = null;
      open.running = true;
      orphans.current.add(open.turnId, undefined, true);
      if (!turnActive.current) setLiveTrace(open.trace);
    },
    [removeItem],
  );

  /** Kết thúc của lượt dở dang trong lịch sử: hiện đúng chỗ item noReply của nó (hoặc cuối, nếu nó đang chạy). */
  const finishOpenTurn = useCallback(
    (open: OpenTurnState, event: AgentEvent) => {
      const end = turnEnd(event);
      const item: NewChatItem =
        end.reply !== undefined
          ? { kind: "agent", text: end.reply, trace: open.trace, agents: Array.isArray(event.agents) ? event.agents.map(String) : [] }
          : { kind: "error", trace: open.trace, error: { code: "server", detail: end.error || undefined } };
      if (open.itemId !== null) replaceItem(open.itemId, item);
      else push(item);
      if (open.running && !turnActive.current) setLiveTrace(null);
      if (end.reply !== undefined) announce("reply");
      bumpRevision();
    },
    [announce, bumpRevision, push, replaceItem],
  );

  /** Hiện kết quả của một lượt: câu trả lời, hoặc lỗi nếu lượt hỏng trên server. */
  const showTurnEnd = useCallback(
    (end: { reply?: string; error?: string }, trace?: TurnTrace, afterId?: number) => {
      if (end.reply !== undefined) {
        insertAfter(afterId, { kind: "agent", text: end.reply, trace: trace ?? emptyTrace(), agents: [] });
        announce("reply");
      } else {
        insertAfter(afterId, { kind: "error", trace, error: { code: "server", detail: end.error || undefined } });
      }
    },
    [announce, insertAfter],
  );

  /**
   * Bỏ lượt chờ quá lâu. Lượt chưa xác nhận (lỗi mạng trước khi server trả lời, không thấy
   * turn_start) bỏ im lặng - có thể server chưa từng nhận. Gọi mỗi lần kênh nền mở lại
   * HOẶC lỗi, để kênh lỗi liên tục cũng không giữ lượt chờ (và kênh) mãi.
   */
  const expireOrphans = useCallback((): number => {
    const { notify, removed } = orphans.current.expire();
    for (const itemId of notify) insertAfter(itemId, { kind: "error", error: { code: "noReply" } });
    const open = openTurn.current;
    if (open?.running && !orphans.current.has(open.turnId)) {
      // Lượt dở dang của lịch sử chờ quá lâu: thôi hiện tiến độ của nó.
      openTurn.current = null;
      if (!turnActive.current) setLiveTrace(null);
    }
    return removed;
  }, [insertAfter]);

  /**
   * Thôi dùng phiên hiện tại ở phía trình duyệt, GIỮ các tin trên màn hình: luồng sự kiện, lượt chat đang đọc, tải
   * lên và lần nạp lịch sử của nó không còn chạm vào state (generation / epoch). Lượt đang chạy vẫn chạy nốt trên
   * server và vào lịch sử của phiên đó.
   */
  const dropSession = useCallback(() => {
    epoch.current += 1;
    generation.current += 1;
    sendController.current?.abort();
    sendController.current = null;
    turnActive.current = false;
    turnStartSeq.current = null;
    currentTurnId.current = null;
    activeTurnEnd.current = null;
    currentTurnStarted.current = false;
    traceRef.current = emptyTrace();
    sessionRef.current = null;
    // Lần nạp lịch sử đang chạy (kể cả đang chờ thử lại) dừng hẳn; cờ đang tải thuộc về lần nạp mới (nếu có).
    loadController.current?.abort();
    loadController.current = null;
    loadingFor.current = null;
    openTurn.current = null;
    seq.current.reset();
    restoredSeq.current = null;
    orphans.current.clear();
    setSessionId(null);
    setSending(false);
    setStopping(false);
    setLiveTrace(null);
    setUploadProgress(null);
    setWatching([]);
    setProbeEvents(false);
    setHistoryLoading(false);
    setHistoryRetrying(false);
    setRestoredPartial(false);
  }, []);

  /** Màn hình trống cho cuộc trò chuyện khác (mở phiên khác / "Cuộc trò chuyện mới"). */
  const clearConversation = useCallback(() => {
    dropSession();
    nextId.current = 1;
    finishedJobs.current.clear();
    setItems([]);
    setJobs({});
    setPendingActions({});
    setActiveDataset(null);
  }, [dropSession]);

  /**
   * Server trả 404 `session_not_found` (ở bất kỳ endpoint nào): phiên đã bị xoá, hết hạn, hoặc không phải của người
   * này. Báo MỘT lần (lần gọi sau mang epoch cũ), giữ tin trên màn hình, bỏ `?s=` - tin nhắn sau tạo phiên mới.
   * `at`: epoch lúc gửi request đó.
   */
  const markSessionMissing = useCallback(
    (at: number) => {
      if (at !== epoch.current) return;
      // Lượt đang chờ kết quả thuộc phiên đã mất: sẽ không bao giờ có kết quả.
      dropOrphans(true);
      dropSession();
      setJobs((prev) => markJobsLost(prev));
      setPendingActions({});
      push({ kind: "notice", code: "sessionMissing" });
      reportSession(null);
    },
    [dropOrphans, dropSession, push, reportSession],
  );

  /**
   * Nhận session_id server trả về. Phiên mới (tin nhắn / tải lên đầu tiên): báo lên URL. Khác phiên đang dùng nghĩa
   * là server đã cấp phiên khác (backend có lịch sử trả 404 thay vì làm vậy - giữ để phòng): seq của phiên mới bắt
   * đầu lại từ 1, nên phải quên seq cũ - không thì mọi sự kiện mới bị coi là trùng.
   */
  const adoptSession = useCallback(
    (id: unknown) => {
      if (typeof id !== "string" || !id || id === sessionRef.current) return;
      if (sessionRef.current) {
        generation.current += 1;
        seq.current.reset();
        restoredSeq.current = null;
        openTurn.current = null;
        setWatching([]);
        setProbeEvents(false);
        setRestoredPartial(false);
        markSessionLost();
        // Phiên cũ đã mất: lượt đang chờ kết quả sẽ không bao giờ có kết quả nữa.
        dropOrphans(true);
      }
      sessionRef.current = id;
      setSessionId(id);
      bumpRevision();
      reportSession(id);
    },
    [bumpRevision, markSessionLost, dropOrphans, reportSession],
  );

  /**
   * Điểm vào DUY NHẤT cho mọi sự kiện có seq, bất kể tới từ luồng nào.
   *
   * Sự kiện có seq <= start_seq của lượt đang chạy là sự kiện CŨ server phát lại
   * ở đầu luồng lượt chat (kênh nền đã bỏ lỡ chúng): vẫn cập nhật job, nhưng
   * không gắn vào timeline của lượt này. Không phân loại theo luồng: sự kiện của
   * lượt có thể tới qua kênh nền trước, bản trên luồng lượt chat bị coi là trùng.
   */
  const ingest = useCallback(
    (event: AgentEvent) => {
      if (!seq.current.accept(event.seq)) return;

      const start = turnStartSeq.current;
      const replayed = start !== null && typeof event.seq === "number" && event.seq <= start;
      if (turnActive.current && !replayed) {
        const next = applyTurnEvent(traceRef.current, event);
        if (next !== traceRef.current) {
          traceRef.current = next;
          setLiveTrace(next);
        }
      }

      // Lượt dở dang cuối lịch sử vừa nạp: sự kiện tới sau nối tiếp trace của nó; kết thúc thì hiện đúng chỗ.
      const open = openTurn.current;
      let endedOpenTurn = false;
      if (open) {
        if (isTurnEnd(event) && event.turn_id === open.turnId) {
          endedOpenTurn = true;
          openTurn.current = null;
          // Lượt đang chạy được đăng ký chờ như lượt bị đứt luồng: bỏ đăng ký, không hiện kết quả lần hai.
          orphans.current.onEvent(event);
          finishOpenTurn(open, event);
        } else if (event.type === "turn_start") {
          if (event.turn_id !== open.turnId) openTurn.current = null;
        } else {
          let next = applyTurnEvent(open.trace, event);
          // Như rebuildTimeline: lượt bị Dừng / vượt trần token đánh dấu trên trace.
          if (event.type === "turn_cancelled") next = { ...next, error: "cancelled" };
          else if (event.type === "turn_budget_exceeded") next = { ...next, error: next.error || "budget" };
          if (next !== open.trace) {
            open.trace = next;
            if (open.running && !turnActive.current) setLiveTrace(next);
          }
        }
      }

      // Kết thúc lượt: ghép theo turn_id - không thể nhầm lượt, kể cả khi phiên đổi
      // (seq bắt đầu lại) hay có nhiều lượt bị đứt (xem lib/orphanTurns.ts).
      const resolved = endedOpenTurn ? null : orphans.current.onEvent(event);
      if (resolved) {
        // Server đã nhận lượt này: item lỗi của nó không được mời "Gửi lại" nữa (gửi lại =
        // chạy lượt thứ hai, có thể tạo job huấn luyện trùng).
        updateItem(resolved.itemId, (item) =>
          item.kind === "error" ? { ...item, retryText: undefined, error: { code: "disconnected" } } : item,
        );
        if (resolved.kind === "ended") {
          showTurnEnd(resolved.end, undefined, resolved.itemId);
          bumpRevision();
        }
      } else if (event.turn_id && event.turn_id === currentTurnId.current) {
        if (event.type === "turn_start") currentTurnStarted.current = true;
        if (isTurnEnd(event)) activeTurnEnd.current = turnEnd(event);
      }

      // Mốc trong phiên (như rebuildTimeline dựng khi phát lại): /agent/reset ở nơi khác, nạp phiên chỉ được một phần.
      // Dòng báo nạp-một-phần trên đầu khung chat: tới khi có lượt mới.
      if (event.type === "session_reset") push({ kind: "notice", code: "sessionReset" });
      else if (event.type === "session_restored_partial") {
        push({ kind: "notice", code: "sessionRestoredPartial" });
        setRestoredPartial(true);
      } else if (event.type === "turn_start") setRestoredPartial(false);

      setJobs((prev) => applyJobEvent(prev, event));
      // Lượt mới (của tab này hay tab khác): thẻ đã xử lý thôi bám cuối khung chat - kết quả ở thẻ job.
      if (event.type === "turn_start") setPendingActions((prev) => hideResolvedActions(prev));
      if (!isStaleAction(event.seq, restoredSeq.current)) setPendingActions((prev) => applyActionEvent(prev, event));

      const jobId = event.job_id ? String(event.job_id) : null;
      if (!jobId) return;
      // job_watch: job có sẵn được watch_job theo dõi - cũng phải mở kênh nền.
      if (event.type === "job_started" || event.type === "job_watch") {
        // Job hết giờ chờ (job_watch_timeout) rồi được theo dõi lại: phải báo được kết quả lần nữa.
        finishedJobs.current.delete(jobId);
        setWatching((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
        if (event.type === "job_started") announce("jobStarted", { id: jobId.slice(0, 8) });
      } else if (event.type && END_EVENTS.has(event.type)) {
        setWatching((prev) => prev.filter((id) => id !== jobId));
        if (!finishedJobs.current.has(jobId)) {
          finishedJobs.current.add(jobId);
          push({ kind: "job", jobId });
          // Hết giờ chờ KHÔNG có nghĩa job hỏng - chỉ là watcher thôi theo dõi.
          const code = event.type === "job_done" ? "jobDone" : event.type === "job_watch_timeout" ? "jobTimeout" : "jobFailed";
          announce(code, { id: jobId.slice(0, 8) });
        }
      }
    },
    [announce, bumpRevision, finishOpenTurn, push, showTurnEnd, updateItem],
  );

  /** Sự kiện đã có trong lịch sử tới lại (qua kênh nào) là trùng. Chịu được sự kiện hỏng. */
  const acceptHistorySeqs = useCallback((events: AgentEvent[]) => {
    for (const event of events) seq.current.accept((event as AgentEvent | null | undefined)?.seq);
  }, []);

  /** Lịch sử của phiên `target` đã tải và dựng xong: hiện lại cuộc trò chuyện rồi mở kênh sự kiện (after = seq cuối). */
  const applyHistory = useCallback(
    (target: string, history: PreparedHistory, events: AgentEvent[]) => {
      acceptHistorySeqs(events);
      restoredSeq.current = history.lastSeq;
      nextId.current = history.items.length + 1;
      history.finishedJobIds.forEach((jobId) => finishedJobs.current.add(jobId));
      openTurn.current = history.openTurn ? { ...history.openTurn, running: null } : null;
      sessionRef.current = target;
      loadingFor.current = null;
      loadController.current = null;
      setItems(history.items);
      setJobs(history.jobs);
      setActiveDataset(history.activeDataset);
      setRestoredPartial(history.restoredPartial);
      setSessionId(target);
      // Kênh nền mở với after = seq cuối lịch sử; historyLoading tắt khi `hello` tới (hoặc kênh lỗi, hoặc HELLO_WAIT_MS).
      setProbeEvents(true);
      setHistoryRetrying(false);
    },
    [acceptHistorySeqs],
  );

  /**
   * Tải được lịch sử của phiên `target` nhưng không dựng lại được (sự kiện hỏng - lỗi phía trình duyệt, thử lại vẫn
   * hỏng): thôi nạp, báo bằng một dòng lỗi, GIỮ phiên (?s=, agent phía server vẫn nhớ ngữ cảnh) và mở khoá ô soạn tin
   * để chat tiếp. Kênh sự kiện vẫn mở (after = seq cuối): thẻ đang chờ, job đang theo dõi, lượt đang chạy tới qua `hello`.
   */
  const showUnreadableHistory = useCallback(
    (target: string, events: AgentEvent[], lastSeq: number, error: unknown) => {
      console.error("[agent] Không dựng lại được lịch sử của phiên", target, error);
      acceptHistorySeqs(events);
      seq.current.accept(lastSeq);
      restoredSeq.current = seq.current.last;
      sessionRef.current = target;
      loadingFor.current = null;
      loadController.current = null;
      setSessionId(target);
      push({ kind: "error", error: { code: "historyUnreadable" } });
      setProbeEvents(true);
      setHistoryLoading(false);
      setHistoryRetrying(false);
    },
    [acceptHistorySeqs, push],
  );

  /**
   * Thử nạp lịch sử nhiều lần vẫn lỗi tạm thời (kho lịch sử chết lâu): thôi nạp, báo bằng một dòng lỗi và mở khoá ô
   * soạn tin. KHÔNG nhận phiên (chưa biết seq của nó - mở kênh sự kiện với after = 0 sẽ phát lại sự kiện cũ như mới):
   * tin gửi bây giờ mở cuộc trò chuyện mới; mở lại phiên này (thanh bên, tải lại trang) thì nạp lại từ đầu.
   */
  const showHistoryUnavailable = useCallback(() => {
    loadingFor.current = null;
    loadController.current = null;
    push({ kind: "error", error: { code: "historyUnavailable" } });
    setHistoryLoading(false);
    setHistoryRetrying(false);
  }, [push]);

  /**
   * Nạp lịch sử của phiên `target` (màn hình vừa được dọn). Lỗi mạng / API tạm thời thì thử lại, chờ lâu dần, quá số
   * lần thì showHistoryUnavailable; 404 (hoặc lỗi API không tạm thời) -> phiên không còn; dựng lỗi ->
   * showUnreadableHistory (không thử lại). dropSession (đổi cuộc trò chuyện) và rời trang huỷ lần nạp: kết quả tới muộn
   * không chạm state.
   */
  const loadHistory = useCallback(
    (target: string) => {
      const at = epoch.current;
      const controller = new AbortController();
      loadController.current = controller;
      loadingFor.current = target;
      setHistoryLoading(true);

      (async () => {
        for (let failures = 1; ; failures += 1) {
          const result = await attemptHistory(
            () => getSessionEvents(tokenRef.current, target, { signal: controller.signal }),
            prepareHistory,
          );
          if (controller.signal.aborted || at !== epoch.current) return;
          if (result.kind === "ok") return applyHistory(target, result.value, result.events);
          if (result.kind === "broken") return showUnreadableHistory(target, result.events, result.lastSeq, result.error);
          if (result.kind === "missing") return markSessionMissing(at);
          // Mạng, 503 history_unavailable, 401 (token đang được làm mới): thử lại, chờ lâu dần - có giới hạn.
          const delay = historyRetryDelay(failures);
          if (delay === null) return showHistoryUnavailable();
          setHistoryRetrying(true);
          await sleep(delay, controller.signal);
          if (controller.signal.aborted) return;
        }
      })();
    },
    [applyHistory, markSessionMissing, showHistoryUnavailable, showUnreadableHistory],
  );

  /** Dọn màn hình rồi mở phiên `target` (null: màn hình chào). Không ghi URL. */
  const switchTo = useCallback(
    (target: string | null) => {
      clearConversation();
      if (target) loadHistory(target);
    },
    [clearConversation, loadHistory],
  );

  // ?s= trên URL đổi: người dùng mở phiên khác / bỏ ?s= (link, nút Back) thì đổi theo; tiếng vọng lần ghi của chính
  // hook (kể cả tới trễ, sau lần ghi mới hơn) thì không làm gì - xem sessionSwitch.
  useEffect(() => {
    const rendered = sessionIdFromUrl || null;
    const action = sessionSwitch({
      rendered,
      live: sessionFromSearch(window.location.search),
      loading: loadingFor.current,
      shown: sessionRef.current,
    });
    if (action !== "open" && action !== "clear") return;
    onUrlSwitch.current();
    switchTo(rendered);
  }, [onUrlSwitch, sessionIdFromUrl, switchTo]);

  // Trạng thái agent server. Upload vẫn chạy được khi LLM chưa cấu hình.
  useEffect(() => {
    const controller = new AbortController();
    const check = () =>
      fetchHealth(controller.signal)
        .then((info) => setHealth(info.llm_ready ? { state: "ok", info } : { state: "degraded", info }))
        .catch(() => {
          if (!controller.signal.aborted) setHealth({ state: "offline" });
        });
    check();
    const timer = window.setInterval(check, HEALTH_INTERVAL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);

  // Kênh sự kiện nền: chỉ mở khi có job đang được theo dõi (hoặc vừa mở phiên từ lịch sử).
  const hasWatching = watching.length > 0;
  const listen = hasWatching || probeEvents;
  useEffect(() => {
    if (!sessionId || !listen) {
      setStream("idle");
      return;
    }
    const controller = new AbortController();
    let stopped = false;
    const gen = generation.current;
    const at = epoch.current;
    const helloTimer = window.setTimeout(() => {
      if (!stopped && gen === generation.current) setHistoryLoading(false);
    }, HELLO_WAIT_MS);

    (async () => {
      let failures = 0;
      while (!stopped) {
        try {
          const res = await postJson(
            "/agent/events",
            { session_id: sessionId, access_token: tokenRef.current, after: seq.current.last },
            controller.signal,
          );
          if (!res.ok) {
            const body = await res.json().catch(() => null);
            if (isSessionNotFound(res.status, body)) {
              // Phiên không còn (bị xoá ở tab khác, hết hạn): báo người dùng, tin sau mở phiên mới.
              if (!stopped && gen === generation.current) {
                setStream("idle");
                markSessionMissing(at);
              }
              return;
            }
            throw new AgentHttpError(res.status, `HTTP ${res.status}`);
          }

          setStream("live");
          let reconnected = false;
          await readSSE(res, (name, data) => {
            if (gen !== generation.current) return;
            if (name === "hello") {
              rewindSeq(data.last_seq);
              // Job đang được theo dõi: kênh nền phải mở tới khi chúng xong (vừa mở phiên thì chỉ hello biết).
              if (Array.isArray(data.watching)) {
                const live = data.watching.map(String);
                setWatching((prev) => [...prev, ...live.filter((id: string) => !prev.includes(id))]);
              }
              setJobs((prev) => applyWatchState(prev, data.watching, data.auto_activate, data.auto_activate_constraints));
              // Thẻ xác nhận CHỈ lấy từ đây (kèm token mới), không dựng từ nhật ký.
              setPendingActions((prev) => reconcileActions(prev, data.pending_actions, data.last_seq));
              settleOpenTurn(data.turn_id);
              adoptRunningTurn(data.turn_id);
              setHistoryLoading(false);
              return;
            }
            if (name === "reconnect") {
              reconnected = true;
              if (Array.isArray(data.watching)) setWatching(data.watching);
              setJobs((prev) => applyWatchState(prev, data.watching, data.auto_activate, data.auto_activate_constraints));
              setPendingActions((prev) => reconcileActions(prev, data.pending_actions, data.pending_seq));
              // Lượt dở dang không chạy mà cả kênh không mang kết thúc của nó: lượt đã bỏ dở thật.
              if (openTurn.current?.running === false) openTurn.current = null;
              // Còn chờ kết quả của lượt bị đứt thì giữ kênh mở tiếp - có hạn (expireOrphans).
              expireOrphans();
              if (!orphans.current.size) setProbeEvents(false);
              return;
            }
            ingest(data);
          });
          // Luồng đóng mà không có `reconnect` (proxy cắt, server trả 200 rồi đóng ngay):
          // coi là lỗi để còn chờ lâu dần - không mở lại liên tục.
          if (!reconnected) throw new Error("stream closed early");
          failures = 0;
        } catch {
          if (stopped) return;
          // Mở phiên mà kênh chưa tới được server: hiện lịch sử đã tải, kênh thử lại ở nền.
          setHistoryLoading(false);
          // Kênh lỗi liên tục (5xx, proxy cắt sớm) cũng phải tính vào thời gian chờ. Chỉ đóng kênh
          // khi vừa bỏ lượt cuối - kênh mở để khôi phục phiên thì giữ tới `reconnect` đầu tiên.
          if (expireOrphans() > 0 && !orphans.current.size) setProbeEvents(false);
          failures += 1;
          setStream("reconnecting");
          // Agent API khởi động lại hoặc mất mạng: chờ lâu dần rồi thử lại.
          await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 2_000 * failures)));
        }
      }
    })();

    return () => {
      stopped = true;
      controller.abort();
      window.clearTimeout(helloTimer);
    };
  }, [sessionId, listen, eventsNonce, ingest, markSessionMissing, expireOrphans, adoptRunningTurn, settleOpenTurn, rewindSeq]);

  // NextAuth làm mới access token (sống 15 phút) khi gần hết hạn. Báo ngay cho
  // agent: token chỉ tới agent theo request, nên một lượt chat dài qua lúc hết
  // hạn mà kênh nền chưa mở sẽ dùng token cũ và nhận 401 giữa lượt.
  // Chỉ coi là đã gửi khi server nhận: gửi hỏng thì thử lại vài lần.
  const sentToken = useRef(token);
  useEffect(() => {
    if (!sessionId || !token || token === sentToken.current) return;
    const controller = new AbortController();
    const at = epoch.current;
    let timer: number | undefined;
    const attempt = (n: number) => {
      postJson("/agent/token", { session_id: sessionId, access_token: token }, controller.signal)
        .then(async (res) => {
          if (res.ok) {
            sentToken.current = token;
            return;
          }
          if (res.status === 404) {
            // Server không còn phiên này - gửi lại cũng vô ích; lượt chat sau mang token mới.
            sentToken.current = token;
            const body = await res.json().catch(() => null);
            if (isSessionNotFound(res.status, body)) markSessionMissing(at);
            return;
          }
          throw new AgentHttpError(res.status, `HTTP ${res.status}`);
        })
        .catch(() => {
          if (controller.signal.aborted || n >= TOKEN_RETRY_DELAYS_MS.length) return;
          timer = window.setTimeout(() => attempt(n + 1), TOKEN_RETRY_DELAYS_MS[n]);
        });
    };
    attempt(0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [sessionId, token, markSessionMissing]);

  // Rời trang: huỷ luồng lượt chat đang đọc (lượt vẫn chạy nốt trên server).
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      sendController.current?.abort();
      loadController.current?.abort();
    };
  }, []);

  const send = useCallback(
    async (text: string) => {
      const content = text.trim();
      if (!content || busy) return;
      const at = epoch.current;
      // Lượt dở dang của lịch sử đã biết là không chạy: từ đây là lượt mới, sự kiện không còn thuộc về nó.
      if (openTurn.current && openTurn.current.running !== true) openTurn.current = null;

      push({ kind: "user", text: content });
      setSending(true);
      turnActive.current = true;
      turnStartSeq.current = null;
      const turnId = newTurnId();
      currentTurnId.current = turnId;
      activeTurnEnd.current = null;
      currentTurnStarted.current = false;
      traceRef.current = emptyTrace();
      setLiveTrace(traceRef.current);
      const controller = new AbortController();
      sendController.current = controller;

      // Đã nhận được phản hồi từ server chưa: mất kết nối SAU mốc này thì lượt
      // chat có thể vẫn chạy trên server, gửi lại có thể tạo job trùng.
      let started = false;
      try {
        // after: seq cuối đã nhận - server phát lại sự kiện nền kênh nền bỏ lỡ (vd job_done lúc đang chờ kết nối lại).
        const res = await postJson(
          "/agent/chat/stream",
          { message: content, session_id: sessionId, access_token: token, after: seq.current.last, turn_id: turnId },
          controller.signal,
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          if (isSessionNotFound(res.status, data)) {
            // Phiên đã bị xoá / hết hạn: tin này chưa được chạy. Báo rõ; gửi lại sẽ mở phiên mới.
            markSessionMissing(at);
            return;
          }
          throw new AgentHttpError(res.status, typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`);
        }
        started = true;

        let reply: ChatReply | null = null;
        let failure: AgentHttpError | null = null;
        await readSSE(res, (name, data) => {
          if (unmounted.current || at !== epoch.current) return;
          if (name === "session") {
            adoptSession(data.session_id);
            rewindSeq(data.start_seq);
            turnStartSeq.current = typeof data.start_seq === "number" ? data.start_seq : null;
          } else if (name === "reply") reply = data as ChatReply;
          else if (name === "error") failure = new AgentHttpError(data.status_code ?? 502, data.detail || "");
          else ingest(data);
        });
        if (unmounted.current || at !== epoch.current) return;

        if (failure) throw failure;
        if (!reply) throw new Error("disconnected");
        const done = reply as ChatReply;
        if (done.session_id) adoptSession(done.session_id);
        push({ kind: "agent", text: done.reply, trace: traceRef.current, agents: done.agents ?? [] });
        announce("reply");
        if (Array.isArray(done.watching)) setWatching(done.watching);
        setPendingActions((prev) => reconcileActions(prev, done.pending_actions, done.pending_seq ?? undefined));
        // Chỉ dataset của tool gọi THÀNH CÔNG mới thành dataset đang làm việc (id sai/bịa thì không).
        const datasetId = traceRef.current.activeDatasetId;
        if (datasetId) setActiveDataset((prev) => (prev?.id === datasetId ? prev : { id: datasetId }));
      } catch (error) {
        // Rời trang, hoặc đã sang cuộc trò chuyện khác (luồng bị huỷ): lượt vẫn chạy nốt trên server.
        if (unmounted.current || at !== epoch.current) return;
        const { steps, jobIds, workspaces } = traceRef.current;
        const trace = steps.length || jobIds.length || workspaces.length ? traceRef.current : undefined;
        // Lượt đã tạo job - hoặc đã GỬI lệnh tạo job (start_training) mà chưa rõ kết quả - rồi
        // lỗi ở bước sau: gửi lại là có thể chạy thêm một job trùng hàng giờ.
        const triedTraining = traceRef.current.steps.some((step) => step.tools.some((tool) => tool.name === "start_training"));
        const retryText = traceRef.current.jobIds.length || triedTraining ? undefined : content;
        // Lỗi mạng, hoặc 502/504 TRƯỚC khi luồng bắt đầu (proxy): không rõ server đã nhận lượt chưa.
        const ambiguous = !started && (!(error instanceof AgentHttpError) || error.status === 502 || error.status === 504);
        if (ambiguous && activeTurnEnd.current) {
          // Kênh nền đã đưa kết thúc của chính lượt này (seq đã được nhận - sẽ không tới lần nữa).
          showTurnEnd(activeTurnEnd.current, traceRef.current);
        } else if (ambiguous && currentTurnStarted.current && sessionRef.current) {
          // Server chắc chắn đã nhận (turn_start đã tới): chờ kết quả, không mời gửi lại.
          const itemId = push({ kind: "error", trace, error: { code: "disconnected" } });
          orphans.current.add(turnId, itemId, true);
          setProbeEvents(true);
        } else if (ambiguous && !sessionRef.current) {
          // Chưa có phiên: gửi lại sẽ mở phiên MỚI không biết gì về lượt có thể đang chạy (có thể tạo
          // job trùng) - không mời gửi lại, nhắc kiểm tra danh sách job trước.
          push({ kind: "error", error: { code: "maybeReceived" } });
        } else if (ambiguous && error instanceof AgentHttpError) {
          // Có phiên: như lỗi mạng - nghe thử kết quả; gửi lại khi lượt đó còn chạy thì bị 409.
          const itemId = push({ kind: "error", error: { code: "server", detail: error.message }, retryText });
          orphans.current.add(turnId, itemId, false);
          setProbeEvents(true);
        } else if (error instanceof AgentHttpError && error.status === 409) {
          push({ kind: "error", trace, error: { code: "busy" } });
        } else if (error instanceof AgentHttpError && (error.status === 401 || error.status === 403)) {
          // Server từ chối token TRƯỚC khi bắt đầu lượt (không có job nào được tạo): thử lại
          // sau khi đăng nhập lại là an toàn, khỏi bắt người dùng gõ lại.
          push({ kind: "error", trace, error: { code: "auth" }, retryText });
        } else if (error instanceof AgentHttpError) {
          push({ kind: "error", trace, error: { code: "server", detail: error.message }, retryText });
        } else if (started && activeTurnEnd.current) {
          // Luồng đứt sau khi lượt đã kết thúc (turn_done / turn_failed đã tới) nhưng trước `reply`.
          showTurnEnd(activeTurnEnd.current, traceRef.current);
        } else if (started && sessionRef.current) {
          const itemId = push({ kind: "error", trace, error: { code: "disconnected" } });
          // Lượt vẫn chạy nốt trên server: mở kênh nền để nhận phần còn lại và kết thúc lượt.
          orphans.current.add(turnId, itemId, true);
          setProbeEvents(true);
        } else if (started) {
          // Đứt trước cả sự kiện `session`: không biết phiên nào để nghe kết quả.
          push({ kind: "error", trace, error: { code: "noReply" } });
        } else if (activeTurnEnd.current) {
          // Fetch lỗi nhưng kênh nền đã đưa kết thúc của chính lượt này: lượt đã xong.
          showTurnEnd(activeTurnEnd.current, traceRef.current);
        } else if (currentTurnStarted.current && sessionRef.current) {
          // Server chắc chắn đã nhận (turn_start đã tới): như mất kết nối giữa chừng, không mời gửi lại.
          const itemId = push({ kind: "error", trace, error: { code: "disconnected" } });
          orphans.current.add(turnId, itemId, true);
          setProbeEvents(true);
        } else {
          const itemId = push({ kind: "error", error: { code: "network" }, retryText });
          // Có thể server đã nhận tin dù trình duyệt không nhận được phản hồi: nghe thử kết quả
          // (chỉ giữ nếu thấy turn_start của lượt này). Gửi lại khi lượt đó còn chạy thì bị 409.
          if (sessionRef.current) {
            orphans.current.add(turnId, itemId, false);
            setProbeEvents(true);
          }
        }
      } finally {
        // Đã sang cuộc trò chuyện khác giữa lượt: dropSession đã dọn trạng thái lượt (và có thể đã có lượt mới).
        if (sendController.current === controller) {
          sendController.current = null;
          turnActive.current = false;
          turnStartSeq.current = null;
          currentTurnId.current = null;
          if (!unmounted.current) {
            setSending(false);
            // Lượt dở dang của lịch sử vẫn đang chạy (vd tin này bị 409): hiện lại tiến độ của nó.
            setLiveTrace(openTurn.current?.running ? openTurn.current.trace : null);
            bumpRevision();
          }
        }
      }
    },
    [adoptSession, announce, bumpRevision, busy, ingest, markSessionMissing, push, rewindSeq, sessionId, showTurnEnd, token],
  );

  /** Trả về lỗi, hoặc null nếu tải lên thành công. */
  const upload = useCallback(
    async (pending: PendingUpload): Promise<AgentError | null> => {
      // Không trả null ở đây: null nghĩa là "đã tải lên", ô nhập sẽ bỏ file đi.
      if (busy) return { code: "busy" };
      const at = epoch.current;
      const form = new FormData();
      form.append("file", pending.file);
      form.append("data_name", pending.name.trim() || defaultDatasetName(pending.file.name));
      form.append("data_type", pending.dataType);
      if (sessionId) form.append("session_id", sessionId);

      setUploadProgress(0);
      try {
        const { status, body } = await uploadWithProgress(form, token, (percent) => {
          if (!unmounted.current && at === epoch.current) setUploadProgress(percent);
        });
        // Rời trang khi đang tải lên: dataset vẫn vào kho, chỉ không cập nhật giao diện nữa.
        if (unmounted.current) return null;
        // Đã sang cuộc trò chuyện khác: dataset (nếu thành công) thuộc phiên cũ, không chèn vào cuộc hiện tại.
        const current = at === epoch.current;
        if (isSessionNotFound(status, body)) {
          // Phiên không còn: file CHƯA được lưu - giữ trong ô nhập, tải lại sẽ mở phiên mới.
          if (current) markSessionMissing(at);
          return { code: "server" };
        }
        if (status === 401 || status === 403) return { code: "auth" };
        if (status !== 200) return { code: "server", detail: typeof body?.detail === "string" ? body.detail : `HTTP ${status}` };
        if (current) {
          const dataset = body.dataset as UploadedDataset;
          adoptSession(body.session_id);
          push({ kind: "upload", dataset });
          setActiveDataset({ id: dataset.id, name: dataset.name, problemType: dataset.type });
        }
        return null;
      } catch {
        return { code: "network" };
      } finally {
        if (!unmounted.current && at === epoch.current) setUploadProgress(null);
      }
    },
    [adoptSession, busy, markSessionMissing, push, sessionId, token],
  );

  /**
   * "Cuộc trò chuyện mới": KHÔNG gọi /agent/reset (phiên cũ ở nguyên trong lịch sử, job của nó vẫn báo về nó). Chỉ
   * dọn màn hình, đóng kênh và bỏ ?s= - phiên mới được tạo ở tin nhắn đầu. Đang gửi / tải lên / xác nhận thẻ thì
   * chờ xong (nút bị khoá); đang nạp lịch sử thì được (bỏ nạp, về màn hình chào).
   */
  const reset = useCallback(() => {
    if (sending || uploadProgress !== null || confirming) return;
    clearConversation();
    reportSession(null, "push");
  }, [clearConversation, confirming, reportSession, sending, uploadProgress]);

  /**
   * Điểm vào DUY NHẤT để giao diện (thanh bên) đổi cuộc trò chuyện: mở phiên `id` - nạp lịch sử rồi chat tiếp; phiên
   * đang mở / đang nạp thì không làm gì. null: về màn hình chào (vd vừa xoá phiên đang mở) - như "Cuộc trò chuyện mới"
   * nhưng không chờ lượt đang chạy (lượt đó chạy nốt trên server, vào lịch sử của phiên cũ). Mở phiên dùng pushState
   * để nút Back quay lại cuộc trước; xoá phiên đang mở (null) dùng replaceState để Back không quay lại phiên 404.
   */
  const openSession = useCallback(
    (id: string | null) => {
      const target = id || null;
      if (!target || target !== (loadingFor.current ?? sessionRef.current)) switchTo(target);
      reportSession(target, target ? "push" : "replace");
    },
    [reportSession, switchTo],
  );

  /** Ghép bản ghi job vừa lấy từ backend v1 (nút "Làm mới"). */
  const applyJobFromApi = useCallback((jobId: string, raw: Record<string, any>) => {
    setJobs((prev) => ({ ...prev, [jobId]: mergeJobFromApi(prev[jobId] ?? { jobId, status: "submitted" }, raw, Date.now()) }));
  }, []);

  const setJobActivated = useCallback((jobId: string, activated: boolean) => {
    setJobs((prev) => (prev[jobId] ? { ...prev, [jobId]: { ...prev[jobId], activated } } : prev));
  }, []);

  /**
   * Bật/tắt tự kích hoạt model khi một job đang chạy xong (nút "Huỷ tự kích hoạt" trên thẻ job).
   * Server phát auto_activate_changed cho mọi kênh; cập nhật luôn tại chỗ để thẻ đổi ngay.
   */
  const setAutoActivate = useCallback(
    async (jobId: string, enabled: boolean): Promise<boolean> => {
      const session = sessionRef.current;
      if (!session) return false;
      const at = epoch.current;
      const res = await postJson("/agent/auto-activate", {
        session_id: session,
        access_token: tokenRef.current,
        job_id: jobId,
        enabled,
      }).catch(() => null);
      if (!res || unmounted.current || at !== epoch.current) return false;
      if (!res.ok) {
        // 404 khác (job không còn được theo dõi) chỉ là thất bại của nút này.
        if (res.status === 404 && isSessionNotFound(res.status, await res.json().catch(() => null))) markSessionMissing(at);
        return false;
      }
      setJobs((prev) =>
        prev[jobId]
          ? { ...prev, [jobId]: { ...prev[jobId], autoActivate: enabled, autoActivateCancelled: enabled ? undefined : true } }
          : prev,
      );
      return true;
    },
    [markSessionMissing],
  );

  /**
   * Nút Dừng: lượt đang chạy dừng ở ranh giới bước kế tiếp trên server (trước lời gọi LLM tiếp theo) và vẫn kết
   * thúc bằng câu trả lời như thường ("Đã dừng theo yêu cầu") - không cắt luồng phía trình duyệt.
   */
  const cancelTurn = useCallback(async () => {
    const session = sessionRef.current;
    if (!session || !sendController.current) return;
    const at = epoch.current;
    setStopping(true);
    const res = await postJson("/agent/cancel", {
      session_id: session,
      access_token: tokenRef.current,
      turn_id: currentTurnId.current,
    }).catch(() => null);
    const body = res ? await res.json().catch(() => null) : null;
    if (unmounted.current || at !== epoch.current) return;
    if (res && isSessionNotFound(res.status, body)) {
      markSessionMissing(at);
      return;
    }
    // Không có lượt nào đang chạy (vừa xong) hay lỗi mạng: thả nút ra để bấm lại được.
    if (!res?.ok || body?.ok !== true) setStopping(false);
  }, [markSessionMissing]);

  useEffect(() => {
    if (!sending) setStopping(false);
  }, [sending]);

  /**
   * Người dùng bấm Xác nhận / Từ chối trên thẻ hành động. Hành động thật CHỈ chạy qua đường này (server kiểm
   * token một lần của thẻ, chủ phiên, hạn). autoActivate: nút "huấn luyện + tự kích hoạt" của thẻ huấn luyện.
   */
  const confirmAction = useCallback(
    async (actionId: string, decision: "confirm" | "reject", autoActivate = false): Promise<ActionOutcome> => {
      const session = sessionRef.current;
      const action = actionsRef.current[actionId];
      if (!session || !action || action.status !== "pending") return "gone";
      const at = epoch.current;
      const patch = (change: Partial<PendingActionView>) =>
        setPendingActions((prev) => (prev[actionId] ? { ...prev, [actionId]: { ...prev[actionId], ...change } } : prev));
      patch({ status: "submitting", error: undefined });
      const submit = (accessToken: string) =>
        postJson("/agent/confirm", {
          session_id: session,
          access_token: accessToken,
          action_id: actionId,
          token: action.token,
          decision,
          auto_activate: action.kind === "train" && action.offersAutoActivate ? autoActivate : null,
        }).catch(() => null);
      let res = await submit(tokenRef.current);
      if (res?.status === 401) {
        // Token vừa hết hạn, SessionProvider chưa tới nhịp làm mới: server từ chối trước khi đụng tới thẻ, nên lấy
        // token mới rồi gửi lại đúng một lần.
        const fresh = (await getSession().catch(() => null))?.user?.access_token;
        if (fresh && fresh !== tokenRef.current && !unmounted.current && at === epoch.current) res = await submit(fresh);
      }
      if (unmounted.current) return "network";
      // Đã sang cuộc trò chuyện khác: thẻ này không còn trên màn hình.
      if (at !== epoch.current) return "gone";
      if (!res) {
        patch({ status: "pending" });
        return "network";
      }
      const body = await res.json().catch(() => null);
      if (at !== epoch.current) return "gone";
      if (res.ok) {
        const ok = decision === "reject" || body?.ok === true;
        patch({
          status: decision === "reject" ? "rejected" : ok ? "done" : "failed",
          result: body ?? undefined,
          error: ok ? undefined : String(body?.error ?? ""),
        });
        const jobId = typeof body?.job_id === "string" ? body.job_id : null;
        if (decision === "confirm" && ok && jobId) {
          if (action.kind === "train") {
            // Job chạy ngoài lượt chat: mở kênh nền (nhận job_started / job_done) và hiện thẻ job ngay.
            finishedJobs.current.delete(jobId);
            setWatching((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
            push({ kind: "job", jobId });
          } else if (action.kind === "activate" || action.kind === "deactivate") {
            setJobs((prev) => (prev[jobId] ? { ...prev, [jobId]: { ...prev[jobId], activated: action.kind === "activate" } } : prev));
          }
        }
        return "ok";
      }
      if (isSessionNotFound(res.status, body)) {
        // Phiên không còn (khác 404 "thẻ không có" - detail là {code, message}).
        markSessionMissing(at);
        return "gone";
      }
      // Server trả detail {code, message} cho /agent/confirm (chuỗi với các lỗi chung như 401 / 422).
      const code = typeof body?.detail?.code === "string" ? body.detail.code : null;
      const detail =
        typeof body?.detail === "string" ? body.detail : typeof body?.detail?.message === "string" ? body.detail.message : `HTTP ${res.status}`;
      if (res.status === 401) {
        patch({ status: "pending" });
        return "auth";
      }
      if (code === "busy") {
        // Agent đang trả lời (lượt ở tab này hay tab khác): thẻ vẫn còn, bấm lại sau.
        patch({ status: "pending", error: detail });
        return "busy";
      }
      if (code === "bad_option") {
        patch({ status: "pending", error: detail });
        return "server";
      }
      if (res.status === 403 && code === "bad_token") {
        // Server vừa nạp lại phiên từ MongoDB và cấp token mới cho thẻ còn chờ (§7.6): giữ thẻ ở trạng thái chờ và mở
        // lại kênh sự kiện ngay để `hello` mang token mới về (nếu thẻ đã hết hạn trên server thì reconcile đánh dấu hết).
        patch({ status: "pending", staleToken: true, error: undefined });
        setProbeEvents(true);
        setEventsNonce((n) => n + 1);
        return "staleToken";
      }
      if (res.status === 409 || res.status === 404 || res.status === 403) {
        // Thẻ đã xử lý / hết hạn / bị thay, sai mã: không bấm lại được nữa.
        patch({ status: "expired", error: detail });
        return "gone";
      }
      patch({ status: "pending", error: detail });
      return "server";
    },
    [markSessionMissing, push],
  );

  return {
    items,
    /** Phiên đang mở (null: chưa có - phiên mới tạo ở tin nhắn đầu). */
    sessionId,
    sending,
    busy,
    historyLoading,
    historyRetrying,
    historyRevision,
    /** Bộ nhớ agent của phiên đang mở chỉ khôi phục được một phần (tới khi có lượt mới): dòng báo trên đầu khung chat. */
    restoredPartial,
    liveTrace,
    jobs,
    watching,
    stream,
    health,
    uploadProgress,
    activeDataset,
    announcement,
    setActiveDataset,
    send,
    upload,
    reset,
    openSession,
    applyJobFromApi,
    setJobActivated,
    setAutoActivate,
    pendingActions,
    confirmAction,
    cancelTurn,
    stopping,
  };
}
