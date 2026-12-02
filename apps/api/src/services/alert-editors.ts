import { z } from "zod";
import { createPersonAccess } from "./access-management.js";
import { ServiceError } from "./query.js";
export const alertEditorsInput = z.strictObject({
  role: z.string(),
  revision: z.string().regex(/^(0|[1-9][0-9]*)$/),
  people: z.array(z.string()),
});
const snapshot = z.object({
  role: z.string(),
  revision: z.string(),
  people: z.array(z.string()),
});
export const alertEditorsResult = z.object({
  applied: z.literal(true),
  actor: z.string(),
  revision: z.string(),
  diff: z.object({ before: snapshot, after: snapshot }),
});
export const alertEditorsList = z.object({
  teams: z.array(
    z.object({
      role: z.string(),
      revision: z.string(),
      editors: z.array(
        z.object({ id: z.string(), name: z.string(), email: z.string() }),
      ),
      member_count: z.number(),
      team_alert_count: z.number(),
    }),
  ),
});
export function createAlertEditors(
  deps: Parameters<typeof createPersonAccess>[0],
) {
  const run = createPersonAccess(deps);
  return {
    change: (
      principal: Parameters<typeof run>[0],
      request: string,
      input: unknown,
    ) =>
      run(
        principal,
        request,
        "curation_change",
        () => {
          const parsed = alertEditorsInput.safeParse(input);
          if (!parsed.success)
            throw new ServiceError(
              400,
              "invalid_body",
              "Send a role, revision and people list.",
            );
          return parsed.data;
        },
        async (client, person, session, channel, input) => {
          const people: string[] = [];
          for (const value of input.people) {
            const found = await client.query<{ id: string }>(
              `select id from "user" where id=$1 or access_fold(email)=access_fold($1) order by id`,
              [value],
            );
            if (found.rows.length !== 1 || !found.rows[0])
              throw new ServiceError(
                400,
                "alert_editors.not_member",
                "Every editor must be an existing member of this team.",
              );
            people.push(found.rows[0].id);
          }
          const result = await client.query<{ result: unknown }>(
            "select alert_editors_apply($1,$2,$3,$4,$5,$6) as result",
            [
              person.id,
              session,
              channel,
              person.client_id,
              request,
              JSON.stringify({ ...input, people }),
            ],
          );
          const diff = alertEditorsResult.shape.diff.parse(
            result.rows[0]?.result,
          );
          return {
            applied: true as const,
            actor: person.id,
            revision: diff.after.revision,
            diff,
          };
        },
      ),
    list: (principal: Parameters<typeof run>[0], request: string) =>
      run(
        principal,
        request,
        "curation_read",
        () => null,
        async (client, person, session, channel) => {
          await client.query(
            "select curation_read($1,$2,$3,$4,$5,'alert_editors')",
            [person.id, session, channel, person.client_id, request],
          );
          const result = await client.query<{
            team: unknown;
          }>(`with teams as (select unnest(roles) as role from access_assignment where state='active' union select role from team_home), people as materialized (select * from team_alert_people(array(select role from teams)))
        select jsonb_build_object('role',t.role,'revision',coalesce(s.revision,0)::text,
          'editors',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'email',p.email) order by p.name,p.id) from people p where p.role=t.role and p.editor),'[]'::jsonb),
          'member_count',(select count(*) from people p where p.role=t.role),
          'team_alert_count',(select count(*) from team_alert_rule r where r.role=t.role)) as team
        from teams t left join team_alert_editor_set s on s.role=t.role order by t.role`);
          return alertEditorsList.parse({
            teams: result.rows.map((r) => r.team),
          });
        },
      ),
  };
}
export type AlertEditors = ReturnType<typeof createAlertEditors>;
