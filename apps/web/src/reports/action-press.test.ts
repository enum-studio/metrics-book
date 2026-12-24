import { ApiError } from "@metrics-book/client";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type * as Client from "../api/client";
import { type Answer, runAction, type Save } from "./calls";

type Wire = {
  sent: unknown[];
  answers: unknown[];
  /** The row the dialog names, as the api reads it. */
  row?: unknown;
  /** What else the api says of the save before it, or the refusal of that read. */
  says?: object | Error;
  /** Each save that was asked about without being sent. */
  dry: unknown[];
};
const wire = vi.hoisted((): Wire => ({ sent: [], answers: [], dry: [] }));
// Only the transport is made up: the client's own reading words each failure.
vi.mock("../api/client", async (original) => ({
  ...(await original<typeof Client>()),
  api: {
    GET: () =>
      wire.says instanceof Error
        ? Promise.reject(wire.says)
        : Promise.resolve({
            data: {
              allowed: true,
              text: "",
              fields: [],
              row: wire.row,
              ...wire.says,
            },
            response: new Response(null),
          }),
    POST: (
      _path: string,
      request: { body: unknown; params: { query?: { dry_run?: boolean } } },
    ) => {
      if (request.params.query?.dry_run === true) {
        wire.dry.push(request.body);
        return Promise.resolve({
          data: { status: "dry_run", confirm: "token", row: wire.row },
          response: new Response(null),
        });
      }
      wire.sent.push(request.body);
      const next = wire.answers.shift();
      // fetch rejects with a DOMException, which jsdom's own is no `Error` of.
      if (next instanceof Error || next instanceof DOMException)
        return Promise.reject(next);
      return Promise.resolve(
        next instanceof Response
          ? { response: next }
          : { data: next, response: new Response(null) },
      );
    },
  },
}));

const activation = { isActive: true };
beforeAll(() => {
  vi.stubGlobal("navigator", { userActivation: activation });
  // The next frame: the click's gesture has lapsed, and the next one is made.
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    activation.isActive = false;
    run();
    activation.isActive = true;
    return 0;
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  wire.sent.length = 0;
  wire.dry.length = 0;
  // A test that fails leaves none of its answers to the next one.
  wire.answers.length = 0;
  wire.row = undefined;
  wire.says = undefined;
});

const MAYBE_SAVED =
  "It may have been saved. Look at the row before you send it again.";
const MAYBE_GONE =
  "It may have gone through. If this writes a record, look at the row first. If it goes to a connection, a handler or an app, the same save again, before the page is reloaded, is sent only once.";

const save = (body: object = { entity_key: "P-1", fields: {} }) =>
  runAction(
    ["send_crm"],
    { name: "send_crm", body },
    new AbortController().signal,
    undefined,
    () => new Error("undeclared"),
    () => true,
  );

it("keeps the press of a lost save until an answer to it comes", async () => {
  wire.answers.push(
    new ApiError(502, "unknown", "No answer."),
    // A refusal of the repeat says nothing of the first try.
    new ApiError(429, "rate_limited", "Wait."),
    { status: "pending" },
    { status: "pending" },
  );
  await expect(save()).rejects.toThrow(`No answer. ${MAYBE_GONE}`);
  await expect(save()).rejects.toThrow(`Wait. ${MAYBE_GONE}`);
  await save();
  await save();
  const [first, ...rest] = wire.sent.map(
    (body) => (body as { press_id: string }).press_id,
  );
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(rest.slice(0, 2)).toEqual([first, first]);
  // Answered, so the same save after it is a press of its own.
  expect(rest[2]).not.toBe(first);
});

it("leaves the advice of a record write that may be saved as it is", async () => {
  const sentence =
    "We cannot tell whether this was saved. Look at the row before you send it again.";
  wire.answers.push(new ApiError(500, "actions.outcome_unknown", sentence), {
    status: "done",
  });
  wire.sent.length = 0;
  const error: unknown = await save().catch((reason: unknown) => reason);
  expect(error).toMatchObject({ message: sentence });
  await save();
  const [first, again] = wire.sent.map(
    (body) => (body as { press_id: string }).press_id,
  );
  expect(again).not.toBe(first);
});

it.each([
  ["an edit", { record_id: "R-1", fields: {} }],
  ["a hide", { record_id: "R-1", hide: true }],
])("says to look at the row after a lost answer to %s", async (_, body) => {
  for (const lost of [
    new ApiError(502, "unknown", "No answer."),
    new ApiError(0, "unreachable", "No answer."),
  ]) {
    wire.answers.push(lost);
    const error: unknown = await save(body).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: `No answer. ${MAYBE_SAVED}` });
  }
});

