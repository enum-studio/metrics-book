import publicAddresses from "../../../../stack/tests/fixtures/public_addresses.json" with { type: "json" };
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { isIP, type LookupFunction, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { gzipSync } from "node:zlib";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  createGuardedFetch,
  createGuardedFetchWithMaxBytes,
  GUARDED_FETCH_LIMITS,
  GuardedFetchError,
  guardedFetch,
} from "./guarded-fetch.js";

// The real connect, wrapped so one test can see what the fetcher asks it for.
vi.mock("node:tls", async (importOriginal) => {
  const original = await importOriginal<typeof tls>();
  return { ...original, connect: vi.fn(original.connect) };
});

/** Public under the policy. Every fetcher here dials it locally or never connects. */
const PUBLIC = "8.8.8.8";
const PUBLIC_URL = "https://public.test/";
const REFUSED_IPV4 = [
  ...["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.1"], // private
  ...["127.0.0.1", "127.255.255.254", "169.254.169.254"], // loopback, link-local
  ...["100.64.0.1", "100.127.255.254", "224.0.0.1", "239.255.255.250"], // CGNAT, multicast
  ...["0.0.0.0", "0.1.2.3", "255.255.255.255"], // unspecified, broadcast
  ...["192.0.0.8", "192.0.2.1", "198.51.100.1", "203.0.113.10"], // IETF, documentation
  ...["192.88.99.1", "198.18.0.1", "198.19.255.254"], // 6to4 relay, benchmarking
];
const REFUSED = [
  ...REFUSED_IPV4,
  ...REFUSED_IPV4.map((address) => `::ffff:${address}`),
  ...REFUSED_IPV4.map((address) => `64:ff9b::${address}`), // NAT64
  "::ffff:7f00:1", // the hex spelling of ::ffff:127.0.0.1
  ...["64:ff9b::a00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::808:808"], // NAT64
  ...["::ffff:8.8.8.8", "::ffff:0:808:808"], // mapped and SIIT, even when public
  ...["2002:808:808::1", "2001:0:4136:e378::1", "2001:2::1"], // 6to4, Teredo, IETF
  ...["2001:db8::1", "3fff::1"], // documentation
  ...["::1", "::", "fe80::1", "fec0::1", "fc00::1", "fd12:3456::1", "ff02::1"],
];

