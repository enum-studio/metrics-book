DROP FUNCTION public.action_send_scope(uuid,text,text,boolean);
DROP FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[]);
GRANT EXECUTE ON FUNCTION public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text) TO api_rw;
ALTER TABLE "action_send" DROP CONSTRAINT "action_send_scope_check";
ALTER TABLE "action_send" DROP COLUMN "required_datasets";
ALTER TABLE "action_send" DROP COLUMN "key_dimension";
ALTER TABLE "action_send" DROP COLUMN "action_entity";
