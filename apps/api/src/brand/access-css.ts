/**
 * The stylesheet of the sign-in, consent and device pages, served at
 * /brand/access.css (routes.ts). Sizes are @enum-studio/tokens' (tokens.css),
 * every colour is a role of the project's palette, and the type is the brand's
 * from /brand/look.css on the sign-in page, which alone links it, else the
 * system's. In the code rather than a file, so it ships with the build and a
 * project cannot replace it.
 *
 * palette.css keeps the dark roles under `.dark`, which the SPA sets from a
 * script. These pages run none, so their <body class="dark"> always holds the
 * dark roles, and outside dark mode each one read here is handed back to the
 * value on :root. A role read below must be listed there. The split sign-in
 * page's brand panel is `.dark.night`: it keeps the dark roles in both modes.
 *
 * mb build measures only some pairs of roles (palettes/rules.py in the CLI), and
 * a palette may blank any other. So all text here sits on a pair it measures:
 * `ink`, `ink-secondary` or `ink-muted` on `page` or `surface`, `accent-ink` on
 * `accent`, `worse` on `surface`, and a hover changes no text's pair. The one
 * exception is the split page's eyebrow, `accent` on the dark `surface`, which
 * mb check measures when a brand sets one (brand/check.py) and nothing at
 * start does. The brand panel's headline and line sit on the dark `surface`
 * under the gradient glows, which no rule measures. Chromium measures the
 * measured pairs under two hostile palettes (access-css_security_test.ts).
 */
