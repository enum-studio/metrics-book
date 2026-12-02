import { afterEach, beforeEach } from "vitest";

/**
 * jsdom has no modal dialogs: `showModal` opens the dialog and `close` closes
 * it and fires `close`, as a browser does. Restored after each test.
 */
export function useDialogs() {
  const saved = (["showModal", "close"] as const).map(
    (name) =>
      [
        name,
        Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name),
      ] as const,
  );
  beforeEach(() => {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) {
        if (!this.hasAttribute("open")) return;
        this.removeAttribute("open");
        this.dispatchEvent(new Event("close"));
      },
    });
  });
  afterEach(() => {
    for (const [name, descriptor] of saved)
      if (descriptor)
        Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  });
}

export function press(
  key: string,
  target: EventTarget = window,
  init: KeyboardEventInit = {},
) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );
}
