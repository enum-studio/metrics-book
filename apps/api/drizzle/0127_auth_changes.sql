-- The api holds a signed-in person's verified credential while nothing it was
-- checked against has changed (auth/credential-hold.ts, docs/decisions/auth.md
-- "A held credential"). So every statement that writes one of those tables
-- records its transaction in the 'auth' domain of change_record (0126), in
-- the writer's own transaction: a session (sign-out, an admin ending it), a
-- role assignment, a connector client, its revocation or its consent, and the
-- columns of a person's row a credential reads. A cascaded delete is a
-- statement on the child table too, so it is recorded the same way.
INSERT INTO public.change_horizon (domain, horizon) VALUES ('auth', '0');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.session
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.access_assignment
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.oauth_client
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.oauth_revocation
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
--> statement-breakpoint
CREATE TRIGGER change_record_write AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.oauth_consent
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
--> statement-breakpoint
-- A theme or a name changes nothing a credential reads; these columns do.
CREATE TRIGGER change_record_write AFTER INSERT OR DELETE OR TRUNCATE ON public."user"
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
--> statement-breakpoint
CREATE TRIGGER change_record_write_facts AFTER UPDATE OF id, email, email_verified_at_sign_in, domain_verified, groups, provider, banned ON public."user"
FOR EACH STATEMENT EXECUTE FUNCTION public.change_record_write('auth');
