import { afterEach, expect, it } from "vitest";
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

/** Tells a pointer press as the plugin's code in the frame does; answers its two ports. */
async function press({ around, frame }: ReturnType<typeof drawing>) {
  const presses = new MessageChannel();
  const answers = new MessageChannel();
  around.defaultView?.dispatchEvent(
    Object.assign(new Event("message"), {
      source: frame.contentWindow,
      data: { type: "block:presses" },
      ports: [presses.port2, answers.port2],
    }),
  );
  const heard = new Promise((resolve) => {
    answers.port1.onmessage = resolve;
  });
  // Later than any event of the page, which this DOM stamps on another clock.
  presses.port1.postMessage([true, Number.POSITIVE_INFINITY]);
  await heard;
  return [presses.port1, answers.port1];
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
  presses?.addEventListener("close", () => closed.push("presses"));
  answers?.addEventListener("close", () => closed.push("answers"));
  unmount();
  await expect.poll(() => closed.toSorted()).toEqual(["answers", "presses"]);
});
