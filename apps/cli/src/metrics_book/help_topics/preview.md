# Check a change people see, in a browser

A change to the brand, the theme, a page, a report or a screen is done only
when you have seen it running and used it. Tests and `mb check` prove the
files; they do not prove how it looks.

## Run the stack

```bash
mb dev up --json
```

It prints `url`, the app on this machine. Sign in at `/sign-in` with the
development sign-in: the dev admin's email is filled in and there is no
password. `mb dev down` stops the stack.
`MB_DEV_PORT` fixes the port when a tool needs to know it first.

- Claude Code: `.claude/launch.json` (written by `mb init` and `mb upgrade`)
  has a `stack` entry that runs exactly this. Start it with the preview
  tools, which open the app in a browser you can read and click.
- Codex, Cursor and others: run the command, then open `url` in the browser
  tool you have.

## Check it

1. Open each screen the change touches, and the sign-in page if the brand
   changed.
2. Look at it at 1920, 1280, 768 and 375 pixels wide, in light and in dark
   (each mode `brand.modes` offers). Below 1024 tables become cards; nothing
   may scroll sideways.
3. Read the browser console: no errors, no refused requests.
4. Use the changed flow as a person would: click, filter, sign in, submit,
   and see the result.
5. Read your screenshots before you say it looks right.

`mb kit preview <page or report> --json` takes these shots for you on the
running stack: every size in each mode, with measurements of contrast, text
size, overflow, cut text, targets, chart labels and console errors
(`mb help kit`). Read its PNGs as you would your own screenshots.
`mb page preview <page> --width <px> --json` is that shot of a page at one width,
375, 768, 1280 or 1920 (`mb help layouts`).
`mb shell preview --json` does the same for the navigation, and tests it with the
keyboard, with 40 entries and with none (`mb help parts nav`).

With no browser, read the brand's PNGs, which are made from the files here:

```bash
mb brand preview --png .metrics_book/state/brand --json
```

`mb page preview --png` and `mb reports preview` download what a deployment
rendered, not your local edits: use them to check a deployed change.

When you report the change, say what you checked, at which widths and modes,
and what you could not check.
