import React from "react";

/** One-line "what is this for" under each heading */
export function Intro({ children }: { children: React.ReactNode }) {
  return <p className="text-[11px] leading-relaxed text-[var(--automl-data-muted)]">{children}</p>;
}

/** Placeholder shown before the user runs something, describing what the result will look like */
export function ResultHint({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-[14px] border border-dashed border-[var(--automl-data-card-border)] p-4 text-[11px] leading-relaxed text-[var(--automl-data-muted)]">
      {children}
    </p>
  );
}
