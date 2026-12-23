/**
 * The names of the scopes, apart from oauth.ts, whose pages read them: the
 * approval pages' texts (grants.ts) are loaded by what oauth.ts loads.
 */

/** The scope that reaches data: a resource refuses a token without it. */
export const DATA_SCOPE = "metrics:read";
export const OPS_WRITE_SCOPE = "ops:write";
export const ACCESS_WRITE_SCOPE = "access:write";
/** Changes the limits of AI spend: a person's alone, like access:write. */
export const LIMITS_WRITE_SCOPE = "limits:write";
