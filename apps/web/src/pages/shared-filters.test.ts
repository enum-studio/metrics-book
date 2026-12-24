import { describe, expect, it } from "vitest";
import type { ShellFilter } from "./filters";
import {
  arrivalSearch,
  clearedSearch,
  clearShared,
  filtersSet,
  lastEntity,
  readShared,
  rememberEntity,
  SHARED_CLEARED_KEY,
  SHARED_FILTERS_KEY,
  sharedText,
  sharedValue,
  withAddress,
  writeShared,
} from "./shared-filters";

const PERIOD: ShellFilter = {
  name: "period",
  kind: "period",
  default: "month_to_date",
};
const COMPARE: ShellFilter = { name: "compare", kind: "compare" };
const COUNTRY: ShellFilter = {
  name: "country",
  kind: "dimension",
  dimension: "orders.country",
};
const CURRENCY: ShellFilter = {
  name: "currency",
  kind: "currency",
  default: "EUR",
};

/** A Storage that keeps items in a map, or throws on every call when broken. */
function memory(items: Record<string, string> = {}, broken = false) {
  const kept = new Map(Object.entries(items));
  const fail = () => {
    throw new DOMException(
      "The quota has been exceeded.",
      "QuotaExceededError",
    );
  };
  return {
    kept,
    getItem: (key: string) => (broken ? fail() : (kept.get(key) ?? null)),
    setItem: (key: string, value: string) => {
      if (broken) fail();
      kept.set(key, value);
    },
    removeItem: (key: string) => {
      if (broken) fail();
      kept.delete(key);
    },
  };
}

describe("sharedValue", () => {
  it("keeps an explicit choice and drops a default, an empty list or a value the filter cannot take", () => {
    expect(sharedValue(PERIOD, "last_month")).toBe("last_month");
    expect(sharedValue(PERIOD, "month_to_date")).toBeUndefined();
    expect(sharedValue(PERIOD, "the_ice_age")).toBeUndefined();
    expect(sharedValue(COMPARE, "prior_year")).toBe("prior_year");
    expect(sharedValue(COMPARE, "prior_period")).toBeUndefined();
    expect(sharedValue(COUNTRY, ["DK", "SE"])).toEqual(["DK", "SE"]);
    expect(sharedValue(COUNTRY, "DK")).toEqual(["DK"]);
    expect(sharedValue(COUNTRY, [])).toBeUndefined();
    expect(sharedValue(CURRENCY, "DKK")).toBe("DKK");
    expect(sharedValue(CURRENCY, "EUR")).toBeUndefined();
    expect(sharedValue(COUNTRY, undefined)).toBeUndefined();
  });
});

describe("a dimension with a default", () => {
  const OPENS: ShellFilter = { ...COUNTRY, default: "DK" };

  it("keeps a cleared default as an empty text, and drops the default itself", () => {
    expect(sharedValue(OPENS, "")).toBe("");
    expect(sharedValue(OPENS, [])).toBe("");
    expect(sharedValue(OPENS, ["DK"])).toBeUndefined();
    expect(sharedValue(OPENS, ["SE"])).toEqual(["SE"]);
    expect(filtersSet({}, [OPENS])).toBe(false);
    expect(filtersSet({ country: "" }, [OPENS])).toBe(true);
  });

  it("carries the cleared default to the next page through storage", () => {
    const storage = memory();
    writeShared(
      withAddress({}, [OPENS], { country: "" }),
      "ada",
      only(storage),
    );
    expect(
      arrivalSearch({}, [OPENS], readShared("ada", only(storage))),
    ).toEqual({
      country: "",
    });
  });
});

