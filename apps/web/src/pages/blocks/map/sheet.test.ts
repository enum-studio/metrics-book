import { expect, it } from "vitest";
import { restingStand, sheetHeight } from "./sheet";

const BLOCK = 600;

it("comes to rest at the nearest stand when let go slowly", () => {
  expect(restingStand(120, 0, BLOCK)).toBe("peek");
  expect(restingStand(280, 0, BLOCK)).toBe("half");
  expect(restingStand(500, 0, BLOCK)).toBe("full");
});

it("goes on to the next stand when flicked", () => {
  const half = sheetHeight("half", BLOCK);
  expect(restingStand(half + 20, 1, BLOCK)).toBe("full");
  expect(restingStand(half - 20, -1, BLOCK)).toBe("peek");
  expect(restingStand(sheetHeight("full", BLOCK), 1, BLOCK)).toBe("full");
});
