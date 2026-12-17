"use client";

import { useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { AlertTriangle, CheckCircle2, Hand, Loader2, Power, PowerOff, Rocket, XCircle } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemFooter,
  ItemHeader,
  ItemMedia,
  ItemTitle,
} from "@/shared/components/ui/item";
import { cn } from "@/shared/lib/utils";
import type { ActionOutcome } from "../hooks/useAgentSession";
import { isProblemType } from "../hooks/useAgentSession";
import type { PendingActionView } from "../lib/actions";
import { formatDuration, formatScore, shortId } from "../lib/format";

interface Props {
  action: PendingActionView;
  /** Agent đang trả lời: server từ chối xác nhận (409) - khoá nút cho tới khi xong. */
  locked: boolean;
  onDecide: (actionId: string, decision: "confirm" | "reject", autoActivate?: boolean) => Promise<ActionOutcome>;
}

function Field({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl bg-muted/45 px-2.5 py-2">
      <dt className="text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </dt>
      <dd className="mt-0.5 truncate text-xs font-semibold text-foreground">{value}</dd>
    </div>
  );
}

function constraintsText(list: { metric: string; op: string; value: number }[] | undefined): string {
  return (list ?? []).map((c) => `${c.metric} ${c.op} ${c.value}`).join(", ");
}

/**
 * Thẻ xác nhận hành động thật dựng theo mẫu shadcn Confirmation / Item.
 * Nội dung lấy từ `summary` do server dựng từ dữ liệu thật.
 */
