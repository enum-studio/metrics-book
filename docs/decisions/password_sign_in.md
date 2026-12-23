# Password sign-in

A project can let people sign in with an email address and a password. It is
off unless `stack.yml`'s `sign_in.providers` names `password`, nobody signs up,
and an admin's one-time link is the only way to set or reset a password.

## Why it exists

Some organisations run no identity provider the stack can use: no Google
Workspace, no Entra tenant, no OIDC server. Before this, such a project had no
way in but the development sign-in, which is locked to a loopback host. A
password is the smallest addition that lets those people sign in without
adding a provider to run.

## Why it is opt-in

Every option on the sign-in page is a decision someone reviewed in
`stack.yml` (`auth.md`, "The project declares its sign-in options"). A
password is a weaker proof than a provider's sign-in: it can be guessed,
reused from another site or phished, and the stack, not the provider, then
holds the hash and the reset path. A project that has a provider should keep
using it, so password sign-in is never on by default and is not turned on by
a missing block. It needs no client secret, so `core.yml` gains no names for it.

## Why nobody signs up

Access is a database grant an admin makes (`people_access.md`). Self sign-up
would let anyone make a user row and spend scrypt work and audit rows on the
way, and the grant would still decide nothing more. So Better Auth's
`emailAndPassword` stays disabled even when `password` is declared: its
sign-up, reset and change-password routes do not exist. The api's own plugin
(`apps/api/src/auth/password.ts`) has two routes, sign in and set a password
from a link, and neither is served from outside; the `/sign-in` and
`/set-password` forms call them in process.

## Why an admin's link, not an email reset

The stack sends no email for sign-in. An emailed reset link would make the
mail provider, its credentials and every mailbox rule part of the sign-in
boundary, and the link would prove only that someone could read that mailbox.
An admin already decides who may sign in, so the admin issues the link:
`mb access password-link EMAIL` or `POST /api/v1/admin/access/password-links`,
under the same rules as any access change (a live original session,
access:write for the CLI, Cerbos `manage_access`, the access lock, a
transactional audit row naming the admin and the address). The address must
already have an active assignment or a pending invitation for provider
`password`. The same command resets a forgotten password: a newer link
revokes the unused ones, and setting the password ends every session and
OAuth grant the person held. The admin hands the link over themselves, the
way they would a temporary password, and the answer says nothing was
emailed. `mb access bootstrap` and `recover-admin` with `--provider password`
print a local link, so a deployment with only password sign-in can make its
first admin.

## Where the hash lives

Better Auth would keep the hash in `account.password`. This stack's
`account_no_provider_tokens_check` keeps that column empty, and backups copy
`account` rows so provider subjects survive a restore. The hash instead goes
to `password_credential`, one row per password person, owned by
`access_owner`, reached by `api_rw` only through SECURITY DEFINER functions,
and excluded from backups with `password_link`. A restore therefore brings
back no old password and no live link: password people need a new link after
one. The hash is Better Auth's scrypt (N=16384, r=16, p=1, a 64-byte key, a
16-byte random salt, the password in NFKC), about 32 MiB and tens of
milliseconds per hash; a CHECK holds the stored form to `salt:key` in hex.

A link's token is 32 random bytes in base64url. The database keeps its
SHA-256 digest: with 256 bits of entropy a slow hash adds nothing. A link
lives 24 hours (a CHECK refuses longer), works once, and showing the form
spends nothing, so a chat app's preview cannot use it up.

## What a password proves

