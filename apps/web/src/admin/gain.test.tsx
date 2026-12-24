import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { useDialogs } from "../shell/dialog-test";
import { meQuery } from "../shell/theme";
import {
  accessRolesQuery,
  changeAccess,
  previewAccess,
  type AccessPreview,
  type AccessResult,
  type Assignment,
  type Pauses,
} from "./access";
import {
  ChangeRoles,
  GiveAccess,
  RemoveAccess,
  Suspension,
} from "./access-forms";
import { peopleQuery } from "./data";

// A full address: outside a browser a relative one builds no request. What
// withApps does not answer fails, as a server out of reach does.
vi.mock("../api/client", async (importOriginal) => {
  const actual: typeof import("../api/client") = await importOriginal();
  return {
    ...actual,
    api: actual.createApi({
      baseUrl: "http://api.test",
      fetch: () => Promise.reject(new TypeError("Out of reach.")),
    }),
  };
});
vi.mock("./access", async (importOriginal) => {
  const actual: typeof import("./access") = await importOriginal();
  return { ...actual, changeAccess: vi.fn(), previewAccess: vi.fn() };
});
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
useDialogs();

const rule = (over: Partial<Assignment> = {}): Assignment => ({
  id: "00000000-0000-4000-8000-000000000001",
  email: null,
  domain: null,
  idp_group: null,
  provider: "google",
  roles: ["viewer"],
  attributes: {},
  state: "active",
  revision: "1",
  created_by: "me",
  created_at: "2026-11-01T09:00:00Z",
  expires_at: null,
  accepted_at: null,
  revoked_at: null,
  ...over,
});
const DONE: AccessResult = {
  applied: true,
  actor: "me",
  affected_count: 1,
  changes: [],
  diff: { before: null, after: {}, related: [] },
  assignment: rule({ email: "ada@example.com", roles: ["hr_lead"] }),
};

type Opened = AccessPreview["people"][number]["opens"][number];
const opened = (
  permission: string,
  label: string,
  over: Partial<Opened> = {},
): Opened => ({
  app: "people",
  app_label: "People",
  permission,
  label,
  writes: false,
  sensitive: false,
  ...over,
});
const SEE_PAY = opened("see_pay", "See pay", { sensitive: true });
const APPROVE = opened("approve", "Approve leave", { writes: true });
const TEAM = opened("see_team", "See the team");

const who = (
  over: Partial<AccessPreview["people"][number]> = {},
): AccessPreview["people"][number] => ({
  id: "ada",
  name: "Ada Berg",
  email: "ada@example.com",
  roles_added: [{ role: "hr_lead", label: "HR lead" }],
  roles_removed: [],
  opens: [TEAM, APPROVE, SEE_PAY],
  ...over,
});
const TOLD: AccessPreview["told"][number] = {
  app: "people",
  app_label: "People",
  owner: { name: "Noor Dahl", email: "noor@example.com" },
  has_account: true,
  now: true,
};
const preview = (over: Partial<AccessPreview> = {}): AccessPreview => ({
  people: [who()],
  complete: true,
  later: null,
  told: [TOLD],
  refused: null,
  suspended: null,
  ...over,
});
const NOTHING = preview({ people: [who({ opens: [TEAM] })], told: [] });
const refused = (administrators: string[], unnamed = 0) =>
  preview({
    people: [who({ id: "me", name: "Me", email: "me@example.com" })],
    refused: {
      code: "access.sensitive_self",
      message: "Another administrator must make the change.",
      administrators,
      unnamed,
    },
  });

const ROLE = {
  team: false,
  heading: null,
  admin_actions: [],
  ops_actions: [],
  datasets: 0,
  restricted_datasets: 0,
  restricted_domains: [],
  restricted_domain_datasets: {},
  pages: [],
  reports: [],
  actions: [],
  record_types: [],
  target_folders: [],
  secrets: false,
  policy_tags: [],
  source: "project" as const,
  scope: null,
  people: 0,
  invited: 0,
  service_accounts: 0,
};

let root: Root | undefined;
let client: QueryClient;
beforeEach(() => {
  vi.mocked(changeAccess).mockResolvedValue(DONE);
  vi.mocked(previewAccess).mockResolvedValue(preview());
});
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

