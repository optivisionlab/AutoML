"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslations } from "next-intl";
import {
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/shared/components/ui/empty";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/shared/components/ui/sheet";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/shared/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/shared/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import { deleteSession, listSessions, renameSession } from "../lib/agentApi";
import {
  ACTIVE_POLL_MS,
  MAX_TITLE_LENGTH,
  PAGE_SIZE,
  clampTitle,
  filterSessions,
  groupSessions,
  listErrorStatus,
  markNewResults,
  mergePage,
  refreshLimit,
  replaceList,
  type ResultMarks,
  type SessionGroups,
  type SessionListStatus,
} from "../lib/sessions";
import { SessionNotFoundError, SessionsApiError, type SessionSummary } from "../lib/sessionsApi";

interface Props {
  token: string;
  /** Phiên đang mở (được tô sáng). */
  sessionId: string | null;
  /** Đổi khi server cấp phiên mới hoặc một lượt kết thúc: làm mới danh sách. */
  historyRevision: number;
  /** Điểm vào duy nhất để mở / bỏ phiên (agent.openSession). Thanh bên không tự ghi URL. */
  onOpenSession: (id: string | null) => void;
  onNewChat: () => void;
  newChatDisabled: boolean;
  /** Ngăn kéo trên màn nhỏ (dưới lg). */
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
  /** Vùng thao tác đang mở: thanh bên nhường chỗ ở mọi cỡ màn hình, danh sách mở bằng ngăn kéo. */
  drawerOnly?: boolean;
}

type Status = SessionListStatus;

const GROUPS: { key: keyof SessionGroups; label: string }[] = [
  { key: "today", label: "groupToday" },
  { key: "week", label: "groupWeek" },
  { key: "month", label: "groupMonth" },
  { key: "older", label: "groupOlder" },
];

/** Thanh bên danh sách phiên: tích hợp liền khối trong studio shell theo phong cách shadcn Sidebar. */
export default function SessionSidebar({
  token,
  sessionId,
  historyRevision,
  onOpenSession,
  onNewChat,
  newChatDisabled,
  mobileOpen,
  onMobileOpenChange,
  drawerOnly = false,
}: Props) {
  const t = useTranslations("Agent.sessions");
  const [items, setItems] = useState<SessionSummary[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const [deleting, setDeleting] = useState<SessionSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [marks, setMarks] = useState<ResultMarks | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const unmounted = useRef(false);
  const openRef = useRef(sessionId);
  openRef.current = sessionId;
  const tokenRef = useRef(token);
  tokenRef.current = token;

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      controller.current?.abort();
    };
  }, []);

  /** Làm mới từ đầu. Yêu cầu cũ bị huỷ nên phản hồi chậm của lần trước không ghi đè lần sau. */
  const refresh = useCallback(async () => {
    controller.current?.abort();
    const ctrl = new AbortController();
    controller.current = ctrl;
    inFlight.current = true;
    setLoadingMore(false);
    try {
      const page = await listSessions(tokenRef.current, { limit: refreshLimit(itemsRef.current.length), signal: ctrl.signal });
      if (ctrl.signal.aborted || unmounted.current) return;
      const next = replaceList(page);
      setItems(next.items);
      setNextBefore(next.nextBefore);
      setMarks((prev) => markNewResults(prev, next.items, openRef.current));
      setStatus("ready");
    } catch (error) {
      if (ctrl.signal.aborted || unmounted.current) return;
      setStatus((current) => listErrorStatus(error, current));
    } finally {
      if (controller.current === ctrl) inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, token, historyRevision]);

  useEffect(() => {
    setMarks((prev) => (prev ? markNewResults(prev, itemsRef.current, sessionId) : prev));
  }, [sessionId]);

  const hasActive = useMemo(() => items.some((s) => s.active), [items]);
  useEffect(() => {
    if (!hasActive) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        timer = window.setTimeout(async () => {
          if (document.visibilityState === "visible" && !inFlight.current && !unmounted.current) {
            await refresh();
          }
          if (!unmounted.current) schedule();
        }, ACTIVE_POLL_MS);
      }
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (document.visibilityState === "visible") {
        if (!inFlight.current && !unmounted.current) void refresh();
        schedule();
      }
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [hasActive, refresh, token]);

  const loadMore = useCallback(async () => {
    if (nextBefore === null) return;
    controller.current?.abort();
    const ctrl = new AbortController();
    controller.current = ctrl;
    inFlight.current = true;
    setLoadingMore(true);
    try {
      const page = await listSessions(tokenRef.current, { limit: PAGE_SIZE, before: nextBefore, signal: ctrl.signal });
      if (ctrl.signal.aborted || unmounted.current) return;
      const merged = mergePage(itemsRef.current, page);
      setItems(merged.items);
      setNextBefore(merged.nextBefore);
      setMarks((prev) => markNewResults(prev, merged.items, openRef.current));
      setStatus("ready");
    } catch (error) {
      if (ctrl.signal.aborted || unmounted.current) return;
      setStatus((current) => listErrorStatus(error, current));
    } finally {
      if (controller.current === ctrl) {
        inFlight.current = false;
        if (!unmounted.current) setLoadingMore(false);
      }
    }
  }, [nextBefore]);

  const removeLocal = useCallback((id: string) => setItems((prev) => prev.filter((s) => s.session_id !== id)), []);

  const commitRename = useCallback(
    async (item: SessionSummary, title: string) => {
      setRenamingId(null);
      if (title === item.title) return;
      setRowError(null);
      const id = item.session_id;
      const setTitle = (value: string) => setItems((prev) => prev.map((s) => (s.session_id === id ? { ...s, title: value } : s)));
      setTitle(title);
      try {
        await renameSession(tokenRef.current, id, title);
        if (!unmounted.current) void refresh();
      } catch (error) {
        if (unmounted.current) return;
        if (error instanceof SessionNotFoundError) removeLocal(id);
        else {
          setTitle(item.title);
          setRowError({ id, text: t("renameFailed") });
        }
      }
    },
    [refresh, removeLocal, t],
  );

  const confirmDelete = useCallback(async () => {
    if (!deleting) return;
    const id = deleting.session_id;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteSession(tokenRef.current, id);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) {
        if (!unmounted.current) {
          setDeleteBusy(false);
          setDeleteError(error instanceof SessionsApiError && error.status === 409 ? t("deleteBusy") : t("deleteFailed"));
        }
        return;
      }
    }
    if (unmounted.current) return;
    setDeleteBusy(false);
    setDeleting(null);
    removeLocal(id);
    if (id === openRef.current) onOpenSession(null);
    void refresh();
  }, [deleting, onOpenSession, refresh, removeLocal, t]);

  const filteredItems = useMemo(() => filterSessions(items, searchQuery), [items, searchQuery]);
  const groups = useMemo(() => groupSessions(filteredItems, new Date()), [filteredItems]);
  const freshIds = useMemo(() => new Set(marks?.fresh ?? []), [marks]);

  useEffect(() => {
    if (searchOpen && !collapsed) searchInputRef.current?.focus();
  }, [searchOpen, collapsed]);

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchOpen(false);
      setSearchQuery("");
    } else {
      setCollapsed(false);
      setSearchOpen(true);
    }
  };

  const open = (id: string) => {
    onOpenSession(id);
    onMobileOpenChange(false);
  };

  const renderExpanded = (isMobile: boolean) => (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header đồng bộ chiều cao h-12 với thanh đầu của khung chat */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3">
        <span className="truncate pl-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("title")}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={toggleSearch}
                aria-label={t("search")}
                aria-pressed={searchOpen}
                className={cn(
                  "rounded-lg text-muted-foreground hover:text-foreground",
                  searchOpen && "bg-muted text-foreground",
                )}
              >
                <Search className="h-3.5 w-3.5" aria-hidden />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("search")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => (isMobile ? onMobileOpenChange(false) : setCollapsed(true))}
                aria-label={isMobile ? t("close") : t("collapse")}
                className="rounded-lg text-muted-foreground hover:text-foreground"
              >
                <PanelLeftClose className="h-4 w-4" aria-hidden />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{isMobile ? t("close") : t("collapse")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Nút Cuộc trò chuyện mới + ô tìm kiếm */}
      <div className="shrink-0 space-y-2 p-2.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            onNewChat();
            onMobileOpenChange(false);
          }}
          disabled={newChatDisabled}
          className="h-9 w-full justify-start gap-2 rounded-xl border-border/80 bg-background/90 px-3 text-[13px] font-medium text-foreground shadow-none hover:border-agent-primary/40 hover:bg-background"
        >
          <SquarePen className="h-3.5 w-3.5 text-agent-primary-strong" aria-hidden />
          <span className="truncate">{t("newChat")}</span>
        </Button>

        {searchOpen && (
          <div className="flex items-center gap-1.5 rounded-xl border border-border/80 bg-background px-2.5 py-1.5 focus-within:border-agent-primary/60 focus-within:ring-2 focus-within:ring-agent-primary/15">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSearchQuery("");
                  setSearchOpen(false);
                }
              }}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setSearchOpen(false);
              }}
              aria-label={t("searchClear")}
              className="agent-focus rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        )}
      </div>

      <nav aria-label={t("label")} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 scrollbar-thin">
        {status === "loading" && items.length === 0 ? (
          <div role="status" aria-label={t("loading")} className="space-y-1.5 px-1 pt-1">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="h-8 animate-pulse rounded-lg bg-muted/70 motion-reduce:animate-none" />
            ))}
          </div>
        ) : (
          <>
            {status === "unavailable" && (
              <div role="status" className="mx-1 mb-2 flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-background/80 px-3 py-2 text-xs text-muted-foreground">
                <span className="min-w-0">{t("unavailable")}</span>
                <button type="button" onClick={() => void refresh()} className="agent-focus shrink-0 rounded font-semibold text-agent-primary-strong hover:underline">
                  {t("retry")}
                </button>
              </div>
            )}
            {status === "error" && (
              <div role="status" className="mx-1 mb-2 flex items-center justify-between gap-2 rounded-xl border border-agent-warning/30 bg-agent-warning-soft px-3 py-2 text-xs text-agent-warning">
                <span className="min-w-0">{t("loadFailed")}</span>
                <button type="button" onClick={() => void refresh()} className="agent-focus shrink-0 rounded font-semibold hover:underline">
                  {t("retry")}
                </button>
              </div>
            )}
            {status === "ready" && items.length === 0 && (
              <Empty className="mx-1 mt-2 border-border/60 bg-transparent px-3 py-7">
                <EmptyHeader>
                  <EmptyMedia variant="icon" className="h-8 w-8 rounded-lg [&_svg]:h-4 [&_svg]:w-4">
                    <MessageSquare />
                  </EmptyMedia>
                  <EmptyDescription>{t("empty")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
            {status === "ready" && items.length > 0 && filteredItems.length === 0 && (
              <p className="px-3 py-5 text-center text-xs text-muted-foreground">{t("searchEmpty")}</p>
            )}
            {GROUPS.map(({ key, label }) =>
              groups[key].length === 0 ? null : (
                <section key={key} className="mb-3">
                  <h3 className="px-2.5 pb-1 pt-1 text-[11px] font-medium text-muted-foreground/80">
                    {t(label)}
                  </h3>
                  <ul className="space-y-0.5">
                    {groups[key].map((item) => (
                      <SessionRow
                        key={item.session_id}
                        item={item}
                        selected={item.session_id === sessionId}
                        hasNewResult={freshIds.has(item.session_id)}
                        renaming={renamingId === item.session_id}
                        error={rowError?.id === item.session_id ? rowError.text : null}
                        onOpen={() => open(item.session_id)}
                        onStartRename={() => {
                          setRowError(null);
                          setRenamingId(item.session_id);
                        }}
                        onCancelRename={() => setRenamingId(null)}
                        onCommitRename={(title) => void commitRename(item, title)}
                        onDelete={() => {
                          setDeleteError(null);
                          setDeleting(item);
                        }}
                      />
                    ))}
                  </ul>
                </section>
              ),
            )}
            {nextBefore !== null && status === "ready" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className="mt-1 w-full rounded-xl text-xs text-muted-foreground hover:text-foreground"
              >
                {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}
                {loadingMore ? t("loadingMore") : t("loadMore")}
              </Button>
            )}
          </>
        )}
      </nav>
    </div>
  );

  const collapsedRail = (
    <div className="flex h-full flex-col items-center gap-1.5 py-2">
      <div className="flex h-10 w-full items-center justify-center border-b border-border/70 pb-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setCollapsed(false)}
              aria-label={t("expand")}
              className="rounded-lg text-muted-foreground hover:text-foreground"
            >
              <PanelLeftOpen className="h-4 w-4" aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{t("expand")}</TooltipContent>
        </Tooltip>
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onNewChat}
            disabled={newChatDisabled}
            aria-label={t("newChat")}
            className="mt-1 rounded-lg text-agent-primary-strong hover:bg-agent-primary-soft"
          >
            <SquarePen className="h-4 w-4" aria-hidden />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{t("newChat")}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              setCollapsed(false);
              setSearchOpen(true);
            }}
            aria-label={t("search")}
            className="rounded-lg text-muted-foreground hover:text-foreground"
          >
            <Search className="h-4 w-4" aria-hidden />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{t("search")}</TooltipContent>
      </Tooltip>
    </div>
  );

  return (
    <>
      <aside
        aria-label={t("label")}
        className={cn(
          "hidden shrink-0 overflow-hidden border-r border-border/70 bg-muted/25 transition-[width] duration-200 dark:bg-muted/15",
          !drawerOnly && "lg:block",
          collapsed ? "w-[52px]" : "w-[260px]",
        )}
      >
        {collapsed ? collapsedRail : renderExpanded(false)}
      </aside>
      <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
        <SheetContent side="left" className={cn("w-full max-w-[300px] bg-automl-surface p-0 sm:max-w-[300px] [&>button]:hidden", !drawerOnly && "lg:hidden")}>
          <SheetHeader className="sr-only">
            <SheetTitle>{t("title")}</SheetTitle>
            <SheetDescription>{t("label")}</SheetDescription>
          </SheetHeader>
          <div className="h-full">{renderExpanded(true)}</div>
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(next) => {
          if (!next && !deleteBusy) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("deleteDescription", { title: deleting?.title || t("untitled") })}</AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <p role="alert" className="text-sm text-agent-warning">
              {deleteError}
            </p>
          )}
          <AlertDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeleting(null)}
              disabled={deleteBusy}
              className="rounded-xl"
            >
              {t("deleteCancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void confirmDelete()}
              disabled={deleteBusy}
              className="rounded-xl"
            >
              {deleteBusy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />}
              {t("deleteConfirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

interface RowProps {
  item: SessionSummary;
  selected: boolean;
  hasNewResult: boolean;
  renaming: boolean;
  error: string | null;
  onOpen: () => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onCommitRename: (title: string) => void;
  onDelete: () => void;
}

function SessionRow({
  item,
  selected,
  hasNewResult,
  renaming,
  error,
  onOpen,
  onStartRename,
  onCancelRename,
  onCommitRename,
  onDelete,
}: RowProps) {
  const t = useTranslations("Agent.sessions");
  const title = item.title || t("untitled");
  return (
    <li>
      <div
        className={cn(
          "group flex items-center gap-0.5 rounded-xl pr-1 transition-colors duration-150",
          selected
            ? "bg-background text-foreground shadow-sm ring-1 ring-border/75"
            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        )}
      >
        {renaming ? (
          <RenameInput initial={item.title} onCommit={onCommitRename} onCancel={onCancelRename} />
        ) : (
          <>
            <button
              type="button"
              onClick={onOpen}
              aria-current={selected ? "true" : undefined}
              title={title}
              className="agent-focus flex min-w-0 flex-1 items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[13px]"
            >
              {item.active && (
                <span
                  role="img"
                  aria-label={t("active")}
                  title={t("active")}
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-agent-primary motion-safe:animate-pulse"
                />
              )}
              <span className={cn("truncate", selected && "font-semibold text-foreground")}>{title}</span>
              {hasNewResult && (
                <span
                  role="img"
                  aria-label={t("newResult")}
                  title={t("newResult")}
                  className="ml-auto h-2 w-2 shrink-0 rounded-full bg-agent-success ring-2 ring-agent-success-soft"
                />
              )}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("menu")}
                  className="agent-focus shrink-0 rounded-lg p-1 text-muted-foreground opacity-100 transition-opacity hover:bg-muted hover:text-foreground lg:opacity-0 lg:group-focus-within:opacity-100 lg:group-hover:opacity-100 data-[state=open]:opacity-100"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={(e) => e.preventDefault()} className="rounded-xl">
                <DropdownMenuItem onSelect={onStartRename} className="rounded-lg text-xs">
                  <Pencil className="mr-2 h-3.5 w-3.5" aria-hidden />
                  {t("rename")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onDelete} className="rounded-lg text-xs text-red-600 focus:text-red-600">
                  <Trash2 className="mr-2 h-3.5 w-3.5" aria-hidden />
                  {t("delete")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="px-2.5 pt-0.5 text-[11px] text-agent-warning">
          {error}
        </p>
      )}
    </li>
  );
}

/** Sửa tên tại chỗ: Enter lưu, Esc huỷ, mất focus thì lưu (nếu hợp lệ; rỗng / quá dài thì huỷ). */
function RenameInput({ initial, onCommit, onCancel }: { initial: string; onCommit: (title: string) => void; onCancel: () => void }) {
  const t = useTranslations("Agent.sessions");
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const valid = clampTitle(value) !== null;
  const tooLong = value.trim().length > MAX_TITLE_LENGTH;

  const finish = (save: boolean) => {
    if (done.current) return;
    const title = clampTitle(value);
    if (save && title === null) return;
    done.current = true;
    if (save && title !== null) onCommit(title);
    else onCancel();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  };

  return (
    <div className="min-w-0 flex-1 px-1 py-1">
      <input
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => finish(valid)}
        aria-label={t("renameLabel")}
        aria-invalid={!valid}
        className="agent-focus w-full rounded-lg border border-agent-primary/50 bg-background px-2 py-1 text-xs text-foreground"
      />
      {tooLong && <p className="px-1 pt-0.5 text-[11px] text-agent-warning">{t("renameTooLong", { max: MAX_TITLE_LENGTH })}</p>}
    </div>
  );
}
