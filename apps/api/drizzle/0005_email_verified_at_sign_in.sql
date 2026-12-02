-- Whether the provider vouched for the email at the person's last sign-in,
-- which the access check reads instead of Better Auth's emailVerified (it
-- stays true once set). A row from before says false until the next sign-in
-- writes it; the dev sign-in does so on its next use.
ALTER TABLE "user" ADD COLUMN "email_verified_at_sign_in" boolean DEFAULT false NOT NULL;
