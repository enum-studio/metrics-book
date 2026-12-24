import { expect, it } from "vitest";
import { blockPlace } from "./arrival";

const [A, B] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
const hash = (place: string, key: string) => `block=${place}-${key}`;

it("finds the block at its place, else at the first place with its key", () => {
  // The same key twice: the place decides.
  expect(blockPlace([[A, B], [A]], hash("1.0", A))).toBe("1.0");
  expect(blockPlace([[A, B], [A]], hash("0.0", A))).toBe("0.0");
  // Moved: the first one with the key.
  expect(blockPlace([[B], [A], [A]], hash("0.0", A))).toBe("1.0");
  expect(blockPlace([[A]], hash("0.0", B))).toBeNull();
  expect(blockPlace([[A]], "a-heading")).toBeNull();
});
