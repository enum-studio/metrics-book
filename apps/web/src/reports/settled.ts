import type { Plugin } from "@holistics/anfra-sdk/host";

/** The frame reports after its query subscribers have painted their results. */
export function settledPlugin(): Plugin {
  return {
    name: "preview-settled",
    version: "1.0.0",
    host: {
      events: {
        state(payload: unknown) {
          return payload === "passed" ||
            payload === "failed" ||
            payload === "pending"
            ? payload
            : undefined;
        },
      },
    },
    frame: {
      setup: `var __anfraPlugin = { default(context) {
        let loaded = false;
        let generation = 0;
        const update = () => {
          const current = ++generation;
          context.emit("state", "pending");
          context.window.requestAnimationFrame(() => context.window.requestAnimationFrame(() => {
            if (!loaded || current !== generation) return;
            const queries = context.sdk.apps.flatMap(app => Object.values(app.queries));
            if (queries.some(query => query.state === "executing" || query.state === "idle")) return;
            context.emit("state", queries.some(query => query.state === "error") ? "failed" : "passed");
          }));
        };
        context.onApp(app => {
          app.subscribe(update);
          Object.values(app.queries).forEach(query => query.subscribe(update));
          update();
        });
        context.window.addEventListener("load", () => { loaded = true; update(); });
      }};`,
    },
  };
}
