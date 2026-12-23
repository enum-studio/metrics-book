import { expect, it } from "vitest";
import { feed, type FeedAsk, type FeedChange } from "./server.js";

const TOKEN = "synthetic-feed-token";
const ADDRESS = "https://purchasing.example.com/metrics-book/feeds/orders";
const asking = (after?: string, token: string | null = TOKEN, method = "GET") =>
  new Request(
    after === undefined
      ? ADDRESS
      : `${ADDRESS}?after=${encodeURIComponent(after)}`,
    {
      method,
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    },
  );
const order = (change: number, deleted = false): FeedChange => ({
  change,
  row: deleted
    ? { order_id: `PO-${String(change)}` }
    : { order_id: `PO-${String(change)}`, total: "12.50", note: null },
  ...(deleted && { deleted }),
});
/** The app's own lookup: rows above a number, in order, at most so many. */
const from =
  (changes: FeedChange[]) =>
  ({ after, limit }: FeedAsk) =>
    changes.filter(({ change }) => change > after).slice(0, limit);

it("answers nobody without the token, and looks nothing up for them", async () => {
  let asked = 0;
  const changes = () => {
    asked += 1;
    return [order(1)];
  };
  for (const token of [
    null,
    "",
    "wrong",
    `${TOKEN}x`,
    TOKEN.slice(0, -1),
    TOKEN.toUpperCase(),
  ]) {
    const answer = await feed({ token: TOKEN })(
      asking(undefined, token),
      changes,
    );
    expect(answer.status).toBe(401);
    expect(await answer.text()).not.toContain("PO-1");
  }
  for (const other of ["Basic", "Token"]) {
    const request = new Request(ADDRESS, {
      headers: { Authorization: `${other} ${TOKEN}` },
    });
    expect((await feed({ token: TOKEN })(request, changes)).status).toBe(401);
  }
  expect(asked).toBe(0);
});

it("refuses every call while no token is set", async () => {
  for (const token of [undefined, ""])
    for (const sent of [null, "", "undefined", TOKEN]) {
      const answer = await feed({ token })(asking(undefined, sent), () => [
        order(1),
      ]);
      expect(answer.status).toBe(401);
    }
});

it("takes GET alone, and an after of its own alone", async () => {
  const orders = feed({ token: TOKEN });
  expect(
    (await orders(asking(undefined, TOKEN, "POST"), () => [])).status,
  ).toBe(405);
  for (const after of ["", "-1", "01", "1.5", "1e3", "x", "9".repeat(16)])
    expect((await orders(asking(after), () => [])).status).toBe(400);
});

it("gives every row once over its pages, and says where to go on", async () => {
  const table = [1, 2, 5, 6, 9].map((change) => order(change, change === 5));
  const orders = feed({ token: TOKEN, limit: 2 });
  const pages: unknown[][] = [];
  let after: string | undefined;
  let more = true;
  while (more) {
    const answer = await orders(asking(after), from(table));
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const body = (await answer.json()) as {
      contract: string;
      rows: unknown[];
      after: string;
      more: boolean;
    };
    expect(body.contract).toBe("trial-1");
    pages.push(body.rows);
    ({ after, more } = body);
  }
  expect(pages).toEqual([
    [
      { order_id: "PO-1", total: "12.50", note: null },
      { order_id: "PO-2", total: "12.50", note: null },
    ],
    [
      { order_id: "PO-5", _deleted: true },
      { order_id: "PO-6", total: "12.50", note: null },
    ],
    [{ order_id: "PO-9", total: "12.50", note: null }],
  ]);
  expect(after).toBe("9");
  // Nothing changed since: the same place, and no more.
  const quiet = await orders(asking("9"), from(table));
  expect(await quiet.json()).toEqual({
    contract: "trial-1",
    rows: [],
    after: "9",
    more: false,
  });
});

it("gives an empty table an after, which the reader requires", async () => {
  const answer = await feed({ token: TOKEN })(asking(), () => []);
  expect(await answer.json()).toMatchObject({ after: "0", more: false });
});

it("sends the rest on the next page when it is given too many", async () => {
  const answer = await feed({ token: TOKEN, limit: 2 })(asking(), () =>
    [1, 2, 3].map((change) => order(change)),
  );
  expect(await answer.json()).toMatchObject({ after: "2", more: true });
});

it.each([
  ["one number twice", [order(1), order(1)]],
  ["out of order", [order(2), order(1)]],
  ["not above after", [order(0)]],
  ["no whole number", [order(1.5)]],
])("sends nothing with changes that would lose a row: %s", async (_, rows) => {
  await expect(feed({ token: TOKEN })(asking(), () => rows)).rejects.toThrow(
    "in order",
  );
});

it("sends no number that lost its digits, and no missing value", async () => {
  const sending = (value: unknown) =>
    feed({ token: TOKEN })(asking(), () => [
      { change: 1, row: { order_id: "PO-1", total: value as string } },
    ]);
  await expect(sending(12.5)).rejects.toThrow("total is not a whole number");
  await expect(sending(NaN)).rejects.toThrow("total is not a whole number");
  await expect(sending(undefined)).rejects.toThrow("total has no value");
  const day = await sending(new Date("2026-12-23T09:30:00Z"));
  expect(await day.json()).toMatchObject({
    rows: [{ total: "2026-12-23T09:30:00.000Z" }],
  });
});
