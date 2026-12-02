import { expect, it } from "vitest";
import { peopleSearch } from "./url-state";

const fromAddress = (q: unknown) => ({
  q,
  __TSearchSchemaInput__: "TSearchSchemaInput" as const,
});

it("keeps the people search as typed and ignores anything but text", () => {
  expect(peopleSearch(fromAddress("Ann "))).toEqual({ q: "Ann " });
  expect(peopleSearch(fromAddress(0))).toEqual({});
  expect(peopleSearch(fromAddress(""))).toEqual({});
});
