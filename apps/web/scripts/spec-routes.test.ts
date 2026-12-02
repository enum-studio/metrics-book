import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { createAppRouter } from "../src/router";
import {
  CANNOT_LOAD,
  excused,
  mayBeEmpty,
  unexpectedEmptySelector,
  routePaths,
  routeTableProblems,
  shotName,
  SPEC_ROUTES,
} from "./spec-routes";

describe("the spec's route table", () => {
  it("is what the router declares, and every list names a real route", () => {
    const router = createAppRouter(new QueryClient());
    expect(routeTableProblems(routePaths(router))).toEqual([]);
  });

  it("fails a route only the router declares, the home included", () => {
    const table = SPEC_ROUTES.filter((route) => route !== "/");
    const problems = routeTableProblems([...SPEC_ROUTES, "/admin/new"], table);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("declares /,");
    expect(problems.join("\n")).toContain("/admin/new");
  });

  it("shoots the home as home, not as an empty name", () => {
    expect(shotName("/")).toBe("home");
  });

  it("fails a listed route the table does not have", () => {
    for (const listed of ["/admin/opps", "/admin/new"]) {
      const problems = routeTableProblems(SPEC_ROUTES, SPEC_ROUTES, [listed]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(listed);
    }
  });

  it("fails two routes that would share a screenshot", () => {
    const table = ["/a/b", "/a_b"];
    const problems = routeTableProblems(table, table, []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("a_b");
  });

  it("gives every route its own screenshot", () => {
    const names = SPEC_ROUTES.map(shotName);
    expect(new Set(names).size).toBe(SPEC_ROUTES.length);
    expect(shotName("/reports")).not.toBe(shotName("/reports/$"));
  });

  it("fails a route the spec lists but the router lacks", () => {
    const declared = SPEC_ROUTES.filter((route) => route !== "/reports/$");
    expect(routeTableProblems(declared)).toEqual([
      "src/router.tsx lacks /reports/$, a route of the spec's table",
    ]);
  });

  it("fails a renamed parameter without treating it as a splat", () => {
    const declared = SPEC_ROUTES.map((route) =>
      route === "/reports/$" ? "/reports/$path" : route,
    );
    expect(routeTableProblems(declared)).toEqual([
      "src/router.tsx lacks /reports/$, a route of the spec's table",
      "src/router.tsx declares /reports/$path, which check:ui would not shoot: add it to SPEC_ROUTES in scripts/spec-routes.ts",
    ]);
  });
});

describe("what may fail on a route", () => {
  const usage = "http://127.0.0.1:1/api/v1/ops/usage?range=24h";
  const preview = "http://127.0.0.1:1/api/v1/reports/executive/flash/preview";

  it("requires both usage and report previews to load", () => {
    expect(excused("/admin/ops", usage, 404)).toBe(false);
    expect(excused("/admin/ops", usage, 503)).toBe(false);
    expect(excused("/reports", preview, 404)).toBe(false);
  });

  it("excuses no other status", () => {
    for (const status of [401, 403, 404, 500, 503]) {
      expect(excused("/admin/ops", usage, status)).toBe(false);
    }
    for (const status of [401, 403, 500, 503]) {
      expect(excused("/reports", preview, status)).toBe(false);
    }
  });

  it("excuses no other path on the route", () => {
    const doctor = "http://127.0.0.1:1/api/v1/ops/doctor";
    const report = "http://127.0.0.1:1/api/v1/reports/executive/flash";
    const beyond = "http://127.0.0.1:1/api/v1/ops/usage/more";
    for (const status of [404, 503]) {
      expect(excused("/admin/ops", doctor, status)).toBe(false);
      expect(excused("/admin/ops", beyond, status)).toBe(false);
    }
    expect(excused("/reports", report, 404)).toBe(false);
  });

  it("excuses nothing on another route", () => {
    for (const status of [404, 503]) {
      expect(excused("/catalog", usage, status)).toBe(false);
    }
    expect(excused("/reports/$", preview, 404)).toBe(false);
  });

  it("lets an empty state stand only on a listed route", () => {
    expect(mayBeEmpty("/admin/connections", 0)).toBe(true);
    expect(mayBeEmpty("/admin/ops", 1)).toBe(false);
    expect(mayBeEmpty("/catalog", 0)).toBe(false);
    expect(mayBeEmpty("/inbox", 0)).toBe(false);
  });

  it.each(["/reports", "/admin/ops"])(
    "rejects an empty state even after a failed request on %s",
    (route) => {
      expect(mayBeEmpty(route, 0)).toBe(false);
      expect(mayBeEmpty(route, 1)).toBe(false);
    },
  );

  it("requires usage to load and never permits preview errors", () => {
    expect(CANNOT_LOAD["/admin/ops"]).toBeUndefined();
    expect(CANNOT_LOAD["/reports"]).toBeUndefined();
  });
});

it("allows only the alerts block to be quiet on pages", () => {
  expect(mayBeEmpty("/pages/$", 0)).toBe(false);
  document.body.innerHTML =
    '<div data-block="alerts"><div data-empty-state>Quiet alerts</div></div><div data-block="trend"><div data-empty-state>Missing trend</div></div><div data-empty-state>Missing page</div>';
  const selector = unexpectedEmptySelector("/pages/$");
  expect(
    [...document.querySelectorAll(selector)].map((node) => node.textContent),
  ).toEqual(["Missing trend", "Missing page"]);
  expect(
    document.querySelectorAll(unexpectedEmptySelector("/catalog")),
  ).toHaveLength(3);
  document.body.replaceChildren();
});
