import dns from "node:dns/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

// The api's real entry with a stand-in where Claude would be, for the browser
// test of Ask AI. Everything of the api is what a deployment runs, the guarded
// fetcher included: only the last hop, the socket to api.anthropic.com, ends on
// this machine, so no question leaves it and no key is spent.

const HOST = "api.anthropic.com";

const NOTHING = {
  outcome: "none",
  whole: false,
  block: null,
  choice: null,
  make: null,
  period: null,
  compare: null,
  values: [],
  missing: [] as object[],
  open: [] as string[],
};

/** What a line of the list says, by its reference. */
const cells = (list: string) =>
  list.split("\n").map((line) => line.split(" | "));
const refOf = (list: string, label: string, place = 1) => {
  const found = cells(list).find((cell) => cell[place] === label)?.[0];
  if (found === undefined) throw new Error(`The list has no ${label}`);
  return found;
};

/**
 * Each question the browser test types, answered from the list it came with.
 * They ask of last year: the sample's days end on a fixed one
 * (apps/web/scripts/sample-day.ts), so last month has none.
 */
const ANSWERS: Record<string, (list: string) => object> = {
  "which orders were not shipped last year": (list) => ({
    ...NOTHING,
    outcome: "shown",
    whole: true,
    block: refOf(list, "name: Orders by fulfillment status", 3),
    period: "last_year",
  }),
  "orders by channel last year": (list) => ({
    ...NOTHING,
    outcome: "made",
    whole: true,
    make: {
      kind: "table",
      metrics: [refOf(list, "Number of orders")],
      rows: refOf(list, "Channel"),
      columns: null,
    },
    period: "last_year",
  }),
  "how many orders will we get in March": (list) => ({
    ...NOTHING,
    missing: [{ code: "no_forecast", metric: null, field: null }],
    open: [refOf(list, "Number of orders")],
  }),
};

const standIn = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on("data", (part: Buffer) => parts.push(part));
  request.on("end", () => {
    const asked = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
      system: { text: string }[];
      messages: { content: string }[];
    };
    const question = asked.messages[0]?.content.split("Question: ")[1] ?? "";
    const answer = ANSWERS[question]?.(asked.system[1]?.text ?? "");
    response
      .writeHead(answer ? 200 : 500, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          model: "claude-sonnet-5-6",
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(answer) }],
          usage: { input_tokens: 1000, output_tokens: 100 },
        }),
      );
  });
});
await new Promise<void>((resolve) =>
  standIn.listen(0, "127.0.0.1", () => {
    resolve();
  }),
);
standIn.unref();
const address = standIn.address();
if (address === null || typeof address === "string")
  throw new Error("The stand-in has no TCP address");
const { port } = address;

// One public address, so that the fetcher's own check passes, and never dialled.
const { Resolver } = dns;
const { resolve4, resolve6 } = Resolver.prototype as {
  resolve4: (name: string) => Promise<string[]>;
  resolve6: (name: string) => Promise<string[]>;
};
Object.assign(Resolver.prototype, {
  resolve4(this: dns.Resolver, name: string) {
    return name === HOST
      ? Promise.resolve(["8.8.8.8"])
      : resolve4.call(this, name);
  },
  resolve6(this: dns.Resolver, name: string) {
    return name === HOST ? Promise.resolve([]) : resolve6.call(this, name);
  },
});
const { connect } = tls;
Object.assign(tls, {
  connect(options: tls.ConnectionOptions, secured?: () => void) {
    if (options.servername !== HOST) return connect(options, secured);
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => socket.emit("secureConnect"));
    return socket;
  },
});
syncBuiltinESMExports();

await import("../src/main.js");
