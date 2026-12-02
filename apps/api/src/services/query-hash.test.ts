import { expect, it } from "vitest";
import { sha256 } from "./audit-name.js";
import { queryHash } from "./query.js";

it("keeps unfiltered audit hashes stable and separates filtered requests from any AQL text", () => {
  const input = { filters: [], conditions: [], sorts: [], dateDrills: [] };
  expect(queryHash("x")).toBe(sha256("x"));
  expect(queryHash(JSON.stringify(["x", input]))).not.toBe(
    queryHash("x", input),
  );
});
