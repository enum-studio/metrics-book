import { createHash } from "node:crypto";
import { Hono } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Pool } from "pg";
import type { Auth } from "../auth/auth.js";
import { clientAddress, failureBucket } from "../auth/client-address.js";
import { DOWNLOAD_PATH } from "../http/public-paths.js";
import { createRateLimiter } from "../services/rate-limit.js";
import type { QueryResultLinks } from "../services/query-result-links.js";
import { notFound, unavailable, type QueryService } from "../services/query.js";
import { answer } from "../admin/routes.js";
import { downloadResponse } from "./query-results.js";
import {
  authMessageRefusal,
  refusal,
  describe,
  emptyQuery,
  validate,
  type RestEnv,
} from "./validation.js";

export function downloadRoutes(
  pool: Pool,
  auth: Auth,
  links: QueryResultLinks,
  queries: QueryService,
) {
  const routes = new Hono<RestEnv>();
  const limiter = createRateLimiter(pool, { limit: 120, windowSeconds: 60 });
  routes.get(
    DOWNLOAD_PATH.slice("/api/v1".length),
    describe(
      "download_query_link",
      {
        summary: "Download a result as CSV through a link",
        description:
          "The token in the path is the credential; no other credential is read.",
      },
      z.string(),
    ),
    describeRoute({
      security: [],
      responses: {
        429: {
          description:
            "The client address or live token exceeded 120 downloads per minute, or CSV admission is busy. Retry-After gives the delay in seconds.",
          content: {
            "application/json": {
              schema: resolver(z.union([refusal, authMessageRefusal])),
            },
          },
          headers: {
            "Retry-After": {
              description: "Seconds until another attempt.",
              schema: { type: "integer" },
            },
          },
        },
        200: {
          description: "The stored result as CSV.",
          content: { "text/csv": { schema: { type: "string" } } },
        },
      },
    }),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const token = (c.req.param("download_token") ?? "").slice(0, -4);
        const address = clientAddress(c, (await auth.$context).options);
        const take = async (bucket: string) => {
          const taken = await limiter
            .take({
              kind: "service_account",
              id: bucket,
              roles: [],
              attributes: {},
              via: "download_link",
              client_id: null,
            })
            .catch((cause: unknown) => {
              throw unavailable(cause);
            });
          if (taken.allowed) return null;
          c.header("Retry-After", String(taken.retryAfter));
          return c.json(
            {
              error: "rate_limited",
              message:
                "Too many downloads in a minute. Retry after the indicated delay.",
            },
            429,
          );
        };
        const bucket = failureBucket(address);
        const demo = auth.anonymous === null ? null : auth.anonymousLimits;
        demo?.checkFailures(bucket);
        if (demo !== null && !/^mb_dl_[A-Za-z0-9_-]{43}$/.test(token)) {
          demo.failed(bucket);
          throw notFound("not_found");
        }
        // A delegated home prefix must not create a counter for each of its /64s.
        const addressBucket = bucket.endsWith("/64")
          ? `${bucket.split(":").slice(0, 3).join(":")}::/48`
          : bucket;
        const refusedAddress =
          demo === null
            ? await take(`download_address:${addressBucket}`)
            : null;
        if (refusedAddress) return refusedAddress;
        const lookup = async () => {
          try {
            return await links.resolve(token, address);
          } catch (cause) {
            demo?.failed(bucket);
            throw unavailable(cause);
          }
        };
        const found =
          demo === null
            ? await lookup()
            : await demo.run(bucket, false, c.req.raw.signal, lookup);
        if (!found) {
          demo?.failed(bucket);
          throw notFound("not_found");
        }
        const refusedToken = await take(
          `download_token:${createHash("sha256").update(token).digest("hex")}`,
        );
        if (refusedToken) return refusedToken;
        return downloadResponse(
          c,
          queries,
          found.principal,
          found.resultId,
          async () => (await lookup())?.principal,
        );
      }),
  );
  return routes;
}
