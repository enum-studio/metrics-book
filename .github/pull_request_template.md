<!--
Fill every section. Write for a reader who does not know the code.
Run the smallest test tier that catches the change (CONTRIBUTING.md, Test
tiers); maintainers run the full suite before merging.
-->

## What changed

<!-- In business words: what a person using the stack sees differently. -->

## Layers touched

<!-- Tick every layer that has a changed file. -->

- [ ] api (`apps/api`)
- [ ] web app (`apps/web`)
- [ ] docs (`apps/docs`, `docs/`)
- [ ] CLI (`apps/cli`)
- [ ] runner (`stack/runner`)
- [ ] pipelines (dlt)
- [ ] transform (dbt)
- [ ] semantic layer (AML)
- [ ] terms
- [ ] access (Cerbos policies, assignments)
- [ ] stack (compose, Postgres, monitoring)
- [ ] templates
- [ ] skills and agent configuration
- [ ] GitHub configuration (`.github/`)

## Checks run

<!--
Each command you ran and its result. A skipped test counts as a failed test.
If `mb check --no-docker` left tests out, name them.
-->

- Command:
- Result:

## Agent and responsibility

<!-- Agents write the code here; a person steers its design and taste. -->

- Agent: <!-- name and model -->
- Person steering: <!-- who set the goal and agreed the design -->
- [ ] The person steering agrees with the design and the behaviour this change ships.

## expected_changes

<!--
List each metric whose number for a closed period this change is meant to
move, and why. Leave "none" if there is no such metric. After deploy,
`mb verify` fails any other closed-period number that moved.
-->

none

## Security review

<!--
A change to auth, access, the anfra proxy, secrets, MCP, compose networks,
database roles or the guarded fetcher needs a review before it is done.
A security test is never deleted, skipped or loosened to make a change pass;
if one changed, say why here.
-->

- [ ] Done: who or what ran it (a person, or an agent's security review), and the result
- [ ] Not needed: this change touches none of the areas above, because:
