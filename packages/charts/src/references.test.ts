import { expect, it } from "vitest";
import { namedReferences } from "./references.js";

const names: Record<string, string> = {
  number_of_memberships_sold: "Memberships sold",
};
const named = (key: string) => names[key];

it("reads a reference as the name it is given, else as its key in words", () => {
  expect(
    namedReferences("Share of [[number_of_memberships_sold]] renewed.", named),
  ).toBe("Share of Memberships sold renewed.");
  expect(namedReferences("Sum of [[net_sales]] and [1] more.", named)).toBe(
    "Sum of Net sales and [1] more.",
  );
});

it("reads a reference a cut left open at the end, and nothing else as one", () => {
  expect(namedReferences("Every sale in [[number_of_member", named)).toBe(
    "Every sale in Number of member",
  );
  expect(namedReferences("Every sale in [[orders]", named)).toBe(
    "Every sale in Orders",
  );
  expect(namedReferences("Every sale in [[sales.", named)).toBe(
    "Every sale in Sales",
  );
  expect(namedReferences("Mid [[orders] text", named)).toBe(
    "Mid [[orders] text",
  );
  expect(namedReferences("A [[ ]] gap and [x]", named)).toBe("A  gap and [x]");
});

it("reads a qualified key by its own name, not its path", () => {
  expect(
    namedReferences("See [[template:ecommerce@1/metric:net_sales]].", named),
  ).toBe("See Net sales.");
  expect(namedReferences("See [[sales.net_sales]].", named)).toBe(
    "See Net sales.",
  );
});

it("leaves what the api withheld as it says it", () => {
  expect(namedReferences("Orders less another metric.", named)).toBe(
    "Orders less another metric.",
  );
});
