"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";

/** Collapses the main menu to its icon rail and returns the function that gives it back. */
type Collapse = () => () => void;

const SideNavCollapseContext = createContext<Collapse>(() => () => undefined);

/** For pages that need the room. The menu comes back as it was, unless the user toggled it in between. */
export const useSideNavCollapse = () => useContext(SideNavCollapseContext);

export const SideNavCollapseProvider = ({ collapse, children }: { collapse: Collapse; children: ReactNode }) => (
  <SideNavCollapseContext.Provider value={collapse}>{children}</SideNavCollapseContext.Provider>
);

/** State of the main menu, owned by AppShell. */
export function useSideNavState() {
  const [collapsed, setCollapsed] = useState(false);
  // True while the width must change in one step: animating it re-wraps the page content on every frame
  const [instant, setInstant] = useState(false);
  const current = useRef(collapsed);
  const userToggles = useRef(0);

  const jump = useCallback((next: boolean) => {
    if (current.current === next) return;
    current.current = next;
    setInstant(true);
    setCollapsed(next);
    // Two frames: transitions come back only after the new width has been painted
    requestAnimationFrame(() => requestAnimationFrame(() => setInstant(false)));
  }, []);

  const toggle = useCallback(() => {
    userToggles.current += 1;
    current.current = !current.current;
    setCollapsed(current.current);
  }, []);

  const collapse = useCallback<Collapse>(() => {
    const before = current.current;
    const toggles = userToggles.current;
    jump(true);
    return () => {
      if (userToggles.current === toggles) jump(before);
    };
  }, [jump]);

  return useMemo(() => ({ collapsed, instant, toggle, collapse }), [collapsed, instant, toggle, collapse]);
}
