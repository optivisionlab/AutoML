"use client";

import Image from "next/image";
import { useState, type MouseEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { brandAssets } from "@automl/assets/brand";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Check,
  Copy,
  FileSpreadsheet,
  RotateCcw,
} from "lucide-react";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/shared/components/ui/attachment";
import { Bubble, BubbleContent } from "@/shared/components/ui/bubble";
import { Button } from "@/shared/components/ui/button";
import { Marker, MarkerContent } from "@/shared/components/ui/marker";
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
} from "@/shared/components/ui/message";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { isProblemType, type AgentError, type ChatItem } from "../hooks/useAgentSession";
import { formatSize } from "../lib/agentApi";
import type { JobView, TurnTrace } from "../lib/eventAdapter";
import { formatTime } from "../lib/format";
import { canExplain, jobTarget, tabKey, type WorkspaceTarget } from "../lib/workspace";
import AgentActivityTimeline from "./AgentActivityTimeline";
import AgentMarkdown from "./AgentMarkdown";
import ConfigSummaryCard from "./ConfigSummaryCard";
import TrainingJobCard from "./TrainingJobCard";
import WorkspaceOfferCard, { type TabPresence } from "./workspace/WorkspaceOfferCard";

export interface JobActions {
  busy: boolean;
  onSend: (text: string) => void;
  onRefreshed: (jobId: string, raw: Record<string, any>) => void;
  onActivated: (jobId: string) => void;
  /** Backend báo model đã bị tắt (403 khi dự đoán): cập nhật mọi thẻ của job. */
  onDeactivated: (jobId: string) => void;
  /** Bật/tắt tự kích hoạt khi job đang chạy xong. */
  onSetAutoActivate: (jobId: string, enabled: boolean) => Promise<boolean>;
  /** Mở một màn hình ở vùng thao tác cạnh khung chat. */
  onOpenWorkspace: (target: WorkspaceTarget, event: MouseEvent<HTMLElement>) => void;
  workspacePresence: (target: WorkspaceTarget) => TabPresence;
}

export function AgentAvatar() {
  return (
    <MessageAvatar className="border border-border/75 bg-background p-1 shadow-sm" aria-hidden="true">
      <Image src={brandAssets.logoNoText} alt="HAutoML" width={20} height={20} className="h-5 w-5 object-contain" />
    </MessageAvatar>
  );
}

function CopyAction({ text }: { text: string }) {
  const t = useTranslations("Agent.thread");
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Trình duyệt chặn clipboard.
    }
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onCopy}
          aria-label={copied ? t("copied") : t("copy")}
          className="rounded-md text-muted-foreground hover:text-foreground"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-agent-success" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{copied ? t("copied") : t("copy")}</TooltipContent>
    </Tooltip>
  );
}

/** Thẻ cấu hình, job và lời mời mở màn hình mà lượt chat này tạo ra - lấy từ sự kiện, không từ chữ. */
export function TraceArtifacts({ trace, jobs, actions }: { trace: TurnTrace; jobs: Record<string, JobView>; actions: JobActions }) {
  if (!trace.configs.length && !trace.jobIds.length && !trace.workspaces.length) return null;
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
            onOpenDetails={(event) => actions.onOpenWorkspace(jobTarget("workflow", jobs[jobId]), event)}
          />
        ) : null,
      )}
      {trace.workspaces.map((target) => (
        <WorkspaceOfferCard
          key={tabKey(target)}
          target={target}
          presence={actions.workspacePresence(target)}
          onOpen={actions.onOpenWorkspace}
        />
      ))}
    </div>
  );
}

