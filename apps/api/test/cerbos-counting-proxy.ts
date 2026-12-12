import { createServer, request } from "node:http";
import { onTestFinished } from "vitest";
import {
  createAuthorizer,
  type AuthorizerOptions,
} from "../src/access/authorize.js";
import { cerbosUrl } from "./database.js";

export type AskedCheck = {
  resources: { resource: { id: string }; actions: string[] }[];
};

/**
 * An authorizer over a proxy to the real Cerbos that counts the checks and
 * plans it relays and can be told to fail them. `shared` is how long an
 * answer may come from an earlier request (0 keeps none).
 */
export async function countingCerbos(shared = 0) {
  const checks: AskedCheck[] = [];
  const plans: unknown[] = [];
  const state = { failing: false };
  const proxy = createServer((incoming, outgoing) => {
    const body: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => body.push(chunk));
    incoming.on("end", () => {
      const sent = Buffer.concat(body);
      if (incoming.url?.includes("/check/resources"))
        checks.push(JSON.parse(sent.toString()) as AskedCheck);
      if (incoming.url?.includes("/plan/resources"))
        plans.push(JSON.parse(sent.toString()));
      if (state.failing) {
        outgoing.writeHead(500).end();
        return;
      }
      const relay = request(
        new URL(incoming.url ?? "/", cerbosUrl()),
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        },
      );
      relay.on("error", (error) => outgoing.destroy(error));
      relay.end(sent);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  onTestFinished(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) =>
      proxy.close(() => {
        resolve();
      }),
    );
  });
  const options: AuthorizerOptions = { sharedMaxAgeMs: shared };
  return {
    authorizer: createAuthorizer(
      new URL(`http://127.0.0.1:${String(address.port)}`),
      options,
    ),
    checks,
    plans,
    state,
  };
}
