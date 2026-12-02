CREATE TABLE "service_account" (
	"name" text PRIMARY KEY NOT NULL,
	"api_keys_allowed" boolean NOT NULL,
	"enabled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_account_name_check" CHECK ("service_account"."name" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE "service_account_api_key" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account" text NOT NULL,
	"slot" smallint NOT NULL,
	"key_digest" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "service_account_api_key_key_digest_unique" UNIQUE("key_digest"),
	CONSTRAINT "service_account_api_key_slot_check" CHECK ("service_account_api_key"."slot" in (1, 2)),
	CONSTRAINT "service_account_api_key_digest_check" CHECK ("service_account_api_key"."key_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "service_account_api_key_expiry_check" CHECK ("service_account_api_key"."expires_at" > "service_account_api_key"."created_at" and "service_account_api_key"."expires_at" <= "service_account_api_key"."created_at" + interval '90 days')
);
--> statement-breakpoint
ALTER TABLE "service_account_api_key" ADD CONSTRAINT "service_account_api_key_account_service_account_name_fk" FOREIGN KEY ("account") REFERENCES "public"."service_account"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_account_api_key_account_idx" ON "service_account_api_key" USING btree ("account");--> statement-breakpoint
CREATE UNIQUE INDEX "service_account_api_key_live_slot_uidx" ON "service_account_api_key" USING btree ("account","slot") WHERE "service_account_api_key"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "query_rate_window_start_idx" ON "query_rate" USING btree ("window_start");--> statement-breakpoint

-- The database refuses a key for an account that is not allowed API keys, so
-- a handler that skips its own check, or an api still serving old
-- declarations during a deploy, cannot add one. The share lock makes the
-- insert wait for the sync that removes the account and then see it gone, and
-- makes that sync wait for an insert in flight, whose key its second step then
-- revokes.
CREATE FUNCTION service_account_api_key_account_allowed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  SELECT api_keys_allowed INTO allowed FROM service_account WHERE name = NEW.account FOR SHARE;
  IF allowed IS NOT TRUE THEN
    RAISE EXCEPTION 'this account is not allowed API keys' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'service_account_api_key_account_allowed';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER service_account_api_key_account_allowed BEFORE INSERT ON "service_account_api_key"
  FOR EACH ROW EXECUTE FUNCTION service_account_api_key_account_allowed();--> statement-breakpoint

-- A key is made, used and revoked: only last_used_at and revoked_at ever
-- change (the grants below), and a revoked key stays revoked.
CREATE FUNCTION service_account_api_key_stays_revoked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'a revoked key stays revoked' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'service_account_api_key_stays_revoked';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER service_account_api_key_stays_revoked BEFORE UPDATE ON "service_account_api_key"
  FOR EACH ROW EXECUTE FUNCTION service_account_api_key_stays_revoked();--> statement-breakpoint

-- enabled_at is the moment the account last became allowed API keys, set here
-- and by its default, never by a caller: a key made before it does not count,
-- so a name declared again brings no old key back, whatever the sync missed.
CREATE FUNCTION service_account_enabled_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.api_keys_allowed IS NOT TRUE AND NEW.api_keys_allowed THEN
    NEW.enabled_at := now();
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER service_account_enabled_at BEFORE UPDATE ON "service_account"
  FOR EACH ROW EXECUTE FUNCTION service_account_enabled_at();--> statement-breakpoint

-- Column-level, so created_at, revoked_at, last_used_at and enabled_at are
-- never the caller's: the database's clock sets created_at, which the 90-day
-- check and max_key_age_days both measure from.
grant select on service_account to api_rw;--> statement-breakpoint
grant insert (name, api_keys_allowed) on service_account to api_rw;--> statement-breakpoint
grant update (api_keys_allowed) on service_account to api_rw;--> statement-breakpoint
grant select on service_account_api_key to api_rw;--> statement-breakpoint
grant insert (id, account, slot, key_digest, created_by, expires_at) on service_account_api_key to api_rw;--> statement-breakpoint
grant update (revoked_at, last_used_at) on service_account_api_key to api_rw;