"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { motion, useReducedMotion } from "motion/react";
import {
  Message,
  MessageContent,
} from "@/shared/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@/shared/components/ui/message-scroller";
import type { ActionOutcome, ChatItem } from "../hooks/useAgentSession";
import { visibleActions, type PendingActionView } from "../lib/actions";
import type { JobView, TurnTrace } from "../lib/eventAdapter";
import ActionConfirmCard from "./ActionConfirmCard";
import AgentActivityTimeline from "./AgentActivityTimeline";
import ChatMessage, { AgentAvatar, TraceArtifacts, type JobActions } from "./ChatMessage";

interface Props {
  items: ChatItem[];
  liveTrace: TurnTrace | null;
  jobs: Record<string, JobView>;
  actions: JobActions;
  /** Thẻ xác nhận hành động thật - hiện ở cuối khung chat, sau câu trả lời mới nhất. */
  pendingActions?: Record<string, PendingActionView>;
  onDecide?: (actionId: string, decision: "confirm" | "reject", autoActivate?: boolean) => Promise<ActionOutcome>;
  busy?: boolean;
}

const MotionScrollerItem = motion.create(MessageScrollerItem);

function ThreadBody({
  items,
  liveTrace,
  jobs,
  actions,
  pendingActions,
  onDecide,
  busy = false,
}: Props) {
  const t = useTranslations("Agent.thread");
  const shouldReduceMotion = useReducedMotion();
  const { viewportRef, atBottomRef, scrollToBottom } = useMessageScroller();
  const lastCount = useRef(items.length);

  // Chỉ tự cuộn khi người dùng đang ở cuối hoặc vừa gửi tin mới.
  useLayoutEffect(() => {
    const newItems = items.slice(lastCount.current);
    lastCount.current = items.length;
    if (atBottomRef.current || newItems.some((item) => item.kind === "user")) {
      scrollToBottom("smooth");
    }
  }, [items, liveTrace, jobs, pendingActions, atBottomRef, scrollToBottom]);

  useEffect(() => {
    scrollToBottom("auto");
  }, [scrollToBottom]);

  // Khung chat đổi bề rộng (mở / đóng vùng thao tác) khi người dùng đang đọc giữa chừng: giữ nguyên tin nhắn đầu tiên
  // đang thấy ở đúng chỗ. ResizeObserver chạy sau khi xếp lại và trước khi vẽ nên không thấy nhảy.
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const rememberAnchor = () => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const top = viewport.getBoundingClientRect().top;
    for (const el of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= top) continue;
      anchor.current = { id: el.dataset.messageId ?? "", offset: rect.top - top };
      return;
    }
  };
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    let width = viewport.clientWidth;
    const observer = new ResizeObserver(() => {
      if (viewport.clientWidth === width) return;
      width = viewport.clientWidth;
      const saved = anchor.current;
      if (atBottomRef.current || !saved) return;
      const el = viewport.querySelector(`[data-message-id="${CSS.escape(saved.id)}"]`);
      if (!el) return;
      viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - saved.offset;
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewportRef, atBottomRef]);

  const actionsList = onDecide && pendingActions ? visibleActions(pendingActions) : [];

  return (
    <MessageScroller className="min-h-0 flex-1">
      <MessageScrollerViewport aria-label={t("agentName")} onScroll={rememberAnchor}>
        <MessageScrollerContent
          aria-busy={Boolean(liveTrace)}
          className="mx-auto w-full max-w-[780px] gap-6 px-4 py-6 sm:px-6 lg:group-data-[compact]/chat:px-3"
        >
          {items.map((item) => (
            <MotionScrollerItem
              key={item.id}
              messageId={item.id}
              scrollAnchor={item.kind === "user"}
              initial={shouldReduceMotion ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              <ChatMessage item={item} jobs={jobs} actions={actions} />
            </MotionScrollerItem>
          ))}

          {liveTrace && (
            <MessageScrollerItem messageId="live-trace">
              <Message align="start" aria-busy="true">
                <AgentAvatar />
                <MessageContent className="gap-2.5 pt-0.5">
                  <AgentActivityTimeline trace={liveTrace} live />
                  <TraceArtifacts trace={liveTrace} jobs={jobs} actions={actions} />
                </MessageContent>
              </Message>
            </MessageScrollerItem>
          )}

          {onDecide && actionsList.length > 0 && (
            <MessageScrollerItem messageId="pending-actions">
              <div className="space-y-3 sm:pl-11 lg:group-data-[compact]/chat:pl-0" aria-live="polite">
                {actionsList.map((action) => (
                  <ActionConfirmCard
                    key={action.actionId}
                    action={action}
                    locked={busy || !!liveTrace}
                    onDecide={onDecide}
                  />
                ))}
              </div>
            </MessageScrollerItem>
          )}
        </MessageScrollerContent>
      </MessageScrollerViewport>

      <MessageScrollerButton label={t("scrollToLatest")} />
    </MessageScroller>
  );
}

export default function ConversationThread(props: Props) {
  return (
    <MessageScrollerProvider autoScroll>
      <ThreadBody {...props} />
    </MessageScrollerProvider>
  );
}
