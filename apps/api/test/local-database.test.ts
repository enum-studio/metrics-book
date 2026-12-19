import { expect, it } from "vitest";
import { deriveLocalDatabase } from "./database.js";

it("gives every checkout three ports no system hands to another socket", () => {
  const seen = { exporter: new Set(), postgres: new Set(), cerbos: new Set() };
  for (let each = 0; each < 50_000; each += 1) {
    const { exporterPort, port, cerbosPort } = deriveLocalDatabase(
      `/checkouts/${String(each)}`,
    );
    for (const used of [exporterPort, port, cerbosPort]) {
      expect(used).toBeGreaterThanOrEqual(10_000);
      // Linux hands out 32768 and up, macOS 49152 and up.
      expect(used).toBeLessThan(32_768);
    }
    seen.exporter.add(exporterPort);
    seen.postgres.add(port);
    seen.cerbos.add(cerbosPort);
  }
  const all = [...seen.exporter, ...seen.postgres, ...seen.cerbos];
  expect(new Set(all).size).toBe(all.length);
});
