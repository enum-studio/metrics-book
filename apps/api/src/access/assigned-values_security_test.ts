import { expect, it } from "vitest";
import { answerVersion } from "../services/answer-version.js";
import {
  recentReaderShapes,
  warmPrincipal,
} from "../services/answer-warm-up.js";
import type { Queryable } from "../services/freshness.js";
import type { DatasetCatalog } from "../services/query.js";
import {
  recordNarrowRules,
  resolvedRowRules,
  rowNarrowAllowed,
  rowScopeFingerprint,
} from "../services/row-scope.js";
import { assignedTexts, type Principal } from "./principal.js";
import { shapeKey } from "./reader-shape.js";

const holding = (attributes: Principal["attributes"]): Principal => ({
  kind: "person",
  id: "ida",
  roles: ["viewer"],
  attributes,
  via: "browser",
  client_id: null,
});
const catalog = {
  rowRules: () => [{ field: "orders.market", attribute: "markets" }],
} as unknown as DatasetCatalog;
const nothing = {
  query: () => Promise.resolve({ rows: [] }),
} as unknown as Queryable;

it("reads no text from a number, a missing name or an inherited one", () => {
  expect(assignedTexts({ markets: ["DK"] }, "markets")).toEqual(["DK"]);
  for (const name of ["limit", "missing", "constructor", "__proto__"])
    expect(assignedTexts({ limit: 1000 }, name)).toEqual([]);
});

it("gives a row rule on a number the rows of nobody", async () => {
  const number = holding({ markets: 1000 });
  expect(resolvedRowRules(catalog, number, "sales")).toEqual([
    { field: "orders.market", attribute: "markets", values: [] },
  ]);
  expect(rowScopeFingerprint(catalog, number, "sales")).toBe(
    rowScopeFingerprint(catalog, holding({}), "sales"),
  );
  expect(
    rowNarrowAllowed(catalog, number, ["sales"], { "orders.market": "1000" }),
  ).toBe(false);
  expect(
    await recordNarrowRules(nothing, catalog, number, ["sales"], null),
  ).toEqual([{ keys: ["orders.market"], values: [] }]);
});

it("keeps answers of two limits, and of a number and a text, apart", async () => {
  const each: Principal["attributes"][] = [
    { limit: 1000 },
    { limit: 5000 },
    { limit: ["1000"] },
    {},
  ];
  const versions = await Promise.all(
    each.map((attributes) => answerVersion(nothing, holding(attributes))),
  );
  expect(new Set(versions).size).toBe(each.length);
  const shapes = each.map((attributes) =>
    shapeKey({ roles: ["viewer"], attributes }),
  );
  expect(new Set(shapes).size).toBe(each.length);
});

it("warms answers with the number its readers hold", async () => {
  const attributes = { limit: 1000, markets: ["DK"] };
  const recent = {
    query: () =>
      Promise.resolve({
        rows: [
          {
            kind: "person",
            id: "ida",
            grant: { roles: ["viewer"], attributes },
          },
        ],
      }),
  } as unknown as Queryable;
  const shapes = await recentReaderShapes(recent, new Map());
  expect(shapes).toEqual([{ roles: ["viewer"], attributes }]);
  expect(shapes.map((shape) => warmPrincipal(shape).attributes)).toEqual([
    attributes,
  ]);
});
