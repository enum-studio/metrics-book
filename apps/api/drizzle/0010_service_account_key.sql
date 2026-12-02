CREATE TABLE "service_account_key" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text NOT NULL,
	"kid" text NOT NULL,
	"slot" smallint NOT NULL,
	"public_jwk" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "service_account_key_slot_check" CHECK ("service_account_key"."slot" in (1, 2)),
	CONSTRAINT "service_account_key_kid_check" CHECK ("service_account_key"."kid" ~ '^[A-Za-z0-9_-]{1,128}$' and "service_account_key"."public_jwk"->>'kid' = "service_account_key"."kid"),
	CONSTRAINT "service_account_key_public_check" CHECK (jsonb_typeof("service_account_key"."public_jwk") = 'object'
        and not ("service_account_key"."public_jwk" ?| array['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'])
        and (("service_account_key"."public_jwk"->>'kty' = 'EC' and "service_account_key"."public_jwk"->>'crv' = 'P-256'
              and "service_account_key"."public_jwk" ?& array['x', 'y'])
          or ("service_account_key"."public_jwk"->>'kty' = 'OKP' and "service_account_key"."public_jwk"->>'crv' = 'Ed25519'
              and "service_account_key"."public_jwk" ? 'x')))
);
--> statement-breakpoint
ALTER TABLE "service_account_key" ADD CONSTRAINT "service_account_key_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "service_account_key_kid_uidx" ON "service_account_key" USING btree ("client_id","kid");--> statement-breakpoint
CREATE UNIQUE INDEX "service_account_key_live_slot_uidx" ON "service_account_key" USING btree ("client_id","slot") WHERE "service_account_key"."revoked_at" is null;--> statement-breakpoint

-- The only confidential clients are service accounts (src/auth/service-accounts.ts),
-- named sa:<name>: private_key_jwt, the client_credentials grant and nothing
-- else. Its keys come from service_account_key through the client discovery
-- named here, never a secret, a stored jwks or a jwks_uri, which Better Auth
-- would fetch with the global fetch. No other client may hold the grant or the
-- method.
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_service_account_check" CHECK (
  ("client_id" LIKE 'sa:%') = (COALESCE("token_endpoint_auth_method", '') = 'private_key_jwt')
  AND ("client_id" NOT LIKE 'sa:%' OR (
    "client_id" ~ '^sa:[a-z][a-z0-9_]*$'
    AND COALESCE("grant_types" = ARRAY['client_credentials']::text[], false)
    AND "client_secret" IS NULL AND "jwks" IS NULL AND "jwks_uri" IS NULL
    AND "client_discovery_id" = 'service_account'))
  AND (NOT ('client_credentials' = ANY("grant_types")) OR "client_id" LIKE 'sa:%')
);--> statement-breakpoint

-- A key is made, and revoked by setting revoked_at: nothing else about it
-- changes, and a revoked key never comes back.
CREATE FUNCTION service_account_key_stays_revoked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'a revoked key stays revoked' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'service_account_key_stays_revoked';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER service_account_key_stays_revoked BEFORE UPDATE ON "service_account_key"
  FOR EACH ROW EXECUTE FUNCTION service_account_key_stays_revoked();--> statement-breakpoint

-- The database refuses a key for a client that is disabled, as the insert's own
-- check does, but under a share lock: the sync that disables a client waits for
-- an insert in flight, and its second step revokes that key; an insert that
-- starts after sees the client disabled.
CREATE FUNCTION service_account_key_client_enabled() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  off boolean;
BEGIN
  SELECT disabled INTO off FROM oauth_client WHERE client_id = NEW.client_id FOR SHARE;
  IF off IS TRUE THEN
    RAISE EXCEPTION 'this account is disabled' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'service_account_key_client_enabled';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER service_account_key_client_enabled BEFORE INSERT ON "service_account_key"
  FOR EACH ROW EXECUTE FUNCTION service_account_key_client_enabled();--> statement-breakpoint

-- Column-level, so created_at and revoked_at are never the caller's.
grant select on service_account_key to api_rw;--> statement-breakpoint
grant insert (client_id, kid, slot, public_jwk, created_by) on service_account_key to api_rw;--> statement-breakpoint
grant update (revoked_at) on service_account_key to api_rw;
