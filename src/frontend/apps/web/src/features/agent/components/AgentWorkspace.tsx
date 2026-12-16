"use client";

import Image from "next/image";
import { DragEvent, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import { useTranslations } from "next-intl";
import { brandAssets } from "@automl/assets/brand";
import {
  AlertTriangle,
  Database,
  Loader2,
  PanelLeft,
  PanelRightClose,
  PanelRightOpen,
  UploadCloud,
} from "lucide-react";
import { Button } from "@/shared/components/ui/button";
import { Marker, MarkerContent, MarkerIcon } from "@/shared/components/ui/marker";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/shared/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/shared/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import AppLoading from "@/shared/components/common/AppLoading";
import { useGetDatasetInfoQuery } from "@/core/api/datasetApi";
import { MAX_UPLOAD_MB } from "../lib/agentApi";
import { isJobActive } from "../lib/eventAdapter";
import { openSessionId } from "../lib/sessions";
import { SESSION_PARAM, urlWithSession, type SessionUrlMode } from "../lib/sessionHistory";
import { useAgentSession, type PendingUpload } from "../hooks/useAgentSession";
import { useActivityText } from "./AgentActivityTimeline";
import AgentWelcome from "./AgentWelcome";
import ConnectionStatus from "./ConnectionStatus";
import ContextPanel, { type PanelTab } from "./ContextPanel";
import ConversationThread from "./ConversationThread";
import SessionSidebar from "./SessionSidebar";
import PromptComposer, { pickFile, type ComposerError, type PromptComposerHandle } from "./PromptComposer";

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
  const agent = useAgentSession(token, sessionIdFromUrl, setSessionInUrl);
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
  const [panelOpen, setPanelOpen] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [tab, setTab] = useState<PanelTab>("overview");
  const [datasetRows, setDatasetRows] = useState<Record<string, number>>({});
  const composerRef = useRef<PromptComposerHandle>(null);
  const activityText = useActivityText(agent.liveTrace);
  const datasetInfo = useGetDatasetInfoQuery(agent.activeDataset?.id ?? "", { skip: !agent.activeDataset });

  const empty = agent.items.length === 0 && !agent.liveTrace;
  const loadingHistory = agent.historyLoading;
  const activeJobsCount = Object.values(agent.jobs).filter(isJobActive).length;
  const activeDatasetLabel = datasetInfo.data?.data?.dataName ?? agent.activeDataset?.name;

  const newChat = () => {
    agent.reset();
    composerRef.current?.focus();
  };
  const newChatDisabled = !loadingHistory && (agent.busy || empty);

  const pickDataset = (dataset: { id: string; name: string }) => {
    agent.setActiveDataset({ id: dataset.id, name: dataset.name });
    agent.send(t("dataset.usePrompt", { name: dataset.name, id: dataset.id }));
    composerRef.current?.focus();
  };

  const openPanel = (next: PanelTab) => {
    setTab(next);
    setPanelOpen(true);
    if (window.matchMedia?.("(max-width: 1279px)").matches) setSheetOpen(true);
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
    onOpenDetails: () => openPanel("job"),
    activeDatasetId: agent.activeDataset?.id ?? null,
    onOpenDataset: () => openPanel("dataset"),
  };

  const context = (
    <ContextPanel
      tab={tab}
      onTabChange={setTab}
      activeDataset={agent.activeDataset}
      onActiveDatasetChange={agent.setActiveDataset}
      onPickDataset={pickDataset}
      datasetRows={datasetRows}
      onDatasetRows={(id, rows) => setDatasetRows((prev) => ({ ...prev, [id]: rows }))}
      items={agent.items}
      jobs={agent.jobs}
      busy={locked}
      onSend={agent.send}
      onRefreshed={agent.applyJobFromApi}
      onActivated={actions.onActivated}
      onDeactivated={actions.onDeactivated}
      onSetAutoActivate={actions.onSetAutoActivate}
    />
  );

  const announcement = agent.announcement;

  return (
    // Khung studio liền khối: chiều cao = màn hình - topbar (3.5rem) - padding dọc <main> (2.25rem)
    <div className="flex h-[calc(100svh-5.75rem)] min-h-[540px] flex-col">
      {/* Thông báo cho trình đọc màn hình */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement ? `${t(`announce.${announcement.code}`, announcement.values)}${"\u200B".repeat(announcement.n % 2)}` : ""}
      </p>

      <div className="flex min-h-0 flex-1 overflow-hidden rounded-2xl border border-border/80 bg-automl-surface shadow-sm">
        <SessionSidebar
          token={token}
          sessionId={openSessionId(agent.sessionId, sessionIdFromUrl, agent.historyLoading)}
          historyRevision={agent.historyRevision}
          onOpenSession={agent.openSession}
          onNewChat={newChat}
          newChatDisabled={newChatDisabled}
          mobileOpen={sessionsOpen}
          onMobileOpenChange={setSessionsOpen}
        />

        {/* Vùng hội thoại trung tâm */}
        <div
          onDragOver={(event) => {
            event.preventDefault();
            if (!locked) setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={onDrop}
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-automl-surface"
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
                className="rounded-lg text-muted-foreground hover:text-foreground lg:hidden"
              >
                <PanelLeft className="h-4 w-4" aria-hidden />
              </Button>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background p-1 shadow-sm" aria-hidden>
                <Image src={brandAssets.logoNoText} alt="HAutoML" width={20} height={20} className="h-5 w-5 object-contain" priority />
              </span>
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
                  {t("title")}
                </h1>
                {agent.activeDataset && (
                  <button
                    type="button"
                    onClick={() => openPanel("dataset")}
                    className="agent-focus hidden max-w-[200px] items-center gap-1 rounded-full border border-agent-primary/25 bg-agent-primary-soft/80 px-2 py-0.5 text-[11px] font-medium text-agent-primary-strong transition-colors hover:bg-agent-primary-soft sm:inline-flex"
                  >
                    <Database className="h-3 w-3 shrink-0" aria-hidden />
                    <span className="truncate">{activeDatasetLabel ?? `#${agent.activeDataset.id.slice(0, 8)}`}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <ConnectionStatus health={agent.health} stream={agent.stream} />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setPanelOpen((v) => !v)}
                    aria-label={panelOpen ? t("header.hidePanel") : t("header.showPanel")}
                    aria-pressed={panelOpen}
                    className="relative hidden rounded-lg text-muted-foreground hover:text-foreground xl:inline-flex"
                  >
                    {panelOpen ? <PanelRightClose className="h-4 w-4" aria-hidden /> : <PanelRightOpen className="h-4 w-4" aria-hidden />}
                    {!panelOpen && activeJobsCount > 0 && (
                      <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-agent-primary" aria-hidden />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {panelOpen ? t("header.hidePanel") : t("header.showPanel")}
                </TooltipContent>
              </Tooltip>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => setSheetOpen(true)}
                aria-label={t("header.openPanel")}
                className="relative rounded-lg text-muted-foreground hover:text-foreground xl:hidden"
              >
                <PanelRightOpen className="h-4 w-4" aria-hidden />
                {activeJobsCount > 0 && (
                  <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-agent-primary" aria-hidden />
                )}
              </Button>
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
              <div className="shrink-0 bg-gradient-to-t from-automl-surface via-automl-surface/95 to-transparent px-4 pb-[max(0.875rem,env(safe-area-inset-bottom))] pt-2 sm:px-6">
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

        {/* Panel ngữ cảnh tích hợp bên phải */}
        {panelOpen && (
          <aside
            aria-label={t("panel.label")}
            className="hidden w-[352px] shrink-0 overflow-hidden border-l border-border/70 bg-muted/20 dark:bg-muted/10 xl:block"
          >
            {context}
          </aside>
        )}
      </div>

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent side="right" className="w-full max-w-[380px] bg-automl-surface p-0 sm:max-w-[380px]">
          <SheetHeader className="sr-only">
            <SheetTitle>{t("panel.label")}</SheetTitle>
            <SheetDescription>{t("panel.description")}</SheetDescription>
          </SheetHeader>
          <div className="h-full pt-10">{context}</div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
