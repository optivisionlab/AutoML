"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, Bot, Download, Loader2, Search, Table2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import AppLoading from "@/shared/components/common/AppLoading";
import { useToast } from "@/shared/hooks/use-toast";
import { cn } from "@/shared/lib/utils";
import { getApiErrorMessage } from "@/core/api/baseApi";
import {
  type DatabaseConnection,
  useDescribeDatabaseTableMutation,
  useGetDatabaseConnectionTablesQuery,
  useImportDatabaseConnectionTablesMutation,
} from "@/core/api/databaseConnectionApi";
import {
  LIMITS,
  MAX_IMPORT_TABLES,
  columnLabel,
  formatCell,
  supportsFreeQuery,
} from "../lib/connectionForm";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connection: DatabaseConnection | null;
  /** Open AI Agent with a pre-filled prompt (user confirms send). */
  onAskAgent: (prompt: string) => void;
  /** Optional callback triggered after at least one table is imported. */
  onImported?: () => void;
};

/**
 * Browse tables from a saved connection, inspect schema/sample rows, and batch-import
 * selected tables into datasets. Shared by /database-connections and /my-datasets.
 */
export default function ConnectionExplorerDialog({
  open,
  onOpenChange,
  connection,
  onAskAgent,
  onImported,
}: Props) {
  const t = useTranslations("DatabaseConnections");
  const { toast } = useToast();
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [checkedTables, setCheckedTables] = useState<string[]>([]);
  const [datasetNames, setDatasetNames] = useState<Record<string, string>>({});

  const connectionId = connection?.id ?? "";
  const {
    data: tables = [],
    isFetching: tablesLoading,
    error: tablesError,
    refetch: refetchTables,
  } = useGetDatabaseConnectionTablesQuery(connectionId, {
    skip: !open || !connectionId,
    refetchOnMountOrArgChange: true,
  });
  const [describe, describeState] = useDescribeDatabaseTableMutation();
  const [importTables, { isLoading: importing }] = useImportDatabaseConnectionTablesMutation();

  // `reset` changes identity on every mutation call: store latest in ref so clearing only runs on open/switch.
  const resetDescribeRef = useRef(describeState.reset);
  resetDescribeRef.current = describeState.reset;
  useEffect(() => {
    setFilter("");
    setSelected(null);
    setCheckedTables([]);
    setDatasetNames({});
    resetDescribeRef.current();
  }, [open, connectionId]);

  const visibleTables = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    return keyword ? tables.filter((tbl) => tbl.name.toLowerCase().includes(keyword)) : tables;
  }, [tables, filter]);

  const maxSelectable = Math.min(tables.length, MAX_IMPORT_TABLES);
  const allMaxSelected = maxSelectable > 0 && checkedTables.length >= maxSelectable;
  const hasMissingDatasetName = checkedTables.some((name) => !(datasetNames[name] || "").trim());
  const canFreeQuery = connection ? supportsFreeQuery(connection.db_type) : true;

  const pickTable = (table: string) => {
    if (!connectionId || table === selected) return;
    setSelected(table);
    describe({ id: connectionId, table, sample_rows: 5 });
  };

  const toggleTable = (table: string) => {
    if (checkedTables.includes(table)) {
      setCheckedTables((prev) => prev.filter((item) => item !== table));
      return;
    }
    if (checkedTables.length >= MAX_IMPORT_TABLES) {
      toast({
        title: t("explorer.maxTables", { max: MAX_IMPORT_TABLES }),
        variant: "destructive",
      });
      return;
    }
    setCheckedTables((prev) => [...prev, table]);
    setDatasetNames((prev) => (prev[table] !== undefined ? prev : { ...prev, [table]: table.slice(0, LIMITS.datasetName) }));
  };

  const toggleAllTables = () => {
    if (allMaxSelected) {
      setCheckedTables([]);
      return;
    }
    const next = tables.slice(0, MAX_IMPORT_TABLES).map((tbl) => tbl.name);
    setCheckedTables(next);
    setDatasetNames((prev) => {
      const updated = { ...prev };
      for (const name of next) {
        if (updated[name] === undefined) updated[name] = name.slice(0, LIMITS.datasetName);
      }
      return updated;
    });
  };

  const handleImport = async () => {
    if (!connection || importing || checkedTables.length === 0 || hasMissingDatasetName) return;
    try {
      const result = await importTables({
        id: connection.id,
        payload: {
          tables: checkedTables.map((table_name) => ({
            table_name,
            data_name: (datasetNames[table_name] || "").trim(),
          })),
        },
      }).unwrap();

      if (result.total_imported === 0) {
        toast({
          title: t("explorer.importFailed"),
          description: result.failed.map((item) => `${item.table_name} (${item.error})`).join("; "),
          variant: "destructive",
          duration: 8000,
        });
        return;
      }

      if (result.total_failed > 0) {
        toast({
          title: t("explorer.importPartial", {
            imported: result.total_imported,
            total: result.total_requested,
          }),
          description: result.failed.map((item) => `${item.table_name} (${item.error})`).join("; "),
          duration: 8000,
        });
      } else {
        toast({
          title: t("explorer.importSuccess", { count: result.total_imported }),
          className: "bg-green-100 text-green-800 border border-green-300",
          duration: 4000,
        });
      }

      onImported?.();
      if (result.total_failed === 0) {
        onOpenChange(false);
      } else {
        setCheckedTables(result.failed.map((item) => item.table_name));
      }
    } catch (error) {
      toast({
        title: t("explorer.importFailed"),
        description: getApiErrorMessage(error, t("toast.unknownError")),
        variant: "destructive",
        duration: 6000,
      });
    }
  };

  const description = describeState.data?.table === selected ? describeState.data : undefined;
  const columns = useMemo(() => description?.columns ?? [], [description]);
  const rows = useMemo(() => description?.rows ?? [], [description]);
  const rowKeys = useMemo(() => {
    const names = columns.map((c) => columnLabel(c).name);
    return names.length > 0 ? names : Object.keys(rows[0] ?? {});
  }, [columns, rows]);

  return (
    <Dialog open={open} onOpenChange={(next) => !importing && onOpenChange(next)}>
      <DialogContent className="automl-dialog-content flex max-h-[calc(100dvh-2rem)] max-w-5xl flex-col gap-0">
        <DialogHeader className="automl-dialog-header shrink-0">
          <div className="automl-dialog-kicker">
            <Table2 className="h-5 w-5" />
          </div>
          <DialogTitle className="automl-dialog-title mt-2 break-words">
            {t("explorer.title", { name: connection?.name ?? "" })}
          </DialogTitle>
          <DialogDescription className="automl-dialog-description">
            {connection?.database_label} · {canFreeQuery ? t("explorer.description") : t("form.importOnlyNote")}
          </DialogDescription>
        </DialogHeader>

        <div className="automl-dialog-body grid min-h-0 flex-1 gap-4 overflow-y-auto md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
          {/* Table list with multi-select checkboxes */}
          <div className="flex min-h-0 flex-col gap-2">
            <label className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={t("explorer.filter")}
                aria-label={t("explorer.filter")}
                className="automl-dialog-input h-10 w-full !pl-10"
              />
            </label>
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[var(--automl-data-muted)]">
              <span>{t("explorer.tableCount", { count: tables.length })}</span>
              {tables.length > 0 && (
                <button
                  type="button"
                  onClick={toggleAllTables}
                  className="text-automl-blue hover:underline"
                >
                  {allMaxSelected ? t("explorer.clearSelection") : t("explorer.selectAll", { max: maxSelectable })}
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-[var(--automl-data-card-border)] max-md:max-h-56">
              {tablesLoading ? (
                <div className="p-4">
                  <AppLoading />
                </div>
              ) : tablesError ? (
                <div className="space-y-2 p-3 text-sm text-red-600 dark:text-red-400">
                  <p className="font-bold">{t("explorer.loadFailed")}</p>
                  <p className="break-words text-xs">{getApiErrorMessage(tablesError, "")}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => refetchTables()}>
                    {t("retry")}
                  </Button>
                </div>
              ) : tables.length === 0 ? (
                <p className="p-3 text-sm text-[var(--automl-data-muted)]">{t("explorer.noTables")}</p>
              ) : (
                <ul className="space-y-0.5 p-1">
                  {visibleTables.map((tbl) => {
                    const isChecked = checkedTables.includes(tbl.name);
                    return (
                      <li key={tbl.name} className="flex items-center gap-1.5 rounded-lg px-1.5 hover:bg-[var(--automl-table-row-hover)]">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleTable(tbl.name)}
                          aria-label={t("explorer.selectTable", { name: tbl.name })}
                          className="h-4 w-4 shrink-0 cursor-pointer accent-automl-blue"
                        />
                        <button
                          type="button"
                          onClick={() => pickTable(tbl.name)}
                          aria-current={selected === tbl.name}
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-2 text-left text-sm font-semibold transition",
                            selected === tbl.name && "bg-automl-blue-soft text-automl-blue",
                          )}
                        >
                          <Table2 className="h-3.5 w-3.5 shrink-0" />
                          <span className="min-w-0 truncate" title={tbl.name}>
                            {tbl.name}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* Right pane: selected dataset names + schema/sample preview */}
          <div className="min-h-0 min-w-0 space-y-4 overflow-y-auto">
            {checkedTables.length > 0 && (
              <section className="space-y-2 rounded-xl border border-[var(--automl-data-card-border)] bg-slate-50/70 p-3 dark:bg-white/5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-black">
                    {t("explorer.selectedTitle", { count: checkedTables.length })}
                  </h3>
                  {hasMissingDatasetName && (
                    <span className="text-xs font-semibold text-destructive">
                      {t("explorer.missingDatasetName")}
                    </span>
                  )}
                </div>
                <div className="max-h-40 space-y-2 overflow-y-auto pr-1">
                  {checkedTables.map((tableName) => (
                    <div key={tableName} className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                      <span className="truncate font-mono text-xs font-semibold" title={tableName}>
                        {tableName}
                      </span>
                      <Input
                        className="automl-dialog-input h-8 text-xs"
                        value={datasetNames[tableName] ?? ""}
                        maxLength={LIMITS.datasetName}
                        placeholder={t("explorer.datasetNamePlaceholder")}
                        aria-label={t("explorer.datasetNameAria", { name: tableName })}
                        onChange={(e) =>
                          setDatasetNames((prev) => ({ ...prev, [tableName]: e.target.value }))
                        }
                      />
                    </div>
                  ))}
                </div>
              </section>
            )}

            {!selected ? (
              <div className="automl-state-panel">{t("explorer.pickTable")}</div>
            ) : describeState.isLoading ? (
              <div className="flex items-center gap-2 p-4 text-sm text-[var(--automl-data-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                {selected}
              </div>
            ) : describeState.error ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-bold">{t("explorer.describeFailed")}</p>
                  <p className="break-words">{getApiErrorMessage(describeState.error, "")}</p>
                </div>
              </div>
            ) : description ? (
              <>
                <section className="space-y-2">
                  <h3 className="text-sm font-black">
                    {t("explorer.columns")} · <span className="font-mono">{description.table}</span>
                  </h3>
                  <div className="overflow-x-auto rounded-xl border border-[var(--automl-data-card-border)]">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-[var(--automl-table-header-bg)] text-xs uppercase tracking-wide text-[var(--automl-data-muted)]">
                        <tr>
                          <th className="px-3 py-2">{t("explorer.columnName")}</th>
                          <th className="px-3 py-2">{t("explorer.columnType")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {columns.map((column, index) => {
                          const { name, type } = columnLabel(column);
                          return (
                            <tr key={`${name}-${index}`} className="border-t border-[var(--automl-data-card-border)]">
                              <td className="px-3 py-1.5 font-mono font-semibold">{name}</td>
                              <td className="px-3 py-1.5 font-mono text-[var(--automl-data-muted)]">{type}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {description.omitted_columns ? (
                    <p className="text-xs text-[var(--automl-data-muted)]">
                      {t("explorer.omitted", { count: description.omitted_columns })}
                    </p>
                  ) : null}
                </section>

                <section className="space-y-2">
                  <h3 className="text-sm font-black">{t("explorer.sampleRows")}</h3>
                  {rows.length === 0 ? (
                    <p className="text-sm text-[var(--automl-data-muted)]">{t("explorer.noRows")}</p>
                  ) : (
                    <div className="overflow-x-auto rounded-xl border border-[var(--automl-data-card-border)]">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-[var(--automl-table-header-bg)] text-[var(--automl-data-muted)]">
                          <tr>
                            {rowKeys.map((key) => (
                              <th key={key} className="whitespace-nowrap px-3 py-2 font-mono">
                                {key}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((row, index) => (
                            <tr key={index} className="border-t border-[var(--automl-data-card-border)]">
                              {rowKeys.map((key) => {
                                const value = row[key];
                                return (
                                  <td
                                    key={key}
                                    className={cn(
                                      "max-w-[16rem] truncate whitespace-nowrap px-3 py-1.5 font-mono",
                                      (value === null || value === undefined) && "italic text-[var(--automl-data-muted)]",
                                    )}
                                    title={formatCell(value, 1000)}
                                  >
                                    {formatCell(value)}
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            ) : null}
          </div>
        </div>

        <DialogFooter className="automl-dialog-footer shrink-0 flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="automl-dialog-button-muted"
            disabled={importing}
            onClick={() => onOpenChange(false)}
          >
            {t("explorer.close")}
          </Button>
          {connection && canFreeQuery && (
            <Button
              type="button"
              variant="outline"
              className="gap-2"
              disabled={importing}
              onClick={() =>
                onAskAgent(
                  selected
                    ? t("agentPrompt.table", { name: connection.name, table: selected })
                    : t("agentPrompt.tables", { name: connection.name }),
                )
              }
            >
              <Bot className="h-4 w-4" />
              {selected ? t("explorer.askAgent") : t("actions.askAgent")}
            </Button>
          )}
          {connection && (
            <Button
              type="button"
              className="automl-action-primary gap-2"
              disabled={importing || checkedTables.length === 0 || hasMissingDatasetName}
              onClick={() => void handleImport()}
            >
              {importing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              {importing
                ? t("explorer.importing")
                : t("explorer.importSelected", { count: checkedTables.length })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
