import { expect, test } from "vitest";
import {
  ANFRA_BASE_HEAP_BYTES,
  ANFRA_QUERIES_IN_FLIGHT,
  ANFRA_SLOT_HEAP_BYTES,
  anfraQuerySlots,
  answerCacheBytes,
} from "./engine.js";

const MIB = 1024 * 1024;
// What Node gives V8 at the api's 512 MiB floor and at 2 GiB, measured in the api image.
const FLOOR_HEAP = 259 * MIB;
const SIZED_HEAP = 1120 * MIB;

test("an api nobody sized runs two anfra queries at once", () => {
  expect(anfraQuerySlots({}, FLOOR_HEAP)).toBe(2);
  expect(anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: "" }, FLOOR_HEAP)).toBe(2);
  // The test process sets none, so the shared gate keeps its old width.
  expect(ANFRA_QUERIES_IN_FLIGHT).toBe(2);
});

test("a sized api runs as many as its heap holds, and no more", () => {
  const fit = Math.floor(
    (SIZED_HEAP - ANFRA_BASE_HEAP_BYTES) / ANFRA_SLOT_HEAP_BYTES,
  );
  expect(fit).toBe(16);
  expect(anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: "14" }, SIZED_HEAP)).toBe(
    14,
  );
  expect(
    anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: String(fit) }, SIZED_HEAP),
  ).toBe(fit);
  expect(() =>
    anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: String(fit + 1) }, SIZED_HEAP),
  ).toThrow(
    /holds 16\. Give the api more memory or set ANFRA_QUERIES_IN_FLIGHT=16/u,
  );
  // Two fit the floor's heap exactly; a third does not.
  expect(anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: "2" }, FLOOR_HEAP)).toBe(2);
  expect(() =>
    anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: "3" }, FLOOR_HEAP),
  ).toThrow(/ANFRA_QUERIES_IN_FLIGHT=2$/u);
});

test.each(["0", "-1", "2.5", "abc", "65", "1e3", " 4"])(
  "ANFRA_QUERIES_IN_FLIGHT=%j stops start-up",
  (raw) => {
    expect(() =>
      anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: raw }, 64 * 1024 * MIB),
    ).toThrow(/must be an integer from 1 to 64/u);
  },
);

test("a heap limit that is not a number stops start-up", () => {
  expect(() =>
    anfraQuerySlots({ ANFRA_QUERIES_IN_FLIGHT: "4" }, Number.NaN),
  ).toThrow(/heap limit is not a number/u);
});

test("kept answers take a third of what the slots leave, never less than 32 MiB", () => {
  // The 512 MiB api keeps the 32 MiB it always kept beside its two slots.
  expect(answerCacheBytes(FLOOR_HEAP, 2)).toBe(32 * MIB);
  // A 2 GiB api with six slots: a third of the heap past the base and slots.
  const sized = answerCacheBytes(SIZED_HEAP, 6);
  expect(sized).toBe(
    Math.floor(
      (SIZED_HEAP - ANFRA_BASE_HEAP_BYTES - 6 * ANFRA_SLOT_HEAP_BYTES) / 3,
    ),
  );
  // What is left still holds every slot's answer being built.
  expect(
    SIZED_HEAP - ANFRA_BASE_HEAP_BYTES - (sized - 32 * MIB),
  ).toBeGreaterThanOrEqual(6 * ANFRA_SLOT_HEAP_BYTES);
});
