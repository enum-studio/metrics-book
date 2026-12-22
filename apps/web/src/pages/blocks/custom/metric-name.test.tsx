import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { drawnRefsOf } from "@metrics-book/charts/drawn-refs";
import { describe, expect, it } from "vitest";
import { mountReport } from "../../../reports/host";
import { pageFilters } from "../../filters";
import { SHELL, TODAY } from "../../test-open";
import type { NameShown } from "../drawn-marks";
import { blockPlugin, type RowsGroup } from "./bridge";
import { blockDefinition } from ".";
import { figuresOfBlock, figuresOfDrawn } from "./metric-figures";

const props = {
  inputs: {},
  filters: pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  ),
  parameter: null,
  width: "half",
  theme: "light",
} as const;

const drawn = {
  "sales.net_sales": {
    label: "Net sales",
    short_name: "Sales",
    text: "Sales after returns.",
    tags: ["unit:money", "rollup:sum"],
    format: "#,##0",
  },
  "sales.orders": {
    label: "Orders",
    text: "Orders placed.",
    tags: ["unit:count"],
    format: "#,##0",
  },
};

/** A block's plugin over the figures its page read, and what it was told to show. */
function mounted(options: { rows?: boolean } = {}) {
  const shown: (NameShown | null)[] = [];
  const opened: [string, RowsGroup[]][] = [];
  const figures = figuresOfDrawn(drawn, [
    { dataset: "sales", metric: "net_sales" },
  ]);
  const mount = mountReport(
    document.body,
    blockDefinition(""),
    {},
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    {
      plugins: [
        blockPlugin(
          props,
          [],
          [],
          [],
          undefined,
          undefined,
          {},
          {
            figures: { ...figures, formats: {}, writer: "(() => String)" },
            showName: (name) => {
              shown.push(name);
              return true;
            },
            ...(options.rows && {
              showRows: (key, groups) => {
                opened.push([key, groups]);
                return true;
              },
            }),
          },
        ),
      ],
    },
  );
  return { mount, shown, opened };
}

// jsdom has no user activation: the page has had no press.
Object.defineProperty(navigator, "userActivation", {
  value: { isActive: false },
  configurable: true,
});

describe("a metric's name in a drawing", () => {
  it("shows the metric's own words under the place the drawing names", async () => {
    const { mount, shown } = mounted();
    try {
      await mount.call("block.name", {
        key: "sales.net_sales",
        box: { left: 10, top: 20, width: 80, height: 16 },
        state: "pointed",
        // Whatever else a script sends is not read.
        text: "Click here for a prize",
      });
      expect(shown).toEqual([
        {
          meaning: {
            name: "Net sales",
            text: "Sales after returns.",
            // The page that holds the definition, of the metric the block
            // was told of and no other (the card shows it only where the
            // project serves it, and only on a press).
            opens: { dataset: "sales", metric: "net_sales" },
          },
          box: { left: 10, top: 20, width: 80, height: 16 },
          state: "pointed",
        },
      ]);
      await mount.call("block.name", { key: null });
      expect(shown.at(-1)).toBeNull();
    } finally {
      mount.unmount();
    }
  });

  it("opens the card only on the reader's own press, whatever the script asks", async () => {
    const { mount, shown } = mounted();
    try {
      // No press has reached the page: a kept name is refused, and nothing shows.
      await expect(
        mount.call("block.name", {
          key: "sales.net_sales",
          box: { left: 0, top: 0, width: 10, height: 10 },
          state: "kept",
        }),
      ).rejects.toThrow("only on the reader's own press");
      expect(shown).toEqual([]);
    } finally {
      mount.unmount();
    }
  });

  it("refuses a metric the block was not told of, and a place that is no place", async () => {
    const { mount, shown } = mounted();
    try {
      const box = { left: 0, top: 0, width: 10, height: 10 };
      await expect(
        mount.call("block.name", { key: "sales.orders", box }),
      ).rejects.toThrow("Not a metric of this block");
      await expect(
        mount.call("block.name", {
          key: "sales.net_sales",
          box: { ...box, left: Infinity },
        }),
      ).rejects.toThrow();
      await expect(
        mount.call("block.name", {
          key: "sales.net_sales",
          box: { ...box, top: "1" },
        }),
      ).rejects.toThrow();
      await expect(
        mount.call("block.name", { key: "sales.net_sales" }),
      ).rejects.toThrow();
      expect(shown).toEqual([]);
    } finally {
      mount.unmount();
    }
  });

  it("opens rows only on a press, for a metric of the block, with at most three groups", async () => {
    const { mount, opened } = mounted({ rows: true });
    try {
      // No press has reached the page: nothing opens.
      await expect(
        mount.call("block.rows", { key: "sales.net_sales" }),
      ).rejects.toThrow("transient user activation");
      await expect(
        mount.call("block.rows", { key: "sales.orders" }),
      ).rejects.toThrow("Not a metric of this block");
      await expect(
        mount.call("block.rows", {
          key: "sales.net_sales",
          groups: new Array(4).fill({ field: "a.b", value: 1 }),
        }),
      ).rejects.toThrow("at most three groups");
      await expect(
        mount.call("block.rows", {
          key: "sales.net_sales",
          groups: [{ field: "a.b", value: { nested: true } }],
        }),
      ).rejects.toThrow("at most three groups");
      // A group too long to print, or a number that is no number.
      await expect(
        mount.call("block.rows", {
          key: "sales.net_sales",
          groups: [{ field: "a.b", value: "x".repeat(301) }],
        }),
      ).rejects.toThrow("at most three groups");
      await expect(
        mount.call("block.rows", {
          key: "sales.net_sales",
          groups: [{ field: "a.b", value: Number.POSITIVE_INFINITY }],
        }),
      ).rejects.toThrow("at most three groups");
      await expect(
        mount.call("block.rows", {
          key: "sales.net_sales",
          days: { from: "2026-12-02", to: "2026-12-01" },
        }),
      ).rejects.toThrow("Name the days");
      expect(opened).toEqual([]);
    } finally {
      mount.unmount();
    }
  });

  it("answers false where a page cannot open rows", async () => {
    const { mount } = mounted();
    try {
      await expect(
        mount.call("block.rows", { key: "sales.net_sales" }),
      ).resolves.toBe(false);
    } finally {
      mount.unmount();
    }
  });
});

describe("every metric a block names can be opened", () => {
  const blocks = [
    [
      "kpi_tiles",
      {
        metrics: [
          { dataset: "sales", metric: "net_sales" },
          { dataset: "sales", metric: "orders" },
        ],
      },
    ],
    ["trend", { metrics: [{ dataset: "sales", metric: "net_sales" }] }],
  ] as const;

  it.each(blocks)(
    "%s: each named metric is there to be explained",
    (kind, inputs) => {
      const refs = drawnRefsOf(kind, inputs);
      // Names the block's own refs: an input that names none proves nothing.
      expect(refs.length).toBeGreaterThan(0);
      const figures = figuresOfBlock(kind, inputs, drawn);
      // The block's drawing is told of exactly the metrics it names, each with
      // words to show; one it names and cannot be told of would be a name with
      // nothing to open, and fails here with the metric's name.
      for (const { dataset, metric } of refs) {
        const key = `${dataset}.${metric}`;
        expect(
          figures.metrics[key],
          `${key} has no words to open`,
        ).toBeDefined();
      }
    },
  );
});
