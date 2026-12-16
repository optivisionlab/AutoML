"use client";

import * as React from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  type CollapsibleContentProps,
  type CollapsibleProps,
  type CollapsibleTriggerProps,
} from "@/shared/components/ui/collapsible";

function Trace({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="trace"
      className={cn("flex w-full min-w-0 flex-col gap-1.5", className)}
      {...props}
    />
  );
}

function TraceLine({
  className,
  status,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & {
  status?: "running" | "error" | "pending";
}) {
  return (
    <span
      data-slot="trace-line"
      data-status={status}
      className={cn(
        "group/trace-line flex w-fit max-w-full min-w-0 items-center gap-2 text-[13px] leading-5 text-muted-foreground transition-colors",
        status === "error" && "text-agent-error",
        status === "pending" && "opacity-60",
        className,
      )}
      {...props}
    />
  );
}

function TraceIcon({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-slot="trace-icon"
      aria-hidden="true"
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:h-3.5 [&_svg]:w-3.5",
        className,
      )}
      {...props}
    />
  );
}

function TraceTitle({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-slot="trace-title"
      className={cn(
        "min-w-0 truncate group-data-[status=running]/trace-line:shimmer",
        className,
      )}
      {...props}
    />
  );
}

function TraceDescription({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-slot="trace-description"
      className={cn("shrink-0 text-xs text-muted-foreground/75 tabular-nums", className)}
      {...props}
    />
  );
}

function TraceCollapsible({ className, ...props }: CollapsibleProps) {
  return (
    <Collapsible
      data-slot="trace-collapsible"
      className={cn("flex w-full min-w-0 flex-col", className)}
      {...props}
    />
  );
}

function TraceCollapsibleTrigger({
  className,
  children,
  hideChevron = false,
  ...props
}: Omit<CollapsibleTriggerProps, "asChild"> & { hideChevron?: boolean }) {
  return (
    <CollapsibleTrigger
      data-slot="trace-collapsible-trigger"
      className={cn(
        "group/trace-trigger agent-focus flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-lg py-0.5 text-left text-muted-foreground transition-colors hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground",
        className,
      )}
      {...props}
    >
      {children}
      {!hideChevron && (
        <TraceIcon className="text-muted-foreground/60 transition-transform duration-200 group-hover/trace-trigger:text-foreground group-data-[state=open]/trace-trigger:rotate-90">
          <ChevronRight className="h-3.5 w-3.5" />
        </TraceIcon>
      )}
    </CollapsibleTrigger>
  );
}

function TraceCollapsibleContent({ className, children, ...props }: CollapsibleContentProps) {
  return (
    <CollapsibleContent
      data-slot="trace-collapsible-content"
      className="min-w-0"
      {...props}
    >
      <div
        data-slot="trace-collapsible-content-inner"
        className={cn(
          "mb-1 ml-[7px] mt-1.5 min-w-0 border-l border-border/80 pl-4 pr-1 text-[13px] leading-relaxed break-words text-muted-foreground",
          className,
        )}
      >
        {children}
      </div>
    </CollapsibleContent>
  );
}

export {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
};
