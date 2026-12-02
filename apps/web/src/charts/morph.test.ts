import { afterEach, expect, it } from "vitest";
import {
  arriveMorph,
  clearMorph,
  morphKey,
  morphPending,
  startMorph,
} from "./morph";

afterEach(() => {
  clearMorph();
  document.body.replaceChildren();
});

/** A tile or a header, by its name. */
function part() {
  const root = document.createElement("div");
  const name = document.createElement("p");
  name.dataset.morph = "name";
  root.append(name);
  document.body.append(root);
  return root;
}

const names = (root: Element) =>
  [...root.querySelectorAll<HTMLElement>("[data-morph]")].map((element) =>
    element.style.getPropertyValue("view-transition-name"),
  );

it("names the clicked tile's name through the CSSOM and the first matching part of the next page", () => {
  const tile = part();
  const key = morphKey("shop", "net_sales");
  startMorph(key, tile);
  expect(morphPending()).toBe(true);
  expect(names(tile)).toEqual(["mb-morph-name"]);
  expect(tile.querySelector("[data-morph]")?.getAttribute("style")).toContain(
    "view-transition-name",
  );
  tile.remove();
  const header = part();
  const second = part();
  arriveMorph(key, header);
  arriveMorph(key, second);
  expect(names(header)).toEqual(["mb-morph-name"]);
  expect(names(second)).toEqual([""]);
});

it("names nothing for another metric, and clears every name when the transition finishes", () => {
  const tile = part();
  startMorph(morphKey("shop", "net_sales"), tile);
  const other = part();
  arriveMorph(morphKey("shop", "orders"), other);
  expect(names(other)).toEqual([""]);
  clearMorph();
  expect(names(tile)).toEqual([""]);
  expect(morphPending()).toBe(false);
  const header = part();
  arriveMorph(morphKey("shop", "net_sales"), header);
  expect(names(header)).toEqual([""]);
});
