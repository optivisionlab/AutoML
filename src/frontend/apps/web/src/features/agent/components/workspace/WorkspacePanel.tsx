"use client";

import { Component, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, ArrowLeft, Plus, X } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";
import { isProblemType, type ActiveDataset, type ProblemType } from "../../hooks/useAgentSession";
import { isJobActive, type ConfigView, type JobStatus, type JobView } from "../../lib/eventAdapter";
import type { WorkspaceState, WorkspaceTab, WorkspaceTarget } from "../../lib/workspace";
import DatabaseView, { type FormGuard } from "./DatabaseView";
import DatasetView from "./DatasetView";
import ExplanationView from "./ExplanationView";
import StatePanel from "./StatePanel";
import WorkflowView from "./WorkflowView";
import WorkspaceMenu from "./WorkspaceMenu";
import WorkspaceTabs, { type TabBadge } from "./WorkspaceTabs";

/** Hẹp hơn mức này thì mọi bố cục hai cột bên trong xếp thành một cột (data-narrow, xem group/workspace). */
const NARROW_PX = 900;

interface Props {
  state: WorkspaceState;
  /** false: đang bị ẩn để xem chat trên màn hình nhỏ; các tab vẫn giữ. */
  visible: boolean;
  /** Số câu trả lời / kết quả / thẻ xác nhận mới kể từ lúc rời chat (màn hình nhỏ). */
  unread: number;
  jobs: Record<string, JobView>;
  activeDataset: ActiveDataset | null;
  datasetName?: string;
  latestConfig: ConfigView | null;
  busy: boolean;
  lockedReason: string | null;
  draftBusy: boolean;
  guard: FormGuard;
  focusNonce: number;
  onOpen: (target: WorkspaceTarget, opener?: HTMLElement | null) => void;
  /** Đưa focus vào tab đang chọn. */
  onFocusTab: () => void;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onCloseAll: () => void;
  onBackToChat: () => void;
  onEscape: () => void;
  onSend: (text: string) => void;
  onPrefill: (text: string) => void;
  onGuardChange: (guard: FormGuard) => void;
  onProblemTypeChange: (datasetId: string, type: ProblemType) => void;
  onPickDataset: (dataset: { id: string; name: string }, fromTab: string) => void;
}

/** Một màn hình hỏng thì chỉ tab đó báo lỗi, chat và tab khác không ảnh hưởng. */
class TabErrorBoundary extends Component<{ fallback: (reset: () => void) => ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback(() => this.setState({ failed: false })) : this.props.children;
  }
}

