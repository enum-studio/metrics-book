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

async function stack(url: string, init?: RequestInit): Promise<Response> {
  if (
    url ===
    "http://localhost:8787/.well-known/oauth-authorization-server/api/auth"
  )
    return Response.json(metadata);
  const form = new URLSearchParams(String(init?.body));
  posted.push(form);
  if (url === metadata.revocation_endpoint) return new Response(null);
  if (form.get("grant_type") === "authorization_code")
    // Under a minute left, so the next accessToken() refreshes.
    return Response.json({
      access_token: "access-1",
      token_type: "Bearer",
      expires_in: 30,
      refresh_token: "refresh-1",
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
});
