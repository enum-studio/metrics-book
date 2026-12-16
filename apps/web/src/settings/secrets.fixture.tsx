import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { api } from "../api/client";
import type { Account } from "../api/account-reference";
import type { components } from "../api/schema";
import { meQuery } from "../shell/theme";
import { secretsSearch } from "../url-state";
import Secrets from "./secrets";

// Made-up names, hints and dates for the Secrets page's tests. No value of any
// real secret is in them.

type Secret = components["schemas"]["Secret"];
type List = components["schemas"]["SecretList"];
type Hints = components["schemas"]["SecretHints"]["hints"];
type Refusal = { status: number; body: object };
const refused = (given: object): given is Refusal => "status" in given;

export const NOW = "2026-12-15T12:00:00Z";
const DAY = 86_400_000;
const days = (n: number) => new Date(Date.parse(NOW) + n * DAY).toISOString();

const held = (
  container: string,
  over: Partial<Secret["containers"][number]> = {},
): Secret["containers"][number] => ({
  container,
  state: "set",
  since: days(-30),
  since_exact: true,
  maybe_since: null,
  rotate_by: days(300),
  due: false,
  ...over,
});

const row = (
  over: Partial<Secret> & Pick<Secret, "name" | "area">,
): Secret => ({
  description: `About ${over.name}.`,
  how_to_get: "",
  origin: "project",
  used_by: [],
  required: true,
  rotate_days: 330,
  state: "set",
  containers: [held("jobs")],
  ...over,
});

export const ROWS: Secret[] = [
  row({
    name: "SOURCES__ADS__DEVELOPER_TOKEN",
    area: "pipelines",
    used_by: ["ads"],
    state: "missing",
    containers: [
      held("jobs", { state: "missing", since: null, rotate_by: null }),
    ],
  }),
  row({
    name: "SOURCES__SHOP__ACCESS_TOKEN",
    area: "pipelines",
    used_by: ["shop"],
    how_to_get:
      "Create a token at https://admin.example.com/tokens, then paste it.",
    containers: [
      held("jobs", { rotate_by: days(-12), due: true, since: days(-342) }),
    ],
  }),
  row({
    name: "DESTINATION__CRM__API_KEY",
    area: "syncs",
    used_by: ["crm_segments"],
    containers: [held("jobs", { rotate_by: days(9), due: true })],
  }),
  row({ name: "LEFTOVER_TOKEN", area: "connections", used_by: [] }),
  row({
    name: "OPENAI_API_KEY",
    area: "search",
    origin: "core",
    used_by: ["api", "jobs"],
    containers: [
      held("api"),
      held("jobs", { since: days(-3), rotate_by: days(327) }),
    ],
  }),
  row({
    name: "AUTH_SECRET",
    area: "app_database",
    origin: "core",
    used_by: ["api"],
    containers: [
      held("api", {
        since_exact: false,
        maybe_since: days(-5),
        rotate_by: days(100),
      }),
    ],
  }),
  row({
    name: "BACKUP_DATABASE_URL",
    area: "backups",
    origin: "core",
    used_by: ["jobs"],
    required: false,
    state: "not_set",
    containers: [
      held("jobs", { state: "missing", since: null, rotate_by: null }),
    ],
  }),
  row({
    name: "ALERT_SLACK_WEBHOOK_URL",
    area: "monitoring",
    origin: "core",
    used_by: ["alertmanager"],
    state: "not_reported",
    containers: [
      held("alertmanager", {
        state: "not_reported",
        since: null,
        rotate_by: null,
      }),
    ],
  }),
  row({
    name: "HOST_ONLY_KEY",
    area: "provider",
    origin: "core",
    used_by: ["host"],
    state: "held_on_server",
    containers: [],
  }),
];

/** As the api answers: an empty list has no hint, an absent name is not permitted. */
export const HINTS: Hints = {
  AUTH_SECRET: [],
  LEFTOVER_TOKEN: [],
  SOURCES__SHOP__ACCESS_TOKEN: [{ container: "jobs", hint: "k3P9" }],
  DESTINATION__CRM__API_KEY: [{ container: "jobs", hint: "7fQa" }],
  OPENAI_API_KEY: [
    { container: "api", hint: "m4TA" },
    { container: "jobs", hint: "x7Qa" },
  ],
};

