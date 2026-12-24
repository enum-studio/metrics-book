import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "vitest";
import { nodeListener } from "./node.ts";
import { pretendSupplier } from "./pretend-supplier.ts";
import { supplierClient } from "./supplier.ts";

const TOKEN = "synthetic-supplier-token";
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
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
  lines: [{ sku: "oak_bench", product: "Oak bench", units }],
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
    message: "We cannot deliver more than 1,000 of one product",
  });
  expect(await client(url, "wrong").place(order(1), "send-2")).toMatchObject({
    outcome: "refused",
  });
});

it("tells a call that never got there from one that may have", async () => {
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const { port } = gone.address() as AddressInfo;
  await new Promise((resolve) => gone.close(resolve));
  const nobody = client(`http://127.0.0.1:${String(port)}`);
  expect(await nobody.place(order(1), "a")).toEqual({ outcome: "unreached" });
  expect(await nobody.status("NW-1")).toBeUndefined();
  expect(await nobody.pretend()).toBeUndefined();

  for (const listener of [
    // The line goes dead after the order arrived.
    ((request) => request.socket.destroy()) satisfies RequestListener,
    ((_request, response) =>
      response.writeHead(503).end()) satisfies RequestListener,
    // An answer that is no order.
    ((_request, response) =>
      response.end('{"ok":true}')) satisfies RequestListener,
  ]) {
    const to = client(await listening(listener));
    expect(await to.place(order(1), "a")).toEqual({ outcome: "unsure" });
  }
});
