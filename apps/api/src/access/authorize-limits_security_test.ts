import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "./authorize.js";
import type { Principal } from "./principal.js";

const person: Principal = {
  kind: "person",
  id: "plan-limiter",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function forwarder() {
  const gate = Promise.withResolvers<undefined>();
  const release = () => {
    gate.resolve(undefined);
  };
  const held = gate.promise;
  let active = 0;
  let peak = 0;
  let entered = 0;
  const upstream = cerbosUrl();
  const server = createServer((incoming, outgoing) => {
    entered++;
    active++;
    peak = Math.max(peak, active);
    void held.then(() => {
      const request = httpRequest(
        new URL(incoming.url ?? "/", upstream),
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        },
      );
      request.on("error", (error) => outgoing.destroy(error));
      outgoing.once("close", () => {
        active--;
        request.destroy();
      });
      incoming.pipe(request);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing forwarder address");
  cleanup.push(async () => {
    release();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  });
  return {
    authorizer: createAuthorizer(
      new URL(`http://127.0.0.1:${String(address.port)}`),
    ),
    release,
    counts: () => ({ entered, peak }),
  };
}
it("plans independent admin actions concurrently against real Cerbos", async () => {
  const proxy = await forwarder();
  const work = proxy.authorizer.hasAdminPermission(person, [
    "read_access",
    "read_audit",
    "impersonate",
  ]);
  try {
    await vi.waitFor(
      () => {
        expect(proxy.counts().entered).toBe(3);
      },
      {
        timeout: 1000,
        interval: 20,
      },
    );
  } finally {
    proxy.release();
    await work;
  }
});
it("shares the eight-request limiter between admin plans and resource checks", async () => {
  const proxy = await forwarder();
  const plans = Array.from({ length: 16 }, () =>
    proxy.authorizer.hasAdminPermission(person, ["read_audit"]),
  );
  const checks = Array.from({ length: 16 }, () =>
    proxy.authorizer.authorize(person, "read_audit", [
      { kind: "admin", id: "audit_event", attr: {} },
    ]),
  );
  const work = Promise.all([...plans, ...checks]);
  try {
    await vi.waitFor(
      () => {
        expect(proxy.counts().entered).toBeGreaterThanOrEqual(8);
      },
      { timeout: 1000, interval: 20 },
    );
  } finally {
    proxy.release();
    await work;
  }
  expect(proxy.counts().peak).toBeLessThanOrEqual(8);
  expect(proxy.counts().entered).toBe(32);
});
