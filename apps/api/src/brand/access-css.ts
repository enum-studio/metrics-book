/**
 * The stylesheet of the sign-in, consent and device pages, served at
 * /brand/access.css (routes.ts). Sizes and radii are @enum-studio/tokens'
 * (tokens.css) under the app's round corners (data-corners="round"), so a card,
 * a field and a button have the SPA's shapes, and every colour is a role of the
 * project's palette. The project's look.css, read after this file (page.ts),
 * replaces the radii, fonts and card shadow a project sets, as it does in the
 * SPA. The sign-in page's split layout keeps pill buttons and fields whatever
 * the look's control radius, on purpose: its one column of actions reads as a
 * set of choices, not a form among cards. In the code rather than a file, so it
 * ships with the build and a project cannot replace it.
 *
 * palette.css keeps the dark roles under `.dark`, which the SPA sets from a
 * script. These pages run none, so their <body class="dark"> always holds the
 * dark roles, and outside dark mode each one read here is handed back to the
 * value on :root. A role read below must be listed there.
 *
 * mb build measures only some pairs of roles (palettes/rules.py in the CLI), and
 * a palette may blank any other. So all text here sits on a pair it measures:
 * `ink`, `ink-secondary` or `ink-muted` on `page` or `surface`, `accent-ink` on
 * `accent`, `worse` on `surface`, and a hover changes no text's pair. Chromium
 * measures that under two hostile palettes (access-css_security_test.ts).
 */
