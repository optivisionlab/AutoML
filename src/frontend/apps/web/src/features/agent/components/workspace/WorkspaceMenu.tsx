"use client";

import { useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/shared/components/ui/dropdown-menu";
import type { JobView } from "../../lib/eventAdapter";
import { shortId } from "../../lib/format";
import { jobTarget, jobsForView, type WorkspaceTarget } from "../../lib/workspace";
import { JobStatusBadge } from "../TrainingJobCard";
import { VIEW_ICONS } from "./views";

interface Props {
  jobs: Record<string, JobView>;
  dataset: { id: string; name?: string } | null;
  /** `opener`: nút đã mở menu, để trả focus khi đóng vùng thao tác. */
  onOpen: (target: WorkspaceTarget, opener: HTMLElement | null) => void;
  /** Menu vừa đóng hẳn sau khi chọn: lúc này mới đưa focus vào tab được, trước đó menu còn giữ focus. */
  onPicked: () => void;
  /** Nút mở menu (một phần tử button). */
  children: ReactNode;
}

const itemClass = "items-start gap-2 rounded-lg py-2 text-xs max-lg:min-h-11";

/** Chọn màn hình để mở thành tab. Mục chưa dùng được vẫn nhận focus và nói lý do ngay dưới tên. */
export default function WorkspaceMenu({ jobs, dataset, onOpen, onPicked, children }: Props) {
  const t = useTranslations("Agent.workspace");
  const trigger = useRef<HTMLButtonElement>(null);
  // Vừa chọn một mục: focus sẽ vào tab mới, không quay về nút này.
  const picked = useRef(false);

  const open = (target: WorkspaceTarget) => {
    picked.current = true;
    onOpen(target, trigger.current);
  };

  const label = (view: WorkspaceTarget["view"], reason?: string) => {
    const Icon = VIEW_ICONS[view];
    return (
      <>
        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0">
          <span className="block font-medium">{t(`views.${view}`)}</span>
          {reason && <span className="block text-[11px] text-muted-foreground">{reason}</span>}
        </span>
      </>
    );
  };
  const locked = (view: WorkspaceTarget["view"], reason: string) => (
    <DropdownMenuItem key={view} aria-disabled onSelect={(event) => event.preventDefault()} className={`${itemClass} text-muted-foreground focus:text-muted-foreground`}>
      {label(view, reason)}
    </DropdownMenuItem>
  );

  const jobItem = (view: "workflow" | "explanation") => {
    const list = jobsForView(jobs, view);
    if (!list.length) return locked(view, t(Object.keys(jobs).length ? "menu.noFinishedJob" : "menu.noJob"));
    if (list.length === 1) {
      return (
        <DropdownMenuItem key={view} onSelect={() => open(jobTarget(view, list[0]))} className={itemClass}>
          {label(view, `${list[0].dataset ? `${list[0].dataset} · ` : ""}${shortId(list[0].jobId)}`)}
        </DropdownMenuItem>
      );
    }
    return (
      <DropdownMenuSub key={view}>
        <DropdownMenuSubTrigger className={itemClass}>{label(view)}</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-72 w-64 overflow-y-auto rounded-xl">
          {list.map((job) => (
            <DropdownMenuItem key={job.jobId} onSelect={() => open(jobTarget(view, job))} className={`${itemClass} items-center justify-between`}>
              <span className="min-w-0">
                {job.dataset && <span className="block truncate font-medium">{job.dataset}</span>}
                <span className="block font-mono text-[11px] text-muted-foreground">{shortId(job.jobId)}</span>
              </span>
              <JobStatusBadge status={job.status} />
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  };

  return (
    <DropdownMenu
      onOpenChange={(next) => {
        if (next) picked.current = false;
      }}
    >
      <DropdownMenuTrigger asChild ref={trigger}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-60 rounded-xl"
        onCloseAutoFocus={(event) => {
          if (!picked.current) return;
          event.preventDefault();
          onPicked();
        }}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">{t("menu.data")}</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => open({ view: "database" })} className={itemClass}>
            {label("database")}
          </DropdownMenuItem>
          {dataset ? (
            <DropdownMenuItem
              onSelect={() => open({ view: "dataset", datasetId: dataset.id, dataset: dataset.name })}
              className={itemClass}
            >
              {label("dataset", dataset.name)}
            </DropdownMenuItem>
          ) : (
            locked("dataset", t("menu.noDataset"))
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">{t("menu.jobs")}</DropdownMenuLabel>
          {jobItem("workflow")}
          {jobItem("explanation")}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
