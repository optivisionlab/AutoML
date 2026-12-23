"use client";

import type { MouseEvent } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";
import { shortId } from "../../lib/format";
import { card } from "../../lib/ui";
import type { WorkspaceTarget } from "../../lib/workspace";
import { VIEW_ICONS } from "./views";

/** closed: chưa có tab; open: có tab nhưng không nhìn thấy; shown: đang hiện. */
export type TabPresence = "closed" | "open" | "shown";

/** Thẻ agent đưa ra để người dùng tự mở một màn hình cạnh khung chat. Không có hành động thật nào phía sau. */
export default function WorkspaceOfferCard({
  target,
  presence,
  onOpen,
}: {
  target: WorkspaceTarget;
  presence: TabPresence;
  onOpen: (target: WorkspaceTarget, event: MouseEvent<HTMLElement>) => void;
}) {
  const t = useTranslations("Agent.workspace");
  const Icon = VIEW_ICONS[target.view];
  const shown = presence === "shown";
  return (
    <section
      aria-label={t(`views.${target.view}`)}
      className={cn(card, "flex flex-wrap items-center gap-x-3 gap-y-2 p-3.5", shown && "border-agent-primary/50 ring-1 ring-agent-primary/25")}
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-agent-primary-soft text-agent-primary-strong">
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1 basis-40">
        <p className="text-[13px] font-semibold text-foreground">{t(`views.${target.view}`)}</p>
        {target.jobId ? (
          <p className="flex min-w-0 gap-1 text-xs text-muted-foreground">
            {target.dataset && <span className="truncate" title={target.dataset}>{target.dataset}</span>}
            {target.dataset && <span aria-hidden>·</span>}
            <span className="shrink-0 font-mono" title={target.jobId}>{shortId(target.jobId)}</span>
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">{t("offer.databaseHint")}</p>
        )}
      </div>
      <Button
        type="button"
        size="sm"
        variant={presence === "closed" ? "default" : "outline"}
        disabled={shown}
        // Bấm bằng chuột không lấy focus khỏi ô nhập đang gõ dở.
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => onOpen(target, event)}
        className={cn(
          "ml-auto h-8 rounded-full px-3.5 text-xs font-semibold max-lg:h-11",
          presence === "closed" && "bg-agent-primary text-agent-primary-fg hover:bg-agent-primary/90",
        )}
      >
        {t(`offer.${presence}`)}
      </Button>
    </section>
  );
}
