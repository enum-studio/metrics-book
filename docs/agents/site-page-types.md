# Product news, customer stories and tools

Read this before you build or write product news, a customer story or a page
under Tools. `docs/agents/site-writing-style.md` says how the words sound. This
page says what each kind is for, its parts in order, and what has to be true
before one goes out.

## Product news: `/news/<month>-<year>/`

One page a month, for someone who wants to know what they can do now. The
changelog stays the full list. This page picks.

A month is one file, `apps/site/src/content/news/<month>-<year>.yml`, and
`src/content.config.ts` says which parts it has. `/news/` lists every month by
itself.

1. The headline: the one thing a reader can do now that they couldn't before, in
   four to seven words. The page's `title` is "What's new in <month> <year>".
2. One or two sentences that name the two or three largest things.
3. A large capture of the demo as it looks now.
4. Two to five large items, the best first. Each one has:
   - A heading in two short sentences, the second one in green. The first says
     what you do or see, the second what you get. "See it. Act on it."
   - One or two sentences with the use of it.
   - A picture: a film or a capture that the site has, a picture of its own in
     `public/news/<month>-<year>/`, or a drawing.
   - Two to four points. Each opens with a few bold words that make sense alone,
     then one or two sentences.
   - The release it came in, and one link.
5. "And there's more": three to six small items, a heading and one or two
   sentences each.
6. "Before you upgrade", when a release breaks something or closes a security
   hole: what to know first, by release.

- Everything on it is in a release that is out. A test holds each release to the
  changelog.
- Read the changelog's own entry and the guide it links before you write an item.
  Say what is off until somebody turns it on, and where the demo differs from a
  project of the reader's own.
- A small fix belongs in the changelog alone.
- A letter from a person goes on the page only when that person wrote it or said
  yes to the words.
- Draw the shared picture with `uv run python apps/cli/scripts/site_social.py`,
  and add the page to the lists in `test_phone.py` and `test_theme.py`.

## Customer story: `/customers/<name>/`

It shows a reader someone like them, and what changed. The title is
"How <customer> <did what>", with a figure in it when there is a good one.

1. The customer's name and logo, and the day the story was last checked.
2. The title.
3. Three results in large type, each with a line under it.
4. Two or three sentences on who the customer is and what their day looked like.
5. **The results:** three or four points. Each starts with a verb and says how it
   was measured.
6. **The goal:** what they wanted, in their words.
7. **The solution:** three to five steps in the order they happened. Each heading
   is a verb and what it gave them.
8. A quote for every second step, with name and role.
9. **What was hard:** the part that took longer than planned.
10. **What's next.**

Beside the text: industry, size, and the tools they use with their logos.
`/customers/` is a card per story: logo, industry, size, title and tools.

Before it is written, all of these are in hand:

- The customer's written yes to being named, to the logo and to the final text.
- Every figure with who measured it, over which days, and what it was before.
- Every quote approved word for word by the person who said it.
- Nothing from their data, code or screens that they haven't cleared.

No customer named means no story. We don't write "a large retailer".

## Tools: `/tools/<name>/`

Each one gives the reader something to use in their own company. They open
without an email address.

| Page | What the reader gets | What it needs |
|---|---|---|
| Cost calculator | Their yearly cost today beside ours, from people, warehouse and tools | The prices and sums behind the cost page, `apps/docs/src/data/cost-comparison.json`. The sum is shown, and a price carries the day it was read |
| Evaluation guide | A list of questions to test any BI tool with, and how to score the answers | Questions that a rival can win. Ours are marked where the answer is no |
| Business case | One page to hand to whoever approves the money, filled in from the calculator | The reader's own figures. No gain we can't show |
| Comparison guide | A table to send to vendors | `/compare/` has the content. This is the same as a file to fill in |

A "state of" report is written only from data of our own, from many people.
