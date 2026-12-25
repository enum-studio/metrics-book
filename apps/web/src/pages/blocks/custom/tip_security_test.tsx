import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { mountReport } from "../../../reports/host";
import { pageFilters } from "../../filters";
import { SHELL, TODAY } from "../../test-open";
import { blockDefinition, CustomFrame } from ".";
import { blockPlugin } from "./bridge";
import { DrawingTip, placeTip } from "./drawing-tip";
import {
  TIP_QUIET_MS,
  tipOf,
  tipRate,
  tipReader,
  TIPS_A_SECOND,
  type ShowTip,
} from "./tip";

// The page's own, kept as it is: a test reads what a block handed it.
vi.mock(import("../../../reports/host"), async (original) => {
  const host = await original();
  return { ...host, mountReport: vi.fn(host.mountReport) };
});

// `mb.tip` is the one place a project's script puts its own words outside its
// frame. They are text in the page's own tooltip, and only while a reader is there.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const at = { x: 10, y: 5 };
const row = { name: "Shop A", value: "12" };
const drawnFrames: (() => void)[] = [];
afterEach(() => {
  for (const unmount of drawnFrames.splice(0)) unmount();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("reads a title, rows and a spot, and nothing else a script sends", () => {
  expect(
    tipOf({
      content: {
        title: "Orders < 5 & up",
        rows: [{ ...row, color: "var(--mb-accent)", href: "/x" }],
        html: "<b>x</b>",
        className: "mb-button",
      },
      at: { ...at, touch: true, z: 1 },
    }),
  ).toEqual({
    title: "Orders < 5 & up",
    rows: [{ ...row, color: "var(--mb-accent)" }],
    x: 10,
    y: 5,
    touch: true,
  });
});

it.each([
  ["no content", undefined, at],
  ["words alone", "Hello", at],
  ["nothing to say", {}, at],
  ["no spot", { title: "A" }, undefined],
  ["a spot that is none", { title: "A" }, { x: Infinity, y: 0 }],
  ["a long title", { title: "x".repeat(121) }, at],
  ["many rows", { rows: new Array(11).fill(row) }, at],
  ["a long name", { rows: [{ name: "x".repeat(121) }] }, at],
  ["a long value", { rows: [{ name: "A", value: "x".repeat(61) }] }, at],
  ["a number for text", { rows: [{ name: "A", value: 12 }] }, at],
  ["a tag", { title: "<img src=x onerror=alert(1)>" }, at],
  ["a closing tag", { rows: [{ name: "A</span>" }] }, at],
  ["an address", { title: "Sign in at https://outside.example" }, at],
  ["a second line", { title: "A\nB" }, at],
  ["turned text", { title: "A\u202eB" }, at],
  ["a direction mark", { title: "A\u200fB" }, at],
  ["a character nobody sees", { rows: [{ name: "A\u200bB" }] }, at],
  ["a filler for a value", { rows: [{ ...row, value: "\u3164" }] }, at],
  ["an address without its scheme", { title: "www.outside.example" }, at],
  ["a title of spaces", { title: " \u00a0" }, at],
  ["a title of blank braille", { title: "\u2800" }, at],
  ["a row without a name", { title: "A", rows: [{ value: "12" }] }, at],
  ["a row with an empty name", { rows: [{ name: "", value: "12" }] }, at],
  ["a row named by a space", { rows: [{ name: " ", value: "12" }] }, at],
  ["a loaded colour", { rows: [{ ...row, color: "url(//x)" }] }, at],
  ["more than a colour", { rows: [{ ...row, color: "#fff;top:0" }] }, at],
  ["a nested token", { rows: [{ ...row, color: "var(--mb-a,url(x))" }] }, at],
])("refuses %s", (_, content, spot) => {
  expect(typeof tipOf({ content, at: spot })).toBe("string");
});

it("hears a drawing no more often than a screen draws", () => {
  let now = 0;
  const may = tipRate(() => now);
  const asked = Array.from({ length: 200 }, () => may());
  expect(asked.filter(Boolean)).toHaveLength(TIPS_A_SECOND);
  now = 1000;
  expect(may()).toBe(true);
});

/** Where the reader is, as the browser's events tell the page. */
function reading() {
  const closed = vi.fn();
  let now = 0;
  const reader = tipReader(closed, () => now);
  return {
    reader,
    closed,
    wait: (ms: number) => {
      now += ms;
    },
    mouse: (
      type: string,
      place: "drawing" | "box" | "frame" | "page",
      when: number,
      pointerType = "mouse",
    ) => {
      reader.pointer({ type, pointerType }, when, place);
    },
  };
}

it("puts the reader out once the mouse moves on the page, whatever a script says", () => {
  const { reader, closed, mouse } = reading();
  reader.heard("mouse", 10);
  expect([reader.in(), reader.pointing()]).toEqual([true, true]);
  mouse("pointermove", "page", 20);
  expect([reader.in(), reader.pointing()]).toEqual([false, false]);
  expect(closed).toHaveBeenCalledOnce();
  // A press told late, from a frame a script held up, was made before that.
  reader.heard("mouse", 15);
  expect(reader.in()).toBe(false);
  // Back in: over the drawing, by a press in it, or by a Tab.
  mouse("pointerover", "drawing", 30);
  expect([reader.in(), reader.pointing()]).toEqual([true, true]);
  for (const what of ["touch", "a", "Tab"]) {
    mouse("pointerdown", "page", 40);
    expect(reader.in(), what).toBe(false);
    reader.heard(what, 50);
    // The mouse is not over the drawing: its box would stop a click.
    expect([reader.in(), reader.pointing()], what).toEqual([true, false]);
  }
});

it("keeps the keyboard's box when the page moves under a mouse at rest", () => {
  const { reader, closed, mouse } = reading();
  reader.heard("Tab", 10);
  mouse("pointerover", "page", 20);
  mouse("pointerover", "box", 20);
  expect(reader.in()).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  mouse("pointermove", "box", 30);
  expect(reader.in()).toBe(false);
  expect(closed).toHaveBeenCalledOnce();
});

it("lets no late press make a box the pointer passes through, once it is over the page", () => {
  const { reader, mouse } = reading();
  mouse("pointerover", "drawing", 5);
  mouse("pointerover", "page", 20);
  // A frame a script held up tells of a press only now.
  reader.heard("mouse", 10);
  expect(reader.pointing()).toBe(false);
  reader.heard("mouse", 30);
  expect(reader.pointing()).toBe(true);
});

it("puts the reader out as the pointer comes over another frame, which tells of no move", () => {
  const { reader, closed, mouse } = reading();
  reader.heard("mouse", 10);
  mouse("pointerover", "frame", 20);
  expect([reader.in(), reader.pointing()]).toEqual([false, false]);
  expect(closed).toHaveBeenCalledOnce();
  reader.heard("mouse", 15);
  expect(reader.in()).toBe(false);
});

it("leaves the box under a tap on it until the tap is over, and shows no other after", () => {
  const { reader, closed, mouse } = reading();
  reader.heard("touch", 10);
  mouse("pointerdown", "box", 20, "touch");
  expect(closed).not.toHaveBeenCalled();
  expect(reader.in()).toBe(false);
});

it("shows none for a second after Escape in the drawing", () => {
  const { reader, closed, wait } = reading();
  reader.heard("Escape", 10);
  expect(closed).toHaveBeenCalledOnce();
  reader.heard("a", 20);
  wait(TIP_QUIET_MS - 1);
  expect(reader.in()).toBe(false);
  wait(1);
  expect(reader.in()).toBe(true);
});

/** A drawing whose block hands what it asks for to `show`. */
function drawing(show?: ShowTip) {
  const mount = mountReport(
    document.body,
    blockDefinition(""),
    {},
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    {
      plugins: [
        blockPlugin(
          {
            inputs: {},
            filters: pageFilters(
              SHELL.filters,
              {},
              { today: TODAY, weekStarts: "monday" },
            ),
            parameter: null,
            width: "half",
          },
          [],
          [],
          [],
          undefined,
          undefined,
          {},
          { showTip: show },
        ),
      ],
    },
  );
  drawnFrames.push(() => {
    mount.unmount();
  });
  return mount;
}

it("asks the page for nothing refused, and says where the reader is", async () => {
  const asked: [unknown, boolean][] = [];
  const mount = drawing((tip, inside) => {
    asked.push([tip, inside()]);
    return true;
  });
  await expect(
    mount.call("block.tip", { content: { title: "<b>A</b>" }, at }),
  ).rejects.toThrow("plain text");
  expect(asked).toEqual([]);
  // Nobody points at the drawing or has the focus in it: the page is told so.
  await mount.call("block.tip", { content: { title: "A" }, at });
  expect(asked.at(-1)?.[1]).toBe(false);
  mount.frame.focus();
  await mount.call("block.tip", { content: { title: "A" }, at });
  expect(asked.at(-1)?.[1]).toBe(true);
  // An export, a print and the report renderer have no box to show.
  await expect(
    drawing().call("block.tip", { content: { title: "A" }, at }),
  ).resolves.toBe(false);
});

/** The box beside a frame, with the reader where `state` says. */
function boxed() {
  const show = createRef<ShowTip>();
  const outer = createRef<HTMLIFrameElement>();
  const state = { allowed: true, inside: true };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => {
    root.render(
      <>
        <iframe ref={outer} />
        <DrawingTip
          show={show}
          outer={outer}
          inner={() => undefined}
          where={() => new DOMRect(100, 100, 300, 24)}
          allowed={() => state.allowed}
        />
        <button type="button">Elsewhere</button>
      </>,
    );
  });
  drawnFrames.push(() => {
    act(() => {
      root.unmount();
    });
  });
  const box = () => document.querySelector<HTMLElement>("[data-drawing-tip]");
  const tip = { title: "Monday", rows: [row], ...at, touch: false };
  const ask = (pointing?: boolean, content: typeof tip | null = tip) => {
    let shown: boolean | undefined;
    act(() => {
      shown = show.current?.(content, () => state.inside, pointing);
    });
    return shown;
  };
  return { ask, box, outer, state };
}

it("draws the box as text in the page, out of reach, and closes it with the reader", () => {
  const { ask, box, outer, state } = boxed();
  expect(ask()).toBe(true);
  expect(box()?.parentElement).toBe(document.body);
  expect(box()?.textContent).toBe("MondayShop A12");
  expect(box()?.getAttribute("aria-hidden")).toBe("true");
  expect(box()?.querySelector("a, button, [tabindex]")).toBeNull();
  const events: [string, () => void][] = [
    ["the pointer leaves", () => outer.current?.dispatchEvent(leaving())],
    ["the page scrolls", () => window.dispatchEvent(new Event("scroll"))],
    [
      "the focus moves to the page",
      () => {
        state.inside = false;
        document.querySelector("button")?.focus();
      },
    ],
    [
      "Escape",
      () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    ],
  ];
  for (const [why, happens] of events) {
    state.inside = true;
    expect(ask(), why).toBe(true);
    act(happens);
    expect(box(), why).toBeNull();
  }
  // Escape stands for a moment, so a script cannot keep the key for itself.
  state.inside = true;
  expect(ask()).toBe(false);
  expect(box()).toBeNull();
});

const leaving = () => new MouseEvent("pointerleave");

it("closes the box when a dialog the drawing is not in opens", async () => {
  const { ask, box, state } = boxed();
  expect(ask()).toBe(true);
  await act(async () => {
    state.allowed = false;
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    // The page hears of it once this turn is over.
    await Promise.resolve();
  });
  expect(box()).toBeNull();
  expect(ask()).toBe(false);
  expect(box()).toBeNull();
});

it("takes a tap on the box, and a double one, which closes it and goes no further", () => {
  vi.useFakeTimers();
  const { ask, box, state } = boxed();
  const reached = vi.fn();
  document.body.addEventListener("click", reached);
  const press = (type: string) => {
    act(() => {
      box()?.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    });
  };
  ask();
  expect(box()?.dataset.drawingTip).toBe("");
  press("pointerdown");
  // Nothing a script does moves the box from under the finger.
  state.inside = false;
  expect(ask()).toBe(false);
  ask(false, null);
  act(() => {
    window.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("blur"));
  });
  expect(box()).not.toBeNull();
  const pass = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };
  press("click");
  // The second click of a double one lands on the box too.
  pass(499);
  expect(ask(false, null)).toBe(true);
  expect(box()).not.toBeNull();
  press("pointerdown");
  press("click");
  pass(499);
  expect(box()).not.toBeNull();
  pass(1);
  expect(box()).toBeNull();
  expect(reached).not.toHaveBeenCalled();
  // A press that becomes no click ends too.
  state.inside = true;
  ask();
  press("pointerdown");
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(box()).toBeNull();
  ask();
  press("pointerdown");
  press("pointercancel");
  expect(box()).toBeNull();
  // Over a drawing the mouse is in, the box is no obstacle.
  ask(true);
  expect(box()?.dataset.drawingTip).toBe("through");
  document.body.removeEventListener("click", reached);
});

