import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import type { Principal } from "../access/principal.js";
import { pageQuestioner } from "./query.js";
import {
  BROWSER_READ_RATE_LIMIT,
  createRateLimiter,
  PAGE_QUESTION_RATE_LIMIT,
  pageQuestionLimiter,
  QUERY_RATE_LIMIT,
} from "./rate-limit.js";

// The two counts of one person in the real table: what their own browser asks
// never spends what their tokens, search and alerts draw on, nor the reverse.
// Who draws on which is in rest/page-questions_security_test.ts.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const reader: Principal = {
  kind: "person",
  id: "page-question-reader",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "s1" },
};
const other = { ...reader, id: "page-question-other" };
const QUESTIONS = (who: Principal) => `questions:${who.id}`;

/** Fills a count in this window and the next, so a window turning mid test still meets it. */
const used = (id: string, count: number) =>
  pool.query(
    `insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
     select 'person', $1, to_timestamp(floor(extract(epoch from now()) / 60) * 60) + make_interval(secs => step * 60), $2, 'query'
     from generate_series(0, 1) as step
     on conflict (bucket, principal_kind, principal_id, window_start) do update set count = excluded.count`,
    [id, count],
  );
const clear = () =>
  pool.query("delete from query_rate where principal_id = any($1)", [
    [reader, other].flatMap((who) => [who.id, QUESTIONS(who)]),
  ]);
afterAll(async () => {
  await clear();
  await pool.end();
});

const ask = (who: Principal) => {
  const questioner = pageQuestioner(who);
  if (questioner === undefined) throw new Error("Not a browser's question");
  return pageQuestionLimiter(pool).take(questioner, "query", "dataset_query");
};

it("holds a page opened every 5 seconds with 20 questions, and refuses the question after", async () => {
  expect(PAGE_QUESTION_RATE_LIMIT).toEqual({
    limit: (60 / 5) * 20,
    windowSeconds: 60,
  });
  // As many as the same person's page reads, and no more.
  expect(PAGE_QUESTION_RATE_LIMIT).toEqual(BROWSER_READ_RATE_LIMIT);
  expect(QUERY_RATE_LIMIT).toEqual({ limit: 60, windowSeconds: 60 });
  await clear();
  await used(QUESTIONS(reader), PAGE_QUESTION_RATE_LIMIT.limit - 1);
  expect(await ask(reader)).toEqual({ allowed: true });
  await used(QUESTIONS(reader), PAGE_QUESTION_RATE_LIMIT.limit);
  expect(await ask(reader)).toMatchObject({
    allowed: false,
    retryAfter: expect.any(Number) as unknown,
  });
  // Another person has a count of their own.
  expect(await ask(other)).toEqual({ allowed: true });
});

it("counts two sessions of one person together, so a second sign-in asks no more", async () => {
  const second: Principal = {
    ...reader,
    connection: { kind: "session", id: "s2" },
  };
  await clear();
  await used(QUESTIONS(reader), PAGE_QUESTION_RATE_LIMIT.limit - 2);
  expect(await ask(reader)).toEqual({ allowed: true });
  expect(await ask(second)).toEqual({ allowed: true });
  for (const session of [reader, second])
    expect(await ask(session)).toMatchObject({ allowed: false });
});

it("keeps a person's questions and their query limit apart, both ways", async () => {
  const queries = createRateLimiter(pool);
  await clear();
  await used(QUESTIONS(reader), PAGE_QUESTION_RATE_LIMIT.limit);
  expect(await queries.take(reader, "query", "dataset_query")).toEqual({
    allowed: true,
  });
  await clear();
  await used(reader.id, QUERY_RATE_LIMIT.limit);
  expect(await queries.take(reader, "query", "dataset_query")).toMatchObject({
    allowed: false,
  });
  expect(await ask(reader)).toEqual({ allowed: true });
});