export const ACCESS_CSS = `:root {
  color-scheme: light dark;
  --type-title: 28px;
  --type-heading: 18px;
  --type-body: 15px;
  --type-ui: 13px;
  --type-meta: 12px;
  --radius-control: 10px;
  --radius-card: 14px;
  --radius-pill: 9999px;
  --shadow-card: none;
  --tap: 44px;
  --measure: 32rem;
  --font-text: system-ui, sans-serif;
  --font-display: var(--font-text);
}
@media not (prefers-color-scheme: dark) {
  .dark {
    --mb-page: inherit;
    --mb-surface: inherit;
    --mb-ink: inherit;
    --mb-ink-secondary: inherit;
    --mb-ink-muted: inherit;
    --mb-border: inherit;
    --mb-input: inherit;
    --mb-accent: inherit;
    --mb-accent-ink: inherit;
    --mb-accent-soft: inherit;
    --mb-previous: inherit;
    --mb-worse: inherit;
    --mb-warning: inherit;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--mb-page); color: var(--mb-ink); font: var(--type-ui)/1.5 var(--font-text); }
main { display: flex; flex-direction: column; gap: 24px; width: 100%; max-width: var(--measure); margin: 0 auto; padding: clamp(32px, 10vh, 96px) 20px 48px; }
main:has(.beside) { max-width: 38rem; }
header { display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; overflow-wrap: anywhere; }
h1 { margin: 0; font-family: var(--font-display); font-size: var(--type-title); line-height: 1.2; font-weight: 600; letter-spacing: -0.01em; text-wrap: balance; }
h1.asks { font-size: var(--type-heading); line-height: 1.4; }
h2 { margin: 0 0 8px; font-size: var(--type-ui); font-weight: 600; }
p { margin: 0; }
a { color: var(--mb-ink); text-underline-offset: 4px; }
code, pre, .mono { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
.quiet { color: var(--mb-ink-secondary); font-weight: 400; }
.meta { color: var(--mb-ink-muted); font-size: var(--type-meta); }
.problem, .warning { padding: 12px 16px; border: 1px solid; border-radius: var(--radius-control); background: var(--mb-surface); }
.problem { border-color: var(--mb-worse); color: var(--mb-worse); }
.warning { border-color: var(--mb-warning); text-align: left; }
.panel { display: flex; flex-direction: column; gap: 16px; padding: 24px; border: 1px solid var(--mb-border); border-radius: var(--radius-card); background: var(--mb-surface); box-shadow: var(--shadow-card); }
.panel.dev { gap: 12px; border-style: dashed; border-color: var(--mb-input); background: none; box-shadow: none; }
.panel.dev .meta { margin-top: -4px; }
.panel hr { width: 100%; margin: 0; border: 0; border-top: 1px solid var(--mb-border); }
ul { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
li { display: flex; gap: 10px; color: var(--mb-ink-secondary); overflow-wrap: anywhere; }
li svg { flex-shrink: 0; margin-top: 2px; color: var(--mb-ink-muted); }
header > img, header > picture > img { display: block; width: 56px; height: 56px; }
button svg { flex: none; }
.split { display: grid; min-height: 100vh; min-height: 100dvh; }
.split > main { max-width: none; margin: 0; padding: 20px clamp(20px, 5vw, 48px) 24px; gap: 0; }
.corner { display: flex; align-items: center; gap: 10px; margin: 0; font-size: var(--type-body); font-weight: 600; }
.corner img { width: 32px; height: 32px; }
.column { display: flex; flex: 1; flex-direction: column; justify-content: center; gap: 24px; width: 100%; max-width: 22rem; margin: 0 auto; padding: 40px 0; }
.column header { align-items: flex-start; text-align: left; }
.column .center { text-align: left; }
.split footer { align-items: flex-start; text-align: left; }
.split button, .split input { min-height: 44px; border-radius: var(--radius-pill); }
.split input { padding: 0 18px; }
.sign-in { display: flex; flex-direction: column; gap: 16px; }
.sign-in form { gap: 10px; }
.sign-in button { border-color: var(--mb-border); }
.sign-in button:hover { border-color: var(--mb-input); }
.split .panel.dev { gap: 12px; padding: 0; border: 0; }
.divider { display: flex; align-items: center; gap: 12px; margin: 0; }
.divider::before, .divider::after { content: ""; flex: 1; border-top: 1px solid var(--mb-border); }
.visual { display: none; }
.visual::before, .visual::after { content: ""; position: absolute; inset: 0; pointer-events: none; }
.visual::before { background: radial-gradient(70% 60% at 12% 8%, var(--mb-accent), transparent 70%); opacity: 0.3; }
.visual::after { background: radial-gradient(60% 50% at 88% 6%, var(--mb-accent), transparent 70%); opacity: 0.08; }
.sheet { position: relative; z-index: 1; width: min(80%, 30rem); margin: 0; border-radius: 20px; background: var(--mb-surface); box-shadow: 0 0 0 1px var(--mb-border), 0 40px 70px -40px var(--mb-accent); }
.sheet-top { display: flex; justify-content: space-between; gap: 12px; margin: 0; padding: 14px 20px; border-bottom: 1px solid var(--mb-border); color: var(--mb-ink-muted); }
.sheet-top b { font-weight: 500; color: var(--mb-ink); }
.sheet-top span { font: var(--type-meta) ui-monospace, monospace; }
.sheet-body { display: flex; flex-direction: column; gap: 16px; padding: 20px; }
.me { align-self: flex-end; max-width: 88%; margin: 0; padding: 11px 16px; border-radius: 18px 18px 6px 18px; background: var(--mb-accent); color: var(--mb-accent-ink); }
.steps { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; color: var(--mb-ink-secondary); }
.steps li { display: flex; align-items: baseline; gap: 12px; }
.steps li::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: var(--radius-pill); background: var(--mb-accent); }
.answer { display: flex; align-items: flex-end; gap: 6px; height: 112px; padding-top: 8px; border-bottom: 1px solid var(--mb-border); }
.answer i { flex: 1; height: 40%; border-radius: 3px 3px 0 0; background: var(--mb-previous); opacity: 0.45; }
.answer i:nth-child(n + 7) { background: var(--mb-accent); opacity: 1; }
.answer i:nth-child(2) { height: 52%; }
.answer i:nth-child(3) { height: 46%; }
.answer i:nth-child(4) { height: 60%; }
.answer i:nth-child(5) { height: 55%; }
.answer i:nth-child(6) { height: 68%; }
.answer i:nth-child(7) { height: 62%; }
.answer i:nth-child(8) { height: 74%; }
.answer i:nth-child(9) { height: 70%; }
.answer i:nth-child(10) { height: 84%; }
.answer i:nth-child(11) { height: 80%; }
.answer i:nth-child(12) { height: 96%; }
.marks { display: flex; align-items: center; justify-content: center; gap: 12px; }
.tile { display: grid; place-items: center; width: 48px; height: 48px; border: 1px solid var(--mb-border); border-radius: var(--radius-control); background: var(--mb-surface); }
.tile img { display: block; width: 28px; height: 28px; }
.join { width: 40px; border-top: 1px dashed var(--mb-input); }
form { display: flex; flex-direction: column; gap: 8px; }
label { font-weight: 600; }
button, input { width: 100%; min-height: 40px; border: 1px solid var(--mb-input); border-radius: var(--radius-control); background: var(--mb-surface); color: var(--mb-ink); font: var(--type-ui) var(--font-text); }
button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 0 16px; font-weight: 500; cursor: pointer; }
button:hover { border-color: var(--mb-ink); }
button.primary { margin-top: 4px; border-color: var(--mb-accent); background: var(--mb-accent); color: var(--mb-accent-ink); }
button.primary:hover { border-color: var(--mb-ink); }
input { padding: 0 12px; }
input:hover { border-color: var(--mb-ink); }
input::placeholder { color: var(--mb-ink-muted); }
input.code { font-family: ui-monospace, monospace; font-size: var(--type-heading); letter-spacing: 0.2em; text-align: center; text-transform: uppercase; }
p.code { font-family: ui-monospace, monospace; font-size: var(--type-title); letter-spacing: 0.2em; }
:focus-visible { outline: 2px solid var(--mb-ink); outline-offset: 2px; }
pre { margin: 0; padding: 12px; border: 1px solid var(--mb-border); border-radius: var(--radius-control); background: var(--mb-surface); white-space: pre-wrap; }
.beside { display: grid; gap: 16px; }
.redirect { display: flex; flex-direction: column; align-items: center; gap: 4px; text-align: center; }
.redirect .mono { max-width: 100%; }
.redirect .address { padding: 6px 12px; border: 1px solid var(--mb-border); border-radius: var(--radius-pill); background: var(--mb-surface); }
.center { text-align: center; }
footer { display: flex; flex-direction: column; gap: 4px; color: var(--mb-ink-muted); font-size: var(--type-meta); text-align: center; overflow-wrap: anywhere; }
@media (min-width: 640px) { .beside { grid-template-columns: 1fr 1fr; align-items: start; } }
@media (min-width: 1024px) {
  .split { grid-template-columns: minmax(26rem, 5fr) 7fr; }
  .visual { position: relative; display: grid; place-items: center; margin: 12px; overflow: hidden; border-radius: 24px; background: radial-gradient(60% 60% at 92% 96%, var(--mb-surface), transparent 70%), var(--mb-accent-soft); }
}
/* In dark the glow mixes the accent into the surface, as the website's does,
   so the panel glows instead of turning into a coloured block. */
@media (prefers-color-scheme: dark) {
  .split .visual { background: var(--mb-surface); }
  .visual::before { opacity: 0.32; }
  .visual::after { background: var(--mb-accent); opacity: 0.1; }
}
@media (pointer: coarse) { button, input { min-height: var(--tap); } }
`;
