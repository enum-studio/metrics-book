import { randomUUID } from "node:crypto";
import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { afterAll, assert, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  startCliStack,
  revokeIdentityKey,
  type CliStack,
  type CliIdentity,
} from "../../test/cli/cli-stack.js";

let stack: CliStack;
let owner: CliIdentity;
let other: CliIdentity;
const page = z.object({
  result_id: z.string(),
  total_rows: z.number(),
  next_cursor: z.string().nullable(),
  result: z.object({
    fields: z.array(z.string()),
    records: z.array(z.array(z.string())),
  }),
});
const SORT = "fct_orders_base__order_lines->order_line_id:desc";
const query = [
  "query",
  "--dataset",
  "ecommerce_sales",
  "--aql",
  "explore { dimensions { fct_orders_base__order_lines.order_line_id } }",
  "--limit",
  "7",
];
beforeAll(async () => {
  stack = await startCliStack({ queries: true });
  owner = await stack.apiKey("viewer");
  other = await stack.apiKey("admin");
}, 120_000);
afterAll(async () => {
  await stack.close();
});

it("walks a sorted stored answer once without rerunning anfra", async () => {
  const before = stack.anfraRequestCount();
  const run = await stack.run(
    [...query, "--page-size", "3", "--sort", SORT, "--json"],
    owner,
  );
  expect(run.exitCode, JSON.stringify(run.document)).toBe(0);
  expect(stack.anfraRequestPaths().slice(before)).toEqual([
    "/api/core.show",
    "/api/core.query",
  ]);
  let answer = page.parse(run.document?.data);
  expect(answer.total_rows).toBe(7);
  expect(answer.result.records).toHaveLength(3);
  const rows = [...answer.result.records];
  while (answer.next_cursor !== null) {
    const next = await stack.run(
      [
        "query-results",
        "show",
        answer.result_id,
        "--cursor",
        answer.next_cursor,
        "--page-size",
        "2",
        "--sort",
        SORT,
        "--url",
        stack.baseUrl,
        "--json",
      ],
      owner,
    );
    expect(next.document).toMatchObject({
      command: "query-results show",
      ok: true,
    });
    expect(next.exitCode).toBe(0);
    answer = page.parse(next.document?.data);
    rows.push(...answer.result.records);
  }
  expect(rows).toHaveLength(7);
  expect(new Set(rows.map((row) => JSON.stringify(row))).size).toBe(7);
  const ids = rows.map((row) => row[0]);
  expect(ids).toEqual([...ids].sort().reverse());
  const shown = await stack.run(
    ["query-results", "show", answer.result_id, "--page-size", "1"],
    owner,
  );
  expect(shown.exitCode).toBe(0);
  expect(shown.stdout).toContain(`result_id: ${answer.result_id}`);
  expect(shown.stdout).toContain("total_rows: 7");
  expect(shown.stdout).toContain("next_cursor:");
  expect(stack.anfraRequestPaths().slice(before)).toEqual([
    "/api/core.show",
    "/api/core.query",
  ]);
  const audits = await stack.auditRows();
  expect(
    audits.filter(
      (row) => row.action === "read_query_result" && row.status === "ok",
    ),
  ).toHaveLength(3);
});

it("downloads exactly the stored CSV with its bearer and refuses an existing output", async () => {
  const output = join(owner.home, "query.csv");
  const run = await stack.run(
    [...query, "--page-size", "1", "--csv", output, "--json"],
    owner,
  );
  expect(run.exitCode, JSON.stringify(run.document)).toBe(0);
  const answer = page.parse(run.document?.data);
  const { MB_API_KEY: bearer } = owner.environment;
  assert(bearer !== undefined);
  const expected = await fetch(
    `${stack.baseUrl}/api/v1/query-results/${answer.result_id}.csv`,
    {
      headers: { authorization: `Bearer ${bearer}` },
    },
  );
  expect(expected.status).toBe(200);
  const bytes = Buffer.from(await expected.arrayBuffer());
  expect(await readFile(output)).toEqual(bytes);
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  const another = join(owner.home, "stored.csv");
  const before = stack.anfraRequestCount();
  const download = await stack.run(
    [
      "query-results",
      "csv",
      answer.result_id,
      "--output",
      another,
      "--url",
      stack.baseUrl,
      "--json",
    ],
    owner,
  );
  expect(download.exitCode).toBe(0);
  expect(download.document).toMatchObject({
    command: "query-results csv",
    ok: true,
    changed: [another],
    bytes: bytes.length,
  });
  expect(await readFile(another)).toEqual(bytes);
  const refused = await stack.run([...query, "--csv", output, "--json"], owner);
  expect(refused.exitCode).toBe(1);
  expect(refused.document).toMatchObject({
    refusals: [{ code: "filesystem.error" }],
  });
  expect(await readFile(output)).toEqual(bytes);
  expect(stack.anfraRequestCount()).toBe(before);
});

