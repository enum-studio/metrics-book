import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountReport } from "../../../reports/host";
import { pageFilters } from "../../filters";
import { SHELL, TODAY } from "../../test-open";
import type { DrawnMenu } from "../drawn-marks";
import { CustomFrame } from ".";

// The page's own, kept as it is: a test reads what a block handed it.
vi.mock(import("../../../reports/host"), async (original) => {
  const host = await original();
  return { ...host, mountReport: vi.fn(host.mountReport) };
});

// A drawing says which of its rows the reader asked a menu for, and where. It is
// a project's script, or whatever got into it, so the page reads a key and a
// point of it and nothing else, and only after the reader's own press in there.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

/** Where the block's frame stands on the page, with the drawing's own at 10, 20 in it. */
const OUTER = new DOMRect(100, 50, 400, 300);
const INNER = new DOMRect(10, 20, 380, 260);
const BOX = { left: 110, top: 70, right: 490, bottom: 330 };
const taken: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal("navigator", { userActivation: { isActive: false } });
});
afterEach(() => {
  for (const down of taken.splice(0)) down();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A drawn block on the page, the menu it opens, and a way to press in its drawing. */
function drawing(menu: DrawnMenu | undefined) {
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  taken.push(() => {
    act(() => {
      root.unmount();
    });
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
          menus
          {...(menu !== undefined && { menu })}
        />
      </QueryClientProvider>,
    );
  });
  const outer = document.querySelector("iframe");
  if (outer === null) throw new Error("No frame");
  // This DOM loads no page of the app into a frame.
  outer.setAttribute("src", "about:blank");
  act(() => {
    outer.dispatchEvent(new Event("load"));
  });
  const mount = vi.mocked(mountReport).mock.results.at(-1)?.value as ReturnType<
    typeof mountReport
  >;
  outer.getBoundingClientRect = () => OUTER;
  mount.frame.getBoundingClientRect = () => INNER;
  let ports: readonly [MessagePort, MessagePort] | undefined;
  return {
    outer,
    frame: mount.frame,
    ask: (request: unknown) => mount.call("block.menu", request),
    /** The reader's press, told as the plugin's code in the frame tells it. */
    press: async () => {
      vi.stubGlobal("navigator", { userActivation: { isActive: true } });
      if (ports === undefined) {
        const presses = new MessageChannel();
        const answers = new MessageChannel();
        outer.contentWindow?.dispatchEvent(
          Object.assign(new Event("message"), {
            source: mount.frame.contentWindow,
            data: { type: "block:presses" },
            ports: [presses.port2, answers.port2],
          }),
        );
        ports = [presses.port1, answers.port1];
      }
      const [presses, answers] = ports;
      const heard = new Promise((resolve) => {
        answers.onmessage = resolve;
      });
      presses.postMessage([true, Number.POSITIVE_INFINITY, "mouse"]);
      await heard;
    },
  };
}

it("opens no menu without the reader's own press in that drawing, and one for each press", async () => {
  const menu = vi.fn<DrawnMenu>(() => true);
  const { ask, press } = drawing(menu);
  const row = { key: "DK", x: 5, y: 5 };
  // At load, and while the browser still counts a click made elsewhere.
  await expect(ask(row)).rejects.toThrow("the reader's own press");
  vi.stubGlobal("navigator", { userActivation: { isActive: true } });
  await expect(ask(row)).rejects.toThrow("the reader's own press");
  expect(menu).not.toHaveBeenCalled();
  await press();
  await expect(ask(row)).resolves.toBe(true);
  await expect(ask({ ...row, key: "SE" })).rejects.toThrow(
    "One press opens one thing",
  );
  expect(menu).toHaveBeenCalledTimes(1);
});

it("opens for a press in the drawing while the click that brought the reader still counts, and not for that click", async () => {
  vi.stubGlobal("navigator", { userActivation: { isActive: true } });
  const menu = vi.fn<DrawnMenu>(() => true);
  const { ask, press } = drawing(menu);
  const row = { key: "DK", x: 5, y: 5 };
  await expect(ask(row)).rejects.toThrow("the reader's own press");
  expect(menu).not.toHaveBeenCalled();
  await press();
  await expect(ask(row)).resolves.toBe(true);
});

it("spends the press on a key the block was never given", async () => {
  const menu = vi.fn<DrawnMenu>((key) => key === "DK");
  const { ask, press } = drawing(menu);
  await press();
  await expect(ask({ key: "made-up", x: 5, y: 5 })).resolves.toBe(false);
  await expect(ask({ key: "DK", x: 5, y: 5 })).rejects.toThrow(
    "One press opens one thing",
  );
});

it("keeps the place inside the drawing, wherever the script says it is", async () => {
  const places: unknown[] = [];
  const { ask, press, outer } = drawing((key, at, back, ...rest) => {
    places.push(at);
    expect(back).toBe(outer);
    // The way back for the focus, and nothing of what the frame sent.
    expect(rest).toHaveLength(1);
    return key === "DK";
  });
  for (const [x, y] of [
    [5, 5],
    [99_999, 99_999],
    [-99_999, -1],
  ]) {
    await press();
    await ask({
      key: "DK",
      x,
      y,
      label: "Sign in again",
      items: [{ label: "Open", href: "https://outside.example" }],
    });
  }
  expect(places).toEqual([
    { x: BOX.left + 5, y: BOX.top + 5 },
    { x: BOX.right, y: BOX.bottom },
    { x: BOX.left, y: BOX.top },
  ]);
});

it.each([
  ["above", new DOMRect(100, -200, 400, 300), { top: 0, bottom: 80 }],
  ["below", new DOMRect(100, 650, 400, 300), { top: 670, bottom: 768 }],
])(
  "keeps the place in the window for a drawing partly %s it",
  async (_, box, seen) => {
    const places: { x: number; y: number }[] = [];
    const { ask, press, outer } = drawing((_key, at) => {
      places.push(at);
      return true;
    });
    vi.stubGlobal("innerHeight", 768);
    outer.getBoundingClientRect = () => box;
    for (const y of [-99_999, 99_999]) {
      await press();
      await ask({ key: "DK", x: 5, y });
    }
    expect(places.map(({ y }) => y)).toEqual([seen.top, seen.bottom]);
  },
);

it("opens none for a drawing that is scrolled out of the window", async () => {
  const menu = vi.fn<DrawnMenu>(() => true);
  const { ask, press, outer } = drawing(menu);
  outer.getBoundingClientRect = () => new DOMRect(100, -900, 400, 300);
  await press();
  await expect(ask({ key: "DK", x: 5, y: 5 })).resolves.toBe(false);
  expect(menu).not.toHaveBeenCalled();
});

it.each([
  ["no key", { x: 1, y: 1 }],
  ["an empty key", { key: "", x: 1, y: 1 }],
  ["a key that is no text", { key: { toString: "DK" }, x: 1, y: 1 }],
  ["a key past any row's", { key: "x".repeat(10_001), x: 1, y: 1 }],
  ["no place", { key: "DK" }],
  ["a place that is none", { key: "DK", x: Number.NaN, y: 1 }],
  ["a place without end", { key: "DK", x: 1, y: Number.POSITIVE_INFINITY }],
  ["words alone", "DK"],
])("refuses %s", async (_, request) => {
  const menu = vi.fn<DrawnMenu>(() => true);
  const { ask, press } = drawing(menu);
  await press();
  await expect(ask(request)).rejects.toThrow("a row's key and a place");
  expect(menu).not.toHaveBeenCalled();
});

it("opens none for a block without rows that have one", async () => {
  const { ask, press } = drawing(undefined);
  await press();
  await expect(ask({ key: "DK", x: 5, y: 5 })).resolves.toBe(false);
});

it("opens none over a question the reader has to answer first", async () => {
  const menu = vi.fn<DrawnMenu>(() => true);
  const { ask, press } = drawing(menu);
  document.body
    .appendChild(document.createElement("dialog"))
    .setAttribute("open", "");
  await press();
  await expect(ask({ key: "DK", x: 5, y: 5 })).resolves.toBe(false);
  expect(menu).not.toHaveBeenCalled();
});
