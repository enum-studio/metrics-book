import { afterEach, expect, it } from "vitest";
import { close, openAt } from "../pages/test-open";

afterEach(close);

const overview = () =>
  [...document.querySelectorAll("a")].find(
    (link) => link.textContent === "Overview",
  );

it("marks an entry above the tree only on its own page, not inside a folder", async () => {
  await openAt("/catalog/models?path=models/staging");
  expect(overview()?.getAttribute("aria-current")).toBeNull();
  close();
  await openAt("/catalog/models");
  expect(overview()?.getAttribute("aria-current")).toBe("page");
});
