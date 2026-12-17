"use client";

import { useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Database, Loader2 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/components/ui/popover";
import { useGetDatasetsByUserIdQuery } from "@/core/api/datasetApi";
import { cn } from "@/shared/lib/utils";

/**
 * Chọn dataset trong kho của người dùng (GET /api/v1/datasets). Chọn xong thì
 * báo cho agent bằng một tin nhắn hiển thị.
 */
export default function DatasetPicker({
  trigger,
  disabled,
  onPick,
}: {
  trigger: (open: boolean) => ReactNode;
  disabled?: boolean;
  onPick: (dataset: { id: string; name: string }) => void;
}) {
  const t = useTranslations("Agent.dataset");
  const [open, setOpen] = useState(false);
  const query = useGetDatasetsByUserIdQuery("mine", { skip: !open });
  const datasets = query.data ?? [];

  return (
    <Popover open={open} onOpenChange={(next) => !disabled && setOpen(next)}>
      <PopoverTrigger asChild disabled={disabled}>
        {trigger(open)}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 overflow-hidden rounded-2xl border-border/80 p-0 shadow-lg">
        <div className="flex items-center gap-2 border-b border-border/70 bg-muted/35 px-3 py-2.5">
          <Database className="h-3.5 w-3.5 text-agent-primary-strong" aria-hidden />
          <p className="text-xs font-semibold text-foreground">{t("pickTitle")}</p>
        </div>
        <div className="max-h-64 overflow-y-auto p-1.5 scrollbar-thin">
          {query.isFetching && !datasets.length ? (
            <p className="flex items-center gap-1.5 px-2.5 py-3 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> {t("pickLoading")}
            </p>
          ) : query.isError ? (
            <p className="px-2.5 py-3 text-xs text-agent-error">{t("pickError")}</p>
          ) : !datasets.length ? (
            <p className="px-2.5 py-3 text-xs text-muted-foreground">{t("pickEmpty")}</p>
          ) : (
            <ul className="space-y-0.5">
              {datasets.map((dataset) => (
                <li key={dataset._id}>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onPick({ id: dataset._id, name: dataset.dataName });
                    }}
                    className={cn(
                      "agent-focus flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[13px] text-foreground transition-colors",
                      "hover:bg-muted/70",
                    )}
                  >
                    <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{dataset.dataName}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
