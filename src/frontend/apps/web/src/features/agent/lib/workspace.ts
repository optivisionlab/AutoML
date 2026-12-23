/**
 * Vùng thao tác cạnh khung chat: mỗi tác vụ là một tab, mỗi lúc chỉ hiện một tab. Hàm thuần - component ở
 * components/workspace/.
 */
import type { AgentEvent } from "./events";
import type { JobView } from "./eventAdapter";

export type WorkspaceView = "database" | "workflow" | "explanation" | "dataset";

/** Agent chỉ đưa thẻ cho ba màn hình này (WORKSPACE_VIEWS ở engine/team.py); dataset mở bằng nút trên giao diện. */
const OFFERED_VIEWS = ["database", "workflow", "explanation"];

/** Màn hình cần mở. workflow / explanation luôn có jobId, dataset luôn có datasetId. */
export interface WorkspaceTarget {
  view: WorkspaceView;
  jobId?: string;
  datasetId?: string;
  /** Tên dataset để đặt tên tab. */
  dataset?: string;
}

export interface WorkspaceTab extends WorkspaceTarget {
  key: string;
}

export interface WorkspaceState {
  tabs: WorkspaceTab[];
  active: string | null;
}

export type WorkspaceAction =
  | { type: "open"; target: WorkspaceTarget }
  | { type: "select"; key: string }
  | { type: "close"; key: string }
  | { type: "closeAll" }
  | { type: "keepOnly"; key: string };

export const EMPTY_WORKSPACE: WorkspaceState = { tabs: [], active: null };

export function tabKey({ view, jobId, datasetId }: WorkspaceTarget): string {
  const id = view === "dataset" ? datasetId : jobId;
  return view === "database" || !id ? view : `${view}:${id}`;
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  switch (action.type) {
    case "open": {
      const key = tabKey(action.target);
      const known = state.tabs.some((tab) => tab.key === key);
      const tabs = known
        ? state.tabs.map((tab) => (tab.key === key ? { ...tab, dataset: action.target.dataset ?? tab.dataset } : tab))
        : [...state.tabs, { ...action.target, key }];
      return { tabs, active: key };
    }
    case "select":
      return state.tabs.some((tab) => tab.key === action.key) ? { ...state, active: action.key } : state;
    case "close": {
      const index = state.tabs.findIndex((tab) => tab.key === action.key);
      if (index < 0) return state;
      const tabs = state.tabs.filter((tab) => tab.key !== action.key);
      if (!tabs.length) return EMPTY_WORKSPACE;
      return { tabs, active: state.active === action.key ? tabs[Math.min(index, tabs.length - 1)].key : state.active };
    }
    case "closeAll":
      return EMPTY_WORKSPACE;
    case "keepOnly": {
      const tabs = state.tabs.filter((tab) => tab.key === action.key);
      return tabs.length ? { tabs, active: action.key } : EMPTY_WORKSPACE;
    }
  }
}

/** Thẻ từ sự kiện workspace_offered; null nếu không mở được màn hình nào (view lạ, thiếu job). */
export function offerFromEvent(event: AgentEvent): WorkspaceTarget | null {
  if (!OFFERED_VIEWS.includes(event.view)) return null;
  const view = event.view as WorkspaceView;
  if (view === "database") return { view };
  if (!event.job_id) return null;
  const offer: WorkspaceTarget = { view, jobId: String(event.job_id) };
  if (event.dataset) offer.dataset = String(event.dataset);
  if (event.dataset_id) offer.datasetId = String(event.dataset_id);
  return offer;
}

/** Màn hình của một job đang có trên giao diện. */
export const jobTarget = (view: "workflow" | "explanation", job: JobView): WorkspaceTarget => ({
  view,
  jobId: job.jobId,
  dataset: job.dataset,
  datasetId: job.datasetId,
});

export const canExplain = (job: JobView): boolean =>
  job.status === "completed" && (job.config?.problem_type ?? job.problemType) !== "time_series";

/** Job của phiên chat chọn được cho một màn hình, mới nhất trước. */
export function jobsForView(jobs: Record<string, JobView>, view: "workflow" | "explanation"): JobView[] {
  return Object.values(jobs)
    .filter((job) => view === "workflow" || canExplain(job))
    .sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0));
}

export type LiveState = "live" | "polling" | "lost" | "done";

/** Dữ liệu job đang cập nhật bằng cách nào. `failed`: lần gọi API gần nhất lỗi. */
export function liveState(state: { terminal: boolean; mqttConnected: boolean; failed: boolean }): LiveState {
  if (state.terminal) return "done";
  if (state.mqttConnected) return "live";
  return state.failed ? "lost" : "polling";
}