function useErrorText() {
  const t = useTranslations("Agent.errors");
  return (error: AgentError) =>
    error.code === "server"
      ? error.detail
        ? t("server", { detail: error.detail })
        : t("serverNoDetail")
      : t(error.code);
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
        <Message align="end" className="group/user-turn">
          <MessageContent className="gap-1">
            <Bubble align="end" variant="muted">
              <BubbleContent className="border-border/60 whitespace-pre-wrap">
                <span className="sr-only">{t("you")}: </span>
                {item.text}
              </BubbleContent>
            </Bubble>
            <MessageFooter className="gap-1 pr-1 text-[11px] opacity-80">
              <span className="opacity-0 transition-opacity group-focus-within/user-turn:opacity-100 group-hover/user-turn:opacity-100">
                <CopyAction text={item.text} />
              </span>
              <span className="tabular-nums">{formatTime(item.at, locale)}</span>
            </MessageFooter>
          </MessageContent>
        </Message>
      );

    case "agent":
      return (
        <Message align="start" className="group/agent-turn">
          <AgentAvatar />
          <MessageContent className="gap-2.5 pt-0.5">
            <AgentActivityTimeline trace={item.trace} />
            <AgentMarkdown text={item.text} />
            <TraceArtifacts trace={item.trace} jobs={jobs} actions={actions} />
            <MessageFooter className="gap-1.5 pt-0.5 text-[11px]">
              <CopyAction text={item.text} />
              <span className="tabular-nums text-muted-foreground/80">{formatTime(item.at, locale)}</span>
            </MessageFooter>
          </MessageContent>
        </Message>
      );

    case "upload":
      return (
        <Message align="end">
          <MessageContent className="gap-2">
            <section
              aria-label={tUpload("title")}
              className="w-full max-w-[400px] overflow-hidden rounded-2xl border border-agent-primary/25 bg-card shadow-sm"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-agent-primary-soft/50 px-3.5 py-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-semibold text-agent-primary-strong">
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{tUpload("title")}</span>
                </span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {tUpload("savedAs", { name: item.dataset.name })}
                </span>
              </div>
              <div className="p-2.5">
                <Attachment size="sm" className="w-full border-border/60 bg-background/80">
                  <AttachmentMedia className="bg-agent-primary-soft text-agent-primary-strong">
                    <FileSpreadsheet aria-hidden />
                  </AttachmentMedia>
                  <AttachmentContent>
                    <AttachmentTitle title={item.dataset.filename}>{item.dataset.filename}</AttachmentTitle>
                    <AttachmentDescription>
                      {formatSize(item.dataset.size_bytes)} ·{" "}
                      {tTypes(isProblemType(item.dataset.type) ? item.dataset.type : "classification")}
                    </AttachmentDescription>
                  </AttachmentContent>
                  <AttachmentActions>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <AttachmentAction
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={(event) =>
                            actions.onOpenWorkspace(
                              { view: "dataset", datasetId: item.dataset.id, dataset: item.dataset.name },
                              event,
                            )
                          }
                          aria-label={tUpload("open")}
                          className="text-agent-primary-strong hover:bg-agent-primary-soft"
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                        </AttachmentAction>
                      </TooltipTrigger>
                      <TooltipContent side="left">{tUpload("open")}</TooltipContent>
                    </Tooltip>
                  </AttachmentActions>
                </Attachment>
              </div>
            </section>

            <div className="flex flex-wrap justify-end gap-1.5">
              {(["analyze", "train"] as const).map((action) => (
                <Button
                  key={action}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onSend(tUpload(`${action}Prompt`, { name: item.dataset.name }))}
                  disabled={busy}
                  className="h-7 rounded-full border-border/80 bg-background px-3 text-xs font-medium hover:border-agent-primary/40 hover:text-agent-primary-strong"
                >
                  {tUpload(action)}
                </Button>
              ))}
            </div>
            <MessageFooter className="pr-1 text-[11px]">
              <span className="tabular-nums">{formatTime(item.at, locale)}</span>
            </MessageFooter>
          </MessageContent>
        </Message>
      );

    case "error":
      return (
        <Message align="start">
          <AgentAvatar />
          <MessageContent className="gap-2.5 pt-0.5">
            {item.trace && <AgentActivityTimeline trace={item.trace} />}
            {item.trace && <TraceArtifacts trace={item.trace} jobs={jobs} actions={actions} />}
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-2xl border border-agent-error/25 bg-agent-error-soft/80 px-3.5 py-3 text-sm text-agent-error"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1 space-y-2">
                <p className="break-words text-[13.5px] leading-relaxed">{errorText(item.error)}</p>
                {!!item.trace?.jobIds.length && (
                  <p className="break-words text-xs opacity-90">{t("jobAlreadyRunning")}</p>
                )}
                {item.retryText && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onSend(item.retryText!)}
                    disabled={busy}
                    className="h-7 rounded-full border-agent-error/30 bg-background px-3 text-xs font-semibold text-agent-error hover:bg-agent-error-soft hover:text-agent-error"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden />
                    {t("retry")}
                  </Button>
                )}
              </div>
            </div>
          </MessageContent>
        </Message>
      );

    case "job": {
      const job = jobs[item.jobId];
      return job ? (
        <div className="sm:pl-11 lg:group-data-[compact]/chat:pl-0">
          <TrainingJobCard
            job={job}
            busy={busy}
            onAsk={onSend}
            onRefreshed={actions.onRefreshed}
            onActivated={actions.onActivated}
            onDeactivated={actions.onDeactivated}
            onSetAutoActivate={actions.onSetAutoActivate}
            onOpenDetails={(event) => actions.onOpenWorkspace(jobTarget("workflow", job), event)}
            onExplain={
              canExplain(job) ? (event) => actions.onOpenWorkspace(jobTarget("explanation", job), event) : undefined
            }
          />
        </div>
      ) : null;
    }

    case "notice":
      if (item.code === "sessionReset") {
        return (
          <Marker variant="separator" role="note" className="my-1">
            <MarkerContent className="text-[11.5px] font-medium text-muted-foreground">
              {tNotice(item.code)}
            </MarkerContent>
          </Marker>
        );
      }
      return (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-2xl border border-agent-warning/25 bg-agent-warning-soft/80 px-3.5 py-3 text-xs leading-relaxed text-agent-warning"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p className="break-words">{tNotice(item.code)}</p>
        </div>
      );
  }
}
