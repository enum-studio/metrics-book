import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, expect, test } from "vitest";
import { person } from "../../test/catalog-fixture.js";
import { createSemanticEngine } from "./engine.js";

const column = {
  name: "period",
  fieldName: "period",
  label: "Period",
  adhoc: false,
  isMeasure: false,
  semantic_type: "date",
  arrow_type: {
    type: "timestamp",
    label: "timestamp[us, tz=UTC]",
    unit: "MICROSECOND",
    timezone: "UTC",
  },
};
const records = [["2026-09-01T00:00:01Z"]];
const server = createServer((request, response) => {
  if (request.headers.accept === "application/x-ndjson") {
    response.setHeader("content-type", "application/x-ndjson");
    response.end(
      [
        { type: "compiled", sql: "select period" },
        { type: "header", columns: [column], fields: ["period"] },
        { type: "rows", records },
        { type: "summary", has_more: false, timings: { steps: [], end_ms: 0 } },
        { type: "end", status: "succeeded" },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
    );
  } else {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        sql: "select period",
        columns: [column],
        result: { fields: ["period"], records },
        has_more: false,
        timings: { steps: [], end_ms: 0 },
      }),
    );
  }
});
let origin: URL;
beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("No upstream port");
  origin = new URL(`http://127.0.0.1:${String(address.port)}`);
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
});

test("the JSON page refuses a non-midnight semantic date", async () => {
  const engine = createSemanticEngine({
    weekStarts: "monday",
    anfraUrl: origin,
    timeoutMs: 10000,
  });
  await expect(
    engine.query(person(["viewer"]), {
      dataset: "sales",
      aql: "explore {}",
      answerMaxBytes: 100000,
    }),
  ).rejects.toThrow("not a date at its day's start");
});

test("the NDJSON reader refuses a non-midnight date before the CSV sink sees it", async () => {
  const engine = createSemanticEngine({
    weekStarts: "monday",
    anfraUrl: origin,
    timeoutMs: 10000,
  });
  const delivered: unknown[] = [];
  await expect(
    engine.queryRows(
      person(["viewer"]),
      {
        dataset: "sales",
        aql: "explore {}",
        limit: 100,
        maxBytes: 100000,
        signal: AbortSignal.timeout(10000),
      },
      (rows) => {
        delivered.push(...rows);
        return Promise.resolve();
      },
    ),
  ).rejects.toThrow("not a date at its day's start");
  expect(delivered).toEqual([]);
});
