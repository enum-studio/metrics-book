import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { nodeListener } from "./node.ts";

// Node's own server around the app. A host that takes a function from a Request
// to a Response can call createApp itself and needs neither this nor node.ts.
const config = readConfig(process.env);
const port = Number(process.env.PORT ?? 5174);
// This machine alone, until HOST says otherwise, such as 0.0.0.0 in a container.
const host = process.env.HOST ?? "127.0.0.1";

// A slow sender is cut off, and no more than this many are served at a time.
const server = createServer(
  { requestTimeout: 20_000, headersTimeout: 10_000 },
  nodeListener(createApp(config), config.origin),
);
server.maxConnections = 200;
server.listen(port, host, () => {
  console.log(
    `${config.origin} for ${config.stack}, on ${host}:${String(port)}`,
  );
});
