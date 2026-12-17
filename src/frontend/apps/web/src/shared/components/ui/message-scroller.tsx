"use client";

import * as React from "react";
import { ArrowDown } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { Button, type ButtonProps } from "@/shared/components/ui/button";

const STICK_THRESHOLD_PX = 100;

interface MessageScrollerContextValue {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  atBottom: boolean;
  autoScroll: boolean;
  setAtBottom: (value: boolean) => void;
  atBottomRef: React.MutableRefObject<boolean>;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  scrollToTop: (behavior?: ScrollBehavior) => void;
}

const MessageScrollerContext = React.createContext<MessageScrollerContextValue | null>(null);

export function useMessageScroller() {
  const ctx = React.useContext(MessageScrollerContext);
  if (!ctx) {
    throw new Error("useMessageScroller must be used within <MessageScrollerProvider>");
  }
  return ctx;
}

function MessageScrollerProvider({
  autoScroll = true,
  children,
}: {
  autoScroll?: boolean;
  children: React.ReactNode;
}) {
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = React.useState(true);
  const atBottomRef = React.useRef(true);

  const scrollToBottom = React.useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = viewportRef.current;
    if (!el) return;
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : behavior });
  }, []);

  const scrollToTop = React.useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = viewportRef.current;
    if (!el) return;
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: 0, behavior: reduce ? "auto" : behavior });
  }, []);

  const value = React.useMemo(
    () => ({
      viewportRef,
      atBottom,
      autoScroll,
      setAtBottom,
      atBottomRef,
      scrollToBottom,
      scrollToTop,
    }),
    [atBottom, autoScroll, scrollToBottom, scrollToTop],
  );

  return (
    <MessageScrollerContext.Provider value={value}>
      {children}
    </MessageScrollerContext.Provider>
  );
}

function MessageScroller({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="message-scroller"
      className={cn(
        "group/message-scroller relative flex h-full w-full min-h-0 flex-col overflow-hidden",
        className,
      )}
      {...props}
    />
  );
}

const MessageScrollerViewport = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ className, onScroll, ...props }, forwardedRef) => {
  const { viewportRef, setAtBottom, atBottomRef, autoScroll, scrollToBottom } =
    useMessageScroller();

  const setRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      (viewportRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef, viewportRef],
  );

  // Follow streaming content height changes when already anchored at bottom.
  React.useEffect(() => {
    const el = viewportRef.current;
    if (!el || !autoScroll || typeof ResizeObserver === "undefined") return;
    const content = el.firstElementChild;
    if (!content) return;

    const observer = new ResizeObserver(() => {
      if (atBottomRef.current) {
        scrollToBottom("auto");
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [atBottomRef, autoScroll, scrollToBottom, viewportRef]);

  return (
    <div
      ref={setRef}
      role="region"
      tabIndex={0}
      data-slot="message-scroller-viewport"
      onScroll={(event) => {
        const el = event.currentTarget;
        const bottom =
          el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
        if (atBottomRef.current !== bottom) {
          atBottomRef.current = bottom;
          setAtBottom(bottom);
        }
        onScroll?.(event);
      }}
      className={cn(
        "h-full w-full min-h-0 min-w-0 overflow-y-auto overscroll-contain scrollbar-thin focus-visible:outline-none",
        className,
      )}
      {...props}
    />
  );
});
MessageScrollerViewport.displayName = "MessageScrollerViewport";

function MessageScrollerContent({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      role="log"
      aria-relevant="additions"
      data-slot="message-scroller-content"
      className={cn("flex min-h-full flex-col gap-6", className)}
      {...props}
    />
  );
}

const MessageScrollerItem = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & {
    messageId: string | number;
    scrollAnchor?: boolean;
  }
>(({ className, messageId, scrollAnchor = false, ...props }, ref) => (
  <div
    ref={ref}
    data-slot="message-scroller-item"
    data-message-id={String(messageId)}
    data-scroll-anchor={scrollAnchor ? "true" : undefined}
    className={cn("min-w-0 shrink-0", className)}
    {...props}
  />
));
MessageScrollerItem.displayName = "MessageScrollerItem";

function MessageScrollerButton({
  direction = "end",
  label,
  className,
  variant = "outline",
  size = "icon-sm",
  children,
  onClick,
  ...props
}: Omit<ButtonProps, "children"> & {
  direction?: "start" | "end";
  label?: string;
  children?: React.ReactNode;
}) {
  const { atBottom, scrollToBottom, scrollToTop } = useMessageScroller();
  const active = direction === "end" ? !atBottom : false;

  return (
    <Button
      type="button"
      data-slot="message-scroller-button"
      data-direction={direction}
      data-active={active ? "true" : "false"}
      variant={variant}
      size={size}
      tabIndex={active ? 0 : -1}
      aria-hidden={!active}
      aria-label={label ?? (direction === "end" ? "Scroll to latest" : "Scroll to start")}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          if (direction === "end") scrollToBottom("smooth");
          else scrollToTop("smooth");
        }
      }}
      className={cn(
        "agent-focus absolute left-1/2 z-20 -translate-x-1/2 rounded-full border-border/80 bg-background/95 text-foreground shadow-md backdrop-blur-md transition-all duration-200 hover:bg-muted",
        direction === "end" ? "bottom-4" : "top-4",
        active
          ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
          : "pointer-events-none translate-y-3 scale-90 opacity-0",
        className,
      )}
      {...props}
    >
      {children ?? (
        <ArrowDown
          className={cn("h-4 w-4", direction === "start" && "rotate-180")}
          aria-hidden="true"
        />
      )}
    </Button>
  );
}

export {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
};
