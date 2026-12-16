"use client";

import Image from "next/image";
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { brandAssets } from "@automl/assets/brand";
import { AlertCircle, AlertTriangle, ArrowUpRight, Check, Copy, FileSpreadsheet, RotateCcw } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { isProblemType, type AgentError, type ChatItem } from "../hooks/useAgentSession";
import { formatSize } from "../lib/agentApi";
import type { JobView, TurnTrace } from "../lib/eventAdapter";
import { formatTime } from "../lib/format";
import { card, pillButton } from "../lib/ui";
import AgentActivityTimeline from "./AgentActivityTimeline";
import AgentMarkdown from "./AgentMarkdown";
import ConfigSummaryCard from "./ConfigSummaryCard";
import TrainingJobCard from "./TrainingJobCard";

export interface JobActions {
  busy: boolean;
  onSend: (text: string) => void;
  onRefreshed: (jobId: string, raw: Record<string, any>) => void;
  onActivated: (jobId: string) => void;
  /** Backend báo model đã bị tắt (403 khi dự đoán): cập nhật mọi thẻ của job. */
  onDeactivated: (jobId: string) => void;
  /** Bật/tắt tự kích hoạt khi job đang chạy xong. */
  onSetAutoActivate: (jobId: string, enabled: boolean) => Promise<boolean>;
  onOpenDetails: () => void;
  /** Dataset đang dùng (tab Dataset của panel hiện nó): thẻ tải lên của dataset này có nút mở tab đó. */
  activeDatasetId: string | null;
  onOpenDataset: () => void;
}

export function AgentAvatar() {
  return (
    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white p-1 shadow-xs ring-1 ring-slate-200/80 dark:bg-white/10 dark:ring-white/15" aria-hidden>
      <Image src={brandAssets.logoNoText} alt="HAutoML" width={22} height={22} className="h-5 w-5 object-contain" />
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const t = useTranslations("Agent.thread");
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          // Trình duyệt chặn clipboard.
        }
      }}
      className="agent-focus inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-automl-surface-muted"
    >
      {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
      {copied ? t("copied") : t("copy")}
    </button>
  );
}

/** Thẻ cấu hình + job mà lượt chat này tạo ra - lấy từ sự kiện, không từ chữ. */
export function TraceArtifacts({ trace, jobs, actions }: { trace: TurnTrace; jobs: Record<string, JobView>; actions: JobActions }) {
  if (!trace.configs.length && !trace.jobIds.length) return null;
  return (
    <div className="space-y-2.5">
      {trace.configs.map((view, i) => (
        <ConfigSummaryCard key={i} view={view} />
      ))}
      {trace.jobIds.map((jobId) =>
        jobs[jobId] ? (
          <TrainingJobCard
            key={jobId}
            job={jobs[jobId]}
            variant="compact"
            onRefreshed={actions.onRefreshed}
            onSetAutoActivate={actions.onSetAutoActivate}
            onOpenDetails={actions.onOpenDetails}
          />
        ) : null,
      )}
    </div>
  );
}

function useErrorText() {
  const t = useTranslations("Agent.errors");
  return (error: AgentError) =>
    error.code === "server" ? (error.detail ? t("server", { detail: error.detail }) : t("serverNoDetail")) : t(error.code);
}

