CREATE TABLE "action_total" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"total" text NOT NULL,
	"unit" text DEFAULT '' NOT NULL,
	"amount" numeric NOT NULL,
	"one_person" boolean NOT NULL,
	"requested_by" text NOT NULL,
	"requested_by_kind" text NOT NULL,
	"press_id" uuid NOT NULL,
	"reserved_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"send_id" uuid,
	CONSTRAINT "action_total_names_check" CHECK ("action_total"."action" ~ '^[a-z][a-z0-9_]{0,62}$' and "action_total"."total" ~ '^[a-z][a-z0-9_]{0,62}$'),
	CONSTRAINT "action_total_amount_check" CHECK ("action_total"."amount" >= 0 and "action_total"."amount" < 'Infinity'::numeric),
	CONSTRAINT "action_total_requester_check" CHECK (length("action_total"."requested_by") >= 1 and length("action_total"."requested_by") <= 256 and "action_total"."requested_by_kind" in ('person','service_account')),
	CONSTRAINT "action_total_times_check" CHECK (isfinite("action_total"."reserved_at") and isfinite("action_total"."expires_at") and "action_total"."expires_at" > "action_total"."reserved_at" and ("action_total"."settled_at" is null or isfinite("action_total"."settled_at")) and ("action_total"."send_id" is null or "action_total"."settled_at" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "action_total_press_idx" ON "action_total" USING btree ("requested_by_kind","requested_by","press_id","action","total","unit");--> statement-breakpoint
CREATE INDEX "action_total_window_idx" ON "action_total" USING btree ("action","total","reserved_at");--> statement-breakpoint
CREATE INDEX "action_total_send_idx" ON "action_total" USING btree ("send_id");
--> statement-breakpoint
REVOKE ALL ON TABLE public.action_total FROM PUBLIC;
--> statement-breakpoint
-- In a backup, so a restore does not hand everyone a new day's total.
GRANT SELECT ON TABLE public.action_total TO backup_reader;
--> statement-breakpoint
-- The one sum every total is read with, of one unit: 1,000 EUR and 1,000 DKK are two sums.
-- A count has the unit ''. What waits, what is being sent, what was done and what nobody
-- can say of counts. Only a send that surely did nothing does not: the line the send's own
-- status draws between failed and unknown. A reservation that was never settled counts
-- until it expires. `up_to` leaves out what was pressed later.
CREATE FUNCTION public.action_total_used(action_name text,total_name text,unit_name text,caller_kind text,
  caller_id text,only_person boolean,window_seconds integer,up_to timestamptz DEFAULT NULL) RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE observed timestamptz=clock_timestamp();
BEGIN
  -- A question that is not whole would find too little, and 0 allows most.
  IF (action_name IS NULL OR total_name IS NULL OR unit_name IS NULL OR caller_kind IS NULL
      OR caller_id IS NULL OR only_person IS NULL OR window_seconds IS NULL OR window_seconds<3600
      OR window_seconds>2678400) THEN
    RAISE check_violation USING CONSTRAINT='action_total_question_check';
  END IF;
  RETURN (SELECT coalesce(sum(t.amount),0) FROM public.action_total t
      LEFT JOIN public.action_send s ON s.id=t.send_id
    WHERE t.action=action_name AND t.total=total_name AND t.unit=unit_name
      AND (NOT only_person OR (t.requested_by_kind=caller_kind AND t.requested_by=caller_id))
      AND t.reserved_at>observed-make_interval(secs=>window_seconds)
      AND (up_to IS NULL OR t.reserved_at<=up_to)
      AND (t.settled_at IS NOT NULL OR t.expires_at>observed)
      AND (s.status='failed' AND s.reason IS DISTINCT FROM 'sender_failed') IS NOT TRUE);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_used(text,text,text,text,text,boolean,integer,timestamptz) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_total_used(text,text,text,text,text,boolean,integer,timestamptz) TO api_rw;
--> statement-breakpoint
-- One lock for each total, and for each person where it is theirs alone; its units share
-- it, so a press sees every reservation of its own. Whoever holds it reads what every earlier
-- holder committed, so it needs read committed.
CREATE FUNCTION public.action_total_lock(action_name text,total_name text,caller_kind text,caller_id text,
  only_person boolean) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE check_violation USING CONSTRAINT='action_total_isolation_check';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(CASE WHEN only_person
    THEN jsonb_build_array('action_total',action_name,total_name,caller_kind,caller_id)
    ELSE jsonb_build_array('action_total',action_name,total_name) END::text,0));
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_lock(text,text,text,text,boolean) FROM public;
--> statement-breakpoint
-- Puts what a press would add on each total before its policy is asked, and gives the
-- total with it. So of two presses at once the second sees the first, and neither waits
-- while Cerbos answers. `asked` is [{name, unit, only_person, seconds, amounts}], one for
-- each unit of a total. A press that has a reservation keeps it, and reads what counted
-- when it was made.
CREATE FUNCTION public.action_total_reserve(action_name text,caller_kind text,caller_id text,press uuid,asked jsonb)
RETURNS TABLE(id uuid,total text,unit text,used numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE item record; held public.action_total; observed timestamptz;
BEGIN
  -- By name, as the settling takes them, so two presses never wait for each other.
  FOR item IN SELECT a.name,a.unit,a.only_person,a.seconds,
      (SELECT CASE WHEN bool_and(v::numeric>=0) THEN sum(v::numeric) END
        FROM jsonb_array_elements_text(a.amounts) v) AS amount
    FROM jsonb_to_recordset(asked) AS a(name text,unit text,only_person boolean,seconds integer,amounts jsonb)
    ORDER BY a.name,a.unit
  LOOP
    PERFORM public.action_total_lock(action_name,item.name,caller_kind,caller_id,item.only_person);
    observed=clock_timestamp();
    -- The same press in another unit, since its row says another now, would count twice.
    IF EXISTS(SELECT FROM public.action_total t WHERE t.requested_by_kind=caller_kind AND t.requested_by=caller_id
        AND t.press_id=press AND t.action=action_name AND t.total=item.name
        AND (t.settled_at IS NOT NULL OR t.expires_at>observed)
        AND NOT EXISTS(SELECT FROM jsonb_to_recordset(asked) AS a(name text,unit text)
          WHERE a.name=t.total AND a.unit=t.unit)) THEN
      RAISE check_violation USING CONSTRAINT='action_total_press_used';
    END IF;
    SELECT t.* INTO held FROM public.action_total t WHERE t.requested_by_kind=caller_kind
      AND t.requested_by=caller_id AND t.press_id=press AND t.action=action_name AND t.total=item.name
      AND t.unit=item.unit FOR UPDATE;
    IF FOUND AND held.settled_at IS NULL AND held.expires_at<=observed THEN
      DELETE FROM public.action_total t WHERE t.id=held.id;
      held=NULL;
    END IF;
    IF held.id IS NOT NULL THEN
      -- The same press with another amount would be decided on the first one's.
      IF (held.amount,held.one_person) IS DISTINCT FROM (item.amount,item.only_person) THEN
        RAISE check_violation USING CONSTRAINT='action_total_press_used';
      END IF;
      RETURN QUERY SELECT held.id,item.name,item.unit,public.action_total_used(action_name,item.name,item.unit,
        caller_kind,caller_id,item.only_person,item.seconds,held.reserved_at);
      CONTINUE;
    END IF;
    -- The longest window is 31 days.
    DELETE FROM public.action_total t WHERE t.id IN (SELECT o.id FROM public.action_total o
      WHERE o.action=action_name AND o.total=item.name AND o.reserved_at<observed-interval '32 days'
      ORDER BY o.reserved_at LIMIT 100 FOR UPDATE SKIP LOCKED);
    INSERT INTO public.action_total(action,total,unit,amount,one_person,requested_by_kind,requested_by,press_id,reserved_at,expires_at)
      VALUES(action_name,item.name,item.unit,item.amount,item.only_person,caller_kind,caller_id,press,observed,
        observed+interval '5 minutes')
      RETURNING * INTO held;
    RETURN QUERY SELECT held.id,item.name,item.unit,public.action_total_used(action_name,item.name,item.unit,
      caller_kind,caller_id,item.only_person,item.seconds);
  END LOOP;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_reserve(text,text,text,uuid,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_total_reserve(text,text,text,uuid,jsonb) TO api_rw;
--> statement-breakpoint
-- Keeps the reservations, in the transaction that queues the send or writes the record:
-- all of them, or that transaction fails. One that expired may have been counted out
-- since, so it cannot be kept. The lock is held until the commit, so no other press
-- can count it out in between.
CREATE FUNCTION public.action_total_settle(reservations uuid[],send uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE item record; kept integer;
BEGIN
  FOR item IN SELECT t.* FROM public.action_total t WHERE t.id=ANY(reservations) ORDER BY t.total LOOP
    PERFORM public.action_total_lock(item.action,item.total,item.requested_by_kind,item.requested_by,item.one_person);
  END LOOP;
  UPDATE public.action_total t SET settled_at=coalesce(t.settled_at,clock_timestamp()),send_id=send
    WHERE t.id=ANY(reservations)
      -- A repeat that found the first send settles what is settled with it.
      AND ((t.settled_at IS NULL AND t.expires_at>clock_timestamp()) OR (t.settled_at IS NOT NULL AND t.send_id=send))
      AND (send IS NULL OR EXISTS(SELECT FROM public.action_send s WHERE s.id=send AND s.action=t.action
        AND s.requested_by_kind=t.requested_by_kind AND s.requested_by=t.requested_by AND s.press_id=t.press_id));
  GET DIAGNOSTICS kept=ROW_COUNT;
  IF kept=0 OR kept IS DISTINCT FROM cardinality(reservations) THEN
    RAISE check_violation USING CONSTRAINT='action_total_settle_check';
  END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_settle(uuid[],uuid) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_total_settle(uuid[],uuid) TO api_rw;
--> statement-breakpoint
-- Gives back what nothing was done with. One that a send or a record took stays.
CREATE FUNCTION public.action_total_drop(reservations uuid[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  DELETE FROM public.action_total t WHERE t.id=ANY(reservations) AND t.settled_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_drop(uuid[]) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_total_drop(uuid[]) TO api_rw;
--> statement-breakpoint
-- Each total as a send that waits stands in it: what counted when it was pressed, itself
-- included, of what still counts now, in the unit it was pressed in. `unit` and `amount` are
-- what it holds there, for the api to compare with what its action counts by now. A total the
-- send has no part in gives no row.
CREATE FUNCTION public.action_total_of_send(send uuid,asked jsonb) RETURNS TABLE(total text,unit text,used numeric,
  amount numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT t.total,t.unit,public.action_total_used(t.action,t.total,t.unit,t.requested_by_kind,t.requested_by,
      a.only_person,a.seconds,t.reserved_at),t.amount
    FROM jsonb_to_recordset(asked) AS a(name text,only_person boolean,seconds integer)
      JOIN public.action_total t ON t.send_id=send AND t.total=a.name
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.action_total_of_send(uuid,jsonb) FROM public;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.action_total_of_send(uuid,jsonb) TO api_rw;
