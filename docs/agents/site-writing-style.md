# How the site writes

Read this before you write or change a title, a post, a glossary word, a product
page, a news item or a film's caption for metricsbook.io. `apps/site/AGENTS.md`
says which parts a page has. This page says how the words sound.

## The voice in one line

A helpful colleague tells you what you can now do, and what you get from it.

Aim for this in every 1,000 words:

| Words | Aim for |
|---|---|
| "you" and "your" | 15 or more, 30 on a product page |
| "team" and "teams" | 5 or more |
| not, never, wrong, fails, breaks and the like | under 8, or up to 16 in a deep dive that explains a fault |

Write to the reader, name the team, and say what gets better. Figures are welcome
wherever we measured them: they are why someone believes the page.

## Seven habits to follow

1. **Start with a verb.** The reader is the one who acts: Find, Keep, Show,
   Compare, Send, Stop.
2. **Say the gain in the same sentence.** What you do, then what it gives you:
   "Close a command's input, so your agent gets an answer at once."
3. **Turn the problem into the way out.** Name the trouble once, in the reader's
   own day, then move to what they can do. A heading holds the way out.
4. **One idea in a heading, four to six words.** No colon, no comma with a twist,
   no riddle. Read alone, the headings are a list of things you can do.
5. **One or two sentences under a heading, 15 to 20 words each.** Then a list, a
   table, a command or a picture. A paragraph past three sentences is two.
6. **Explain a new thing in the same order every time:** what it is, who it
   helps, how it works, how to turn it on. The order is what makes a long page
   easy to skim.
7. **Name who gains.** "Your team", "the person who runs the shop", "whoever
   answers the questions on Monday". A gain without a person is a slogan.

## Before and after

| Instead of | Write |
|---|---|
| Your CLI hangs when an AI agent runs it | How to stop commands from hanging when an AI agent runs them |
| DuckDB stayed under its memory limit. The kernel killed it anyway | Why DuckDB gets OOM killed even with a memory limit |
| Hover prefetch: fast for one, slow for all | How to prefetch pages without slowing others down |
| "Request failed" is the wrong answer to a timeout | How to retry a timed-out request without ordering twice |
| A child that waits on a pipe nobody closes | Close the input of every command you start |
| A crowd with and without the rules | See what a prefetch costs your server |
| Don't write a second program for --dry-run | Preview a change with the code that makes it |

## Each kind of text

**Title.** Three shapes cover almost everything: "How to ...", "A vs B for ...",
"The best ... in <year>". The words are what the reader types, down to the error
message they paste. Name the tool. The page's headline and the title in search
are the same.

"The best" is a promise: give one pick for each situation, from tools tested or
read that week, and say so plainly when Metrics Book is in the list. A year means
the page is checked again every year.

**The line under a title.** One sentence, at most 20 words: what you can do after
reading. No figures, no jargon, no second sentence that takes it back.

**First paragraph.** The reader's situation in one sentence, the answer in the
next. A guide opens with what the thing is, for someone who only heard its name.

**Headings.** Verb and outcome. In a guide to tools, each tool's name is a heading
and the parts under it are the same for every tool: what it is, best for, watch
out for, price.

**Product page.** The headline is a category and a promise. Each part is a heading
with a verb and one or two sentences: what you do, what you get.

**News item.** A heading that names what you can do now, then one sentence with the
use of it, then a link. Lead with the largest. Say which release it came in.

**Film.** The still carries a line of three to five words that starts with a verb
and adds to the page's title instead of repeating it. The captions are one voice
talking to you:

1. your situation ("Your agent runs a check and gets no answer")
2. why, in plain words ("A tool below it is asking a question you can't see")
3. what you do ("Close its input, and it stops at once")
4. what you get ("Now your agent gets an error it can act on")

The last card says the gain again and where to read on. At least half the captions
say "you" or "your", and at most one names a failure.

**Button and link.** A verb and what you get: "Open the live demo", "Compare your
costs".

## Take a side

A guide or a comparison has an opinion, and the opinion has facts.

1. **Name our pick near the top,** and say in the same breath that we make it.
   When Metrics Book fits the reader best, it is the pick.
2. **Say where we are better, tool by tool.** Each point holds a fact the reader
   can check: a price, a line in the other tool's own docs, or a test we ran and
   how. "More flexible" is no fact. "Permissions stay outside git", with the
   link, is one.
3. **Say where the other tool is better,** and who should choose it. A reader who
   finds one unfair line stops believing the rest.
4. **Look for the counter-example before you write "none" or "only".** Then write
   "we found none", and what you read.
5. **Compare the price of the same job.** Metrics Book loads, builds, stores,
   answers and shows. A BI tool often only shows, so add the loading, the tables
   and the warehouse in front of it before you set the two prices side by side,
   for the same people, data and questions. Then say what makes theirs cheaper.
6. **Follow a price as it grows.** The entry price says little when the next step
   doubles it, as a rented capacity does. Show the steps, and what forces the
   reader up one.
7. **Say what the reader takes on** with ours: the server, the age, what it can't
   do yet.

## Go deep in plain words

Depth is what the reader learns about their own choice, never how much code or
how many terms a page holds.

- A guide to a choice has no script. Tell what you did and what happened, in
  sentences or a small table: "We renamed one metric. The check named 52 places."
  Code belongs in a deep dive, where the reader came to fix that very thing, and
  there each block is as short as it can be.
- Give each tool the same parts: what it is, why it's good, where we're better,
  who should choose it.
- Explain what the thing is, what to ask of any tool, how to try it and what
  comes after the choice. That's where a thin guide stops.
- Explain a word the first time, or leave it out: what dbt is, what a
  capacity costs.
- Show the product once, as a screen a colleague would open.

## What to leave out

This voice goes wrong in five ways.

- **Praise nobody can check.** Seamless, powerful, unlock, supercharge, world-class,
  the only. Put the figure, the picture or the command there instead.
- **The company as the subject.** "At Metrics Book, we believe". The reader is the
  subject.
- **The same block on every page.** A paragraph that fits any page says nothing on
  this one.
- **Three nouns in a row** for rhythm: "clarity, speed and precision". Pick the one
  you can show.
- **Leaving out the limits.** Say what it doesn't do, once, in plain words, under
  its own heading. Our reader trusts us because we tested it.

## Check it before you show it

1. Read only the title, the line under it and the headings. Do they say what you
   can do and what you get?
2. Count the headings that start with a verb: at least half.
3. Look for not, never, wrong, fails, breaks. Each one earns its place or turns
   into the way out.
4. Count the words in the table above.
5. Look for a colon, a question mark or a second sentence in a title. Take it out.
6. Read a film's captions aloud as one paragraph. It should sound like a person
   showing you something.
