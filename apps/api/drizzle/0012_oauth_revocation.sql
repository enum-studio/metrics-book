CREATE TABLE "oauth_revocation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" text,
	"revoked_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oauth_revocation" ADD CONSTRAINT "oauth_revocation_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_revocation" ADD CONSTRAINT "oauth_revocation_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_revocation_lookup_idx" ON "oauth_revocation" USING btree ("user_id","client_id","revoked_at");--> statement-breakpoint
CREATE INDEX "audit_event_at_id_idx" ON "audit_event" USING btree ("at","id");--> statement-breakpoint

-- Added by hand below what drizzle-kit wrote, which knows nothing of grants.
-- A revocation is inserted and read, never changed or deleted by the api; the
-- caller names no revoked_at (the database's clock sets it), so a revocation
-- cannot be back-dated or put in the future. Rows older than the longest
-- token life (an hour) refuse nothing and are left in place: one row per
-- revoke is a few bytes.
grant select on oauth_revocation to api_rw;--> statement-breakpoint
grant insert (user_id, client_id, session_id) on oauth_revocation to api_rw;--> statement-breakpoint
-- Revoking a connection deletes its consent, with its tokens and codes and a
-- revocation row in the same transaction (src/services/connections.ts). That
-- is the only delete of a consent: better-auth#11317 and #11318.
grant delete on oauth_consent to api_rw;
