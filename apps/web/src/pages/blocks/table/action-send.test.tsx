import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { api, ApiError } from "../../../api/client";
import { ActionSendStatus, actionSendQuery, sendState } from "./action-send";

const LOOK =
  "It may have gone through. Check the service before doing it again.";
const PART = "Part of it was done. Check the service before doing the rest.";

function html(send: object, done?: string) {
  const client = new QueryClient();
  client.setQueryData(actionSendQuery("send").queryKey, {
    send_id: "send",
    reason: null,
    advice: null,
    effect: null,
    requested_at: "2026-11-25T00:00:00Z",
    started_at: null,
    finished_at: null,
    ...send,
  } as never);
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActionSendStatus sendId="send" confirms done={done} />
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}
const heading = (markup: string) => /<h3[^>]*>([^<]*)<\/h3>/u.exec(markup)?.[1];

it.each([
  [{ status: "pending" }, "Sending"],
  [{ status: "sending" }, "Sending"],
  [{ status: "done", effect: "all" }, "Stock moved"],
  // Where the api says nothing of what was done, the screen says no more.
  [{ status: "done" }, "We cannot tell if it went through"],
  [{ status: "done", effect: "part" }, "Only part of it was done"],
  [{ status: "done", effect: "unknown" }, "We cannot tell if it went through"],
  [{ status: "failed", effect: "none" }, "Nothing was done"],
  [{ status: "failed", effect: "part" }, "Only part of it was done"],
  [
    { status: "failed", effect: "unknown" },
    "We cannot tell if it went through",
  ],
  [{ status: "unknown", effect: "part" }, "Only part of it was done"],
  [
    { status: "unknown", effect: "unknown" },
    "We cannot tell if it went through",
  ],
])("heads %o by its effect: %s", (send, title) => {
  expect(heading(html(send, "Stock moved"))).toBe(title);
});

it.each(["pending", "sending"])(
  "says of a %s send one word, and that it goes on when the panel closes",
  (status) => {
    const markup = html({ status });
    expect(markup).not.toMatch(/It is (being sent|waiting to be sent)/u);
    expect([...markup.matchAll(/<p [^>]*>([^<]*)<\/p>/gu)]).toEqual([
      expect.objectContaining({ 1: "You can close this, it carries on." }),
    ]);
  },
);

it("reads Done where the action has no line of its own", () => {
  const markup = html({ status: "done", effect: "all" });
  expect(heading(markup)).toBe("Done");
  expect(markup).toContain("The service has confirmed it.");
});

const run = (message: string | null, calls: object[] = []) => ({
  status: "failed",
  cause: null,
  message,
  error: null,
  calls,
});

it("says of a send delivered on this computer that the server did not send it", () => {
  const here = "Delivered on this computer, not by the server.";
  const done = html({ status: "done", effect: "all", local: true });
  expect(done).toContain("The service has confirmed it.");
  expect(done).toContain(here);
  const refused = html({
    status: "failed",
    effect: "none",
    advice: "The service refused it.",
    local: true,
  });
  expect(refused).toContain("The service refused it.");
  expect(refused).toContain(here);
  expect(html({ status: "done", effect: "all" })).not.toContain(here);
});

it("says of a send that waited too long for the sender that nothing was sent", () => {
  const advice = "Nothing was sent: it waited too long for the sender.";
  const markup = html({
    status: "failed",
    reason: "grant_expired",
    effect: "none",
    advice,
  });
  expect(heading(markup)).toBe("Nothing was done");
  expect(markup).toContain(advice);
});

it("says the handler's own message in place of the advice", () => {
  const markup = html({
    status: "failed",
    effect: "none",
    advice: "The service refused it.",
    run: run("That code is taken."),
  });
  expect(markup).toContain("That code is taken.");
  expect(markup).not.toContain("The service refused it.");
});

it("keeps the advice above the message where the effect is unknown", () => {
  const markup = html({
    status: "unknown",
    effect: "unknown",
    advice: LOOK,
    run: run("Shelf 4 did not answer."),
  });
  expect(markup.indexOf(LOOK)).toBeGreaterThan(-1);
  expect(markup.indexOf("Shelf 4")).toBeGreaterThan(markup.indexOf(LOOK));
});

it("says where to look first where a part was done", () => {
  const markup = html({
    status: "failed",
    effect: "part",
    advice: PART,
    run: run("Nothing was moved."),
  });
  expect(markup.indexOf(PART)).toBeGreaterThan(-1);
  expect(markup.indexOf("Nothing was moved.")).toBeGreaterThan(
    markup.indexOf(PART),
  );
});

it("says one thing once", () => {
  const markup = html({
    status: "unknown",
    effect: "unknown",
    advice: LOOK,
    run: run(LOOK),
  });
  expect(markup.split(LOOK)).toHaveLength(2);
});

it("does not show what an overruled handler said it gave back", () => {
  const markup = html({
    status: "done",
    effect: "part",
    advice: PART,
    run: { ...run(null), status: "done", result: { note: "All moved" } },
  });
  expect(markup).toContain(PART);
  expect(markup).not.toContain("All moved");
});

