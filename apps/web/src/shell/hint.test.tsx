import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hint } from "./hint";

// The rules of opening and closing. What only a browser has, such as a tap,
// the top layer and the target's size: hint-browser.test.ts.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
const closed = vi.fn();

function Sheet() {
  const [open] = useState(true);
  return (
    <div
      onKeyDown={(event) => {
        if (event.key === "Escape") closed();
      }}
    >
      {open && (
        <>
          <Hint about="Retention" description="Counts new customers only.">
            <p>
              Counts <a href="#new">new customers</a> only.
            </p>
          </Hint>
          <Hint about="Returns">Returns are dated by the order.</Hint>
          <button type="button" id="after">
            After
          </button>
        </>
      )}
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  closed.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root?.render(<Sheet />));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

const button = (about: string) => {
  const found = document.querySelector<HTMLButtonElement>(
    `[aria-label="About ${about}"]`,
  );
  if (found === null) throw new Error(`no hint about ${about}`);
  return found;
};
const shown = () => document.querySelector("[data-hint-text]")?.textContent;
const pointer = (target: Element, type: string, pointerType = "mouse") => {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType }),
    );
  });
};
/** A press as a browser sends it: the button takes focus before the click. */
const press = (target: HTMLElement, pointerType = "mouse") => {
  pointer(target, "pointerdown", pointerType);
  act(() => {
    target.focus();
  });
  act(() => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  });
};
const key = (name: string) => {
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true }),
    );
  });
};

it("names what it explains and gives its words to a screen reader while closed", () => {
  const target = button("Retention");
  expect(shown()).toBeUndefined();
  expect(target.getAttribute("aria-expanded")).toBe("false");
  const words = target.getAttribute("aria-describedby") ?? "";
  expect(document.getElementById(words)?.textContent).toBe(
    "Counts new customers only.",
  );
  // A plain string is its own description.
  const plain = button("Returns").getAttribute("aria-describedby") ?? "";
  expect(document.getElementById(plain)?.textContent).toBe(
    "Returns are dated by the order.",
  );
});

it("stands in for a button that cannot be used, by that button's own name", () => {
  act(() =>
    root?.render(
      <Hint about="Delete the report" action="Delete">
        Only its owner can delete it.
      </Hint>,
    ),
  );
  const target = document.querySelector<HTMLButtonElement>(
    '[aria-label="Delete the report"]',
  );
  if (target === null) throw new Error("no stand-in");
  expect(target.textContent).toBe("Delete");
  expect(target.getAttribute("aria-disabled")).toBe("true");
  // Not `disabled`: the keyboard and a finger still reach the reason.
  expect(target.disabled).toBe(false);
  press(target, "touch");
  expect(shown()).toBe("Only its owner can delete it.");
});

it("opens while the mouse is on it or on its text, and closes soon after it leaves", () => {
  const target = button("Returns");
  pointer(target, "pointerover");
  expect(shown()).toBe("Returns are dated by the order.");
  pointer(target, "pointerout");
  act(() => {
    vi.advanceTimersByTime(100);
  });
  const text = document.querySelector("[data-hint-text]");
  if (text === null) throw new Error("closed on the way to its text");
  pointer(text, "pointerover");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(shown()).toBeDefined();
  pointer(text, "pointerout");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(shown()).toBeUndefined();
});

it("stays open after a click when the mouse leaves, and closes on the next click or a press elsewhere", () => {
  const target = button("Returns");
  pointer(target, "pointerover");
  press(target);
  pointer(target, "pointerout");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(shown()).toBeDefined();
  press(target);
  expect(shown()).toBeUndefined();
  press(target);
  expect(shown()).toBeDefined();
  pointer(document.body, "pointerdown");
  expect(shown()).toBeUndefined();
});

it("opens and closes on a tap, which has no hover", () => {
  const target = button("Returns");
  pointer(target, "pointerover", "touch");
  expect(shown()).toBeUndefined();
  press(target, "touch");
  expect(shown()).toBeDefined();
  press(target, "touch");
  expect(shown()).toBeUndefined();
});

it("opens on keyboard focus, closes on Escape alone and leaves what is around it open", () => {
  const target = button("Retention");
  act(() => {
    target.focus();
  });
  expect(shown()).toBe("Counts new customers only.");
  expect(target.getAttribute("aria-expanded")).toBe("true");
  key("Escape");
  expect(shown()).toBeUndefined();
  expect(document.activeElement).toBe(target);
  expect(closed).not.toHaveBeenCalled();
  // With no hint open, Escape is the sheet's again.
  key("Escape");
  expect(closed).toHaveBeenCalledTimes(1);
});

it("keeps the text while the keyboard is on its link, and goes back to the button on Escape", () => {
  const target = button("Retention");
  act(() => {
    target.focus();
  });
  const link = document.querySelector<HTMLElement>("[data-hint-text] a");
  act(() => {
    link?.focus();
  });
  expect(shown()).toBeDefined();
  key("Escape");
  expect(shown()).toBeUndefined();
  expect(document.activeElement).toBe(target);
});

it("shows one at a time, and closes when the keyboard moves on", () => {
  act(() => {
    button("Retention").focus();
  });
  act(() => {
    button("Returns").focus();
  });
  expect(document.querySelectorAll("[data-hint-text]")).toHaveLength(1);
  expect(shown()).toBe("Returns are dated by the order.");
  act(() => {
    document.getElementById("after")?.focus();
  });
  expect(shown()).toBeUndefined();
});

it("closes when its link is followed, and hovers as before after that", () => {
  const target = button("Retention");
  act(() => {
    target.focus();
  });
  const link = document.querySelector<HTMLElement>("[data-hint-text] a");
  act(() => {
    link?.focus();
  });
  act(() => {
    link?.click();
  });
  expect(shown()).toBeUndefined();
  expect(document.activeElement).toBe(target);
  pointer(target, "pointerover");
  expect(shown()).toBeDefined();
  pointer(target, "pointerout");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(shown()).toBeUndefined();
});

it("keeps the text while it is being selected", () => {
  const target = button("Returns");
  pointer(target, "pointerover");
  const text = document.querySelector("[data-hint-text]");
  if (text === null) throw new Error("not open");
  pointer(text, "pointerdown");
  pointer(text, "pointerout");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(shown()).toBeDefined();
});

it("stays closed when its window comes back with the focus still on it", () => {
  const target = button("Returns");
  press(target);
  press(target);
  expect(shown()).toBeUndefined();
  // A window that loses the focus blurs the button and leaves it the active element.
  act(() => {
    target.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    target.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  expect(document.activeElement).toBe(target);
  expect(shown()).toBeUndefined();
});
