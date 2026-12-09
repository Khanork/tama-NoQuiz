interface ImeKeyboardEventLike {
  key: string;
  shiftKey?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

/**
 * Detect whether a keyboard event occurred during an active IME composition
 * (e.g., confirming Kanji conversion in Japanese IMEs).
 */
export function isImeComposing(event: ImeKeyboardEventLike): boolean {
  return (
    Boolean(event.nativeEvent?.isComposing) ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === "Process"
  );
}

/**
 * Return true only for a plain Enter keypress outside of IME composition.
 */
export function shouldSubmitOnEnter(event: ImeKeyboardEventLike): boolean {
  return event.key === "Enter" && !event.shiftKey && !isImeComposing(event);
}
