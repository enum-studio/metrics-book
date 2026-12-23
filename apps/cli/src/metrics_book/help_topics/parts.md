# The parts of the screen a project may choose

`parts:` in shell.yml says what the project chose for each part of the screen. A
part left out is ours, so a project without `parts:` looks and works as before.

    parts:
      nav:
        template: top
        settings:
          hide: [resources]
      home: {screen: {page: sales/overview}}
      goals: {screen: {app: planning, screen: targets}}

| Part | What it is | Choices |
|---|---|---|
| nav | the navigation beside or above the screen, and in the phone's menu | template, settings |
| home, catalog, goals, questions, reports | the front screen of the section | screen |

`screen:` puts a page under pages/, or a screen of an app under apps/, where the
section's front screen is. It replaces the front screen alone: a metric still
opens on our metric screen, and a team's home stays ours. A person who may not
open the replacement gets our screen. A screen of an app is shown only in a
person's own browser session.

`mb shell parts` lists what the project chose and what else it could choose.
`mb help parts nav` gives the navigation's settings, contract and rules.

`mb check` refuses a part the core lacks (shell.part_unknown), a setting or value
it lacks (shell.setting_unknown) and a choice a part does not have
(shell.part_choice), each with what would pass. It warns when fewer people may
open a replacement than see the section (shell.screen_audience): a page whose
audience, or whose parent page's audience, is not everyone and does not list
viewer, or an app screen whose permission viewer does not hold.
