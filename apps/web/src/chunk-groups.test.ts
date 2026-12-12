import { expect, it } from "vitest";
import {
  chunkGroups,
  groupOf,
  groupRoots,
  type ModuleGraph,
} from "./chunk-groups";

const roots = groupRoots("/page.tsx", {
  line: "/line.tsx",
  markdown: "/markdown.tsx",
  custom: "/custom.tsx",
});

// main imports shell; the router lazily loads page, page lazily loads the
// renderers; page and custom both import read; line imports echarts; a
// settings screen, also lazy, imports its own form.
const imports: Record<string, string[]> = {
  "/main.tsx": ["/shell.tsx"],
  "/page.tsx": ["/read.ts", "/blocks.tsx"],
  "/custom.tsx": ["/read.ts", "/host.ts"],
  "/line.tsx": ["/echarts.ts", "/read.ts"],
  "/markdown.tsx": ["/marked.ts"],
  "/settings.tsx": ["/form.tsx", "/blocks.tsx"],
};
const graph: ModuleGraph = (id) => ({
  isEntry: id === "/main.tsx" || id === "/boot.ts",
  importers: Object.keys(imports).filter((from) => imports[from]?.includes(id)),
});
const group = (id: string) => groupOf(id, graph, roots, "/boot.ts");

it("puts a page screen's code in a few chunks, a shared module in the page's", () => {
  expect(group("/shell.tsx")).toBe("app-start");
  expect(group("/page.tsx")).toBe("page");
  expect(group("/read.ts")).toBe("page");
  expect(group("/blocks.tsx")).toBe("page");
  expect(group("/echarts.ts")).toBe("charts");
  expect(group("/host.ts")).toBe("custom");
  expect(group("/marked.ts")).toBe("markdown");
});

it("leaves the boot script and other screens' own code to the bundler", () => {
  expect(group("/boot.ts")).toBeUndefined();
  expect(group("/form.tsx")).toBeUndefined();
});

it("ranks the groups so an earlier one takes a shared import first", () => {
  const groups = chunkGroups("/boot.ts", "/page.tsx", {
    line: "/line.tsx",
    markdown: "/markdown.tsx",
    custom: "/custom.tsx",
  });
  expect(groups.map((each) => each.priority)).toEqual([5, 4, 3, 2, 1]);
  const named = groups.map((each) =>
    each.name("/read.ts", { getModuleInfo: graph }),
  );
  expect(named).toEqual([null, "page", null, null, null]);
});
