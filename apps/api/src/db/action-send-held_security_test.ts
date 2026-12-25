/**
 * What must still hold when a send leaves, read from the database as every migration
 * leaves it. A later migration that writes `action_send_take` anew can drop a check
 * without a conflict, so this asks the functions themselves.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";

const migrator = new pg.Client({ connectionString: roleUrl("migrator") });
type Stored = {
  name: string;
  arguments: number;
  source: string;
  definer: boolean;
  callers: string[];
};
let stored: Stored[] = [];
beforeAll(async () => {
  await migrator.connect();
  // Without its comments: a check that is only named in one checks nothing.
  const { rows } = await migrator.query<Stored>(
    `select p.proname as name,p.pronargs::int as arguments,p.prosecdef as definer,
        regexp_replace(regexp_replace(lower(p.prosrc),'--[^\\n]*','','g'),'\\s+',' ','g') as source,
        array(select r.rolname::text from pg_roles r where not r.rolsuper and r.oid<>p.proowner
          and has_function_privilege(r.oid,p.oid,'EXECUTE') order by 1) as callers
      from pg_proc p where p.pronamespace='public'::regnamespace
        and starts_with(p.proname,'action_send') order by 1,2`,
  );
  stored = rows;
});
afterAll(() => migrator.end());

const named = (name: string) => stored.filter((each) => each.name === name);
const ASKS = "if not public.action_send_held(send) then";
const SPENDS = "update public.action_send_grant set consumed_at=";
/** Hands the send to another take, and does nothing with it itself. */
const HANDS_ON =
  /^\s*select public\.action_send_take\(send,connection_name,operation_name,digest,expected_operation_digest,false\)\s*$/u;

describe("a send that leaves", () => {
  it("was asked about first, in every take there is", () => {
    const takes = named("action_send_take");
    const own = takes.filter(({ source }) => !HANDS_ON.test(source));
    expect(takes.map((each) => each.arguments)).toEqual([5, 6]);
    expect(own.map((each) => each.arguments)).toEqual([6]);
    for (const { source } of own) {
      expect(source).toContain(ASKS);
      // Before the grant is spent, and in no branch that a kind of send could pass by.
      expect(source.indexOf(ASKS)).toBeLessThan(source.indexOf(SPENDS));
      const until = source.slice(0, source.indexOf(ASKS));
      expect(until.match(/(?<!end )\bif\b/gu)).toHaveLength(
        until.match(/\bend if\b/gu)?.length ?? 0,
      );
    }
    // Nothing else gives a send to the sender, or spends its grant.
    expect(
      stored
        .filter(({ source }) => source.includes(SPENDS))
        .map((each) => each.name),
    ).toEqual(["action_send_take"]);
  });

  it.each([
    [
      "the sign-in it was asked with",
      [
        "authorized.asked_at is not null",
        "not exists(select from public.oauth_revocation r",
        "r.revoked_at>=authorized.asked_at-interval '5 seconds'",
      ],
    ],
    [
      "the person's attributes",
      [
        "person=public.access_person(asked.requested_by)",
        "authorized.caller_attributes is not distinct from person->'attributes'",
      ],
    ],
    [
      "the service account's key",
      [
        "k.revoked_at is null and authorized.caller_key='key_pair:'||k.kid",
        "k.revoked_at is null and authorized.caller_key='api_key:'||k.id::text",
      ],
    ],
    [
      "the person and their roles",
      [
        "not u.banned",
        "<@ array(select jsonb_array_elements_text(person->'roles'))",
      ],
    ],
  ])("is held to %s", (_, checks) => {
    const [held, ...others] = named("action_send_held");
    expect(others).toEqual([]);
    for (const check of checks) expect(held?.source).toContain(check);
    expect(held?.source).toMatch(/return false; end\s*$/u);
    expect(held).toMatchObject({ definer: true, callers: [] });
  });

  it("was held to the same before anybody could continue it", () => {
    const [problem] = named("action_send_continue_problem");
    expect(problem?.source).toContain(
      "if not public.action_send_held(earlier) then return 'access'; end if;",
    );
    expect(named("action_send_continue")[0]?.source).toContain(
      "problem=public.action_send_continue_problem(earlier,",
    );
  });

  it("is queued only with what it is held to, by the one enqueue the api may call", () => {
    const enqueues = named("action_send_enqueue");
    expect(
      enqueues
        .filter(({ callers }) => callers.length > 0)
        .map((each) => [each.arguments, each.callers]),
    ).toEqual([[25, ["api_rw"]]]);
  });
});
