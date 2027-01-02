import { Copy, Route } from "lucide-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  LONG_PRESS_MS,
  SETTLE_MS,
  useContextMenu,
  type MenuContent,
} from "./context-menu";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
const ran: string[] = [];
let content: MenuContent | null;

beforeEach(() => {
  ran.length = 0;
  content = {
    title: "fct_orders",
    items: [
      {
        key: "trace",
        label: "Trace path",
        icon: Route,
        run: () => ran.push("trace"),
      },
      { key: "rows", label: "Preview rows", run: () => ran.push("rows") },
      {
        key: "copy",
        label: "Copy name",
        icon: Copy,
        run: () => ran.push("copy"),
      },
    ],
  };
  vi.stubGlobal("innerWidth", 1000);
  vi.stubGlobal("innerHeight", 600);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Harness() {
  const menu = useContextMenu();
  return (
    <>
      <article data-object {...menu.trigger(() => content)}>
        <a href="/models/fct_orders" data-name>
          fct_orders
        </a>
      </article>
      <p data-text>Plain text keeps the browser menu.</p>
      <button type="button" data-elsewhere>
        Elsewhere
      </button>
      {menu.element}
    </>
  );
}

function show() {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => {
    root?.render(<Harness />);
  });
}
function need(selector: string) {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
}
const object = () => need("[data-object]");
const name = () => need("[data-name]");
const active = () => {
  const element = document.activeElement;
  if (element === null) throw new Error("nothing focused");
  return element;
};
const menu = () => document.querySelector<HTMLElement>("[role=menu]");
const items = () => [
  ...document.querySelectorAll<HTMLElement>("[role=menuitem]"),
];
const focused = () => document.activeElement?.textContent;
function rightClick(target: Element, x = 100, y = 100) {
  let kept = true;
  act(() => {
    kept = target.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      }),
    );
  });
  return kept;
}
function press(target: Element, key: string, extra: KeyboardEventInit = {}) {
  let kept = true;
  act(() => {
    kept = target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...extra,
      }),
    );
  });
  return kept;
}
function size(width: number, height: number) {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
    height,
  );
}

it("opens 8px off the pointer as a menu headed by the object's name, focusing the first item", () => {
  size(200, 140);
  show();
  expect(rightClick(object(), 100, 120)).toBe(false);
  const opened = menu();
  expect(opened?.getAttribute("aria-label")).toBe("Actions for fct_orders");
  expect(opened?.querySelector(".context-menu-head")?.textContent).toBe(
    "fct_orders",
  );
  expect(items().map((item) => item.textContent)).toEqual([
    "Trace path",
    "Preview rows",
    "Copy name",
  ]);
  expect(items().every((item) => item.tabIndex === -1)).toBe(true);
  expect(opened?.style.getPropertyValue("--menu-left")).toBe("108px");
  expect(opened?.style.getPropertyValue("--menu-top")).toBe("128px");
  expect(focused()).toBe("Trace path");
});

it("flips up and stays inside the window near its corner", () => {
  size(200, 140);
  show();
  rightClick(object(), 950, 560);
  expect(menu()?.style.getPropertyValue("--menu-left")).toBe("792px");
  expect(menu()?.style.getPropertyValue("--menu-top")).toBe("412px");
});

it("leaves the browser's menu alone outside the object and when the object offers nothing", () => {
  show();
  expect(rightClick(need("[data-text]"))).toBe(true);
  expect(menu()).toBeNull();
  content = { title: "fct_orders", items: [] };
  expect(rightClick(object())).toBe(true);
  expect(menu()).toBeNull();
  content = null;
  expect(rightClick(object())).toBe(true);
  expect(menu()).toBeNull();
});

