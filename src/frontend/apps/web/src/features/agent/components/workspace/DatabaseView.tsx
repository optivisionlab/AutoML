"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, CheckCircle2, CirclePlus, Loader2, MoreHorizontal } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/shared/components/ui/alert-dialog";
import { Button } from "@/shared/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/shared/components/ui/dropdown-menu";
import { cn } from "@/shared/lib/utils";
import { getApiErrorMessage } from "@/core/api/baseApi";
import {
  useDeleteDatabaseConnectionMutation,
  useGetDatabaseConnectionsQuery,
  useTestDatabaseConnectionMutation,
  type DatabaseConnection,
} from "@/core/api/databaseConnectionApi";
import ConnectionExplorerDialog from "@/features/database-connections/components/ConnectionExplorerDialog";
import ConnectionForm, { type ConnectionSavedEvent } from "@/features/database-connections/components/ConnectionForm";
import { CONNECTION_TYPES, isConnectionType, supportsFreeQuery } from "@/features/database-connections/lib/connectionForm";
import { card } from "../../lib/ui";

export interface FormGuard {
  dirty: boolean;
  saving: boolean;
}

interface Props {
  /** Vì sao chưa gửi được tin nhắn cho agent (null = gửi được). */
  lockedReason: string | null;
  onSend: (text: string) => void;
  onPrefill: (text: string) => void;
  onGuardChange: (guard: FormGuard) => void;
}

type TestStatus = { state: "testing" } | { state: "ok"; count: number } | { state: "failed"; message: string };

const typeLabel = (dbType: string) => (isConnectionType(dbType) ? CONNECTION_TYPES[dbType].label : dbType);