const call = (operation: string, status: number | null, more = {}) => ({
  operation,
  status,
  ms: 3,
  write: true,
  ...more,
});

it("lists the calls that write as steps, in words", () => {
  const markup = html({
    status: "failed",
    effect: "part",
    advice: PART,
    run: run(null, [
      call("store_room.find_shelf", 200, { write: false }),
      call("store_room.move_stock", 201),
      call("ledger.add_entry", 422),
      call("ledger.add_note", 200, { refused: true }),
      call("ledger.close_day", null),
    ]),
  });
  for (const text of [
    "Move stock",
    "Store room",
    "Add entry",
    "Ledger refused it",
    "Ledger: not known whether it went through",
  ])
    expect(markup).toContain(text);
  expect(markup.match(/<li /gu)).toHaveLength(4);
  for (const raw of ["move_stock", "store_room", "Find shelf", "422"])
    expect(markup).not.toContain(raw);
});

it("says a call that never left was not sent", () => {
  const markup = html({
    status: "failed",
    effect: "none",
    run: run(null, [call("ledger.add_entry", null)]),
  });
  expect(markup).toContain("Ledger: not sent");
});

it("says so where the record shows that a call never left", () => {
  const markup = html({
    status: "failed",
    effect: "part",
    run: run(null, [
      call("store_room.move_stock", 201, { started: true }),
      call("ledger.add_entry", null, { started: false }),
    ]),
  });
  expect(markup).toContain("Ledger: not sent");
  expect(markup).not.toContain("not known");
});

it.each([
  ["all", false],
  ["part", true],
])("shows a named refusal where the effect is %s: %s", (effect, shown) => {
  const markup = html({
    status: "done",
    effect,
    run: run(null, [
      call("store_room.move_stock", 201),
      call("ledger.add_entry", 409, { expected: true }),
    ]),
  });
  expect(markup).toContain("Move stock");
  expect(markup.includes("Ledger refused it")).toBe(shown);
});

it("has no list where the api gives no calls", () => {
  expect(html({ status: "failed", effect: "part" })).not.toContain("<ol");
});

it("polls only while pending or sending", () => {
  const interval = actionSendQuery("send").refetchInterval;
  if (typeof interval !== "function") throw new Error("missing polling policy");
  for (const status of ["pending", "sending", "done", "failed"] as const) {
    const client = new QueryClient();
    client.setQueryData(actionSendQuery("send").queryKey, {
      status,
      send_id: "send",
      reason: null,
      requested_at: "2026-11-25T00:00:00Z",
      advice: null,
      effect: null,
      started_at: null,
      finished_at: null,
    });
    const query = new QueryObserver(
      client,
      actionSendQuery("send"),
    ).getCurrentQuery();
    expect(interval(query)).toBe(
      status === "pending" || status === "sending" ? 1000 : false,
    );
    client.clear();
  }
});