it.each([
  [
    "no answer",
    new TypeError("fetch failed"),
    "The server could not be reached.",
  ],
  [
    "a 502 with no refusal",
    new Response(null, { status: 502 }),
    "The server answered 502 without saying why.",
  ],
])("never says to reload after %s to a save", async (_, lost, said) => {
  wire.answers.push(lost);
  const error: unknown = await save().catch((reason: unknown) => reason);
  expect(error).toMatchObject({ message: `${said} ${MAYBE_GONE}` });
});

it("adds nothing where a record write was not written", async () => {
  wire.answers.push(new ApiError(503, "unavailable", "Retry."));
  const error: unknown = await save({ record_id: "R-1", fields: {} }).catch(
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ message: "Retry." });
});

it("tells a script that a connection is paused, and never by whom", async () => {
  const paused = () =>
    new ApiError(
      409,
      "actions.paused",
      "Shop is paused by Example Admin, so nothing is sent to it.",
    );
  const said = "A connection this action uses is paused, so nothing is sent.";
  // The second is a repeat of a save whose answer was lost.
  wire.answers.push(
    paused(),
    new ApiError(502, "unknown", "No answer."),
    paused(),
  );
  const told = async () => {
    const error: unknown = await save({ entity_key: "P-9", fields: {} }).catch(
      (reason: unknown) => reason,
    );
    return error instanceof Error ? error.message : error;
  };
  expect(await told()).toBe(said);
  await told();
  expect(await told()).toBe(`${said} ${MAYBE_GONE}`);
});

const VALUES = (digest: string, price: string) => ({
  read_at: "2026-12-24T09:12:00Z",
  digest,
  columns: [{ name: "products.price", value: price, type: "number" }],
});
const rowRefusal = (kind: string, row: ReturnType<typeof VALUES>) =>
  new ApiError(409, kind, "No.", undefined, undefined, {
    field: "row_digest",
    value: null,
    rule: null,
    suggestion: null,
    row,
  });
const asked: Save[] = [];
const listing = (
  answer: (save: Save) => Answer | Promise<Answer>,
  body: object = { entity_key: "P-20", fields: {} },
) => {
  asked.length = 0;
  wire.sent.length = 0;
  return runAction(
    ["list_product"],
    { name: "list_product", body },
    new AbortController().signal,
    (save) => {
      asked.push(save);
      return Promise.resolve(answer(save));
    },
    () => new Error("undeclared"),
    () => true,
  );
};

it("sends values of a row for a script only once the person confirmed them in the shell", async () => {
  wire.answers.push(
    rowRefusal("actions.row_unconfirmed", VALUES("one", "10")),
    rowRefusal("actions.row_changed", VALUES("two", "12")),
    { status: "pending", send_id: "s1" },
  );
  expect(await listing(() => true)).toEqual({
    status: "pending",
    send_id: "s1",
  });
  expect(asked.map(({ row }) => row?.values.digest)).toEqual([
    undefined,
    "one",
    "two",
  ]);
  expect(asked[2]?.row?.said).toContain("Price changed since you saw this row");
  const sent = wire.sent as { press_id: string; row_digest?: string }[];
  expect(sent.map(({ row_digest }) => row_digest)).toEqual([
    undefined,
    "one",
    "two",
  ]);
  expect(new Set(sent.map(({ press_id }) => press_id)).size).toBe(1);
});

it("sends nothing after a no, and tells the script none of the values", async () => {
  wire.answers.push(
    rowRefusal("actions.row_unconfirmed", VALUES("one", "98765")),
  );
  const error: unknown = await listing(({ row }) => row === undefined, {
    entity_key: "P-21",
    fields: {},
  }).catch((reason: unknown) => reason);
  expect(wire.sent).toHaveLength(1);
  expect(String(error)).toContain("did not confirm");
  expect(JSON.stringify(error)).not.toContain("98765");
  expect(String(error)).not.toContain("98765");
});

it("tells a script with no dialog that nothing was sent", async () => {
  wire.answers.push(
    rowRefusal("actions.row_unconfirmed", VALUES("one", "98765")),
  );
  wire.sent.length = 0;
  const error: unknown = await save({ entity_key: "P-22", fields: {} }).catch(
    (reason: unknown) => reason,
  );
  expect(wire.sent).toHaveLength(1);
  expect(JSON.stringify(error)).not.toContain("98765");
});

