import { createServer, request } from "node:http";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, expect, it } from "vitest";
import { createMonitoringClient } from "../ops/monitoring-client.js";
import { createMonitoringFetch } from "./guarded-fetch.js";
import { startVictoriaMetrics } from "../../test/victoria-metrics.js";

let secondCalls = 0;
let reply: unknown = {
  status: "success",
  data: { resultType: "vector", result: [] },
};
let mode = "redirect";
let delayedReleased = false;
const second = createServer((_request, response) => {
  secondCalls++;
  response.end("{}");
});
const first = createServer((_request, response) => {
  if (mode === "redirect")
    response.writeHead(302, { location: secondOrigin.href }).end();
  else if (mode === "large") response.end("x".repeat(1048577));
  else if (mode === "slow") response.writeHead(200).flushHeaders();
  else if (mode === "delayed") {
    response.writeHead(200).flushHeaders();
    const timer = setTimeout(() => {
      delayedReleased = true;
      response.end(JSON.stringify(reply));
    }, 2100);
    response.once("close", () => {
      clearTimeout(timer);
    });
  } else response.end(JSON.stringify(reply));
});
async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no listener");
  return new URL(`http://127.0.0.1:${String(address.port)}`);
}
const secondOrigin = await listen(second);
const origin = await listen(first);
const clientOrigin = new URL(origin);
afterAll(async () => {
  for (const server of [first, second]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
});
it("fixed monitoring fetch cannot follow redirects or accept caller expressions", async () => {
  const read = createMonitoringFetch(origin);
  origin.host = secondOrigin.host;
  await expect(read("filesystem")).rejects.toMatchObject({
    reason: "redirect",
  });
  for (const kind of ["http://127.0.0.1/", "up", "../query?query=up"]) {
    // @ts-expect-error Runtime callers cannot supply paths or PromQL either.
    await expect(read(kind)).rejects.toThrow();
  }
  expect(secondCalls).toBe(0);
  mode = "large";
  await expect(read("filesystem")).rejects.toMatchObject({
    reason: "too_large",
  });
  mode = "slow";
  await expect(read("filesystem")).rejects.toMatchObject({ reason: "timeout" });
});
it("monitoring validates unknown series and never turns an outage into absence", async () => {
  mode = "json";
  const client = createMonitoringClient(clientOrigin);
  expect(await client.read("images")).toEqual([]);
  for (const value of ["NaN", "-1", "Infinity", "1e999"]) {
    reply = {
      status: "success",
      data: {
        resultType: "vector",
        result: [
          {
            metric: { __name__: "metrics_book_images_logical_bytes" },
            value: [Date.now() / 1000, value],
          },
        ],
      },
    };
    await expect(client.read("images")).rejects.toThrow();
  }
  reply = {
    status: "success",
    data: {
      resultType: "vector",
      result: [
        {
          metric: {
            __name__: "metrics_book_images_logical_bytes",
            sql: "private",
          },
          value: [Date.now() / 1000, "1"],
        },
      ],
    },
  };
  await expect(client.read("images")).rejects.toThrow();
  for (const result of [
    [
      {
        metric: { __name__: "metrics_book_images_logical_bytes" },
        value: [0, "1"],
      },
    ],
    [
      {
        metric: { __name__: "metrics_book_images_logical_bytes" },
        value: [Date.now() / 1000 + 3600, "1"],
      },
    ],
    [
      {
        metric: { __name__: "unreviewed_metric" },
        value: [Date.now() / 1000, "1"],
      },
    ],
    Array.from({ length: 101 }, () => ({
      metric: { __name__: "metrics_book_images_logical_bytes" },
      value: [Date.now() / 1000, "1"],
    })),
  ]) {
    reply = { status: "success", data: { resultType: "vector", result } };
    await expect(client.read("images")).rejects.toThrow();
  }
  await expect(
    createMonitoringClient(null).read("images"),
  ).rejects.toMatchObject({ evidence: "missing" });
});
it("hostile monitoring kinds fail before any successful transport call", async () => {
  mode = "json";
  const read = createMonitoringFetch(clientOrigin);
  for (const kind of ["up", "../query?query=up", "http://127.0.0.1/"]) {
    // @ts-expect-error An untyped caller cannot select an expression or path.
    await expect(read(kind)).rejects.toMatchObject({ reason: "address" });
  }
});
it("monitoring always uses its direct dispatcher", async () => {
  mode = "json";
  const previous = getGlobalDispatcher();
  const trap = new Agent({
    connect: (_options, callback) => {
      callback(new Error("inherited dispatcher"), null);
    },
  });
  setGlobalDispatcher(trap);
  try {
    await expect(
      createMonitoringFetch(clientOrigin)("filesystem"),
    ).resolves.toBeDefined();
  } finally {
    setGlobalDispatcher(previous);
    await trap.destroy();
  }
});
it("filesystem labels are required even when all samples are finite", async () => {
  mode = "json";
  const now = Date.now() / 1000;
  reply = {
    status: "success",
    data: {
      resultType: "vector",
      result: [
        {
          metric: { __name__: "node_filesystem_size_bytes" },
          value: [now, "900"],
        },
        {
          metric: {
            __name__: "node_filesystem_size_observed_timestamp_seconds",
          },
          value: [now, String(now)],
        },
      ],
    },
  };
  await expect(
    createMonitoringClient(clientOrigin).read("filesystem"),
  ).rejects.toThrow();
});

it("VictoriaMetrics source timestamps expose four minute old filesystem samples", async () => {
  const password = "synthetic-monitoring-password";
  const victoriaMetrics = await startVictoriaMetrics({
    password,
    environment: { deleteAuthKey: "synthetic-delete-key" },
  });
  try {
    const vm = victoriaMetrics.url;
    const post = (path: string, body = "") =>
      new Promise<void>((resolve, reject) => {
        const pending = request(
          new URL(path, vm),
          {
            method: "POST",
            timeout: 2000,
            headers: {
              Authorization: `Basic ${Buffer.from(`metrics_book:${password}`).toString("base64")}`,
            },
          },
          (response) => {
            response.resume();
            response.on("end", () => {
              if (response.statusCode !== 200 && response.statusCode !== 204)
                reject(new Error("VM fixture refused its input"));
              else resolve();
            });
          },
        );
        pending.on("error", reject);
        pending.on("timeout", () => {
          pending.destroy(new Error("VM fixture timed out"));
        });
        pending.end(body);
      });
    const at = Date.now() - 240000;
    await post(
      "/api/v1/import/prometheus",
      `node_filesystem_size_bytes{device="disk",mountpoint="/",fstype="ext4"} 900 ${String(at)}\nnode_filesystem_avail_bytes{device="disk",mountpoint="/",fstype="ext4"} 600 ${String(at)}\n`,
    );
    await post("/internal/force_flush");
    await expect(
      createMonitoringClient(vm, "wrong-password").read("filesystem"),
    ).rejects.toThrow();
    const client = createMonitoringClient(vm, password);
    for (let attempt = 0; ; attempt++) {
      const items = await client.read("filesystem");
      if (items.length) {
        expect(items).toHaveLength(2);
        expect(
          items.every(
            (item) =>
              Math.abs(Date.parse(String(item.values.observed_at)) - at) < 1000,
          ),
        ).toBe(true);
        break;
      }
      if (attempt === 30)
        throw new Error("VM fixture did not ingest its samples");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    victoriaMetrics.close();
  }
});
it.each([
  "ftp://victoriametrics/",
  "http://user:synthetic@victoriametrics/",
  "http://user@victoriametrics/",
  "http://:synthetic@victoriametrics/",
  "http://victoriametrics/path",
  "http://victoriametrics/?query=up",
  "http://victoriametrics/#fragment",
])("monitoring refuses malformed origin %s", (origin) => {
  expect(() => createMonitoringFetch(new URL(origin))).toThrow(
    expect.objectContaining({ reason: "scheme" }),
  );
});
it.each([
  "https://monitoring.example/",
  "http://169.254.169.254/",
  "http://victoriametrics.attacker.test/",
])("monitoring names its allowed hosts when refusing %s", (origin) => {
  expect(() => createMonitoringFetch(new URL(origin))).toThrow(
    expect.objectContaining({
      reason: "host",
      message:
        "Monitoring hosts must be victoriametrics, localhost, 127.0.0.1 or [::1].",
    }),
  );
});
it("monitoring admits only its service and loopback hosts", () => {
  for (const host of ["victoriametrics", "localhost", "127.0.0.1", "[::1]"])
    expect(typeof createMonitoringFetch(new URL(`http://${host}/`))).toBe(
      "function",
    );
});
it("duplicate monitoring series are refused", async () => {
  mode = "json";
  const series = {
    metric: { __name__: "metrics_book_images_logical_bytes" },
    value: [Date.now() / 1000, "50"],
  };
  reply = {
    status: "success",
    data: { resultType: "vector", result: [series, series] },
  };
  await expect(
    createMonitoringClient(clientOrigin).read("images"),
  ).rejects.toMatchObject({ malformed: true });
});
it("well formed monitoring data still needs the kind's result type", async () => {
  mode = "json";
  reply = {
    status: "success",
    data: {
      resultType: "matrix",
      result: [
        {
          metric: { __name__: "metrics_book_images_logical_bytes" },
          values: [[Date.now() / 1000, "50"]],
        },
      ],
    },
  };
  await expect(
    createMonitoringClient(clientOrigin).read("images"),
  ).rejects.toMatchObject({ malformed: true });
});
it("filesystem source timestamps cannot be in the future", async () => {
  mode = "json";
  const now = Date.now() / 1000;
  const labels = { device: "disk", mountpoint: "/", fstype: "ext4" };
  reply = {
    status: "success",
    data: {
      resultType: "vector",
      result: [
        {
          metric: { ...labels, __name__: "node_filesystem_size_bytes" },
          value: [now, "900"],
        },
        {
          metric: {
            ...labels,
            __name__: "node_filesystem_size_observed_timestamp_seconds",
          },
          value: [now, String(now + 3600)],
        },
      ],
    },
  };
  await expect(
    createMonitoringClient(clientOrigin).read("filesystem"),
  ).rejects.toMatchObject({ malformed: true });
});
it("monitoring's two second bound expires before a delayed body", async () => {
  mode = "delayed";
  delayedReleased = false;
  await expect(
    createMonitoringFetch(clientOrigin)("images"),
  ).rejects.toMatchObject({ reason: "timeout" });
  expect(delayedReleased).toBe(false);
});