it("asks after one that waits seldom, and at once when it looks again", () => {
  const interval = actionSendQuery("send").refetchInterval;
  if (typeof interval !== "function") throw new Error("missing polling policy");
  vi.useFakeTimers({ now: new Date("2026-12-24T14:00:00Z") });
  try {
    for (const [wakes_at, every] of [
      ["2026-12-24T14:10:00Z", 15_000],
      ["2026-12-24T14:00:05Z", 5000],
      ["2026-12-24T13:59:00Z", 1000],
    ] as const) {
      const client = new QueryClient();
      const options = actionSendQuery("send");
      client.setQueryData(options.queryKey, {
        status: "waiting",
        wakes_at,
      } as never);
      expect(
        interval(new QueryObserver(client, options).getCurrentQuery()),
      ).toBe(every);
      client.clear();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("reads how one stands from the list where its own address tells nothing any more", async () => {
  const get = vi.spyOn(api, "GET");
  const line = {
    send_id: "send",
    status: "unknown",
    effect: "part",
    advice:
      "It is no longer allowed: the access, the sign-in or the row changed.",
  };
  const asked = async (last: object, sends: object[]) => {
    get.mockReset();
    get.mockRejectedValueOnce(refusal(404)).mockResolvedValue({
      data: { sends, next_cursor: null },
      response: new Response(),
    } as never);
    const client = new QueryClient();
    const options = actionSendQuery("send");
    client.setQueryData(options.queryKey, last as never);
    const read = await client
      .query({ ...options, staleTime: 0 })
      .catch((error: unknown) => error);
    client.clear();
    return read;
  };
  try {
    const waited = { status: "waiting", waits: 1 };
    expect(await asked(waited, [line])).toEqual(line);
    // Still under way, it is read on, and the panel keeps asking.
    for (const status of ["waiting", "pending", "sending"])
      expect(await asked(waited, [{ ...line, status }])).toMatchObject({
        status,
      });
    // Not there, or never one that waited: nobody can tell.
    expect(await asked(waited, [])).toMatchObject({ status: 404 });
    expect(await asked({ status: "sending" }, [line])).toMatchObject({
      status: 404,
    });
    expect(get).toHaveBeenCalledTimes(1);
  } finally {
    get.mockRestore();
  }
});

it("asks ever more slowly through an outage, and at once a second again after an answer", () => {
  const client = new QueryClient();
  const options = actionSendQuery("send");
  client.setQueryData(options.queryKey, { status: "pending" } as never);
  const query = new QueryObserver(client, options).getCurrentQuery();
  const interval = options.refetchInterval;
  if (typeof interval !== "function") throw new Error("missing polling policy");
  const failed = () => {
    query.setState({
      error: refusal(503),
      status: "error",
      errorUpdateCount: query.state.errorUpdateCount + 1,
    });
    return interval(query);
  };
  expect(interval(query)).toBe(1000);
  expect([failed(), failed(), failed(), failed(), failed()]).toEqual([
    1000, 2000, 5000, 15_000, 15_000,
  ]);
  // Asked twice about one state, it says the same.
  expect(interval(query)).toBe(15_000);
  client.setQueryData(options.queryKey, { status: "sending" } as never);
  expect(interval(query)).toBe(1000);
  expect(failed()).toBe(1000);
  expect(failed()).toBe(2000);
  client.clear();
});

it("names a step's service by the label the api gives", () => {
  const markup = html({
    status: "failed",
    effect: "part",
    run: run(null, [{ ...call("shop.create_tag", 201), service: "Web shop" }]),
  });
  expect(markup).toContain("Web shop");
});

it.each([
  [
    { status: "done", effect: "all", advice: null },
    "Stock moved",
    "The service has confirmed it.",
  ],
  [
    {
      status: "failed",
      effect: "none",
      advice: null,
      message: "It is closed.",
    },
    "Nothing was done",
    "It is closed.",
  ],
  [
    { status: "sending", effect: null, advice: null },
    "Sending",
    "You can close this, it carries on.",
  ],
] as const)(
  "says what the line said while the status does not answer, and why it did not: %o",
  (line, title, words) => {
    const panel = (more: object, error?: Error) => {
      // An error that is there stays: nothing asks again as it is drawn.
      const client = new QueryClient({
        defaultOptions: { queries: { retryOnMount: false } },
      });
      const options = actionSendQuery("send");
      if (error)
        new QueryObserver(client, options)
          .getCurrentQuery()
          .setState({ error, status: "error" });
      const markup = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <ActionSendStatus
            sendId="send"
            confirms
            done="Stock moved"
            {...more}
          />
        </QueryClientProvider>,
      );
      client.clear();
      return markup;
    };
    const lost = new Error("The api did not answer.");
    for (const markup of [panel({ line }), panel({ line }, lost)]) {
      expect(heading(markup)).toBe(title);
      expect(markup).toContain(words);
    }
    expect(panel({ line })).not.toContain(lost.message);
    expect(panel({ line }, lost)).toContain(
      `We could not check it again just now. ${lost.message}`,
    );
    // After a press there is no line, so nobody can tell.
    expect(heading(panel({}, lost))).toBe("We cannot tell if it went through");
  },
);

it.each([false, true])(
  "stops polling after refusal with cached pending status %s",
  (cached) => {
    const client = new QueryClient();
    const options = actionSendQuery("refused");
    if (cached)
      client.setQueryData(options.queryKey, {
        send_id: "refused",
        status: "pending",
        reason: null,
        requested_at: "2026-11-25T00:00:00Z",
        advice: null,
        effect: null,
        started_at: null,
        finished_at: null,
      });
    const query = new QueryObserver(client, options).getCurrentQuery();
    query.setState({ error: refusal(403), status: "error" });
    if (typeof options.refetchInterval !== "function")
      throw new Error("missing polling policy");
    expect(options.refetchInterval(query)).toBe(false);
    client.clear();
  },
);

const refusal = (status: number, retryAfter?: number) =>
  new ApiError(status, "no", "No.", undefined, retryAfter);

it.each([
  ["a lost connection", new TypeError("Failed to fetch"), 1000],
  ["a server's error", refusal(502), 1000],
  ["a 429", refusal(429, 5), 5000],
  ["a session that ended", refusal(401), false],
  ["a send that is not found", refusal(404), false],
])("asks on after %s: %s", (_, error, wait) => {
  const client = new QueryClient();
  const options = actionSendQuery("send");
  client.setQueryData(options.queryKey, { status: "pending" } as never);
  const query = new QueryObserver(client, options).getCurrentQuery();
  query.setState({ error, status: "error" });
  if (typeof options.refetchInterval !== "function")
    throw new Error("missing polling policy");
  expect(options.refetchInterval(query)).toBe(wait);
  client.clear();
});

it("keeps the last waiting state through an error that may pass", () => {
  expect(sendState({ status: "sending" } as never, false)).toBe("waiting");
  const client = new QueryClient();
  client.setQueryData(actionSendQuery("send").queryKey, {
    status: "pending",
  } as never);
  client
    .getQueryCache()
    .find({ queryKey: actionSendQuery("send").queryKey })
    ?.setState({ error: refusal(503), status: "error" });
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActionSendStatus sendId="send" />
    </QueryClientProvider>,
  );
  expect(heading(markup)).toBe("Sending");
  client.clear();
});
