"use client";

import { useEffect, useMemo, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Copy,
  ExternalLink,
  HelpCircle,
  Loader2,
  PanelRight,
  Power,
  RefreshCw,
  Send,
  Trophy,
  XCircle,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/shared/components/ui/alert-dialog";
import { Button } from "@/shared/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { useLazyGetJobsQuery } from "@/core/api/jobApi";
import { useActivateModelMutation } from "@/core/api/inferenceApi";
import { cn } from "@/shared/lib/utils";
import { isJobActive, metricDirection, type JobStatus, type JobView, type LeaderboardRow } from "../lib/eventAdapter";
import { formatDuration, formatScore, formatTime, shortId } from "../lib/format";
import { card } from "../lib/ui";
import InferenceForm from "./InferenceForm";
import { useApiErrorText } from "./useApiErrorText";

const STATUS: Record<JobStatus, { icon: typeof Loader2; tone: string }> = {
  submitted: { icon: Send, tone: "border-agent-info/25 bg-agent-info-soft text-agent-info" },
  running: { icon: Loader2, tone: "border-agent-primary/25 bg-agent-primary-soft text-agent-primary-strong" },
  completed: { icon: CheckCircle2, tone: "border-agent-success/25 bg-agent-success-soft text-agent-success" },
  failed: { icon: XCircle, tone: "border-agent-error/25 bg-agent-error-soft text-agent-error" },
  cancelled: { icon: Ban, tone: "border-border/70 bg-muted text-muted-foreground" },
  unknown: { icon: HelpCircle, tone: "border-agent-warning/25 bg-agent-warning-soft text-agent-warning" },
};

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const t = useTranslations("Agent.job.status");
  const { icon: Icon, tone } = STATUS[status];
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold", tone)}>
      <Icon className={cn("h-3 w-3", status === "running" && "animate-spin motion-reduce:animate-none")} aria-hidden />
      {t(status)}
    </span>
  );
}

/** Đồng hồ cho "đã chạy bao lâu" - tính từ lúc gửi job, không phải % tiến độ. */
function useNow(active: boolean, interval = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), interval);
    return () => window.clearInterval(timer);
  }, [active, interval]);
  return now;
}

function CopyId({ id }: { id: string }) {
  const t = useTranslations("Agent.job");
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          // Trình duyệt chặn clipboard.
        }
      }}
      aria-label={t("copyId", { id })}
      title={id}
      className="agent-focus inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      #{shortId(id)}
      {copied ? <Check className="h-3 w-3 text-agent-success" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
    </button>
  );
}

type SortKey = "rank" | "model" | "score";

