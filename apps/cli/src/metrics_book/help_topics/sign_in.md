# Choosing the sign-in options

`stack.yml` says which options the sign-in page shows, and in what order:

```yaml
sign_in:
  providers: [microsoft, oidc]
  oidc_label: Acme SSO
```

`providers` lists `google`, `microsoft`, `oidc` and `password`, each at most
once. The page shows a button for each, and the email and password form for
`password`, in this order. An empty list shows none. `oidc_label`
is the name on the OIDC button after "Continue with"; it is allowed only with
`oidc` in the list and defaults to `OIDC_PROVIDER_ID`.

Each declared option needs its client: `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`, or
`OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. A person sets each value with
`mb secrets set <name> --container api`; never read or print one. Microsoft also
needs `MICROSOFT_TENANT_ID`, and OIDC needs `OIDC_ISSUER` and `OIDC_PROVIDER_ID`,
in the api's environment.

The declaration is enforced both ways:

- The api refuses to start when a declared option lacks its client id or
  secret, or when a client is set for an option the list does not declare.
- A client secret of an undeclared option is inactive: `mb build` does not pass
  it to the api, and `mb secrets check` refuses it where it is stored. Under
  sops, `mb check` refuses it too, and also refuses a declared option whose
  client is not stored in `secrets/api.enc.yaml`.

Without a `sign_in` block, every option whose client is set is shown, as in
releases before this setting; the api logs a warning at start. Declare the
block to choose.

## Email and password

`password` needs no client and is never on without the block. Nobody signs up,
and the stack sends no email. An admin invites the address for the provider
`password`, then issues a one-time link:

```bash
mb access invitations create --email pat@acme.example --provider password --role viewer --json
mb login --scopes access:write --url https://metrics.acme.example
mb access password-link pat@acme.example --url https://metrics.acme.example --json
```

The link opens a page where the person types a new password twice: 12 to 128
characters, not their address, not a common password. It lives 24 hours and
works once. It outlasts the hour of the `access:write` grant it was made with,
and ends unused when somebody revokes that grant, or when the admin who made it
signs out everywhere, sets a new password or is suspended. It does not work while
that admin has no access at all. A newer link replaces an unused one, so the
same command resets a forgotten password; setting it ends every session and
connection the person held. The admin hands the link over themselves; it is a credential, so keep it
out of logs, tickets and chat history. `--dry-run` shows the change without the
link. For the first admin of a deployment with only password sign-in, the
operator runs `mb access bootstrap --email ADDRESS --provider password --json`,
which also prints a link: `set_password_link` when `PUBLIC_BASE_URL` is set,
otherwise `set_password_path`, the path to append to the deployment's address.
Running it again while the claim is pending prints a fresh link and ends the
earlier one; `recover-admin` does the same for its claim.

A password proves the address alone: domain and group rules never match a
password person, only an email rule for `password`. Wrong answers all read
"Email or password is wrong.". After five wrong answers at one address from any
clients, a browser the person has not used for it gets one try a minute, the wait
doubling to 15. A try during a wait is refused, the right password too; a right
password in a try that goes through clears the count, and so does a quiet day.
A browser that signed in with the address, or set its password
through a link, in the last 30 days keeps a cookie that makes it known: it is
counted alone, five wrong answers then the same wait, so guessers elsewhere never
hold it. The cookie is sent to `/sign-in` only, so setting a password writes a
cookie that holds that one address alone. A person held on a new browser asks for a new link with
`mb access password-link`; setting the password makes that browser known.
A link sets nothing once the person's access is removed. Removing `password`
from the list hides the form, but password people keep their sessions until
they expire; remove their assignments to end them.

The development sign-in is never declared here. It opens only when the api runs
with `NODE_ENV` development or test, `ALLOW_DEV_SIGN_IN=1` and a loopback
`PUBLIC_BASE_URL`, so a production image never shows it.

Changing the list is a reviewed change to `stack.yml`, then a new image:
`mb check`, a pull request, `mb build` and a deploy.
