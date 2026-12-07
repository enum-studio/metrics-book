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
counted per client address by Better Auth's limiter (5 a minute), and in
`rate_limit` under the typed address's SHA-256 digest twice. Per address and
client network (an IPv4 address, an IPv6 /64): 5 free, then one attempt a
minute, doubling to 15 minutes, cleared by a success from that network and
forgotten after a quiet day. Per address from every network: 30 in a fixed
hour. Both refuse the right password too, or they would not stop guessing.
Keying the backoff on the network means a guesser slows only their own
network, never the person's; a guesser who holds several networks can reach
the ceiling and hold the address for up to an hour at a time. A new link
clears both counts of its address, so an admin can always let a person back
in, and existing sessions are untouched. A new password is 12 to 128 characters, typed twice,
not the address, and not on a short built-in list of common passwords.

Better Auth's per-client limit of 5 a minute counts one client address, so
an office behind one address shares it: a sixth sign-in there in a minute
waits. Its refusals are not in `audit_event`, because Better Auth answers
them before the plugin runs; the plugin's own refusals, the per-address
counts included, are.

## Taking access away

A link sets a password only while the address still has a live assignment
for provider `password`: removing a person's access also ends the use of a
link issued before. Removing `password` from `sign_in.providers` hides the
form and the link page, but leaves password people's sessions and OAuth
grants in place until they expire; the operator removes their assignments
to end them at once. Used, expired and replaced links stay in
`password_link` as digests, which prove nothing without their tokens.

Stops being right: the stack starts sending email, a project needs
self-service resets at a scale admins cannot serve, or Better Auth's own
email and password support can keep its hash outside `account`.