The address alone. A password person's facts are `emailVerifiedAtSignIn:
true`, `domainVerified: false` and `groups: []`, so domain and group rules
never match and only an email rule for provider `password` admits them. The
admin who issued the link vouched for the address, not for the domain.

## Guessing

Sign-in answers one sentence, "Email or password is wrong.", for an unknown
address and a wrong password, and an unknown address pays one scrypt hash
too, so neither the answer nor its time tells them apart. Attempts are
counted per client address by Better Auth's limiter (5 a minute), and by the
plugin in `rate_limit`. Every plugin count runs one schedule: 5 free, then one
attempt a minute, doubling to 15 minutes, forgotten after a quiet day. A
refused attempt changes nothing, so polling never lengthens a wait.

- Per address, from every client without a known device for it. Five
  failures from any clients hold the address, the right password included,
  or the count would not stop guessing. This is the bound on guessing from
  many networks, and it is the bound of the first design.
- Per address and client network (an IPv4 address, an IPv6 /64), counted
  first. A success clears the address's count and its own network's, never a
  guesser's network, so a guesser cannot wait for the person to sign in and
  start again from the same network. A success from a browser without a
  known device does clear the address's count, so after each one a guesser
  on a fresh network gets five more. A refusal spends nothing: a slowed
  network spends none of the address's count, and a held address none of a
  network's.
- Per known device of the address, from any network, in place of both.

A known device is a browser that signed in with the address, or set its
password through a link, in the last 30 days. Both answers set a cookie,
`__Secure-better-auth.password_device` over https (`better-auth-<port>.` over
plain http, without Secure): HttpOnly, SameSite=Lax, `Path=/sign-in`, 30 days,
renewed by each sign-in. Each entry is an issue time, a 16-byte random nonce
and an HMAC-SHA256 of the address's SHA-256 digest, the time and the nonce,
under a key derived from `AUTH_SECRET` with HKDF-SHA256 and its own label, as
the masking and model-test keys are. No entry names its address. A cookie
holds at most five addresses, the newest kept; a longer one, a forged entry,
an entry for another address, and one older than 30 days or more than five
minutes ahead of the api's clock make no device known.

A browser sends every cookie of the name it holds for the path, including
ones a site on a parent domain, a host below the api or a Partitioned copy
set, and may send any number of those first. The api reads every value of
the name from the Cookie header, with no count of values as a bound, each
of at most 512 characters (a longer one is skipped unread) and at most five
entries of each, and knows the device by a valid entry in any of them, so
other cookies of the same name cannot hide it. Node's limit on a request's
headers, 16 KiB by default, which the api's server does not raise, bounds
the work at a few hundred entries, one MAC each; the api adds no limit of
its own on the Cookie header. The renewed cookie is built from well-formed,
unexpired entries alone: a malformed, expired or over-long value is never
signed again or carried forward. The value that holds the address's valid
entry is the api's own, since no other site can sign one, so on renewal its
other entries are kept first and other values' entries after them. The cookie keeps `Path=/sign-in` rather than a
`__Host-` name, which would need `Path=/`. The set-password form
is not on the cookie's path, so on a shared browser setting a password keeps
only that address's entry; the others come back at their people's next
sign-in.

Guessers who hold an address therefore never hold its person's own device.
A person held on a new device asks for a new link: setting the password makes
that device known, so a new link always gets them back in, while the guessing
goes on. A new link clears no count. Thirty days is long enough that someone
who signs in monthly keeps their device known, and short enough that a lost
or stolen cookie lapses within the month.

A stolen device cookie signs no one in and opens no session. It gives its
holder the device's count at that one address on top of the address's: 5,
then the backoff, from any number of networks, so at most twice the guesses
of someone without it per stolen device, and none at any other address. A
thief holding cookies from k of the person's devices gets k + 1 times the
guesses. Its holder can slow
that one device, never the person's other devices, and a new link gives the
person a device the holder does not have. It works until it lapses or
`AUTH_SECRET` changes.

`rate_limit` is in the nightly backups, so no plugin key there holds an
address, a digest anyone can compute or a client network: each is an
HMAC-SHA256 under a second key derived from `AUTH_SECRET` by HKDF with
another label, the api's existing secret for its cookies and tokens. Better
Auth's own per-client keys still name the client address, as on every auth
route, for at most a day.

Residuals, accepted:

- Rotating `AUTH_SECRET` resets every count and makes every device cookie
  unknown: guessers get five more at every address, and each person's
  browsers are new until their next sign-in.
- A browser that keeps no cookies, such as a private window, is never known.
  While guessers hold the address, its person needs a new link for each
  sign-in there, and the guessing goes on.
- A hostile or compromised sibling subdomain can set cookies for the parent
  domain. Cookies of the same name, however many, cannot hide the device,
  but the sibling can evict the api's cookie by flooding the browser's
  cookie jar, or fill the header past Node's limit so the browser's
  requests are refused. On an address's first sign-in on a browser, when no
  value holds its valid entry and the api's own value cannot be told apart,
  well-formed entries of the sibling's sent first can push other addresses'
  entries off a shared browser's cookie: they name no address and so cannot
  be told apart. The person then asks for a new link, as on a new device.
- A backup holds `audit_event`, which names the address of each sign-in and
  refusal, and Better Auth's per-client `rate_limit` rows, which name a
  client address for up to a day. Their times can tie an IP address to an
  email address.

Existing sessions are untouched by any count. A new password is 12 to 128
characters, typed twice, not the address, and not on a short built-in list of
common passwords.

Better Auth's per-client limit of 5 a minute counts one client address, so
an office behind one address shares it: a sixth sign-in there in a minute
waits. Its refusals are not in `audit_event`, because Better Auth answers
them before the plugin runs; the plugin's own refusals, the per-address
counts included, are.

## Taking access away

A link sets a password only while the address still has a live assignment
for provider `password`: removing a person's access also ends the use of a
link issued before.

An unused link also ends with the grant it was made with. `password_link`
keeps the maker, the client and the session, and `password_link_live` looks
for a revocation of them made after the link. That covers revoking the
connection of `mb`, and Sign out everywhere, a new password or a suspension of
the maker, which write a revocation that names no client: lifting the
suspension brings no link back. A link does not work either while its maker
holds no role at all. An admin who only loses the admin role keeps the links
they made. The hour of an `access:write` grant running out ends no link, or
nobody could pass one on, and neither does an ordinary sign-out of the browser. After
the hour the grant is no longer listed, so Sign out everywhere is what ends its
links then, or a newer link for the same address. Links the operator prints on
the server belong to no grant. The link is checked when it is used, not marked
when the grant ends, so a revoke takes no access lock.

Removing `password` from `sign_in.providers` hides the
form and the link page, but leaves password people's sessions and OAuth
grants in place until they expire; the operator removes their assignments
to end them at once. Used, expired and replaced links stay in
`password_link` as digests, which prove nothing without their tokens.

Stops being right: the stack starts sending email, a project needs
self-service resets at a scale admins cannot serve, or Better Auth's own
email and password support can keep its hash outside `account`.