const CALLED = (digest: string, text: string) => ({
  read_at: "2026-12-24T09:12:00Z",
  digest,
  name: { dimension: "products.title", text, hidden: false },
  columns: [],
});
const renamed = (row: ReturnType<typeof CALLED>) =>
  new ApiError(
    409,
    "actions.row_changed",
    `It is "${row.name.text}" now.`,
    undefined,
    undefined,
    {
      field: "row_digest",
      value: null,
      rule: null,
      suggestion: null,
      row,
    },
  );

it("sends the digest of the name on the dialog, and asks again under a new one", async () => {
  wire.row = CALLED("one", "Red mug");
  wire.answers.push(renamed(CALLED("two", "Blue mug")), {
    status: "pending",
    send_id: "s1",
  });
  wire.sent.length = 0;
  const said: (string | undefined)[] = [];
  await runAction(
    ["list_product"],
    { name: "list_product", body: { entity_key: "P-30", fields: {} } },
    new AbortController().signal,
    async (save) => {
      const row = save.row?.values ?? (await save.look?.())?.row;
      said.push(row?.name?.text ?? undefined, save.row?.said);
      return true;
    },
    () => new Error("undeclared"),
    () => true,
  );
  expect(said).toEqual([
    "Red mug",
    undefined,
    "Blue mug",
    'The row this is for is called "Blue mug" now, and nothing was done. Check that it is the one you mean, then confirm again.',
  ]);
  expect(
    (wire.sent as { row_digest?: string }[]).map(
      ({ row_digest }) => row_digest,
    ),
  ).toEqual(["one", "two"]);
});

it("never confirms values with the dialog that shows only the name", async () => {
  wire.row = { ...VALUES("one", "98765"), name: CALLED("", "Red mug").name };
  wire.answers.push({ status: "pending", send_id: "s1" });
  wire.sent.length = 0;
  await runAction(
    ["list_product"],
    { name: "list_product", body: { entity_key: "P-31", fields: {} } },
    new AbortController().signal,
    async ({ look }) => {
      await look?.();
      return true;
    },
    () => new Error("undeclared"),
    () => true,
  );
  expect(wire.sent).toHaveLength(1);
  expect(wire.sent[0]).not.toHaveProperty("row_digest");
});

it("tells a script with no dialog no name of the row", async () => {
  wire.answers.push(renamed(CALLED("two", "Blue mug")));
  const error: unknown = await save({ entity_key: "P-32", fields: {} }).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain("Blue mug");
  expect(JSON.stringify(error)).not.toContain("Blue mug");
});

/** The shell's dialog, which has all that was looked up on the screen: yes to that. */
const drawn = async (save: Save): Promise<Answer> =>
  save.look === undefined || { seen: await save.look() };
const pending = { status: "pending", send_id: "s1" };
type Sent = { press_id: string; row_digest?: string; confirm?: string };
const sent = () => wire.sent as Sent[];

it("asks once for the name and the values of a row, and sends them with one press", async () => {
  wire.row = { ...VALUES("one", "10"), name: CALLED("", "Red mug").name };
  wire.answers.push(pending);
  await listing(drawn, { entity_key: "P-40", fields: {} });
  expect(asked).toHaveLength(1);
  expect(sent().map(({ row_digest }) => row_digest)).toEqual(["one"]);
});

it("asks a second time only where the row changed, with what it was before", async () => {
  wire.row = VALUES("one", "10");
  wire.answers.push(
    rowRefusal("actions.row_changed", VALUES("two", "12")),
    pending,
  );
  await listing(drawn, { entity_key: "P-41", fields: {} });
  expect(asked).toHaveLength(2);
  expect(asked[1]?.row).toMatchObject({
    before: { digest: "one" },
    values: { digest: "two" },
  });
  expect(sent().map(({ row_digest }) => row_digest)).toEqual(["one", "two"]);
  expect(new Set(sent().map(({ press_id }) => press_id)).size).toBe(1);
});

it("asks once for a delete, and confirms it only with that yes", async () => {
  wire.row = VALUES("one", "10");
  wire.says = { deletes: true };
  const body = { entity_key: "P-42", fields: { note: "Old" } };
  await expect(
    listing(async (save) => {
      await save.look?.();
      return false;
    }, body),
  ).rejects.toThrow("did not confirm");
  // A dry run asked for the confirmation, and nothing was sent.
  expect(wire.dry).toEqual([body]);
  expect(wire.sent).toEqual([]);
  wire.answers.push(pending);
  await listing(drawn, body);
  expect(asked).toHaveLength(1);
  expect(sent()).toMatchObject([{ confirm: "token", row_digest: "one" }]);
});

