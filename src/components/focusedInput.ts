import { ignoreExpectedError } from "../lib/errorHandling";

/** Pretendard subsets 71/72 hold ε/Δ and 갭 from result copy; loading them during the solve avoids a late font swap. */
export function warmResultGlyphs() {
  if (document.documentElement.dataset["locale"] !== "ko") return;
  document.fonts?.load('600 1rem "Pretendard Variable"', "ε갭").catch((error: unknown) => {
    ignoreExpectedError("result glyph warming can fail and use the system fallback", error);
  });
}

function commitFocusedInput() {
  const activeElement = document.activeElement;
  if (
    activeElement instanceof HTMLInputElement ||
    activeElement instanceof HTMLSelectElement ||
    activeElement instanceof HTMLTextAreaElement
  ) {
    activeElement.blur();
    return true;
  }
  return false;
}

/**
 * Commits a focused draft at click time, not pointerdown: blurring on pointerdown closes the
 * mobile IME before the click, and the resulting viewport shift retargets the click.
 */
export function commitFocusedInputThen(action: () => void) {
  if (!commitFocusedInput()) {
    action();
    return;
  }
  // Collected input is read after the blur commit has rendered.
  window.setTimeout(action, 0);
}
