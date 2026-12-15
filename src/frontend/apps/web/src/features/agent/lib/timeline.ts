/**
 * Dựng lại giao diện chat (items, thẻ job, trace từng lượt) từ nhật ký sự kiện của phiên
 * (GET /agent/sessions/{id}/events). Hàm thuần: chỉ import module tương đối trong lib/, không React,
 * để test chạy được bằng tsc + node:test. Luật dựng theo session_history_design.md §7.1.
 *
 * KHÔNG dựng thẻ xác nhận từ action_pending / action_resolved (thẻ chỉ lấy từ hello.pending_actions);
 * ngoại lệ duy nhất là thẻ job sau khi xác nhận train thành công.
 */
import { applyJobEvent, applyTurnEvent, emptyTrace, type JobView, type TurnTrace } from "./eventAdapter";
import type { AgentEvent, UploadedDataset } from "./events";

/** Cùng cấu trúc ChatItem ở hooks/useAgentSession.ts (hook gán thẳng, không ép kiểu): đổi một bên thì đổi cả hai. */
export interface AgentErrorLike {
  code: "busy" | "auth" | "server" | "disconnected" | "network" | "noReply" | "maybeReceived";
  detail?: string;
}

export type ChatItemLike =
  | { id: number; kind: "user"; at: number; text: string }
  | { id: number; kind: "agent"; at: number; text: string; trace: TurnTrace; agents: string[] }
  | { id: number; kind: "upload"; at: number; dataset: UploadedDataset }
  | { id: number; kind: "error"; at: number; error: AgentErrorLike; retryText?: string; trace?: TurnTrace }
  | { id: number; kind: "job"; at: number; jobId: string }
  | {
      id: number;
      kind: "notice";
      at: number;
      code: "sessionLost" | "sessionMissing" | "sessionReset" | "sessionRestoredPartial";
    };

export interface RebuiltTimeline<TItem> {
  items: TItem[];
  jobs: Record<string, JobView>;
  lastSeq: number;
  /** Lượt dở dang cuối cùng (có turn_start, không có kết thúc), nếu có. */
  openTurnId: string | null;
}

const JOB_END = new Set(["job_done", "job_failed", "job_watch_timeout"]);

type NewItem = ChatItemLike extends infer T ? (T extends ChatItemLike ? Omit<T, "id" | "at"> : never) : never;

export function rebuildTimeline(events: AgentEvent[]): RebuiltTimeline<ChatItemLike> {
  const items: ChatItemLike[] = [];
  let jobs: Record<string, JobView> = {};
  let lastSeq = 0;
  let openTurnId: string | null = null;
  const jobsWithItem = new Set<string>();

  // Lượt đang mở: các sự kiện kế tiếp (không phải của lượt khác) thuộc trace của nó.
  let open: { turnId: string | null; trace: TurnTrace } | null = null;

  const push = (event: AgentEvent, item: NewItem) => {
    const at = typeof event.time === "number" ? event.time * 1000 : 0;
    items.push({ ...item, id: items.length + 1, at } as ChatItemLike);
  };

  // Lượt không có kết thúc: báo "không hoàn tất", không có nút Gửi lại.
  const abandon = (event: AgentEvent) => {
    if (!open) return;
    openTurnId = open.turnId;
    push(event, { kind: "error", error: { code: "noReply" }, trace: open.trace });
    open = null;
  };

  for (const event of events) {
    if (typeof event.seq === "number" && event.seq > lastSeq) lastSeq = event.seq;
    const type = event.type;
    const turnId = typeof event.turn_id === "string" ? event.turn_id : null;

    if (type === "turn_start") {
      abandon(event);
      open = { turnId, trace: emptyTrace() };
      if (typeof event.message === "string") push(event, { kind: "user", text: event.message });
      continue;
    }

    if (type === "turn_done" || type === "turn_failed") {
      const trace = open?.trace ?? emptyTrace();
      open = null;
      if (type === "turn_done") {
        const agents = Array.isArray(event.agents) ? event.agents.map(String) : [];
        push(event, { kind: "agent", text: String(event.reply ?? ""), trace, agents });
      } else {
        const detail = event.error ? String(event.error) : undefined;
        push(event, { kind: "error", error: { code: "server", detail }, trace });
      }
      continue;
    }

    if (type === "turn_cancelled" || type === "turn_budget_exceeded") {
      if (open && (!turnId || !open.turnId || turnId === open.turnId)) {
        const next = applyTurnEvent(open.trace, event);
        open.trace = {
          ...next,
          error: type === "turn_cancelled" ? "cancelled" : next.error || "budget",
        };
      }
      continue;
    }

    if (type === "dataset_uploaded") {
      push(event, {
        kind: "upload",
        dataset: {
          id: String(event.dataset_id ?? ""),
          name: String(event.name ?? ""),
          type: event.data_type,
          filename: String(event.filename ?? ""),
          size_bytes: Number(event.size_bytes ?? 0),
        },
      });
      continue;
    }

    if (type === "session_reset") {
      push(event, { kind: "notice", code: "sessionReset" });
      continue;
    }
    if (type === "session_restored_partial") {
      push(event, { kind: "notice", code: "sessionRestoredPartial" });
      continue;
    }

    if (type === "action_resolved") {
      const jobId = event.result?.job_id;
      if (event.kind === "train" && event.status === "done" && typeof jobId === "string" && jobId) {
        if (!jobsWithItem.has(jobId)) {
          jobsWithItem.add(jobId);
          push(event, { kind: "job", jobId });
        }
      }
      continue;
    }

    // Còn lại: sự kiện của lượt (agent_start, tool_call, ...) và sự kiện job.
    if (open) open.trace = applyTurnEvent(open.trace, event);
    jobs = applyJobEvent(jobs, event);

    if (type && JOB_END.has(type) && event.job_id) {
      const jobId = String(event.job_id);
      if (!jobsWithItem.has(jobId)) {
        jobsWithItem.add(jobId);
        push(event, { kind: "job", jobId });
      }
    }
  }

  // Lượt dở dang ở cuối nhật ký.
  if (open) {
    const last = events[events.length - 1] ?? {};
    abandon(last);
  }

  return { items, jobs, lastSeq, openTurnId };
}