/** A form as Access draws it: it leaves the page when it closes. */
function Opener({
  form,
}: {
  form: (onClose: () => void) => ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(true);
  return open
    ? form(() => {
        setOpen(false);
      })
    : null;
}
function draw(form: (onClose: () => void) => ReactNode, pausable = 1) {
  client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Infinity, enabled: false, retry: false },
    },
  });
  client.setQueryData(accessRolesQuery.queryKey, {
    datasets: 0,
    restricted_datasets: 0,
    restricted_domain_datasets: {},
    truncated: false,
    roles: [
      { ...ROLE, role: "viewer" },
      { ...ROLE, role: "hr_lead", heading: "HR lead" },
    ],
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "me",
    name: "Me",
    email: "me@example.com",
    may_admin: true,
    access_version: "v1",
    theme: "system",
  });
  client.setQueryData(peopleQuery.queryKey, {
    people: [],
    complete: true,
    pausable,
  });
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <Opener form={form} />
      </QueryClientProvider>,
    );
  });
}

const front = () => {
  const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
  if (dialog === undefined) throw new Error("Nothing is open.");
  return dialog;
};
const title = () => front().getAttribute("aria-label");
const dialogs = () => document.querySelectorAll("dialog[open]").length;
/** Those a person can see: a form that waits behind its question has its own. */
const shown = (selector: string) =>
  [...front().querySelectorAll<HTMLButtonElement>(selector)].filter(
    (each) => each.closest("[hidden]") === null,
  );
const buttons = () =>
  shown("button:not([aria-label])").map((each) => each.textContent);
const press = (name: string) => {
  const found = shown("button").find((each) => each.textContent === name);
  if (found === undefined) throw new Error(`No button says ${name}.`);
  act(() => {
    found.click();
  });
};
const submit = () => {
  act(() => {
    front()
      .querySelector<HTMLFormElement>("form:not([hidden])")
      ?.requestSubmit();
  });
};
const until = async (ready: () => boolean) => {
  for (let turn = 0; turn < 100 && !ready(); turn += 1)
    await act(() => new Promise((settle) => setTimeout(settle, 10)));
  expect(ready()).toBe(true);
};
const texts = (selector: string) =>
  [...front().querySelectorAll(selector)].map((each) => each.textContent);