function Leaderboard({ job }: { job: JobView }) {
  const t = useTranslations("Agent.job");
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: "rank", asc: true });
  const rows = useMemo(() => {
    const ranked = (job.leaderboard ?? []).map((row, i) => ({ ...row, rank: i + 1 }));
    const dir = sort.asc ? 1 : -1;
    return [...ranked].sort((a, b) => {
      if (sort.key === "model") return a.model.localeCompare(b.model) * dir;
      if (sort.key === "score") {
        const x = a.score ?? -Infinity;
        const y = b.score ?? -Infinity;
        return (x === y ? 0 : x < y ? -1 : 1) * dir;
      }
      return (a.rank - b.rank) * dir;
    });
  }, [job.leaderboard, sort]);

  if (!rows.length) return null;
  const direction = metricDirection(job.metric);

  const header = (key: SortKey, label: string, align = "text-left") => {
    const activeSort = sort.key === key;
    const Icon = !activeSort ? ArrowUpDown : sort.asc ? ArrowUp : ArrowDown;
    return (
      <th scope="col" aria-sort={activeSort ? (sort.asc ? "ascending" : "descending") : "none"} className={cn("px-3 py-2 text-xs font-semibold", align)}>
        <button
          type="button"
          onClick={() => setSort((prev) => ({ key, asc: prev.key === key ? !prev.asc : true }))}
          aria-label={t("sortBy", { column: label })}
          className="agent-focus inline-flex items-center gap-1 rounded"
        >
          {label}
          <Icon className="h-3 w-3 opacity-60" aria-hidden />
        </button>
      </th>
    );
  };

  return (
    <div className="mt-3 overflow-x-auto rounded-xl border border-border/80">
      <table className="w-full text-[12.5px]">
        <caption className="sr-only">{t("leaderboardCaption", { metric: job.metric ?? "" })}</caption>
        <thead className="bg-muted/60 text-muted-foreground">
          <tr>
            {header("rank", t("rank"))}
            {header("model", t("model"))}
            {header("score", job.metric ?? "score", "text-right")}
          </tr>
        </thead>
        <tbody>
          {rows.map((row: LeaderboardRow & { rank: number }) => (
            <tr key={`${row.model}-${row.rank}`} className="border-t border-border/60 hover:bg-muted/30">
              <td className="px-3 py-1.5 tabular-nums text-muted-foreground">{row.rank}</td>
              <td className={cn("px-3 py-1.5 text-foreground", row.model === job.bestModel && "font-semibold")}>
                {row.model}
              </td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums text-foreground">
                {formatScore(row.score)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {direction && (
        <p className="border-t border-border/60 bg-muted/25 px-3 py-1.5 text-[11px] text-muted-foreground">
          {direction === "lower" ? t("lowerBetter") : t("higherBetter")}
        </p>
      )}
    </div>
  );
}

function Results({ job }: { job: JobView }) {
  const t = useTranslations("Agent.job");
  const direction = metricDirection(job.metric);
  const DirectionIcon = direction === "lower" ? ArrowDown : ArrowUp;
  const verification = job.verification;
  const otherScores = Object.entries(job.bestScores ?? {}).filter(
    ([k]) => k.toLowerCase() !== job.metric?.toLowerCase(),
  );

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-agent-success/25 bg-agent-success-soft/80 px-3 py-2.5 text-agent-success">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-agent-success/15">
          <Trophy className="h-4 w-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider opacity-80">{t("best")}</p>
          <p className="truncate text-sm font-bold">{job.bestModel ?? "—"}</p>
        </div>
        <div className="text-right">
          <p className="flex items-center justify-end gap-1 text-[10.5px] font-semibold uppercase tracking-wider opacity-80">
            {job.metric}
            {direction && (
              <DirectionIcon className="h-3 w-3" aria-label={direction === "lower" ? t("lowerBetter") : t("higherBetter")} />
            )}
          </p>
          <p className="font-mono text-base font-bold tabular-nums">{formatScore(job.bestScore)}</p>
        </div>
      </div>

      {otherScores.length > 0 && (
        <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {otherScores.map(([metric, score]) => (
            <div key={metric} className="flex gap-1">
              <dt className="text-muted-foreground">{metric}</dt>
              <dd className="font-mono tabular-nums text-foreground">{formatScore(score)}</dd>
            </div>
          ))}
        </dl>
      )}

      {verification && verification.checks.length > 0 && (
        <div
          className={cn(
            "mt-2 rounded-xl border px-3 py-2 text-xs",
            verification.passed
              ? "border-agent-success/25 bg-agent-success-soft text-agent-success"
              : "border-agent-warning/25 bg-agent-warning-soft text-agent-warning",
          )}
        >
          <p className="font-semibold">
            {verification.passed === true
              ? t("passed")
              : verification.passed === false
                ? t("notPassed")
                : t("verificationIncomplete")}
          </p>
          {job.scoreSource !== undefined && job.scoreSource !== "holdout" && (
            <p className="mt-0.5">{job.scoreSource === "cv" ? t("cvScore") : t("unknownScore")}</p>
          )}
          <ul className="mt-0.5 space-y-0.5">
            {verification.checks.map((c, i) => (
              <li key={i}>
                {t("checkLine", {
                  metric: c.metric,
                  op: c.op,
                  value: String(c.value),
                  score: c.score === null ? t("noScore") : formatScore(c.score),
                })}
              </li>
            ))}
          </ul>
        </div>
      )}

      <Leaderboard job={job} />
      {typeof job.modelsScored === "number" && (
        <p className="mt-1.5 text-[11px] text-muted-foreground">{t("modelsScored", { count: job.modelsScored })}</p>
      )}
    </div>
  );
}

interface Props {
  job: JobView;
  variant?: "compact" | "full";
  busy?: boolean;
  onAsk?: (text: string) => void;
  onRefreshed?: (jobId: string, raw: Record<string, any>) => void;
  onActivated?: (jobId: string) => void;
  onDeactivated?: (jobId: string) => void;
  onSetAutoActivate?: (jobId: string, enabled: boolean) => Promise<boolean>;
  /** Mở workflow của job ở vùng thao tác. */
  onOpenDetails?: (event: MouseEvent<HTMLElement>) => void;
  /** Mở phần giải thích mô hình; không có (vd chuỗi thời gian) thì nút hỏi agent bằng lời. */
  onExplain?: (event: MouseEvent<HTMLElement>) => void;
}

const REFRESH_MAX_PAGES = 3;

export default function TrainingJobCard({
  job,
  variant = "full",
  busy = false,
  onAsk,
  onRefreshed,
  onActivated,
  onDeactivated,
  onSetAutoActivate,
  onOpenDetails,
  onExplain,
}: Props) {
  const t = useTranslations("Agent.job");
  const tDuration = useTranslations("Agent.duration");
  const locale = useLocale();
  const errorText = useApiErrorText();
  const [fetchJobs, jobsQuery] = useLazyGetJobsQuery();
  const [activateModel, activation] = useActivateModelMutation();
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [activationError, setActivationError] = useState<string | null>(null);
  const [confirmActivate, setConfirmActivate] = useState(false);
  const [showPredict, setShowPredict] = useState(false);
  const isActivated = Boolean(job.activated);
  const [cancellingAuto, setCancellingAuto] = useState(false);
  const [autoCancelFailed, setAutoCancelFailed] = useState(false);

  const cancelAutoActivate = async () => {
    if (!onSetAutoActivate) return;
    setCancellingAuto(true);
    setAutoCancelFailed(false);
    const ok = await onSetAutoActivate(job.jobId, false);
    setCancellingAuto(false);
    setAutoCancelFailed(!ok);
  };

  const active = isJobActive(job);
  const now = useNow(active);
  const runningFor = job.submittedAt ? (now - job.submittedAt) / 1000 : null;
  const full = variant === "full";

  const refresh = async () => {
    setRefreshError(null);
    try {
      for (let page = 1; page <= REFRESH_MAX_PAGES; page++) {
        const res = await fetchJobs({ current_page: page, page_size: 100, sort_time: "desc" }).unwrap();
        const list = ((res as unknown as { data?: Record<string, any>[] })?.data ?? []) as Record<string, any>[];
        const found = list.find((item) => item._id === job.jobId || item.id === job.jobId);
        if (found) {
          onRefreshed?.(job.jobId, found);
          return;
        }
        if (list.length < 100) break;
      }
      setRefreshError(t("notFound"));
    } catch (error) {
      setRefreshError(t("refreshFailed", { detail: errorText(error) }));
    }
  };

  const activate = async () => {
    setActivationError(null);
    try {
      await activateModel({ jobId: job.jobId, activate: 1 }).unwrap();
      onActivated?.(job.jobId);
      setShowPredict(true);
    } catch (error) {
      setActivationError(errorText(error));
    }
  };

  return (
    <section
      className={cn(card, "p-3.5", job.status === "failed" && "border-agent-error/35")}
      aria-label={t("label", { id: shortId(job.jobId) })}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1 text-[13px] font-semibold text-foreground">
          {t("title")} <CopyId id={job.jobId} />
        </p>
        <div className="flex items-center gap-1">
          <JobStatusBadge status={job.status} />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={refresh}
                disabled={jobsQuery.isFetching}
                aria-label={jobsQuery.isFetching ? t("refreshing") : t("refresh")}
                className="rounded-lg text-muted-foreground hover:text-foreground"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", jobsQuery.isFetching && "animate-spin motion-reduce:animate-none")} aria-hidden />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t("refresh")}</TooltipContent>
          </Tooltip>
        </div>
      </header>

      <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {job.dataset && (
          <div className="flex gap-1">
            <dt className="opacity-80">{t("dataset")}</dt>
            <dd className="font-medium text-foreground">{job.dataset}</dd>
          </div>
        )}
        {job.metric && (
          <div className="flex gap-1">
            <dt className="opacity-80">{t("metric")}</dt>
            <dd className="font-medium text-foreground">{job.metric}</dd>
          </div>
        )}
        {job.configId && full && (
          <div className="flex gap-1">
            <dt className="opacity-80">{t("configId")}</dt>
            <dd className="font-mono text-foreground">{job.configId}</dd>
          </div>
        )}
        {job.submittedAt && (
          <div className="flex gap-1">
            <dt className="opacity-80">{t("submittedAt")}</dt>
            <dd className="tabular-nums">{formatTime(job.submittedAt, locale)}</dd>
          </div>
        )}
        {job.finishedAt && (
          <div className="flex gap-1">
            <dt className="opacity-80">{t("finishedAt")}</dt>
            <dd className="tabular-nums">{formatTime(job.finishedAt, locale)}</dd>
          </div>
        )}
        {active && runningFor !== null && (
          <div className="flex items-center gap-1 text-agent-primary-strong">
            <Clock3 className="h-3 w-3" aria-hidden />
            <dt className="sr-only">{t("status.running")}</dt>
            <dd className="tabular-nums">{t("runningFor", { duration: formatDuration(runningFor, tDuration) })}</dd>
          </div>
        )}
        <div className="flex gap-1">
          <dt className="opacity-80">{t("updatedAt")}</dt>
          <dd className="tabular-nums">
            {formatTime(job.lastUpdated, locale)}
            {job.source && <span className="opacity-75"> ({job.source === "api" ? t("sourceApi") : t("sourceStream")})</span>}
          </dd>
        </div>
      </dl>

      {active && (
        <div className="mt-2.5">
          <div className="h-1.5 overflow-hidden rounded-full bg-agent-primary-soft" role="progressbar" aria-label={t("indeterminate")}>
            <div className="h-full w-1/3 animate-[agent-indeterminate_1.6s_ease-in-out_infinite] rounded-full bg-agent-primary motion-reduce:animate-none" />
          </div>
          {full && !job.untracked && <p className="mt-1.5 text-[11px] text-muted-foreground">{t("background")}</p>}
        </div>
      )}

      {(active || (job.status === "completed" && !isActivated)) && job.autoActivate && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-agent-primary/20 bg-agent-primary-soft/75 px-3 py-2 text-xs text-agent-primary-strong">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Power className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {job.autoActivateConstraints === undefined
              ? t("autoActivatePending")
              : job.autoActivateConstraints.length > 0
                ? t("autoActivatePendingIf", {
                    conditions: job.autoActivateConstraints.map((c) => `${c.metric} ${c.op} ${c.value}`).join(", "),
                  })
                : t("autoActivatePendingAlways")}
          </span>
          {onSetAutoActivate && (
            <button
              type="button"
              onClick={cancelAutoActivate}
              disabled={cancellingAuto}
              className="agent-focus shrink-0 rounded font-semibold underline-offset-2 hover:underline disabled:opacity-50"
            >
              {t("cancelAutoActivate")}
            </button>
          )}
        </div>
      )}
      {active && !job.autoActivate && job.autoActivateCancelled && (
        <p className="mt-2 text-[11px] text-muted-foreground">{t("autoActivateCancelled")}</p>
      )}
      {autoCancelFailed && job.autoActivate && (
        <p role="alert" className="mt-1 text-xs text-agent-error">{t("cancelAutoActivateFailed")}</p>
      )}
      {job.autoActivateSkipped && !job.autoActivate && !isActivated && (
        <p className="mt-2 break-words rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
          {t("autoActivateSkipped")}
        </p>
      )}

      {active && job.untracked && (
        <p className="mt-2 break-words rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
          {t("untracked")}
        </p>
      )}

      {job.warning && (
        <p className="mt-2 flex items-start gap-1.5 rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /> {job.warning}
        </p>
      )}

      {(job.status === "failed" || job.status === "cancelled" || job.status === "unknown") && (
        <p className="mt-2 break-words rounded-xl border border-agent-error/25 bg-agent-error-soft px-3 py-2 text-xs text-agent-error">
          {job.lost ? t("trackingLost") : job.error ?? t("noReason")}
        </p>
      )}

      {job.activation && (!job.activation.ok || isActivated) && (
        <p
          className={cn(
            "mt-2 break-words rounded-xl border px-3 py-2 text-xs",
            job.activation.ok
              ? "border-agent-success/25 bg-agent-success-soft text-agent-success"
              : "border-agent-warning/25 bg-agent-warning-soft text-agent-warning",
          )}
        >
          {job.activation.ok
            ? t("autoActivated")
            : t("autoActivateFailed", { detail: job.activation.error ?? t("noReason") })}
        </p>
      )}

      {refreshError && <p role="alert" className="mt-2 text-xs text-agent-error">{refreshError}</p>}

      {full && job.status === "completed" && <Results job={job} />}

      <div className="mt-3 flex flex-wrap gap-1.5">
        {full && job.status === "completed" && (
          <>
            {isActivated ? (
              <span className="inline-flex h-7 items-center gap-1 rounded-full border border-agent-success/25 bg-agent-success-soft px-3 text-xs font-semibold text-agent-success">
                <Power className="h-3.5 w-3.5" aria-hidden /> {t("activated")}
              </span>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => setConfirmActivate(true)}
                disabled={activation.isLoading}
                className="h-7 rounded-full bg-agent-primary px-3 text-xs font-semibold text-agent-primary-fg hover:bg-agent-primary/90"
              >
                {activation.isLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <Power className="h-3.5 w-3.5" aria-hidden />
                )}
                {activation.isLoading ? t("activating") : t("activate")}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setShowPredict((v) => !v)}
              aria-expanded={showPredict}
              className="h-7 rounded-full px-3 text-xs"
            >
              <PredictLabel />
              <ChevronDown className={cn("h-3.5 w-3.5 transition-transform duration-200", showPredict && "rotate-180")} aria-hidden />
            </Button>
          </>
        )}
        {onOpenDetails && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onOpenDetails}
            className="h-7 rounded-full px-3 text-xs max-lg:h-11"
          >
            <PanelRight className="h-3.5 w-3.5" aria-hidden /> {t("details")}
          </Button>
        )}
        {full && job.status === "completed" && onExplain && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onExplain}
            className="h-7 rounded-full px-3 text-xs max-lg:h-11"
          >
            {t("explain")}
          </Button>
        )}
        {full && onAsk && (job.lost || job.untracked || job.status === "unknown") && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onAsk(t("watchPrompt", { id: job.jobId }))}
            disabled={busy}
            className="h-7 rounded-full px-3 text-xs"
          >
            {t("askWatch")}
          </Button>
        )}
        {full && !active && !job.lost && job.status !== "unknown" && onAsk && !(job.status === "completed" && onExplain) && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              onAsk(
                job.status === "completed"
                  ? t("explainPrompt", { id: job.jobId })
                  : t("whyFailedPrompt", { id: job.jobId }),
              )
            }
            disabled={busy}
            className="h-7 rounded-full px-3 text-xs"
          >
            {job.status === "completed" ? t("explain") : t("whyFailed")}
          </Button>
        )}
        {full && job.status === "completed" && (
          <Button asChild variant="outline" size="sm" className="h-7 rounded-full px-3 text-xs">
            <Link href={`/implement-project/${job.jobId}`}>
              {t("deployPage")} <ExternalLink className="h-3 w-3" aria-hidden />
            </Link>
          </Button>
        )}
      </div>

      {activationError && <p role="alert" className="mt-2 text-xs text-agent-error">{activationError}</p>}

      {full && job.status === "completed" && showPredict && (
        <div className="mt-3 rounded-xl border border-border/80 bg-muted/20 p-3">
          <InferenceForm
            jobId={job.jobId}
            activated={isActivated}
            onInactive={() => onDeactivated?.(job.jobId)}
            problemType={job.config?.problem_type ?? job.problemType}
            datasetId={job.datasetId}
          />
        </div>
      )}

      <AlertDialog open={confirmActivate} onOpenChange={setConfirmActivate}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("activateConfirmTitle", { id: shortId(job.jobId) })}</AlertDialogTitle>
            <AlertDialogDescription>{t("activateConfirmDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={activate}>{t("confirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function PredictLabel() {
  const t = useTranslations("Agent.predict");
  return <>{t("title")}</>;
}
