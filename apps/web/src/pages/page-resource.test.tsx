import { afterEach, expect, it } from "vitest";
import { pageQuery } from "./data";
import { close, openAt, PAGE } from "./test-open";

afterEach(close);

it("offers Save, usage and questions on an exact page", async () => {
  await openAt("/pages/sales/overview");
  expect(document.querySelector("[data-resource-meta='page']")).not.toBeNull();
});

it("offers no Save, usage or questions on an entity page, which the api does not count", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      parameter: {
        name: "partner",
        dimension: "partners.partner",
        value: "no_tracked_visit",
      },
    });
  });
  // The stored key reads as a name, as every stored code does (#715).
  expect(document.querySelector("h1")?.textContent).toBe("No Tracked Visit");
  expect(document.querySelector("[data-resource-meta]")).toBeNull();
});
