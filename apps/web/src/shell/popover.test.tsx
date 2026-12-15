import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Popover, SHEET_QUERY } from "./popover";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
let phone = false;
const queries: string[] = [];

beforeEach(() => {
  phone = false;
  queries.length = 0;
  vi.stubGlobal("matchMedia", (query: string) => {
    queries.push(query);
    return { matches: phone };
  });
  // jsdom has no modal dialog: opening sets `open`, as a browser would.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
});

function Harness() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        data-anchor
        onClick={() => {
          setOpen(!open);
        }}
      >
        Period
      </button>
      <button type="button" data-elsewhere>
        Elsewhere
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title="Period"
        onClose={() => {
          setOpen(false);
        }}
      >
        <button type="button" className="opt-row" aria-pressed="false">
          Today
        </button>
        <button type="button" className="opt-row" aria-pressed="true">
          Month to date
        </button>
        <button type="button" className="opt-row" aria-pressed="false">
          Last month
        </button>
      </Popover>
    </>
  );
}

function show() {
  document.body.replaceChildren(document.createElement("div"));
  const host = document.body.firstElementChild;
  if (host === null) throw new Error("no host");
  root = createRoot(host);
  act(() => {
    root?.render(<Harness />);
  });
}

const anchor = () => {
  const found = document.querySelector<HTMLButtonElement>("[data-anchor]");
  if (found === null) throw new Error("no anchor");
  return found;
};
const popover = () => document.querySelector<HTMLElement>(".pop");
const press = (target: Element, key: string) => {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
};
const open = () => {
  act(() => {
    anchor().click();
  });
};

it("opens an anchored panel at 640px and wider, placed through the CSSOM", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 100, y: 40, width: 80, height: 32 }),
  );
  show();
  expect(popover()).toBeNull();
  open();
  const panel = popover();
  expect(queries).toEqual([SHEET_QUERY]);
  expect(panel?.tagName).toBe("DIV");
  expect(panel?.getAttribute("role")).toBe("dialog");
  expect(panel?.hasAttribute("data-panel")).toBe(true);
  expect(panel?.querySelector(".pop-grab")).toBeNull();
  expect(panel?.getAttribute("style")).toContain("--pop-left: 100px");
  expect(panel?.style.getPropertyValue("--pop-top")).toBe("78px");
  expect(
    document.getElementById(panel?.getAttribute("aria-labelledby") ?? "")
      ?.textContent,
  ).toBe("Period");
});

it("opens its panel over a part of the page that fills the screen", () => {
  show();
  const map = document.body.appendChild(document.createElement("div"));
  map.setAttribute("data-fills-screen", "");
  open();
  expect(popover()?.parentElement).toBe(map);
  act(() => {
    anchor().click();
  });
  map.remove();
});

it("opens a modal bottom sheet with a grab handle below 640px", () => {
  phone = true;
  show();
  open();
  const sheet = popover();
  expect(sheet).toBeInstanceOf(HTMLDialogElement);
  expect(sheet?.hasAttribute("open")).toBe(true);
  expect(sheet?.hasAttribute("data-sheet")).toBe(true);
  expect(sheet?.querySelector(".pop-grab")).not.toBeNull();
  expect(sheet?.querySelector("button[aria-label=Close]")).not.toBeNull();
  expect(sheet?.style.getPropertyValue("--pop-left")).toBe("");
});

it.each([
  ["panel", false],
  ["sheet", true],
])(
  "moves focus to the chosen row, closes on Escape and returns focus to the anchor (%s)",
  (_name, onPhone) => {
    phone = onPhone;
    show();
    open();
    expect(document.activeElement?.textContent).toBe("Month to date");
    press(document.activeElement ?? document.body, "Escape");
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(anchor());
  },
);

it("moves between rows with the arrow keys, wrapping at either end", () => {
  show();
  open();
  const focused = () => document.activeElement?.textContent;
  press(document.activeElement ?? document.body, "ArrowDown");
  expect(focused()).toBe("Last month");
  press(document.activeElement ?? document.body, "ArrowDown");
  expect(focused()).toBe("Today");
  press(document.activeElement ?? document.body, "ArrowUp");
  expect(focused()).toBe("Last month");
});

it("closes a panel on a press outside, leaving focus where the person put it", () => {
  show();
  open();
  const elsewhere =
    document.querySelector<HTMLButtonElement>("[data-elsewhere]");
  act(() => {
    elsewhere?.focus();
    elsewhere?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(popover()).toBeNull();
  expect(document.activeElement).toBe(elsewhere);
});

const tab = (target: Element, shiftKey = false) => {
  let moved = true;
  act(() => {
    moved = target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  return moved;
};
const row = (name: string) => {
  const found = [
    ...(popover()?.querySelectorAll<HTMLElement>(".opt-row") ?? []),
  ].find((element) => element.textContent === name);
  if (found === undefined) throw new Error(`no row ${name}`);
  return found;
};

it("closes a panel and returns focus to the anchor when Tab or Shift+Tab leaves it", () => {
  show();
  open();
  // Between rows, Tab is the browser's own.
  expect(tab(row("Month to date"))).toBe(true);
  expect(popover()).not.toBeNull();
  act(() => {
    row("Last month").focus();
  });
  expect(tab(row("Last month"))).toBe(false);
  expect(popover()).toBeNull();
  expect(document.activeElement).toBe(anchor());

  open();
  act(() => {
    row("Today").focus();
  });
  expect(tab(row("Today"), true)).toBe(false);
  expect(popover()).toBeNull();
  expect(document.activeElement).toBe(anchor());
});

it("closes a panel when focus moves outside it and its anchor", () => {
  show();
  open();
  act(() => {
    anchor().focus();
  });
  expect(popover()).not.toBeNull();
  act(() => {
    row("Today").focus();
  });
  const elsewhere =
    document.querySelector<HTMLButtonElement>("[data-elsewhere]");
  act(() => {
    elsewhere?.focus();
  });
  expect(popover()).toBeNull();
  expect(document.activeElement).toBe(elsewhere);
});

it("closes a sheet on a tap outside it, on its close button, and on a swipe down", () => {
  phone = true;
  show();
  open();
  act(() => {
    popover()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(popover()).toBeNull();

  open();
  act(() => {
    popover()
      ?.querySelector<HTMLButtonElement>("button[aria-label=Close]")
      ?.click();
  });
  expect(popover()).toBeNull();

  open();
  const sheet = popover();
  if (sheet === null) throw new Error("no sheet");
  sheet.setPointerCapture = () => undefined;
  const pointer = (type: string, target: Element, clientY: number) => {
    act(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY }));
    });
  };
  const grab = sheet.querySelector(".pop-grab");
  if (grab === null) throw new Error("no grab handle");
  pointer("pointerdown", grab, 500);
  pointer("pointermove", sheet, 540);
  expect(sheet.style.getPropertyValue("--pop-drag")).toBe("40px");
  pointer("pointerup", sheet, 540);
  expect(popover()).not.toBeNull();
  expect(sheet.style.getPropertyValue("--pop-drag")).toBe("");
  pointer("pointerdown", grab, 500);
  pointer("pointermove", sheet, 620);
  pointer("pointerup", sheet, 620);
  expect(popover()).toBeNull();
});
