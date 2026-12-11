DROP TRIGGER change_record_write_facts ON public."user";
DROP TRIGGER change_record_write ON public."user";
DROP TRIGGER change_record_write ON public.oauth_consent;
DROP TRIGGER change_record_write ON public.oauth_revocation;
DROP TRIGGER change_record_write ON public.oauth_client;
DROP TRIGGER change_record_write ON public.access_assignment;
DROP TRIGGER change_record_write ON public.session;
DELETE FROM public.change_record WHERE domain = 'auth';
DELETE FROM public.change_horizon WHERE domain = 'auth';
