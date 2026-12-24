import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";

/** What a policy names to let a person use Ask AI. */
export const ASK_RESOURCE = {
  kind: "ask_in_search",
  id: "ask_in_search",
} as const;

/**
 * Whether this is a person's own browser session that a policy lets use Ask
 * AI. An admin viewing as someone else, the export renderer and every token
 * are refused before any policy is asked.
 */
export async function allowedToAsk(
  authorizer: Authorizer,
  principal: Principal,
): Promise<boolean> {
  if (
    principal.kind !== "person" ||
    principal.via !== "browser" ||
    principal.impersonation !== undefined ||
    principal.page_export !== undefined
  )
    return false;
  const [allowed] = await authorizer.authorize(principal, "use", [
    { ...ASK_RESOURCE, attr: {} },
  ]);
  return allowed === true;
}
