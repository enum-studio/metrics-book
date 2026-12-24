CREATE TABLE "assistant_choice" (
	"consent_id" text NOT NULL,
	"app" text NOT NULL,
	"level" text NOT NULL,
	"chosen_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "assistant_choice_pk" PRIMARY KEY("consent_id","app"),
	CONSTRAINT "assistant_choice_app_check" CHECK ("assistant_choice"."app" ~ '^(@records|[a-z][a-z0-9_]{0,126})$'),
	CONSTRAINT "assistant_choice_level_check" CHECK ("assistant_choice"."level" in ('look','ask'))
);
--> statement-breakpoint
ALTER TABLE "assistant_choice" ADD CONSTRAINT "assistant_choice_consent_id_oauth_consent_id_fk" FOREIGN KEY ("consent_id") REFERENCES "public"."oauth_consent"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The api replaces what was chosen in one transaction, so it holds no UPDATE. The rows are in
-- no backup: a restore ends every connection, and whoever connects again starts from Off.
REVOKE ALL ON TABLE public.assistant_choice FROM PUBLIC, backup_reader;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE public.assistant_choice TO api_rw;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.assistant_choice TO backup_reader;
--> statement-breakpoint
-- What a person's assistant did last, newest first, without reading the whole log.
CREATE INDEX "audit_event_assistant_idx" ON "audit_event" USING btree ("principal_id","client_id","id") WHERE "audit_event"."via" = 'mcp';
--> statement-breakpoint
-- A connector asks for every scope it is offered, and apps:use is offered from now on. A client
-- stored before keeps the list it was stored with, and the provider would refuse the added
-- scope, so this widens those rows once, as 0117 did. It opens nothing by itself: each app
-- stays Off until the person chooses. The CLI, service accounts and declared apps never hold it.
UPDATE public.oauth_client
   SET scopes = array_append(scopes, 'apps:use')
 WHERE scopes IS NOT NULL
   AND NOT ('apps:use' = ANY (scopes))
   AND client_id <> 'mb-cli'
   AND client_id NOT LIKE 'sa:%'
   AND client_id NOT LIKE 'app:%';
