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
import { afterFirstFigure } from "./api/after-first-figure";
import { refreshStaleMenu } from "./api/stale-menu";
import { DEFAULT_FRESH_MS, watchVersion } from "./api/answer-cache";
import { api } from "./api/client";
import { keepAnswers, restoreKept } from "./api/kept-answers";
import { queryRetry, queryRetryDelay } from "./api/query-retry";
import { onSessionEnd } from "./api/session-ended";
import { appRoot } from "./app-ready";
import { startTheme } from "./shell/theme";
import "./styles.css";
import { prefetchOnRest } from "./pages/hover-prefetch";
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
prefetchOnRest(queryClient);

// Only the app's own entry: the page preview's bundle never holds it.
api.use(afterFirstFigure());
// A new api generation, or a page the api does not hold, makes the tab read
// its menu and answers again at once.
api.use(refreshStaleMenu(queryClient));
const root = appRoot();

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
