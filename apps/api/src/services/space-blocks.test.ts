import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { blockKey, findBlock, type PageSections } from "./space-blocks.js";

// Finding a saved block again by what it reads. Over the API, on Postgres:
// rest/space_security_test.ts.

const whole = { dataset: "shop", metric: "orders" };
const from = (country: string, label = "Orders") => ({
  ...whole,
  label,
  where: [{ field: "orders.country", label: "Country", values: [country] }],
});
const tiles = (...metrics: (typeof whole)[]) => ({ kpi_tiles: { metrics } });
const page = (...blocks: ReturnType<typeof tiles>[]): PageSections => [
  { blocks },
];

it("tells two blocks apart that differ only in the value they are limited to", () => {
  const danish = blockKey(tiles(from("DK")));
  const sections = page(tiles(whole), tiles(from("SE")), tiles(from("DK")));
  expect(findBlock(sections, "0.1", danish)).toBe("0.2");
  expect(findBlock(sections, "0.0", blockKey(tiles(whole)))).toBe("0.0");
  // A renamed figure is the same number.
  expect(blockKey(tiles(from("DK", "Danish orders")))).toBe(danish);
});

it("tells two blocks of one script apart by their settings, in any order", () => {
  const split = (rows: string, turned = false) => {
    const settings = [
      { name: "rows", value: rows },
      { name: "floors", value: [30, 60] },
    ];
    return {
      custom: {
        script: "split",
        datasets: ["shop"],
        settings: turned ? settings.reverse() : settings,
      },
    };
  };
  const country = blockKey(split("country"));
  const sections = [{ blocks: [split("region"), split("country", true)] }];
  expect(findBlock(sections, "0.0", country)).toBe("0.1");
  expect(findBlock([{ blocks: [split("region")] }], "0.0", country)).toBeNull();
});

it("finds a block no more once its value changed in place", () => {
  const danish = blockKey(tiles(from("DK")));
  expect(findBlock(page(tiles(from("DK"))), "0.0", danish)).toBe("0.0");
  expect(findBlock(page(tiles(from("SE"))), "0.0", danish)).toBeNull();
});

it("keeps the key stored for a block without a limited figure", () => {
  expect(blockKey(tiles(whole))).toBe(
    createHash("sha256").update('["kpi_tiles",["shop.orders"]]').digest("hex"),
  );
});

it("keeps a saved block's key when its hint is written or changed", () => {
  const hinted = {
    kpi_tiles: {
      ...tiles(whole).kpi_tiles,
      hint: "Counts [[shop.orders]].",
      hint_metrics: [whole],
    },
  };
  expect(blockKey(hinted)).toBe(blockKey(tiles(whole)));
});

it("keeps a custom block's saved key when its script is told of metrics", () => {
  const plain = {
    custom: { script: "split", datasets: ["shop"] },
  };
  const told = {
    custom: {
      script: "split",
      datasets: ["shop"],
      metrics: [
        { dataset: "shop", metric: "orders" },
        { dataset: "shop", metric: "returns" },
      ],
    },
  };
  expect(blockKey(told)).toBe(blockKey(plain));
  // A block that names metrics as its figures is still told apart by them.
  expect(blockKey(tiles(whole))).not.toBe(
    blockKey({ kpi_tiles: { metrics: [] } }),
  );
});
