"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlertCircle,
  CheckCircle2,
  CircleHelp,
  Loader2,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from "lucide-react";
import { cn } from "@/shared/lib/utils";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/shared/components/ui/trace";
import { currentActivity, type ActivityStep, type StepStatus, type TurnTrace } from "../lib/eventAdapter";
import { formatDuration } from "../lib/format";
import { useAgentLabels } from "./labels";

const STATUS_TONE: Record<StepStatus, string> = {
  running: "text-agent-primary-strong",
  success: "text-agent-success",
  failed: "text-agent-error",
  needs_input: "text-agent-warning",
};

function StatusIcon({ status, validation }: { status: StepStatus; validation?: boolean }) {
  const cls = cn("h-3.5 w-3.5", STATUS_TONE[status]);
  if (status === "running") return <Loader2 className={cn(cls, "animate-spin motion-reduce:animate-none")} aria-hidden />;
  if (status === "failed") return <XCircle className={cls} aria-hidden />;
  if (status === "needs_input") return <CircleHelp className={cls} aria-hidden />;
  if (validation) return <ShieldCheck className={cls} aria-hidden />;
  return <CheckCircle2 className={cls} aria-hidden />;
}

function StepRow({ step }: { step: ActivityStep }) {
  const t = useTranslations("Agent.activity");
  const tDuration = useTranslations("Agent.duration");
  const { agentName, toolName } = useAgentLabels();
  const duration = step.startedAt && step.endedAt ? step.endedAt - step.startedAt : null;
  const label = step.kind === "validation" ? t("validation") : agentName(step.agent);
  const statusText =
    step.kind === "validation"
      ? step.status === "success"
        ? t("valid")
        : t("invalid")
      : t(`stepStatus.${step.status}`);

  const traceStatus =
    step.status === "running" ? "running" : step.status === "failed" ? "error" : undefined;

  const hasDetail =
    Boolean(step.task) ||
    step.tools.length > 0 ||
    step.missing.length > 0 ||
    step.errors.length > 0;

  const line = (
    <TraceLine status={traceStatus}>
      <TraceIcon>
        <StatusIcon status={step.status} validation={step.kind === "validation"} />
      </TraceIcon>
      <TraceTitle className="font-medium text-foreground/90">{label}</TraceTitle>
      <TraceDescription className={cn(step.status !== "success" && STATUS_TONE[step.status])}>
        {statusText}
        {duration !== null && duration >= 1 ? ` · ${formatDuration(duration, tDuration)}` : ""}
      </TraceDescription>
    </TraceLine>
  );

  if (!hasDetail) {
    return line;
  }

  return (
    <TraceCollapsible defaultOpen>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="space-y-2">
        {step.task && (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{step.task}</p>
        )}

        {step.tools.length > 0 && (
          <Trace className="gap-1">
            {step.tools.map((tool, i) => (
              <TraceLine
                key={i}
                title={tool.error}
                status={
                  tool.status === "running"
                    ? "running"
                    : tool.status === "failed"
                      ? "error"
                      : undefined
                }
                className="text-xs"
              >
                <TraceIcon>
                  {tool.status === "running" ? (
                    <Loader2 className="h-3 w-3 animate-spin text-agent-primary-strong motion-reduce:animate-none" aria-hidden />
                  ) : tool.status === "failed" ? (
                    <AlertCircle className="h-3 w-3 text-agent-error" aria-hidden />
                  ) : (
                    <Wrench className="h-3 w-3 text-muted-foreground/75" aria-hidden />
                  )}
                </TraceIcon>
                <TraceTitle>{toolName(tool.name)}</TraceTitle>
                {tool.status === "failed" && <span className="sr-only"> {t("toolFailed")}</span>}
              </TraceLine>
            ))}
          </Trace>
        )}

        {step.missing.length > 0 && (
          <ul className="space-y-0.5 rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs font-medium text-agent-warning">
            {step.missing.map((question, i) => (
              <li key={i}>{question}</li>
            ))}
          </ul>
        )}

        {step.errors.length > 0 && (
          <ul className="space-y-0.5 rounded-xl border border-agent-error/25 bg-agent-error-soft px-3 py-2 text-xs text-agent-error">
            {step.errors.map((error, i) => (
              <li key={i} className="break-words">
                • {error}
              </li>
            ))}
          </ul>
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** Câu ngắn "đang làm gì" lấy từ bước + tool đang chạy - dùng cả ở ô nhập. */
export function useActivityText(trace: TurnTrace | null): string | null {
  const t = useTranslations("Agent.activity");
  const { agentName, toolName } = useAgentLabels();
  if (!trace) return null;
  const now = currentActivity(trace);
  if (!now) return trace.steps.length ? t("working") : t("managerThinking");
  return now.tool
    ? t("nowTool", { agent: agentName(now.agent), tool: toolName(now.tool) })
    : t("nowAgent", { agent: agentName(now.agent) });
}

/**
 * Các bước agent đã thực sự chạy trong một lượt, dựng theo mẫu shadcn AI Trace / Subagent.
 * Câu hỏi đơn giản không qua sub-agent thì không hiện trace.
 */
export default function AgentActivityTimeline({ trace, live = false }: { trace: TurnTrace; live?: boolean }) {
  const t = useTranslations("Agent.activity");
  const tErrors = useTranslations("Agent.errors");
  const tDuration = useTranslations("Agent.duration");
  const activityText = useActivityText(live ? trace : null);
  const [open, setOpen] = useState(false);
  const expanded = live || open;
  const steps = trace.steps;
  if (!steps.length && !live) return null;

  const failed = steps.some((s) => s.status === "failed");
  const needsInput = steps.some((s) => s.status === "needs_input");

  // Tổng thời gian thực thi nếu các bước có timestamp.
  const startTimes = steps.map((s) => s.startedAt).filter((v): v is number => typeof v === "number");
  const endTimes = steps.map((s) => s.endedAt).filter((v): v is number => typeof v === "number");
  const totalDuration =
    !live && startTimes.length > 0 && endTimes.length > 0
      ? Math.max(...endTimes) - Math.min(...startTimes)
      : null;

  const summary = live
    ? activityText
    : [
        t("steps", { count: steps.length }),
        failed ? t("hasError") : needsInput ? t("needsInput") : null,
      ]
        .filter(Boolean)
        .join(" · ");

  const rootStatus = live ? "running" : failed ? "error" : undefined;

  return (
    <Trace>
      <TraceCollapsible open={expanded} onOpenChange={(next) => !live && setOpen(next)}>
        <TraceCollapsibleTrigger disabled={live} hideChevron={live}>
          <TraceLine status={rootStatus}>
            <TraceIcon>
              {live ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-agent-primary motion-reduce:animate-none" aria-hidden />
              ) : failed ? (
                <XCircle className="h-3.5 w-3.5 text-agent-error" aria-hidden />
              ) : needsInput ? (
                <CircleHelp className="h-3.5 w-3.5 text-agent-warning" aria-hidden />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-agent-primary-strong" aria-hidden />
              )}
            </TraceIcon>
            <TraceTitle className="font-medium">
              {live ? summary : `${t("title")} · ${summary}`}
            </TraceTitle>
            {totalDuration !== null && totalDuration >= 1 && (
              <TraceDescription>{formatDuration(totalDuration, tDuration)}</TraceDescription>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>

        <TraceCollapsibleContent>
          {steps.length === 0 ? (
            <p className="text-xs text-muted-foreground shimmer">{t("managerThinking")}</p>
          ) : (
            <Trace className="gap-2">
              {steps.map((step) => (
                <StepRow key={step.id} step={step} />
              ))}
            </Trace>
          )}
          {trace.error && (
            <p className="mt-2 rounded-lg bg-agent-error-soft px-2.5 py-1.5 text-xs text-agent-error">
              {trace.error === "budget" ? tErrors("budget") : trace.error}
            </p>
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
