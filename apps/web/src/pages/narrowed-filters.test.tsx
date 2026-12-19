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

it("narrows each of two filters on one model by the other where neither is under the other", async () => {
  await openClasses("?category=Yoga&subcategory=Pilates");
  await open("category");
  expect(rows()).toEqual(["Yoga"]);
  expect(status()).toBe("Narrowed by Subcategory");
  await press(button(popover(), "Show all"));
  expect(rows()).toEqual(["Pools", "Yoga"]);
});

it("keeps every value in the list of the filter another is under", async () => {
  await openClasses("?category=Yoga&subcategory=Pilates", {
    under: "category",
  });
  await open("category");
  expect(rows()).toEqual(["Pools", "Yoga"]);
  expect(status()).toBe("");
  expect(button(popover(), "Show all")).toBeUndefined();
  expect(asked.lists).toEqual([{ field: "classes.category", by: [] }]);
  // Changing the child never marks its parent.
  await press(chip("category").querySelector(".dim-open"));
  await open("subcategory");
  expect(rows()).toEqual(["Mats", "Pilates"]);
  await press(option("Mats"));
  expect(chip("category").textContent).not.toContain("no match");
});

/** One value of each category; unticking Yoga leaves Mats without one. */
const BOTH =
  "?category=%5B%22Yoga%22%2C%22Pools%22%5D&subcategory=%5B%22Mats%22%2C%22Swimming%22%5D";

it("removes only the value that no longer fits from a needed filter", async () => {
  const { router } = await openClasses(BOTH, { needed: "several" });
  await open("category");
  await press(option("Yoga"));
  const remove = button(chip("subcategory"), "Remove");
  expect(remove?.getAttribute("aria-label")).toBe(
    "Remove Mats from Subcategory, no match",
  );
  await press(remove);
  expect(router.state.location.search).toMatchObject({
    subcategory: ["Swimming"],
  });
  expect(chip("subcategory").textContent).not.toContain("no match");
});

it("leaves Remove off a phone where one value is chosen, since the cross does it", async () => {
  await openClasses("?category=Yoga&subcategory=Pilates");
  await switchToPools();
  expect(button(chip("subcategory"), "Remove")?.className).toContain(
    "max-sm:hidden",
  );
});

it("puts a value left out last while searching, so Enter does not take it", async () => {
  await openClasses("?category=Pools&subcategory=Pilates", {
    needed: "several",
  });
  await open("subcategory");
  await press(button(popover(), "Show all"));
  expect(rows()).toEqual(["Pilatesno match", "Mats", "Swimming"]);
  const box = popover()?.querySelector("input[type=search]");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(box, "i");
    box?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  expect(rows()).toEqual(["Swimming", "Pilatesno match"]);
});

it.each([undefined, "several"] as const)(
  "offers Show all when the narrowed read fails (needed: %s)",
  async (needed) => {
    server.fails = true;
    await openClasses("?category=Pools&subcategory=Pilates", {
      ...(needed !== undefined && { needed }),
    });
    await open("subcategory");
    expect(popover()?.textContent).toContain("Narrowed by Category");
    expect(rows()).toEqual([]);
    await press(button(popover(), "Show all"));
    expect(rows()).toEqual(["Mats", "Pilates", "Swimming"]);
    expect(popover()?.textContent).not.toContain("warehouse");
    expect(popover()?.textContent).not.toContain("no match");
  },
);

it("marks the other chip after the reader's change, and Remove takes only that value", async () => {
  const { router } = await openClasses(BOTH);
  await open("category");
  await press(option("Yoga"));
  const subcategory = chip("subcategory");
  expect(subcategory.querySelector("[role=status]")?.textContent).toBe(
    "Subcategory, Mats: no match",
  );
  expect(chip("category").textContent).not.toContain("no match");
  // One list read for the change that narrows a chosen filter.
  expect(
    asked.lists.filter((each) => each.field === "classes.subcategory"),
  ).toEqual([{ field: "classes.subcategory", by: ["classes.category=Pools"] }]);
  const remove = button(subcategory, "Remove");
  expect(remove?.getAttribute("aria-label")).toBe(
    "Remove Mats from Subcategory, no match",
  );
  expect(remove?.className).not.toContain("max-sm:hidden");
  await press(remove);
  expect(router.state.location.search).toMatchObject({
    subcategory: ["Swimming"],
  });
  expect(chip("subcategory").textContent).not.toContain("no match");
});

it("ticks the listed decimal the filter holds in fewer digits", async () => {
  server.decimals = true;
  await openClasses("?category=4.5&subcategory=Pilates");
  await open("category");
  // Its row reads as the chip does, and is the ticked one.
  expect(rows()).toEqual(["4.5", "5.00"]);
  expect(option("4.5")?.checked).toBe(true);
  expect(popover()?.textContent).not.toContain("no match");
});

it("does the same in a needed filter's list", async () => {
  server.decimals = true;
  await openClasses("?category=Yoga&subcategory=4.5", { needed: "several" });
  await open("subcategory");
  expect(rows()).toEqual(["4.5", "5.00"]);
  expect(option("4.5")?.checked).toBe(true);
});

it("offers Show all while the narrowed list is still loading", async () => {
  const release = Promise.withResolvers<undefined>();
  server.held = release.promise;
  await openClasses("?category=Pools&subcategory=Pilates");
  await open("subcategory");
  expect(popover()?.textContent).toContain("Loading values");
  expect(popover()?.textContent).toContain("Narrowed by Category");
  await press(button(popover(), "Show all"));
  expect(rows()).toEqual(["Mats", "Pilates", "Swimming"]);
  release.resolve(undefined);
  await settle();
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
  const { router } = await openClasses("?category=Pools&subcategory=Pilates", {
    needed: "one",
  });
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
  await openClasses("?category=Yoga&subcategory=Pilates", {
    needed: "several",
  });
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
