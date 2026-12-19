import { afterEach, expect, it, vi } from "vitest";
import {
  asked,
  button,
  chip,
  forgetAsked,
  open,
  openClasses,
  option,
  popover,
  press,
  rows,
  server,
} from "./narrowed-filters.fixture";
import { forgetChanges } from "./narrowing";
import { close } from "./test-open";

// The fixture imports the app, which imports this client: it is loaded at the
// first request, or the mock and the fixture would wait for each other.
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: async (request) =>
        (await import("./narrowed-filters.fixture")).answer(request),
    }),
  };
});

afterEach(() => {
  close();
  forgetAsked();
  forgetChanges();
});

// The api refuses a filter on a field masked for the reader: the list is then
// read whole, and nothing says or marks what the masked field would tell.
it("lists every value, unmarked, where the narrowing field is masked for the reader", async () => {
  server.refuse = "classes.category";
  await openClasses("?category=Pools&subcategory=Pilates");
  await open("subcategory");
  expect(asked.lists).toEqual([
    { field: "classes.subcategory", by: ["classes.category=Pools"] },
    { field: "classes.subcategory", by: [] },
  ]);
  expect(rows()).toEqual(["Mats", "Pilates", "Swimming"]);
  expect(popover()?.textContent).not.toContain("Narrowed by");
  expect(popover()?.textContent).not.toContain("no match");
  expect(button(popover(), "Show all")).toBeUndefined();
});

it("reads the whole list, unmarked, where the reader may not filter on the narrowing field", async () => {
  server.refuse = "classes.category";
  server.code = "forbidden";
  await openClasses("?category=Pools&subcategory=Pilates");
  await open("subcategory");
  expect(asked.lists).toEqual([
    { field: "classes.subcategory", by: ["classes.category=Pools"] },
    { field: "classes.subcategory", by: [] },
  ]);
  expect(rows()).toEqual(["Mats", "Pilates", "Swimming"]);
  expect(popover()?.textContent).not.toContain("Narrowed by");
  expect(popover()?.textContent).not.toContain("no match");
});

it("marks no chip from a masked field after the reader's change", async () => {
  server.refuse = "classes.category";
  await openClasses("?category=Yoga&subcategory=Mats");
  await open("category");
  await press(button(popover(), "Show all"));
  await press(option("Pools"));
  await press(option("Yoga"));
  // The check ran, was refused and read the list whole.
  const lists = asked.lists.filter(
    (each) => each.field === "classes.subcategory",
  );
  expect(lists.slice(-2)).toEqual([
    { field: "classes.subcategory", by: ["classes.category=Pools"] },
    { field: "classes.subcategory", by: [] },
  ]);
  expect(chip("subcategory").textContent).not.toContain("no match");
});