export const ACCESS_CSS = `:root {
  color-scheme: light dark;
  --type-title: 28px;
  --type-heading: 18px;
  --type-body: 15px;
  --type-ui: 13px;
  --type-meta: 12px;
  --radius: 2px;
  --radius-sheet: 8px;
  --tap: 44px;
  --measure: 38rem;
  --access-font: var(--font-text, system-ui, sans-serif);
  --font-mono: ui-monospace, monospace;
}
@media not (prefers-color-scheme: dark) {
  .dark:not(.night) {
    --mb-page: inherit;
    --mb-surface: inherit;
    --mb-ink: inherit;
    --mb-ink-secondary: inherit;
    --mb-ink-muted: inherit;
    --mb-border: inherit;
    --mb-input: inherit;
    --mb-accent: inherit;
    --mb-accent-ink: inherit;
    --mb-worse: inherit;
    --mb-warning: inherit;
    --mb-gradient-start: inherit;
    --mb-gradient-end: inherit;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--mb-page); color: var(--mb-ink); font: var(--type-ui)/1.5 var(--access-font); }
main { display: flex; flex-direction: column; gap: 24px; width: 100%; max-width: var(--measure); margin: 0 auto; padding: 48px 20px; }
header { display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; overflow-wrap: anywhere; }
h1 { margin: 0; font-size: var(--type-title); line-height: 1.2; font-weight: 600; }
h1.asks { font-size: var(--type-heading); line-height: 1.4; }
h2 { margin: 0 0 8px; font-size: var(--type-ui); font-weight: 600; }
p { margin: 0; }
a { color: var(--mb-ink); text-underline-offset: 4px; }
code, pre, .mono { font-family: var(--font-mono); overflow-wrap: anywhere; }
.quiet { color: var(--mb-ink-secondary); font-weight: 400; }
.meta { color: var(--mb-ink-muted); font-size: var(--type-meta); }
.problem, .warning { padding: 12px; border: 1px solid; border-radius: var(--radius); background: var(--mb-surface); }
.problem { border-color: var(--mb-worse); color: var(--mb-worse); }
.warning { border-color: var(--mb-warning); text-align: left; }
.panel { display: flex; flex-direction: column; gap: 16px; padding: 24px; border: 1px solid var(--mb-border); border-radius: var(--radius-sheet); background: var(--mb-surface); }
.panel.dev { border-style: dashed; border-color: var(--mb-input); background: none; }
.panel hr { width: 100%; margin: 0; border: 0; border-top: 1px solid var(--mb-border); }
ul { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
li { display: flex; gap: 10px; color: var(--mb-ink-secondary); overflow-wrap: anywhere; }
li svg { flex-shrink: 0; margin-top: 2px; color: var(--mb-ink-muted); }
header > img, header > picture > img { display: block; width: 64px; height: 64px; }
.marks { display: flex; align-items: center; justify-content: center; gap: 12px; }
.tile { display: grid; place-items: center; width: 48px; height: 48px; border: 1px solid var(--mb-border); border-radius: var(--radius-sheet); background: var(--mb-surface); }
.tile img { display: block; width: 28px; height: 28px; }
.join { width: 40px; border-top: 1px dashed var(--mb-input); }
form { display: flex; flex-direction: column; gap: 8px; }
label { font-weight: 600; }
button, input { width: 100%; min-height: 40px; border: 1px solid var(--mb-input); border-radius: var(--radius); background: var(--mb-surface); color: var(--mb-ink); font: var(--type-ui) var(--access-font); }
button { border-radius: var(--radius-button, var(--radius)); }
input { border-radius: var(--radius-field, var(--radius)); }
button { padding: 0 16px; font-weight: 500; cursor: pointer; }
button:hover { border-color: var(--mb-ink); }
button.primary { border-color: var(--mb-accent); background: var(--mb-accent); color: var(--mb-accent-ink); }
input { padding: 0 12px; }
input::placeholder { color: var(--mb-ink-muted); }
input.code { font-family: var(--font-mono); font-size: var(--type-heading); letter-spacing: 0.2em; text-align: center; text-transform: uppercase; }
p.code { font-family: var(--font-mono); font-size: var(--type-title); letter-spacing: 0.2em; }
:focus-visible { outline: 2px solid var(--mb-ink); outline-offset: 2px; }
pre { margin: 0; padding: 12px; border: 1px solid var(--mb-border); border-radius: var(--radius); background: var(--mb-surface); white-space: pre-wrap; }
.beside { display: grid; gap: 16px; }
.redirect { display: flex; flex-direction: column; align-items: center; gap: 4px; text-align: center; }
.redirect .mono { max-width: 100%; }
.redirect .address { padding: 6px 12px; border: 1px solid var(--mb-border); border-radius: var(--radius); background: var(--mb-surface); }
.center { text-align: center; }
footer { display: flex; flex-direction: column; gap: 4px; color: var(--mb-ink-muted); font-size: var(--type-meta); text-align: center; overflow-wrap: anywhere; }
@media (min-width: 640px) { .beside { grid-template-columns: 1fr 1fr; align-items: start; } }
@media (pointer: coarse) { button, input { min-height: var(--tap); } }
.stage { display: flex; min-height: 100vh; }
.split main { flex: 0.95; justify-content: center; max-width: none; margin: 0; padding: 40px; background: var(--mb-surface); }
.split main > * { width: 100%; max-width: 24rem; margin-inline: auto; }
.split header { align-items: flex-start; gap: 0; text-align: left; }
.split header > img, .split header > picture > img { width: 52px; height: 52px; margin-bottom: 32px; border-radius: 14px; }
.split h1 { font-size: 27px; font-weight: 500; letter-spacing: -0.02em; }
.split header .quiet { margin-top: 10px; font-size: var(--type-body); }
.split .panel:not(.dev) { gap: 18px; padding: 0; border: 0; background: none; }
.split .panel:not(.dev) .meta { padding: 12px 14px; border: 1px solid var(--mb-border); border-radius: 12px; background: var(--mb-page); color: var(--mb-ink-secondary); font-size: var(--type-ui); }
.split form > button { min-height: 52px; font-size: var(--type-body); font-weight: 600; }
.split .panel.dev { padding: 20px; border-radius: 12px; }
.split footer { text-align: left; }
.brand-panel { position: relative; display: none; flex: 1.05; flex-direction: column; justify-content: space-between; gap: 48px; padding: 56px 64px; overflow: hidden; background: var(--mb-surface); color: var(--mb-ink); }
.brand-panel::before { position: absolute; inset: 0; background: radial-gradient(120% 90% at 12% 0%, var(--mb-gradient-start), transparent 60%), radial-gradient(120% 110% at 100% 100%, var(--mb-gradient-end), transparent 55%); opacity: 0.5; content: ""; pointer-events: none; }
.brand-panel > * { position: relative; }
.brand-panel > .strip { position: absolute; inset: 0 0 auto; height: 6px; background: linear-gradient(90deg, var(--mb-gradient-start), var(--mb-gradient-end)); }
.brand-panel .wordmark { display: block; align-self: flex-start; width: auto; height: var(--logo-height, 24px); }
.brand-panel .name { margin: 0; font-size: var(--type-heading); font-weight: 600; }
.brand-panel .hero { max-width: 34rem; }
.brand-panel .eyebrow { margin: 0 0 18px; color: var(--mb-accent); font: italic 400 20px/1.3 var(--font-display, var(--access-font)); }
.brand-panel .headline { margin: 0; color: var(--mb-ink); font-family: var(--font-display, var(--access-font)); font-size: 52px; font-weight: 500; line-height: 1.06; letter-spacing: -0.025em; overflow-wrap: anywhere; }
.brand-panel .tagline { max-width: 28rem; margin: 22px 0 0; color: var(--mb-ink-secondary); font-size: 17px; line-height: 1.6; }
@media (min-width: 880px) { .brand-panel { display: flex; } }
@media (prefers-color-scheme: dark) { .brand-panel { border-inline-end: 1px solid var(--mb-border); } }
`;
