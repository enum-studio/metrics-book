/// <reference types="vite/client" />

// The settings config.ts reads, typed so a misspelt name fails tsc.
interface ImportMetaEnv {
  readonly VITE_METRICS_BOOK_URL?: string;
  readonly VITE_REDIRECT_URI?: string;
}
