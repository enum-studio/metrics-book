import { afterEach, expect, it, vi } from "vitest";
import { blockPlugin } from "./bridge";

// The page's Tab stops beside a drawing, in the document around its frame. That
// document keeps its own active element when the reader goes elsewhere, as every
// document may, so a drawing that focuses it would put them back on the stop.
type Mount = NonNullable<
  NonNullable<ReturnType<typeof blockPlugin>["host"]>["mount"]
>;

const mounted: unknown[] = [];
/** Takes every drawing down. */
const unmount = () => {
  for (const each of mounted.splice(0))
    if (typeof each === "function") (each as () => void)();
};
afterEach(() => {
  unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function drawing() {
  const outer = document.body.appendChild(document.createElement("iframe"));
  const around = outer.contentDocument;
  if (around === null) throw new Error("No document around the drawing");
  const frame = around.body.appendChild(around.createElement("iframe"));
  const heard = new Map<string, () => void>();
  const { host } = blockPlugin(
    { filters: {} as never, parameter: null, width: "full" },
    [],
    [],
    [],
    undefined,
    undefined,
    {},
    {
      choices: { split: { options: [{ value: "a", label: "A" }] } },
      choose: () => undefined,
    },
  );
  mounted.push(
    host?.mount?.({
      frame,
      emit: () => undefined,
      on: (name: string, listener: () => void) => {
        heard.set(name, listener);
        return () => undefined;
      },
    } as unknown as Parameters<Mount>[0]),
  );
  return {
    around,
    frame,
    stops: () => [...around.querySelectorAll<HTMLElement>("[tabindex]")],
    listens: () => heard.get("block.listening")?.(),
    /** Asks for a choice, within the seconds the browser counts a gesture for. */
    choose: () => {
      vi.stubGlobal("navigator", { userActivation: { isActive: true } });
      const call = host?.calls?.choose;
      if (typeof call !== "object") throw new Error("No choose call");
      return call.handler({ name: "split", value: "a" }, {} as never);
    },
  };
}

it("puts them there once the drawing says it listens", () => {
  const { stops, listens } = drawing();
  expect(stops()).toHaveLength(0);
  listens();
  expect(stops()).toHaveLength(2);
  listens();
  expect(stops()).toHaveLength(2);
});

it.each(["focus", "press"])(
  "leaves no stop active once the reader's %s is on the page",
  (way) => {
    const { around, stops, listens } = drawing();
    listens();
    const [stop] = stops();
    stop?.focus();
    expect(around.activeElement).toBe(stop);
    const search = document.body.appendChild(document.createElement("input"));
    if (way === "focus") search.focus();
    else search.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(around.activeElement).toBe(around.body);
  },
);

/**
 * Tells a press as the plugin's code in the frame does, on the port the script
 * never holds, and waits until the host has heard it.
 */
async function tell(
  [presses, answers]: readonly [MessagePort, MessagePort],
  pointer: boolean,
  at: number,
  what?: string,
) {
  const heard = new Promise((resolve) => {
    answers.onmessage = resolve;
  });
  presses.postMessage([pointer, at, what]);
  await heard;
}

/** Hands the host a drawing's two ports and presses in it; answers the script's ends. */
async function press(
  { around, frame }: ReturnType<typeof drawing>,
  // Later than any event of the page, which this DOM stamps on another clock.
  at = Number.POSITIVE_INFINITY,
) {
  const presses = new MessageChannel();
  const answers = new MessageChannel();
  around.defaultView?.dispatchEvent(
    Object.assign(new Event("message"), {
      source: frame.contentWindow,
      data: { type: "block:presses" },
      ports: [presses.port2, answers.port2],
    }),
  );
  const ports = [presses.port1, answers.port1] as const;
  await tell(ports, true, at);
  return ports;
}

it("leaves no stop active once the reader pressed in another drawing, and keeps it in its place", async () => {
  const one = drawing();
  const other = drawing();
  one.listens();
  const before = one.stops();
  before[0]?.focus();
  expect(one.around.activeElement).toBe(before[0]);
  await press(other);
  expect(one.around.activeElement).toBe(one.around.body);
  expect(one.stops()).toEqual(before);
  expect(before[0]?.nextSibling).toBe(one.frame);
});

it("closes both ports of a drawing that is taken down", async () => {
  const closed: string[] = [];
  const [presses, answers] = await press(drawing());
  presses.addEventListener("close", () => closed.push("presses"));
  answers.addEventListener("close", () => closed.push("answers"));
  unmount();
  await expect.poll(() => closed.toSorted()).toEqual(["answers", "presses"]);
});

it("takes no Tab and no Escape in a drawing for a press", async () => {
  const one = drawing();
  searching();
  const ports = await press(one, Date.now() - 500);
  expect(one.choose()).toBe(true);
  for (const what of ["Tab", "Escape"]) {
    await tell(ports, false, Date.now(), what);
    expect(() => one.choose(), what).toThrow("One choice at a time");
  }
  await tell(ports, false, Date.now(), "a");
  expect(one.choose()).toBe(true);
});

/** The page's own window. */
const view = document.defaultView ?? window;
/**
 * An event of the page that happened this many milliseconds ago, on the clock of
 * the window that hears it: this DOM's windows do not share one, as a browser's do.
 */
const aged = (type: string, age: number) =>
  Object.defineProperty(new Event(type, { bubbles: true }), "timeStamp", {
    get(this: Event) {
      return (this.currentTarget as Window).performance.now() - age;
    },
  });
/** The reader in the page's search, a second ago. */
const searching = () => {
  const search = document.body.appendChild(document.createElement("input"));
  search.focus();
  search.dispatchEvent(aged("pointerdown", 1000));
  return search;
};
/** The page's window loses the focus: to a drawing's frame, or outside the page. */
const blur = (to: "drawing" | "outside") => {
  vi.spyOn(document, "hasFocus").mockReturnValue(to === "drawing");
  view.dispatchEvent(new Event("blur"));
};
const REFUSED = "requires transient user activation";

it("takes the click in a drawing that brings the reader back from outside the page", async () => {
  const one = drawing();
  const search = searching();
  blur("outside");
  const clicked = Date.now() - 100;
  // The browser tells of the search's focus again, later than the click.
  search.dispatchEvent(aged("focusin", 0));
  await press(one, clicked);
  expect(one.choose()).toBe(true);
});

it.each(["the page kept", "a drawing took"])(
  "takes no press older than the focus landing on the page, where %s the focus before",
  async (way) => {
    const one = drawing();
    const search = searching();
    if (way === "a drawing took") blur("drawing");
    const clicked = Date.now() - 100;
    search.dispatchEvent(aged("focusin", 0));
    await press(one, clicked);
    expect(() => one.choose()).toThrow(REFUSED);
  },
);

it("excuses only the first focus after the reader comes back", async () => {
  const one = drawing();
  const search = searching();
  blur("outside");
  const other = document.body.appendChild(document.createElement("input"));
  const clicked = Date.now() - 100;
  other.dispatchEvent(aged("focusin", 500));
  search.dispatchEvent(aged("focusin", 0));
  await press(one, clicked);
  expect(() => one.choose()).toThrow(REFUSED);
});

it("ends the reader's place in a drawing when they come back to the page from outside it", async () => {
  const one = drawing();
  const search = searching();
  const ports = await press(one, Date.now() - 500);
  await tell(ports, false, Date.now() - 400);
  expect(one.choose()).toBe(true);
  blur("outside");
  search.dispatchEvent(aged("focusin", 0));
  await tell(ports, false, Date.now() + 1000);
  expect(() => one.choose()).toThrow(REFUSED);
});
