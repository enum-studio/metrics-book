import { runInThisContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pageFilters } from "../../filters";
import { SHELL, TODAY } from "../../test-open";
import { blockPlugin } from "./bridge";

// What the plugin's own code in a drawing's frame does with a right click, a
// held finger and the keyboard on a marked row. It runs here on this test's
// document, with the events handed to it: a browser alone makes trusted ones.
type Heard = (event: unknown) => void;
type Setup = (context: unknown) => void;
const call = vi.fn(() => Promise.resolve(true));
const emit = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `
    <div data-mb-key="DK"><span id="name">Denmark</span><a href="/x" id="link">x</a><input id="field"></div>
    <p id="other">Total</p>`;
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

function frame(menus = true) {
  const { frame: inside } = blockPlugin(
    {
      inputs: {},
      filters: pageFilters(
        SHELL.filters,
        {},
        { today: TODAY, weekStarts: "monday" },
      ),
      parameter: null,
      width: "full",
    },
    [],
    [],
    [],
    undefined,
    undefined,
    {},
    { menus },
  );
  // The frame runs this text as a script, and so does this test.
  const setup = runInThisContext(
    `(() => { ${String(inside?.setup)}; return __anfraPlugin.default; })()`,
  ) as Setup;
  const listeners: [string, Heard][] = [];
  const view = Object.create(window, {
    addEventListener: {
      value: (type: string, heard: Heard) => listeners.push([type, heard]),
    },
    MessageChannel: { value: undefined },
    document: { value: document },
    getSelection: { value: () => document.getSelection() },
  }) as Window;
  setup({
    window: view,
    call,
    emit,
    on: () => undefined,
    provide: () => undefined,
    sdk: {
      theme: { scheme: "light", tokens: {}, subscribe: () => undefined },
    },
  });
  /** Hands the frame one event; says whether the browser's own menu or click was stopped. */
  return (type: string, on: string, given: object = {}) => {
    const preventDefault = vi.fn();
    const event = {
      type,
      isTrusted: true,
      target: document.querySelector(on),
      clientX: 20,
      clientY: 30,
      pointerId: 1,
      pointerType: "mouse",
      timeStamp: 5000,
      preventDefault,
      stopImmediatePropagation: () => undefined,
      ...given,
    };
    for (const [heard, listener] of listeners)
      if (heard === type) listener(event);
    return preventDefault.mock.calls.length > 0;
  };
}
const asked = async () => {
  await vi.advanceTimersByTimeAsync(0);
  return call.mock.calls;
};
const DENMARK = ["block.menu", { key: "DK", x: 20, y: 30 }];

it("asks for a marked row's menu from a right click, with its key and the place", async () => {
  const send = frame();
  send("pointerdown", "#name");
  expect(send("contextmenu", "#name")).toBe(true);
  expect(await asked()).toEqual([DENMARK]);
});

it.each([
  ["a link", "#link", {}, true],
  ["a field", "#field", {}, true],
  ["what is no row", "#other", {}, true],
  ["an event of the script's own", "#name", { isTrusted: false }, true],
  ["a table with no menus", "#name", {}, false],
])("leaves %s to the browser", async (_, on, given, menus) => {
  const send = frame(menus);
  send("pointerdown", on, given);
  expect(send("contextmenu", on, given)).toBe(false);
  expect(await asked()).toEqual([]);
});

it("opens from the menu key and from Shift and F10, and from no other key", async () => {
  const send = frame();
  expect(send("keydown", "#name", { key: "F10" })).toBe(false);
  expect(send("keydown", "#name", { key: "Enter" })).toBe(false);
  expect(send("keydown", "#name", { key: "ContextMenu" })).toBe(true);
  expect(send("keydown", "#name", { key: "F10", shiftKey: true })).toBe(true);
  expect(await asked()).toHaveLength(2);
});

it("opens from a held finger as it lifts, and keeps the click that follows from the script", async () => {
  const touch = { pointerType: "touch" };
  const send = frame();
  send("pointerdown", "#name", touch);
  vi.advanceTimersByTime(600);
  expect(await asked()).toEqual([]);
  send("pointerup", "#name", touch);
  expect(await asked()).toEqual([DENMARK]);
  expect(send("click", "#name")).toBe(true);
  expect(send("click", "#name", { timeStamp: 9000 })).toBe(false);
  // A tap and a scroll are neither.
  call.mockClear();
  send("pointerdown", "#name", touch);
  vi.advanceTimersByTime(100);
  send("pointerup", "#name", touch);
  send("pointerdown", "#name", touch);
  send("pointermove", "#name", { ...touch, clientY: 60 });
  vi.advanceTimersByTime(600);
  send("pointerup", "#name", touch);
  expect(await asked()).toEqual([]);
});
