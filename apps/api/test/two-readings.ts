/**
 * Requests the api's checks would read one way and Better Auth another. The
 * checks read the parsed body, `shown`. Better Auth reads the raw text again as
 * a form whenever the content type names one, and finds `hidden` under `name`.
 *
 * `refusal` is what must answer. Better Auth takes only the exact types an
 * endpoint names since 1.7.16 (better-call 1.4.5), so it turns the `+json` type
 * away itself with 415, before any check. The others still reach the checks.
 */
export function twoReadings(
  shown: Record<string, string>,
  name: string,
  hidden: string,
): {
  type: string;
  body: string;
  refusal: { status: number; body: Record<string, string> };
}[] {
  const rest = Object.entries(shown).filter(([key]) => key !== name);
  const form = new URLSearchParams([[name, hidden], ...rest]).toString();
  const json = JSON.stringify({ ...shown, hidden: `&${form}&end=` });
  const checks = {
    status: 400,
    body: {
      error: "invalid_request",
      error_description: `${name} must read the same in the body and its content type.`,
    },
  };
  return [
    // A byte order mark hides the first field's name from the parsed body.
    {
      type: "application/x-www-form-urlencoded",
      body: `\uFEFF${form}`,
      refusal: checks,
    },
    {
      type: "application/x-www-form-urlencoded+json",
      body: json,
      refusal: { status: 415, body: { code: "UNSUPPORTED_MEDIA_TYPE" } },
    },
    // Only an endpoint that takes plain JSON reads this one; others answer 415.
    {
      type: "application/json; x=application/x-www-form-urlencoded",
      body: json,
      refusal: checks,
    },
  ];
}
