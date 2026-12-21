# Saved items, questions and usage

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you ask or answer a question on a metric, save or pin an item, read usage or close a docs gap.

### Saved items, questions and usage

All of these use your own sign-in and the same visibility as the screens.
Pass `--json` for what changed; `--dry-run` on a write shows the diff and sends
nothing. A refusal carries the api's own `code`, `field`, `value`, `rule` and
`suggestion`.

- `mb saved --json` lists your pins, folders and saved items. `mb saved add KIND
  TARGET --folder "Q4 review/Board pack"` files a resource (a folder is an id or
  a path; `/` is the top level), `mb saved move`, `mb saved remove`,
  `mb saved pin` and `mb saved unpin`, and `mb saved folder create|rename|move|delete|restore`.
  Deleting a folder moves its contents to its parent; the answer carries `undo`,
  and `mb saved folder restore --undo-file -` (or the undo JSON as the argument)
  puts the folder back.
- `mb questions --json` lists questions, narrowed by `--for-me`, `--open`,
  `--asked-by-me` and `--resource KIND:KEY`. `mb questions show ID` reads one.
  Before asking, run `mb questions answers metric:dataset.name`: a verified
  answer may already say what the definition leaves out. Ask the owner with
  `mb questions ask metric:dataset.name --title "..." --body-file -`, which
  reads the text from standard input. A question goes to the business owner,
  else the owning team, else the admins.
- `mb questions answer ID --body "..."` posts an answer. `mb questions verify
  ANSWER_ID` marks it as the answer, and `unverify` takes the mark off; the
  assignee, the asker or an admin may, not your own answer unless you are the
  assignee or an admin. Run these only when a person tells you to: they speak
  for that person.
- `mb questions docs ID --request` says a verified answer belongs in the docs.
  The gap appears in the quality list with the answer text and a suggested
  section; `mb questions show ID` carries the same text.
- `mb usage metric dataset.name --json` counts who read a resource in 30 days,
  as numbers only: people, agents, reads, the door they came through and teams
  with at least 3 readers. `mb usage KIND` lists every visible resource of a
  kind. A page opened in the app counts once a visit; up to 0.5.11 a visit
  counted about twice, and the server's own warm-up reads counted as an agent's.
  Those counts are kept, so do not read the drop in page, metric, dataset and
  agent counts at that upgrade as lost readers: people are counted as before.
  As an admin, `mb usage --json --range 30d` returns the Usage report:
  read a lot and documented little, not read in 90 days, searches that found
  nothing with the fix, agent tools and teams. Use it to add missing names in a
  pull request.

### Closing a docs gap

A docs gap closes when the pull request that writes the answer into the docs
lands. Put the trailer in the merged commit message, one question id per line,
as the last paragraph:

```
Explain returns in net sales

Answers-question: 6a1d3c52-0000-4000-8000-000000000001
```

`mb build` reads `Answers-question:` trailers from the commit it builds (a merge
commit also reads the commits it merged) and bakes the ids into the jobs image.
After that commit's publish succeeds, the runner closes each requested gap with
`commit:<sha>`. Ids that are not UUIDs are ignored, at most 1000 count, and a
failed close never fails the publish; the publish step's neighbour `docs_close`
reports what closed. A person can also mark a gap done with
`mb questions docs ID --done`.

The build needs the full git history. In a shallow clone, or a folder without
git, it reads no trailers, prints one line on standard error saying so, and the
gap stays open until a person marks it done.
