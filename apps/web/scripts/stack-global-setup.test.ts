// @vitest-environment node
import { expect, it } from "vitest";
import { seedFailure } from "./stack-global-setup";

it("keeps the seed refusal readable without asking Vite to map a startup stack", () => {
  const error = seedFailure("The sample order query returned no row");
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe("The sample order query returned no row");
  expect(error.stack).toBe("Error: The sample order query returned no row");
});
