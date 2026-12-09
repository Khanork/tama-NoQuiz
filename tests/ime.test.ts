import { describe, expect, it } from "vitest";
import { isImeComposing, shouldSubmitOnEnter } from "@/lib/ime";

describe("Japanese IME enter handling", () => {
  it("ignores Enter when nativeEvent.isComposing is true", () => {
    const event = {
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      nativeEvent: { isComposing: true, keyCode: 13 },
    };
    expect(isImeComposing(event)).toBe(true);
    expect(shouldSubmitOnEnter(event)).toBe(false);
  });

  it("ignores Enter when keyCode is 229 (IME Process key)", () => {
    const event = {
      key: "Enter",
      shiftKey: false,
      keyCode: 229,
      nativeEvent: { isComposing: false, keyCode: 229 },
    };
    expect(isImeComposing(event)).toBe(true);
    expect(shouldSubmitOnEnter(event)).toBe(false);
  });

  it("ignores Process key events during composition", () => {
    expect(isImeComposing({ key: "Process", nativeEvent: { isComposing: false } })).toBe(true);
  });

  it("ignores Shift+Enter so learners can insert newlines", () => {
    const event = {
      key: "Enter",
      shiftKey: true,
      keyCode: 13,
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    expect(shouldSubmitOnEnter(event)).toBe(false);
  });

  it("submits on plain Enter after IME composition has ended", () => {
    const event = {
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    expect(isImeComposing(event)).toBe(false);
    expect(shouldSubmitOnEnter(event)).toBe(true);
  });
});
