import { afterEach, expect, it } from "vitest";
import { blockPlugin } from "./bridge";

// The page's Tab stops beside a drawing, in the document around its frame. That
// document keeps its own active element when the reader goes elsewhere, as every
// document may, so a drawing that focuses it would put them back on the stop.
type Mount = NonNullable<
  NonNullable<ReturnType<typeof blockPlugin>["host"]>["mount"]
>;

let unmount: unknown;
afterEach(() => {
  if (typeof unmount === "function") (unmount as () => void)();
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
  unmount = host?.mount?.({
    frame,
    emit: () => undefined,
    on: (name: string, listener: () => void) => {
      heard.set(name, listener);
      return () => undefined;
    },
  } as unknown as Parameters<Mount>[0]);
  return {
    around,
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
