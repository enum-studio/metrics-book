import * as oauth from "oauth4webapi";
import { CLIENT_ID, REDIRECT_URI, SCOPES, STACK } from "./config.ts";

// Metrics Book's issuer is its auth path. With the "oauth2" algorithm,
// discovery reads the RFC 8414 metadata the stack serves at
// /.well-known/oauth-authorization-server/api/auth.
const issuer = new URL("/api/auth", STACK);

// Every token is for /api/v1 alone, so the sign-in, the code exchange and
// each refresh name that resource.
const resource = new URL("/api/v1", STACK).href;

// A public client: no secret, PKCE proves the code is ours.
const client: oauth.Client = { client_id: CLIENT_ID };
const clientAuth = oauth.None();

// oauth4webapi refuses plain http. A local stack (`mb dev up`) is http on
// localhost, which the stack itself allows only while it is served over http.
const http = {
  [oauth.allowInsecureRequests]: ["localhost", "127.0.0.1", "[::1]"].includes(
    STACK.hostname,
  ),
};

let server: Promise<oauth.AuthorizationServer> | undefined;

/** The stack's endpoints, asked for once per page load. */
function authorizationServer(): Promise<oauth.AuthorizationServer> {
  server ??= oauth
    .discoveryRequest(issuer, { algorithm: "oauth2", ...http })
    .then((response) => oauth.processDiscoveryResponse(issuer, response));
  return server;
}

// Tokens live in this module's memory only. A refresh token in localStorage
// or sessionStorage is readable by any script the page runs, for the 30 days
// the grant lasts. The cost: a reload starts signed out, and "Sign in" goes
// through the stack's pages again. To keep people signed in across reloads,
// hold the refresh token on a server of your own instead.
let tokens: { access: string; refresh?: string; expiresAt: number } | undefined;
let refreshing: Promise<string> | undefined;

function keep(answer: oauth.TokenEndpointResponse): string {
  tokens = {
    access: answer.access_token,
    // Each refresh returns a new refresh token and the old one stops working.
    refresh: answer.refresh_token,
    expiresAt: Date.now() + (answer.expires_in ?? 0) * 1000,
  };
  return tokens.access;
}

export function signedIn(): boolean {
  return tokens !== undefined;
}

/** Sends the browser to the stack's sign-in and consent pages. */
export async function signIn(): Promise<void> {
  const as = await authorizationServer();
  if (as.authorization_endpoint === undefined)
    throw new Error("The stack's metadata names no authorization endpoint.");
  const verifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  // The redirect leaves this page, so these two must outlive it. Both are
  // single use and worth nothing without the code the stack sends back.
  sessionStorage.setItem("code_verifier", verifier);
  sessionStorage.setItem("state", state);
  const url = new URL(as.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    resource,
    code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
  }).toString();
  window.location.assign(url);
}

/** Turns the code on the redirect URI into tokens. */
export async function finishSignIn(callback: URL): Promise<void> {
  const verifier = sessionStorage.getItem("code_verifier");
  const state = sessionStorage.getItem("state");
  sessionStorage.removeItem("code_verifier");
  sessionStorage.removeItem("state");
  if (verifier === null || state === null)
    throw new Error("No sign-in was started in this tab. Sign in again.");
  const as = await authorizationServer();
  // Checks state and the issuer the stack adds (RFC 9207), and throws the
  // error the stack sent back, such as access_denied, in a sentence.
  let parameters: URLSearchParams;
  try {
    parameters = oauth.validateAuthResponse(as, client, callback, state);
  } catch (error) {
    if (error instanceof oauth.AuthorizationResponseError)
      throw new Error(refusalSentence(error), { cause: error });
    throw error;
  }
  const response = await oauth.authorizationCodeGrantRequest(
    as,
    client,
    clientAuth,
    parameters,
    REDIRECT_URI,
    verifier,
    { additionalParameters: { resource }, ...http },
  );
  keep(await oauth.processAuthorizationCodeResponse(as, client, response));
}

