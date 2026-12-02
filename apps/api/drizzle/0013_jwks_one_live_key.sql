-- One signing key with no expiry. The api makes its key once at start, and this
-- config gives Better Auth's keys no expiry (jwks.rotationInterval is not set),
-- so a key with no expiry is the signing key and there is exactly one. That is
-- the only reason the index stops anyone from minting keys by reading the key
-- set of an empty table: Better Auth also counts a key with a future expiry as
-- live, and this index does not see one. Setting jwks.rotationInterval would
-- give new keys an expiry and quietly bypass it, which is why
-- signing-key_security_test.ts asserts that the key made at start has none.
-- Key rotation, when added, replaces this index (the plan owed in
-- docs/decisions/auth.md).
--
-- A database that already holds several such keys (made by concurrent reads
-- of the key set before the api made its key at start) is refused, naming the
-- way out, and nothing is retired for it: which key signed which token is for
-- a person to decide, and no deployment holds data yet that is worth keeping.
DO $$
BEGIN
  IF (SELECT count(*) FROM "jwks" WHERE "expires_at" IS NULL) > 1 THEN
    RAISE EXCEPTION 'jwks holds more than one key with no expiry, and 0013 adds a unique index on them. This database was made before the api made its signing key at start. Start from an empty one: `pnpm --filter @metrics-book/api db:test:down` for the test database, `mb dev reset` for the dev stack.';
  END IF;
END
$$;--> statement-breakpoint
CREATE UNIQUE INDEX "jwks_one_live_key" ON "jwks" USING btree ((true)) WHERE "jwks"."expires_at" is null;
