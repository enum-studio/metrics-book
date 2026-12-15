import { createServer } from "node:http";
import { expect, it } from "vitest";
import { createMonitoringClient } from "./monitoring-client.js";

it("an unknown monitoring host is not set up only where monitoring never read this api", async () => {
  // Nothing on a test machine answers to the Compose service's name.
  const origin = new URL("http://victoriametrics:8428");
  const evidence = async (everReported?: () => Promise<boolean>) => {
    const client = createMonitoringClient(origin, "synthetic", everReported);
    const errors = await Promise.allSettled([
      client.read("images"),
      client.readUsage("usage_cpu", "24h"),
    ]);
    return errors.map((entry) =>
      entry.status === "rejected"
        ? (entry.reason as { evidence?: string }).evidence
        : "answered",
    );
  };
  expect(await evidence(() => Promise.resolve(false))).toEqual([
    "missing",
    "missing",
  ]);
  expect(await evidence(() => Promise.resolve(true))).toEqual([
    "failed",
    "failed",
  ]);
  // Not knowing is an outage, never "not set up".
  expect(
    await evidence(() => Promise.reject(new Error("no database"))),
  ).toEqual(["failed", "failed"]);
  expect(await evidence()).toEqual(["failed", "failed"]);
});

it("reads that fail together share one lookup, and only a yes is kept", async () => {
  let lookups = 0;
  let reported = false;
  const client = createMonitoringClient(
    new URL("http://victoriametrics:8428"),
    "synthetic",
    () => {
      lookups++;
      return Promise.resolve(reported);
    },
  );
  const read = () => client.read("images").catch((error: unknown) => error);
  expect(await read()).toMatchObject({ evidence: "missing" });
  // Monitoring started since: the next outage must not read as never set up.
  reported = true;
  expect(await read()).toMatchObject({ evidence: "failed" });
  const before = lookups;
  expect(await Promise.all([read(), read(), read()])).toMatchObject([
    { evidence: "failed" },
    { evidence: "failed" },
    { evidence: "failed" },
  ]);
  expect(lookups).toBe(before);
});

it("a known host that refuses is an outage even where monitoring never read this api", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  const client = createMonitoringClient(
    new URL(`http://127.0.0.1:${String(address.port)}`),
    "synthetic",
    () => Promise.resolve(false),
  );
  await expect(client.read("images")).rejects.toMatchObject({
    evidence: "failed",
  });
});

it("refuses non-usage kinds before making a request", async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No test port");
    const client = createMonitoringClient(
      new URL(`http://127.0.0.1:${String(address.port)}`),
      "synthetic-unit-password",
    );
    for (const kind of [
      "filesystem",
      "images",
      "disk_history",
      "job_deadlines",
    ]) {
      // @ts-expect-error Untyped callers must not bypass read's validation.
      await expect(client.readUsage(kind, "24h")).rejects.toMatchObject({
        reason: "address",
      });
    }
    expect(requests).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});
