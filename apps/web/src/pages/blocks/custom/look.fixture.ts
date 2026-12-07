import type { FrameLook } from "./look";

/**
 * brand.json's `kit` as mb build writes it for a project on Bottle with a 6 px
 * card and a raised card shadow, trimmed to the tokens the tests read.
 */
export const KIT = {
  tokens: {
    light: {
      "--mb-page": "#f8f9fa",
      "--mb-surface": "#ffffff",
      "--mb-ink": "#171b1e",
      "--mb-ink-secondary": "#444d54",
      "--mb-border": "#e4e7e9",
      "--mb-accent": "#1f4a3a",
      "--mb-accent-ink": "#ffffff",
      "--mb-better": "#1f4a3a",
      "--mb-radius-card": "6px",
      "--mb-radius-control": "10px",
      "--mb-type-ui": "13px",
      "--mb-type-heading": "20px",
      "--mb-type-display": "clamp(2.2rem, 1.5rem + 2.6vw, 3.25rem)",
      "--mb-leading-ui": "18px",
      "--mb-space-2": "8px",
      "--mb-space-4": "16px",
      "--mb-shadow-card": "0 4px 12px rgb(0 0 0 / 0.16)",
      "--mb-font-text": '"Inter Variable", system-ui, sans-serif',
      "--mb-font": '"Inter Variable", system-ui, sans-serif',
      "--mb-motion-short": "200ms",
      "--mb-motion-medium": "280ms",
      "--mb-ease": "cubic-bezier(0.2, 0.8, 0.2, 1)",
    },
    dark: {
      "--mb-page": "#111416",
      "--mb-surface": "#191e22",
      "--mb-ink": "#edf0f2",
      "--mb-ink-secondary": "#b0bac1",
      "--mb-border": "#2d353b",
      "--mb-accent": "#8fc1a6",
      "--mb-accent-ink": "#111416",
      "--mb-better": "#8fc1a6",
      "--mb-radius-card": "6px",
      "--mb-radius-control": "10px",
      "--mb-type-ui": "13px",
      "--mb-type-heading": "20px",
      "--mb-type-display": "clamp(2.2rem, 1.5rem + 2.6vw, 3.25rem)",
      "--mb-leading-ui": "18px",
      "--mb-space-2": "8px",
      "--mb-space-4": "16px",
      "--mb-shadow-card": "0 4px 12px rgb(0 0 0 / 0.5)",
      "--mb-font-text": '"Inter Variable", system-ui, sans-serif',
      "--mb-font": '"Inter Variable", system-ui, sans-serif',
      "--mb-motion-short": "200ms",
      "--mb-motion-medium": "280ms",
      "--mb-ease": "cubic-bezier(0.2, 0.8, 0.2, 1)",
    },
  },
  fonts: [
    {
      href: "https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5.2.5/index.css",
      integrity:
        "sha384-ZTIcl2CmY0wyM9ANOhomBco7rEUIlWztf6lGcLKCocKUrIgGCsfisuZyE+hadW8K",
    },
  ],
} satisfies FrameLook;
