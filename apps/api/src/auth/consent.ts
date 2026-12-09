import { isCimdClientIdUrlCandidate } from "@better-auth/cimd";
import { isAPIError } from "better-auth/api";
import type { Auth } from "./auth.js";
import type { ConsentRequest } from "./consent-page.js";
import { appOfClient } from "./client-ids.js";

/**
 * What the consent page shows, read from the provider's signed query and the
 * client's record; null when the query is not one the provider signed (or has
 * run out), or names a client that is gone. The provider checks the signature
 * in the same call that reads the client, and the signature covers every
 * parameter in the query, so nothing shown can have been altered or added.
 */
export async function readConsentRequest(
  auth: Auth,
  person: { name: string; email: string },
  oauthQuery: string,
): Promise<ConsentRequest | null> {
  const query = new URLSearchParams(oauthQuery);
  const clientId = query.get("client_id");
  const redirectUri = query.get("redirect_uri");
  if (clientId === null || redirectUri === null) return null;
  try {
    const client = await auth.api.getOAuthClientPublicPrelogin({
      body: { client_id: clientId, oauth_query: oauthQuery },
    });
    return {
      person,
      client: {
        id: clientId,
        name: client.client_name ?? null,
        registeredBy:
          appOfClient(clientId) !== null
            ? "declared"
            : isCimdClientIdUrlCandidate(clientId)
              ? "metadata"
              : "self",
      },
      redirectUri,
      scopes: (query.get("scope") ?? "").split(" ").filter((s) => s !== ""),
      resources: query.getAll("resource"),
      oauthQuery,
    };
  } catch (error) {
    if (isAPIError(error)) return null;
    throw error;
  }
}
