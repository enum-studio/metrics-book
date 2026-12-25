import { z } from "zod";
import { DEFAULT_PAGE, MAX_PAGE } from "../services/audit-read.js";

// The service accepts minute precision as well as seconds, with an explicit zone.
const auditTime = `${z.regexes.date.source.slice(0, -1)}T${z.regexes.time({}).source.slice(1, -1)}(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)(?![\\s\\S])`;
export const auditParameters = [
  ...["principal", "decision", "dataset", "status", "via"].map((name) => ({
    name,
    in: "query" as const,
    schema: {
      type: "string" as const,
      ...(name === "decision" && { enum: ["allow", "deny"] }),
    },
  })),
  ...["from", "to"].map((name) => ({
    name,
    in: "query" as const,
    description: `${name === "from" ? "Inclusive" : "Exclusive"} ISO time with timezone.`,
    schema: { type: "string" as const, pattern: auditTime },
  })),
  {
    name: "cursor",
    in: "query" as const,
    description: "Pass next_cursor from the previous page unchanged.",
    schema: { type: "string" as const },
  },
  {
    name: "limit",
    in: "query" as const,
    schema: {
      type: "integer" as const,
      minimum: 1,
      maximum: MAX_PAGE,
      default: DEFAULT_PAGE,
    },
  },
];

export const auditPage = z
  .strictObject({
    events: z.array(
      z.strictObject({
        id: z.string(),
        at: z.string(),
        principal_kind: z.enum(["person", "service_account", "channel"]),
        principal_id: z.string(),
        principal_label: z.string(),
        via: z.enum([
          "browser",
          "mcp",
          "api",
          "cli",
          "download_link",
          "web",
          "alert_check",
          "alert_test",
        ]),
        client_id: z.string().nullable(),
        session_id: z.string().nullable(),
        request_id: z.string(),
        action: z.string(),
        resource_kind: z.string(),
        resource_id: z.string(),
        decision: z.enum(["allow", "deny"]),
        reason: z.string().nullable(),
        actor_person_id: z.string().nullable(),
        preview_actor_id: z.string().nullable(),
        actor_session_id: z.string().nullable(),
        impersonation_id: z.string().nullable(),
        /** Set on a read the browser made ahead of a click. */
        prefetch_id: z.string().nullable(),
        before: z.record(z.string(), z.unknown()).nullable(),
        after: z.record(z.string(), z.unknown()).nullable(),
        dataset: z.string().nullable(),
        metrics: z.array(z.string()).nullable(),
        rows: z.number().int().nullable(),
        bytes: z.string().nullable(),
        duration_ms: z.number().int().nullable(),
        status: z.string().nullable(),
        error: z.string().nullable(),
      }),
    ),
    next_cursor: z.string().nullable(),
  })
  .meta({ id: "AuditPage" });

export const addedKey = z
  .strictObject({
    kid: z.string(),
    alg: z.string(),
    created_at: z.string(),
    expires_at: z.string(),
  })
  .meta({ id: "AddedKey" });

export const revokedKey = z
  .strictObject({
    kid: z.string(),
    revoked_at: z.string(),
  })
  .meta({ id: "RevokedKey" });

export const createdApiKey = z
  .strictObject({
    id: z.string(),
    key: z
      .string()
      .describe(
        "Sensitive credential returned only once. Save privately without echoing it.",
      ),
    expires_at: z.string(),
    account: z.string(),
  })
  .meta({ id: "CreatedApiKey" });

export const revokedApiKey = z
  .strictObject({
    id: z.string(),
    account: z.string(),
    revoked_at: z.string(),
  })
  .meta({ id: "RevokedApiKey" });

const connectionKind = z.enum(["oauth_client", "cli"]);
export const connectionList = z
  .strictObject({
    connections: z.array(
      z.strictObject({
        id: z.string(),
        kind: connectionKind,
        person: z.strictObject({ id: z.string(), email: z.string() }),
        client: z.strictObject({ id: z.string(), name: z.string().nullable() }),
        scopes: z.array(z.string()),
        created_at: z.string(),
        last_used_at: z.string(),
        expires_at: z.string().nullable(),
        revoke: z.string(),
        /**
         * What an assistant may do in each app, service or our records (`@records`).
         * Absent where the connection may have none: it did not ask for `apps:use`.
         * Under /admin, only what is switched on.
         */
        apps: z
          .array(
            z.strictObject({
              name: z.string(),
              label: z.string(),
              /** Whether anything in it asks for a change, so that `ask` may be chosen. */
              asks: z.boolean(),
              /** It is a service outside, and Look sends it what the assistant types. */
              sends_out: z.literal(true).optional(),
              level: z.enum(["off", "look", "ask"]),
            }),
          )
          .optional(),
        /**
         * The last three things it did, newest first, in the project's own words: what it
         * read (metrics, a page, an app), an alert it made or removed, a question it
         * asked, a change it asked for and how that stands. An app or a page is named if you may use it now. Only under /me.
         */
        recent: z
          .array(
            z.strictObject({
              what: z.string(),
              where: z.string().nullable(),
              outcome: z.enum(["ok", "refused", "failed"]),
              at: z.string(),
              request: z
                .strictObject({
                  id: z.string(),
                  state: z.enum([
                    "waiting",
                    "approved",
                    "declined",
                    "expired",
                    "gone",
                  ]),
                })
                .optional(),
            }),
          )
          .optional(),
      }),
    ),
    service_account_credentials: z.array(
      z.strictObject({
        kind: z.enum(["key_pair", "api_key"]),
        account: z.string(),
        id: z.string(),
        created_at: z.string(),
        last_used_at: z.string().nullable(),
        expires_at: z.string().nullable(),
        revoke: z.string(),
      }),
    ),
    truncated: z.boolean(),
  })
  .meta({ id: "ConnectionList" });

export const revokedConnection = z
  .strictObject({
    id: z.string(),
    kind: connectionKind,
    revoked_at: z.string(),
  })
  .meta({ id: "RevokedConnection" });

const kid = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .optional();
export const publicJwk = z
  .union([
    z.strictObject({
      kty: z.literal("EC"),
      crv: z.literal("P-256"),
      x: z.string(),
      y: z.string(),
      kid,
      alg: z.literal("ES256").optional(),
      use: z.literal("sig").optional(),
    }),
    z.strictObject({
      kty: z.literal("OKP"),
      crv: z.literal("Ed25519"),
      x: z.string(),
      kid,
      alg: z.literal("EdDSA").optional(),
      use: z.literal("sig").optional(),
    }),
  ])
  .describe(
    "One EC P-256 or OKP Ed25519 public JWK, never a JWKS or a private key. Omit kid to use its thumbprint.",
  );

export const apiKeyBody = z
  .strictObject({
    expires_in_days: z
      .number()
      .int()
      .min(1)
      .describe(
        "The service enforces this account's expiry maximum. Omit for the longest allowed lifetime.",
      )
      .optional(),
  })
  .optional();
