import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Hint } from "../shell/hint";
import "../styles.css";
import type { ShellApp } from "./contract";
import { AppFrame } from "./frame";
import "./apps.css";

/*
 * The real frame of an app, with its bridge and its card, beside what of ours a
 * card gives way to: a (?) hint, a dialog and a panel. `?origin=` is where the
 * app runs. name_card_security_test.ts serves it.
 */
const app = {
  name: "purchasing",
  label: "Purchasing",
  origin: new URLSearchParams(location.search).get("origin") ?? "",
  version: "v1",
  reads: ["stock"],
  permissions: [],
  labels: {},
  pages: [],
  actions: [],
  records: [],
  opens: {},
} as unknown as ShellApp;

const nothing = () => undefined;

function Screen() {
  // Whether a panel of ours stands, as the app's screen says it of its own.
  const [covered, cover] = useState(false);
  const [pushed, push] = useState(false);
  return (
    <div style={{ padding: 20, minHeight: 2000 }}>
      <Hint about="Orders">Words of ours</Hint>
      <button
        type="button"
        id="cover"
        onClick={() => {
          cover(true);
        }}
      >
        Cover
      </button>
      <button
        type="button"
        id="push"
        onClick={() => {
          push(true);
        }}
      >
        Push
      </button>
      {covered ? (
        <aside style={{ position: "fixed" }}>A panel of ours</aside>
      ) : null}
      {pushed ? <p id="above">A notice of ours</p> : null}
      <dialog id="ours">A dialog of ours</dialog>
      <div
        id="stage"
        style={{ position: "relative", width: 600, height: 400, marginTop: 40 }}
      >
        <AppFrame
          app={app}
          person="viewer"
          address="/stock"
          onRetry={nothing}
          onTitle={nothing}
          onPath={nothing}
          onUnsaved={nothing}
          onNotice={nothing}
          onOpen={nothing}
          onOpenApp={nothing}
          onToken={nothing}
          onPermissions={nothing}
          onFailure={nothing}
          onStopped={nothing}
          confirm={() => Promise.resolve(false)}
          onSent={nothing}
          onRefused={nothing}
          onMissing={nothing}
          covered={() => covered}
        />
      </div>
    </div>
  );
}

const root = createRootRoute();
const router = createRouter({
  routeTree: root.addChildren([
    createRoute({
      getParentRoute: () => root,
      path: "/name-card",
      component: Screen,
    }),
  ]),
});
const at = document.querySelector("#root");
if (at === null) throw new Error("No root");
createRoot(at).render(
  <QueryClientProvider client={new QueryClient()}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
