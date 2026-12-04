import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitFocusedInputThen } from "./focusedInput";

class FakeInput {
  constructor(private readonly onBlur: () => void) {}
  blur() {
    fakeDocument.activeElement = null;
    this.onBlur();
  }
}

const fakeDocument: { activeElement: unknown } = { activeElement: null };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("HTMLInputElement", FakeInput);
  vi.stubGlobal("HTMLSelectElement", class {});
  vi.stubGlobal("HTMLTextAreaElement", class {});
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", globalThis);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fakeDocument.activeElement = null;
});

describe("commitFocusedInputThen", () => {
  it("calculates with the focused exp draft once its blur commit has rendered", async () => {
    let renderedExp = 0;
    fakeDocument.activeElement = new FakeInput(() => {
      queueMicrotask(() => { renderedExp = 340; });
    });
    const calculate = vi.fn(() => renderedExp);

    commitFocusedInputThen(calculate);

    expect(fakeDocument.activeElement).toBeNull();
    expect(calculate).not.toHaveBeenCalled();
    await Promise.resolve();
    vi.runAllTimers();
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(calculate).toHaveReturnedWith(340);
  });

  it("calculates immediately when no input holds a draft", () => {
    const calculate = vi.fn();
    commitFocusedInputThen(calculate);
    expect(calculate).toHaveBeenCalledTimes(1);
  });
});