/** Every name and hint above: none may be found where it must not be. */
export const SENSITIVE = [
  ...ROWS.map(({ name }) => name),
  ...Object.values(HINTS).flatMap((each) => each.map(({ hint }) => hint)),
];

export const list = (over: Partial<List> = {}): List => ({
  summary: {
    total: ROWS.length,
    set: 5,
    missing: 1,
    not_set: 1,
    not_reported: 1,
    held_on_server: 1,
    due: 2,
  },
  containers: [
    {
      container: "api",
      reported_at: days(0),
      stale: false,
      other_version: false,
    },
    {
      container: "jobs",
      reported_at: new Date(Date.parse(NOW) - 12 * 60_000).toISOString(),
      stale: false,
      other_version: false,
    },
  ],
  secrets: ROWS,
  not_shown: 0,
  ...over,
});

export const ME: Account = {
  kind: "person",
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.test",
  may_admin: false,
  may_open_secrets: true,
  access_version: "v1",
  theme: "light",
};

export type Answers = {
  me?: Account;
  list?: List | Refusal;
  hints?: { hints: Hints } | Refusal;
  /** What the address opens with, such as "?type=syncs". */
  search?: string;
};

/** The page at its own address, with the router's ids but none of the shell. */
function secretsRouter() {
  const root = createRootRoute();
  const shell = createRoute({ getParentRoute: () => root, id: "shell" });
  const notree = createRoute({ getParentRoute: () => shell, id: "notree" });
  const page = createRoute({
    getParentRoute: () => notree,
    path: "settings/secrets",
    validateSearch: secretsSearch,
    component: Secrets,
  });
  return createRouter({
    routeTree: root.addChildren([
      shell.addChildren([notree.addChildren([page])]),
    ]),
  });
}

const container = document.createElement("div");
let root: Root | undefined;
let eject: (() => void) | undefined;

/** The Secrets page as `me` sees it, with the api answering as given; returns the paths it asked. */
export async function showSecrets({
  me = ME,
  search = "",
  ...answers
}: Answers = {}) {
  vi.stubGlobal("scrollTo", () => undefined);
  history.replaceState(null, "", `/settings/secrets${search}`);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  const asked: string[] = [];
  const answer = (given: object) =>
    refused(given)
      ? Response.json(given.body, { status: given.status })
      : Response.json(given);
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      const path = new URL(request.url).pathname;
      asked.push(path);
      return path.endsWith("/hints")
        ? answer(answers.hints ?? { hints: HINTS })
        : answer(answers.list ?? list());
    },
  };
  api.use(middleware);
  eject = () => {
    api.eject(middleware);
  };
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, me);
  document.body.append(container);
  root = createRoot(container);
  const mounted = root;
  const router = secretsRouter();
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  // The answers arrive over a few turns; stop when nothing is loading.
  for (let turn = 0; turn < 50; turn++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    if (container.querySelector("[data-loading]") === null) break;
  }
  return { asked, answers, client, container, unmount };
}

/** Opens the panel of the secret `name`, as a click on its row does. */
export function openSecret(name: string) {
  const row = document.getElementById(`secret-${name}`);
  if (!row) throw new Error(`Missing row ${name}`);
  act(() => {
    row.click();
  });
  const panel = document.querySelector<HTMLElement>("dialog");
  if (!panel) throw new Error(`No panel for ${name}`);
  return panel;
}

/** Picks a type in the filter; "" is every type. */
export async function chooseType(value: string) {
  const select = container.querySelector("select");
  if (!select) throw new Error("Missing the type filter");
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

export async function unmount() {
  const mounted = root;
  await act(async () => {
    mounted?.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  root = undefined;
}

export function closeSecrets() {
  act(() => root?.unmount());
  root = undefined;
  eject?.();
  eject = undefined;
  container.remove();
  history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
