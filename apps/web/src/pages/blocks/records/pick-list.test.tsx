import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { PickList, SHOWN } from "./pick-list";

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
