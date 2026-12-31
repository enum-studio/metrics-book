# Films on metricsbook.io

Read this before you make or change a film on the site. `apps/site/AGENTS.md`
has the site's other rules, and `docs/agents/site-writing-style.md` says how a
caption sounds. The paths here are in `apps/site/`.

## A film of the demo's screens

1. Pick one question a visitor has, and a page it belongs on. Tell it in four
   or five captions and under 35 seconds. The first shot is the action, never a
   logo.
2. Show only what is real: the demo's own screens, and an agent's or `mb`'s own
   words from a run you made. Shorten, never invent, and say in the film's
   `note` in `src/lib/films.ts` what was cut or drawn.
3. Add its pictures to `scripts/films/captures.py` and its shots to
   `scripts/films/shots.py`. Look at both cuts with `films.py --stills 2,8,14`
   before you render, then at one frame a second of the finished film.
4. Add its still to `scripts/films/stills.json` and draw it with
   `scripts/films/stills.py <film>`. It has the same `hook` and `art` as a
   story's (point 4 below), with only figures and words that the film shows.
5. Write its steps in `src/lib/films.ts`, put `<Film />` on the page and name
   it in `src/pages/test_films.py`. In a post or a glossary word it is
   `<Film film="..." title="..." />` on a line of its own, under a sentence that
   says what to look for. The steps are for screen readers and search engines
   and never on screen. What a visitor must know, such as "sample data" or
   "shortened", goes on the film's last card.
6. A film can stand on more than one page, under a headline that fits that page.
   Its `page` in `films.ts` is the one search engines get its data from.
7. Each cut is written twice: AV1, which most browsers play, and H.264 for the
   rest. A page loads one still and no film until someone presses play.
8. Git keeps every version for good, and a film is 1 to 5 MB. Commit it when it
   is finished, and make it again when its screen has changed so much that a
   visitor would not know it, not for each release.

## A post told as a film

A post or a glossary word opens with a short film of its own example, a story:
no screen, only its commands, tables and numbers. One file makes it,
`src/films/<slug>.json`, and the page shows it without a line in the text.

1. Find the one surprise the page is about and tell only that, in 4 to 7
   captions and 14 to 32 seconds. The captions follow
   `docs/agents/site-writing-style.md`: the reader's situation, why, what to do,
   what they get. The first beat is already the action, and the
   last one shows the fix working. An example to copy:
   `src/films/daily-limit-two-clicks.json`.
2. Every number and output is the page's own. Say in `note` where it was run or
   that it is made up, and what was shortened. Change the story when the page's
   numbers change.
3. A scene is `code`, `table`, `bars`, `cards`, `steps` or `lanes`; the head of
   each function in `scripts/films/stories.py` says what goes in. Pick what fits
   this story, so that two films in a row don't look the same. Nobody sets a
   time: a beat stays as long as it takes to read.
4. `still` is the thumbnail, on the page and on every card that links to it. Its
   `hook` is a line of three to five words that starts with a verb and adds to
   the page's headline instead of repeating it. Its `art` is one idea in three to
   seven large pieces: icons, tiles, words, arrows and one mark for where to
   look. `scripts/films/art.py` says what a piece takes. A stranger should get it
   in a second at the size of a phone. The icons are Lucide's (ISC license),
   copied into `scripts/films/icons.json`.
5. Draw it: `films.py <empty folder> <slug> --stills 3,9,15` to look, then
   without `--stills`, then `stills.py <slug>`. Both refuse a text that doesn't
   fit. Look at both cuts before you commit. A story is one H.264 file a cut,
   because it is small as it is.
