import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createAppRouter } from "./router";
import { DEFAULT_FRESH_MS, watchVersion } from "./api/answer-cache";
import { keepAnswers, restoreKept } from "./api/kept-answers";
import { queryRetry, queryRetryDelay } from "./api/query-retry";
import { onSessionEnd } from "./api/session-ended";
import { startTheme } from "./shell/theme";
import "./styles.css";
import "./shell/material.css";

// A 401 mid-session sends a signed-in reader to sign-in, and back after.
const sessionEnded = (error: unknown) => {
  leave(error);
};
const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: sessionEnded }),
  mutationCache: new MutationCache({ onError: sessionEnded }),
  defaultOptions: {
    queries: {
      // Until /api/v1/cache answers with the project's own fresh window.
      staleTime: DEFAULT_FRESH_MS,
      retry: queryRetry,
      retryDelay: queryRetryDelay,
    },
  },
});
const leave = onSessionEnd(queryClient);
const router = createAppRouter(queryClient);

// The app's script is async (vite.config.ts): it can run before the parser
// has reached #root, and before the head's style sheets are in. It draws,
// and its charts measure, once both are, as a deferred script would.
const root = new Promise<HTMLElement>((resolve, reject) => {
  const take = () => {
    const element = document.getElementById("root");
    if (element === null) reject(new Error("index.html has no #root element"));
    else resolve(element);
  };
  if (
    document.getElementById("root") === null &&
    document.readyState === "loading"
  )
    document.addEventListener("DOMContentLoaded", take, { once: true });
  else take();
}).then(async (element) => {
  await Promise.all(
    [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
      .filter((link) => link.sheet === null)
      .map(
        (link) =>
          new Promise<void>((resolve) => {
            // A sheet that fails to load does not hold the app back.
            link.addEventListener(
              "load",
              () => {
                resolve();
              },
              { once: true },
            );
            link.addEventListener(
              "error",
              () => {
                resolve();
              },
              { once: true },
            );
          }),
      ),
  );
  return element;
});

startTheme();
// A reload shows the tab's last answers at once: inside the project's fresh
// window and under the same version without asking, otherwise asking again
// behind them.
void restoreKept(queryClient)
  // Whatever goes wrong putting answers back, the page still renders.
  .catch(() => null)
  .then(async (version) => {
    watchVersion(queryClient, version);
    keepAnswers(queryClient);
    createRoot(await root).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    );
  });
