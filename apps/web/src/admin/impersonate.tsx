import { useMutation } from "@tanstack/react-query";
import { Hint } from "../shell/hint";
import { viewAs } from "../shell/viewing";
import type { Person } from "./data";
import type { Entry } from "./people-list";
import { BUTTON } from "./ui";

type Answer = Person["impersonate"];

/**
 * The api's answer in words, for everyone it lists that cannot be
 * impersonated. Someone `undecided` gets the button: the start decides.
 */
const REASONS: Readonly<
  Record<Exclude<Answer, "allowed" | "undecided">, string>
> = {
  yourself: "This is you.",
  admin: "An admin cannot be impersonated.",
  suspended: "A suspended person cannot be impersonated.",
  no_account: "They have no account until they sign in.",
  no_access: "They have no access now.",
  not_permitted: "You may not impersonate anyone.",
};

/**
 * What the api says of this person. An address it does not list has no account
 * to impersonate; null when the list ended before it, so nobody knows.
 */
export const impersonateAnswer = ({ person, status }: Entry): Answer | null =>
  person?.impersonate ?? (status === "unread" ? null : "no_account");

/** Whether the reader may impersonate at all: without it no row has a button. */
export const impersonates = (people: readonly Person[]) =>
  people.some(({ impersonate }) => impersonate !== "not_permitted");

export const useImpersonate = () => useMutation({ mutationFn: viewAs });

/** Opens the app as this person, or says why it cannot. The api decides both. */
export function ImpersonateButton({
  entry,
  start,
}: {
  entry: Entry;
  start: ReturnType<typeof useImpersonate>;
}) {
  const answer = impersonateAnswer(entry);
  const id = entry.person?.id;
  if (answer === null || answer === "not_permitted") return null;
  const name = `Impersonate ${entry.email}`;
  const open = answer === "allowed" || answer === "undecided";
  if (!open || id == null)
    return (
      <Hint about={name} action="Impersonate">
        {REASONS[open ? "no_account" : answer]}
      </Hint>
    );
  return (
    <button
      type="button"
      className={BUTTON}
      aria-label={name}
      disabled={start.isPending}
      onClick={() => {
        start.mutate(id);
      }}
    >
      Impersonate
    </button>
  );
}
