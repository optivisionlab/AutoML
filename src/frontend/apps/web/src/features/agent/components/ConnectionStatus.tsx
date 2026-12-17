"use client";

import { useTranslations } from "next-intl";
import { RefreshCw, WifiOff } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import type { HealthState, StreamState } from "../hooks/useAgentSession";

/** Trạng thái thật của agent server (GET /api/v1/agent/health) và kênh theo dõi job. */
export default function ConnectionStatus({ health, stream }: { health: HealthState; stream: StreamState }) {
  const t = useTranslations("Agent.status");

  const config =
    health.state === "offline"
      ? { dot: "bg-agent-error", ping: "", tone: "border-agent-error/25 bg-agent-error-soft/70 text-agent-error", label: t("offline") }
      : health.state === "degraded"
        ? { dot: "bg-agent-warning", ping: "", tone: "border-agent-warning/25 bg-agent-warning-soft/70 text-agent-warning", label: t("degraded") }
        : health.state === "ok"
          ? { dot: "bg-agent-success", ping: "bg-agent-success/50", tone: "border-border/70 bg-background/80 text-muted-foreground", label: t("ready") }
          : { dot: "bg-muted-foreground/60", ping: "", tone: "border-border/70 bg-background/80 text-muted-foreground", label: t("checking") };

  const detail =
    health.state === "degraded"
      ? health.info.configuration_error
      : health.state === "ok"
        ? `${health.info.provider} · ${health.info.model}`
        : undefined;

  const badge = (
    <span
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors",
        config.tone,
      )}
    >
      {health.state === "offline" ? (
        <WifiOff className="h-3 w-3 shrink-0" aria-hidden />
      ) : (
        <span className="relative flex h-2 w-2 shrink-0" aria-hidden>
          {config.ping && (
            <span className={cn("absolute inline-flex h-full w-full rounded-full opacity-75 motion-safe:animate-ping", config.ping)} />
          )}
          <span className={cn("relative inline-flex h-2 w-2 rounded-full", config.dot)} />
        </span>
      )}
      <span className="max-w-[140px] truncate">{config.label}</span>
    </span>
  );

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {detail ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="agent-focus rounded-full">
              {badge}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="font-mono text-[11px]">
            {detail}
          </TooltipContent>
        </Tooltip>
      ) : (
        badge
      )}

      {stream === "reconnecting" && (
        <span
          role="status"
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-agent-warning/25 bg-agent-warning-soft px-2.5 text-[11.5px] font-medium text-agent-warning"
        >
          <RefreshCw className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden />
          {t("reconnecting")}
        </span>
      )}
    </div>
  );
}
