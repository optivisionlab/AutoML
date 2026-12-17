/**
 * Class dùng chung của trang Agent. Màu ngữ nghĩa lấy từ token --agent-*,
 * trung tính từ --automl-* / shadcn tokens (globals.css) - hỗ trợ cả light & dark mode.
 */
export const card = "rounded-2xl border border-border/80 bg-card text-card-foreground shadow-sm";

export const pillButton =
  "agent-focus inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/70 disabled:cursor-not-allowed disabled:opacity-50";

export const primaryPill =
  "agent-focus inline-flex items-center gap-1.5 rounded-full bg-agent-primary px-3.5 py-1.5 text-xs font-semibold text-agent-primary-fg shadow-sm transition-colors duration-150 hover:bg-agent-primary/90 disabled:cursor-not-allowed disabled:opacity-50";

export const ghostButton =
  "agent-focus inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted/70 hover:text-foreground";

export const input =
  "agent-focus min-w-0 rounded-xl border border-border/80 bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-agent-primary/60";
