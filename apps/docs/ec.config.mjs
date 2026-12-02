// Code blocks as metricsbook.io draws code: a file is the soft grey panel with
// its name in small mono type over a hairline, and a terminal stays dark in
// both themes (src/styles/docs.css). The colours come from packages/tokens
// through src/code-theme.mjs; the copy button stays.
import {
  defineEcConfig,
  ExpressiveCodeTheme,
} from "@astrojs/starlight/expressive-code";
import { codeThemes } from "./src/code-theme.mjs";

export default defineEcConfig({
  themes: codeThemes().map((json) => new ExpressiveCodeTheme(json)),
  // The frames take the tokens below in both themes, not Starlight's per-theme
  // greys, which would set a light code block on the white page.
  useStarlightUiThemeColors: false,
  styleOverrides: {
    borderRadius: "var(--radius-card)",
    borderWidth: "0px",
    borderColor: "transparent",
    codeBackground: "var(--raised)",
    codeFontFamily: "var(--font-mono)",
    codeFontSize: "var(--type-ui)",
    codeLineHeight: "1.6",
    codePaddingBlock: "var(--space-4)",
    codePaddingInline: "var(--space-5)",
    uiFontFamily: "var(--font-mono)",
    uiFontSize: "var(--type-meta)",
    uiPaddingBlock: "var(--space-2)",
    uiPaddingInline: "var(--space-5)",
    focusBorder: "var(--accent)",
    scrollbarThumbColor: "var(--line-strong)",
    scrollbarThumbHoverColor: "var(--line-control)",
    codeSelectionBackground: "var(--select)",
    gutterForeground: "var(--ink-3)",
    gutterBorderColor: "var(--line)",
    gutterHighlightForeground: "var(--ink)",
    uiSelectionBackground: "var(--accent)",
    uiSelectionForeground: "var(--on-accent)",
    frames: {
      shadowColor: "transparent",
      frameBoxShadowCssValue: "none",
      editorBackground: "var(--raised)",
      editorTabBarBackground: "var(--raised)",
      editorTabBarBorderColor: "transparent",
      editorTabBarBorderBottomColor: "var(--line)",
      editorActiveTabBackground: "var(--raised)",
      editorActiveTabForeground: "var(--ink-3)",
      editorActiveTabBorderColor: "transparent",
      editorActiveTabIndicatorTopColor: "transparent",
      editorActiveTabIndicatorBottomColor: "transparent",
      editorActiveTabIndicatorHeight: "0px",
      editorTabBorderRadius: "0px",
      terminalBackground: "light-dark(var(--ink), var(--canvas))",
      terminalTitlebarBackground: "light-dark(var(--ink), var(--canvas))",
      terminalTitlebarForeground:
        "light-dark(var(--line-strong), var(--ink-3))",
      terminalTitlebarBorderBottomColor:
        "color-mix(in srgb, var(--line-control) 40%, transparent)",
      terminalTitlebarDotsOpacity: "0",
      inlineButtonForeground: "var(--ink-2)",
      inlineButtonBackground: "var(--ink-2)",
      inlineButtonBorder: "var(--ink-3)",
      tooltipSuccessBackground: "var(--accent)",
      tooltipSuccessForeground: "var(--on-accent)",
    },
  },
});
