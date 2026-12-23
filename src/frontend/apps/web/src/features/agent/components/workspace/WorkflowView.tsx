"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AlertCircle, CheckCircle2, Radio, RefreshCw, WifiOff } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import ProgressMap from "@/features/training/components/progress-map/ProgressMap";
import { useJobPipeline } from "@/features/training/hooks/useJobPipeline";
import {
  buildProgressMapFromPipeline,
  isJobCancelled,
  isJobCompleted,
  isJobFailed,
  isJobTerminal,
  type GraphViewMode,
} from "@/features/training/utils/pipelineGraphBuilder";
import type { JobStatus } from "../../lib/eventAdapter";
import { formatTime } from "../../lib/format";
import { liveState } from "../../lib/workspace";
import { JobStatusBadge } from "../TrainingJobCard";
import JobLoadState from "./JobLoadState";

interface Props {
  jobId: string;
  /** Trạng thái kết thúc mà kênh sự kiện của phiên chat báo; null khi job chưa xong hoặc không thuộc phiên. */
  endedAs: JobStatus | null;
  onStatus: (status: JobStatus) => void;
  onExplain: () => void;
  onClose: () => void;
}

/** Sơ đồ pipeline của một job. Chỉ dựng khi tab đang hiện: mỗi lần dựng là một kết nối MQTT. */
export default function WorkflowView({ jobId, endedAs, onStatus, onExplain, onClose }: Props) {
  const t = useTranslations("Agent.workspace.job");
  const locale = useLocale();
  const [mode, setMode] = useState<GraphViewMode>("detailed");
  const { jobDetail, activePipeline, mqttStatus, polling, isFetching, isError, permanentError, error, refetch, fulfilledTimeStamp } =
    useJobPipeline(jobId, { fresh: true, ended: endedAs !== null });

  const map = useMemo(
    () => (activePipeline ? buildProgressMapFromPipeline(activePipeline, { mode }) : undefined),
    [activePipeline, mode],
  );

  const reported = activePipeline?.status ?? jobDetail?.status ?? null;
  // Job bị huỷ khi worker đã chết thì pipeline đứng mãi ở "running": nguồn nào báo kết thúc cũng tính.
  const raw = isJobTerminal(reported) ? reported : (endedAs ?? reported);
  const completed = isJobCompleted(raw);
  const status: JobStatus = completed
    ? "completed"
    : isJobFailed(raw)
      ? "failed"
      : isJobCancelled(raw)
        ? "cancelled"
        : "running";
  const loaded = Boolean(jobDetail);
  useEffect(() => {
    if (loaded) onStatus(status);
  }, [loaded, status, onStatus]);

  if (!map || permanentError) {
    return (
      <JobLoadState
        error={isError ? error : null}
        permanentError={permanentError}
        isFetching={isFetching}
        onRetry={refetch}
        onClose={onClose}
      />
    );
  }

  const live = liveState({ terminal: isJobTerminal(raw), mqttConnected: mqttStatus === "connected" && !polling, failed: isError });
  const problemType = activePipeline?.model_selection?.params?.problem_type ?? jobDetail?.config?.problem_type;
  const reason =
    status === "failed" || status === "cancelled"
      ? activePipeline?.error || jobDetail?.infor || t("noReason")
      : null;

  return (
    <div className="space-y-3">
      <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {live === "done" ? (
          <JobStatusBadge status={status} />
        ) : live === "live" ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-agent-success">
            <Radio className="h-3.5 w-3.5" aria-hidden /> {t("live")}
          </span>
        ) : live === "polling" ? (
          <span className="inline-flex items-center gap-1.5 font-medium">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> {t("polling")}
          </span>
        ) : (
          <>
            <span className="inline-flex items-center gap-1.5 font-medium text-agent-warning">
              <WifiOff className="h-3.5 w-3.5" aria-hidden /> {t("lost", { time: formatTime(fulfilledTimeStamp, locale) })}
            </span>
            <Button type="button" variant="outline" size="sm" onClick={refetch} disabled={isFetching} className="h-7 rounded-full px-3 text-xs max-lg:h-11">
              {t("retry")}
            </Button>
          </>
        )}
      </div>

      {reason && (
        <p role="alert" className="flex items-start gap-2 break-words rounded-xl border border-agent-error/25 bg-agent-error-soft px-3 py-2 text-xs text-agent-error">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{reason}</span>
        </p>
      )}
      {completed && problemType !== "time_series" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-agent-success/25 bg-agent-success-soft px-3 py-2 text-xs text-agent-success">
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden /> {t("finished")}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={onExplain} className="h-7 rounded-full bg-background px-3 text-xs text-foreground max-lg:h-11">
            {t("viewExplanation")}
          </Button>
        </div>
      )}

      <ProgressMap pipeline={map} viewMode={mode} onViewModeChange={setMode} />
    </div>
  );
}
