/**
 * API lịch sử phiên chat agent (session_history_design.md §8): danh sách phiên cho thanh bên, nhật ký sự kiện để
 * dựng lại cuộc trò chuyện, đổi tên, xoá. Mọi lời gọi xác thực bằng header `Authorization: Bearer <token>`.
 *
 * Không import "@/..." (chỉ module tương đối): test biên dịch được bằng tsc thuần + node:test. URL gốc và fetch được
 * truyền vào; lib/agentApi.ts gắn sẵn URL thật (agentApiUrl) và re-export các hàm.
 */
import type { AgentEvent } from "./events";

/** Một phiên ở thanh bên (SessionSummary ở src/backend/src/modules/agent/schemas.py). */
export interface SessionSummary {
  session_id: string;
  title: string;
  /** Câu trả lời cuối của agent, một dòng. */
  preview: string;
  /** Unix time (giây). */
  created_at: number;
  /** Lần dùng cuối (giây): thứ tự ở thanh bên. */
  updated_at: number;
  turn_count: number;
  /** Đang chạy một lượt, hoặc có job đang được theo dõi. */
  active: boolean;
}

export interface SessionList {
  items: SessionSummary[];
  /** `before` của trang sau; null khi hết. */
  next_before: number | null;
}

/** Lỗi HTTP của API lịch sử: `detail` là chuỗi server trả (vd "session_not_found", "session_busy"). */
export class SessionsApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
  ) {
    super(detail || `HTTP ${status}`);
    this.name = "SessionsApiError";
  }
}

/** 404: phiên không có, đã xoá / hết hạn, hoặc của người khác (server không phân biệt). Không thử lại. */
export class SessionNotFoundError extends SessionsApiError {
  constructor(detail = "session_not_found") {
    super(404, detail);
    this.name = "SessionNotFoundError";
  }
}

/** 503 `history_unavailable`: kho lịch sử tạm thời không trả lời. Thử lại sau. */
export class HistoryUnavailableError extends SessionsApiError {
  constructor(detail = "history_unavailable") {
    super(503, detail);
    this.name = "HistoryUnavailableError";
  }
}

/**
 * Lỗi có thể hết khi thử lại: mạng (fetch ném lỗi, không có status), 401 (token đang được NextAuth làm mới), 408,
 * 429, 5xx. 404 / 409 / 422... thì thử lại cũng vậy.
 */
export function isTransientSessionsError(error: unknown): boolean {
  if (!(error instanceof SessionsApiError)) return true;
  return error.status === 401 || error.status === 408 || error.status === 429 || error.status >= 500;
}

/**
 * Body lỗi của các endpoint cũ (/events, /chat/stream, /confirm, /token, /auto-activate, /cancel, /upload) là phiên
 * không còn. Chỉ 404 kèm detail đúng "session_not_found": /confirm và /auto-activate còn 404 khác (thẻ / job không có).
 */
export function isSessionNotFound(status: number, body: unknown): boolean {
  return status === 404 && typeof body === "object" && body !== null && (body as { detail?: unknown }).detail === "session_not_found";
}

export interface SessionsApiConfig {
  /** `${NEXT_PUBLIC_BASE_API}/api/v1` - gọi lúc dùng (URL đọc lúc chạy, không chốt lúc build). */
  apiUrl: () => string;
  /** Mặc định fetch toàn cục (lấy lúc gọi). Test truyền fetch giả. */
  fetch?: typeof fetch;
}

interface RequestOptions {
  signal?: AbortSignal;
}

export interface SessionsApi {
  listSessions(token: string, options?: RequestOptions & { limit?: number; before?: number | null }): Promise<SessionList>;
  getSession(token: string, sessionId: string, options?: RequestOptions): Promise<SessionSummary>;
  /** Toàn bộ nhật ký từ `after` (mặc định 0): tự lặp các trang tới khi has_more = false. */
  getSessionEvents(
    token: string,
    sessionId: string,
    options?: RequestOptions & { after?: number; limit?: number },
  ): Promise<{ events: AgentEvent[]; lastSeq: number }>;
  renameSession(token: string, sessionId: string, title: string, options?: RequestOptions): Promise<SessionSummary>;
  deleteSession(token: string, sessionId: string, options?: RequestOptions): Promise<void>;
}

/** Số sự kiện mỗi trang (server cho 1-1000, mặc định 500 ~ 10-15 lượt). */
export const EVENTS_PAGE_SIZE = 500;

function errorFor(status: number, body: unknown): SessionsApiError {
  const raw = typeof body === "object" && body !== null ? (body as { detail?: unknown }).detail : undefined;
  const detail = typeof raw === "string" ? raw : "";
  if (status === 404) return new SessionNotFoundError(detail || undefined);
  if (status === 503) return new HistoryUnavailableError(detail || undefined);
  return new SessionsApiError(status, detail);
}

export function createSessionsApi(config: SessionsApiConfig): SessionsApi {
  const sessionUrl = (sessionId: string) => `${config.apiUrl()}/agent/sessions/${encodeURIComponent(sessionId)}`;

  async function request<T>(
    token: string,
    url: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const doFetch = config.fetch ?? fetch;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await doFetch(url, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
      cache: "no-store",
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw errorFor(res.status, body);
    return body as T;
  }

  return {
    listSessions(token, { limit = 30, before, signal } = {}) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (typeof before === "number") query.set("before", String(before));
      return request<SessionList>(token, `${config.apiUrl()}/agent/sessions?${query}`, { signal }).then((data) => ({
        items: Array.isArray(data?.items) ? data.items : [],
        next_before: typeof data?.next_before === "number" ? data.next_before : null,
      }));
    },

    getSession(token, sessionId, { signal } = {}) {
      return request<SessionSummary>(token, sessionUrl(sessionId), { signal });
    },

    async getSessionEvents(token, sessionId, { after = 0, limit = EVENTS_PAGE_SIZE, signal } = {}) {
      const events: AgentEvent[] = [];
      let cursor = after;
      for (;;) {
        const query = new URLSearchParams({ after: String(cursor), limit: String(limit) });
        const page = await request<{ events?: unknown; last_seq?: unknown; has_more?: unknown }>(
          token,
          `${sessionUrl(sessionId)}/events?${query}`,
          { signal },
        );
        if (Array.isArray(page?.events)) events.push(...(page.events as AgentEvent[]));
        const next = typeof page?.last_seq === "number" ? page.last_seq : cursor;
        // has_more mà mốc không tăng (server lỗi): dừng, không lặp mãi.
        const advanced = next > cursor;
        cursor = Math.max(cursor, next);
        if (page?.has_more !== true || !advanced) break;
      }
      return { events, lastSeq: cursor };
    },

    renameSession(token, sessionId, title, { signal } = {}) {
      return request<SessionSummary>(token, sessionUrl(sessionId), { method: "PATCH", body: { title }, signal });
    },

    async deleteSession(token, sessionId, { signal } = {}) {
      await request<unknown>(token, sessionUrl(sessionId), { method: "DELETE", signal });
    },
  };
}
