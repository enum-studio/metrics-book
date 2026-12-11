import "./wasm-tiering.js";
import { scan } from "libpg-query";
import { expect, it, vi } from "vitest";
import { planNames } from "./masked-plan.js";
import { prePass } from "./row-plan.js";

vi.mock("libpg-query", { spy: true });

it("scans once while keeping each checker's first distinct refusal", async () => {
  const sql = 'select 1 as "uses/slash" /* trailing */';
  expect((await planNames(sql)).unbindable).toBeUndefined();
  await expect(prePass(sql, true)).rejects.toMatchObject({
    suggestion: "Use plain field names.",
  });
  await expect(prePass(sql, false)).rejects.toMatchObject({
    suggestion: "Use plain field names, without comments.",
  });
  expect(
    vi.mocked(scan).mock.calls.filter(([text]) => text === sql),
  ).toHaveLength(1);
});

it("keeps Unicode and overlong names distinct across cached plans", async () => {
  const long = '"' + "n".repeat(64) + '"';
  for (const [first, second, reason] of [
    ['U&"okay"', long, "a Unicode escape name"],
    [long, 'U&"okay"', "a name over 63 bytes"],
  ] as const) {
    const sql = `select ${first}, ${second}`;
    expect((await planNames(sql)).unbindable).toBe(reason);
    expect((await planNames(sql)).unbindable).toBe(reason);
  }
});

it("evicts old source digests as distinct SQL fills the token cache", async () => {
  const oldest = "select 0 as warm_syntax";
  await prePass(oldest, false);
  for (let i = 1; i <= 256; i++)
    await prePass(`select ${String(i)} as warm_syntax`, false);
  await prePass(oldest, false);
  expect(
    vi.mocked(scan).mock.calls.filter(([text]) => text === oldest),
  ).toHaveLength(2);
});
