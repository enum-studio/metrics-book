import { act } from "react";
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
  settle,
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

const status = () =>
  popover()?.querySelector("[role=status]")?.textContent ?? "";

it("reads nothing about narrowing on a page load or a link, though a value does not fit", async () => {
  const { router } = await openClasses("?category=Pools&subcategory=Pilates");
  expect(asked).toEqual({ lists: [], datasets: 0 });
  expect(chip("subcategory").textContent).not.toContain("no match");
  await act(async () => {
    await router.navigate({
      to: "/pages/$",
      params: { _splat: "sales/overview" },
      search: { category: "Yoga", subcategory: "Swimming" },
    });
  });
  await settle();
  expect(asked).toEqual({ lists: [], datasets: 0 });
  expect(chip("subcategory").textContent).not.toContain("no match");
});

it("narrows a menu, keeps and marks the value that does not fit, and shows all until it closes", async () => {
  const { router } = await openClasses("?category=Pools&subcategory=Pilates");
  const address = router.state.location.href;
  await open("subcategory");
  expect(asked.lists).toEqual([
    { field: "classes.subcategory", by: ["classes.category=Pools"] },
  ]);
  expect(status()).toBe("Narrowed by Category");
  expect(rows()).toEqual(["Pilatesno match", "Swimming"]);
  await press(button(popover(), "Show all"));
  expect(rows()).toEqual(["Pilatesno match", "Mats", "Swimming"]);
  expect(status()).toBe("Showing all values");
  expect(document.activeElement?.getAttribute("type")).toBe("search");
  // Looking changes no filter.
  expect(router.state.location.href).toBe(address);
});

it("narrows each of two filters on one model by the other, so neither can strand a reader", async () => {
  await openClasses("?category=Yoga&subcategory=Pilates");
  await open("category");
  expect(rows()).toEqual(["Yoga"]);
  expect(status()).toBe("Narrowed by Subcategory");
  await press(button(popover(), "Show all"));
  expect(rows()).toEqual(["Pools", "Yoga"]);
});

it("marks the other chip after the reader's change, and Remove takes only that value", async () => {
  const { router } = await openClasses(
    "?category=Yoga&subcategory=%5B%22Mats%22%2C%22Pilates%22%5D",
  );
  await open("category");
  await press(button(popover(), "Show all"));
  await press(option("Pools"));
  await press(option("Yoga"));
  const subcategory = chip("subcategory");
  expect(subcategory.querySelector("[role=status]")?.textContent).toBe(
    "Subcategory, Mats and Pilates: no match",
  );
  expect(chip("category").textContent).not.toContain("no match");
  // One list read for each change that narrows a chosen filter.
  expect(
    asked.lists.filter((each) => each.field === "classes.subcategory"),
  ).toEqual([
    { field: "classes.subcategory", by: ["classes.category=Yoga|Pools"] },
    { field: "classes.subcategory", by: ["classes.category=Pools"] },
  ]);
  const remove = button(subcategory, "Remove");
  expect(remove?.getAttribute("aria-label")).toBe(
    "Remove Mats and Pilates from Subcategory, no match",
  );
  await press(remove);
  expect(router.state.location.search).not.toHaveProperty("subcategory");
  expect(document.querySelector("fieldset [data-filter=subcategory]")).toBe(
    null,
  );
});

it("marks nothing where the narrowed list is cut", async () => {
  server.many = true;
  await openClasses("?category=Yoga&subcategory=Pilates");
  await open("category");
  await press(button(popover(), "Show all"));
  await press(option("Pools"));
  expect(asked.lists.some((each) => each.field === "classes.subcategory")).toBe(
    true,
  );
  expect(chip("subcategory").textContent).not.toContain("no match");
  expect(button(chip("subcategory"), "Remove")).toBeUndefined();
});

/** The reader's own change that leaves Pilates outside: Category to Pools. */
const switchToPools = async () => {
  await open("category");
  await press(button(popover(), "Show all"));
  await press(option("Pools"));
  await press(option("Yoga"));
};
const subcategoryReads = () =>
  asked.lists.filter((each) => each.field === "classes.subcategory").length;
const move = async (go: () => unknown) => {
  await act(async () => {
    await go();
  });
  await settle();
};

it("drops the mark on a link or a saved view after the reader's change, and reads nothing", async () => {
  const { router } = await openClasses("?category=Yoga&subcategory=Pilates");
  await switchToPools();
  expect(chip("subcategory").textContent).toContain("no match");
  const read = subcategoryReads();
  // It keeps the category the reader chose and brings its own subcategory.
  await move(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: "sales/overview" },
      search: { category: "Pools", subcategory: "Mats" },
    }),
  );
  expect(chip("subcategory").textContent).not.toContain("no match");
  expect(subcategoryReads()).toBe(read);
});

it("marks nothing after Back or Forward", async () => {
  const { router } = await openClasses("?category=Yoga&subcategory=Pilates");
  await switchToPools();
  const read = subcategoryReads();
  await move(() => {
    router.history.back();
  });
  await move(() => {
    router.history.forward();
  });
  expect(router.state.location.search).toMatchObject({ category: ["Pools"] });
  expect(chip("subcategory").textContent).not.toContain("no match");
  expect(subcategoryReads()).toBe(read);
});

it("keeps the mark when the reader removes a filter the address does not hold", async () => {
  const { router } = await openClasses("?category=Yoga&subcategory=Pilates");
  await switchToPools();
  // Its default is not in the address; its cross writes `level=` there.
  await press(chip("level").querySelector(".dim-x"));
  expect(router.state.location.search).toHaveProperty("level", "");
  expect(chip("subcategory").textContent).toContain("no match");
});

it("takes choosing what is already chosen as no change", async () => {
  const { router } = await openClasses(
    "?category=Pools&subcategory=Pilates",
    "one",
  );
  const address = router.state.location.href;
  await open("subcategory");
  await press(button(popover(), "Show all"));
  await press(button(popover(), "Pilatesno match"));
  // Not written again in another form, which would read as a move.
  expect(router.state.location.href).toBe(address);
  // The link's own values, so nothing is read against them.
  expect(chip("category").textContent).not.toContain("no match");
  expect(
    asked.lists.filter((each) => each.field === "classes.category"),
  ).toEqual([]);
});

it("marks a needed filter's chip from its own list, and offers no way to empty it", async () => {
  await openClasses("?category=Yoga&subcategory=Pilates", "several");
  await switchToPools();
  expect(
    chip("subcategory").querySelector("[role=status]")?.textContent,
  ).toContain("no match");
  expect(button(chip("subcategory"), "Remove")).toBeUndefined();
  await open("subcategory");
  expect(rows()).toEqual(["Pilatesno match", "Swimming"]);
  await press(button(popover(), "Show all"));
  expect(document.activeElement?.getAttribute("type")).toBe("search");
});
