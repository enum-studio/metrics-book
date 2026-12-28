# Ask AI in search picks a block and writes nothing

Decided 23 December 2026, by the maintainer. The design, the measurements and
the sources: `docs/specs/2026-12-23-ask-in-search.md`.

Search finds the chart a page already has. Ask AI is for the question that no
page answers: a person presses a button, and a model picks one block a page has,
or puts one together from governed metrics and their declared splits.

| Decision | It stops being right when |
|---|---|
| **Search first.** Typing, Enter and a link with a question in it send nothing to a model. Only the button does. | people press it on nearly every search |
| **One question, one answer.** No follow-up, no history, no chat. An agent over MCP is the assistant for longer work. | most questions are asked again with one word changed |
| **The model answers in references, never in words or numbers.** It picks lines from a list, in one fixed shape, and the app writes every sentence. So it cannot state a wrong number, make a link or follow an instruction hidden in a text. | never, while a reader cannot tell the app's words from a model's |
| **No figure leaves.** The provider gets the typed question, names, labels and first sentences of definitions. It gets no result, no stored value, no owner, no tag and nothing about who asks. | the project hosts its own model; then the reason is only cost |
| **The api builds the block and Cerbos decides each query,** as for a page. A metric is split only by what its definition declares. | the semantic layer can prove a split by itself |
| **A new block is not saved.** A person copies it as YAML and it reaches a page through a pull request (rule 6). | the same questions are asked again and again and no page takes them up |
| **Off by default, and allowed by a policy.** Without `ask_in_search` in `stack.yml` no route, key or outbound call exists. Never beside anonymous access. | a demo needs real questions answered, with limits of its own |
| **An open demo shows prepared questions instead.** Its assistant is called Mira. The api holds five questions of the sample shop (`apps/api/src/ask/prepared.ts`): four that a page answers and one that no data can. It makes each answer as it makes one from a model's reply, from what the visitor may see. One route opens for it, a read that takes no input. No model is asked, nothing is stored or spent, and the page says so. A project cannot set these questions. | a project wants prepared questions of its own |
| **One spending limit for all AI,** in the database, changed by a person in the app or with `mb`: USD 1 a day and 10 a month for the project, 2 a month for each person. Each call is held against it before it is sent. | a second use of AI needs a budget of its own |
| **A project may name the assistant** (`ask_in_search.name`). The name stands on the button, in the line that says it did not answer and on AI spending. The line under the button then says that it is an AI, since a person's name does not. The model never gets the name. | the model writes sentences of its own |
| **The project chooses the provider: Claude, OpenAI or Gemini.** Claude Sonnet 5.6 is the default we suggest, as the one that passed our questions. | a cheaper model passes the same questions |
| **OpenAI and Gemini are tested against stand-ins only.** No real call has been made to either. | somebody runs the questions of the spec's "Acceptance" with their own key |

A copied block and the page rules are held together by
`apps/cli/tests/page_catalog/test_ask_blocks.py`: every block Ask AI can make of
the sample shop passes `mb check` as a page file and builds to the same block.

We take it out again if fewer than 5 questions a week are asked, or fewer than
half of the rated answers are marked right, eight weeks after the first project
turned it on.