it("moves with the arrows, Home, End and a first letter, wrapping at either end", () => {
  show();
  rightClick(name());
  const at = () => document.activeElement ?? document.body;
  press(at(), "ArrowDown");
  expect(focused()).toBe("Preview rows");
  press(at(), "End");
  expect(focused()).toBe("Copy name");
  press(at(), "ArrowDown");
  expect(focused()).toBe("Trace path");
  press(at(), "ArrowUp");
  expect(focused()).toBe("Copy name");
  press(at(), "Home");
  expect(focused()).toBe("Trace path");
  press(at(), "p");
  expect(focused()).toBe("Preview rows");
});

it.each(["Escape", "Tab"])(
  "closes on %s and returns focus to the object it opened from",
  (key) => {
    show();
    name().focus();
    rightClick(name());
    expect(press(active(), key)).toBe(false);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(name());
  },
);

it("runs an item, closes and returns focus", () => {
  show();
  name().focus();
  rightClick(name());
  act(() => {
    items()[2]?.click();
  });
  expect(ran).toEqual(["copy"]);
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(name());
});

it("closes on a press outside and leaves focus where the press put it", () => {
  show();
  name().focus();
  rightClick(name());
  act(() => {
    document
      .querySelector("[data-elsewhere]")
      ?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(menu()).toBeNull();
  expect(ran).toEqual([]);
  expect(document.activeElement).not.toBe(name());
});

const scrolls = [
  [
    "a scroll",
    () => {
      window.dispatchEvent(new Event("scroll"));
    },
  ],
  [
    "a wheel",
    () => {
      document.body.dispatchEvent(new Event("wheel", { bubbles: true }));
    },
  ],
  [
    "a resize",
    () => {
      window.dispatchEvent(new Event("resize"));
    },
  ],
] as const;

it.each(scrolls)(
  "closes on %s and returns focus to the object when it was in the menu",
  (_name, happen) => {
    show();
    name().focus();
    rightClick(name());
    expect(menu()?.contains(document.activeElement)).toBe(true);
    act(happen);
    expect(menu()).toBeNull();
    expect(ran).toEqual([]);
    expect(document.activeElement).toBe(name());
  },
);

it.each(scrolls)(
  "closes on %s and leaves focus alone when it was outside the menu",
  (_name, happen) => {
    show();
    rightClick(name());
    act(() => {
      need("[data-elsewhere]").focus();
    });
    act(happen);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(need("[data-elsewhere]"));
  },
);

it.each([
  ["a right click", () => rightClick(name())],
  ["Shift+F10", () => press(name(), "F10", { shiftKey: true })],
])(
  "after %s, closes on a scroll of the pane that holds the object, not of a pane beside it",
  (_name, open) => {
    show();
    act(() => {
      name().focus();
    });
    open();
    expect(menu()).not.toBeNull();
    // A pane beside the object, as the sidebar bringing its link into view.
    act(() => {
      need("[data-elsewhere]").dispatchEvent(new Event("scroll"));
    });
    expect(menu()).not.toBeNull();
    // The pane that holds the object scrolls: the object moves away.
    act(() => {
      object().dispatchEvent(new Event("scroll"));
    });
    expect(menu()).toBeNull();
  },
);

it("names itself for a screen reader by the object's name when one is given", () => {
  content = content && { ...content, title: "a → b", name: "a to b" };
  show();
  rightClick(object());
  expect(menu()?.getAttribute("aria-label")).toBe("Actions for a to b");
  expect(menu()?.querySelector(".context-menu-head")?.textContent).toBe(
    "a → b",
  );
});

it("keeps itself open on a press inside it", () => {
  show();
  rightClick(object());
  act(() => {
    items()[1]?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(menu()).not.toBeNull();
});

it.each([
  ["Shift+F10", "F10", { shiftKey: true }],
  ["the menu key", "ContextMenu", {}],
])("opens from %s on a focused object, under it", (_label, key, extra) => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({ x: 40, y: 60, width: 120, height: 20 }),
  );
  show();
  name().focus();
  expect(press(name(), key, extra)).toBe(false);
  expect(menu()?.style.getPropertyValue("--menu-left")).toBe("60px");
  expect(menu()?.style.getPropertyValue("--menu-top")).toBe("84px");
  expect(focused()).toBe("Trace path");
  press(active(), "Escape");
  expect(document.activeElement).toBe(name());
});

it("ignores F10 without Shift", () => {
  show();
  name().focus();
  expect(press(name(), "F10")).toBe(true);
  expect(menu()).toBeNull();
});

function touch(type: string, x: number, y: number) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  });
  Object.assign(event, { pointerType: "touch", pointerId: 1 });
  act(() => {
    object().dispatchEvent(event);
  });
}

