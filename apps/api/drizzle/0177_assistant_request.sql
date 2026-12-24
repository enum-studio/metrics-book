CREATE TABLE "assistant_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" text NOT NULL,
	"client_id" text NOT NULL,
	"door" text NOT NULL,
	"action" text NOT NULL,
	"level" text,
	"entity_key" text,
	"body" jsonb,
	"body_digest" text NOT NULL,
	"shown" jsonb,
	"press_id" uuid,
	"request_id" uuid NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"send_id" uuid,
	"record_id" uuid,
	CONSTRAINT "assistant_request_names_check" CHECK ("assistant_request"."action" ~ '^[a-z][a-z0-9_]{0,62}$' and length("assistant_request"."client_id") >= 1 and length("assistant_request"."client_id") <= 2048 and "assistant_request"."door" in ('assistant','cli','api') and ("assistant_request"."level" is null or "assistant_request"."level" = 'ask') and ("assistant_request"."entity_key" is null or (length("assistant_request"."entity_key") >= 1 and length("assistant_request"."entity_key") <= 1024))),
	CONSTRAINT "assistant_request_state_check" CHECK (("assistant_request"."state" = 'waiting' and "assistant_request"."body" is not null and "assistant_request"."shown" is not null and "assistant_request"."answered_at" is null) or ("assistant_request"."state" in ('approved','declined','expired','gone') and "assistant_request"."body" is null and "assistant_request"."shown" is null and "assistant_request"."answered_at" is not null)),
	CONSTRAINT "assistant_request_became_check" CHECK (("assistant_request"."state" = 'approved' or ("assistant_request"."send_id" is null and "assistant_request"."record_id" is null)) and ("assistant_request"."send_id" is null or "assistant_request"."record_id" is null)),
	CONSTRAINT "assistant_request_size_check" CHECK (octet_length("assistant_request"."body"::text) <= 262144 and octet_length("assistant_request"."shown"::text) <= 524288),
	CONSTRAINT "assistant_request_digest_check" CHECK ("assistant_request"."body_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "assistant_request_times_check" CHECK (isfinite("assistant_request"."created_at") and isfinite("assistant_request"."expires_at") and "assistant_request"."expires_at" > "assistant_request"."created_at")
);
--> statement-breakpoint
ALTER TABLE "action_send" ADD COLUMN "asked_via" text;--> statement-breakpoint
ALTER TABLE "assistant_request" ADD CONSTRAINT "assistant_request_person_id_user_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_request" ADD CONSTRAINT "assistant_request_send_id_action_send_id_fk" FOREIGN KEY ("send_id") REFERENCES "public"."action_send"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_request_waiting_idx" ON "assistant_request" USING btree ("person_id","client_id","action","body_digest") WHERE "assistant_request"."state" = 'waiting';--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_request_press_idx" ON "assistant_request" USING btree ("person_id","client_id","press_id") WHERE "assistant_request"."press_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_request_send_idx" ON "assistant_request" USING btree ("send_id") WHERE "assistant_request"."send_id" is not null;--> statement-breakpoint
CREATE INDEX "assistant_request_expires_idx" ON "assistant_request" USING btree ("expires_at") WHERE "assistant_request"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "assistant_request_client_idx" ON "assistant_request" USING btree ("person_id","client_id","created_at");--> statement-breakpoint
ALTER TABLE "action_send" ADD CONSTRAINT "action_send_asked_via_check" CHECK ("action_send"."asked_via" is null or ("action_send"."asked_via" in ('assistant','cli','api') and "action_send"."requested_by_kind" = 'person' and "action_send"."needs_release"));
--> statement-breakpoint
-- What was asked is in no backup: a restore ends every connection, and nothing it asked for
-- can be answered. A send the person approved keeps the door it was asked through, and
-- without its request the api releases it no more.
REVOKE ALL ON TABLE public.assistant_request FROM PUBLIC, backup_reader;
--> statement-breakpoint
GRANT SELECT ON TABLE public.assistant_request TO api_rw;
--> statement-breakpoint
GRANT MAINTAIN ON TABLE public.assistant_request TO backup_reader;
--> statement-breakpoint
GRANT SELECT(asked_via) ON public.action_send TO api_rw;
--> statement-breakpoint
-- What nobody answered in its time, for the api to write down. Its values go here.
CREATE FUNCTION public.assistant_request_expire(person text,most integer)
RETURNS TABLE(id uuid,person_id text,client_id text,door text,action text,level text,request_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.assistant_request r SET state='expired',body=NULL,shown=NULL,answered_at=r.expires_at
    WHERE r.id IN (SELECT e.id FROM public.assistant_request e
        WHERE e.state='waiting' AND e.expires_at<=clock_timestamp() AND (person IS NULL OR e.person_id=person)
        ORDER BY e.expires_at LIMIT most FOR UPDATE SKIP LOCKED)
    RETURNING r.id,r.person_id,r.client_id,r.door,r.action,r.level,r.request_id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.assistant_request_expire(text,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.assistant_request_expire(text,integer) TO api_rw;
--> statement-breakpoint
-- Keeps what one assistant asked for. One at a time per person, so requests that arrive
-- together are counted together. The same press, and the same change while the first one
-- waits, answer with the first one.
CREATE FUNCTION public.assistant_request_ask(person text,client text,through text,action_name text,file_level text,
  key text,asked jsonb,seen jsonb,press uuid,request uuid,lasts interval,most integer)
RETURNS TABLE(id uuid,state text,expires_at timestamptz,repeated boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE digest text; earlier public.assistant_request; made public.assistant_request; observed timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('assistant_request:'||person,0));
  digest=encode(sha256(convert_to(asked::text,'UTF8')),'hex');
  observed=clock_timestamp();
  SELECT * INTO earlier FROM public.assistant_request r
    WHERE press IS NOT NULL AND r.person_id=person AND r.client_id=client AND r.press_id=press;
  IF FOUND AND (earlier.action<>action_name OR earlier.body_digest<>digest) THEN
    RAISE check_violation USING CONSTRAINT='assistant_request_press_used';
  END IF;
  IF NOT FOUND THEN
    -- One whose time is over waits no more, whether or not it was written down yet.
    UPDATE public.assistant_request r SET state='expired',body=NULL,shown=NULL,answered_at=r.expires_at
      WHERE r.person_id=person AND r.client_id=client AND r.action=action_name AND r.body_digest=digest
        AND r.state='waiting' AND r.expires_at<=observed;
    SELECT * INTO earlier FROM public.assistant_request r
      WHERE r.person_id=person AND r.client_id=client AND r.action=action_name AND r.body_digest=digest AND r.state='waiting';
  END IF;
  IF earlier.id IS NOT NULL THEN
    RETURN QUERY SELECT earlier.id,earlier.state,earlier.expires_at,true;
    RETURN;
  END IF;
  IF (SELECT count(*) FROM public.assistant_request r
      WHERE r.person_id=person AND r.state='waiting' AND r.expires_at>observed)>=most THEN
    RAISE check_violation USING CONSTRAINT='assistant_request_open_limit';
  END IF;
  INSERT INTO public.assistant_request(person_id,client_id,door,action,level,entity_key,body,body_digest,shown,press_id,request_id,created_at,expires_at)
    VALUES(person,client,through,action_name,file_level,key,asked,digest,seen,press,request,observed,observed+lasts)
    RETURNING * INTO made;
  RETURN QUERY SELECT made.id,made.state,made.expires_at,false;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.assistant_request_ask(text,text,text,text,text,text,jsonb,jsonb,uuid,uuid,interval,integer) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.assistant_request_ask(text,text,text,text,text,text,jsonb,jsonb,uuid,uuid,interval,integer) TO api_rw;
--> statement-breakpoint
-- The one lock of an answer. An approval runs it in the transaction that queues the send or
-- saves the record, and undoes that one unless it says `answered`: so of two presses, or a
-- press and a decline, one counts. Any other word is how the request stands.
-- An approval of what a connector asked for also needs each of `switches` at `ask` in what
-- its person chose, held until the approval is in: a choice lowered beside it comes before
-- or after it. Whoever ends a connection locks the consent, then its choices, then the
-- request (assistant_request_gone), and whoever changes a choice the consent and then the
-- choices. So this takes them in that order and never the request first.
CREATE FUNCTION public.assistant_request_answer(request uuid,person text,approved boolean,send uuid,record uuid,switches text[]) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE held public.assistant_request; observed timestamptz; chosen boolean=true;
BEGIN
  -- Who asked and through which door never changes, so it is read before the lock.
  SELECT * INTO held FROM public.assistant_request r WHERE r.id=request AND r.person_id=person;
  IF approved AND held.door='assistant' THEN
    PERFORM FROM public.oauth_consent c WHERE c.user_id=person AND c.client_id=held.client_id
      ORDER BY c.created_at DESC,c.id FOR SHARE;
    PERFORM FROM public.assistant_choice a JOIN public.oauth_consent c ON c.id=a.consent_id
      WHERE c.user_id=person AND c.client_id=held.client_id ORDER BY a.consent_id,a.app FOR SHARE OF a;
    chosen=coalesce(cardinality(switches),0)>0 AND NOT EXISTS(
      SELECT FROM unnest(switches) needed(app) WHERE coalesce((
        SELECT bool_and(a.level='ask') FROM public.assistant_choice a JOIN public.oauth_consent c ON c.id=a.consent_id
          WHERE c.user_id=person AND c.client_id=held.client_id AND a.app=needed.app),false) IS NOT TRUE);
  END IF;
  SELECT * INTO held FROM public.assistant_request r WHERE r.id=request AND r.person_id=person FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  observed=clock_timestamp();
  IF held.state<>'waiting' THEN RETURN held.state; END IF;
  IF held.expires_at<=observed THEN RETURN 'expired'; END IF;
  IF NOT chosen THEN RETURN 'choice'; END IF;
  IF approved AND (send IS NULL)=(record IS NULL) THEN
    -- A batch of records names none of them.
    IF send IS NOT NULL THEN
      RAISE check_violation USING CONSTRAINT='assistant_request_became_check';
    END IF;
  END IF;
  IF approved AND send IS NOT NULL THEN
    -- Whatever the action needs, this one is asked about again before it leaves.
    UPDATE public.action_send s SET asked_via=held.door,needs_release=true
      WHERE s.id=send AND s.requested_by_kind='person' AND s.requested_by=person AND s.action=held.action
        AND s.status='pending' AND s.asked_via IS NULL;
    IF NOT FOUND THEN
      RAISE check_violation USING CONSTRAINT='assistant_request_became_check';
    END IF;
  END IF;
  UPDATE public.assistant_request r SET state=CASE WHEN approved THEN 'approved' ELSE 'declined' END,
      body=NULL,shown=NULL,answered_at=observed,
      send_id=CASE WHEN approved THEN send END,record_id=CASE WHEN approved THEN record END
    WHERE r.id=request;
  RETURN 'answered';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.assistant_request_answer(uuid,text,boolean,uuid,uuid,text[]) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.assistant_request_answer(uuid,text,boolean,uuid,uuid,text[]) TO api_rw;
--> statement-breakpoint
-- Whoever ends a connection ends what it asked for, in the same transaction and by whichever
-- way it ended. One that is connected again starts with nothing open.
CREATE FUNCTION public.assistant_request_gone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE ended record;
BEGIN
  IF TG_OP='DELETE' THEN ended=OLD; ELSE ended=NEW; END IF;
  UPDATE public.assistant_request r SET state='gone',body=NULL,shown=NULL,answered_at=clock_timestamp()
    WHERE r.person_id=ended.user_id AND r.state='waiting' AND (ended.client_id IS NULL OR r.client_id=ended.client_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.assistant_request_gone() FROM public;
--> statement-breakpoint
CREATE TRIGGER assistant_request_gone AFTER DELETE ON public.oauth_consent
  FOR EACH ROW EXECUTE FUNCTION public.assistant_request_gone();
--> statement-breakpoint
CREATE TRIGGER assistant_request_gone AFTER INSERT ON public.oauth_revocation
  FOR EACH ROW EXECUTE FUNCTION public.assistant_request_gone();