it("asks once for a delete without a key, and confirms it only with that yes", async () => {
  wire.says = { deletes: true };
  const body = { fields: { note: "All old ones" } };
  await expect(
    listing(async (save) => {
      expect((await save.look?.())?.deletes).toEqual({ confirm: "token" });
      return false;
    }, body),
  ).rejects.toThrow("did not confirm");
  // A dry run asked for the confirmation, and nothing was sent.
  expect(wire.dry).toEqual([body]);
  expect(wire.sent).toEqual([]);
  wire.answers.push(pending);
  await listing(drawn, body);
  expect(asked).toHaveLength(1);
  expect(sent()).toMatchObject([{ confirm: "token", fields: body.fields }]);
  expect(sent()[0]).not.toHaveProperty("entity_key");
  expect(sent()[0]).not.toHaveProperty("row_digest");
});

it("repeats a lost delete without a key as the press that was confirmed", async () => {
  wire.says = { deletes: true };
  const body = { fields: { note: "Lost on the way" } };
  wire.answers.push(new ApiError(502, "unknown", "No answer."));
  await expect(listing(drawn, body)).rejects.toThrow(MAYBE_GONE);
  const [first] = sent();
  wire.answers.push(pending);
  let looked: object | undefined;
  await listing(async (save) => {
    const seen = await save.look?.();
    looked = seen;
    return seen === undefined || { seen };
  }, body);
  expect(looked).toMatchObject({ again: true, deletes: {} });
  expect(asked).toHaveLength(1);
  expect(sent()).toEqual([first]);
});

it("never confirms a delete with a dialog that did not say so", async () => {
  wire.says = { deletes: true };
  wire.answers.push(
    new ApiError(
      409,
      "actions.unconfirmed",
      "This deletes P-43.",
      undefined,
      undefined,
      {
        field: "confirm",
        value: "token",
        rule: null,
        suggestion: null,
      },
    ),
    pending,
  );
  await listing(
    async (save) => {
      await save.look?.();
      return true;
    },
    { entity_key: "P-43", fields: {} },
  );
  expect(asked).toHaveLength(2);
  expect(asked[1]?.deletes).toBe("This deletes P-43.");
  expect(sent().map(({ confirm }) => confirm)).toEqual([undefined, "token"]);
});

it("tells the dialog that nobody may do it, and never the script", async () => {
  wire.says = { allowed: false, text: "Not on this row." };
  let refused: string | undefined;
  const error: unknown = await listing(
    async (save) => {
      refused = (await save.look?.())?.refused;
      return false;
    },
    { entity_key: "P-44", fields: {} },
  ).catch((reason: unknown) => reason);
  expect(refused).toBe("Not on this row.");
  expect(String(error)).not.toContain("Not on this row.");
  expect(wire.sent).toEqual([]);
});

it("repeats a lost save as the same press with what was confirmed first", async () => {
  const body = { entity_key: "P-45", fields: {} };
  wire.row = VALUES("one", "10");
  wire.answers.push(new ApiError(502, "unknown", "No answer."));
  await expect(listing(drawn, body)).rejects.toThrow(MAYBE_GONE);
  const [first] = sent();
  // The row changed since, and a total the first try counts in may be used up.
  wire.row = VALUES("two", "12");
  wire.says = { allowed: false, text: "Nothing left." };
  wire.answers.push(pending);
  let looked: object | undefined;
  await listing(async (save) => {
    const seen = await save.look?.();
    looked = seen;
    return seen === undefined || { seen };
  }, body);
  // The dialog says that it may have gone through, and no refusal stands in the way.
  expect(looked).toMatchObject({ again: true });
  expect(looked).not.toHaveProperty("refused");
  // With other values the api would refuse it, though the first try was sent.
  expect(sent()).toEqual([first]);
});

it("sends what was just confirmed where nothing of the lost save had come", async () => {
  const body = { entity_key: "P-46", fields: {} };
  wire.row = VALUES("one", "10");
  wire.answers.push(new ApiError(502, "unknown", "No answer."));
  await expect(listing(drawn, body)).rejects.toThrow(MAYBE_GONE);
  const id = sent()[0]?.press_id;
  wire.row = VALUES("two", "12");
  wire.answers.push(
    rowRefusal("actions.row_changed", VALUES("two", "12")),
    pending,
  );
  await listing(drawn, body);
  expect(asked).toHaveLength(1);
  expect(sent().map(({ row_digest }) => row_digest)).toEqual(["one", "two"]);
  expect(sent().every(({ press_id }) => press_id === id)).toBe(true);
});