/** What a person reads when the stack sent the sign-in back with an error. */
function refusalSentence(refused: oauth.AuthorizationResponseError): string {
  // Deny on the consent page.
  if (refused.error === "access_denied")
    return "You chose not to connect this app to Metrics Book. Sign in again to connect it.";
  return `Sign-in did not finish: ${ended(refused.error_description ?? refused.error)}`;
}

/** The text with a full stop, unless it already ends a sentence. */
function ended(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * Finishes the sign-in on the redirect URI, then takes the code, the state or
 * the error the stack sent out of the address bar and the history, whether
 * the sign-in worked or not: a reload must not send a used code again, and a
 * refusal such as access_denied must not stay in the address.
 */
export async function finishSignInHere(page: {
  location: { href: string };
  history: { replaceState(data: unknown, unused: string, url: string): void };
}): Promise<void> {
  try {
    await finishSignIn(new URL(page.location.href));
  } finally {
    page.history.replaceState(null, "", "/");
  }
}

/**
 * The current access token, refreshed first when it has under a minute left.
 * createApi awaits it before every request.
 */
export async function accessToken(): Promise<string> {
  if (tokens === undefined) throw new Error("Sign in first.");
  if (Date.now() < tokens.expiresAt - 60_000) return tokens.access;
  // One refresh at a time. A refresh token works once: a second refresh in
  // parallel would send the token the first one just replaced, the stack
  // would refuse it, and the person would be signed out.
  refreshing ??= refresh(tokens.refresh).finally(() => {
    refreshing = undefined;
  });
  return refreshing;
}

async function refresh(refreshToken: string | undefined): Promise<string> {
  if (refreshToken === undefined)
    throw new Error("The app has no refresh token. Sign in again.");
  const as = await authorizationServer();
  try {
    const response = await oauth.refreshTokenGrantRequest(
      as,
      client,
      clientAuth,
      refreshToken,
      { additionalParameters: { resource }, ...http },
    );
    return keep(await oauth.processRefreshTokenResponse(as, client, response));
  } catch (error) {
    // The grant ended: the person or an admin ended the connection, or the
    // 30 days are up. Drop what is left so the page shows "Sign in".
    tokens = undefined;
    throw error;
  }
}

/** Ends the app's grant at the stack and forgets both tokens. */
export async function signOut(): Promise<void> {
  // A refresh in flight would replace the refresh token: revoke the newest.
  await Promise.allSettled([refreshing]);
  const ending = tokens;
  tokens = undefined;
  if (ending === undefined) return;
  const as = await authorizationServer();
  // RFC 7009. Either token ends the whole grant at the stack, so the other
  // stops working too. Without offline_access there is no refresh token: the
  // access token is the one to send then.
  const [token, hint] =
    ending.refresh === undefined
      ? [ending.access, "access_token"]
      : [ending.refresh, "refresh_token"];
  try {
    const response = await oauth.revocationRequest(
      as,
      client,
      clientAuth,
      token,
      { additionalParameters: { token_type_hint: hint }, ...http },
    );
    await oauth.processRevocationResponse(response);
    // oauth4webapi reads no body from a 200. Read it to its end, so the
    // request finishes here: a body left unread is dropped later, and the
    // browser then shows the revocation as aborted.
    await response.arrayBuffer();
  } catch (error) {
    // The tokens are gone from this page either way. Say whether the stack
    // ended the grant, so the person can end it there if it did not.
    throw new Error(
      `Signed out of this app, but Metrics Book did not end its access: ${ended(revocationProblem(error))}`,
      { cause: error },
    );
  }
}

/** Why a revocation failed: the stack's own words, else its error code. */
function revocationProblem(error: unknown): string {
  if (error instanceof oauth.ResponseBodyError)
    return error.error_description ?? error.error;
  return error instanceof Error ? error.message : String(error);
}
