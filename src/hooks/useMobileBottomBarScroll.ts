import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";

const FOCUS_SCROLL_SUPPRESS_MS = 400;
const HIDDEN_EPSILON_PX = 0.5;

export type MobileBottomBarScrollState = {
  offset: number;
  lastScrollY: number;
  maxOffset: number;
};

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function roundOffset(value: number): number {
  return Math.round(value * 100) / 100;
}

export function createMobileBottomBarScrollState(
  initialScrollY = 0,
  maxOffset = 0,
): MobileBottomBarScrollState {
  return {
    offset: 0,
    lastScrollY: Math.max(0, initialScrollY),
    maxOffset: Math.max(0, maxOffset),
  };
}

export function stepMobileBottomBarScroll(
  state: MobileBottomBarScrollState,
  rawScrollY: number,
  maxScrollY: number,
): MobileBottomBarScrollState {
  const safeMaxScrollY = Math.max(0, maxScrollY);
  if (state.maxOffset <= 0 || safeMaxScrollY <= 0) {
    return { ...state, offset: 0, lastScrollY: 0 };
  }

  const scrollY = clamp(rawScrollY, 0, safeMaxScrollY);
  if (scrollY <= 0) {
    return { ...state, offset: 0, lastScrollY: 0 };
  }

  const deltaY = scrollY - state.lastScrollY;
  if (deltaY === 0) {
    return { ...state, lastScrollY: scrollY };
  }

  const nextOffset = roundOffset(clamp(state.offset + deltaY, 0, state.maxOffset));
  return {
    ...state,
    offset: nextOffset,
    lastScrollY: scrollY,
  };
}

export function syncMobileBottomBarScrollPosition(
  state: MobileBottomBarScrollState,
  rawScrollY: number,
  maxScrollY: number,
): MobileBottomBarScrollState {
  const safeMaxScrollY = Math.max(0, maxScrollY);
  const scrollY = clamp(rawScrollY, 0, safeMaxScrollY);
  return {
    ...state,
    offset: scrollY <= 0 || safeMaxScrollY <= 0 ? 0 : clamp(state.offset, 0, state.maxOffset),
    lastScrollY: scrollY,
  };
}

export function resizeMobileBottomBarMaxOffset(
  state: MobileBottomBarScrollState,
  nextMaxOffset: number,
): MobileBottomBarScrollState {
  const maxOffset = Math.max(0, nextMaxOffset);
  return {
    ...state,
    maxOffset,
    offset: maxOffset <= 0 ? 0 : roundOffset(clamp(state.offset, 0, maxOffset)),
  };
}

export function isMobileBottomBarFullyHidden(state: MobileBottomBarScrollState): boolean {
  return state.maxOffset > 0 && state.offset >= state.maxOffset - HIDDEN_EPSILON_PX;
}

function readViewportScrollMetrics() {
  const innerHeight = window.innerHeight || 0;
  const visualHeight = window.visualViewport?.height;
  // Use the smaller viewport height so browser-chrome transitions do not clamp legitimate scrollY.
  const effectiveViewportHeight =
    typeof visualHeight === "number" && visualHeight > 0
      ? Math.min(innerHeight, visualHeight)
      : innerHeight;
  const scrollHeight = document.documentElement?.scrollHeight ?? 0;
  return {
    scrollY: window.scrollY || 0,
    maxScrollY: Math.max(0, scrollHeight - effectiveViewportHeight),
  };
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const tagName = "tagName" in target && typeof target.tagName === "string" ? target.tagName : "";
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") return true;
  return "isContentEditable" in target && target.isContentEditable === true;
}