describe("arrivalSearch", () => {
  const declared = [PERIOD, COUNTRY];

  it("leaves two values of a pick: one filter for the reader, not the shared one", () => {
    expect(
      arrivalSearch({ country: ["DK", "SE"] }, [{ ...COUNTRY, pick: "one" }], {
        country: ["NO"],
      }),
    ).toBeUndefined();
  });

  it("fills each declared filter from the shared state and keeps the rest of the address", () => {
    expect(
      arrivalSearch({ metric_search: "net" }, declared, {
        country: ["DK"],
        channel: ["web"],
        period: "last_month",
      }),
    ).toEqual({ metric_search: "net", country: ["DK"], period: "last_month" });
  });

  it("lets an address that already names a declared filter win", () => {
    expect(
      arrivalSearch({ country: "SE" }, declared, { period: "last_month" }),
    ).toBeUndefined();
  });

  it("changes nothing when the shared state holds none of the page's filters", () => {
    expect(arrivalSearch({}, declared, { channel: ["web"] })).toBeUndefined();
    expect(arrivalSearch({}, [], { channel: ["web"] })).toBeUndefined();
  });

  it("skips a shared value the filter cannot take", () => {
    expect(
      arrivalSearch({}, declared, { period: "the_ice_age" }),
    ).toBeUndefined();
  });
});

describe("withAddress", () => {
  it("sets each declared filter to the address's value and leaves undeclared ones waiting", () => {
    expect(
      withAddress(
        { country: ["DK"], channel: ["web"], period: "last_month" },
        [PERIOD, COUNTRY],
        { country: ["SE", "NO"] },
      ),
    ).toEqual({ country: ["SE", "NO"], channel: ["web"] });
  });

  it("stores nothing for a filter left at its default", () => {
    expect(
      withAddress({}, [PERIOD, COMPARE], {
        period: "month_to_date",
        compare: "prior_year",
      }),
    ).toEqual({ compare: "prior_year" });
  });
});

describe("clearedSearch and filtersSet", () => {
  it("clears only the page's own filters from the address", () => {
    expect(
      clearedSearch(
        { country: ["DK"], period: "last_month", metric_search: "net" },
        [COUNTRY, PERIOD],
      ),
    ).toEqual({ metric_search: "net" });
  });

  it("calls a page filtered only when a declared filter holds more than its default", () => {
    expect(filtersSet({ period: "month_to_date" }, [PERIOD])).toBe(false);
    expect(filtersSet({ channel: ["web"] }, [PERIOD, COUNTRY])).toBe(false);
    expect(filtersSet({ country: ["DK"] }, [PERIOD, COUNTRY])).toBe(true);
  });
});

const entry = (values: unknown, person = "ann") =>
  JSON.stringify({ person, values });

/** A browser whose tabs keep nothing of their own: the last choice alone. */
const only = (last: ReturnType<typeof memory> | undefined) => ({
  tab: undefined,
  last,
});

