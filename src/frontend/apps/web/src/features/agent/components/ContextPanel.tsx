"use client";

import { KeyboardEvent, useId, useMemo, useRef, type ReactNode } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  ArrowRightLeft,
  ChevronRight,
  Database,
  ExternalLink,
  LayoutDashboard,
  Loader2,
  Settings2,
  Trophy,
  Workflow,
} from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia } from "@/shared/components/ui/empty";
import { Item, ItemContent, ItemGroup, ItemMedia } from "@/shared/components/ui/item";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import {
  useGetDatasetFeaturesQuery,
  useGetDatasetInfoQuery,
  useLazyGetDatasetDataPreviewQuery,
} from "@/core/api/datasetApi";
import { PROBLEM_TYPES, isProblemType, type ActiveDataset, type ChatItem, type ProblemType } from "../hooks/useAgentSession";
import { isJobActive, type ConfigView, type JobView } from "../lib/eventAdapter";
import { readDatasetPreview } from "../lib/datasetPreview";
import { formatScore, shortId } from "../lib/format";
import { card } from "../lib/ui";
import ConfigSummaryCard, { ValidationBadge } from "./ConfigSummaryCard";
import DatasetPicker from "./DatasetPicker";
import TrainingJobCard, { JobStatusBadge } from "./TrainingJobCard";

export type PanelTab = "overview" | "dataset" | "config" | "job" | "results";

const TABS: { id: PanelTab; icon: typeof Database }[] = [
  { id: "overview", icon: LayoutDashboard },
  { id: "dataset", icon: Database },
  { id: "config", icon: Settings2 },
  { id: "job", icon: Workflow },
  { id: "results", icon: Trophy },
];

