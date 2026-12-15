/**
 * Requests the api's checks would read one way and Better Auth another. The
 * checks read the parsed body, `shown`. Better Auth reads the raw text again as
 * a form whenever the content type names one, and finds `hidden` under `name`.
 */
export function twoReadings(
  shown: Record<string, string>,
  name: string,
  hidden: string,
): { type: string; body: string }[] {
  const rest = Object.entries(shown).filter(([key]) => key !== name);
  const form = new URLSearchParams([[name, hidden], ...rest]).toString();
  const json = JSON.stringify({ ...shown, hidden: `&${form}&end=` });
  return [
    // A byte order mark hides the first field's name from the parsed body.
    { type: "application/x-www-form-urlencoded", body: `\uFEFF${form}` },
    { type: "application/x-www-form-urlencoded+json", body: json },
    // Only an endpoint that takes plain JSON reads this one; others answer 415.
    {
      type: "application/json; x=application/x-www-form-urlencoded",
      body: json,
    },
  ];
}
