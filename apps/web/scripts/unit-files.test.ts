// @vitest-environment node
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { opensBrowser, unitFiles } from "./unit-files.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

it("puts every unit test Vitest runs in exactly one half", () => {
  const { browser, plain } = unitFiles(root);
  const listed = spawnSync(
    "vitest",
    ["list", "--project", "unit", "--filesOnly", "--json"],
    { cwd: root, encoding: "utf8" },
  );
  expect(listed.status, listed.stderr).toBe(0);
  const vitest = (JSON.parse(listed.stdout) as { file: string }[]).map(
    ({ file }) => file.replaceAll("\\", "/").slice(root.length),
  );
  expect([...browser, ...plain].sort()).toEqual(vitest.sort());
  expect(browser.filter((file) => plain.includes(file))).toEqual([]);
});

it("tells a test that opens a browser from one that only reads the page", () => {
  expect(
    opensBrowser('import { chromium, type Browser } from "@playwright/test";'),
  ).toBe(true);
  expect(
    opensBrowser('import {\n  chromium,\n} from "@playwright/test";'),
  ).toBe(true);
  expect(opensBrowser('import { withNavFrame } from "./frame-browser";')).toBe(
    true,
  );
  expect(opensBrowser('import { expect, it } from "vitest";')).toBe(false);
  const { browser, plain } = unitFiles(root);
  expect(browser).toContain("src/shell/link-card-browser.test.tsx");
  expect(browser).toContain("src/shell/nav-frame/frame_security_test.ts");
  expect(browser).toContain("src/shell/nav-frame/shipped-browser.test.ts");
  expect(plain).toContain("src/look_tokens.test.ts");
  expect(plain).toContain("src/pages/kit-specimen.test.tsx");
});

// The split reads a helper's name alone, so one named otherwise would send its
// tests to the half that has no browser.
it("finds every helper that opens a browser by its name", () => {
  const helpers = globSync("src/**/*.{ts,tsx}", { cwd: root })
    .filter((file) => !/(?:\.|_)test\.tsx?$/.test(file))
    .filter((file) => opensBrowser(readFileSync(join(root, file), "utf8")));
  expect(helpers).toContain("src/shell/nav-frame/frame-browser.ts");
  expect(helpers.filter((file) => !/-browser\.tsx?$/.test(file))).toEqual([]);
});
