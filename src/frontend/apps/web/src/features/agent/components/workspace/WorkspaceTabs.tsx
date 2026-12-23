"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, Loader2, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import { shortId } from "../../lib/format";
import type { WorkspaceTab } from "../../lib/workspace";
import { VIEW_ICONS } from "./views";

export type TabBadge = "running" | "failed" | null;

interface Props {
  uid: string;
  tabs: WorkspaceTab[];
  active: string | null;
  /** Tên dataset của tab: job vừa gửi có thể chỉ biết tên sau khi tab đã mở. */
  datasetOf: (tab: WorkspaceTab) => string | undefined;
  badge: (tab: WorkspaceTab) => TabBadge;
  /** Tab đang lưu form: chưa đóng được. */
  isLocked: (tab: WorkspaceTab) => boolean;
  /** Tăng lên = đưa focus vào tab đang chọn (mở bằng bàn phím). */
  focusNonce: number;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onEscape: () => void;
}

export default function WorkspaceTabs({ uid, tabs, active, datasetOf, badge, isLocked, focusNonce, onSelect, onClose, onEscape }: Props) {
  const t = useTranslations("Agent.workspace");
  const scroller = useRef<HTMLDivElement>(null);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [fade, setFade] = useState({ left: false, right: false });

  const measure = () => {
    const el = scroller.current;
    if (!el) return;
    const next = { left: el.scrollLeft > 1, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 };
    setFade((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
  };
  useEffect(() => {
    if (active) refs.current[active]?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    measure();
  }, [active, tabs]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    if (focusNonce && activeRef.current) refs.current[activeRef.current]?.focus();
  }, [focusNonce]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "Delete") {
      event.preventDefault();
      if (!isLocked(tabs[index])) onClose(tabs[index].key);
      return;
    }
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (index - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    onSelect(tabs[next].key);
    refs.current[tabs[next].key]?.focus();
  };

  return (
    <div className="relative min-w-0 flex-1">
      <div
        ref={scroller}
        role="tablist"
        aria-label={t("tabs")}
        onScroll={measure}
        className="flex items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, index) => {
          const selected = tab.key === active;
          const Icon = VIEW_ICONS[tab.view];
          const view = t(`views.${tab.view}`);
          const id = tab.jobId ? shortId(tab.jobId) : null;
          const name = datasetOf(tab) ?? (tab.datasetId && tab.view === "dataset" ? `#${shortId(tab.datasetId)}` : null);
          const state = badge(tab);
          const full = [view, name, id].filter(Boolean).join(" · ");
          return (
            <div
              key={tab.key}
              role="presentation"
              className={cn(
                "flex h-8 min-w-[120px] max-w-[200px] shrink-0 items-center rounded-lg text-xs max-lg:h-11",
                selected ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    ref={(el) => {
                      refs.current[tab.key] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`${uid}-tab-${tab.key}`}
                    aria-selected={selected}
                    aria-controls={`${uid}-panel-${tab.key}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => onSelect(tab.key)}
                    onKeyDown={(event) => onKeyDown(event, index)}
                    className="agent-focus flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-2.5 pr-1 font-medium"
                  >
                    {state === "running" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-agent-primary motion-reduce:animate-none" aria-hidden />
                    ) : state === "failed" ? (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-agent-error" aria-hidden />
                    ) : (
                      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    )}
                    <span className="sr-only">{view} </span>
                    {name || id ? (
                      <>
                        {name && <span className="truncate">{name}</span>}
                        {id && <span className="shrink-0 font-mono text-[11px]">{name && "· "}{id}</span>}
                      </>
                    ) : (
                      <span className="truncate" aria-hidden>{view}</span>
                    )}
                    {state && <span className="sr-only"> ({t(`badge.${state}`)})</span>}
                  </button>
                </TooltipTrigger>
                <TooltipContent
                  side="bottom"
                  // Tooltip hiện cả khi tab nhận focus và tự nhận phím Esc: chuyển tiếp để một lần bấm là đủ.
                  onEscapeKeyDown={() => {
                    if (refs.current[tab.key] === document.activeElement) onEscape();
                  }}
                >
                  {full}
                </TooltipContent>
              </Tooltip>
              <button
                type="button"
                onClick={() => onClose(tab.key)}
                disabled={isLocked(tab)}
                aria-label={t("closeTab", { name: full })}
                className="agent-focus mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-background disabled:opacity-40 max-lg:mr-0 max-lg:h-11 max-lg:w-11"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      {fade.left && <span className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-automl-surface to-transparent" aria-hidden />}
      {fade.right && <span className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-automl-surface to-transparent" aria-hidden />}
    </div>
  );
}
