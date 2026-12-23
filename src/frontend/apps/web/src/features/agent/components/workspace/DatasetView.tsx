"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowRightLeft, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";
import {
  useGetDatasetFeaturesQuery,
  useGetDatasetInfoQuery,
  useLazyGetDatasetDataPreviewQuery,
} from "@/core/api/datasetApi";
import { PROBLEM_TYPES, isProblemType, type ActiveDataset, type ProblemType } from "../../hooks/useAgentSession";
import type { ConfigView } from "../../lib/eventAdapter";
import { readDatasetPreview } from "../../lib/datasetPreview";
import { shortId } from "../../lib/format";
import { card } from "../../lib/ui";
import DatasetPicker from "../DatasetPicker";

/** Bảng xem trước: chỉ tải khi người dùng bấm, giới hạn vài dòng. */
function PreviewTable({ datasetId, onRows }: { datasetId: string; onRows?: (rows: number) => void }) {
  const t = useTranslations("Agent.dataset");
  const [load, { data, isFetching, isError }] = useLazyGetDatasetDataPreviewQuery();
  const rows = readDatasetPreview(data).records.slice(0, 10);
  const columns = rows.length ? Object.keys(rows[0]) : [];

  if (!data && !isFetching && !isError) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={async () => {
          const result = await load({ datasetId, numRows: 10 }).unwrap().catch(() => null);
          const total = readDatasetPreview(result).rows;
          if (typeof total === "number") onRows?.(total);
        }}
        className="mt-3 h-8 w-full rounded-xl text-xs"
      >
        {t("preview")}
      </Button>
    );
  }
  if (isFetching) {
    return (
      <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
        <span className="shimmer">{t("previewLoading")}</span>
      </p>
    );
  }
  if (isError) return <p className="mt-3 text-xs text-agent-error">{t("previewError")}</p>;
  if (!rows.length) return <p className="mt-3 text-xs text-muted-foreground">{t("previewEmpty")}</p>;

  return (
    <div className="mt-3 max-h-[60vh] overflow-auto rounded-xl border border-border/80 scrollbar-thin" tabIndex={0}>
      <table className="w-full text-left text-[11.5px]">
        <thead className="sticky top-0 bg-muted">
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col" className="whitespace-nowrap px-2.5 py-1.5 font-semibold text-foreground">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-border/60 hover:bg-muted/35">
              {columns.map((c) => (
                <td key={c} className="max-w-[160px] truncate whitespace-nowrap px-2.5 py-1.5 text-muted-foreground">
                  {String(row[c] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface Props {
  dataset: ActiveDataset;
  /** Cuộc trò chuyện đang dùng dataset này. */
  inUse: boolean;
  config: ConfigView | null;
  busy: boolean;
  onProblemTypeChange: (type: ProblemType) => void;
  onPickDataset: (dataset: { id: string; name: string }) => void;
}

/** Thông tin, danh sách cột và dữ liệu mẫu của một dataset. */
export default function DatasetView({ dataset, inUse, config, busy, onProblemTypeChange, onPickDataset }: Props) {
  const t = useTranslations("Agent.dataset");
  const tTypes = useTranslations("Agent.problemTypes");
  const tView = useTranslations("Agent.workspace.dataset");
  const [rows, setRows] = useState<number>();
  const configured = config?.config?.problem_type;
  const problemType: ProblemType = dataset.problemType ?? (isProblemType(configured) ? configured : "classification");
  const info = useGetDatasetInfoQuery(dataset.id);
  const features = useGetDatasetFeaturesQuery({ datasetId: dataset.id, problemType });

  const name = info.data?.data?.dataName ?? dataset.name;
  const columns = useMemo(() => {
    const raw = features.data?.data as unknown as Record<string, unknown> | undefined;
    const map = (raw && typeof raw.features === "object" ? raw.features : raw) as Record<string, boolean> | undefined;
    return map ? Object.entries(map) : null;
  }, [features.data]);
  const targets = columns?.filter(([, ok]) => ok).map(([c]) => c) ?? [];
  const target = config?.config?.target as string | undefined;
  const featureCount = Array.isArray(config?.config?.list_feature) ? config!.config!.list_feature.length : undefined;

  const infoStatus = (info.error as { status?: unknown } | undefined)?.status;
  const featureStatus = (features.error as { status?: unknown } | undefined)?.status;
  const denied = infoStatus === 401 || infoStatus === 403 || featureStatus === 401 || featureStatus === 403;
  const missing = infoStatus === 404;

  return (
    <section className={cn(card, "mx-auto max-w-4xl p-3.5")}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">{inUse ? t("inUse") : tView("title")}</p>
          <p className="mt-0.5 truncate text-sm font-semibold text-foreground">
            {name ?? (info.isLoading ? t("loading") : "—")}
          </p>
          <p className="font-mono text-[11px] text-muted-foreground" title={dataset.id}>
            #{shortId(dataset.id, 10)}
          </p>
        </div>
        <DatasetPicker
          disabled={busy}
          onPick={onPickDataset}
          trigger={() => (
            <Button type="button" variant="outline" size="sm" disabled={busy} className="h-7 shrink-0 rounded-full px-2.5 text-xs">
              <ArrowRightLeft className="h-3 w-3" aria-hidden /> {t("change")}
            </Button>
          )}
        />
      </div>

      {denied ? (
        <p className="mt-3 text-xs text-agent-error">{t("noPermission")}</p>
      ) : missing ? (
        <p className="mt-3 text-xs text-agent-error">{t("notFound")}</p>
      ) : (
        <>
          <fieldset className="mt-3">
            <legend className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t("problemType")}
            </legend>
            <div className="mt-1.5 flex rounded-xl bg-muted/65 p-0.5">
              {PROBLEM_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  aria-pressed={problemType === type}
                  onClick={() => onProblemTypeChange(type)}
                  className={cn(
                    "agent-focus flex-1 rounded-lg px-2 py-1 text-[11.5px] font-medium transition-all",
                    problemType === type
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tTypes(type)}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{tView("typeNote")}</p>
          </fieldset>

          <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-xl bg-muted/45 px-2.5 py-2">
              <dt className="text-[10.5px] text-muted-foreground">{t("currentTarget")}</dt>
              <dd className="mt-0.5 truncate font-semibold text-foreground">{target ?? t("notSet")}</dd>
            </div>
            <div className="rounded-xl bg-muted/45 px-2.5 py-2">
              <dt className="text-[10.5px] text-muted-foreground">{t("featureCount")}</dt>
              <dd className="mt-0.5 font-semibold tabular-nums text-foreground">{featureCount ?? t("notSet")}</dd>
            </div>
            {columns && (
              <>
                <div className="rounded-xl bg-muted/45 px-2.5 py-2">
                  <dt className="text-[10.5px] text-muted-foreground">{t("columns")}</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-foreground">{columns.length}</dd>
                </div>
                <div className="rounded-xl bg-muted/45 px-2.5 py-2">
                  <dt className="text-[10.5px] text-muted-foreground">{t("targets")}</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-foreground">{targets.length}</dd>
                </div>
              </>
            )}
            {typeof rows === "number" && (
              <div className="col-span-2 rounded-xl bg-muted/45 px-2.5 py-2">
                <dt className="text-[10.5px] text-muted-foreground">{t("rows")}</dt>
                <dd className="mt-0.5 font-semibold tabular-nums text-foreground">{rows.toLocaleString()}</dd>
              </div>
            )}
          </dl>

          {features.isFetching && !columns ? (
            <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
              <span className="shimmer">{t("readingSchema")}</span>
            </p>
          ) : !columns ? (
            <p className="mt-3 text-xs text-muted-foreground">{t("noSchema")}</p>
          ) : (
            <>
              <ul className="mt-3 flex max-h-60 flex-wrap gap-1.5 overflow-y-auto scrollbar-thin">
                {columns.map(([column, canBeTarget]) => (
                  <li
                    key={column}
                    className={cn(
                      "rounded-md border px-1.5 py-0.5 font-mono text-[11px]",
                      column === target && "ring-2 ring-agent-primary ring-offset-1 ring-offset-card",
                      canBeTarget
                        ? "border-agent-primary/25 bg-agent-primary-soft text-agent-primary-strong"
                        : "border-border/60 bg-muted/60 text-muted-foreground",
                    )}
                  >
                    {column}
                    {canBeTarget && <span className="sr-only"> ({t("targets")})</span>}
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{t("legend")}</p>
              <PreviewTable key={dataset.id} datasetId={dataset.id} onRows={setRows} />
            </>
          )}
        </>
      )}

      <Link
        href={`/my-datasets/${dataset.id}`}
        className="agent-focus mt-3 inline-flex items-center gap-1 rounded text-xs font-medium text-agent-primary-strong hover:underline"
      >
        {t("openPage")} <ExternalLink className="h-3 w-3" aria-hidden />
      </Link>
    </section>
  );
}