/** Danh sách kết nối và form thêm / sửa. Mật khẩu chỉ đi từ form tới API kết nối, không qua chat. */
export default function DatabaseView({ lockedReason, onSend, onPrefill, onGuardChange }: Props) {
  const t = useTranslations("Agent.workspace.database");
  const tDb = useTranslations("DatabaseConnections");
  const errorText = (err: unknown) => getApiErrorMessage(err, tDb("toast.unknownError"));
  const { data: connections = [], isLoading, error, refetch } = useGetDatabaseConnectionsQuery();
  const [testConnection] = useTestDatabaseConnectionMutation();
  const [deleteConnection, { isLoading: deleting }] = useDeleteDatabaseConnectionMutation();

  // undefined: đang ở danh sách; null: thêm mới; có giá trị: đang sửa kết nối đó.
  const [editing, setEditing] = useState<DatabaseConnection | null | undefined>(undefined);
  // Kết nối vừa lưu hoặc vừa kiểm tra: hiện khung kết quả phía trên danh sách.
  const [current, setCurrent] = useState<DatabaseConnection | null>(null);
  const [statuses, setStatuses] = useState<Record<string, TestStatus>>({});
  const [exploring, setExploring] = useState<DatabaseConnection | null>(null);
  const [toDelete, setToDelete] = useState<DatabaseConnection | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Chỉ nhận kết quả của lần kiểm tra mới nhất: lần cũ (host cũ đang chờ hết giờ) về sau không được ghi đè.
  const testSeq = useRef<Record<string, number>>({});

  const [guard, setGuard] = useState<FormGuard>({ dirty: false, saving: false });
  const onDirtyChange = useCallback((dirty: boolean) => setGuard((prev) => ({ ...prev, dirty })), []);
  const onSavingChange = useCallback((saving: boolean) => setGuard((prev) => ({ ...prev, saving })), []);

  // Chưa có kết nối nào thì vào thẳng form. Ghi vào state để danh sách tải lại nền không gỡ form đang gõ dở.
  const noConnection = !isLoading && !error && connections.length === 0 && !current;
  useEffect(() => {
    if (noConnection) setEditing((prev) => (prev === undefined ? null : prev));
  }, [noConnection]);
  const showForm = editing !== undefined || noConnection;

  useEffect(() => {
    onGuardChange(showForm ? guard : { dirty: false, saving: false });
  }, [guard, showForm, onGuardChange]);
  useEffect(() => () => onGuardChange({ dirty: false, saving: false }), [onGuardChange]);

  const unsaved = showForm && guard.dirty;
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const runTest = async (connection: DatabaseConnection) => {
    const seq = (testSeq.current[connection.id] ?? 0) + 1;
    testSeq.current[connection.id] = seq;
    const finish = (status: TestStatus) => {
      if (testSeq.current[connection.id] === seq) setStatuses((prev) => ({ ...prev, [connection.id]: status }));
    };
    setCurrent(connection);
    finish({ state: "testing" });
    try {
      finish({ state: "ok", count: (await testConnection(connection.id).unwrap()).table_count });
    } catch (err) {
      finish({ state: "failed", message: errorText(err) });
    }
  };

  const onSaved = ({ connection, connectionChanged }: ConnectionSavedEvent) => {
    setEditing(undefined);
    setCurrent(connection);
    // Đã lưu xong: kiểm tra là bước riêng, thất bại thì sửa chính kết nối này chứ không tạo thêm.
    if (connectionChanged) void runTest(connection);
  };

  const confirmDelete = async () => {
    if (!toDelete) return;
    const { id } = toDelete;
    setDeleteError(null);
    try {
      await deleteConnection(id).unwrap();
      testSeq.current[id] = (testSeq.current[id] ?? 0) + 1;
      setStatuses((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setCurrent((prev) => (prev?.id === id ? null : prev));
    } catch (err) {
      setDeleteError(errorText(err));
    } finally {
      setToDelete(null);
    }
  };

  if (showForm) {
    return (
      <section className={cn(card, "mx-auto max-w-3xl overflow-hidden")}>
        <ConnectionForm
          key={editing?.id ?? "new"}
          connection={editing}
          onSaved={onSaved}
          onCancel={noConnection ? undefined : () => setEditing(undefined)}
          onDirtyChange={onDirtyChange}
          onSavingChange={onSavingChange}
          header={
            <header className="automl-dialog-header">
              <h2 className="text-base font-semibold text-foreground">
                {editing ? tDb("form.editTitle") : tDb("form.createTitle")}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {editing ? tDb("form.editDescription") : tDb("form.createDescription")}
              </p>
            </header>
          }
        />
      </section>
    );
  }

  const status = current ? statuses[current.id] : undefined;
  const statusText = (value: TestStatus | undefined) =>
    !value
      ? tDb("status.unknown")
      : value.state === "testing"
        ? tDb("status.testing")
        : value.state === "ok"
          ? tDb("status.ok", { count: value.count })
          : tDb("status.failed");
  const small = "h-8 rounded-full px-3 text-xs max-lg:h-11";

  return (
    <div className="mx-auto max-w-3xl space-y-3">
      {current && status && (
        <section className={cn(card, "space-y-2.5 p-3.5")}>
          <div role="status" className="flex items-start gap-2 text-sm">
            {status.state === "testing" ? (
              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-agent-primary motion-reduce:animate-none" aria-hidden />
            ) : status.state === "ok" ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-agent-success" aria-hidden />
            ) : (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-agent-error" aria-hidden />
            )}
            <div className="min-w-0">
              <p className="truncate font-semibold text-foreground" title={current.name}>{current.name}</p>
              <p className="text-xs text-muted-foreground">
                {status.state === "testing"
                  ? t("testing")
                  : status.state === "ok"
                    ? t("connected", { count: status.count })
                    : t("notConnected")}
              </p>
              {status.state === "failed" && <p className="mt-1 break-words text-xs text-agent-error">{status.message}</p>}
            </div>
          </div>
          {status.state === "failed" && (
            <div className="flex flex-wrap gap-1.5">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditing(current)} className={small}>{t("edit")}</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => void runTest(current)} className={small}>{t("testAgain")}</Button>
            </div>
          )}
          {status.state === "ok" &&
            (supportsFreeQuery(current.db_type) ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={lockedReason !== null}
                  onClick={() => onSend(tDb("agentPrompt.tables", { name: current.name }))}
                  className={cn(small, "bg-agent-primary font-semibold text-agent-primary-fg hover:bg-agent-primary/90")}
                >
                  {t("continue")}
                </Button>
                {lockedReason && <p className="text-xs text-muted-foreground">{lockedReason}</p>}
              </div>
            ) : (
              <div className="space-y-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setExploring(current)}
                  className={cn(small, "bg-agent-primary font-semibold text-agent-primary-fg hover:bg-agent-primary/90")}
                >
                  {t("browseImport")}
                </Button>
                <p className="text-xs text-muted-foreground">{t("importOnly")}</p>
              </div>
            ))}
        </section>
      )}

      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{t("saved")}</h2>
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing(null)} className={small}>
          <CirclePlus className="h-3.5 w-3.5" aria-hidden /> {tDb("add")}
        </Button>
      </div>
      {deleteError && <p role="alert" className="break-words text-xs text-agent-error">{deleteError}</p>}

      {isLoading ? (
        <div role="status" className="space-y-2">
          <span className="sr-only">{t("loading")}</span>
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-14 animate-pulse rounded-xl bg-muted/70 motion-reduce:animate-none" />
          ))}
        </div>
      ) : error && !connections.length ? (
        <div role="alert" className="space-y-2 text-xs text-agent-error">
          <p className="break-words">{tDb("loadFailed")} {errorText(error)}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => refetch()} className={small}>{tDb("retry")}</Button>
        </div>
      ) : (
        <ul className={cn(card, "divide-y divide-border/70 overflow-hidden")}>
          {connections.map((connection) => {
            const value = statuses[connection.id];
            return (
              <li key={connection.id} className="flex items-center gap-2 px-3.5 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <p className="truncate text-[13px] font-semibold text-foreground" title={connection.name}>{connection.name}</p>
                    <span
                      className={cn(
                        "shrink-0 text-[11px] font-medium",
                        value?.state === "ok" ? "text-agent-success" : value?.state === "failed" ? "text-agent-error" : "text-muted-foreground",
                      )}
                    >
                      {statusText(value)}
                    </span>
                  </div>
                  <p className="truncate text-xs text-muted-foreground" title={connection.database_label}>
                    {typeLabel(connection.db_type)} · {connection.database_label}
                  </p>
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={tDb("actions.open", { name: connection.name })}
                      className="shrink-0 rounded-lg text-muted-foreground max-lg:h-11 max-lg:w-11"
                    >
                      <MoreHorizontal className="h-4 w-4" aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="rounded-xl">
                    <DropdownMenuItem onSelect={() => void runTest(connection)}>{tDb("actions.test")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setExploring(connection)}>{tDb("actions.browse")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setEditing(connection)}>{tDb("actions.edit")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setToDelete(connection)} className="text-agent-error focus:text-agent-error">
                      {tDb("actions.delete")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            );
          })}
        </ul>
      )}

      <ConnectionExplorerDialog
        open={exploring !== null}
        onOpenChange={(open) => !open && setExploring(null)}
        connection={exploring}
        onAskAgent={(prompt) => {
          setExploring(null);
          onPrefill(prompt);
        }}
      />
      <AlertDialog open={toDelete !== null} onOpenChange={(open) => !open && !deleting && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tDb("deleteDialog.title")}</AlertDialogTitle>
            <AlertDialogDescription>{tDb("deleteDialog.description", { name: toDelete?.name ?? "" })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tDb("deleteDialog.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              {tDb("deleteDialog.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
