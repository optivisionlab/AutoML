"use client";

import { useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { AlertTriangle, Check, ChevronDown, Copy, ShieldAlert, ShieldCheck, ShieldQuestion, Terminal } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";
import { isProblemType } from "../hooks/useAgentSession";
import { groupConfigErrors, type ConfigField, type ConfigView } from "../lib/eventAdapter";
import { formatDuration, shortId } from "../lib/format";
import { card } from "../lib/ui";

export function ValidationBadge({ valid }: { valid: boolean | null }) {
  const t = useTranslations("Agent.config");
  const [Icon, text, tone] =
    valid === true
      ? [ShieldCheck, t("verified"), "border-agent-success/25 bg-agent-success-soft text-agent-success"]
      : valid === false
        ? [ShieldAlert, t("invalid"), "border-agent-error/25 bg-agent-error-soft text-agent-error"]
        : [ShieldQuestion, t("unchecked"), "border-border/70 bg-muted text-muted-foreground"];
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold", tone)}>
      <Icon className="h-3 w-3" aria-hidden /> {text}
    </span>
  );
}

function Field({ label, value, errors }: { label: string; value: ReactNode; errors?: string[] }) {
  return (
    <div className="min-w-0 rounded-xl bg-muted/45 px-2.5 py-2">
      <dt className="text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className={cn("mt-0.5 truncate text-xs font-semibold", errors?.length ? "text-agent-error" : "text-foreground")}>
        {value}
      </dd>
      {errors?.map((error, i) => (
        <dd key={i} className="mt-0.5 break-words text-[11px] text-agent-error">
          {error}
        </dd>
      ))}
    </div>
  );
}

/**
 * Cấu hình AutoML. Chỉ đọc: agent gửi job ngay sau khi kiểm định qua.
 */
export default function ConfigSummaryCard({ view }: { view: ConfigView }) {
  const t = useTranslations("Agent.config");
  const tTypes = useTranslations("Agent.problemTypes");
  const tDuration = useTranslations("Agent.duration");
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const config = view.config;
  const groups = groupConfigErrors(view.errors);
  const byField = new Map<ConfigField, string[]>(groups);

  const copy = async () => {
    if (!config) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Trình duyệt chặn clipboard.
    }
  };

  const problemType = config?.problem_type as string | undefined;

  return (
    <section className={cn(card, "p-3.5")}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-semibold text-foreground">
          {t("title")}
          {view.configId && (
            <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">{view.configId}</span>
          )}
        </p>
        <ValidationBadge valid={view.valid} />
      </header>

      {!config && groups.length > 0 && (
        <div className="mt-2.5 rounded-xl border border-agent-error/25 bg-agent-error-soft px-3 py-2 text-xs text-agent-error">
          <p className="font-semibold">{t("errorsTitle")}</p>
          <dl className="mt-1 space-y-1">
            {groups.map(([field, errors]) => (
              <div key={field}>
                <dt className="font-semibold">{t(`fields.${field}`)}</dt>
                {errors.map((error, i) => (
                  <dd key={i} className="break-words">
                    {error}
                  </dd>
                ))}
              </div>
            ))}
          </dl>
        </div>
      )}

      {!!view.warnings?.length && (
        <div className="mt-2.5 rounded-xl border border-agent-warning/25 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
          <p className="flex items-center gap-1 font-semibold">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden /> {t("warningsTitle")}
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {view.warnings.map((warning, i) => (
              <li key={i} className="break-words">
                {warning}
              </li>
            ))}
          </ul>
        </div>
      )}

      {config && (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Field
              label={t("problemType")}
              value={isProblemType(problemType) ? tTypes(problemType) : problemType ?? "—"}
              errors={byField.get("problem_type")}
            />
            <Field label={t("target")} value={config.target ?? "—"} errors={byField.get("target")} />
            <Field label={t("metric")} value={config.metric_sort ?? "—"} errors={byField.get("metric")} />
            <Field
              label={t("featureCount")}
              value={Array.isArray(config.list_feature) ? config.list_feature.length : "—"}
              errors={byField.get("features")}
            />
            <Field label={t("algorithm")} value={config.search_algorithm ?? "—"} errors={byField.get("algorithm")} />
            <Field
              label={t("maxTime")}
              value={typeof config.max_time === "number" ? formatDuration(config.max_time, tDuration) : t("defaultTime")}
              errors={byField.get("max_time")}
            />
          </dl>
          {view.datasetId && (
            <p className="mt-2 font-mono text-[11px] text-muted-foreground">dataset #{shortId(view.datasetId, 10)}</p>
          )}

          <div className="mt-2.5 flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {t("details")}
              <ChevronDown className={cn("h-3.5 w-3.5 transition-transform duration-200", open && "rotate-180")} aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={copy}
              className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-agent-success" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
              {copied ? t("copied") : t("copy")}
            </Button>
          </div>
          {open && (
            <div className="mt-2 overflow-hidden rounded-xl border border-slate-800/80 bg-slate-950 text-slate-100">
              <div className="flex items-center justify-between border-b border-white/10 bg-white/[0.03] px-3 py-1 text-[11px] text-slate-400">
                <span className="inline-flex items-center gap-1.5 font-mono uppercase">
                  <Terminal className="h-3 w-3 opacity-70" aria-hidden /> json
                </span>
              </div>
              <pre className="max-h-64 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-slate-100 scrollbar-thin">
                {JSON.stringify(config, null, 2)}
              </pre>
            </div>
          )}
        </>
      )}
    </section>
  );
}
