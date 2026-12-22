import { expect, it } from "vitest";
import { exportResult } from "./export-menu";

const blob = (text: string) => new Response(text).blob();

it("keeps completed downloads as bytes and recognizes queued exports", async () => {
  const file = await blob("# Sales");
  expect(await exportResult(file, 200)).toEqual({ kind: "file", file });
  for (const status of ["pending", "running"]) {
    expect(
      await exportResult(
        await blob(JSON.stringify({ export_id: "export-1", status })),
        202,
      ),
    ).toEqual({ kind: "pending", id: "export-1" });
  }
});

it("stops polling on failed or malformed export status", async () => {
  await expect(
    exportResult(
      await blob(JSON.stringify({ export_id: "export-1", status: "failed" })),
      202,
    ),
  ).rejects.toThrow("export failed");
  // A picture too large to draw says what to do about it.
  await expect(
    exportResult(
      await blob(
        JSON.stringify({
          export_id: "export-1",
          status: "failed",
          reason: "too_large",
        }),
      ),
      202,
    ),
  ).rejects.toThrow("Narrow the filters, or download the CSV.");
  for (const value of [
    null,
    [],
    {},
    { export_id: 4, status: "pending" },
    { export_id: "export-1", status: "unknown" },
  ]) {
    await expect(
      exportResult(await blob(JSON.stringify(value)), 202),
    ).rejects.toThrow("invalid status");
  }
});