export default function ChatMessage({ item, jobs, actions }: { item: ChatItem; jobs: Record<string, JobView>; actions: JobActions }) {
  const t = useTranslations("Agent.thread");
  const tNotice = useTranslations("Agent.notice");
  const tUpload = useTranslations("Agent.upload");
  const tTypes = useTranslations("Agent.problemTypes");
  const locale = useLocale();
  const errorText = useErrorText();
  const { busy, onSend } = actions;

  switch (item.kind) {
    case "user":
      return (
        <div className="flex flex-col items-end gap-1">
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-agent-primary px-4 py-2.5 text-[14.5px] text-agent-primary-fg shadow-sm">
            <span className="sr-only">{t("you")}: </span>
            {item.text}
          </div>
          <span className="text-[11px] text-automl-muted">{formatTime(item.at, locale)}</span>
        </div>
      );

    case "agent":
      return (
        <article className="flex gap-3">
          <AgentAvatar />
          <div className="min-w-0 flex-1 space-y-2.5">
            <p className="text-xs font-semibold text-automl-muted-strong">{t("agentName")}</p>
            <AgentActivityTimeline trace={item.trace} />
            <AgentMarkdown text={item.text} />
            <TraceArtifacts trace={item.trace} jobs={jobs} actions={actions} />
            <div className="flex items-center gap-2 text-[11px] text-automl-muted">
              <span>{formatTime(item.at, locale)}</span>
              <CopyButton text={item.text} />
            </div>
          </div>
        </article>
      );

    case "upload":
      // Phía người dùng (bên phải): thẻ "Đã thêm file" + hai gợi ý bước tiếp theo.
      return (
        <div className="flex flex-col items-end gap-2">
          <section
            aria-label={tUpload("title")}
            className="w-full max-w-[420px] overflow-hidden rounded-2xl border border-agent-primary/30 bg-automl-surface shadow-sm"
          >
            <div className="flex items-start gap-2.5 bg-gradient-to-b from-agent-primary-soft to-automl-surface px-3.5 pb-2.5 pt-3">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-agent-primary/15 text-agent-primary-strong">
                <Check className="h-3.5 w-3.5" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-agent-primary-strong">{tUpload("title")}</p>
                <p className="truncate text-xs text-automl-muted-strong">{tUpload("savedAs", { name: item.dataset.name })}</p>
              </div>
              {actions.activeDatasetId === item.dataset.id && (
                <button
                  type="button"
                  onClick={actions.onOpenDataset}
                  aria-label={tUpload("open")}
                  title={tUpload("open")}
                  className="agent-focus -mr-1 -mt-0.5 rounded-md p-1 text-agent-primary-strong transition-colors hover:bg-agent-primary/10"
                >
                  <ArrowUpRight className="h-4 w-4" aria-hidden />
                </button>
              )}
            </div>
            <div className="border-t border-agent-primary/15 p-3">
              <div className="flex items-center gap-3 rounded-xl border border-automl-line px-3 py-2.5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-agent-primary-soft text-agent-primary-strong">
                  <FileSpreadsheet className="h-5 w-5" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="truncate text-sm text-automl-ink" title={item.dataset.filename}>
                    {item.dataset.filename}
                  </p>
                  <p className="truncate text-xs text-automl-muted">
                    {formatSize(item.dataset.size_bytes)} · {tTypes(isProblemType(item.dataset.type) ? item.dataset.type : "classification")}
                  </p>
                </div>
              </div>
            </div>
          </section>
          <div className="flex flex-wrap justify-end gap-2">
            {(["analyze", "train"] as const).map((action) => (
              <button
                key={action}
                type="button"
                onClick={() => onSend(tUpload(`${action}Prompt`, { name: item.dataset.name }))}
                disabled={busy}
                className={pillButton}
              >
                {tUpload(action)}
              </button>
            ))}
          </div>
          <span className="text-[11px] text-automl-muted">{formatTime(item.at, locale)}</span>
        </div>
      );

    case "error":
      return (
        <div className="space-y-2.5">
          {item.trace && <AgentActivityTimeline trace={item.trace} />}
          {/* Config / job đã tạo trước khi lỗi vẫn phải thấy được - job đó đang chạy thật. */}
          {item.trace && <TraceArtifacts trace={item.trace} jobs={jobs} actions={actions} />}
          <div role="alert" className="flex items-start gap-2.5 rounded-2xl border border-agent-error/30 bg-agent-error-soft p-3.5 text-sm text-agent-error">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="break-words">{errorText(item.error)}</p>
              {/* Lượt đã tạo job thì không cho gửi lại (sẽ chạy job trùng) - nói rõ job vẫn chạy. */}
              {!!item.trace?.jobIds.length && <p className="mt-1 break-words text-xs">{t("jobAlreadyRunning")}</p>}
              {item.retryText && (
                <button
                  type="button"
                  onClick={() => onSend(item.retryText!)}
                  disabled={busy}
                  className="agent-focus mt-2 inline-flex items-center gap-1 rounded-full bg-automl-surface px-3 py-1 text-xs font-semibold text-agent-error ring-1 ring-agent-error/30 hover:bg-automl-surface-muted disabled:opacity-50"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden /> {t("retry")}
                </button>
              )}
            </div>
          </div>
        </div>
      );

    case "job": {
      const job = jobs[item.jobId];
      return job ? (
        <TrainingJobCard
          job={job}
          busy={busy}
          onAsk={onSend}
          onRefreshed={actions.onRefreshed}
          onActivated={actions.onActivated}
          onDeactivated={actions.onDeactivated}
          onSetAutoActivate={actions.onSetAutoActivate}
        />
      ) : null;
    }

    case "notice":
      if (item.code === "sessionReset") {
        // Vạch ngăn: phía trên là phần agent đã quên (/agent/reset).
        return (
          <div role="note" className="flex items-center gap-3 text-xs font-medium text-automl-muted">
            <span className="h-px flex-1 bg-automl-line" aria-hidden />
            <p className="max-w-[75%] break-words text-center">{tNotice(item.code)}</p>
            <span className="h-px flex-1 bg-automl-line" aria-hidden />
          </div>
        );
      }
      return (
        <div role="status" className={cn(card, "flex items-start gap-2 bg-agent-warning-soft p-3.5 text-sm text-agent-warning")}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p className="break-words">{tNotice(item.code)}</p>
        </div>
      );
  }
}