it("opens on a held touch and swallows the click and the menu event that follow", () => {
  vi.useFakeTimers();
  show();
  touch("pointerdown", 50, 50);
  act(() => {
    vi.advanceTimersByTime(LONG_PRESS_MS);
  });
  expect(menu()?.getAttribute("aria-label")).toBe("Actions for fct_orders");
  touch("pointerup", 50, 50);
  let navigated = true;
  act(() => {
    navigated = name().dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  });
  expect(navigated).toBe(false);
  expect(rightClick(object())).toBe(false);
});

it("treats a touch that moves as a pan, not a press", () => {
  vi.useFakeTimers();
  show();
  touch("pointerdown", 50, 50);
  touch("pointermove", 80, 50);
  act(() => {
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
  });
  expect(menu()).toBeNull();
});

/** A menu as a drawing's frame opens it, at any point its host was given. */
function framed(at: { x: number; y: number }) {
  let menu: ReturnType<typeof useContextMenu> | undefined;
  const restore = vi.fn();
  function Framed() {
    menu = useContextMenu();
    return menu.element;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(<Framed />);
  });
  act(() => {
    if (content !== null)
      menu?.show(content, at.x, at.y, null, {
        restore,
      });
  });
  return {
    restore,
    add: (...args: Parameters<NonNullable<typeof menu>["add"]>) => {
      act(() => menu?.add(...args));
    },
  };
}
const placed = () =>
  ["--menu-left", "--menu-top"].map((edge) =>
    Number.parseFloat(menu()?.style.getPropertyValue(edge) ?? ""),
  );

it.each([
  ["above", 100, -400],
  ["below", 100, 900],
  ["left of", -500, 100],
  ["right of", 4000, 100],
])("stands whole inside the window for a point %s it", (_, x, y) => {
  size(200, 140);
  framed({ x, y });
  const [left = Number.NaN, top = Number.NaN] = placed();
  expect(left).toBeGreaterThanOrEqual(8);
  expect(left).toBeLessThanOrEqual(1000 - 200 - 8);
  expect(top).toBeGreaterThanOrEqual(8);
  expect(top).toBeLessThanOrEqual(600 - 140 - 8);
});

it("puts late items after the others, and no item twice", () => {
  const { add } = framed({ x: 10, y: 10 });
  const top = placed();
  press(active(), "ArrowDown");
  add([
    { key: "trace", label: "Trace path again", run: () => undefined },
    { key: "late", label: "Split by brand", run: () => ran.push("late") },
  ]);
  expect(items().map((item) => item.textContent)).toEqual([
    "Trace path",
    "Preview rows",
    "Copy name",
    "Split by brand",
  ]);
  // Nothing moved: not the menu, and not the reader in it.
  expect(placed()).toEqual(top);
  expect(focused()).toBe("Preview rows");
});

it("stays, and takes the focus back, when the press that asked for it is told late", () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  framed({ x: 10, y: 10 });
  const leave = () => {
    (document.activeElement as HTMLElement).blur();
    act(() => {
      window.dispatchEvent(new Event("blur"));
      vi.advanceTimersByTime(20);
    });
  };
  leave();
  expect(focused()).toBe("Trace path");
  // Later it is the reader's next press in a drawing, and the menu goes.
  vi.advanceTimersByTime(SETTLE_MS);
  leave();
  expect(menu()).toBeNull();
});

it("closes at once when the reader goes to another window", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  framed({ x: 10, y: 10 });
  act(() => {
    window.dispatchEvent(new Event("blur"));
  });
  expect(menu()).toBeNull();
});
