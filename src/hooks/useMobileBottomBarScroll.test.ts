import { describe, expect, it } from "vitest";
import {
  createMobileBottomBarScrollState,
  isMobileBottomBarFullyHidden,
  resizeMobileBottomBarMaxOffset,
  stepMobileBottomBarScroll,
  syncMobileBottomBarScrollPosition,
} from "./useMobileBottomBarScroll";

describe("mobile bottom bar progressive scroll state", () => {
  it("hides proportionally on upward swipe (increasing scrollY) and restores proportionally on reverse scroll", () => {
    let state = createMobileBottomBarScrollState(0, 116);

    // Partial upward swipe (reading down 42px) hides exactly 42px and keeps it partially hidden.
    state = stepMobileBottomBarScroll(state, 42, 800);
    expect(state.offset).toBe(42);
    expect(isMobileBottomBarFullyHidden(state)).toBe(false);

    // Continuing downward past bar height clamps at barHeight.
    state = stepMobileBottomBarScroll(state, 200, 800);
    expect(state.offset).toBe(116);
    expect(isMobileBottomBarFullyHidden(state)).toBe(true);

    // Partial reverse scroll (30px back toward top) immediately reveals 30px.
    state = stepMobileBottomBarScroll(state, 170, 800);
    expect(state.offset).toBe(86);
    expect(isMobileBottomBarFullyHidden(state)).toBe(false);

    // Scrolling further back toward top restores fully and stays at 0.
    state = stepMobileBottomBarScroll(state, 40, 800);
    expect(state.offset).toBe(0);
    state = stepMobileBottomBarScroll(state, 10, 800);
    expect(state.offset).toBe(0);
  });

  it("ignores top and bottom rubber-band overscroll bounce", () => {
    let state = createMobileBottomBarScrollState(0, 60);

    // Overscroll past top (< 0) and bounce back to 0 must not hide the bar.
    state = stepMobileBottomBarScroll(state, -35, 500);
    expect(state.offset).toBe(0);
    state = stepMobileBottomBarScroll(state, 0, 500);
    expect(state.offset).toBe(0);

    // Scroll to bottom so the bar is fully hidden.
    state = stepMobileBottomBarScroll(state, 500, 500);
    expect(state.offset).toBe(60);

    // Overscroll past bottom (> maxScrollY) and bounce back to maxScrollY must not pop the bar open.
    state = stepMobileBottomBarScroll(state, 540, 500);
    expect(state.offset).toBe(60);
    state = stepMobileBottomBarScroll(state, 500, 500);
    expect(state.offset).toBe(60);
  });

  it("reveals fully at top of page and stays visible when page cannot scroll", () => {
    let state = createMobileBottomBarScrollState(100, 116);
    state = stepMobileBottomBarScroll(state, 200, 500);
    expect(state.offset).toBe(100);

    state = stepMobileBottomBarScroll(state, 0, 500);
    expect(state.offset).toBe(0);

    const shortPage = stepMobileBottomBarScroll(createMobileBottomBarScrollState(0, 116), 20, 0);
    expect(shortPage.offset).toBe(0);
  });

  it("clamps offset on bar height resize and preserves offset across viewport resync", () => {
    let state = createMobileBottomBarScrollState(0, 116);
    state = stepMobileBottomBarScroll(state, 116, 800);
    expect(state.offset).toBe(116);

    // Switching to tabs-only height clamps hidden offset to the new height.
    state = resizeMobileBottomBarMaxOffset(state, 47);
    expect(state.offset).toBe(47);
    expect(isMobileBottomBarFullyHidden(state)).toBe(true);

    // Viewport resize adjusting scrollY keeps current offset instead of creating a phantom delta.
    state = syncMobileBottomBarScrollPosition(state, 90, 700);
    expect(state.offset).toBe(47);
    expect(state.lastScrollY).toBe(90);

    // Next reverse scroll starts cleanly from the resynced scrollY.
    state = stepMobileBottomBarScroll(state, 70, 700);
    expect(state.offset).toBe(27);
  });
});
