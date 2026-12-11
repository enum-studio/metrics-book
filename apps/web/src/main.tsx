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
import {
  loadPageScreen,
  openPagePath,
  preloadKeptRenderers,
} from "./pages/open-page";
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

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");

startTheme();
// An open page's screen code loads while the tab checks its account, instead
// of after: the router would ask for it only once the app renders. A failed
// early load is asked again by the route, which reports it.
const openPage = openPagePath(location.pathname);
if (openPage !== null) void loadPageScreen().catch(() => undefined);
// A reload shows the tab's last answers at once: inside the project's fresh
// window and under the same version without asking, otherwise asking again
// behind them.
void restoreKept(queryClient)
  // Whatever goes wrong putting answers back, the page still renders.
  .catch(() => null)
  .then((version) => {
    if (openPage !== null) preloadKeptRenderers(queryClient, openPage);
    watchVersion(queryClient, version);
    keepAnswers(queryClient);
    createRoot(root).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    );
  });
