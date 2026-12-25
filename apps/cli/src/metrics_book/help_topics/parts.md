# The parts of the screen a project may choose

`parts:` in shell.yml says what the project chose for each part of the screen. A
part left out is ours, so a project without `parts:` looks and works as before.

    parts:
      nav:
        template: side
        settings:
          hide: [resources]
      home: {screen: {page: sales/overview}}
      goals: {screen: {app: planning, screen: targets}}

| Part | What it is | Choices |
|---|---|---|
| nav | the navigation beside or above the screen, and in the phone's menu | template, settings |
| home, catalog, goals, questions, reports | the front screen of the section | screen |

`template:` picks side (the default), none (the logo and the account button
alone) or a script of your own, shell/<name>.js, which takes the settings place
and size (`mb shell template new <name>`). There is no bar of ours over the
screen: `place: top` stands a script of your own there, and `mb help parts nav`
has a short one. `hide` takes a button or a list out of the navigation, whose
screen still opens by address. `order` puts lists first.

`screen:` puts a page under pages/, or a screen of an app under apps/, where the
section's front screen is: the section's address leads to the page's or the
screen's own address. It replaces the front screen alone: a metric still
opens on our metric screen, and a team's home stays ours. A person who may not
open the replacement gets our screen. A screen of an app is shown only in a
person's own browser session.

`mb shell parts` lists what the project chose and what else it could choose.
`mb help parts nav` gives the navigation's settings, contract and rules, and all a
script of your own needs. `mb shell preview` shoots the navigation on the local dev
stack and tests it as a person uses it.

`mb check` refuses a part the core lacks (shell.part_unknown), a setting or value
it lacks (shell.setting_unknown) and a choice a part does not have
(shell.part_choice), each with what would pass. It warns when fewer people may
open a replacement than see the section (shell.screen_audience): a page whose
audience, or whose parent page's audience, is not everyone and does not list
viewer, or an app screen whose permission viewer does not hold. It warns too
when the section, or the pages or apps the screen needs, is off
(shell.screen_off), since nobody then gets the screen.
