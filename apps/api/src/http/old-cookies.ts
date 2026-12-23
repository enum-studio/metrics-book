import type { MiddlewareHandler } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import { OLD_COOKIE_PREFIX } from "../auth/auth.js";

/**
 * The cookies of a sign-in from before `__Host-` (auth/auth.ts): the session,
 * and an admin's own session while viewing as someone. Each holds a session
 * token, and nothing reads them any more.
 */
const OLD_SESSION_COOKIES = ["session_token", "admin_session"].map(
  (name) => `${OLD_COOKIE_PREFIX}${name}`,
);

/**
 * Clears an old session cookie from the browser that still sends one. It signs
 * nobody in either way: no code asks for a cookie of that name. Not on an
 * answer that a shared cache may keep.
 */
export function clearOldCookies(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const sent = OLD_SESSION_COOKIES.filter(
      (name) => getCookie(c, name) !== undefined,
    );
    if (
      sent.length === 0 ||
      c.res.headers.get("cache-control")?.includes("public") === true
    )
      return;
    for (const name of sent)
      deleteCookie(c, name, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      });
  };
}
