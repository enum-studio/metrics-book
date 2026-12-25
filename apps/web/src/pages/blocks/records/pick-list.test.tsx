import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { PickList, pickedLabels, SHOWN } from "./pick-list";
import { picksIn } from "./choices-field";

const host = document.createElement("form");
const root = createRoot(host);
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  act(() => {
    root.render(null);
  });
});

const picks = Array.from({ length: SHOWN + 10 }, (_, at) => ({
  value: `id-${String(at)}`,
  label: `Warehouse ${String(at)}`,
}));
const radios = () => [
  ...host.querySelectorAll<HTMLInputElement>("input[type=radio]"),
];
const search = (text: string) => {
  const box = host.querySelector<HTMLInputElement>("input[type=search]");
  const set = Reflect.get(
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value") ?? {},
    "set",
  ) as (this: HTMLInputElement, value: string) => void;
  act(() => {
    if (box !== null) set.call(box, text);
    box?.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

it("draws the most it shows, and keeps the picked one through a search", () => {
  act(() => {
    root.render(<PickList name="warehouse" legend="Warehouse" picks={picks} />);
  });
  expect(radios()).toHaveLength(SHOWN);

  search("Warehouse 57");
  act(() => {
    radios()[0]?.click();
  });
  search("Warehouse 3");

  expect(new FormData(host).get("warehouse")).toBe("id-57");
});

const boxes = () => [
  ...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]"),
];

it("ticks several of a short list with no search, up to the most it takes", () => {
  act(() => {
    root.render(
      <PickList
        name="days"
        legend="Days"
        picks={picks.slice(0, 3)}
        required
        multiple={{ min: 1, max: 2 }}
      />,
    );
  });
  expect(host.querySelector("input[type=search]")).toBeNull();
  expect(boxes().map((box) => box.required)).toEqual([true, true, true]);

  act(() => {
    boxes()[2]?.click();
  });
  act(() => {
    boxes()[0]?.click();
  });

  expect(new FormData(host).getAll("days")).toEqual(["id-0", "id-2"]);
  expect(boxes().map((box) => box.disabled)).toEqual([false, true, false]);
  expect(boxes().some((box) => box.required)).toBe(false);
  expect(host.textContent).toContain("Pick up to 2.");
});

it("keeps what is ticked of a long list through a search", () => {
  act(() => {
    root.render(
      <PickList
        name="days"
        legend="Days"
        picks={picks}
        multiple={{ min: 0 }}
      />,
    );
  });
  search("Warehouse 57");
  act(() => {
    boxes()[0]?.click();
  });
  search("Warehouse 3");
  act(() => {
    boxes()[1]?.click();
  });
  search("Warehouse 9");

  expect(new FormData(host).getAll("days")).toEqual(["id-57", "id-3"]);
});

it("writes out the marks in a service's label and value, and picks the value as it is", () => {
  const from = {
    action: "lists",
    table: "lists",
    value: "id",
    label: "title",
    row: false,
  };
  const value = "a\u202eb";
  const fetched = picksIn(from, {
    lists: [{ id: value, title: "Spring\u200b\u0007" }],
  });
  act(() => {
    root.render(<PickList name="list" legend="List" picks={fetched} />);
  });
  expect(host.querySelector("label")?.textContent).toBe(
    "Spring<U+200B><U+0007> a<U+202E>b",
  );

  act(() => {
    radios()[0]?.click();
  });

  expect(new FormData(host).get("list")).toBe(value);
  expect([...pickedLabels(host)]).toEqual([
    [JSON.stringify(["list", value]), "Spring\u200b\u0007"],
  ]);
});
