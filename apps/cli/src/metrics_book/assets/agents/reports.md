# Reports and checking what people see

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a report, a brand, a theme or any screen people see.

For reports:

- Put a non-empty `<meta name="description" content="...">` in the report's
  `<head>`. `mb check` refuses a missing description as `report.no_description`.
  An optional `og:image` meta tag must name an absolute HTTPS URL.
- A report is an anfra Data App. `mb help reports` covers its file, the
  palette, the checks and how to add an interaction.
- A report saves, reads back and opens an entity page as a `custom` block does,
  with `mb.action`, `mb.records` and `mb.open`, and only what `actions`,
  `records`, `link` and `links` in its `_meta.yaml` entry declare. `mb.actions`
  names the actions the person may run. A script's save asks the person to
  confirm every hide and every action with `confirm: true`, in a report and in a
  block. Write record text with `textContent`: people typed it.
- For what a reader can do (pick dates, filter, drill, compare, save a view),
  start from [anfra's interaction gallery](https://anfra.ai/interaction-patterns/interaction-gallery.html),
  by Holistics. It publishes no licence: link to it, and commit the report
  you build, never its prompts.

### Check what people see

Building anything people see starts with `mb help kit`: every size, space,
corner and colour is a `--mb-` token, never a literal.

A brand, theme, page, report or screen change is done only once you have
seen it running. Start the stack with `mb dev up --json` (in Claude Code,
the `stack` entry of `.claude/launch.json` with the preview tools), sign in
with the development sign-in, and open every screen the change touches at
1920, 1280, 768 and 375 wide, in light and dark. Read the console, use the
changed flow as a person would, and say what you checked and what you could
not. Without a browser, read the PNGs of `mb brand preview`, made from your
files; `mb page preview --png` and `mb reports preview` show only what a
deployment rendered. In full: `mb help preview`.
