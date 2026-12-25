# Rebranding, sign-in options and your own frontend

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you rebrand, change the sign-in options or build a frontend of your own.

### Rebranding

Write the brand as one `brand.yml`, a key to a line: `name: Acme Metrics`,
`font: ibm-plex-sans`, `logo: assets/logo.svg`.
`mb brand apply brand.yml --dry-run --json` shows the diff and each refusal
(`code`, `field`, `rule`, `suggestion`); without `--dry-run` it writes all or
nothing. Make the colours from one or two brand colours with
`mb brand theme "#0b6e4f" --json`, which derives light and dark together and
proves their contrast; never hand-pick a page, text or dark-mode colour
(`mb help brand`). Then `mb brand preview --png .metrics_book/state/brand`;
read both PNGs.

### Sign-in options

`sign_in.providers` in `stack.yml` lists the options the sign-in page shows, in
order: `google`, `microsoft`, `oidc` and `password`; `sign_in.oidc_label` names
the OIDC button. The api shows exactly that list: it refuses to start when a
declared option lacks its client id or secret, or a client is set for an option
not declared. Add or remove an option by pull request; a person sets its client
with `mb secrets set`. `password` needs no client and is off unless declared.
Nobody signs up: an admin invites the address with `--provider password`, then
`mb access password-link ADDRESS --url <origin> --json` prints a one-time link,
valid 24 hours, that sets or resets the password and ends the person's
sessions. The link is a credential: hand it to the person, never paste it into
a log, a pull request or the room. The development sign-in is never declared:
it opens in development alone. In full: `mb help sign_in`.

### Your own frontend as the person

A frontend of your own that shows each person their own numbers is declared
in `access/apps.yml`: a `name`, its exact `redirect_uris`, the browser
`origins` that call the API (optional) and `scopes` among `metrics:read`,
`profile` and `offline_access`. Each app is the public OAuth client
`app:<name>`: sign-in with PKCE (S256) and consent on `/consent`, a token for
`/api/v1` only, read only, with that person's access, row rules and masking.
The ceiling on assistants (`access/policies/assistant.yaml`) holds for it too,
unless it says `used_directly: true`: write that only for an app whose screens a
person uses themselves, never for one that hands what it reads to a model.
`mb check` refuses a redirect URI or origin that is not https (except
`http://localhost` and `http://127.0.0.1`), a wildcard, an origin with a path,
a repeated name and any other scope (`apps.*` codes). Each value must be
exactly what a browser reads: punycode for an international host, a path in
every redirect URI. The api also refuses `http://localhost` and
`http://127.0.0.1` at start when its own address is https. An app removed from the
file stops working at its next request after deploy. A script or server that
needs no person uses a service account instead. In full: the docs guide
"Build your own frontend".