it("closes the box of a drawing that fails", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(10, 10, 300, 24),
  );
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  drawnFrames.push(() => {
    act(() => {
      root.unmount();
    });
    vi.restoreAllMocks();
  });
  act(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <CustomFrame
          inputs={{}}
          filters={pageFilters(
            SHELL.filters,
            {},
            { today: TODAY, weekStarts: "monday" },
          )}
          parameter={null}
          width="half"
          theme="light"
          script=""
          data={[]}
          datasets={{}}
          actions={[]}
          brand={DEFAULT_NUMBER_BRAND}
        />
      </QueryClientProvider>,
    );
  });
  const outer = document.querySelector("iframe");
  // This DOM loads no page of the app into a frame.
  outer?.setAttribute("src", "about:blank");
  act(() => {
    outer?.dispatchEvent(new Event("load"));
  });
  const { calls, results } = vi.mocked(mountReport).mock;
  const mount = results.at(-1)?.value as ReturnType<typeof mountReport>;
  outer?.focus();
  mount.frame.focus();
  let shown: unknown;
  await act(async () => {
    shown = await mount.call("block.tip", { content: { title: "A" }, at });
  });
  expect(shown).toBe(true);
  const box = () => document.querySelector("[data-drawing-tip]");
  expect(box()).not.toBeNull();
  act(() => {
    calls.at(-1)?.[7]?.onFailure?.();
  });
  expect(outer?.hidden).toBe(true);
  expect(box()).toBeNull();
});

it("keeps the box whole in the window, beside a spot held to the frame", () => {
  const element = document.createElement("div");
  Object.defineProperties(element, {
    offsetWidth: { value: 200 },
    offsetHeight: { value: 120 },
  });
  const place = (x: number, y: number, touch = false) => {
    placeTip(
      element,
      { x, y, touch },
      { left: 0, top: 10, width: window.innerWidth, height: 24 },
    );
    return ["--pop-left", "--pop-top"].map((name) =>
      Number.parseFloat(element.style.getPropertyValue(name)),
    );
  };
  // No room above a frame at the top of the page: the box stands below.
  expect(place(50, 12)).toEqual([62, 34]);
  // At the right edge it stands to the left, and never past the window.
  expect(place(99_999, 12)[0]).toBe(window.innerWidth - 212);
  expect(place(-99_999, 12, true)[0]).toBe(8);
});
