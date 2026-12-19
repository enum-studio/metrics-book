import { expect, it } from "vitest";
import { accessSearch, peoplePageSearch, peopleSearch } from "./url-state";

const fromAddress = (q: unknown) => ({
  q,
  __TSearchSchemaInput__: "TSearchSchemaInput" as const,
});

it("keeps the people search as typed and ignores anything but text", () => {
  expect(peopleSearch(fromAddress("Ann "))).toEqual({ q: "Ann " });
  expect(peopleSearch(fromAddress(0))).toEqual({});
  expect(peopleSearch(fromAddress(""))).toEqual({});
});

it("keeps the tab and the list of the Access page and ignores what it does not have", () => {
  const address = { ...fromAddress("ann"), tab: "rules", show: "suspended" };
  expect(accessSearch(address)).toEqual({
    q: "ann",
    tab: "rules",
    show: "suspended",
  });
  expect(accessSearch({ ...address, tab: "people", show: "members" })).toEqual({
    q: "ann",
  });
});

it("opens a saved address of the People page where its list is now", () => {
  const address = (view: unknown) => ({ ...fromAddress("ann"), view });
  expect(peoplePageSearch(address("automatic"))).toEqual({
    q: "ann",
    tab: "rules",
  });
  expect(peoplePageSearch(address("no-access"))).toEqual({
    q: "ann",
    show: "no-access",
  });
  expect(peoplePageSearch(address("people"))).toEqual({ q: "ann" });
});
