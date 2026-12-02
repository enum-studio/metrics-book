import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

/** What the ID token says about a person; iss, aud, iat, exp and nonce are added. */
export type Claims = {
  sub: string;
  email: string;
  email_verified: boolean;
} & Record<string, unknown>;

export const CLIENT_ID = "metrics-book-test";
export const CLIENT_SECRET = "a-client-secret-only-this-test-provider-knows";

/**
 * An OpenID provider on loopback, with keys of its own, that signs in
 * whomever the test names next without asking: GET /authorize redirects
 * straight back with a code, and POST /token answers it with an ID token.
 */
export async function startOidcProvider() {
  const signing = await generateKeyPair("RS256");
  const forger = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(signing.publicKey)),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  };
  const codes = new Map<string, { claims: Claims; nonce: string | null }>();
  let next: Claims | undefined;
  let forge = false;

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      answer(response, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        end_session_endpoint: `${issuer}/logout`,
        response_types_supported: ["code"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
      return;
    }
    if (url.pathname === "/jwks") {
      answer(response, { keys: [jwk] });
      return;
    }
    if (url.pathname === "/authorize" && next !== undefined) {
      const code = randomUUID();
      codes.set(code, { claims: next, nonce: url.searchParams.get("nonce") });
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      response.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === "/token" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => (body += String(chunk)));
      request.on("end", () => {
        const code = new URLSearchParams(body).get("code") ?? "";
        const grant = codes.get(code);
        codes.delete(code);
        if (grant === undefined) {
          answer(response, { error: "invalid_grant" }, 400);
          return;
        }
        const { claims, nonce } = grant;
        void new SignJWT({ ...claims, ...(nonce === null ? {} : { nonce }) })
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer(issuer)
          .setAudience(CLIENT_ID)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(forge ? forger.privateKey : signing.privateKey)
          .then((idToken) => {
            answer(response, {
              access_token: randomUUID(),
              refresh_token: randomUUID(),
              token_type: "Bearer",
              expires_in: 300,
              id_token: idToken,
            });
          });
      });
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("expected a TCP address");
  const issuer = `http://127.0.0.1:${String(address.port)}`;

  return {
    issuer: new URL(issuer),
    /** The person the next authorization signs in. */
    signsIn(claims: Claims) {
      next = claims;
    },
    /** From now on, ID tokens are signed with a key the provider's JWKS does not hold. */
    forgeTokens(on: boolean) {
      forge = on;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

function answer(response: ServerResponse, body: object, status = 200): void {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(body));
}
