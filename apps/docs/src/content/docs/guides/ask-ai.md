---
title: Ask AI in search
description: Let people type a question and get one governed chart back, choose the provider and set what it may spend.
---

Search finds the chart a page already has. **Ask AI** is for the question that no page answers. A person types it, presses **Ask AI** and gets one chart, table or number under a line that says how the question was read.

It is off until a project turns it on.

## What a person sees

| Answer | What stands with it |
| --- | --- |
| A block a page has | "On Operations and returns", and a link that opens the page at that block |
| A new block | "Made for this question. Nobody has reviewed it.", and **Copy as page block** |
| Only part of the question | what is missing, such as "Customer acquisition cost is not split by Channel" |
| No answer | why, and the metrics and pages worth opening instead |

Every answer says what was read: the metric, the split, the values, the period and the comparison. **Read that line first.** A model can pick the wrong metric, and the line is where you see it. **Yes** or **No** under the block tells the project whether the answer was right.

Nothing is asked before the button is pressed. Typing, Enter and a link that opens search with words in it only search.

A new block is not saved. **Copy as page block** gives it as YAML, to hand to whoever maintains the pages or to their agent. A block from a page can be added to Your space as always.

## What leaves your deployment

The question as typed goes to the provider you choose, with the names of the pages, blocks and metrics that this person may see, their questions and the first sentence of each definition.

No figure, no result, no stored value, no owner and nothing about who is asking goes with it. Metrics Book does not store the question. A question can hold a name, because a person can type one.

The model sends back references to that list, never a sentence or a number. The figures are then read as on any page, with the person's own access, row rules and masks, and each read is in the audit log.

## Turn it on

1. Name the provider and the model in `stack.yml`:

   ```yaml
   ask_in_search:
     provider: anthropic
     model: claude-sonnet-5-6
   ```

   | Provider | Models | Key |
   | --- | --- | --- |
   | `anthropic` | `claude-sonnet-5-6`, `claude-haiku-5-5` | `ANTHROPIC_API_KEY` |
   | `openai` | `gpt-6-luna` | `OPENAI_API_KEY` |
   | `gemini` | `gemini-3.8-flash`, `gemini-3.5-flash-lite` | `GEMINI_API_KEY` |

   Add `name: Mira` to give the assistant a name of your own, up to 24 characters. The button then says **Ask Mira**, and the line under it says that Mira is an AI. Without a name it says **Ask AI**.

   We have measured the two Claude models with real questions. OpenAI and Gemini follow the same rules and are tested without real calls, so try them on your own questions first.

2. Let somebody use it, with a policy in `access/policies/`. Without one, nobody may, and `mb check` says so. This one lets analysts and admins ask:

   ```yaml
   apiVersion: api.cerbos.dev/v1
   resourcePolicy:
     resource: ask_in_search
     version: default
     rules:
       - actions: [use]
         effect: EFFECT_ALLOW
         roles: [admin, analyst]
         condition:
           match:
             expr: P.attr.principal_kind == "person"
   ```

3. Set the provider's key as a secret with `mb secrets set`. Without it, people see no button.

4. Run `mb check`, open a pull request and deploy.

Only a person in their own browser session can ask. A service account, a connected AI tool, `mb` and an admin viewing as somebody else cannot. A deployment that is open without a sign-in cannot turn it on. The public demo shows a few prepared questions in its place, and asks no model.

## Set what it may spend

A new project starts with these limits, in US dollars:

| Limit | Starts at |
| --- | --- |
| The project, a day | 1 |
| The project, a month | 10 |
| Each person, a month | 2 |

They cover all AI spend, the embeddings of search too. A question costs about USD 0.04 with `claude-sonnet-5-6` on the sample shop. At a limit the button's place says so, and when questions start again. Search goes on.

An admin sees the spend and changes the limits in **Settings > AI spending**, or with `mb`:

```bash
mb ask limits show
mb login --scopes limits:write --url https://metrics.example.com
mb ask limits set --project-month 25 --dry-run
mb ask limits set --person alex@example.com --month 5
```

An amount of 0 turns questions off, and `none` means no limit. The write grant lasts at most one hour. An agent changes a limit only when a person tells it to. [CLI reference](/docs/reference/cli/commands/#ask-limits)

## Get better answers

The model chooses from what your definitions say:

- **Questions on blocks.** Write what each block answers in its `about:`. Those lines decide which block is found. [Build Pages](/docs/guides/pages/)
- **Splits.** A metric is split only by the dimensions in its `Read it by` line and its breakdowns. A question by any other field gets "is not split by". [Document metrics and models](/docs/guides/catalog/)
- **Other words.** "Also called" on a metric and `also_called` on a value let people use their own words.
