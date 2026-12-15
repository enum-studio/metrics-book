import { expect, it, vi } from "vitest";
import { createMapTiles } from "./map-tiles.js";

const key = { version: "0123456789abcdef", z: 0, x: 0, y: 0 };

it("reads a signed-in reader's tile while anonymous readers fill their slots", async () => {
  const asked: (() => void)[] = [];
  const tiles = createMapTiles({
    pool: {
      query: () =>
        new Promise((resolve) => {
          asked.push(() => {
            resolve({ rows: [{ data: Buffer.from("tile") }] });
          });
        }),
    } as never,
  });
  const anonymous = [0, 1, 2].map(() => tiles.tile(key, { kind: "anonymous" }));
  await vi.waitFor(() => {
    expect(asked).toHaveLength(2);
  });
  const person = tiles.tile(key, { kind: "person" });
  const account = tiles.tile(key, { kind: "service_account" });
  await vi.waitFor(() => {
    expect(asked).toHaveLength(4);
  });
  for (const answer of asked) answer();
  await Promise.all([person, account, ...anonymous.slice(0, 2)]);
  await vi.waitFor(() => {
    expect(asked).toHaveLength(5);
  });
  asked[4]?.();
  await anonymous[2];
});
