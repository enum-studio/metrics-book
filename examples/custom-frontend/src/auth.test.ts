import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A stand-in for the stack's OAuth endpoints, at the default address in
// config.ts. It records every form the app posts.
const issuer = "http://localhost:8787/api/auth";
const metadata = {
  issuer,
  authorization_endpoint: `${issuer}/oauth2/authorize`,
  token_endpoint: `${issuer}/oauth2/token`,
  revocation_endpoint: `${issuer}/oauth2/revoke`,
  authorization_response_iss_parameter_supported: true,
};
let posted: URLSearchParams[] = [];
// Whether the sign-in grants a refresh token, as it does with offline_access.
let offline = true;
// How the stack answers a revocation, and every answer it gave.
let revoke: () => Response = () =>
  new Response("", { headers: { "cache-control": "no-store" } });
let revocations: Response[] = [];

async function stack(url: string, init?: RequestInit): Promise<Response> {
  if (
    url ===
    "http://localhost:8787/.well-known/oauth-authorization-server/api/auth"
  )
    return Response.json(metadata);
  const form = new URLSearchParams(String(init?.body));
  posted.push(form);
  if (url === metadata.revocation_endpoint) {
    const answer = revoke();
    revocations.push(answer);
    return answer;
  }
  if (form.get("grant_type") === "authorization_code")
    // Under a minute left, so the next accessToken() refreshes.
    return Response.json({
      access_token: "access-1",
      token_type: "Bearer",
      expires_in: 30,
      ...(offline && { refresh_token: "refresh-1" }),
    });
  // Answer the refresh a moment later, so parallel callers overlap.
  await new Promise((resolve) => setTimeout(resolve, 10));
  return Response.json({
    access_token: "access-2",
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: "refresh-2",
  });
}

async function signedInAuth() {
  const values = new Map([
    ["code_verifier", "verifier-from-sign-in"],
    ["state", "state-from-sign-in"],
  ]);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  });
  const auth = await import("./auth.ts");
  const callback = new URL("http://localhost:5173/callback");
  callback.search = new URLSearchParams({
    code: "code-1",
    state: "state-from-sign-in",
    iss: issuer,
  }).toString();
  await auth.finishSignIn(callback);
  return auth;
}

describe("the example's sign-in", () => {
  beforeEach(() => {
    posted = [];
    offline = true;
    revoke = () =>
      new Response("", { headers: { "cache-control": "no-store" } });
    revocations = [];
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(stack));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exchanges the code with its PKCE verifier for the /api/v1 resource", async () => {
    const auth = await signedInAuth();

    expect(auth.signedIn()).toBe(true);
    expect(Object.fromEntries(posted[0] ?? [])).toMatchObject({
      grant_type: "authorization_code",
      client_id: "app:custom_frontend",
      code: "code-1",
      code_verifier: "verifier-from-sign-in",
      redirect_uri: "http://localhost:5173/callback",
      resource: "http://localhost:8787/api/v1",
    });
  });

  it("refreshes once for parallel calls and uses the new refresh token", async () => {
    const auth = await signedInAuth();

    const answers = await Promise.all([
      auth.accessToken(),
      auth.accessToken(),
      auth.accessToken(),
    ]);

    expect(answers).toEqual(["access-2", "access-2", "access-2"]);
    const refreshes = posted.filter(
      (form) => form.get("grant_type") === "refresh_token",
    );
    expect(refreshes.map((form) => form.get("refresh_token"))).toEqual([
      "refresh-1",
    ]);
    expect(refreshes[0]?.get("resource")).toBe("http://localhost:8787/api/v1");
    expect(await auth.accessToken()).toBe("access-2");
  });

  it("signs out by revoking the newest refresh token and forgetting both", async () => {
    const auth = await signedInAuth();
    await auth.accessToken();

    await auth.signOut();

    expect(auth.signedIn()).toBe(false);
    expect(Object.fromEntries(posted.at(-1) ?? [])).toMatchObject({
      client_id: "app:custom_frontend",
      token: "refresh-2",
      token_type_hint: "refresh_token",
    });
    await expect(auth.accessToken()).rejects.toThrow("Sign in first.");
  });

  it("clears the address after a refused sign-in too, and passes the refusal on", async () => {
    const replaced: string[] = [];

    await expect(
      refusedWith({ error: "access_denied" }, replaced),
    ).rejects.toThrow(
      "You chose not to connect this app to Metrics Book. Sign in again to connect it.",
    );

    expect(replaced).toEqual(["/"]);
  });

  it("says why any other refusal stopped the sign-in, in the stack's words when it sent some", async () => {
    await expect(
      refusedWith({
        error: "invalid_scope",
        error_description: "ops:write is available only through the CLI.",
      }),
    ).rejects.toThrow(
      /^Sign-in did not finish: ops:write is available only through the CLI\.$/,
    );
    await expect(refusedWith({ error: "server_error" })).rejects.toThrow(
      /^Sign-in did not finish: server_error\.$/,
    );
  });

  it("reads the revocation's answer to its end before saying the sign-out is done", async () => {
    const auth = await signedInAuth();

    await auth.signOut();

    expect(revocations).toHaveLength(1);
    expect(revocations[0]?.bodyUsed).toBe(true);
  });

  it("reports a revocation the stack refused, and stays signed out", async () => {
    const auth = await signedInAuth();
    revoke = () =>
      Response.json(
        {
          error: "invalid_request",
          error_description: "token is required, once.",
        },
        { status: 400 },
      );

    await expect(auth.signOut()).rejects.toThrow(
      /^Signed out of this app, but Metrics Book did not end its access: token is required, once\.$/,
    );
    expect(auth.signedIn()).toBe(false);
  });

  it("reports a revocation that never reached the stack", async () => {
    const auth = await signedInAuth();
    revoke = () => {
      throw new TypeError("Failed to fetch");
    };

    await expect(auth.signOut()).rejects.toThrow(
      /^Signed out of this app, but Metrics Book did not end its access: Failed to fetch\.$/,
    );
    expect(auth.signedIn()).toBe(false);
  });

  it("signs out by revoking the access token when the grant has no refresh token", async () => {
    offline = false;
    const auth = await signedInAuth();

    await auth.signOut();

    expect(auth.signedIn()).toBe(false);
    expect(Object.fromEntries(posted.at(-1) ?? [])).toMatchObject({
      client_id: "app:custom_frontend",
      token: "access-1",
      token_type_hint: "access_token",
    });
  });
});

/** The callback of a sign-in the stack refused with these fields. */
async function refusedWith(
  fields: Record<string, string>,
  replaced: string[] = [],
) {
  const values = new Map([
    ["code_verifier", "verifier-from-sign-in"],
    ["state", "state-from-sign-in"],
  ]);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  });
  const auth = await import("./auth.ts");
  const callback = new URL("http://localhost:5173/callback");
  callback.search = new URLSearchParams({
    ...fields,
    state: "state-from-sign-in",
    iss: issuer,
  }).toString();
  try {
    await auth.finishSignInHere({
      location: { href: callback.href },
      history: { replaceState: (_data, _unused, url) => replaced.push(url) },
    });
  } finally {
    expect(auth.signedIn()).toBe(false);
  }
}
