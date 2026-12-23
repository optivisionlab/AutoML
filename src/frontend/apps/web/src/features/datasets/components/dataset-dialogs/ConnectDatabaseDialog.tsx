"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Cable, ChevronRight, CirclePlus, Database, Search } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import { Button } from "@/shared/components/ui/button";
import AppLoading from "@/shared/components/common/AppLoading";
import { getApiErrorMessage } from "@/core/api/baseApi";
import {
  type DatabaseConnection,
  useGetDatabaseConnectionsQuery,
} from "@/core/api/databaseConnectionApi";
import ConnectionExplorerDialog from "@/features/database-connections/components/ConnectionExplorerDialog";
import ConnectionFormDialog, {
  type ConnectionSavedEvent,
} from "@/features/database-connections/components/ConnectionFormDialog";
import {
  CONNECTION_TYPES,
  isConnectionType,
} from "@/features/database-connections/lib/connectionForm";

type ConnectDatabaseDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: () => void;
};

const typeLabel = (dbType: string) =>
  isConnectionType(dbType) ? CONNECTION_TYPES[dbType].label : dbType;

/**
 * Unified database import picker for /my-datasets: pick a saved connection (or create one)
 * and reuse ConnectionExplorerDialog + ConnectionFormDialog shared with /database-connections
 * and the AI Agent.
 */
export default function ConnectDatabaseDialog({
  open,
  onOpenChange,
  onSuccess,
}: ConnectDatabaseDialogProps) {
  const t = useTranslations("DatabaseConnections");
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [exploring, setExploring] = useState<DatabaseConnection | null>(null);

  const {
    data: connections = [],
    isLoading,
    error,
    refetch,
  } = useGetDatabaseConnectionsQuery(undefined, {
    skip: !open,
  });

  useEffect(() => {
    if (!open) {
      setSearch("");
      setFormOpen(false);
      setExploring(null);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return connections;
    return connections.filter((c) =>
      [c.name, c.description, c.database_label, typeLabel(c.db_type)]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(keyword),
    );
  }, [connections, search]);

  const handleSaved = ({ connection }: ConnectionSavedEvent) => {
    setFormOpen(false);
    setExploring(connection);
  };

  const handleAskAgent = (prompt: string) => {
    setExploring(null);
    onOpenChange(false);
    router.push(`/agent?prompt=${encodeURIComponent(prompt)}`);
  };

  const handleExplorerClose = (nextOpen: boolean) => {
    if (!nextOpen) {
      setExploring(null);
    }
  };

  const handleImported = () => {
    onSuccess?.();
    setExploring(null);
    onOpenChange(false);
  };

  const showPicker = open && !formOpen && !exploring;

  return (
    <>
      <Dialog open={showPicker} onOpenChange={onOpenChange}>
        <DialogContent className="automl-dialog-content flex max-h-[calc(100dvh-2rem)] max-w-2xl flex-col gap-0">
          <DialogHeader className="automl-dialog-header shrink-0">
            <div className="automl-dialog-kicker">
              <Database className="h-5 w-5" />
            </div>
            <DialogTitle className="automl-dialog-title mt-2">
              {t("picker.title")}
            </DialogTitle>
            <DialogDescription className="automl-dialog-description">
              {t("picker.description")}
            </DialogDescription>
          </DialogHeader>

          <div className="automl-dialog-body flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
            <label className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("searchPlaceholder")}
                aria-label={t("searchPlaceholder")}
                className="automl-dialog-input h-10 w-full !pl-10"
              />
            </label>

            {isLoading ? (
              <div className="py-6">
                <AppLoading />
              </div>
            ) : error ? (
              <div className="automl-state-panel space-y-2">
                <p className="font-bold">{t("loadFailed")}</p>
                <p className="break-words text-sm">{getApiErrorMessage(error, t("toast.unknownError"))}</p>
                <Button type="button" size="sm" variant="outline" onClick={() => refetch()}>
                  {t("retry")}
                </Button>
              </div>
            ) : connections.length === 0 ? (
              <div className="automl-state-panel flex flex-col items-center gap-3 py-8 text-center">
                <Cable className="h-6 w-6 text-automl-blue" />
                <p className="font-bold">{t("empty.title")}</p>
                <p className="max-w-md text-sm text-[var(--automl-data-muted)]">{t("empty.body")}</p>
                <Button
                  type="button"
                  className="automl-action-primary gap-2"
                  onClick={() => setFormOpen(true)}
                >
                  <CirclePlus className="h-4 w-4" />
                  {t("add")}
                </Button>
              </div>
            ) : filtered.length === 0 ? (
              <div className="automl-state-panel">{t("noMatch")}</div>
            ) : (
              <ul className="space-y-2">
                {filtered.map((connection) => (
                  <li key={connection.id}>
                    <button
                      type="button"
                      onClick={() => setExploring(connection)}
                      className="flex w-full items-center justify-between gap-3 rounded-2xl border border-[var(--automl-data-card-border)] p-3 text-left transition hover:border-automl-blue/50 hover:bg-[var(--automl-table-row-hover)]"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-automl-blue-soft text-xs font-black text-automl-blue">
                          {(connection.name || "DB").slice(0, 2).toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate font-bold">{connection.name}</p>
                          <p className="truncate font-mono text-xs text-[var(--automl-data-muted)]">
                            {typeLabel(connection.db_type)} · {connection.database_label}
                          </p>
                        </div>
                      </div>
                      <ChevronRight className="h-4 w-4 shrink-0 text-[var(--automl-data-muted)]" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <DialogFooter className="automl-dialog-footer shrink-0 justify-between gap-2">
            {connections.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                className="gap-2"
                onClick={() => setFormOpen(true)}
              >
                <CirclePlus className="h-4 w-4" />
                {t("add")}
              </Button>
            ) : (
              <div />
            )}
            <Button
              type="button"
              variant="outline"
              className="automl-dialog-button-muted"
              onClick={() => onOpenChange(false)}
            >
              {t("form.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConnectionFormDialog
        open={open && formOpen}
        onOpenChange={setFormOpen}
        onSaved={handleSaved}
      />

      <ConnectionExplorerDialog
        open={open && !!exploring}
        onOpenChange={handleExplorerClose}
        connection={exploring}
        onAskAgent={handleAskAgent}
        onImported={handleImported}
      />
    </>
  );
}
