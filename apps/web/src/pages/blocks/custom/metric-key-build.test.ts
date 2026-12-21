// @vitest-environment node
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "vite";
import { expect, it } from "vitest";
import { resolveMetricKey, resolveMetricSource } from "./metric-figures";

const keys = ["sales.net_sales", "sales.orders", "returns.orders"];
const cases: [unknown, string | undefined][] = [
  ["sales.net_sales", "sales.net_sales"],
  ["net_sales", "sales.net_sales"],
  ["orders", "refused"],
  ["constructor", undefined],
  ["toString", undefined],
  ["__proto__", undefined],
  ["a.b.c", undefined],
  [7, undefined],
];
const outcome = (
  find: (keys: string[], name: unknown) => unknown,
  name: unknown,
) => {
  try {
    return find(keys, name);
  } catch {
    return "refused";
  }
};

it("runs as the same source in a frame, with no name of the module's own, before and after the build minifies it", async () => {
  // As the host sends it to a frame: the function's text alone.
  const sent = runInNewContext(
    `(${resolveMetricSource()})`,
  ) as typeof resolveMetricKey;
  for (const [name, want] of cases) {
    expect(outcome(resolveMetricKey, name), String(name)).toBe(want);
    expect(outcome(sent, name), String(name)).toBe(want);
  }
  // As the production build writes it: the bundle is minified, so a helper the
  // function leaned on would be renamed or gone in the text it sends.
  const output = await build({
    configFile: false,
    logLevel: "silent",
    root: resolve(import.meta.dirname, "../../../.."),
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      minify: true,
      lib: {
        entry: resolve(import.meta.dirname, "metric-figures.ts"),
        formats: ["iife"],
        name: "Built",
      },
    },
  });
  const [bundle] = Array.isArray(output) ? output : [output];
  const chunk =
    "output" in bundle
      ? bundle.output.find((file) => file.type === "chunk")
      : undefined;
  expect(chunk && "code" in chunk).toBe(true);
  const code = chunk && "code" in chunk ? chunk.code : "";
  const built = runInNewContext(`${code}; Built`) as {
    resolveMetricSource: () => string;
  };
  // Minified: the build rewrote it, so the check above means something.
  expect(built.resolveMetricSource()).not.toContain("\n  ");
  expect(built.resolveMetricSource().length).toBeLessThan(
    resolveMetricSource().length,
  );
  const shipped = runInNewContext(
    `(${built.resolveMetricSource()})`,
  ) as typeof resolveMetricKey;
  for (const [name, want] of cases)
    expect(outcome(shipped, name), String(name)).toBe(want);
}, 120_000);
