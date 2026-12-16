"use client";

import Image from "next/image";
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { brandAssets } from "@automl/assets/brand";
import { ArrowUpRight, BarChart3, BrainCircuit, ListChecks, Sparkles, TableProperties } from "lucide-react";
import { cn } from "@/shared/lib/utils";

const SUGGESTIONS = [
  { key: "train", icon: BrainCircuit, accent: "text-agent-primary-strong bg-agent-primary-soft" },
  { key: "analyze", icon: TableProperties, accent: "text-agent-info bg-agent-info-soft" },
  { key: "jobs", icon: ListChecks, accent: "text-agent-success bg-agent-success-soft" },
  { key: "metrics", icon: BarChart3, accent: "text-agent-warning bg-agent-warning-soft" },
] as const;

/** Gợi ý nhanh: mỗi thẻ gửi một câu hỏi thật tới agent. */
export function PromptSuggestions({ busy, onSend }: { busy: boolean; onSend: (text: string) => void }) {
  const t = useTranslations("Agent.suggestions");
  return (
    <ul className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
      {SUGGESTIONS.map(({ key, icon: Icon, accent }) => (
        <li key={key}>
          <button
            type="button"
            onClick={() => onSend(t(`${key}.prompt`))}
            disabled={busy}
            className={cn(
              "group agent-focus flex w-full items-center gap-3 rounded-2xl border border-border/75 bg-card/80 px-3.5 py-3 text-left transition-all duration-150",
              "hover:border-agent-primary/40 hover:bg-muted/40 hover:shadow-sm disabled:pointer-events-none disabled:opacity-50",
            )}
          >
            <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition-transform duration-150 group-hover:scale-105", accent)}>
              <Icon className="h-4 w-4" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-foreground">
                {t(`${key}.label`)}
              </span>
              <span className="mt-0.5 block truncate text-[11.5px] text-muted-foreground">
                {t(`${key}.prompt`)}
              </span>
            </span>
            <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground/50 transition-all duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-agent-primary-strong" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Màn bắt đầu kiểu prompt-first theo phong cách shadcn AI Elements: ô nhập là trọng tâm. */
export default function AgentWelcome({
  composer,
  busy,
  onSend,
}: {
  composer: ReactNode;
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const t = useTranslations("Agent.welcome");
  return (
    <div className="relative flex min-h-full w-full flex-col items-center justify-center overflow-hidden px-4 py-8 sm:px-6 sm:py-12">
      {/* Subtle ambient background mesh */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-72 bg-[radial-gradient(ellipse_60%_60%_at_50%_0%,hsl(var(--agent-primary)/0.09),transparent_70%)] dark:bg-[radial-gradient(ellipse_60%_60%_at_50%_0%,hsl(var(--agent-primary)/0.14),transparent_70%)]"
      />

      <div className="relative z-10 mx-auto flex w-full max-w-[740px] flex-col items-center">
        <div className="mb-4 flex items-center gap-2 rounded-full border border-border/80 bg-background/85 px-3 py-1 text-xs font-medium text-muted-foreground shadow-sm backdrop-blur-sm">
          <span className="flex h-4 w-4 items-center justify-center">
            <Image src={brandAssets.logoNoText} alt="" width={16} height={16} className="h-4 w-4 object-contain" priority />
          </span>
          <span className="font-semibold text-foreground">{t("eyebrow")}</span>
          <Sparkles className="h-3 w-3 text-agent-primary-strong" aria-hidden />
        </div>

        <h2 className="text-center text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
          {t("heading")}
        </h2>
        <p className="mt-2 max-w-lg text-center text-sm leading-relaxed text-muted-foreground">
          {t("subheading")}
        </p>

        <div className="mt-7 w-full">{composer}</div>

        <div className="mt-4 w-full">
          <PromptSuggestions busy={busy} onSend={onSend} />
        </div>

        <p className="mt-6 max-w-lg text-center text-[11.5px] leading-relaxed text-muted-foreground/80">
          {t("note")}
        </p>
      </div>
    </div>
  );
}
