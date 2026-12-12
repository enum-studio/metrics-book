/**
 * Intl formatters, built once per locale and options and reused. Building
 * one costs far more than formatting with it, and a page formats every axis
 * label, tooltip and table cell: the same few formatters thousands of times.
 * A formatter keeps no state between calls, so a reused one writes exactly
 * what a new one would.
 */
const MOST = 500;

function cached<T>(
  store: Map<string, T>,
  make: (locale: string | undefined, options: object) => T,
) {
  return (locale: string | undefined, options: object = {}): T => {
    const key = `${locale ?? ""}\u0000${JSON.stringify(options)}`;
    let formatter = store.get(key);
    if (formatter === undefined) {
      formatter = make(locale, options);
      // A bound, so options built from data can never grow it without end.
      if (store.size >= MOST) store.clear();
      store.set(key, formatter);
    }
    return formatter;
  };
}

/** `new Intl.NumberFormat(locale, options)`, kept for the next caller. */
export const numberFormat: (
  locale: string | undefined,
  options?: Intl.NumberFormatOptions,
) => Intl.NumberFormat = cached(
  new Map<string, Intl.NumberFormat>(),
  (locale, options) => new Intl.NumberFormat(locale, options),
);

/** `new Intl.DateTimeFormat(locale, options)`, kept for the next caller. */
export const dateTimeFormat: (
  locale: string | undefined,
  options?: Intl.DateTimeFormatOptions,
) => Intl.DateTimeFormat = cached(
  new Map<string, Intl.DateTimeFormat>(),
  (locale, options) => new Intl.DateTimeFormat(locale, options),
);
