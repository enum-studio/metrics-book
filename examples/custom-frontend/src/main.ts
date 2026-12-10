import { ApiError, createApi, read } from "@metrics-book/client";
import {
  accessToken,
  finishSignIn,
  signIn,
  signOut,
  signedIn,
} from "./auth.ts";
import { STACK } from "./config.ts";

// Every call carries the person's access token, never a cookie. The client
// awaits accessToken() before each request, which refreshes when it must.
const api = createApi({ baseUrl: STACK.origin, token: accessToken });

const app = document.querySelector("#app");
if (app === null) throw new Error("index.html has no #app element.");
const root: Element = app;

function show(...lines: (string | HTMLElement)[]): void {
  root.replaceChildren(
    ...lines.map((line) => {
      if (typeof line !== "string") return line;
      const paragraph = document.createElement("p");
      paragraph.textContent = line;
      return paragraph;
    }),
  );
}

function button(label: string, onClick: () => Promise<void>): HTMLElement {
  const element = document.createElement("button");
  element.textContent = label;
  element.addEventListener("click", () => {
    onClick().then(render, failed);
  });
  return element;
}

function failed(error: unknown): void {
  // ApiError carries the stack's own sentence: show it as it is.
  const message =
    error instanceof ApiError || error instanceof Error
      ? error.message
      : String(error);
  show(message, button("Sign in again", signIn));
}

async function render(): Promise<void> {
  if (!signedIn()) {
    show("You are signed out.", button("Sign in with Metrics Book", signIn));
    return;
  }
  // Both calls start at once. If the token needs a refresh, they share one.
  const [me, answer] = await Promise.all([
    read(api.GET("/api/v1/me")),
    read(
      api.POST("/api/v1/query", {
        body: {
          dataset: "ecommerce_sales",
          aql: "explore { measures { total_net_sales_excl_vat } }",
        },
      }),
    ),
  ]);
  const label = answer.columns[0]?.label ?? "Net sales";
  const value = answer.result.records[0]?.[0] ?? "no rows";
  show(
    `Signed in as ${me.name} (${me.email}).`,
    `${label}: ${String(value)}`,
    button("Sign out", signOut),
  );
}

async function start(): Promise<void> {
  if (window.location.pathname === "/callback") {
    await finishSignIn(new URL(window.location.href));
    // Take the code and state out of the address bar and the history.
    window.history.replaceState(null, "", "/");
  }
  await render();
}

start().catch(failed);
