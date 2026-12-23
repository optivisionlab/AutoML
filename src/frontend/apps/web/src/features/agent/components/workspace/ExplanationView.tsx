"use client";

import { useTranslations } from "next-intl";
import { Lightbulb } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { ModelExplanationSection } from "@/features/training/components/explain/ModelExplanationSection";
import { useJobPipeline } from "@/features/training/hooks/useJobPipeline";
import { isJobCompleted, isJobTerminal } from "@/features/training/utils/pipelineGraphBuilder";
import type { JobStatus } from "../../lib/eventAdapter";
import { shortId } from "../../lib/format";
import JobLoadState from "./JobLoadState";
import StatePanel from "./StatePanel";

interface Props {
  jobId: string;
  endedAs: JobStatus | null;
  datasetName?: string;
  /** Ô nhập đang có chữ: không ghi đè, nên khoá nút "Huấn luyện lại". */
  draftBusy: boolean;
  onPrefill: (text: string) => void;
  onWorkflow: () => void;
  onClose: () => void;
}

// Tham chiếu cố định: ModelExplanationSection dựng lại form mỗi khi danh sách cột đổi tham chiếu.
const NO_COLUMNS: string[] = [];

export default function ExplanationView({ jobId, endedAs, datasetName, draftBusy, onPrefill, onWorkflow, onClose }: Props) {
  const t = useTranslations("Agent.workspace.explanation");
  const { jobDetail, activePipeline, isFetching, isError, permanentError, error, refetch } = useJobPipeline(jobId, {
    realtime: false,
    fresh: true,
    ended: endedAs === "completed",
  });

  if (!jobDetail || permanentError) {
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

  const reported = activePipeline?.status ?? jobDetail.status;
  // Hoàn tất thì chờ pipeline ghi xong bước giải thích; lỗi / huỷ thì không còn gì để chờ.
  const status = !isJobTerminal(reported) && endedAs && endedAs !== "completed" ? endedAs : reported;
  const node = activePipeline?.explain;
  const problemType = activePipeline?.model_selection?.params?.problem_type ?? jobDetail.config?.problem_type;
  const datasetId = (activePipeline?.read_dataset?.params?.id_data as string | null | undefined) || jobDetail.data?.id || null;

  const workflow = (
    <Button type="button" variant="outline" size="sm" onClick={onWorkflow} className="rounded-full max-lg:h-11">
      {t("viewWorkflow")}
    </Button>
  );
  const retrain = (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={draftBusy}
        onClick={() => onPrefill(t("retrainPrompt", { name: datasetName || jobDetail.data?.name || datasetId || "", id: shortId(jobId) }))}
        className="rounded-full max-lg:h-11"
      >
        {t("retrain")}
      </Button>
      {draftBusy && <p className="text-xs text-muted-foreground">{t("draftBusy")}</p>}
    </>
  );

  if (problemType === "time_series") return <StatePanel icon={Lightbulb} action={workflow}>{t("timeSeries")}</StatePanel>;
  if (!isJobTerminal(status)) {
    return (
      <StatePanel
        icon={Lightbulb}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            {workflow}
            <Button type="button" variant="outline" size="sm" onClick={refetch} disabled={isFetching} className="rounded-full max-lg:h-11">
              {t("refresh")}
            </Button>
          </div>
        }
      >
        {t("running")}
      </StatePanel>
    );
  }
  if (!isJobCompleted(status)) return <StatePanel icon={Lightbulb} action={workflow}>{t("jobFailed")}</StatePanel>;
  // Job cũ: backend dựng lại pipeline với bước giải thích "skipped".
  if (!node || node.status === "skipped") return <StatePanel icon={Lightbulb} action={retrain}>{t("tooOld")}</StatePanel>;
  if (!isJobCompleted(node.status)) {
    return (
      <StatePanel icon={Lightbulb} action={retrain}>
        {node.error ? t("stepFailed", { detail: node.error }) : t("stepFailedNoDetail")}
      </StatePanel>
    );
  }

  return (
    <ModelExplanationSection
      jobId={jobId}
      datasetId={datasetId}
      explainNode={node}
      featureNames={activePipeline?.preprocessing?.params?.list_feature ?? jobDetail.config?.list_feature ?? NO_COLUMNS}
      targetName={activePipeline?.preprocessing?.params?.target ?? jobDetail.config?.target}
      allowMock={false}
    />
  );
}
