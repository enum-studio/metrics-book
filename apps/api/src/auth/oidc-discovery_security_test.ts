import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair } from "jose";
import pg from "pg";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import { CLIENT_ID, startOidcProvider } from "../../test/oidc-provider.js";
import { logger } from "../../test/log-sink.js";
import { createAuth } from "./auth.js";
import {
  checkOidcDiscovery,
  confirmBuiltProvider,
  DISCOVERY_DEADLINE_MS,
  MAX_DOCUMENT_BYTES,
} from "./oidc-discovery.js";

const idp = await startOidcProvider();
const servers: Server[] = [];
// Better Auth makes the CLI client as it starts (oauth.ts), so a real pool.
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await Promise.all([idp.close(), pool.end()]);
});

const ISSUER = new URL("https://idp.example.com");

/** A fetch that answers each URL with its JSON, or never answers for "hangs". */
function serving(documents: Record<string, unknown>): typeof fetch {
  return ((url: string, init?: RequestInit) => {
    const body = documents[url];
    if (body === undefined)
      return Promise.resolve(new Response("", { status: 404 }));
    if (body === "hangs")
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    expect(init?.redirect).toBe("error");
    return Promise.resolve(
      typeof body === "string" ? new Response(body) : Response.json(body),
    );
  }) as typeof fetch;
}

const DISCOVERY = `${ISSUER.href}.well-known/openid-configuration`;
const GOOD = {
  issuer: ISSUER.href,
  authorization_endpoint: "https://idp.example.com/authorize",
  token_endpoint: "https://idp.example.com/token",
  jwks_uri: "https://idp.example.com/jwks",
};
const KEYS = { keys: [] };
const start = (documents: Record<string, unknown>, deadlineMs?: number) =>
  checkOidcDiscovery(ISSUER, {
    loopbackHttp: false,
    deadlineMs,
    fetcher: serving(documents),
  });

describe("checking the OIDC issuer at start-up", () => {
  it("has a 10 s deadline", () => {
    expect(DISCOVERY_DEADLINE_MS).toBe(10_000);
  });

  it("accepts an issuer that names itself and serves https endpoints, and returns what it saw", async () => {
    await expect(
      start({ [DISCOVERY]: GOOD, [GOOD.jwks_uri]: KEYS }),
    ).resolves.toEqual({
      issuer: ISSUER.href,
      authorizationEndpoint: GOOD.authorization_endpoint,
      tokenEndpoint: GOOD.token_endpoint,
      keys: KEYS,
    });
  });

  it("refuses a discovery document that names another issuer", async () => {
    await expect(
      start({
        [DISCOVERY]: { ...GOOD, issuer: "https://other.example.com/" },
        [GOOD.jwks_uri]: KEYS,
      }),
    ).rejects.toThrow("names another issuer than the one configured");
  });

  it.each(["authorization_endpoint", "token_endpoint", "jwks_uri"])(
    "refuses an http %s",
    async (name) => {
      await expect(
        start({
          [DISCOVERY]: { ...GOOD, [name]: "http://idp.example.com/x" },
          "http://idp.example.com/x": KEYS,
          [GOOD.jwks_uri]: KEYS,
        }),
      ).rejects.toThrow(`its ${name} is not https`);
    },
  );

  it("refuses a discovery document without an endpoint", async () => {
    await expect(
      start({
        [DISCOVERY]: { ...GOOD, token_endpoint: undefined },
        [GOOD.jwks_uri]: KEYS,
      }),
    ).rejects.toThrow("discovery has no token_endpoint");
  });

  it("refuses an issuer whose keys are not a key set", async () => {
    await expect(
      start({ [DISCOVERY]: GOOD, [GOOD.jwks_uri]: { nothing: 1 } }),
    ).rejects.toThrow("does not hold a key set");
  });

  it("refuses a document over 1 MiB, however it is spread", async () => {
    expect(MAX_DOCUMENT_BYTES).toBe(1024 * 1024);
    const padding = "x".repeat(MAX_DOCUMENT_BYTES);
    await expect(
      start({
        [DISCOVERY]: JSON.stringify({ ...GOOD, padding }),
        [GOOD.jwks_uri]: KEYS,
      }),
    ).rejects.toThrow("discovery is over 1048576 bytes");
    await expect(
      start({
        [DISCOVERY]: GOOD,
        [GOOD.jwks_uri]: JSON.stringify({ keys: [], padding }),
      }),
    ).rejects.toThrow("its keys is over 1048576 bytes");
  });

  it("refuses to start when discovery hangs, within the deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => {
      timeout.mockRestore();
    });
    await expect(start({ [DISCOVERY]: "hangs" }, 200)).rejects.toThrow(
      "discovery did not answer within 200 ms",
    );
    expect(timeout).toHaveBeenCalledWith(200);
  });

  it("refuses to start when the keys hang, within the deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => {
      timeout.mockRestore();
    });
    await expect(
      start({ [DISCOVERY]: GOOD, [GOOD.jwks_uri]: "hangs" }, 200),
    ).rejects.toThrow("its keys did not answer within 200 ms");
    expect(timeout).toHaveBeenCalledWith(200);
  });

  it("refuses an issuer that answers an error", async () => {
    await expect(start({})).rejects.toThrow("discovery answered 404");
  });

  describe("on a loopback provider over http", () => {
    const options = { deadlineMs: 2_000 };

    it("starts under development or test", async () => {
      await expect(
        checkOidcDiscovery(idp.issuer, { ...options, loopbackHttp: true }),
      ).resolves.toMatchObject({
        authorizationEndpoint: `${idp.issuer.href}authorize`,
      });
    });

    it("refuses elsewhere, where its endpoints are plain http", async () => {
      await expect(
        checkOidcDiscovery(idp.issuer, { ...options, loopbackHttp: false }),
      ).rejects.toThrow("is not https");
    });
  });
});