describe("the browser's copy", () => {
  it("reads back what the same person wrote, and removes the item when nothing is set", () => {
    const storage = memory();
    writeShared(
      { country: ["DK"], period: "last_month" },
      "ann",
      only(storage),
    );
    expect(readShared("ann", only(storage))).toEqual({
      country: ["DK"],
      period: "last_month",
    });
    writeShared({}, "ann", only(storage));
    expect(storage.kept.has(SHARED_FILTERS_KEY)).toBe(false);
  });

  it("does not read one person's values as another's", () => {
    const storage = memory();
    writeShared({ country: ["DK"] }, "ann", only(storage));
    expect(readShared("bob", only(storage))).toEqual({});
    expect(readShared(undefined, only(storage))).toEqual({});
    expect(readShared("ann", only(storage))).toEqual({ country: ["DK"] });
  });

  it("replaces another person's entry on write and stores nothing before the person is known", () => {
    const storage = memory();
    writeShared({ country: ["DK"] }, "ann", only(storage));
    writeShared({ channel: ["web"] }, "bob", only(storage));
    expect(readShared("ann", only(storage))).toEqual({});
    expect(readShared("bob", only(storage))).toEqual({ channel: ["web"] });
    writeShared({ channel: ["web"] }, undefined, only(storage));
    expect(storage.kept.has(SHARED_FILTERS_KEY)).toBe(false);
  });

  it("keeps what a document another site opened wrote out of one the person opened", () => {
    const storage = memory();
    try {
      // Written where the address came from another site, unmarked.
      writeShared({ country: ["guess"] }, "ann", only(storage));
      expect(readShared("ann", only(storage))).toEqual({ country: ["guess"] });
      document.documentElement.setAttribute("data-opened-here", "");
      expect(readShared("ann", only(storage))).toEqual({});
      // The person's own document writes, and reads back, its own values.
      writeShared({ country: ["DK"] }, "ann", only(storage));
      expect(readShared("ann", only(storage))).toEqual({ country: ["DK"] });
    } finally {
      document.documentElement.removeAttribute("data-opened-here");
    }
  });

  it("keeps the last entity of each page for its person alone, until they leave", () => {
    const storage = memory();
    rememberEntity("shop/[product]", "P-1", "ann", storage);
    rememberEntity("shop/[order]", "O-9", "ann", storage);
    rememberEntity("shop/[product]", "P-2", "ann", storage);
    expect(lastEntity("shop/[product]", "ann", storage)).toBe("P-2");
    expect(lastEntity("shop/[order]", "ann", storage)).toBe("O-9");
    expect(lastEntity("shop/[product]", "bob", storage)).toBeUndefined();
    expect(lastEntity("shop/[product]", undefined, storage)).toBeUndefined();
    // The filter values are another entry: one never changes the other.
    expect(storage.getItem(SHARED_FILTERS_KEY)).toBeNull();
    clearShared(only(storage));
    expect(lastEntity("shop/[product]", "ann", storage)).toBeUndefined();
  });

  it("reads the old flat format as nothing shared", () => {
    const storage = memory({
      [SHARED_FILTERS_KEY]: JSON.stringify({ country: ["DK"], period: "x" }),
    });
    expect(readShared("ann", only(storage))).toEqual({});
    expect(readShared("country", only(storage))).toEqual({});
  });

  it("reads malformed or foreign JSON as nothing shared", () => {
    expect(
      readShared("ann", only(memory({ [SHARED_FILTERS_KEY]: "{not json" }))),
    ).toEqual({});
    expect(
      readShared("ann", only(memory({ [SHARED_FILTERS_KEY]: "[1,2]" }))),
    ).toEqual({});
    expect(
      readShared(
        "ann",
        only(
          memory({
            [SHARED_FILTERS_KEY]: entry({
              country: ["DK", 3],
              channel: 7,
              period: "",
              compare: "prior_year",
            }),
          }),
        ),
      ),
    ).toEqual({ period: "", compare: "prior_year" });
    // An empty text is a cleared dimension; it sets nothing on a period.
    expect(arrivalSearch({}, [PERIOD], { period: "" })).toBeUndefined();
  });

  it("never lets a stored key reach an object's prototype", () => {
    const read = readShared(
      "ann",
      only(
        memory({
          [SHARED_FILTERS_KEY]:
            '{"person":"ann","values":{"__proto__": {"polluted": "yes"}}}',
        }),
      ),
    );
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(Reflect.get({}, "polluted")).toBeUndefined();
  });

  it("degrades to no sharing when storage is missing or refuses", () => {
    const broken = memory({}, true);
    expect(readShared("ann", only(broken))).toEqual({});
    expect(() => {
      writeShared({ country: ["DK"] }, "ann", only(broken));
    }).not.toThrow();
    expect(readShared("ann", only(undefined))).toEqual({});
    expect(() => {
      writeShared({ country: ["DK"] }, "ann", only(undefined));
    }).not.toThrow();
  });
});