/** Vùng thao tác: hàng tab và nội dung tab đang chọn. Từ 1024px nằm cạnh chat; nhỏ hơn thì phủ toàn màn hình. */
export default function WorkspacePanel(props: Props) {
  const { state, visible, jobs, activeDataset, latestConfig, guard, onOpen, onClose } = props;
  const t = useTranslations("Agent.workspace");
  const uid = useId();
  const root = useRef<HTMLElement>(null);
  // null: chưa đo. Nội dung chờ số đo đầu tiên - lúc đó bề rộng đã là bề rộng cuối, sơ đồ chỉ tự canh một lần.
  const [narrow, setNarrow] = useState<boolean | null>(null);
  // Trạng thái job do tab Workflow tải được, cho job không thuộc phiên chat này.
  const [loadedStatus, setLoadedStatus] = useState<Record<string, JobStatus>>({});

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width } = entry.contentRect;
      if (width > 0) setNarrow(width < NARROW_PX);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const badge = (tab: WorkspaceTab): TabBadge => {
    if (tab.view !== "workflow" || !tab.jobId) return null;
    const job = jobs[tab.jobId];
    const status = job?.status ?? loadedStatus[tab.jobId];
    if (job ? isJobActive(job) : status === "running") return "running";
    return status === "failed" ? "failed" : null;
  };
  const onStatus = useCallback((jobId: string, status: JobStatus) => {
    setLoadedStatus((prev) => (prev[jobId] === status ? prev : { ...prev, [jobId]: status }));
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    // Sự kiện của dialog / menu (portal) cũng nổi lên đây theo cây React.
    if (!event.currentTarget.contains(target) || target.closest("input, textarea, select, [contenteditable=true]")) return;
    event.preventDefault();
    props.onEscape();
  };

  const content = (tab: WorkspaceTab) => {
    const job = tab.jobId ? jobs[tab.jobId] : undefined;
    const endedAs = job && ["completed", "failed", "cancelled"].includes(job.status) ? job.status : null;
    const other = (view: "workflow" | "explanation") => () => onOpen({ ...tab, view });
    switch (tab.view) {
      case "database":
        return (
          <DatabaseView
            lockedReason={props.lockedReason}
            onSend={props.onSend}
            onPrefill={props.onPrefill}
            onGuardChange={props.onGuardChange}
          />
        );
      case "workflow":
        return (
          <WorkflowTab jobId={tab.jobId!} endedAs={endedAs} onStatus={onStatus} onExplain={other("explanation")} onClose={() => onClose(tab.key)} />
        );
      case "explanation":
        return (
          <ExplanationView
            jobId={tab.jobId!}
            endedAs={endedAs}
            datasetName={tab.dataset ?? job?.dataset}
            draftBusy={props.draftBusy}
            onPrefill={props.onPrefill}
            onWorkflow={other("workflow")}
            onClose={() => onClose(tab.key)}
          />
        );
      case "dataset": {
        const inUse = activeDataset?.id === tab.datasetId;
        return (
          <DatasetTab
            dataset={inUse ? activeDataset! : { id: tab.datasetId!, name: tab.dataset }}
            inUse={inUse}
            config={latestConfig?.datasetId === tab.datasetId ? latestConfig : null}
            busy={props.busy}
            onProblemTypeChange={(type) => props.onProblemTypeChange(tab.datasetId!, type)}
            onPickDataset={(dataset) => props.onPickDataset(dataset, tab.key)}
          />
        );
      }
    }
  };

  return (
    <aside
      ref={root}
      aria-label={t("label")}
      data-narrow={narrow ? "" : undefined}
      onKeyDown={onKeyDown}
      className={cn(
        "group/workspace min-w-0 flex-col bg-automl-surface max-lg:fixed max-lg:inset-0 max-lg:z-40 lg:flex-1 lg:border-l lg:border-border/70",
        visible ? "flex" : "hidden",
      )}
    >
      <div className="flex shrink-0 items-center border-b border-border/70 px-2 pt-[env(safe-area-inset-top)] lg:hidden">
        <Button type="button" variant="ghost" onClick={props.onBackToChat} className="h-11 gap-1.5 rounded-lg px-2.5 text-sm">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t("backToChat")}
          {props.unread > 0 && (
            <span className="rounded-full bg-agent-primary px-1.5 py-0.5 text-[11px] font-semibold leading-none text-agent-primary-fg">
              <span aria-hidden>{props.unread > 9 ? "9+" : props.unread}</span>
              <span className="sr-only">{t("unread", { count: props.unread })}</span>
            </span>
          )}
        </Button>
      </div>
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border/70 px-2 max-lg:h-14">
        <WorkspaceTabs
          uid={uid}
          tabs={state.tabs}
          datasetOf={(tab) => tab.dataset ?? (tab.jobId ? jobs[tab.jobId]?.dataset : undefined)}
          active={state.active}
          badge={badge}
          isLocked={(tab) => tab.view === "database" && guard.saving}
          focusNonce={props.focusNonce}
          onSelect={props.onSelect}
          onClose={onClose}
          onEscape={props.onEscape}
        />
        <WorkspaceMenu
          jobs={jobs}
          dataset={activeDataset ? { id: activeDataset.id, name: props.datasetName } : null}
          onOpen={(target) => onOpen(target)}
          onPicked={props.onFocusTab}
        >
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t("add")} className="shrink-0 rounded-lg text-muted-foreground max-lg:h-11 max-lg:w-11">
            <Plus className="h-4 w-4" aria-hidden />
          </Button>
        </WorkspaceMenu>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={props.onCloseAll}
          disabled={guard.saving}
          aria-label={t("closeAll")}
          title={t("closeAll")}
          className="shrink-0 rounded-lg text-muted-foreground max-lg:h-11 max-lg:w-11"
        >
          <X className="h-4 w-4" aria-hidden />
        </Button>
      </div>

      {state.tabs.map((tab) => {
        const active = tab.key === state.active;
        // Workflow gỡ khi không nhìn thấy: không có gì để mất, và mỗi lần dựng giữ một kết nối MQTT.
        const mounted = narrow !== null && (tab.view !== "workflow" || (active && visible));
        return (
          <div
            key={tab.key}
            role="tabpanel"
            id={`${uid}-panel-${tab.key}`}
            aria-labelledby={`${uid}-tab-${tab.key}`}
            hidden={!active}
            className="min-h-0 flex-1 overflow-y-auto p-4 scrollbar-thin motion-safe:animate-[agent-fade_150ms_ease-out]"
          >
            {mounted && (
              <TabErrorBoundary
                fallback={(reset) => (
                  <StatePanel
                    icon={AlertCircle}
                    action={
                      <Button type="button" variant="outline" size="sm" onClick={reset} className="rounded-full max-lg:h-11">
                        {t("job.retry")}
                      </Button>
                    }
                  >
                    {t("crashed")}
                  </StatePanel>
                )}
              >
                {content(tab)}
              </TabErrorBoundary>
            )}
          </div>
        );
      })}
    </aside>
  );
}

function WorkflowTab({
  jobId,
  onStatus,
  ...rest
}: {
  jobId: string;
  endedAs: JobStatus | null;
  onStatus: (jobId: string, status: JobStatus) => void;
  onExplain: () => void;
  onClose: () => void;
}) {
  const report = useCallback((status: JobStatus) => onStatus(jobId, status), [jobId, onStatus]);
  return <WorkflowView jobId={jobId} onStatus={report} {...rest} />;
}

/** Dataset không phải cái đang dùng thì loại bài toán chỉ đổi trong tab này. */
function DatasetTab({
  dataset,
  onProblemTypeChange,
  ...rest
}: {
  dataset: ActiveDataset;
  inUse: boolean;
  config: ConfigView | null;
  busy: boolean;
  onProblemTypeChange: (type: ProblemType) => void;
  onPickDataset: (dataset: { id: string; name: string }) => void;
}) {
  const [picked, setPicked] = useState<ProblemType>();
  const problemType = picked ?? (isProblemType(dataset.problemType) ? dataset.problemType : undefined);
  return (
    <DatasetView
      dataset={{ ...dataset, problemType }}
      onProblemTypeChange={(type) => {
        setPicked(type);
        onProblemTypeChange(type);
      }}
      {...rest}
    />
  );
}
