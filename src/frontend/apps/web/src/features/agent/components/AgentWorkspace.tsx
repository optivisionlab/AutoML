"use client";

import Image from "next/image";
import { DragEvent, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import { useTranslations } from "next-intl";
import { brandAssets } from "@automl/assets/brand";
import { AlertTriangle, Loader2, PanelLeft, PanelRight, PanelRightClose, UploadCloud } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/shared/components/ui/sheet";
import { cn } from "@/shared/lib/utils";
import AppLoading from "@/shared/components/common/AppLoading";
import { useGetDatasetInfoQuery } from "@/core/api/datasetApi";
import { MAX_UPLOAD_MB } from "../lib/agentApi";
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
 * trang được dựng lại từ đầu - không dùng tiếp state của người trước (phiên của người
 * khác trên URL thì server trả 404, hook báo "phiên không còn").
 */
export default function AgentWorkspace() {
  const t = useTranslations("Agent");
  const { data: session, status } = useSession();
  const user = session?.user;
  if (status === "loading") return <AppLoading variant="page" label={t("authLoading")} />;
  if (!user?.access_token) {
    return (
      <div className="flex flex-col items-center gap-3 py-20 text-center">
        <p className="text-sm text-automl-muted">{t("authRequired")}</p>
        <button type="button" onClick={() => signIn()} className="agent-focus rounded-xl bg-agent-primary px-4 py-2 text-sm font-semibold text-agent-primary-fg hover:bg-agent-primary/90">
          {t("signIn")}
        </button>
      </div>
    );
  }
  // Làm mới token thất bại (refresh token hết hạn, hoặc chỉ là mạng chập chờn - lần
  // làm mới sau thành công thì lỗi tự xoá). KHÔNG gỡ Workspace: gỡ là mất tin nhắn,
  // lượt chat đang chạy và tiến độ tải lên. Chỉ khoá gửi/tải lên và mời đăng nhập lại.
  const expired = (session as { error?: string } | null)?.error === "RefreshAccessTokenError";
  const userKey = String(user.id ?? user.email ?? "user");
  return <Workspace key={userKey} token={user.access_token} expired={expired} />;
}

const iconButton =
  "agent-focus inline-flex rounded-xl border border-automl-line bg-automl-surface p-2 text-automl-muted-strong transition-colors duration-200 hover:bg-automl-surface-muted";

function Workspace({ token, expired }: { token: string; expired: boolean }) {
  const t = useTranslations("Agent");
  // Phiên đang mở nằm trên URL (?s=<session_id>): F5, tab mới, máy khác đều mở đúng cuộc trò chuyện.
  const sessionIdFromUrl = useSearchParams()?.get(SESSION_PARAM) || null;
  // Hook báo phiên server vừa cấp (tin nhắn đầu), phiên người dùng vừa mở (openSession) hoặc phiên đã bỏ (null): ghi
  // lên URL bằng history.pushState (điều hướng tường minh -> nút Back quay về cuộc trước) hoặc history.replaceState
  // (đồng bộ server / xoá phiên đang mở) - cả hai ĐỒNG BỘ trên window.location (hook dựa vào đó để bỏ qua tiếng vọng
  // tới trễ). Next đồng bộ useSearchParams theo (không tải lại trang, không fetch RSC); giữ nguyên các tham số khác
  // và hash. State null: như effect ?prompt= bên dưới. Thanh bên không gọi hàm này: dùng agent.openSession / agent.reset.
  const setSessionInUrl = useCallback((id: string | null, mode: SessionUrlMode = "replace") => {
    const next = urlWithSession(window.location, id);
    if (next === null) return;
    if (mode === "push") window.history.pushState(null, "", next);
    else window.history.replaceState(null, "", next);
  }, []);
  const agent = useAgentSession(token, sessionIdFromUrl, setSessionInUrl);
  // Phiên đăng nhập hỏng: mọi lời gọi agent sẽ 401 - khoá thao tác như lúc bận.
  const locked = agent.busy || expired;
  const [pending, setPending] = useState<PendingUpload | null>(null);
  // Bản nháp chung cho composer màn chào và composer khung chat (xem PromptComposer).
  const [draft, setDraft] = useState("");
  // ?prompt=... (vd từ trang Kết nối database): CHỈ điền sẵn vào ô chat, người dùng tự bấm gửi.
  // Gỡ tham số khỏi URL để tải lại trang không điền lại.
  useEffect(() => {
    const url = new URL(window.location.href);
    const prompt = url.searchParams.get("prompt");
    if (!prompt) return;
    setDraft(prompt.slice(0, 2000));
    url.searchParams.delete("prompt");
    // State null: Next App Router chặn replaceState và đồng bộ URL mới vào router (state có __NA thì
    // Next coi là thao tác nội bộ và bỏ qua, useSearchParams vẫn còn prompt).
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

  const newChat = () => {
    // Không gọi server: bỏ ?s=, phiên mới được tạo ở tin nhắn đầu. Đang nạp lịch sử vẫn bấm được (bỏ nạp).
    agent.reset();
    composerRef.current?.focus();
  };
  const newChatDisabled = !loadingHistory && (agent.busy || empty);

  const pickDataset = (dataset: { id: string; name: string }) => {
    agent.setActiveDataset({ id: dataset.id, name: dataset.name });
    // Agent chỉ biết dataset nào được chọn khi được nói - gửi thành tin nhắn hiển thị.
    agent.send(t("dataset.usePrompt", { name: dataset.name, id: dataset.id }));
    composerRef.current?.focus();
  };

  const openPanel = (next: PanelTab) => {
    setTab(next);
    setPanelOpen(true);
    // Màn hình nhỏ: panel nằm trong sheet.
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
    // Chiều cao = màn hình - topbar (3.5rem) - padding dọc của <main> trong AppShell (3rem).
    <div className="flex h-[calc(100svh-6.5rem)] min-h-[520px] flex-col gap-4">
      {/* Thông báo cho trình đọc màn hình: chỉ các mốc quan trọng, không đọc từng sự kiện. */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement ? `${t(`announce.${announcement.code}`, announcement.values)}${"​".repeat(announcement.n % 2)}` : ""}
      </p>

      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white p-1.5 shadow-sm ring-1 ring-slate-200/80 dark:bg-white/10 dark:ring-white/15" aria-hidden>
            <Image src={brandAssets.logoNoText} alt="HAutoML" width={34} height={34} className="h-8 w-8 object-contain" priority />
          </div>
          <div className="min-w-0">
            <h1 className="text-2xl font-black tracking-tight text-automl-ink">{t("title")}</h1>
            <p className="hidden truncate text-xs text-automl-muted md:block">{t("subtitle")}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setSessionsOpen(true)} aria-label={t("sessions.open")} className={cn(iconButton, "lg:hidden")}>
            <PanelLeft className="h-4 w-4" aria-hidden />
          </button>
          <ConnectionStatus health={agent.health} stream={agent.stream} />
          <button
            type="button"
            onClick={() => setPanelOpen((v) => !v)}
            aria-label={panelOpen ? t("header.hidePanel") : t("header.showPanel")}
            aria-pressed={panelOpen}
            className={cn(iconButton, "hidden xl:inline-flex")}
          >
            {panelOpen ? <PanelRightClose className="h-4 w-4" aria-hidden /> : <PanelRight className="h-4 w-4" aria-hidden />}
          </button>
          <button type="button" onClick={() => setSheetOpen(true)} aria-label={t("header.openPanel")} className={cn(iconButton, "xl:hidden")}>
            <PanelRight className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </header>

      {expired && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-agent-warning/30 bg-agent-warning-soft px-4 py-2.5 text-sm text-agent-warning">
          <p className="min-w-0 flex-1 break-words">{t("sessionExpired")}</p>
          <button type="button" onClick={() => signIn()} className="agent-focus shrink-0 rounded-xl bg-agent-primary px-3 py-1.5 text-xs font-semibold text-agent-primary-fg hover:bg-agent-primary/90">
            {t("signIn")}
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-4">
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
        <div
          onDragOver={(event) => {
            event.preventDefault();
            if (!locked) setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={onDrop}
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-3xl border border-automl-line bg-automl-surface shadow-sm"
        >
          {empty && !loadingHistory ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <AgentWelcome composer={composer("hero")} busy={locked} onSend={agent.send} />
            </div>
          ) : (
            <>
              {loadingHistory ? (
                // Đang nạp lịch sử của phiên trên URL: ô soạn tin bên dưới bị khoá (agent.busy).
                <div role="status" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-automl-muted">
                  <Loader2 className="h-6 w-6 animate-spin text-agent-primary motion-reduce:animate-none" aria-hidden />
                  <p>{agent.historyRetrying ? t("thread.historyRetrying") : t("thread.loadingHistory")}</p>
                </div>
              ) : (
                <>
                  {agent.restoredPartial && (
                    // Bộ nhớ agent của phiên này chỉ khôi phục được một phần: báo tới khi có lượt mới (notice trong
                    // hội thoại vẫn giữ đúng chỗ).
                    <div role="note" className="flex shrink-0 items-start gap-2 border-b border-agent-warning/30 bg-agent-warning-soft px-4 py-2 text-xs text-agent-warning">
                      <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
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
              <div className="border-t border-automl-line bg-automl-surface/90 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
                <div className="mx-auto w-full max-w-[820px]">{composer("docked")}</div>
              </div>
            </>
          )}

          {dragging && (
            <div className="pointer-events-none absolute inset-3 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-agent-primary bg-agent-primary-soft/95 text-agent-primary-strong">
              <UploadCloud className="mb-2 h-10 w-10" aria-hidden />
              <p className="font-semibold">{t("drop.title")}</p>
              <p className="text-xs opacity-80">{t("drop.hint", { mb: MAX_UPLOAD_MB })}</p>
            </div>
          )}
        </div>

        {panelOpen && (
          <aside aria-label={t("panel.label")} className="hidden w-[350px] shrink-0 overflow-hidden rounded-3xl border border-automl-line bg-automl-surface shadow-sm xl:block">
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
