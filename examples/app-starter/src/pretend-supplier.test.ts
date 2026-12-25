import { expect, it } from "vitest";
import { pretendSupplier } from "./pretend-supplier.ts";

const TOKEN = "synthetic-supplier-token";
let clock = 0;
const supplier = (most?: number) =>
  pretendSupplier({ token: TOKEN, now: () => clock, most });
type Said = {
  number: string;
  status: string;
  pretend: boolean;
  message?: string;
};

const ask = async (
  to: ReturnType<typeof pretendSupplier>,
  path: string,
  {
    key,
    units,
    token = TOKEN,
    body,
  }: {
    key?: string;
    units?: number;
    token?: string;
    body?: string;
  } = {},
) => {
  const sent =
    body ??
    (units === undefined
      ? undefined
      : JSON.stringify({ lines: [{ units }], wanted: "2027-02-01", note: "" }));
  const answer = await to(
    new Request(`http://127.0.0.1:5175${path}`, {
      method: sent === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(key && { "Idempotency-Key": key }),
      },
      body: sent ?? null,
    }),
  );
  return { status: answer.status, said: (await answer.json()) as Said };
};

it("takes no call without its token", async () => {
  const to = supplier();
  for (const path of ["/", "/orders/NW-5001", "/orders"])
    expect((await ask(to, path, { token: "wrong" })).status).toBe(401);
  expect(() => pretendSupplier({ token: "" })).toThrow();
});

it("says it is pretend, and moves an order on by itself", async () => {
  const to = supplier();
  expect((await ask(to, "/")).said.pretend).toBe(true);
  const { status, said } = await ask(to, "/orders", { key: "a", units: 1000 });
  expect([status, said.status, said.pretend]).toEqual([201, "received", true]);
  const at = async () => (await ask(to, `/orders/${said.number}`)).said.status;
  clock += 10_000;
  expect(await at()).toBe("confirmed");
  clock += 30_000;
  expect(await at()).toBe("shipped");
});

it("answers a repeated key with the first order", async () => {
  const to = supplier();
  const first = await ask(to, "/orders", { key: "a", units: 1 });
  const again = await ask(to, "/orders", { key: "a", units: 2 });
  expect(again.said.number).toBe(first.said.number);
});

it("refuses in words more than 1,000 of one product", async () => {
  const { status, said } = await ask(supplier(), "/orders", {
    key: "a",
    units: 1001,
  });
  expect(status).toBe(422);
  expect(said.message).toBe(
    "We cannot deliver more than 1,000 of one product.",
  );
});

it("takes a bounded order, and keeps the newest alone", async () => {
  const to = supplier(2);
  const large = JSON.stringify({ note: "x".repeat(70_000) });
  expect((await ask(to, "/orders", { key: "a", body: large })).status).toBe(
    413,
  );
  expect((await ask(to, "/orders", { key: "a", body: "{" })).status).toBe(400);
  const numbers: string[] = [];
  for (const key of ["a", "b", "c"])
    numbers.push((await ask(to, "/orders", { key, units: 1 })).said.number);
  const found = await Promise.all(
    numbers.map(async (number) => (await ask(to, `/orders/${number}`)).status),
  );
  expect(found).toEqual([404, 200, 200]);
});