export default function ActionConfirmCard({ action, locked, onDecide }: Props) {
  const t = useTranslations("Agent.action");
  const tTypes = useTranslations("Agent.problemTypes");
  const tDuration = useTranslations("Agent.duration");
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const s = action.summary;
  const pending = action.status === "pending";
  const submitting = action.status === "submitting";

  const decide = async (decision: "confirm" | "reject", autoActivate?: boolean) => {
    setOutcome(null);
    const result = await onDecide(action.actionId, decision, autoActivate);
    setOutcome(result === "ok" ? null : result);
  };

  const Icon = action.kind === "train" ? Rocket : action.kind === "deactivate" ? PowerOff : Power;
  const title =
    action.kind === "train"
      ? t("title.train")
      : action.kind === "activate"
        ? t("title.activate")
        : action.kind === "deactivate"
          ? t("title.deactivate")
          : t("title.autoActivate");

  return (
    <Item
      variant="outline"
      size="sm"
      aria-label={title}
      className={cn(
        "flex-col items-stretch gap-3 shadow-sm",
        pending || submitting ? "border-agent-primary/35 bg-card" : "bg-card/75 opacity-80",
      )}
    >
      <ItemHeader>
        <div className="flex min-w-0 items-center gap-2.5">
          <ItemMedia
            variant="icon"
            className="border-agent-primary/20 bg-agent-primary-soft text-agent-primary-strong"
          >
            <Icon aria-hidden />
          </ItemMedia>
          <ItemContent>
            <ItemTitle className="text-[13.5px]">{title}</ItemTitle>
          </ItemContent>
        </div>
        <StatusBadge action={action} />
      </ItemHeader>

      {action.kind === "train" && (
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Field
            label={t("dataset")}
            value={s.dataset_name || (s.dataset_id ? `#${shortId(s.dataset_id, 10)}` : "—")}
          />
          <Field label={t("target")} value={s.target ?? "—"} />
          <Field
            label={t("problemType")}
            value={isProblemType(s.problem_type) ? tTypes(s.problem_type) : s.problem_type ?? "—"}
          />
          <Field label={t("metric")} value={s.metric_sort ?? "—"} />
          <Field
            label={t("features")}
            value={typeof s.feature_count === "number" ? s.feature_count : "—"}
          />
          <Field
            label={t("maxTime")}
            value={typeof s.max_time === "number" ? formatDuration(s.max_time, tDuration) : "—"}
          />
        </dl>
      )}
      {action.kind === "train" && !!s.features?.length && (
        <p className="break-words text-xs leading-relaxed text-muted-foreground">
          {t("featureList", {
            list: s.features.join(", "),
            more: Math.max(0, (s.feature_count ?? 0) - s.features.length),
          })}
        </p>
      )}

      {(action.kind === "activate" || action.kind === "deactivate") && (
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Field label={t("job")} value={s.job_id ? shortId(s.job_id, 10) : "—"} />
          <Field label={t("dataset")} value={s.dataset_name || "—"} />
          <Field label={t("bestModel")} value={s.best_model ?? "—"} />
          <Field
            label={s.metric_sort ?? t("score")}
            value={<span className="font-mono tabular-nums">{formatScore(s.best_score ?? null)}</span>}
          />
        </dl>
      )}

      {action.kind === "auto_activate" && (
        <p className="rounded-xl bg-muted/45 px-3 py-2 text-xs leading-relaxed text-foreground">
          {s.unconditional || !s.constraints?.length
            ? t("autoUnconditional", { job: shortId(String(s.job_id ?? ""), 10) })
            : t("autoConditional", {
                job: shortId(String(s.job_id ?? ""), 10),
                constraints: constraintsText(s.constraints),
              })}
        </p>
      )}

      {!!s.duplicate_of?.length && (
        <p className="flex items-start gap-2 rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {t("duplicate", { jobs: s.duplicate_of.map((id) => shortId(id, 10)).join(", ") })}
        </p>
      )}
      {s.score_source && s.score_source !== "holdout" && (action.kind === "activate" || action.kind === "auto_activate") && (
        <p className="flex items-start gap-2 rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {s.score_source === "cv" ? t("cvScore") : t("unknownScore")}
        </p>
      )}

      {action.error && (action.status === "failed" || action.status === "expired" || pending) && (
        <p className="break-words text-xs text-agent-error">{action.error}</p>
      )}
      {outcome && <p className="text-xs text-agent-error">{t(`errors.${outcome}`)}</p>}

      {(pending || submitting) && (
        <ItemFooter className="border-t border-border/60 pt-2.5">
          <ItemActions>
            {action.kind === "train" && action.offersAutoActivate ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={!pending || locked}
                  onClick={() => decide("confirm", false)}
                  className="h-8 rounded-full bg-agent-primary px-3.5 text-xs font-semibold text-agent-primary-fg hover:bg-agent-primary/90"
                >
                  {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
                  {t("confirmTrain")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!pending || locked}
                  onClick={() => decide("confirm", true)}
                  className="h-8 rounded-full px-3 text-xs font-medium"
                >
                  {t("confirmTrainAuto", {
                    when: s.auto_activate_constraints?.length
                      ? constraintsText(s.auto_activate_constraints)
                      : t("always"),
                  })}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={!pending || locked}
                onClick={() => decide("confirm")}
                className="h-8 rounded-full bg-agent-primary px-3.5 text-xs font-semibold text-agent-primary-fg hover:bg-agent-primary/90"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
                {t(`confirm.${action.kind}`)}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!pending || locked}
              onClick={() => decide("reject")}
              className="h-8 rounded-full px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {t("reject")}
            </Button>
            {locked && <span className="text-[11px] text-muted-foreground">{t("waitForReply")}</span>}
          </ItemActions>
        </ItemFooter>
      )}
    </Item>
  );
}

function StatusBadge({ action }: { action: PendingActionView }) {
  const t = useTranslations("Agent.action.status");
  const [Icon, tone] =
    action.status === "done"
      ? [CheckCircle2, "border-agent-success/25 bg-agent-success-soft text-agent-success"]
      : action.status === "failed"
        ? [XCircle, "border-agent-error/25 bg-agent-error-soft text-agent-error"]
        : action.status === "pending" || action.status === "submitting"
          ? [Hand, "border-agent-primary/25 bg-agent-primary-soft text-agent-primary-strong"]
          : [XCircle, "border-border/70 bg-muted text-muted-foreground"];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold",
        tone,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden /> {t(action.status)}
    </span>
  );
}
