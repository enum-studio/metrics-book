import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";

// Node's own server around the app. A host that takes a function from a Request
// to a Response can call createApp itself and needs none of this.
const config = readConfig(process.env);
const app = createApp(config);
const port = Number(process.env.PORT ?? 5174);
// This machine alone, until HOST says otherwise, such as 0.0.0.0 in a container.
const host = process.env.HOST ?? "127.0.0.1";

createServer((incoming, outgoing) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers))
    if (value !== undefined) headers.set(name, String(value));
  void (async () => {
    // The body is left out: no route here reads one. Pass it on when one does.
    const answer = await app(
      new Request(new URL(incoming.url ?? "/", config.origin), {
        method: incoming.method ?? "GET",
        headers,
      }),
    );
    const body = Buffer.from(await answer.arrayBuffer());
    outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
    outgoing.end(body);
  })().catch(() => {
    // A request that is no request: an address or a method nobody can read.
    outgoing.writeHead(400).end();
  });
}).listen(port, host, () => {
  console.log(
    `${config.origin} for ${config.stack}, on ${host}:${String(port)}`,
  );
});
