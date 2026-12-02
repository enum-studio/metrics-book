CREATE TABLE "device_code" (
	"id" text PRIMARY KEY NOT NULL,
	"device_code" text NOT NULL,
	"user_code" text NOT NULL,
	"user_id" text,
	"expires_at" timestamp NOT NULL,
	"status" text NOT NULL,
	"last_polled_at" timestamp,
	"polling_interval" integer,
	"client_id" text,
	"scope" text,
	"resources" text[],
	"oauth_client_id" text,
	"session_id" text,
	"requested_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_code_device_code_unique" UNIQUE("device_code"),
	CONSTRAINT "device_code_user_code_unique" UNIQUE("user_code")
);
--> statement-breakpoint
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_oauth_client_id_oauth_client_client_id_fk" FOREIGN KEY ("oauth_client_id") REFERENCES "public"."oauth_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deviceCode_expiresAt_idx" ON "device_code" USING btree ("expires_at");--> statement-breakpoint

-- Added by hand below what drizzle-kit wrote, which knows nothing of them.

-- A user code is 8 letters of RFC 8628 6.1's base-20 alphabet (src/auth/oauth.ts).
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_user_code_check" CHECK ("user_code" ~ '^[BCDFGHJKLMNPQRSTVWXZ]{8}$');--> statement-breakpoint
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_status_check" CHECK ("status" IN ('pending', 'approved', 'denied'));--> statement-breakpoint
-- An approval names the person and the session that gave it: the CLI's
-- tokens last only as long as that session (docs/decisions/auth.md).
ALTER TABLE "device_code" ADD CONSTRAINT "device_code_approved_check" CHECK ("status" <> 'approved' OR ("user_id" IS NOT NULL AND "session_id" IS NOT NULL));--> statement-breakpoint
-- Only the CLI's own public client signs in with the device flow, so no
-- registered client shows a person a code under a name of its choosing.
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_device_grant_check" CHECK (NOT ('urn:ietf:params:oauth:grant-type:device_code' = ANY ("grant_types")) OR ("client_id" = 'mb-cli' AND "token_endpoint_auth_method" = 'none' AND "client_secret" IS NULL));--> statement-breakpoint
-- A poll updates the code, the exchange deletes it, and each new code
-- deletes a batch of expired ones.
grant select, insert, update, delete on device_code to api_rw;