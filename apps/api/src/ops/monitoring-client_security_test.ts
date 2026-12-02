import { createServer } from "node:http";
import { expect, it } from "vitest";
import { createMonitoringClient } from "./monitoring-client.js";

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
