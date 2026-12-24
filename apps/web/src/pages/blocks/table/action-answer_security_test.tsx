/** What an outside service gave back is for one person, and is only ever shown as text. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { accountQueryReference } from "../../../api/account-reference";
import type * as apiClient from "../../../api/client";
import { hearReader } from "../../../api/reader";
import { ActionSendStatus, actionSendQuery } from "./action-send";

vi.mock("../../../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SEND = {
  send_id: "s1",
  status: "done",
  effect: "all",
  reason: null,
  advice: null,
  requested_at: "2026-12-24T10:00:00Z",
  started_at: null,
  finished_at: null,
  answer: "shown",
};
const TABLE = {
  ...SEND,
  result: {
    people: [
      { name: "=1+1", email: "h_9f", age: 41 },
      { name: "Kim\tDahl", email: null, age: null },
    ],
  },
  result_shape: [
    {
      name: "people",
      type: "table",
      columns: [
        { name: "name", type: "text" },
        { name: "email", type: "text" },
        { name: "age", type: "integer" },
      ],
    },
  ],
  masked: [{ result: "people", column: "email", tag: "pii", mask: "sha256" }],
};

/** Each ask is answered by the next of these, read for the person named. */
function answering(...answers: { reader: string | null; body: object }[]) {
  const left = [...answers];
  let last = left[0];
  const asked = vi.fn(() => {
    last = left.shift() ?? last;
    const reader = last?.reader ?? null;
    return Promise.resolve(
      Response.json(last?.body, {
        headers: reader === null ? {} : { "x-answered-for": `${reader}:v1` },
      }),
    );
  });
  vi.stubGlobal("fetch", asked);
  return asked;
}
async function show(person = "kim") {
  const client = new QueryClient();
  client.setQueryData(accountQueryReference.queryKey, {
    kind: "person",
    id: person,
  } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <ActionSendStatus sendId="s1" />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  return client;
}
const said = () => document.body.textContent;
const press = (name: string) =>
  act(async () => {
    document
      .querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
      ?.click();
    await Promise.resolve();
  });

it("draws no result that was read for another person, or for nobody", async () => {
  for (const reader of ["person:robin", null]) {
    const asked = answering({ reader, body: TABLE });
    await show();
    await vi.waitFor(() => {
      expect(asked).toHaveBeenCalled();
      expect(said()).not.toContain("Sending");
    });
    expect(document.querySelector("table")).toBeNull();
    expect(said()).not.toContain("Dahl");
    act(() => root?.unmount());
    document.body.replaceChildren();
  }
});

it("takes a result off the screen once an answer names someone else", async () => {
  answering({ reader: "person:kim", body: TABLE });
  await show();
  await vi.waitFor(() => {
    expect(said()).toContain("Dahl");
  });
  act(() => {
    hearReader("person:kim:v2");
  });
  expect(said()).toContain("Dahl");
  act(() => {
    hearReader("person:robin:v1");
  });
  expect(said()).not.toContain("Dahl");
  expect(said()).toContain("Someone else is signed in now.");
});

it("holds a result under the person's name, and keeps none across a reload or once closed", async () => {
  answering({ reader: "person:kim", body: TABLE });
  const client = await show();
  await vi.waitFor(() => {
    expect(said()).toContain("Dahl");
  });
  const mine = actionSendQuery("s1", "person:kim");
  expect(actionSendQuery("s1", "person:robin").queryKey).not.toEqual(
    mine.queryKey,
  );
  expect((mine.meta?.keep as () => boolean)()).toBe(false);
  act(() => root?.unmount());
  root = undefined;
  await vi.waitFor(() => {
    expect(client.getQueryData(mine.queryKey)).toBeUndefined();
  });
});

it("says of a masked column that it is, in every cell of it", async () => {
  answering({ reader: "person:kim", body: TABLE });
  await show();
  await vi.waitFor(() => {
    expect(document.querySelectorAll("[data-masked-value]")).toHaveLength(2);
  });
  expect(
    document.querySelector("[data-masked-value]")?.getAttribute("title"),
  ).toBe("Hashed: you can't unmask pii");
});

it("saves a CSV only of what is read again for the person on the screen", async () => {
  const files: Blob[] = [];
  vi.stubGlobal("URL", URL);
  URL.createObjectURL = (file) => {
    files.push(file as Blob);
    return "blob:x";
  };
  URL.revokeObjectURL = () => undefined;
  answering(
    { reader: "person:kim", body: TABLE },
    { reader: "person:kim", body: TABLE },
    { reader: "person:robin", body: TABLE },
  );
  await show();
  await vi.waitFor(() => {
    expect(said()).toContain("Dahl");
  });
  await press("Download CSV");
  await vi.waitFor(() => {
    expect(files).toHaveLength(1);
  });
  // A text that a spreadsheet would run stays a text.
  expect(await files[0]?.text()).toContain("name,email,age\r\n'=1+1,h_9f,41");
  await press("Download CSV");
  await vi.waitFor(() => {
    expect(said()).toContain("not read for the person on this screen");
  });
  expect(files).toHaveLength(1);
});

it("saves no file, and keeps nothing, where the answer is no longer this person's to read", async () => {
  const files: Blob[] = [];
  URL.createObjectURL = (file) => {
    files.push(file as Blob);
    return "blob:x";
  };
  URL.revokeObjectURL = () => undefined;
  answering(
    { reader: "person:kim", body: TABLE },
    { reader: "person:kim", body: TABLE },
    { reader: "person:kim", body: { ...SEND, answer: "withheld" } },
    { reader: "person:kim", body: { ...SEND, answer: "expired" } },
  );
  const client = await show();
  await vi.waitFor(() => {
    expect(said()).toContain("Dahl");
  });
  await press("Download CSV");
  await vi.waitFor(() => {
    expect(files).toHaveLength(1);
  });
  // A finished save outlives the panel, so it holds nothing of what was read.
  const kept = client
    .getMutationCache()
    .getAll()
    .map(({ state }) => state.data);
  expect(kept).toEqual([undefined]);
  for (const line of [
    "The answer cannot be shown to you now.",
    "What came back is kept for 24 hours.",
  ]) {
    await press("Download CSV");
    await vi.waitFor(() => {
      expect(said()).toContain(line);
    });
  }
  expect(files).toHaveLength(1);
});

it("writes a decimal column with one number of decimals, and copies each as it came", async () => {
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  answering({
    reader: "person:kim",
    body: {
      ...SEND,
      result: {
        rates: [{ price: "1039" }, { price: "41.5" }, { price: "-42.75" }],
      },
      result_shape: [
        {
          name: "rates",
          type: "table",
          columns: [{ name: "price", type: "decimal" }],
        },
      ],
    },
  });
  await show();
  await vi.waitFor(() => {
    expect(said()).toContain("3 rows");
  });
  expect(
    [...document.querySelectorAll("tbody td, tbody th")].map(
      (cell) => cell.textContent,
    ),
  ).toEqual(["1,039.00", "41.50", "-42.75"]);
  await press("Copy the table");
  expect(writeText).toHaveBeenCalledWith("price\n1039\n41.5\n-42.75");
});

it("copies the rows as they are shown, one line each", async () => {
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  answering({ reader: "person:kim", body: TABLE });
  await show();
  await vi.waitFor(() => {
    expect(said()).toContain("2 rows");
  });
  await press("Copy the table");
  expect(writeText).toHaveBeenCalledWith(
    "name\temail\tage\n'=1+1\th_9f\t41\nKim Dahl\t\t",
  );
});

it("links only a web address, and says where it leads", async () => {
  answering({
    reader: "person:kim",
    body: {
      ...SEND,
      result: {
        product: "https://shop.example.com@evil.example/p/1",
        run: "javascript:alert(1)",
        markup: "<img src=x onerror=alert(1)>",
      },
      result_shape: [
        { name: "product", type: "url" },
        { name: "run", type: "url" },
        { name: "markup", type: "text" },
      ],
    },
  });
  await show();
  await vi.waitFor(() => {
    expect(document.querySelectorAll("a")).toHaveLength(1);
  });
  const link = document.querySelector("a");
  expect(link?.textContent).toBe("Open on evil.example");
  expect(link?.rel).toBe("noopener noreferrer");
  expect(said()).toContain("javascript:alert(1)");
  expect(document.querySelector("img")).toBeNull();
});

it("says that a table has no rows, and offers nothing to save", async () => {
  answering({
    reader: "person:kim",
    body: { ...TABLE, result: { people: [] } },
  });
  await show();
  await vi.waitFor(() => {
    expect(said()).toContain("No rows");
  });
  expect(document.querySelector("table")).toBeNull();
  expect(document.querySelector("button")).toBeNull();
});
