import type { Plugin } from "@holistics/anfra-sdk/host";
import type { NumberBrand } from "@metrics-book/charts";

export function numberPlugin(brand: NumberBrand): Plugin {
  const settings = JSON.stringify({
    locale: brand.locale,
    currency: brand.currency,
  }).replaceAll("<", "\\u003c");
  return {
    name: "brand-numbers",
    version: "1.0.0",
    frame: {
      // Reports own their Intl formatters; the SDK has no number-format setting.
      // Change only this opaque frame's constructor, retaining each report's precision.
      setup: `var __anfraPlugin = { default(context) {
        const brand = ${settings};
        const NumberFormat = context.window.Intl.NumberFormat;
        const format = options => new NumberFormat(brand.locale, { ...options, ...(options?.style === "currency" ? { currency: options.currency ?? brand.currency } : {}) });
        context.window.Intl.NumberFormat = new Proxy(NumberFormat, {
          construct: (target, [, options]) => format(options),
          apply: (target, receiver, [, options]) => format(options),
        });
      }};`,
    },
  };
}
