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
 * value on :root. A role read below must be listed there, and so is look.css's
 * dark card shadow. A brand that offers light only gives the body no class:
 * its `.dark` holds the roles of a dark rail and of the brand panel, and these
 * pages stay light (page.ts). The sign-in page's brand panel, drawn in the
 * picture's place, is `.dark.night`: it keeps the dark roles in both modes,
 * light only included (the CLI's brand/look.py drawn_modes emits them).
 *
 * mb build measures only some pairs of roles (palettes/rules.py in the CLI), and
 * a palette may blank any other. So all text here sits on a pair it measures:
 * `ink`, `ink-secondary` or `ink-muted` on `page` or `surface`, `accent-ink` on
 * `accent`, `worse` on `surface`, and a hover changes no text's pair. The one
 * exception is the brand panel's eyebrow, `accent` on the dark `surface`, which
 * mb check measures when a brand sets one (brand/check.py) and nothing at
 * start does. The brand panel's headline and line sit on the dark `surface`
 * under the gradient glows, which no rule measures. Over a brand's photo they
 * sit at the panel's foot on the surface at 0.85 (`.photo .hero::before`),
 * the stop mb check measures them on (OVERLAY_DARKEST in brand/check.py);
 * keep the two the same. The overlay is the surface role under opacity and
 * masks, so this file still names no colour of its own. Chromium measures the
 * measured pairs under two hostile palettes (access-css_security_test.ts).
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
    --mb-accent-soft: inherit;
    --mb-previous: inherit;
    --mb-worse: inherit;
    --mb-warning: inherit;
    --mb-gradient-start: inherit;
    --mb-gradient-end: inherit;
    --shadow-card: inherit;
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
.panel p { color: var(--mb-ink-secondary); text-wrap: pretty; }
.panel p.meta { color: var(--mb-ink-muted); }
.panel p b { color: var(--mb-ink); font-weight: 500; }
.panel hr { width: 100%; margin: 0; border: 0; border-top: 1px solid var(--mb-border); }
ul { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
li { display: flex; gap: 10px; color: var(--mb-ink-secondary); overflow-wrap: anywhere; }
li svg { flex-shrink: 0; margin-top: 2px; color: var(--mb-ink-muted); }
.apps { gap: 0; margin-top: 12px; border-top: 1px solid var(--mb-border); }
.apps li { flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 16px; padding: 8px 0; border-bottom: 1px solid var(--mb-border); }
.apps li:last-child { padding-bottom: 0; border-bottom: 0; }
.apps b { color: var(--mb-ink); font-weight: 500; }
.apps p { order: 1; width: 100%; }
.choice { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--radius-pill); background: var(--mb-page); box-shadow: inset 0 0 0 1px var(--mb-border); }
.choice label { position: relative; display: inline-flex; align-items: center; height: 28px; padding: 0 10px; border-radius: var(--radius-pill); color: var(--mb-ink-secondary); font-weight: 400; white-space: nowrap; cursor: pointer; }
.choice input { position: absolute; inset: 0; min-height: 0; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.choice label:has(:checked) { background: var(--mb-surface); box-shadow: 0 0 0 1px var(--mb-input); color: var(--mb-ink); font-weight: 500; }
.choice label:has(:focus-visible) { outline: 2px solid var(--mb-ink); outline-offset: 2px; }
summary { color: var(--mb-ink-secondary); text-decoration: underline; text-underline-offset: 4px; cursor: pointer; }
summary::marker { content: ""; }
summary::-webkit-details-marker { display: none; }
.more { display: grid; gap: 16px; margin-top: 16px; }
.more h2 { color: var(--mb-ink); }
header > img, header > picture > img { display: block; width: 56px; height: 56px; }
button svg { flex: none; }
.split { display: grid; min-height: 100vh; min-height: 100dvh; }
.split > main { max-width: none; margin: 0; padding: 20px clamp(20px, 5vw, 48px) 24px; gap: 0; }
.corner { display: flex; align-items: center; gap: 10px; margin: 0; font-size: var(--type-body); font-weight: 600; }
.corner img { width: 32px; height: 32px; }
.corner.logo img { width: auto; max-width: min(320px, 100%); height: var(--logo-height, 24px); object-fit: contain; object-position: left center; }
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
.trend { position: absolute; inset: 38% 0 0; }
.trend svg { display: block; width: 100%; height: 100%; }
.trend path { fill: none; vector-effect: non-scaling-stroke; }
.trend .grid { stroke: var(--mb-accent); stroke-opacity: 0.12; stroke-width: 1; }
.trend .previous { stroke: var(--mb-previous); stroke-width: 2; stroke-dasharray: 6 6; }
.trend .area { fill: var(--mb-accent); fill-opacity: 0.14; }
.trend .current { stroke: var(--mb-accent); stroke-width: 3; }
.trend .plan { stroke: var(--mb-accent); stroke-width: 3; stroke-dasharray: 2 7; stroke-linecap: round; }
.agent { position: absolute; top: 48px; left: 48px; width: min(62%, 26rem); margin: 0; border-radius: 20px; background: var(--mb-surface); box-shadow: 0 0 0 1px var(--mb-border), 0 30px 60px -30px var(--mb-accent); }
.agent-top { display: flex; justify-content: space-between; gap: 12px; margin: 0; padding: 12px 18px; border-bottom: 1px solid var(--mb-border); color: var(--mb-ink-muted); }
.agent-top b { font-weight: 500; color: var(--mb-ink); }
.agent-top span { font: var(--type-meta) ui-monospace, monospace; }
.agent-body { display: flex; flex-direction: column; gap: 14px; padding: 18px; }
.agent-ask { align-self: flex-end; max-width: 90%; margin: 0; padding: 10px 14px; border-radius: 18px 18px 6px 18px; background: var(--mb-accent); color: var(--mb-accent-ink); }
.agent-steps { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; color: var(--mb-ink-secondary); }
.agent-steps li { display: flex; align-items: baseline; gap: 10px; }
.agent-steps li::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: var(--radius-pill); background: var(--mb-accent); }
.today { position: absolute; left: calc(620 / 700 * 100% - 7px); top: calc(86 / 360 * 100% - 7px); width: 14px; height: 14px; border-radius: var(--radius-pill); background: var(--mb-accent); box-shadow: 0 0 0 6px var(--mb-accent-soft), 0 0 0 7px var(--mb-accent); }
.marks { display: flex; align-items: center; justify-content: center; gap: 12px; }
.tile { display: grid; place-items: center; width: 48px; height: 48px; border: 1px solid var(--mb-border); border-radius: var(--radius-control); background: var(--mb-surface); }
.tile img { display: block; width: 28px; height: 28px; }
.join { width: 40px; border-top: 1px dashed var(--mb-input); }
form { display: flex; flex-direction: column; gap: 8px; }
label { font-weight: 600; }
button, input { width: 100%; min-height: 40px; border: 1px solid var(--mb-input); border-radius: var(--radius-control); background: var(--mb-surface); color: var(--mb-ink); font: var(--type-ui) var(--font-text); }
button { border-radius: var(--radius-button, var(--radius-control)); }
input { border-radius: var(--radius-field, var(--radius-control)); }
button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 0 16px; font-weight: 500; cursor: pointer; }
button:hover { border-color: var(--mb-ink); }
button.primary { margin-top: 4px; border-color: var(--mb-accent); background: var(--mb-accent); color: var(--mb-accent-ink); }
button.primary:hover { border-color: var(--mb-ink); }
.panel + button.primary { margin-top: 16px; }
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
.center { text-align: center; text-wrap: balance; }
footer { display: flex; flex-direction: column; gap: 4px; color: var(--mb-ink-muted); font-size: var(--type-meta); text-align: center; overflow-wrap: anywhere; }
@media (width < 640px) {
  .apps li { flex-direction: column; align-items: stretch; padding: 12px 0; }
  .apps p { order: 0; }
  .choice label { flex: 1 1 auto; justify-content: center; height: 40px; padding: 0 12px; }
}
@media (min-width: 640px) { .beside { grid-template-columns: 1fr 1fr; align-items: start; } }
@media (min-width: 1024px) {
  .split { grid-template-columns: minmax(26rem, 5fr) 7fr; }
  .visual { position: relative; display: block; margin: 12px; overflow: hidden; border-radius: 24px; background: var(--mb-accent-soft); }
}
@media (pointer: coarse) { button, input { min-height: var(--tap); } }
.brand-panel { position: relative; display: none; container-type: inline-size; flex-direction: column; justify-content: space-between; gap: 48px; margin: 12px; padding: 56px 64px; overflow: hidden; border-radius: 24px; background: var(--mb-surface); color: var(--mb-ink); }
.brand-panel::before { position: absolute; inset: 0; background: radial-gradient(120% 90% at 12% 0%, var(--mb-gradient-start), transparent 60%), radial-gradient(120% 110% at 100% 100%, var(--mb-gradient-end), transparent 55%); opacity: 0.5; content: ""; pointer-events: none; }
.brand-panel > * { position: relative; }
.brand-panel > .strip { position: absolute; inset: 0 0 auto; height: 6px; background: linear-gradient(90deg, var(--mb-gradient-start), var(--mb-gradient-end)); }
.brand-panel .hero { max-width: 34rem; margin-top: auto; }
.brand-panel .eyebrow { margin: 0 0 18px; color: var(--mb-accent); font: italic 400 20px/1.3 var(--font-display); }
.brand-panel .headline { margin: 0; color: var(--mb-ink); font-family: var(--font-display); font-size: clamp(36px, 7.2cqi, 52px); font-weight: 500; line-height: 1.06; letter-spacing: -0.025em; overflow-wrap: anywhere; }
.brand-panel .tagline { max-width: 28rem; margin: 22px 0 0; color: var(--mb-ink-secondary); font-size: 17px; line-height: 1.6; }
.brand-panel > .backdrop { position: absolute; inset: 0; }
.backdrop img, .backdrop video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: var(--sign-in-position, 50% 50%); }
.backdrop .scrim { position: absolute; inset: 0; background: var(--mb-surface); opacity: 0.2; }
.backdrop::after { position: absolute; inset: 0; background: var(--mb-surface); opacity: 0.44; content: ""; mask-image: linear-gradient(black, transparent 32%); }
.brand-panel.photo::before { content: none; }
.brand-panel.photo .hero { isolation: isolate; max-width: none; margin: auto -64px -56px; padding: 160px 64px 56px; }
.brand-panel.photo .hero::before { position: absolute; inset: 0; z-index: -1; background: var(--mb-surface); opacity: 0.85; content: ""; mask-image: linear-gradient(to top, black calc(100% - 160px), transparent); }
.brand-panel.photo .headline { max-width: 34rem; }
.brand-panel > .motion { position: absolute; width: 1px; height: 1px; min-height: 0; margin: 0; padding: 0; border: 0; opacity: 0; clip-path: inset(50%); }
.brand-panel > .motion-toggle { position: absolute; z-index: 1; right: 24px; bottom: 24px; display: grid; place-items: center; width: 40px; height: 40px; border-radius: var(--radius-pill); background: var(--mb-surface); box-shadow: inset 0 0 0 1px var(--mb-ink-muted); color: var(--mb-ink); cursor: pointer; }
.motion-toggle span { display: grid; }
.motion-toggle svg { fill: currentColor; }
.motion-toggle .hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.motion:checked + .motion-toggle .pause, .motion:not(:checked) + .motion-toggle .play { display: none; }
.motion:focus-visible + .motion-toggle { outline: 2px solid var(--mb-ink); outline-offset: 2px; }
.brand-panel:has(.motion:checked) video { visibility: hidden; }
@media (prefers-reduced-motion: reduce) { .backdrop video, .brand-panel > .motion, .brand-panel > .motion-toggle { display: none; } }
@media (min-width: 1024px) {
  .brand-panel { display: flex; }
  .split:has(> .brand-panel.flush) { grid-template-columns: 1fr 1fr; }
  .brand-panel.flush { margin: 0; border-radius: 0; }
}
`;
