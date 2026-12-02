// Stands in for a file such as apps/api/src/routes/example.ts. The rule's
// `paths:` block (apps/**, minus the guarded fetcher) is not applied by
// `semgrep --test`, so the fixture lives beside the rule.

// ruleid: no-fetch-outside-guarded-fetcher
await fetch("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
await globalThis.fetch(new URL("/health", "https://example.com"));

// ruleid: no-fetch-outside-guarded-fetcher
const load = () => window.fetch("https://example.com", { method: "POST" });

// ruleid: no-fetch-outside-guarded-fetcher
import { fetch as undiciFetch } from "undici";

// ruleid: no-fetch-outside-guarded-fetcher
await undici.request("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
https.request("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
http.request({ host: "169.254.169.254", path: "/latest/meta-data" });

// ruleid: no-fetch-outside-guarded-fetcher
const socket = tls.connect({ host: "example.com", port: 443 });

// ruleid: no-fetch-outside-guarded-fetcher
net.connect(5432, "10.0.0.1");

// ruleid: no-fetch-outside-guarded-fetcher
import { connect as open } from "node:tls";

// ruleid: no-fetch-outside-guarded-fetcher
import { request } from "node:https";

// ok: no-fetch-outside-guarded-fetcher
import { createServer } from "node:https";

// ok: no-fetch-outside-guarded-fetcher
await guardedFetch("https://example.com");

// ok: no-fetch-outside-guarded-fetcher
const health = await app.request("/health");

// ok: no-fetch-outside-guarded-fetcher
const hit = await cache.fetch("key");

// ok: no-fetch-outside-guarded-fetcher
const fetchCount = 3;

// fetch used as a value reaches the network as surely as a call to it.
// ruleid: no-fetch-outside-guarded-fetcher
const aliased = fetch;

// ruleid: no-fetch-outside-guarded-fetcher
await check({ fetcher: fetch });

// ruleid: no-fetch-outside-guarded-fetcher
await fetch.call(undefined, "https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
await Reflect.apply(fetch, undefined, ["https://example.com"]);

// ruleid: no-fetch-outside-guarded-fetcher
await globalThis["fetch"]("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
await global.fetch("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
import { request as undiciRequest } from "undici";

// new Client(...) and new Agent(...) need the import, so the import is the
// finding.
// ruleid: no-fetch-outside-guarded-fetcher
import { Client } from "undici";

// ruleid: no-fetch-outside-guarded-fetcher
import { Agent } from "undici";

// ruleid: no-fetch-outside-guarded-fetcher
import * as undiciAll from "undici";

// ruleid: no-fetch-outside-guarded-fetcher
const undiciModule = require("undici");

// ruleid: no-fetch-outside-guarded-fetcher
const undiciLater = await import("undici");

// ruleid: no-fetch-outside-guarded-fetcher
import { get } from "node:https";

// ruleid: no-fetch-outside-guarded-fetcher
import { get as httpGet } from "node:http";

// ruleid: no-fetch-outside-guarded-fetcher
import { createServer, request as send } from "node:https";

// ruleid: no-fetch-outside-guarded-fetcher
import { request as plainRequest } from "http";

// ruleid: no-fetch-outside-guarded-fetcher
import { connect as net2Connect, createConnection } from "node:net";

// ruleid: no-fetch-outside-guarded-fetcher
import { connect as http2Connect } from "node:http2";

// ruleid: no-fetch-outside-guarded-fetcher
import * as nodeHttps from "node:https";

// ruleid: no-fetch-outside-guarded-fetcher
import nodeHttp2 from "node:http2";

// ruleid: no-fetch-outside-guarded-fetcher
https.get("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
http.get("http://169.254.169.254/latest/meta-data");

// ruleid: no-fetch-outside-guarded-fetcher
http2.connect("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
net.createConnection(5432, "10.0.0.1");

// ruleid: no-fetch-outside-guarded-fetcher
new WebSocket("wss://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
const keys = createRemoteJWKSet(new URL("https://example.com/jwks"));

// ruleid: no-fetch-outside-guarded-fetcher
const moreKeys = jose.createRemoteJWKSet(new URL("https://example.com/jwks"));

// ruleid: no-fetch-outside-guarded-fetcher
await betterFetch("https://example.com");

// ruleid: no-fetch-outside-guarded-fetcher
import { createFetch } from "@better-fetch/fetch";

// ok: no-fetch-outside-guarded-fetcher
import { isIP, BlockList } from "node:net";

// ok: no-fetch-outside-guarded-fetcher
import { createServer as createHttpServer } from "node:http";

// ok: no-fetch-outside-guarded-fetcher
import { type IncomingHttpHeaders } from "node:http";

// ok: no-fetch-outside-guarded-fetcher
serve({ fetch: app.fetch, port: 3000 });

// ok: no-fetch-outside-guarded-fetcher
const results = await map.get("key");