it("lets a repeat ask the save itself where the api refuses to say", async () => {
  const body = { entity_key: "P-47", fields: {} };
  wire.answers.push(new ApiError(502, "unknown", "No answer."));
  await expect(listing(drawn, body)).rejects.toThrow(MAYBE_GONE);
  wire.says = new ApiError(409, "actions.paused", "Paused.");
  wire.answers.push(pending);
  await expect(listing(drawn, body)).resolves.toEqual(pending);
  expect(wire.sent).toHaveLength(1);
});

it("says in the dialog, and not to the script, that a column of the row is hidden", async () => {
  wire.says = new ApiError(
    403,
    "actions.row_held",
    "products.cost may not be sent.",
    undefined,
    undefined,
    {
      field: "from_row",
      value: "products.cost",
      rule: null,
      suggestion: null,
      columns: [{ name: "products.cost", label: "Purchase price" }],
    },
  );
  let refused: string | undefined;
  const error: unknown = await listing(
    async (save) => {
      refused = (await save.look?.())?.refused;
      return false;
    },
    { entity_key: "P-48", fields: {} },
  ).catch((reason: unknown) => reason);
  expect(refused).toBe(
    "This needs the purchase price, which is hidden from you. Ask someone who may see it to do it, or ask for access.",
  );
  expect(String(error)).not.toMatch(/purchase price|products\.cost/iu);
  expect(wire.sent).toEqual([]);
});

it("keeps no press of a save the api refused and the person then left", async () => {
  const body = { entity_key: "P-49", fields: {} };
  wire.row = VALUES("one", "10");
  wire.answers.push(
    rowRefusal("actions.row_changed", VALUES("two", "12")),
    pending,
  );
  const error: unknown = await listing(
    (save) => (save.row === undefined ? drawn(save) : false),
    body,
  ).catch((reason: unknown) => reason);
  expect(asked).toHaveLength(2);
  expect(String(error)).toContain("did not confirm");
  expect(String(error)).not.toContain(MAYBE_GONE);
  const [refused] = sent();
  let looked: object | undefined;
  await listing(async (save) => {
    const seen = await save.look?.();
    looked = seen;
    return seen === undefined || { seen };
  }, body);
  // Nothing was sent, so the dialog does not say that it may have been.
  expect(looked).toMatchObject({ row: { digest: "one" } });
  expect(looked).not.toHaveProperty("again");
  expect(sent()[0]?.press_id).not.toBe(refused?.press_id);
});

it("keeps the press of a save that was cut off on its way", async () => {
  const body = { entity_key: "P-50", fields: {} };
  wire.row = VALUES("one", "10");
  // The api asked once, the person said yes, and the page closed on the second try.
  wire.answers.push(
    rowRefusal("actions.row_changed", VALUES("two", "12")),
    new DOMException("The page closed.", "AbortError"),
    pending,
  );
  await expect(listing(drawn, body)).rejects.toThrow();
  const id = sent()[1]?.press_id;
  let looked: object | undefined;
  await listing(async (save) => {
    const seen = await save.look?.();
    looked = seen;
    return seen === undefined || { seen };
  }, body);
  expect(looked).toMatchObject({ again: true });
  expect(sent()[0]?.press_id).toBe(id);
});

it("keeps what the numbers count in a second dialog", async () => {
  wire.row = VALUES("one", "10");
  wire.says = { fields: [{ name: "stock_level", unit: "EUR" }] };
  wire.answers.push(
    new ApiError(
      409,
      "actions.unconfirmed",
      "This deletes P-51.",
      undefined,
      undefined,
      { field: "confirm", value: "token", rule: null, suggestion: null },
    ),
    rowRefusal("actions.row_changed", VALUES("two", "12")),
    pending,
  );
  await listing(drawn, { entity_key: "P-51", fields: { stock_level: 1200 } });
  const [, deletes, changed] = asked;
  expect(asked).toHaveLength(3);
  expect(await deletes?.look?.()).toMatchObject({
    units: { stock_level: "EUR" },
  });
  expect(changed?.row?.units).toEqual({ stock_level: "EUR" });
});
