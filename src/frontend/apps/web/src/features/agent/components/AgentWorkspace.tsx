"use client";

import Image from "next/image";
import {
  DragEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import { useSearchParams } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import { useTranslations } from "next-intl";
import { brandAssets } from "@automl/assets/brand";
import {
  AlertTriangle,
  Database,
  Loader2,
  PanelLeft,
  PanelRight,
  PanelRightOpen,
  UploadCloud,
} from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { Marker, MarkerContent, MarkerIcon } from "@/shared/components/ui/marker";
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
import { TooltipProvider } from "@/shared/components/ui/tooltip";
import { useSideNavCollapse } from "@/shared/components/layout/sideNavCollapse";
import { cn } from "@/shared/lib/utils";
import AppLoading from "@/shared/components/common/AppLoading";
import { useGetDatasetInfoQuery } from "@/core/api/datasetApi";
import { MAX_UPLOAD_MB } from "../lib/agentApi";
import { visibleActions } from "../lib/actions";
import type { ConfigView } from "../lib/eventAdapter";
import { openSessionId } from "../lib/sessions";
import { SESSION_PARAM, urlWithSession, type SessionUrlMode } from "../lib/sessionHistory";
import { EMPTY_WORKSPACE, tabKey, workspaceReducer, type WorkspaceTarget } from "../lib/workspace";
import { useAgentSession, type PendingUpload } from "../hooks/useAgentSession";
import { useActivityText } from "./AgentActivityTimeline";
import AgentWelcome from "./AgentWelcome";
import ConnectionStatus from "./ConnectionStatus";
import ConversationThread from "./ConversationThread";
import SessionSidebar from "./SessionSidebar";
import PromptComposer, { pickFile, type ComposerError, type PromptComposerHandle } from "./PromptComposer";
import type { FormGuard } from "./workspace/DatabaseView";
import type { TabPresence } from "./workspace/WorkspaceOfferCard";
import WorkspaceMenu from "./workspace/WorkspaceMenu";
import WorkspacePanel from "./workspace/WorkspacePanel";

const WIDE_QUERY = "(min-width: 1024px)";
const subscribeWide = (onChange: () => void) => {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
/** Từ 1024px vùng thao tác nằm cạnh chat; nhỏ hơn thì phủ lên chat. */
const useIsWide = () => useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => true);

/**
 * Trang Agent. Chỉ dựng khi đã đăng nhập: agent thao tác trên dữ liệu của chính
 * tài khoản đó.
 *
 * `key` theo id người dùng: đăng xuất rồi người khác đăng nhập trên cùng tab thì
 * trang được dựng lại từ đầu - không dùng tiếp state của người trước.
 */
export default function AgentWorkspace() {
  const t = useTranslations("Agent");
  const { data: session, status } = useSession();
  const user = session?.user;
  if (status === "loading") return <AppLoading variant="page" label={t("authLoading")} />;
  if (!user?.access_token) {
    return (
      <div className="flex flex-col items-center gap-3 py-20 text-center">
        <p className="text-sm text-muted-foreground">{t("authRequired")}</p>
        <Button
          type="button"
          onClick={() => signIn()}
          className="rounded-xl bg-agent-primary text-agent-primary-fg hover:bg-agent-primary/90"
        >
          {t("signIn")}
        </Button>
      </div>
    );
  }
  const expired = (session as { error?: string } | null)?.error === "RefreshAccessTokenError";
  const userKey = String(user.id ?? user.email ?? "user");
  return (
    <TooltipProvider delayDuration={250}>
      <Workspace key={userKey} token={user.access_token} expired={expired} />
    </TooltipProvider>
  );
}

function Workspace({ token, expired }: { token: string; expired: boolean }) {
  const t = useTranslations("Agent");
  const sessionIdFromUrl = useSearchParams()?.get(SESSION_PARAM) || null;
  const setSessionInUrl = useCallback((id: string | null, mode: SessionUrlMode = "replace") => {
    const next = urlWithSession(window.location, id);
    if (next === null) return;
    if (mode === "push") window.history.pushState(null, "", next);
    else window.history.replaceState(null, "", next);
  }, []);
  const onUrlSwitch = useRef(() => {});
  const agent = useAgentSession(token, sessionIdFromUrl, setSessionInUrl, onUrlSwitch);
  const locked = agent.busy || expired;
  const [pending, setPending] = useState<PendingUpload | null>(null);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    const url = new URL(window.location.href);
    const prompt = url.searchParams.get("prompt");
    if (!prompt) return;
    setDraft(prompt.slice(0, 2000));
    url.searchParams.delete("prompt");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);
  const [composerError, setComposerError] = useState<ComposerError | null>(null);
  const [dragging, setDragging] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const composerRef = useRef<PromptComposerHandle>(null);
  const activityText = useActivityText(agent.liveTrace);
  const datasetInfo = useGetDatasetInfoQuery(agent.activeDataset?.id ?? "", { skip: !agent.activeDataset });

  const empty = agent.items.length === 0 && !agent.liveTrace;
  const loadingHistory = agent.historyLoading;
  const activeDatasetLabel = datasetInfo.data?.data?.dataName ?? agent.activeDataset?.name;

  // --- Vùng thao tác cạnh khung chat
  const isWide = useIsWide();
  const [workspace, dispatch] = useReducer(workspaceReducer, EMPTY_WORKSPACE);
  const workspaceOpen = workspace.tabs.length > 0;
  // Màn hình nhỏ: đã quay lại chat, vùng thao tác ẩn nhưng giữ các tab.
  const [away, setAway] = useState(false);
  const workspaceVisible = workspaceOpen && (isWide || !away);
  const covered = workspaceVisible && !isWide;
  const [focusNonce, setFocusNonce] = useState(0);
  const opener = useRef<HTMLElement | null>(null);
  const reopenRef = useRef<HTMLButtonElement>(null);
  const [guard, setGuard] = useState<FormGuard>({ dirty: false, saving: false });
  // Việc đang chờ người dùng đồng ý bỏ form chưa lưu.
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null);

  // Bị phủ thì focus không được lọt ra sau; không ẩn hẳn chat để giữ vị trí cuộn. Gắn thẳng vào DOM: React 18 (kiểu
  // của dự án) và React 19 (bản Next.js dùng khi chạy) nhận prop `inert` khác nhau.
  const chatRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    chatRef.current?.toggleAttribute("inert", covered);
  }, [covered]);

  const focusActiveTab = useCallback(() => setFocusNonce((n) => n + 1), []);

  const collapseSideNav = useSideNavCollapse();
  useLayoutEffect(() => (workspaceOpen ? collapseSideNav() : undefined), [workspaceOpen, collapseSideNav]);

  /** focusTab: đưa focus vào tab vừa mở (bàn phím, menu, nút bên trong vùng thao tác). */
  const openWorkspace = (target: WorkspaceTarget, from?: HTMLElement | null, focusTab = true) => {
    if (from) opener.current = from;
    dispatch({ type: "open", target });
    setAway(false);
    setFocusNonce((n) => (focusTab || !isWide ? n + 1 : 0));
  };
  const openFromChat = (target: WorkspaceTarget, event: MouseEvent<HTMLElement>) =>
    // detail = 0: nút được bấm bằng bàn phím.
    openWorkspace(target, event.currentTarget, event.detail === 0);

  const workspacePresence = (target: WorkspaceTarget): TabPresence => {
    const key = tabKey(target);
    if (!workspace.tabs.some((tab) => tab.key === key)) return "closed";
    return workspaceVisible && workspace.active === key ? "shown" : "open";
  };

  /** Chạy `action`; nếu nó làm mất form kết nối chưa lưu thì hỏi trước. */
  const discardFirst = (action: () => void) => {
    if (guard.dirty || guard.saving) setPendingDiscard(() => action);
    else action();
  };
  const closeTab = (key: string) => {
    const close = () => {
      dispatch({ type: "close", key });
      // Nút vừa bấm biến mất cùng tab: đưa focus sang tab còn lại, trừ khi người dùng đang ở khung chat.
      if (workspace.tabs.length > 1 && !chatRef.current?.contains(document.activeElement)) focusActiveTab();
    };
    if (key === tabKey({ view: "database" })) discardFirst(close);
    else close();
  };
  const closeWorkspace = () => discardFirst(() => dispatch({ type: "closeAll" }));
  /** Không chặn được việc đổi phiên (nút Back, phiên vừa bị xoá): giữ lại tab có form đang gõ dở. */
  const leaveConversation = () => {
    if (guard.dirty || guard.saving) dispatch({ type: "keepOnly", key: tabKey({ view: "database" }) });
    else dispatch({ type: "closeAll" });
    // Bố cục cũ ẩn ngăn kéo này ở màn hình rộng: không đóng thì lớp phủ còn lại một mình.
    if (isWide) setSessionsOpen(false);
  };
  // Phiên đổi theo URL: nút Back, hoặc bấm lại "Agent" ở thanh điều hướng.
  onUrlSwitch.current = leaveConversation;
  const backToChat = () => {
    setAway(true);
    window.setTimeout(() => {
      // Nút menu ở đầu khung chat bị ẩn khi còn tab: focus vào nút mở lại vùng thao tác.
      const target = opener.current?.offsetParent ? opener.current : reopenRef.current;
      target?.focus({ preventScroll: true });
    }, 0);
  };

  // Đóng hẳn: focus về nút đã mở, không còn thì về ô nhập. Người dùng đang ở chỗ khác (vd đang gõ) thì để yên.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (workspaceOpen) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    setAway(false);
    const timer = window.setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      else composerRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [workspaceOpen]);

  // Số tin mới kể từ lúc vùng thao tác phủ lên chat.
  const newsCount =
    agent.items.filter((item) => item.kind === "agent" || item.kind === "job" || item.kind === "error").length +
    visibleActions(agent.pendingActions).length;
  const newsRef = useRef(newsCount);
  newsRef.current = newsCount;
  const [newsSeen, setNewsSeen] = useState(0);
  useEffect(() => {
    if (covered) setNewsSeen(newsRef.current);
  }, [covered]);

  const latestConfig = useMemo<ConfigView | null>(() => {
    for (let i = agent.items.length - 1; i >= 0; i--) {
      const item = agent.items[i];
      if (item.kind === "agent" && item.trace.configs.length) return item.trace.configs[item.trace.configs.length - 1];
    }
    return null;
  }, [agent.items]);

  const newChat = () =>
    discardFirst(() => {
      dispatch({ type: "closeAll" });
      agent.reset();
      composerRef.current?.focus();
    });
  const newChatDisabled = !loadingHistory && (agent.busy || empty);
  const openSession = (id: string | null) => {
    if (id === null) {
      leaveConversation();
      agent.openSession(null);
    } else if (id === agent.sessionId) agent.openSession(id);
    else
      discardFirst(() => {
        dispatch({ type: "closeAll" });
        agent.openSession(id);
      });
  };

  const pickDataset = (dataset: { id: string; name: string }) => {
    agent.setActiveDataset({ id: dataset.id, name: dataset.name });
    agent.send(t("dataset.usePrompt", { name: dataset.name, id: dataset.id }));
    composerRef.current?.focus();
  };

  /** Điền sẵn vào ô nhập để người dùng xem rồi tự gửi; không ghi đè chữ đang có. */
  const prefill = (text: string) => {
    setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
    setAway(true);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (locked) return;
    const picked = pickFile(event.dataTransfer.files?.[0]);
    setComposerError(picked.error);
    setPending(picked.pending);
  };

  const composer = (variant: "hero" | "docked") => (
    <PromptComposer
      ref={composerRef}
      variant={variant}
      busy={locked}
      sending={agent.sending}
      activityText={activityText}
      uploadProgress={agent.uploadProgress}
      pending={pending}
      onPendingChange={setPending}
      onSend={agent.send}
      onStop={agent.cancelTurn}
      stopping={agent.stopping}
      text={draft}
      onTextChange={setDraft}
      onUpload={agent.upload}
      error={composerError}
      onError={setComposerError}
      activeDataset={agent.activeDataset}
      activeDatasetName={datasetInfo.data?.data?.dataName}
      onClearDataset={() => agent.setActiveDataset(null)}
      onPickDataset={pickDataset}
    />
  );

  const actions = {
    busy: locked,
    onSend: agent.send,
    onRefreshed: agent.applyJobFromApi,
    onActivated: (jobId: string) => agent.setJobActivated(jobId, true),
    onDeactivated: (jobId: string) => agent.setJobActivated(jobId, false),
    onSetAutoActivate: agent.setAutoActivate,
    onOpenWorkspace: openFromChat,
    workspacePresence,
  };

  const announcement = agent.announcement;
  const activeTab = workspaceVisible ? workspace.tabs.find((tab) => tab.key === workspace.active) : undefined;
  const workspaceNews = activeTab
    ? t("workspace.opened", { name: [t(`workspace.views.${activeTab.view}`), activeTab.dataset].filter(Boolean).join(" · ") })
    : wasOpen.current && !workspaceOpen
      ? t("workspace.closed")
      : "";

  return (
    // Khung studio liền khối: chiều cao = màn hình - topbar (3.5rem) - padding dọc <main> (2.25rem)
    <div className={cn("flex h-[calc(100svh-5.75rem)] min-h-[540px] flex-col", workspaceOpen && "lg:-mx-5")}>
      {/* Thông báo cho trình đọc màn hình */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement ? `${t(`announce.${announcement.code}`, announcement.values)}${"\u200B".repeat(announcement.n % 2)}` : ""}
      </p>
      <p className="sr-only" aria-live="polite">
        {workspaceNews}
      </p>

      <div className="flex min-h-0 flex-1 overflow-hidden rounded-2xl border border-border/80 bg-automl-surface shadow-sm">
        <SessionSidebar
          token={token}
          sessionId={openSessionId(agent.sessionId, sessionIdFromUrl, agent.historyLoading)}
          historyRevision={agent.historyRevision}
          onOpenSession={openSession}
          onNewChat={newChat}
          newChatDisabled={newChatDisabled}
          mobileOpen={sessionsOpen}
          onMobileOpenChange={setSessionsOpen}
          drawerOnly={workspaceOpen}
        />

        {/* Vùng hội thoại trung tâm */}
        <div
          ref={chatRef}
          data-compact={workspaceOpen ? "" : undefined}
          onDragOver={(event) => {
            event.preventDefault();
            if (!locked) setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={onDrop}
          className={cn(
            "group/chat relative flex min-w-0 flex-1 flex-col overflow-hidden bg-automl-surface",
            workspaceOpen && "lg:w-1/4 lg:min-w-[360px] lg:flex-none",
          )}
        >
          {/* Thanh đầu tích hợp tinh gọn (h-12) */}
          <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-automl-surface/85 px-3 backdrop-blur-md sm:px-4">
            <div className="flex min-w-0 items-center gap-2.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => setSessionsOpen(true)}
                aria-label={t("sessions.open")}
                className={cn("shrink-0 rounded-lg text-muted-foreground hover:text-foreground", !workspaceOpen && "lg:hidden")}
              >
                <PanelLeft className="h-4 w-4" aria-hidden />
              </Button>
              <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background p-1 shadow-sm", workspaceOpen && "max-sm:hidden")} aria-hidden>
                <Image src={brandAssets.logoNoText} alt="HAutoML" width={20} height={20} className="h-5 w-5 object-contain" priority />
              </span>
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
                  {t("title")}
                </h1>
                {agent.activeDataset && (
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) =>
                      openFromChat({ view: "dataset", datasetId: agent.activeDataset!.id, dataset: activeDatasetLabel }, event)
                    }
                    className="agent-focus hidden min-w-0 max-w-[200px] items-center gap-1 rounded-full border border-agent-primary/25 bg-agent-primary-soft/80 px-2 py-0.5 text-[11px] font-medium text-agent-primary-strong transition-colors hover:bg-agent-primary-soft sm:inline-flex"
                  >
                    <Database className="h-3 w-3 shrink-0" aria-hidden />
                    <span className="truncate">{activeDatasetLabel ?? `#${agent.activeDataset.id.slice(0, 8)}`}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <ConnectionStatus health={agent.health} stream={agent.stream} />
              {workspaceOpen && !isWide && (
                <Button
                  ref={reopenRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setAway(false);
                    focusActiveTab();
                  }}
                  className="h-11 gap-1.5 rounded-lg px-2.5 text-xs"
                >
                  <PanelRight className="h-3.5 w-3.5" aria-hidden />
                  {t("workspace.reopen", { count: workspace.tabs.length })}
                </Button>
              )}
              {/* Chỉ ẩn khi vùng thao tác mở: đóng lại thì focus quay về nút này. */}
              <WorkspaceMenu
                jobs={agent.jobs}
                dataset={agent.activeDataset ? { id: agent.activeDataset.id, name: activeDatasetLabel } : null}
                onOpen={openWorkspace}
                onPicked={focusActiveTab}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("workspace.open")}
                  title={t("workspace.open")}
                  className={cn("rounded-lg text-muted-foreground hover:text-foreground max-lg:h-11 max-lg:w-11", workspaceOpen && "hidden")}
                >
                  <PanelRightOpen className="h-4 w-4" aria-hidden />
                </Button>
              </WorkspaceMenu>
            </div>
          </header>

          {expired && (
            <div
              role="alert"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-agent-warning/25 bg-agent-warning-soft/90 px-4 py-2 text-xs text-agent-warning"
            >
              <p className="min-w-0 flex-1 break-words font-medium">{t("sessionExpired")}</p>
              <Button
                type="button"
                size="sm"
                onClick={() => signIn()}
                className="h-7 shrink-0 rounded-lg bg-agent-primary px-3 text-xs font-semibold text-agent-primary-fg hover:bg-agent-primary/90"
              >
                {t("signIn")}
              </Button>
            </div>
          )}

          {empty && !loadingHistory ? (
            <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
              <AgentWelcome composer={composer("hero")} busy={locked} onSend={agent.send} />
            </div>
          ) : (
            <>
              {loadingHistory ? (
                <div role="status" className="flex min-h-0 flex-1 items-center justify-center px-4">
                  <Marker className="w-fit justify-center text-sm">
                    <MarkerIcon>
                      <Loader2 className="h-4 w-4 animate-spin text-agent-primary motion-reduce:animate-none" aria-hidden />
                    </MarkerIcon>
                    <MarkerContent className="shimmer">
                      {agent.historyRetrying ? t("thread.historyRetrying") : t("thread.loadingHistory")}
                    </MarkerContent>
                  </Marker>
                </div>
              ) : (
                <>
                  {agent.restoredPartial && (
                    <div
                      role="note"
                      className="flex shrink-0 items-start gap-2 border-b border-agent-warning/25 bg-agent-warning-soft/80 px-4 py-2 text-xs text-agent-warning"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                      <p className="min-w-0 flex-1 break-words">{t("notice.sessionRestoredPartial")}</p>
                    </div>
                  )}
                  <ConversationThread
                    items={agent.items}
                    liveTrace={agent.liveTrace}
                    jobs={agent.jobs}
                    actions={actions}
                    pendingActions={agent.pendingActions}
                    onDecide={agent.confirmAction}
                    busy={agent.busy}
                  />
                </>
              )}
              <div className="shrink-0 bg-gradient-to-t from-automl-surface via-automl-surface/95 to-transparent px-4 pb-[max(0.875rem,env(safe-area-inset-bottom))] pt-2 sm:px-6 lg:group-data-[compact]/chat:px-3">
                <div className="mx-auto w-full max-w-[780px]">{composer("docked")}</div>
              </div>
            </>
          )}

          {dragging && (
            <div
              className={cn(
                "pointer-events-none absolute inset-3 z-30 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-agent-primary bg-agent-primary-soft/90 text-agent-primary-strong backdrop-blur-sm transition-all",
              )}
            >
              <span className="mb-2.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-agent-primary/15">
                <UploadCloud className="h-6 w-6" aria-hidden />
              </span>
              <p className="text-sm font-semibold">{t("drop.title")}</p>
              <p className="mt-0.5 text-xs opacity-80">{t("drop.hint", { mb: MAX_UPLOAD_MB })}</p>
            </div>
          )}
        </div>

        {workspaceOpen && (
          <WorkspacePanel
            state={workspace}
            visible={workspaceVisible}
            unread={Math.max(0, newsCount - newsSeen)}
            jobs={agent.jobs}
            activeDataset={agent.activeDataset}
            datasetName={activeDatasetLabel}
            latestConfig={latestConfig}
            busy={locked}
            lockedReason={expired ? t("workspace.locked.expired") : agent.busy ? t("workspace.locked.busy") : null}
            draftBusy={draft.trim().length > 0}
            guard={guard}
            focusNonce={focusNonce}
            onOpen={openWorkspace}
            onFocusTab={focusActiveTab}
            onSelect={(key) => dispatch({ type: "select", key })}
            onClose={closeTab}
            onCloseAll={closeWorkspace}
            onBackToChat={backToChat}
            onEscape={isWide ? closeWorkspace : backToChat}
            onSend={(text) => {
              agent.send(text);
              setAway(true);
            }}
            onPrefill={prefill}
            onGuardChange={setGuard}
            onProblemTypeChange={(datasetId, problemType) => {
              if (agent.activeDataset?.id === datasetId) agent.setActiveDataset({ ...agent.activeDataset, problemType });
            }}
            onPickDataset={(dataset, fromTab) => {
              pickDataset(dataset);
              openWorkspace({ view: "dataset", datasetId: dataset.id, dataset: dataset.name });
              if (fromTab !== tabKey({ view: "dataset", datasetId: dataset.id })) dispatch({ type: "close", key: fromTab });
            }}
          />
        )}
      </div>

      <AlertDialog open={pendingDiscard !== null} onOpenChange={(open) => !open && setPendingDiscard(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("workspace.discard.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("workspace.discard.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("workspace.discard.keep")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => pendingDiscard?.()}>{t("workspace.discard.confirm")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