type Second =
  | "same"
  | "other issuer"
  | "redirect"
  | "hang"
  | "other keys"
  | "keys reordered";

/**
 * An issuer whose first discovery request gets the honest document, which the
 * check reads, and whose later ones get what `second` says, which is what
 * Better Auth's own discovery meets.
 */
async function issuerThat(second: Second) {
  const other = await exportJWK((await generateKeyPair("RS256")).publicKey);
  const keysOf = async () =>
    Promise.all(
      ["a", "b"].map(async (kid) => ({
        ...(await exportJWK((await generateKeyPair("RS256")).publicKey)),
        kid,
      })),
    );
  const pair = await keysOf();
  let discoveries = 0;
  let keyRequests = 0;
  const server = createServer((request, response) => {
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const { pathname } = new URL(request.url ?? "/", base);
    const json = (body: object, status = 200) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(body));
    const document = (issuer: string) => ({
      issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      jwks_uri: `${base}/jwks`,
      id_token_signing_alg_values_supported: ["RS256"],
    });
    if (pathname === "/.well-known/openid-configuration") {
      discoveries += 1;
      if (
        discoveries === 1 ||
        second === "same" ||
        second === "other keys" ||
        second === "keys reordered"
      )
        return json(document(base));
      if (second === "hang") return;
      if (second === "redirect")
        return void response
          .writeHead(302, { location: `${base}/elsewhere` })
          .end();
      return json(document("https://evil.example"));
    }
    if (pathname === "/elsewhere")
      return json(document("https://evil.example"));
    if (pathname === "/jwks") {
      keyRequests += 1;
      if (second === "keys reordered")
        return json({ keys: keyRequests > 1 ? pair.toReversed() : pair });
      return json({
        keys:
          second === "other keys" && keyRequests > 1
            ? [{ ...other, kid: "k" }]
            : [],
      });
    }
    response.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return new URL(
    `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
  );
}

async function builtFor(second: Second, deadlineMs = 2_000) {
  const issuer = await issuerThat(second);
  const checked = await checkOidcDiscovery(issuer, { loopbackHttp: true });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: [],
    logger,
    access: accessWith(),
    providers: {
      oidc: {
        id: "acme",
        issuer,
        clientId: CLIENT_ID,
        clientSecret: "s",
        endpoints: {
          authorization: checked.authorizationEndpoint,
          token: checked.tokenEndpoint,
        },
      },
    },
  });
  return confirmBuiltProvider(auth.$context, "acme", checked, deadlineMs);
}

describe("holding Better Auth's own discovery to the one checked", () => {
  it("starts when its copy is the checked one", async () => {
    await expect(builtFor("same")).resolves.toBeUndefined();
  });

  it("refuses to start when its copy names another issuer", async () => {
    await expect(builtFor("other issuer")).rejects.toThrow(
      "Better Auth's discovery names another issuer",
    );
  });

  it("refuses to start when its copy was reached through a redirect to another document", async () => {
    await expect(builtFor("redirect")).rejects.toThrow(
      "Better Auth's discovery names another issuer",
    );
  });

  it("starts when the issuer lists the same keys in another order", async () => {
    await expect(builtFor("keys reordered")).resolves.toBeUndefined();
  });

  it("refuses to start when its keys are not the checked ones", async () => {
    await expect(builtFor("other keys")).rejects.toThrow(
      "Better Auth's keys are not the ones checked",
    );
  });

  it("refuses to start when its discovery hangs, within the deadline", async () => {
    const timeout = vi.spyOn(globalThis, "setTimeout");
    onTestFinished(() => {
      timeout.mockRestore();
    });
    await expect(builtFor("hang", 500)).rejects.toThrow(
      "Better Auth's own discovery did not finish in time",
    );
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), 500);
  });
});
