import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import type { AppEnv } from "../app.js";
import type { Logger } from "../log.js";
import { refusalFields } from "./refusal-log.js";

const AUTH_ROUTES = [
  "/api/auth/dev/sign-in",
  "/api/auth/sign-in/social",
  "/api/auth/callback/*",
  "/api/auth/oauth2/token",
  "/api/auth/device/code",
  "/sign-in",
  "/device",
] as const;
export type ResponseObserver = (
  request: Request,
  response: Response,
) => Promise<void>;

/** Only this fixed vocabulary survives observation; client paths are never retained. */
export function createAuthFailureObserver() {
  const counts = AUTH_ROUTES.map(() => 0);
  const observe: ResponseObserver = async (request, response) => {
    const path = new URL(request.url).pathname;
    const route = /^\/api\/auth\/callback\/[^/]+$/.test(path)
      ? "/api/auth/callback/*"
      : path;
    const index = AUTH_ROUTES.findIndex((allowed) => allowed === route);
    if (index < 0 || response.status === 404) return;
    const methods =
      route === "/api/auth/callback/*" ||
      route === "/sign-in" ||
      route === "/device"
        ? ["GET", "POST"]
        : ["POST"];
    if (!methods.includes(request.method)) return;
    const location = response.headers.get("location");
    const callbackError =
      route === "/api/auth/callback/*" &&
      response.status >= 300 &&
      response.status < 400 &&
      location !== null &&
      new URL(location, request.url).pathname === "/api/auth/error";
    if (response.status < 400 && !callbackError) return;
    if (
      route === "/api/auth/oauth2/token" &&
      response.headers.get("content-type")?.includes("application/json")
    ) {
      const answer: unknown = await response.clone().json();
      if (
        typeof answer === "object" &&
        answer !== null &&
        "error" in answer &&
        (answer.error === "authorization_pending" ||
          answer.error === "slow_down")
      )
        return;
    }
    counts[index] = (counts[index] ?? 0) + 1;
  };
  return {
    observe,
    snapshot: () =>
      AUTH_ROUTES.map((route, index) => ({ route, count: counts[index] ?? 0 })),
  };
}

/**
 * One line per request, written after the response is made. It names the
 * route pattern the request matched ("/api/auth/*", or "/*" where no route
 * did), never the path as sent, which can carry a token or anything else a
 * client chose, and never a header, cookie or body. The request id is the
 * api's own, never one a client sent, and goes back in X-Request-Id so a
 * caller can quote it.
 */
export function requestLog(
  logger: Logger,
  observe?: ResponseObserver,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const started = performance.now();
    const requestId = randomUUID();
    c.set("requestId", requestId);
    c.set("arrivedAt", new Date());
    c.header("X-Request-Id", requestId);
    await next();
    c.header("X-Request-Id", requestId);
    await observe?.(c.req.raw, c.res);
    // The api's own failure, explained under both request ids: this one, and
    // the audit row's (refusal-log.ts names what is never logged).
    const refusal = c.get("refusal");
    if (refusal !== undefined)
      logger.warn("refused", {
        request_id: requestId,
        ...refusalFields(refusal),
      });
    logger.info("request", {
      method: c.req.method,
      // Redact this namespace even when a limit refuses it before routing.
      route: c.req.path.startsWith("/api/v1/downloads/")
        ? "/api/v1/downloads/[link].csv"
        : routePath(c, -1),
      status: c.res.status,
      duration_ms: Math.round(performance.now() - started),
      request_id: requestId,
    });
  };
}
