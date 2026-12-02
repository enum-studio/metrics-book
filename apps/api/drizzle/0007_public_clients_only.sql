-- Only public clients register (src/auth/oauth.ts), so no client names a URL
-- for Better Auth to POST a logout token to: it does that with the global
-- fetch, past the guarded fetcher. A new file rather than an edit of 0006,
-- which a database may have applied already. Rows from before, if any, lose
-- the address first.
UPDATE "oauth_client" SET "backchannel_logout_uri" = NULL, "backchannel_logout_session_required" = NULL WHERE "backchannel_logout_uri" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_no_backchannel_logout_check" CHECK ("backchannel_logout_uri" IS NULL);