/** The form behind the question is still there, out of sight. */
const asking = () => front().querySelector("form[hidden]") !== null;
const type = (selector: string, value: string) => {
  const input = front().querySelector(selector);
  if (!(input instanceof HTMLInputElement))
    throw new Error("The field is missing.");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const tick = (role: string) => {
  act(() => {
    front()
      .querySelector<HTMLInputElement>(`label:has([title="${role}"]) input`)
      ?.click();
  });
};

/** Adds ada@example.com as HR lead, as far as the press. */
function givePerson(pausable = 1) {
  draw(
    (onClose) => (
      <GiveAccess
        kind="person"
        providers={["google"]}
        held={[]}
        onClose={onClose}
      />
    ),
    pausable,
  );
  type('input[type="email"]', "ada@example.com");
  tick("hr_lead");
  submit();
}
const CHANGE = {
  kind: "create",
  email: "ada@example.com",
  provider: "google",
  roles: ["hr_lead"],
  attributes: {},
};

it("asks what it opens and who is told before a sensitive permission is given", async () => {
  givePerson();
  await until(() => title() === "Give Ada Berg the role HR lead?");
  expect(previewAccess).toHaveBeenCalledWith(CHANGE);
  expect(texts('[aria-label="What it opens"] li')).toEqual([
    "See paySensitiveIn People",
    "Approve leaveChanges somethingIn People",
    "See the teamIn People",
  ]);
  expect(front().textContent).toContain(
    "Noor Dahl, who owns People, is told that Ada Berg can see pay.",
  );
  expect(buttons()).toEqual(["Back", "Give the role"]);
  expect(changeAccess).not.toHaveBeenCalled();
  submit();
  await until(() => title() === "Access added");
  expect(vi.mocked(changeAccess).mock.calls).toEqual([[CHANGE]]);
});

it("says who was suspended shortly before, where only that lets a change pass", async () => {
  const message = "Sam Lind was suspended shortly before.";
  vi.mocked(previewAccess).mockResolvedValueOnce(
    preview({
      suspended: { message, administrators: ["Sam Lind"], unnamed: 0 },
    }),
  );
  givePerson();
  await until(() => title() === "Give Ada Berg the role HR lead?");
  expect(front().textContent).toContain(message);
});

it("asks about a change that only a suspension lets pass, whatever else it does", async () => {
  const message = "Sam Lind was suspended shortly before.";
  vi.mocked(previewAccess).mockResolvedValueOnce(
    preview({
      people: [],
      told: [],
      suspended: { message, administrators: ["Sam Lind"], unnamed: 0 },
    }),
  );
  givePerson();
  await until(asking);
  expect(front().textContent).toContain(message);
  expect(changeAccess).not.toHaveBeenCalled();
});

it("asks in the form's own dialog, and goes back to it as it was filled in", async () => {
  givePerson();
  const dialog = front();
  await until(asking);
  expect(front()).toBe(dialog);
  expect(dialogs()).toBe(1);
  expect(document.activeElement).toBe(front().querySelector("h2"));
  expect(document.activeElement?.textContent).toBe(
    "Give Ada Berg the role HR lead?",
  );
  press("Back");
  expect(front()).toBe(dialog);
  expect(title()).toBe("Add person");
  expect(document.activeElement?.textContent).toBe("Add person");
  expect(document.activeElement?.tagName).toBe("BUTTON");
  expect(
    front().querySelector<HTMLInputElement>("input[type=email]")?.value,
  ).toBe("ada@example.com");
  expect(
    front().querySelector<HTMLInputElement>(
      'label:has([title="hr_lead"]) input',
    )?.checked,
  ).toBe(true);
  expect(changeAccess).not.toHaveBeenCalled();
  submit();
  await until(asking);
  submit();
  await until(() => title() === "Access added");
  expect(front()).toBe(dialog);
});

it("shows at the question why its change was not made, and forgets it on the way back", async () => {
  vi.mocked(changeAccess).mockRejectedValueOnce(
    new ApiError(409, "access.stale_revision", "The rule has changed."),
  );
  givePerson();
  await until(asking);
  submit();
  await until(() => front().querySelector('[role="alert"]') !== null);
  expect(title()).toBe("Give Ada Berg the role HR lead?");
  press("Back");
  expect(title()).toBe("Add person");
  expect(front().querySelector('[role="alert"]')).toBeNull();
});

it("asks nothing for a change that gives nothing sensitive", async () => {
  vi.mocked(previewAccess).mockResolvedValue(NOTHING);
  givePerson();
  await until(() => title() === "Access added");
  expect(dialogs()).toBe(1);
  expect(vi.mocked(changeAccess).mock.calls).toEqual([[CHANGE]]);
});

it("says that nobody can be told where the owner has no account", async () => {
  vi.mocked(previewAccess).mockResolvedValue(
    preview({
      told: [
        {
          ...TOLD,
          owner: { name: null, email: "noor@example.com" },
          has_account: false,
        },
      ],
    }),
  );
  givePerson();
  await until(asking);
  expect(front().textContent).toContain(
    "Nobody can be told that Ada Berg can see pay: noor@example.com, who owns People, has no account here. It is recorded.",
  );
});

it("says of an invitation that the owner is told at the sign-in", async () => {
  vi.mocked(previewAccess).mockResolvedValue(
    preview({
      people: [who({ id: null, name: null })],
      told: [{ ...TOLD, now: false }],
    }),
  );
  givePerson();
  await until(() => title() === "Give ada@example.com the role HR lead?");
  expect(front().textContent).toContain(
    "When ada@example.com signs in, Noor Dahl, who owns People, is told that they can see pay.",
  );
});

it("says that a rule gives to people who sign in later, and that not everybody is listed", async () => {
  vi.mocked(previewAccess).mockResolvedValue(
    preview({
      people: [],
      later: [SEE_PAY],
      told: [{ ...TOLD, now: false }],
      complete: false,
    }),
  );
  draw((onClose) => (
    <ChangeRoles
      rule={rule({ domain: "example.com" })}
      held={[]}
      onClose={onClose}
    />
  ));
  tick("hr_lead");
  submit();
  await until(
    () => title() === "Give everyone at example.com the role HR lead?",
  );
  expect(front().textContent).toContain(
    "Nobody gets it now. Whoever signs in later and matches the rule gets it.",
  );
  expect(front().textContent).toContain(
    "When somebody it lets in signs in, Noor Dahl, who owns People, is told that they can see pay.",
  );
  expect(front().textContent).toContain("Not everybody is listed");
  expect(changeAccess).not.toHaveBeenCalled();
});

it("refuses a gain of one's own and names who can make the change", async () => {
  vi.mocked(previewAccess).mockResolvedValue(
    refused(["Eli Strand", "Noor Dahl"]),
  );
  givePerson();
  await until(() => title() === "You can't give yourself this");
  expect(texts("form:not([hidden]) p")).toEqual([
    "HR lead lets you see pay, and another administrator could give it to you.",
    "Ask Eli Strand or Noor Dahl.",
  ]);
  expect(buttons()).toEqual(["Back"]);
  expect(dialogs()).toBe(1);
  press("Back");
  expect(title()).toBe("Add person");
  expect(changeAccess).not.toHaveBeenCalled();
});

it("lists twenty administrators one by one", async () => {
  const names = Array.from(
    { length: 20 },
    (_, at) => `Administrator ${String(at + 1)}`,
  );
  vi.mocked(previewAccess).mockResolvedValue(refused(names));
  givePerson();
  await until(() => title() === "You can't give yourself this");
  expect(texts('[aria-label="Administrators who can"] li')).toEqual(names);
});

it.each([
  [["Eli Strand"], 1, "Ask Eli Strand and 1 more without a name."],
  [[], 2, "Ask another administrator."],
  [["Ann", "Bo", "Cy", "Di"], 2, "Diand 2 more without a name"],
])(
  "names administrators first and counts who has no name, %j and %i",
  async (names, unnamed, said) => {
    vi.mocked(previewAccess).mockResolvedValue(refused(names, unnamed));
    givePerson();
    await until(() => title() === "You can't give yourself this");
    expect(front().textContent).toContain(said);
  },
);

const SELF = () =>
  new ApiError(
    409,
    "access.sensitive_self",
    "Another administrator must make the change.",
    undefined,
    undefined,
    {
      field: "administrators",
      value: "Eli Strand, Noor Dahl",
      rule: "Nobody gives a sensitive permission to themselves.",
      suggestion: "Ask one of them to make this change.",
    },
  );

it.each([
  [
    "with what it opens",
    () => {
      vi.mocked(previewAccess).mockResolvedValueOnce(NOTHING);
      vi.mocked(previewAccess).mockResolvedValueOnce(
        refused(["Eli Strand", "Noor Dahl"]),
      );
    },
    "Ask Eli Strand or Noor Dahl.",
  ],
  [
    "from the refusal alone",
    () => {
      vi.mocked(previewAccess).mockResolvedValueOnce(NOTHING);
      vi.mocked(previewAccess).mockRejectedValueOnce(
        new ApiError(503, "unavailable", "Try again."),
      );
    },
    "Ask Eli Strand, Noor Dahl.",
  ],
])(
  "shows the refusal of a change refused as it is made, %s",
  async (_, answer, ask) => {
    answer();
    vi.mocked(changeAccess).mockRejectedValue(SELF());
    givePerson();
    await until(() => title() === "You can't give yourself this");
    expect(front().textContent).toContain(ask);
    // Said once, not again as an error under it.
    expect(front().querySelector('[role="alert"]')).toBeNull();
  },
);

/** What the api lists as pausable, with one permission of one app. */
const pauses = (sensitive: boolean): Pauses => ({
  can_change: true,
  connections: [],
  apps: [
    {
      name: "people",
      label: "People",
      owner: "noor@example.com",
      paused: null,
      waiting: 0,
      permissions: [
        {
          name: "see_pay",
          label: "See pay",
          writes: false,
          sensitive,
          roles: [],
        },
      ],
    },
  ],
});
const DOWN = () => new ApiError(503, "unavailable", "Try again later.");

/** Answers the read of what the project's apps hold while `run` runs. */
async function withApps(sensitive: boolean, run: () => Promise<void>) {
  let read = 0;
  const answer = {
    onRequest({ request }: { request: Request }) {
      if (new URL(request.url).pathname !== "/api/v1/admin/access/pauses")
        return undefined;
      read += 1;
      return Response.json(pauses(sensitive));
    },
  };
  api.use(answer);
  try {
    await run();
  } finally {
    api.eject(answer);
  }
  // Without it "nothing was changed" would also follow from a lost request.
  expect(read).toBe(1);
}

it.each([
  ["has no app", 0],
  ["has no sensitive permission", 1],
])(
  "makes the change although the preview failed where the project %s",
  async (_, pausable) => {
    vi.mocked(previewAccess).mockRejectedValue(DOWN());
    await withApps(false, async () => {
      givePerson(pausable);
      await until(() => title() === "Access added");
    });
    expect(vi.mocked(changeAccess).mock.calls).toEqual([[CHANGE]]);
  },
);

it.each([
  [
    DOWN(),
    1,
    "The access policies can't be asked now, so nothing was changed. Try again.",
  ],
  // What the people page read before a deployment is not trusted.
  [
    DOWN(),
    0,
    "The access policies can't be asked now, so nothing was changed. Try again.",
  ],
  [
    new ApiError(500, "internal", "The answer was cut short."),
    1,
    "The answer was cut short. Nothing was changed. Try again.",
  ],
  [
    new Error("Odd"),
    1,
    "What this gives can't be checked now, so nothing was changed. Try again.",
  ],
])(
  "says why nothing changed where it was pressed when the preview fails, %s with %i",
  async (error, pausable, said) => {
    vi.mocked(previewAccess).mockRejectedValue(error);
    await withApps(true, async () => {
      givePerson(pausable);
      await until(() => front().querySelector('[role="alert"]') !== null);
    });
    expect(title()).toBe("Add person");
    expect(front().querySelector('[role="alert"]')?.textContent).toBe(said);
    expect(changeAccess).not.toHaveBeenCalled();
  },
);

it("shows a change the preview refuses in the api's words", async () => {
  vi.mocked(previewAccess).mockRejectedValue(
    new ApiError(409, "access.stale_revision", "The rule has changed."),
  );
  await withApps(true, async () => {
    givePerson();
    await until(() => front().querySelector('[role="alert"]') !== null);
  });
  expect(front().querySelector('[role="alert"]')?.textContent).toBe(
    "The rule has changed. access.stale_revision",
  );
  expect(changeAccess).not.toHaveBeenCalled();
});

it("makes no change when the form is closed while it is checked", async () => {
  let answer: (value: AccessPreview) => void = () => undefined;
  vi.mocked(previewAccess).mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  givePerson();
  await until(() => buttons().includes("Checking…"));
  const busy = shown('button[aria-busy="true"]');
  expect(busy.map(({ disabled }) => disabled)).toEqual([false]);
  submit();
  expect(previewAccess).toHaveBeenCalledTimes(1);
  press("Cancel");
  await act(async () => {
    answer(NOTHING);
    await new Promise((settle) => setTimeout(settle, 20));
  });
  expect(changeAccess).not.toHaveBeenCalled();
});

it("asks before a suspension is ended that gives a sensitive permission back", async () => {
  draw((onClose) => (
    <Suspension
      person={{ ...PERSON, suspended: true }}
      id="ada"
      onClose={onClose}
    />
  ));
  submit();
  await until(() => title() === "Unsuspend Ada Berg?");
  expect(buttons()).toEqual(["Back", "Unsuspend"]);
  expect(changeAccess).not.toHaveBeenCalled();
  submit();
  await until(() => vi.mocked(changeAccess).mock.calls.length > 0);
  expect(vi.mocked(changeAccess).mock.calls).toEqual([
    [{ kind: "unsuspend", person_id: "ada" }],
  ]);
});

const PERSON = {
  id: "ada",
  email: "ada@example.com",
  title: null,
  verified: true,
  suspended: false,
  impersonate: "allowed" as const,
  roles: ["viewer"],
  rules: [],
  rule_matches: [],
  assignments: [],
  decision: "allow" as const,
  access_now: "allow" as const,
  last_sign_in: null,
};

it("never asks before it suspends", async () => {
  draw((onClose) => <Suspension person={PERSON} id="ada" onClose={onClose} />);
  type("input", "Left the company");
  submit();
  await until(() => vi.mocked(changeAccess).mock.calls.length > 0);
  expect(previewAccess).not.toHaveBeenCalled();
});

it("never asks before it removes", async () => {
  draw((onClose) => (
    <RemoveAccess rule={rule({ domain: "example.com" })} onClose={onClose} />
  ));
  submit();
  await until(() => vi.mocked(changeAccess).mock.calls.length > 0);
  expect(previewAccess).not.toHaveBeenCalled();
});
