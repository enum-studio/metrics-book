// Loaded with node --import before the api image's own dist/main.js, which
// query-memory_security_test.ts starts under a memory limit. The api is the one
// production runs; this hook only reads its answer budget and its container's
// cgroup from inside, and fills the budget for the "building" workload, on a
// port of its own. It builds nothing of the api, so it cannot drift from it.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

// The modules main.js imports, by the same URLs, so the same instances.
const DIST = "file:///app/apps/api/dist/";
const { queryAnswerBytesInFlight, bufferQueryAnswer } = await import(
  `${DIST}services/query.js`
);
const { QUERY_ANSWER_BYTES_HELD } = await import(`${DIST}semantic/engine.js`);
const { QUERY_RATE_LIMIT } = await import(`${DIST}services/rate-limit.js`);
// Nine readers send a few dozen queries between them; the limit is not what
// this measures (test/ui-main.ts raises it the same way).
QUERY_RATE_LIMIT.limit = 10_000;

const cgroup = (name) => readFileSync(`/sys/fs/cgroup/${name}`, "utf8");
let baseline = 0;
let filled;
// The shipped api buffers a whole answer under its budget, then stores it and
// sends one page, so by the time a reader has its headers the answer is gone.
// What the budget held is sampled while the workload runs instead.
let most = 0;
let grownAtMost = 0;
setInterval(() => {
  const held = queryAnswerBytesInFlight();
  if (held > most) {
    most = held;
    grownAtMost = process.memoryUsage().arrayBuffers - baseline;
  }
}, 2).unref();
const routes = {
  "/baseline": () => {
    global.gc();
    baseline = process.memoryUsage().arrayBuffers;
    most = 0;
    grownAtMost = 0;
    return {};
  },
  "/state": () => {
    global.gc();
    return {
      held: queryAnswerBytesInFlight(),
      budget: QUERY_ANSWER_BYTES_HELD,
      grown: process.memoryUsage().arrayBuffers - baseline,
      most,
      grownAtMost,
      peak: Number(cgroup("memory.peak")),
      oomKill: Number(/^oom_kill (\d+)$/m.exec(cgroup("memory.events"))[1]),
    };
  },
  // Half the budget's free bytes, held for one reader as main's own query
  // service holds an answer, so the next answers find the budget full.
  "/fill": async ({ principal }) => {
    const { queries } = await import(`${DIST}main.js`);
    const remaining = QUERY_ANSWER_BYTES_HELD - queryAnswerBytesInFlight();
    const filler = Buffer.alloc(remaining / 2, 1);
    const controller = new AbortController();
    const owner = queries.responseContext({ kind: "person", id: principal });
    bufferQueryAnswer(owner, filler.byteLength, controller.signal);
    filled = { filler, controller };
    return {
      held: queryAnswerBytesInFlight(),
      budget: QUERY_ANSWER_BYTES_HELD,
    };
  },
  "/release": () => {
    filled?.controller.abort();
    filled = undefined;
    return {};
  },
};

createServer(async (request, response) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  const route = request.method === "POST" ? routes[request.url] : undefined;
  if (!route) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await route(text ? JSON.parse(text) : {});
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  } catch (error) {
    response.writeHead(500).end(String(error?.stack ?? error));
  }
}).listen(3001, "0.0.0.0");
