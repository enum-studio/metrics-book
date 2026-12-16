import { expect, it } from "vitest";
import { anfraAmlEngine } from "./anfra-aml-engine.js";

it("is the image's engine until the operator sets one", () => {
  expect(anfraAmlEngine({})).toBe("rust");
  expect(anfraAmlEngine({ ANFRA_AML_ENGINE: "ts" })).toBe("ts");
});

// An empty value reaches anfra as its own default, ts, so it is no rust.
it.each(["", "Rust", "wasm"])("refuses %j", (raw) => {
  expect(() => anfraAmlEngine({ ANFRA_AML_ENGINE: raw })).toThrow(
    "ANFRA_AML_ENGINE must be rust or ts",
  );
});
