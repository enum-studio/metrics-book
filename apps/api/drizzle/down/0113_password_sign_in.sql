-- Reverses 0113: password sign-in's links, hashes and their functions go.
DROP FUNCTION public.password_hash_of(text);
DROP FUNCTION public.password_link_redeem(bytea,text,text,uuid);
DROP FUNCTION public.password_link_email(bytea);
DROP FUNCTION public.password_link_issue_local(text,text,bytea);
DROP FUNCTION public.password_link_issue(text,text,text,text,uuid,text,bytea);
DROP TABLE public.password_credential;
DROP TABLE public.password_link;
REVOKE SELECT (key), DELETE ON public.rate_limit FROM access_owner;
