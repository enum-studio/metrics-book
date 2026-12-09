/**
 * What may be reached without a credential. Everything else is behind the
 * gate (gate.ts).
 *
 * The list runs this way round on purpose. A list of protected paths protects
 * a new route only if its author remembers to add it; a list of public paths
 * makes a new route protected by default, and a forgotten public one merely
 * loud.
 *
 * public-paths_security_test.ts walks the app's route table and fails if this list and
 * the routes disagree, in either direction.
 */
import { BRAND_PATHS, ROOT_ICON_PATHS } from "../brand/paths.js";

/**
 * RFC 8414's place for an issuer that has a path: the well-known name, then the
 * issuer's path. Better Auth answers it (its issuer is its base URL); the
 * other well-known routes it answers sit under its own prefix, which is public
 * below.
 */
export const AUTHORIZATION_SERVER_METADATA_PATH =
  "/.well-known/oauth-authorization-server/api/auth";

/** Where the MCP connector is mounted, and so what its tokens are for. */
export const MCP_PATH = "/api/mcp";

/**
 * RFC 9728's name for a protected resource's metadata; the resource's own path
 * follows it. The bare name is not served: its `resource` would have to be
 * the origin (RFC 9728 3.3), which is not a resource here.
 */
export const WELL_KNOWN_PROTECTED_RESOURCE =
  "/.well-known/oauth-protected-resource";

export const DOWNLOAD_PATH =
  "/api/v1/downloads/:download_token{[^\\x2f]+\\.csv}";

export const PUBLIC_PATHS: readonly string[] = [
  "/health",
  "/docs",
  // A hosted MCP client holds no API credential; this route checks its own token.
  DOWNLOAD_PATH,
  // The renderer exchanges its own single-use credential, never a user session.
  "/api/v1/page-export-render/exchange",
  AUTHORIZATION_SERVER_METADATA_PATH,
  // Which authorization server a client asks for a token (RFC 9728). A client
  // reads it before it has any credential.
  `${WELL_KNOWN_PROTECTED_RESOURCE}${MCP_PATH}`,
  // The sign-in page and its form, which a person reaches before they have a
  // session; the form only asks Better Auth for a provider's sign-in page.
  "/sign-in",
  // Where an admin's one-time set-password link lands: the person has no
  // session yet. Its handlers answer 404 unless stack.yml declares password,
  // and the link's token is the credential each one checks.
  "/set-password",
  // The CLI's code page. Its own handler reads the session first and sends a
  // person without one to /sign-in, which brings them back here bare.
  "/device",
  // The brand's files, each named exactly (brand/paths.ts), so a file planted
  // next to them is not public. The sign-in page shows them before a session.
  ...BRAND_PATHS,
  // The same favicons at the root, for a client that knows only the domain.
  ...ROOT_ICON_PATHS,
];

/**
 * Two public prefixes: Better Auth checks its own credentials under /api/auth/.
 * Under /docs/, only a fixed list of static files read at startup is served.
 * The test fails if any other handler sits under either prefix.
 */
export const PUBLIC_PREFIXES: readonly string[] = ["/api/auth/", "/docs/"];

const PUBLIC = new Set(PUBLIC_PATHS);

/**
 * An exact match on the path Hono routes by, or a path under a public prefix.
 * `fontPaths` are the font files the brand named at start (publicFontPaths in
 * brand/routes.ts), each exact like the list above.
 * No trailing slash is forgiven: Hono routes strictly, so /health/ is not the
 * health route, and the gate answering 401 for it is the safe way to
 * disagree. The prefix keeps its slash, so /api/authority is not under it.
 */
export function isPublic(
  path: string,
  fontPaths: ReadonlySet<string> = new Set(),
): boolean {
  return (
    PUBLIC.has(path) ||
    fontPaths.has(path) ||
    /^\/api\/v1\/downloads\/[^/]+\.csv$/.test(path) ||
    PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}