/** A throwaway certificate for the test names, trusted only by the fetchers given it as `ca`. */
function generateCertificate(): { key: string; cert: string } {
  const directory = mkdtempSync(join(tmpdir(), "guarded-fetch-"));
  const [keyPath, certPath] = [
    join(directory, "key.pem"),
    join(directory, "cert.pem"),
  ];
  try {
    const request =
      "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1";
    const names =
      "subjectAltName=DNS:public.test,DNS:private.test,DNS:rebind.test";
    const subject = ["-subj", "/CN=public.test", "-addext", names];
    const output = ["-keyout", keyPath, "-out", certPath];
    execFileSync("openssl", [...request.split(" "), ...subject, ...output], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    return {
      key: readFileSync(keyPath, "utf8"),
      cert: readFileSync(certPath, "utf8"),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Answers each name with the addresses listed for it. */
function lookupFrom(answers: Record<string, string[]>): LookupFunction {
  return (hostname, _options, callback) => {
    const addresses = answers[hostname];
    if (addresses === undefined)
      callback(new Error(`no test answer for ${hostname}`), []);
    else
      callback(
        null,
        addresses.map((address) => ({ address, family: isIP(address) })),
      );
  };
}

const certificate = generateCertificate();
const max = GUARDED_FETCH_LIMITS.maxBytes;
const reviewResponseLimit = 8 * 1024 * 1024;
const gzipped = (body: Buffer | string) => (response: ServerResponse) =>
  response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(body));
const ROUTES: Record<string, (response: ServerResponse) => void> = {
  "/redirect": (response) =>
    response.writeHead(302, { location: "https://public.test/target" }).end(),
  "/exact": (response) => response.end(Buffer.alloc(max, "a")),
  "/large": (response) =>
    response
      .writeHead(200, { "content-length": max + 1 })
      .end(Buffer.alloc(max + 1, "a")),
  "/large-error": (response) =>
    response
      .writeHead(500, { "content-length": max + 1 })
      .end(Buffer.alloc(max + 1, "a")),
  // Two writes and no length header: the size is only known while reading.
  "/large-chunked": (response) => {
    response.write(Buffer.alloc(max, "a"));
    response.end("a");
  },
  "/gzip": gzipped("origin"),
  "/gzip-large": gzipped(Buffer.alloc(max + 1, "a")),
  "/stall-headers": () => undefined,
  "/stall-body": (response) => response.writeHead(200).write("a"),
  "/close": (response) =>
    response.writeHead(200, { connection: "close" }).end("origin"),
};
const originPaths: string[] = [];
const privatePaths: string[] = [];
const origin = createServer(certificate, (request, response) => {
  originPaths.push(request.url ?? "");
  (
    ROUTES[request.url ?? ""] ??
    ((answer: ServerResponse) => answer.end("origin"))
  )(response);
});
const privateServer = createServer(certificate, (request, response) => {
  privatePaths.push(request.url ?? "");
  response.end("private");
});
/** Accepts connections and never answers, so a TLS handshake stalls. */
const silentServer = new Server();
let originPort = 0;
let privatePort = 0;

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the test server has no port");
  return address.port;
}

beforeAll(async () => {
  for (const server of [origin, privateServer, silentServer]) {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
  }
  [originPort, privatePort] = [portOf(origin), portOf(privateServer)];
});
afterAll(() => {
  for (const server of [origin, privateServer]) server.closeAllConnections();
  for (const server of [origin, privateServer, silentServer]) server.close();
});

/** Every vetted address is dialed to the origin, so one the policy let through would answer 200. */
function testFetch(answers: Record<string, string[]>, port = () => originPort) {
  const dial = () => ({ host: "127.0.0.1", port: port() });
  return createGuardedFetch({
    lookup: lookupFrom(answers),
    ca: certificate.cert,
    dial,
  });
}

async function refusal(request: Promise<Response>): Promise<string> {
  const error = await request.then(
    () => new Error("the request was answered"),
    (rejected: unknown) => rejected,
  );
  if (!(error instanceof GuardedFetchError)) throw error;
  return error.reason;
}

const publicFetch = testFetch({ "public.test": [PUBLIC] });
const at = (path: string) => publicFetch(`https://public.test${path}`);

describe("guarded fetch", () => {
  it("refuses a response limit above the fixed 8 MiB ceiling", () => {
    expect(() =>
      createGuardedFetchWithMaxBytes(reviewResponseLimit + 1),
    ).toThrow(RangeError);
  });

  it.each([
    ...publicAddresses.public.map((address) => ({ address, public: true })),
    ...publicAddresses.refused.map((address) => ({ address, public: false })),
  ])("shares the public address policy for $address", async (entry) => {
    const before = originPaths.length;
    const named = testFetch({ "public.test": [entry.address] });
    if (entry.public) {
      expect((await named(PUBLIC_URL)).status).toBe(200);
    } else {
      expect(await refusal(named(PUBLIC_URL))).toBe("address");
      expect(originPaths.length).toBe(before);
    }
  });

  it("answers a public name over https with its body read", async () => {
    const response = await at("/hello");
    expect([response.status, await response.text()]).toEqual([200, "origin"]);
    for (const address of ["2606:4700::1111", "64:ff9b::808:808"]) {
      const answer = await testFetch({ "public.test": [address] })(PUBLIC_URL);
      expect(answer.status).toBe(200);
    }
  });

  it.each(REFUSED)(
    "refuses %s as a literal and as a resolved name",
    async (address) => {
      const before = originPaths.length;
      const host = isIP(address) === 6 ? `[${address}]` : address;
      expect(await refusal(publicFetch(`https://${host}/`))).toBe("address");
      const named = testFetch({ "private.test": [address] });
      expect(await refusal(named("https://private.test/"))).toBe("address");
      expect(originPaths.length).toBe(before);
    },
  );

  it("refuses localhost and names under it before DNS is asked, whatever it would answer", async () => {
    const answers = testFetch({
      localhost: [PUBLIC],
      "foo.localhost": [PUBLIC],
    });
    const before = originPaths.length;
    expect(await refusal(answers("https://localhost/"))).toBe("address");
    expect(await refusal(answers("https://foo.localhost/"))).toBe("address");
    expect(originPaths.length).toBe(before);
  });

  it("refuses a name when any of its addresses is not public", async () => {
    const mixed = testFetch({ "private.test": [PUBLIC, "10.0.0.1"] });
    const error: unknown = await mixed("https://private.test/").catch(
      (rejected: unknown) => rejected,
    );
    // The address is kept for logs; the message names only the host.
    expect(error).toMatchObject({ reason: "address", address: "10.0.0.1" });
    expect(String(error)).toContain("private.test");
    expect(String(error)).not.toContain("10.0.0.1");
  });

  it("refuses every scheme but https, any port but 443, and a malformed URL", async () => {
    for (const url of [
      "http://public.test/",
      "file:///etc/hosts",
      "ftp://a/",
    ]) {
      expect(await refusal(publicFetch(url))).toBe("scheme");
    }
    expect(await refusal(publicFetch("not a url"))).toBe("scheme");
    expect(await refusal(at(":8443/"))).toBe("address");
  });

  it("treats a redirect as an error and never requests its target", async () => {
    expect(await refusal(at("/redirect"))).toBe("redirect");
    expect(originPaths).not.toContain("/target");
  });

  it("reads a body of exactly the limit and refuses one byte more", async () => {
    const exact = await at("/exact");
    expect((await exact.arrayBuffer()).byteLength).toBe(max);
    const oversized = await at("/large").catch((error: unknown) => error);
    expect(oversized).toMatchObject({ reason: "too_large", status: 200 });
    expect(await refusal(at("/large-chunked"))).toBe("too_large");
  });

  it("carries the provider status when an error body exceeds the limit", async () => {
    const error = await testFetch({ "public.test": [PUBLIC] })(
      "https://public.test/large-error",
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: "too_large", status: 500 });
  });

  it("limits the decoded body and drops the headers of the encoded one", async () => {
    const response = await at("/gzip");
    expect(await response.text()).toBe("origin");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(await refusal(at("/gzip-large"))).toBe("too_large");
  });

  it("checks the certificate: a name it does not cover, or no trusted CA, is refused", async () => {
    const before = originPaths.length;
    const uncovered = testFetch({ "other.test": [PUBLIC] });
    expect(await refusal(uncovered("https://other.test/"))).toBe("network");
    const untrusted = createGuardedFetch({
      lookup: lookupFrom({ "public.test": [PUBLIC] }),
      dial: () => ({ host: "127.0.0.1", port: originPort }),
    });
    expect(await refusal(untrusted("https://public.test/"))).toBe("network");
    expect(originPaths.length).toBe(before);
  });

  it(
    "gives up within the time limit on a stalled lookup, handshake, head or body, and closes the socket",
    { timeout: 60_000 },
    async () => {
      // Read and drop the hello, so the server sees the client hang up.
      const closed = new Promise((resolve) => {
        silentServer.once("connection", (socket: Socket) =>
          socket.resume().once("close", resolve),
        );
      });
      const handshake = testFetch({ "public.test": [PUBLIC] }, () =>
        portOf(silentServer),
      );
      const timeout = vi.spyOn(AbortSignal, "timeout");
      onTestFinished(() => {
        timeout.mockRestore();
      });
      const reasons = await Promise.all([
        refusal(createGuardedFetch({ lookup: () => undefined })(PUBLIC_URL)),
        refusal(handshake(PUBLIC_URL)),
        refusal(at("/stall-headers")),
        refusal(at("/stall-body")),
      ]);
      expect(timeout.mock.calls).toEqual([[5000], [5000], [5000], [5000]]);
      expect(reasons).toEqual(["timeout", "timeout", "timeout", "timeout"]);
      await closed;
    },
  );

  it("gives the deadline a caller names to that caller alone, up to 30 s", async () => {
    const reach = (timeoutMs: number) =>
      createGuardedFetch({
        lookup: lookupFrom({ "public.test": [PUBLIC] }),
        ca: certificate.cert,
        dial: () => ({ host: "127.0.0.1", port: originPort }),
        timeoutMs,
      });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => {
      timeout.mockRestore();
    });
    await reach(20_000)("https://public.test/");
    await at("/");
    await expect(
      reach(200)("https://public.test/stall-headers"),
    ).rejects.toMatchObject({
      reason: "timeout",
      message: "public.test took over 0.2 s",
    });
    expect(timeout.mock.calls).toEqual([[20_000], [5000], [200]]);
    for (const refused of [0, 30_001, 1.5])
      expect(() => createGuardedFetch({ timeoutMs: refused })).toThrow(
        RangeError,
      );
  });

  it("connects to the checked address itself, so no second lookup can rebind it", async () => {
    let lookups = 0;
    const pinned = createGuardedFetch({
      lookup: (_hostname, _options, callback) => {
        lookups += 1;
        callback(null, [{ address: PUBLIC, family: 4 }]);
      },
    });
    let given: unknown;
    vi.mocked(tls.connect).mockImplementationOnce((options: unknown) => {
      given = options;
      throw new Error("the test stops before any connection");
    });
    expect(await refusal(pinned(PUBLIC_URL))).toBe("network");
    expect(given).toMatchObject({ host: PUBLIC, port: 443 });
    expect(given).not.toHaveProperty("lookup");
    expect(lookups).toBe(1);
  });

  it("vets every new connection, so a rebinding answer cannot reach a private one", async () => {
    let lookups = 0;
    const rebinding = createGuardedFetch({
      lookup: (_hostname, _options, callback) => {
        lookups += 1;
        callback(null, [
          { address: lookups === 1 ? PUBLIC : "127.0.0.1", family: 4 },
        ]);
      },
      ca: certificate.cert,
      // Only the public answer goes to the origin; any other to the private server.
      dial: (vetted) => ({
        host: "127.0.0.1",
        port: vetted.address === PUBLIC ? originPort : privatePort,
      }),
    });
    const url = "https://rebind.test/close";
    expect(await (await rebinding(url)).text()).toBe("origin");
    // The origin closed the connection, so the next request opens a new one and is vetted again.
    expect(await refusal(rebinding(url))).toBe("address");
    expect(privatePaths).toEqual([]);
  });

  it("has no seam in the default fetcher: loopback is refused by literal and by name", async () => {
    expect(await refusal(guardedFetch("https://127.0.0.1/"))).toBe("address");
    expect(await refusal(guardedFetch("https://[::ffff:127.0.0.1]/"))).toBe(
      "address",
    );
    expect(await refusal(guardedFetch("https://localhost/"))).toBe("address");
    expect(await refusal(guardedFetch("https://foo.localhost/"))).toBe(
      "address",
    );
    expect(await refusal(guardedFetch("https://LOCALHOST./"))).toBe("address");
  });
});