export function useMobileBottomBarScroll({
  barRef,
  enabled,
  resetKey,
}: {
  barRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  resetKey: string;
}) {
  const stateRef = useRef<MobileBottomBarScrollState>(createMobileBottomBarScrollState());
  const hiddenRef = useRef(false);
  const suppressHideUntilRef = useRef(0);

  const applyOffsetToDom = useCallback(() => {
    const bar = barRef.current;
    if (!bar) return;
    const state = stateRef.current;
    bar.style.setProperty("--mobile-bottom-offset", `${state.offset}px`);
    const nextHidden = enabled && isMobileBottomBarFullyHidden(state);
    if (hiddenRef.current !== nextHidden) {
      hiddenRef.current = nextHidden;
      if (nextHidden) {
        bar.setAttribute("data-scroll-hidden", "true");
      } else {
        bar.removeAttribute("data-scroll-hidden");
      }
    }
  }, [barRef, enabled]);

  const setMaxOffset = useCallback(
    (height: number) => {
      stateRef.current = resizeMobileBottomBarMaxOffset(stateRef.current, height);
      if (!enabled) {
        stateRef.current = { ...stateRef.current, offset: 0 };
      }
      applyOffsetToDom();
    },
    [applyOffsetToDom, enabled],
  );

  const reveal = useCallback(() => {
    const metrics = typeof window === "undefined" ? { scrollY: 0, maxScrollY: 0 } : readViewportScrollMetrics();
    stateRef.current = {
      ...stateRef.current,
      offset: 0,
      lastScrollY: clamp(metrics.scrollY, 0, metrics.maxScrollY),
    };
    applyOffsetToDom();
  }, [applyOffsetToDom]);

  useLayoutEffect(() => {
    suppressHideUntilRef.current = 0;
    const measuredHeight = barRef.current ? Math.ceil(barRef.current.getBoundingClientRect().height) : 0;
    const maxOffset = measuredHeight > 0 ? measuredHeight : stateRef.current.maxOffset;
    if (!enabled || !resetKey) {
      stateRef.current = createMobileBottomBarScrollState(0, maxOffset);
      applyOffsetToDom();
      return;
    }
    const metrics = typeof window === "undefined" ? { scrollY: 0, maxScrollY: 0 } : readViewportScrollMetrics();
    stateRef.current = createMobileBottomBarScrollState(
      clamp(metrics.scrollY, 0, metrics.maxScrollY),
      maxOffset,
    );
    applyOffsetToDom();
  }, [applyOffsetToDom, barRef, enabled, resetKey]);

  useEffect(() => {
    if (!enabled) return undefined;

    const clearFocusSuppression = () => {
      suppressHideUntilRef.current = 0;
    };

    const handleScroll = () => {
      const bar = barRef.current;
      if (!bar) return;
      if (stateRef.current.maxOffset <= 0) {
        const height = Math.ceil(bar.getBoundingClientRect().height);
        if (height > 0) {
          stateRef.current = resizeMobileBottomBarMaxOffset(stateRef.current, height);
        }
      }
      const { scrollY, maxScrollY } = readViewportScrollMetrics();
      if (performance.now() < suppressHideUntilRef.current) {
        stateRef.current = syncMobileBottomBarScrollPosition(stateRef.current, scrollY, maxScrollY);
        applyOffsetToDom();
        return;
      }
      stateRef.current = stepMobileBottomBarScroll(stateRef.current, scrollY, maxScrollY);
      applyOffsetToDom();
    };

    const handleResize = () => {
      const { scrollY, maxScrollY } = readViewportScrollMetrics();
      stateRef.current = syncMobileBottomBarScrollPosition(stateRef.current, scrollY, maxScrollY);
      applyOffsetToDom();
    };

    const handleFocusIn = (event: FocusEvent) => {
      const bar = barRef.current;
      if (bar && event.target instanceof Node && bar.contains(event.target)) {
        suppressHideUntilRef.current = 0;
        reveal();
        return;
      }
      if (isEditableElement(event.target)) {
        // Keep the calculate bar visible if focusing an input triggers browser scroll-into-view.
        suppressHideUntilRef.current = performance.now() + FOCUS_SCROLL_SUPPRESS_MS;
        reveal();
      }
    };

    window.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleResize, { passive: true });
    window.addEventListener("touchmove", clearFocusSuppression, { passive: true });
    window.addEventListener("wheel", clearFocusSuppression, { passive: true });
    document.addEventListener("focusin", handleFocusIn);

    return () => {
      window.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("touchmove", clearFocusSuppression);
      window.removeEventListener("wheel", clearFocusSuppression);
      document.removeEventListener("focusin", handleFocusIn);
    };
  }, [applyOffsetToDom, barRef, enabled, reveal]);

  return { reveal, setMaxOffset };
}
