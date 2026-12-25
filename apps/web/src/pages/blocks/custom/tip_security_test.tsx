import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { mountReport } from "../../../reports/host";
import { pageFilters } from "../../filters";
import { SHELL, TODAY } from "../../test-open";
import { blockDefinition } from ".";
import { blockPlugin } from "./bridge";
import { DrawingTip, placeTip } from "./drawing-tip";
import { tipOf, tipRate, TIPS_A_SECOND, type ShowTip } from "./tip";

// `mb.tip` is the one place a project's script puts its own words outside its
// frame. They are text in the page's own tooltip, and only while a reader is there.
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const at = { x: 10, y: 5 };
const row = { name: "Shop A", value: "12" };
const drawnFrames: (() => void)[] = [];
afterEach(() => {
  for (const unmount of drawnFrames.splice(0)) unmount();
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

it("draws the box as text in the page, out of reach, and closes it with the reader", () => {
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
  const ask = () => {
    let shown: boolean | undefined;
    act(() => {
      shown = show.current?.(tip, () => state.inside);
    });
    return shown;
  };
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
