import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { mountReport } from "./host";

it("renders an opaque srcdoc frame without extra origins or a copied credential", () => {
  const mount = mountReport(
    document.body,
    "<h1>Sample</h1>",
    {},
    "light",
    "Sample report",
    false,
    DEFAULT_NUMBER_BRAND,
  );
  try {
    expect(mount.frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(mount.frame.title).toBe("Sample report");
    expect(mount.frame.srcdoc).toContain("<h1>Sample</h1>");
    const source = readFileSync("src/reports/host.ts", "utf8");
    expect(source).not.toMatch(/allowOrigins|window\.apiKey/);
  } finally {
    mount.unmount();
  }
});