function EmptyState({
  icon: Icon,
  children,
  action,
}: {
  icon: typeof Database;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Empty className="bg-card/60 px-4 py-8">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon />
        </EmptyMedia>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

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
    <div className="mt-3 max-h-64 overflow-auto rounded-xl border border-border/80 scrollbar-thin" tabIndex={0}>
      <table className="w-full text-left text-[11.5px]">
        <thead className="sticky top-0 bg-muted/85 backdrop-blur-sm">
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

function DatasetContextCard({
  dataset,
  config,
  busy,
  onProblemTypeChange,
  onPickDataset,
  rows,
  onRows,
}: {
  dataset: ActiveDataset;
  config: ConfigView | null;
  busy: boolean;
  onProblemTypeChange: (type: ProblemType) => void;
  onPickDataset: (dataset: { id: string; name: string }) => void;
  rows?: number;
  onRows: (rows: number) => void;
}) {
  const t = useTranslations("Agent.dataset");
  const tTypes = useTranslations("Agent.problemTypes");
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
    <section className={cn(card, "p-3.5")}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">{t("inUse")}</p>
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
              <ul className="mt-3 flex max-h-40 flex-wrap gap-1.5 overflow-y-auto scrollbar-thin">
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
              <PreviewTable key={dataset.id} datasetId={dataset.id} onRows={onRows} />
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

function OverviewRow({
  tab,
  icon: Icon,
  label,
  onSelect,
  children,
}: {
  tab: PanelTab;
  icon: typeof Database;
  label: string;
  onSelect: (tab: PanelTab) => void;
  children: ReactNode;
}) {
  const tTabs = useTranslations("Agent.panel.tabs");
  return (
    <Item
      asChild
      variant="outline"
      size="sm"
      className="group/overview cursor-pointer bg-card hover:border-agent-primary/35 hover:bg-card"
    >
      <button type="button" onClick={() => onSelect(tab)} className="w-full text-left">
        <ItemMedia
          variant="icon"
          className="text-muted-foreground transition-colors group-hover/overview:border-agent-primary/25 group-hover/overview:bg-agent-primary-soft group-hover/overview:text-agent-primary-strong"
        >
          <Icon aria-hidden />
        </ItemMedia>
        <ItemContent>
          <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
          <span className="truncate text-[13px] font-medium text-foreground">{children}</span>
          <span className="sr-only"> - {tTabs(tab)}</span>
        </ItemContent>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50 transition-transform group-hover/overview:translate-x-0.5 group-hover/overview:text-foreground" aria-hidden />
      </button>
    </Item>
  );
}

function Overview({
  dataset,
  datasetName,
  config,
  jobs,
  onSelect,
}: {
  dataset: ActiveDataset | null;
  datasetName?: string;
  config: ConfigView | null;
  jobs: JobView[];
  onSelect: (tab: PanelTab) => void;
}) {
  const t = useTranslations("Agent.panel.overview");
  const active = jobs.filter(isJobActive).length;
  const latestDone = jobs.find((job) => job.status === "completed");

  return (
    <ItemGroup className="gap-2">
      <OverviewRow tab="dataset" icon={Database} onSelect={onSelect} label={t("dataset")}>
        {dataset ? (
          <span className="font-semibold">{datasetName ?? dataset.name ?? `#${shortId(dataset.id)}`}</span>
        ) : (
          <span className="text-muted-foreground">{t("none")}</span>
        )}
      </OverviewRow>
      <OverviewRow tab="config" icon={Settings2} onSelect={onSelect} label={t("config")}>
        {config ? (
          <span className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <ValidationBadge valid={config.valid} />
            {config.config?.target && (
              <span className="font-mono text-xs text-muted-foreground">
                {config.config.target} · {config.config.metric_sort}
              </span>
            )}
          </span>
        ) : (
          <span className="text-muted-foreground">{t("none")}</span>
        )}
      </OverviewRow>
      <OverviewRow tab="job" icon={Workflow} onSelect={onSelect} label={t("jobs")}>
        {jobs.length ? (
          t("jobsSummary", { active, done: jobs.length - active })
        ) : (
          <span className="text-muted-foreground">{t("none")}</span>
        )}
      </OverviewRow>
      <OverviewRow tab="results" icon={Trophy} onSelect={onSelect} label={t("latestResult")}>
        {latestDone ? (
          <span className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <JobStatusBadge status={latestDone.status} />
            <span className="truncate font-semibold">{latestDone.bestModel ?? "—"}</span>
            <span className="font-mono text-xs text-muted-foreground">
              {latestDone.metric} {formatScore(latestDone.bestScore)}
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">{t("none")}</span>
        )}
      </OverviewRow>
    </ItemGroup>
  );
}

interface Props {
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  activeDataset: ActiveDataset | null;
  onActiveDatasetChange: (dataset: ActiveDataset) => void;
  onPickDataset: (dataset: { id: string; name: string }) => void;
  datasetRows: Record<string, number>;
  onDatasetRows: (datasetId: string, rows: number) => void;
  items: ChatItem[];
  jobs: Record<string, JobView>;
  busy: boolean;
  onSend: (text: string) => void;
  onRefreshed: (jobId: string, raw: Record<string, any>) => void;
  onActivated: (jobId: string) => void;
  onDeactivated: (jobId: string) => void;
  onSetAutoActivate: (jobId: string, enabled: boolean) => Promise<boolean>;
}

export default function ContextPanel({
  tab,
  onTabChange,
  activeDataset,
  onActiveDatasetChange,
  onPickDataset,
  datasetRows,
  onDatasetRows,
  items,
  jobs,
  busy,
  onSend,
  onRefreshed,
  onActivated,
  onDeactivated,
  onSetAutoActivate,
}: Props) {
  const t = useTranslations("Agent.panel");
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const uid = useId();
  const datasetInfo = useGetDatasetInfoQuery(activeDataset?.id ?? "", { skip: !activeDataset });

  const latestConfig = useMemo<ConfigView | null>(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind === "agent" && item.trace.configs.length) return item.trace.configs[item.trace.configs.length - 1];
    }
    return null;
  }, [items]);
  const datasetConfig = latestConfig && activeDataset && latestConfig.datasetId === activeDataset.id ? latestConfig : null;

  const jobList = Object.values(jobs).sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0));
  const completed = jobList.filter((job) => job.status === "completed");

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex((x) => x.id === tab);
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % TABS.length
        : event.key === "ArrowLeft"
          ? (index - 1 + TABS.length) % TABS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? TABS.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    onTabChange(TABS[next].id);
    tabRefs.current[TABS[next].id]?.focus();
  };

  return (
    <div className="flex h-full flex-col">
      {/* Thanh tab đồng bộ chiều cao h-12 với header trung tâm và sidebar */}
      <div className="flex h-12 shrink-0 items-center border-b border-border/70 px-2">
        <div
          role="tablist"
          aria-label={t("label")}
          onKeyDown={onKeyDown}
          className="flex w-full items-center gap-0.5 rounded-xl bg-muted/65 p-1"
        >
          {TABS.map(({ id, icon: Icon }) => {
            const active = tab === id;
            const label = t(`tabs.${id}`);
            return (
              <Tooltip key={id}>
                <TooltipTrigger asChild>
                  <button
                    ref={(el) => {
                      tabRefs.current[id] = el;
                    }}
                    id={`${uid}-tab-${id}`}
                    role="tab"
                    type="button"
                    aria-selected={active}
                    aria-controls={`${uid}-panel`}
                    aria-label={label}
                    tabIndex={active ? 0 : -1}
                    onClick={() => onTabChange(id)}
                    className={cn(
                      "agent-focus relative flex h-7 min-w-0 items-center justify-center gap-1.5 rounded-lg text-[11.5px] font-medium transition-all",
                      active
                        ? "shrink-0 bg-background px-2.5 text-foreground shadow-sm"
                        : "flex-1 px-1.5 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span className="relative shrink-0">
                      <Icon className="h-3.5 w-3.5" aria-hidden />
                      {id === "job" && jobList.some(isJobActive) && (
                        <span
                          className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full bg-agent-primary motion-safe:animate-pulse"
                          aria-hidden
                        />
                      )}
                    </span>
                    {active && <span className="truncate">{label}</span>}
                  </button>
                </TooltipTrigger>
                {!active && <TooltipContent side="bottom">{label}</TooltipContent>}
              </Tooltip>
            );
          })}
        </div>
      </div>

      <div
        id={`${uid}-panel`}
        role="tabpanel"
        aria-labelledby={`${uid}-tab-${tab}`}
        tabIndex={0}
        className="agent-focus min-h-0 flex-1 space-y-3 overflow-y-auto p-3 scrollbar-thin"
      >
        {tab === "overview" && (
          <Overview
            dataset={activeDataset}
            datasetName={datasetInfo.data?.data?.dataName}
            config={latestConfig}
            jobs={jobList}
            onSelect={onTabChange}
          />
        )}

        {tab === "dataset" &&
          (activeDataset ? (
            <DatasetContextCard
              key={activeDataset.id}
              dataset={activeDataset}
              config={datasetConfig}
              busy={busy}
              onProblemTypeChange={(problemType) => onActiveDatasetChange({ ...activeDataset, problemType })}
              onPickDataset={onPickDataset}
              rows={datasetRows[activeDataset.id]}
              onRows={(rows) => onDatasetRows(activeDataset.id, rows)}
            />
          ) : (
            <EmptyState
              icon={Database}
              action={
                <DatasetPicker
                  disabled={busy}
                  onPick={onPickDataset}
                  trigger={() => (
                    <Button type="button" variant="outline" size="sm" disabled={busy} className="rounded-full">
                      <Database className="h-3.5 w-3.5" aria-hidden />
                      <ChooseLabel />
                    </Button>
                  )}
                />
              }
            >
              {t("empty.dataset")}
            </EmptyState>
          ))}

        {tab === "config" &&
          (latestConfig ? (
            <>
              <ConfigSummaryCard view={latestConfig} />
              <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
                <ReadOnlyLabel />
              </p>
            </>
          ) : (
            <EmptyState icon={Settings2}>{t("empty.config")}</EmptyState>
          ))}

        {tab === "job" &&
          (jobList.length ? (
            jobList.map((job) => (
              <TrainingJobCard
                key={job.jobId}
                job={job}
                variant="compact"
                onRefreshed={onRefreshed}
                onSetAutoActivate={onSetAutoActivate}
              />
            ))
          ) : (
            <EmptyState icon={Workflow}>
              {t.rich("empty.job", {
                link: (chunks) => (
                  <Link href="/training-history" className="agent-focus rounded font-semibold text-agent-primary-strong hover:underline">
                    {chunks}
                  </Link>
                ),
              })}
            </EmptyState>
          ))}

        {tab === "results" &&
          (completed.length ? (
            completed.map((job) => (
              <TrainingJobCard
                key={job.jobId}
                job={job}
                busy={busy}
                onAsk={onSend}
                onRefreshed={onRefreshed}
                onActivated={onActivated}
                onDeactivated={onDeactivated}
                onSetAutoActivate={onSetAutoActivate}
              />
            ))
          ) : (
            <EmptyState icon={Trophy}>{t("empty.results")}</EmptyState>
          ))}
      </div>
    </div>
  );
}

function ChooseLabel() {
  const t = useTranslations("Agent.dataset");
  return <>{t("choose")}</>;
}

function ReadOnlyLabel() {
  const t = useTranslations("Agent.config");
  return <>{t("readOnly")}</>;
}
