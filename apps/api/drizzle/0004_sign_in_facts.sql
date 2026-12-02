-- What a person's last sign-in proved, which rolesForPerson reads beside the
-- email (src/auth/providers.ts). Written again at every sign-in.
ALTER TABLE "user" ADD COLUMN "domain_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "groups" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- Edited by hand from drizzle-kit's: until now only the dev sign-in made
-- people, so a row already here is the dev sign-in's. A new row names its own.
ALTER TABLE "user" ADD COLUMN "provider" text DEFAULT 'dev' NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "provider" DROP DEFAULT;--> statement-breakpoint

-- Added by hand: what a provider may send is bounded here, the authority on
-- what is valid; src/auth/database-errors.ts turns the name into a sentence.
ALTER TABLE "user" ADD CONSTRAINT "user_groups_count_check" CHECK (cardinality("groups") <= 256);
