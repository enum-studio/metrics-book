import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "vitest";
import { nodeListener } from "./node.ts";
import { pretendSupplier } from "./pretend-supplier.ts";
import { supplierClient } from "./supplier.ts";

const TOKEN = "synthetic-supplier-token";
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});
const listening = async (listener: RequestListener) => {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
};
const client = (url: string, token = TOKEN) => supplierClient({ url, token });
const pretend = () =>
  listening(
    nodeListener(pretendSupplier({ token: TOKEN }), "http://127.0.0.1"),
  );
const order = (units: number) => ({
  lines: [{ sku: "aske_vest", product: "Aske Merino Vest", units }],
  wanted: "2027-02-01",
  note: "",
});

it("places an order once for one key, and asks where it stands", async () => {
  const to = client(await pretend());
  expect(await to.pretend()).toBe(true);
  const first = await to.place(order(2), "send-1");
  expect(first).toMatchObject({ outcome: "taken" });
  expect(await to.place(order(2), "send-1")).toEqual(first);
  if (first.outcome !== "taken") return;
  expect(await to.status(first.order.number)).toMatchObject({
    status: "received",
  });
});

it("hands on the supplier's words when it refuses", async () => {
  const url = await pretend();
  expect(await client(url).place(order(1001), "send-1")).toEqual({
    outcome: "refused",
    message: "We cannot deliver more than 1,000 of one product.",
  });
  expect(await client(url, "wrong").place(order(1), "send-2")).toEqual({
    outcome: "not_taken",
    message: "The supplier did not accept this app's token.",
  });
});

it("tells a call that never got there from one that may have", async () => {
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const { port } = gone.address() as AddressInfo;
  await new Promise((resolve) => gone.close(resolve));
  const nobody = client(`http://127.0.0.1:${String(port)}`);
  expect(await nobody.place(order(1), "a")).toMatchObject({
    outcome: "not_taken",
  });
  expect(await nobody.status("NW-1")).toBeUndefined();
  expect(await nobody.pretend()).toBeUndefined();

  for (const listener of [
    // The line goes dead after the order arrived.
    ((request) => request.socket.destroy()) satisfies RequestListener,
    ...[408, 409, 418, 425, 503].map(
      (status): RequestListener =>
        (_request, response) =>
          response.writeHead(status).end(),
    ),
    // An answer that is no order.
    ((_request, response) =>
      response.end('{"ok":true}')) satisfies RequestListener,
  ]) {
    const to = client(await listening(listener));
    expect(await to.place(order(1), "a")).toEqual({ outcome: "unsure" });
  }
});

it("gives up on a supplier that is silent, and on one that stops half way", async () => {
  for (const listener of [
    (() => {}) satisfies RequestListener,
    ((_request, response) => {
      response.writeHead(201);
      response.write("{");
    }) satisfies RequestListener,
  ]) {
    const url = await listening(listener);
    const to = supplierClient({ url, token: TOKEN, timeoutMs: 100 });
    expect(await to.place(order(1), "a")).toEqual({ outcome: "unsure" });
    expect(await to.status("NW-1")).toBeUndefined();
  }
});

it("takes no news of another order, and no number that is a path", async () => {
  const url = await listening((request, response) =>
    response.writeHead(request.method === "POST" ? 201 : 200).end(
      JSON.stringify({
        number: request.method === "POST" ? ".." : "NW-2",
        status: "received",
      }),
    ),
  );
  expect(await client(url).status("NW-1")).toBeUndefined();
  expect(await client(url).status("NW-2")).toMatchObject({ number: "NW-2" });
  expect(await client(url).place(order(1), "a")).toEqual({ outcome: "unsure" });
});

it("reads no more of an answer than its limit", async () => {
  const long = { number: "NW-1", status: "received", pad: "x".repeat(70_000) };
  const url = await listening((_request, response) =>
    response.writeHead(201).end(JSON.stringify(long)),
  );
  expect(await client(url).place(order(1), "a")).toEqual({ outcome: "unsure" });
  expect(await client(url).status("NW-1")).toBeUndefined();
});

it("follows no redirect, so the token goes nowhere else", async () => {
  let reached = 0;
  const other = await listening((_request, response) => {
    reached += 1;
    response.end("{}");
  });
  const url = await listening((_request, response) =>
    response.writeHead(307, { Location: other }).end(),
  );
  expect(await client(url).place(order(1), "a")).toEqual({ outcome: "unsure" });
  expect(reached).toBe(0);
});

it("takes an order with no real day, without the day", async () => {
  const url = await listening((_request, response) =>
    response.end(
      '{"number":"NW-1","status":"received","expected":"2027-02-30"}',
    ),
  );
  expect(await client(url).place(order(1), "a")).toEqual({
    outcome: "taken",
    order: { number: "NW-1", status: "received" },
  });
});