it("hides another principal's result like a missing id on both leaves", async () => {
  const run = await stack.run([...query, "--json"], owner);
  const answer = page.parse(run.document?.data);
  const before = stack.anfraRequestCount();
  for (const leaf of ["show", "csv"]) {
    const options =
      leaf === "csv" ? ["--output", join(other.home, "hidden.csv")] : [];
    const hidden = await stack.run(
      ["query-results", leaf, answer.result_id, ...options, "--json"],
      other,
    );
    const missing = await stack.run(
      ["query-results", leaf, randomUUID(), ...options, "--json"],
      other,
    );
    expect(hidden.exitCode).toBe(1);
    expect(hidden.document).toMatchObject({ http_status: 404 });
    expect(hidden.document?.refusals).toEqual(missing.document?.refusals);
  }
  expect(stack.anfraRequestCount()).toBe(before);
});

it("cleans a dropped CSV stream and never overwrites a path created during download", async () => {
  const run = await stack.run([...query.slice(0, -1), "5000", "--json"], owner);
  const answer = page.parse(run.document?.data);
  const output = join(owner.home, "incomplete.csv");
  let mode = "drop";
  const paths: string[] = [];
  const relay = createServer((request, response) => {
    void (async () => {
      paths.push(request.url ?? "");
      const upstream = await fetch(`${stack.baseUrl}${request.url ?? ""}`, {
        headers: { authorization: request.headers.authorization ?? "" },
      });
      expect(upstream.status).toBe(200);
      const bytes = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(200, {
        "content-type": "text/csv",
        "content-length": bytes.length,
      });
      if (mode === "race") await writeFile(output, "keep");
      response.write(mode === "drop" ? bytes.subarray(0, 65539) : bytes, () => {
        if (mode === "drop") response.destroy();
        else response.end();
      });
    })().catch((error: unknown) => {
      response.destroy(
        error instanceof Error ? error : new Error("relay failed"),
      );
    });
  });
  await new Promise<void>((resolve) => {
    relay.listen(0, "127.0.0.1", resolve);
  });
  const address = relay.address();
  if (address === null || typeof address === "string")
    throw new Error("relay not listening");
  const url = `http://127.0.0.1:${String(address.port)}`;
  const forwarded = {
    ...owner,
    environment: { ...owner.environment, MB_URL: url },
  };
  const before = await readdir(owner.home);
  try {
    const argv = [
      "query-results",
      "csv",
      answer.result_id,
      "--output",
      output,
      "--url",
      url,
      "--json",
    ];
    const dropped = await stack.run(argv, forwarded);
    expect(dropped.exitCode).toBe(1);
    expect(dropped.document).toMatchObject({
      refusals: [{ code: "remote.protocol" }],
    });
    expect(await readdir(owner.home)).toEqual(before);
    mode = "race";
    const raced = await stack.run(argv, forwarded);
    expect(raced.exitCode).toBe(1);
    expect(raced.document).toMatchObject({
      refusals: [
        {
          field: "--output",
          value: output,
          suggestion: `Choose a new path or remove ${output} first.`,
        },
      ],
    });
    expect(await readFile(output, "utf8")).toBe("keep");
    expect(
      (await readdir(owner.home)).filter((name) => name !== "incomplete.csv"),
    ).toEqual(before);
    expect(paths).toEqual(
      Array(2).fill(`/api/v1/query-results/${answer.result_id}.csv`),
    );
  } finally {
    relay.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      relay.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

async function relay(
  reply: RequestListener,
  run: (url: string) => Promise<void>,
) {
  const server = createServer(reply);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = z.object({ port: z.number() }).parse(server.address());
  try {
    await run(`http://127.0.0.1:${String(port)}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

it("refuses CSV redirects without touching the second relay or local output", async () => {
  let received = 0;
  const before = await readdir(owner.home);
  await relay(
    (_request, response) => {
      received++;
      response.end();
    },
    async (destination) => {
      await relay(
        (_request, response) => {
          response.writeHead(302, { Location: destination + "/stored.csv" });
          response.end();
        },
        async (url) => {
          const identity = {
            ...owner,
            environment: { ...owner.environment, MB_URL: url },
          };
          const result = await stack.run(
            [
              "query-results",
              "csv",
              randomUUID(),
              "--output",
              join(owner.home, "redirect.csv"),
              "--url",
              url,
              "--json",
            ],
            identity,
          );
          expect(result.exitCode).toBe(1);
          expect(result.document).toMatchObject({
            refusals: [{ code: "remote.redirect" }],
          });
        },
      );
    },
  );
  expect(received).toBe(0);
  expect(await readdir(owner.home)).toEqual(before);
});

it.each(["redirect", "filesystem"])(
  "preflights the folder without a request and retains the page when CSV fails (%s)",
  async (mode) => {
    let received = 0;
    await relay(
      (request, response) => {
        received++;
        void (async () => {
          if (request.url !== "/api/v1/query") {
            if (mode === "filesystem") {
              const temporary = (await readdir(owner.home)).find((name) =>
                name.startsWith(".retry.csv."),
              );
              if (temporary === undefined)
                throw new Error("missing temporary file");
              await unlink(join(owner.home, temporary));
              response.writeHead(200, { "content-type": "text/csv" });
              response.end("value\r\n1\r\n");
            } else {
              response.writeHead(302, { Location: "/refused" });
              response.end();
            }
            return;
          }
          request.setEncoding("utf8");
          let body = "";
          for await (const chunk of request) {
            if (typeof chunk !== "string") throw new Error("expected text");
            body += chunk;
          }
          const upstream = await fetch(stack.baseUrl + "/api/v1/query", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: request.headers.authorization ?? "",
            },
            body,
          });
          response.writeHead(upstream.status, {
            "content-type": "application/json",
          });
          response.end(await upstream.text());
        })().catch((error: unknown) =>
          response.destroy(
            error instanceof Error ? error : new Error("relay failed"),
          ),
        );
      },
      async (url) => {
        const identity = {
          ...owner,
          environment: { ...owner.environment, MB_URL: url },
        };
        const before = await readdir(owner.home);
        const missing = await stack.run(
          [
            ...query,
            "--csv",
            join(owner.home, "nonexistent", "x.csv"),
            "--url",
            url,
            "--json",
          ],
          identity,
        );
        expect(missing.exitCode).toBe(1);
        expect(missing.document).toMatchObject({
          refusals: [
            { field: "--csv", value: join(owner.home, "nonexistent", "x.csv") },
          ],
        });
        expect(received).toBe(0);
        const failed = await stack.run(
          [
            ...query,
            "--csv",
            join(owner.home, "retry.csv"),
            "--url",
            url,
            "--json",
          ],
          identity,
        );
        expect(failed.exitCode).toBe(1);
        const stored = page.parse(failed.document?.data);
        expect(failed.document).toMatchObject({
          result_id: stored.result_id,
          refusals: [
            {
              suggestion: `mb query-results csv ${stored.result_id} --output <new path>`,
            },
          ],
        });
        expect(received).toBe(2);
        expect(await readdir(owner.home)).toEqual(before);
      },
    );
  },
);

it("refuses revoked credentials on pages and CSV and removes the temporary file", async () => {
  const run = await stack.run([...query, "--json"], other);
  const stored = page.parse(run.document?.data);
  await revokeIdentityKey(stack, other);
  const before = await readdir(other.home);
  for (const leaf of ["csv", "show"]) {
    const options =
      leaf === "csv" ? ["--output", join(other.home, "revoked.csv")] : [];
    const result = await stack.run(
      ["query-results", leaf, stored.result_id, ...options, "--json"],
      other,
    );
    expect(result.exitCode).toBe(1);
    expect(result.document).toMatchObject({
      http_status: 401,
      tightened_paths: [],
      refusals: [
        {
          code: "remote.unauthenticated",
          suggestion: `Fix MB_API_KEY for ${stack.baseUrl} or unset it.`,
        },
      ],
    });
  }
  expect(await readdir(other.home)).toEqual(before);
});
