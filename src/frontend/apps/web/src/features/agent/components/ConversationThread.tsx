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
  const { atBottomRef, scrollToBottom } = useMessageScroller();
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

  const actionsList = onDecide && pendingActions ? visibleActions(pendingActions) : [];

  return (
    <MessageScroller className="min-h-0 flex-1">
      <MessageScrollerViewport aria-label={t("agentName")}>
        <MessageScrollerContent
          aria-busy={Boolean(liveTrace)}
          className="mx-auto w-full max-w-[780px] gap-6 px-4 py-6 sm:px-6"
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
              <div className="space-y-3 sm:pl-11" aria-live="polite">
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
