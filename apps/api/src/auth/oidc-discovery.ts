import { isDeepStrictEqual } from "node:util";
import { isLoopback } from "../config.js";

/** How long start-up waits for the issuer's discovery document and its keys. */
export const DISCOVERY_DEADLINE_MS = 10_000;
/** The most a discovery document or key set may be: no real one comes near. */
export const MAX_DOCUMENT_BYTES = 1024 * 1024;

type Options = {
  /** Plain http for a loopback host: only under development or test. */
  loopbackHttp: boolean;
  deadlineMs?: number;
  /** A test's stand-in for the runtime's fetch. */
  fetcher?: typeof fetch;
};

/** What the check saw, which the api then uses and Better Auth's copy must match. */
export type CheckedDiscovery = {
  /** As the document writes it, which Better Auth compares ID tokens' iss to. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  keys: unknown;
};

/**
 * Refuses to start unless the OIDC issuer answers as OIDC_ISSUER says it
 * will: its discovery document names exactly that issuer, and the endpoints
 * the api calls (authorization, token, keys) are https. Both documents are
 * read with a deadline and a size cap, and no redirect is followed. The
 * issuer is the operator's own choice, so these requests are not the guarded
 * fetcher's, which would refuse an identity provider inside the cluster
 * (docs/decisions/auth.md). semgrep's rule for fetch excludes this file.
 */
export async function checkOidcDiscovery(
  issuer: URL,
  { loopbackHttp, deadlineMs = DISCOVERY_DEADLINE_MS, fetcher }: Options,
): Promise<CheckedDiscovery> {
  const signal = AbortSignal.timeout(deadlineMs);
  const get = fetcher ?? ((url, init) => fetch(url, init));
  const refuse = (reason: string): never => {
    throw new Error(`OIDC_ISSUER ${issuer.href}: ${reason}`);
  };
  const getJson = async (url: string, what: string): Promise<unknown> => {
    const failed = () =>
      refuse(
        signal.aborted
          ? `${what} did not answer within ${String(deadlineMs)} ms`
          : `${what} could not be read`,
      );
    const response = await get(url, { signal, redirect: "error" }).catch(
      failed,
    );
    if (!response.ok)
      return refuse(`${what} answered ${String(response.status)}`);
    const text = await readCapped(response).catch(failed);
    if (text === undefined)
      return refuse(`${what} is over ${String(MAX_DOCUMENT_BYTES)} bytes`);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return refuse(`${what} is not JSON`);
    }
  };
  const httpsOnly = (value: unknown, name: string): string => {
    const url = typeof value === "string" ? URL.parse(value) : null;
    if (url === null) return refuse(`discovery has no ${name}`);
    const allowed =
      url.protocol === "https:" ||
      (url.protocol === "http:" && loopbackHttp && isLoopback(url));
    if (!allowed) refuse(`its ${name} is not https`);
    return url.href;
  };

  const document = await getJson(
    `${issuer.href.replace(/\/$/, "")}/.well-known/openid-configuration`,
    "discovery",
  );
  const found =
    typeof document === "object" && document !== null
      ? (document as Record<string, unknown>)
      : {};
  const named =
    typeof found.issuer === "string" ? URL.parse(found.issuer) : null;
  if (typeof found.issuer !== "string" || named?.href !== issuer.href)
    return refuse("discovery names another issuer than the one configured");
  const authorizationEndpoint = httpsOnly(
    found.authorization_endpoint,
    "authorization_endpoint",
  );
  const tokenEndpoint = httpsOnly(found.token_endpoint, "token_endpoint");
  const keys = await getJson(httpsOnly(found.jwks_uri, "jwks_uri"), "its keys");
  if (!hasKeys(keys)) refuse("its jwks_uri does not hold a key set");
  return {
    issuer: found.issuer,
    authorizationEndpoint,
    tokenEndpoint,
    keys,
  };
}

function hasKeys(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "keys" in value &&
    Array.isArray(value.keys)
  );
}

/**
 * A key set with its keys in a fixed order: an issuer may list them
 * differently on each request. Sorted by kid, keys without one by their JSON;
 * what each key holds is still compared whole.
 */
function byKid(set: unknown): unknown {
  if (!hasKeys(set)) return set;
  const keys = (set as { keys: Record<string, unknown>[] }).keys;
  const sortKey = (key: Record<string, unknown>) =>
    typeof key.kid === "string" ? key.kid : JSON.stringify(key);
  return {
    ...(set as object),
    keys: keys.toSorted((a, b) => sortKey(a).localeCompare(sortKey(b))),
  };
}

/** The body as text, or undefined once it passes the cap, which stops the read. */
async function readCapped(response: Response): Promise<string | undefined> {
  // The runtime's stream chunks are bytes; the DOM typings leave them untyped.
  const reader = response.body?.getReader() as
    ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type BuiltProvider = {
  id: string;
  issuer?: string | undefined;
  idToken?: object | undefined;
};

/**
 * Better Auth 1.7.12 verifies ID tokens only with the issuer and keys of its
 * own discovery, which it fetches with no deadline and with redirects. So the
 * authorization and token endpoints are handed to it (oidcProviderFor) and
 * its copy is held to the checked one here, before the api serves anything:
 * it builds the provider within the deadline, names the checked issuer, and
 * its keys, fetched now, are the checked key set. Otherwise start-up stops.
 */
export async function confirmBuiltProvider(
  context: Promise<{ socialProviders: readonly BuiltProvider[] }>,
  id: string,
  checked: CheckedDiscovery,
  deadlineMs = DISCOVERY_DEADLINE_MS,
): Promise<void> {
  const refuse = (reason: string): never => {
    throw new Error(`OIDC provider ${id}: ${reason}`);
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Better Auth's own discovery did not finish in time"));
    }, deadlineMs);
  });
  const built = await Promise.race([context, deadline]).finally(() => {
    clearTimeout(timer);
  });
  const provider = built.socialProviders.find((each) => each.id === id);
  if (provider === undefined)
    return refuse("Better Auth could not use its discovery");
  // The verifying variant of the provider's idToken, which is what ID tokens
  // are checked against; any other variant has no key set to compare.
  const idToken = provider.idToken as
    | {
        issuer?: unknown;
        jwks?: { reload?: () => Promise<void>; jwks?: () => unknown };
      }
    | undefined;
  if (provider.issuer !== checked.issuer || idToken?.issuer !== checked.issuer)
    return refuse("Better Auth's discovery names another issuer");
  const jwks = idToken.jwks;
  if (typeof jwks?.reload !== "function" || typeof jwks.jwks !== "function")
    return refuse("Better Auth has no key set to check");
  await jwks.reload().catch(() => refuse("its keys could not be fetched"));
  if (!isDeepStrictEqual(byKid(jwks.jwks()), byKid(checked.keys)))
    refuse("Better Auth's keys are not the ones checked");
}