describe("each tab's own copy", () => {
  /** Two tabs of one browser: each its own store, one last choice. */
  const tabs = () => {
    const last = memory();
    return { last, a: { tab: memory(), last }, b: { tab: memory(), last } };
  };

  it("starts from the last choice made in any tab, and never takes one made later elsewhere", () => {
    const { last, a, b } = tabs();
    writeShared({ country: ["DK"] }, "ann", a);
    expect(readShared("ann", b)).toEqual({ country: ["DK"] });
    writeShared({ country: ["SE"] }, "ann", b);
    expect(readShared("ann", a)).toEqual({ country: ["DK"] });
    expect(readShared("ann", b)).toEqual({ country: ["SE"] });
    expect(readShared("ann", { tab: memory(), last })).toEqual({
      country: ["SE"],
    });
  });

  it("holds that nothing is chosen, when it started so and when it was cleared", () => {
    const { a, b } = tabs();
    expect(readShared("ann", a)).toEqual({});
    writeShared({ country: ["DK"] }, "ann", b);
    expect(readShared("ann", a)).toEqual({});
    writeShared({}, "ann", b);
    writeShared({ country: ["SE"] }, "ann", a);
    expect(readShared("ann", b)).toEqual({});
  });

  it("gives another person in the same tab their own last choice, never this one's", () => {
    const { a, b } = tabs();
    writeShared({ country: ["DK"] }, "ann", a);
    writeShared({ country: ["SE"] }, "bob", b);
    expect(readShared("bob", a)).toEqual({ country: ["SE"] });
    expect(a.tab.getItem(SHARED_FILTERS_KEY)).not.toContain("ann");
  });

  it("does not hand a new tab what a document another site opened chose", () => {
    const { last, a } = tabs();
    try {
      writeShared({ country: ["guess"] }, "ann", a);
      document.documentElement.setAttribute("data-opened-here", "");
      expect(readShared("ann", a)).toEqual({});
      expect(readShared("ann", { tab: memory(), last })).toEqual({});
    } finally {
      document.documentElement.removeAttribute("data-opened-here");
    }
  });

  it("forgets both on sign-out", () => {
    const { last, a } = tabs();
    writeShared({ country: ["DK"] }, "ann", a);
    clearShared(a);
    expect(a.tab.kept.size).toBe(0);
    expect([...last.kept.keys()]).toEqual([SHARED_CLEARED_KEY]);
  });

  it("forgets every tab's on one sign-out, a duplicated or restored tab's too", () => {
    const { last, a, b } = tabs();
    // A view as bob, with a choice made in the other tab.
    writeShared({ customer: ["Acme"] }, "bob", b);
    const copy = { tab: memory(Object.fromEntries(b.tab.kept)), last };
    expect(readShared("bob", copy)).toEqual({ customer: ["Acme"] });
    clearShared(a);
    for (const tab of [b, copy]) {
      expect(sharedText(tab)).toBeNull();
      expect(readShared("bob", tab)).toEqual({});
      // Read once, the old choice is gone from the tab as well.
      expect(JSON.stringify([...tab.tab.kept])).not.toContain("Acme");
    }
    // From here on each tab keeps its own again, until the next clearing.
    writeShared({ customer: ["Nordlys"] }, "bob", b);
    writeShared({ customer: ["Havn"] }, "bob", a);
    expect(readShared("bob", b)).toEqual({ customer: ["Nordlys"] });
    clearShared(b);
    expect(readShared("bob", a)).toEqual({});
  });

  it("never brings an old choice back where the new one does not fit in the tab's store", () => {
    const { last, a, b } = tabs();
    writeShared({ customer: ["Acme"] }, "bob", b);
    clearShared(a);
    const full = {
      ...b.tab,
      setItem: (key: string, value: string) => {
        if (key === SHARED_FILTERS_KEY)
          throw new DOMException("Full", "QuotaExceededError");
        b.tab.setItem(key, value);
      },
    };
    writeShared({ customer: ["Havn"] }, "bob", { tab: full, last });
    expect(readShared("bob", b)).toEqual({ customer: ["Havn"] });
  });

  it("counts no tab's copy once the browser's store was wiped after a sign-out", () => {
    const { last, a, b } = tabs();
    writeShared({ customer: ["Acme"] }, "bob", b);
    // A copy stored where no clearing could be: nothing vouches for it.
    b.tab.removeItem(SHARED_CLEARED_KEY);
    clearShared(a);
    last.kept.clear();
    expect(sharedText(b)).toBeNull();
    expect(readShared("bob", b)).toEqual({});
  });

  it("counts no tab's copy after a sign-out that found the browser's store full", () => {
    const { last, a, b } = tabs();
    writeShared({ customer: ["Acme"] }, "bob", b);
    const full = {
      ...last,
      setItem: () => {
        throw new DOMException("Full", "QuotaExceededError");
      },
    };
    clearShared({ tab: a.tab, last: full });
    expect(sharedText(b)).toBeNull();
    expect(readShared("bob", { tab: b.tab, last: full })).toEqual({});
    expect(readShared("bob", b)).toEqual({});
  });

  it("does not take what it reads or writes for current when a clearing comes in between", () => {
    const { last, a, b } = tabs();
    /** A store that is cleared from the other tab right after `method` on the filters. */
    const crossed = (store: ReturnType<typeof memory>, method: string) => {
      let left = 1;
      const then = () => {
        if (left-- > 0) clearShared(a);
      };
      return {
        ...store,
        getItem: (key: string) => {
          const value = store.getItem(key);
          if (method === "read" && key === SHARED_FILTERS_KEY) then();
          return value;
        },
        setItem: (key: string, value: string) => {
          store.setItem(key, value);
          if (method === "write" && key === SHARED_FILTERS_KEY) then();
        },
      };
    };
    writeShared({ customer: ["Acme"] }, "bob", a);
    readShared("bob", { tab: b.tab, last: crossed(last, "read") });
    expect(readShared("bob", b)).toEqual({});
    writeShared({ customer: ["Acme"] }, "bob", {
      tab: crossed(b.tab, "write"),
      last,
    });
    expect(readShared("bob", b)).toEqual({});
  });

  it("takes the choice made since the clearing in a tab that has not looked since", () => {
    const { a, b } = tabs();
    writeShared({ customer: ["Acme"] }, "bob", b);
    clearShared(a);
    writeShared({ customer: ["Havn"] }, "bob", a);
    expect(readShared("bob", b)).toEqual({ customer: ["Havn"] });
  });

  it("reads the last choice where only the tab's store is blocked", () => {
    const last = memory();
    writeShared({ country: ["DK"] }, "ann", { tab: memory({}, true), last });
    expect(readShared("ann", { tab: memory({}, true), last })).toEqual({
      country: ["DK"],
    });
  });

  it("names the text a page's read is recorded with, the same before and after the tab takes it", () => {
    const { a, b } = tabs();
    expect(sharedText(b)).toBeNull();
    writeShared({ country: ["DK"] }, "ann", a);
    const before = sharedText(b);
    readShared("ann", b);
    expect(sharedText(b)).toBe(before);
    writeShared({}, "ann", b);
    expect(sharedText(b)).toBeNull();
  });
});

