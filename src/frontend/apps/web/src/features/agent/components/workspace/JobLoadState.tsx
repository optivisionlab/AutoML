"use client";

import { useTranslations } from "next-intl";
import { AlertCircle, RefreshCw } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { useApiErrorText } from "../useApiErrorText";
import StatePanel from "./StatePanel";

/** Chưa có dữ liệu job: khung chờ, hoặc lý do không tải được. Khung chờ cao bằng sơ đồ để không nhảy khi dữ liệu về. */
export default function JobLoadState({
  error,
  permanentError,
  isFetching,
  onRetry,
  onClose,
}: {
  error: unknown;
  permanentError: boolean;
  isFetching: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("Agent.workspace.job");
  const errorText = useApiErrorText();

  if (!error) {
    return (
      <div role="status" className="space-y-3">
        <span className="sr-only">{t("loading")}</span>
        <div className="h-6 w-48 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
        <div className="h-[540px] animate-pulse rounded-2xl bg-muted/70 motion-reduce:animate-none" />
      </div>
    );
  }
  const status = (error as { status?: unknown }).status;
  return (
    <StatePanel
      icon={AlertCircle}
      action={
        permanentError ? (
          <Button type="button" variant="outline" size="sm" onClick={onClose} className="rounded-full max-lg:h-11">
            {t("closeTab")}
          </Button>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={isFetching} className="rounded-full max-lg:h-11">
            <RefreshCw className={isFetching ? "h-3.5 w-3.5 animate-spin motion-reduce:animate-none" : "h-3.5 w-3.5"} aria-hidden />
            {t("retry")}
          </Button>
        )
      }
    >
      {status === 404 ? t("notFound") : status === 403 ? t("forbidden") : t("loadFailed", { detail: errorText(error) })}
    </StatePanel>
  );
}
