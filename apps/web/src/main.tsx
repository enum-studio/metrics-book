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
      staleTime: 30_000,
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
// A reload shows the tab's last answers at once and asks again behind them.
void restoreKept(queryClient).finally(() => {
  keepAnswers(queryClient);
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
});