describe("a filter the page needs", () => {
  const ONE: ShellFilter = { ...COUNTRY, needed: "one" };
  const SEVERAL: ShellFilter = { ...COUNTRY, needed: "several" };

  it("fills an open one even when the address names other filters", () => {
    const state = { country: ["DK"], period: "last_month" };
    expect(
      arrivalSearch({ period: "last_year" }, [PERIOD, ONE], state),
    ).toEqual({ period: "last_year", country: ["DK"] });
    expect(
      arrivalSearch({ country: ["SE"] }, [PERIOD, ONE], state),
    ).toBeUndefined();
  });

  it("takes no shared list of several where it needs one", () => {
    const state = { country: ["DK", "SE"] };
    expect(arrivalSearch({}, [ONE], state)).toBeUndefined();
    expect(arrivalSearch({}, [SEVERAL], state)).toEqual(state);
  });

  it("keeps the shared value an open address does not hold", () => {
    const state = { country: ["DK", "SE"] };
    expect(withAddress(state, [PERIOD, ONE], {})).toEqual(state);
    expect(withAddress(state, [COUNTRY], {})).toEqual({});
  });

  it("stays when filters are cleared, and alone offers nothing to clear", () => {
    const address = { country: ["DK"], period: "last_year" };
    expect(clearedSearch(address, [PERIOD, ONE])).toEqual({
      country: ["DK"],
    });
    expect(filtersSet({ country: ["DK"] }, [PERIOD, ONE])).toBe(false);
    expect(filtersSet(address, [PERIOD, ONE])).toBe(true);
  });
});
