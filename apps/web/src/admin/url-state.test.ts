import { expect, it } from "vitest";
import { peoplePageSearch, peopleSearch } from "./url-state";

const fromAddress = (q: unknown) => ({
  q,
  __TSearchSchemaInput__: "TSearchSchemaInput" as const,
});

it("keeps the people search as typed and ignores anything but text", () => {
  expect(peopleSearch(fromAddress("Ann "))).toEqual({ q: "Ann " });
  expect(peopleSearch(fromAddress(0))).toEqual({});
  expect(peopleSearch(fromAddress(""))).toEqual({});
});

it("keeps the open list of the People page and ignores one it does not have", () => {
  const address = (view: unknown) => ({ ...fromAddress("ann"), view });
  expect(peoplePageSearch(address("automatic"))).toEqual({
    q: "ann",
    view: "automatic",
  });
  expect(peoplePageSearch(address("people"))).toEqual({ q: "ann" });
});
