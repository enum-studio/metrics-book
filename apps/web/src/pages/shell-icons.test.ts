import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import type { ShellPage } from "./data";
import { shellIcons } from "./shell-icons";

it("draws exactly the icon names mb check allows", () => {
  const allowed = JSON.parse(
    readFileSync(
      resolve(
        import.meta.dirname,
        "../../../cli/src/metrics_book/assets/shell_icons.json",
      ),
      "utf8",
    ),
  ) as string[];
  expect([...shellIcons.keys()].sort()).toEqual([...allowed].sort());
});

it("uses the named icon and falls back to the route's guess for none or an unknown name", async () => {
  const { pageIcon } = await import("./rail");
  const page: ShellPage = {
    path: "partners/status",
    title: "Status",
    kind: "dashboard",
    subpages: [],
    badge: null,
    icon: null,
  };
  expect(pageIcon({ ...page, icon: "coins" })).toBe(shellIcons.get("coins"));
  const guess = pageIcon({ ...page, icon: null });
  expect(guess).toBe(shellIcons.get("layout-dashboard"));
  expect(pageIcon({ ...page, icon: "not-an-icon" })).toBe(guess);
});
