import { chromium } from "@playwright/test";
import { expect, it } from "vitest";
import { mountReport } from "./host";

it.each([
  [{ locale: "da-DK", currency: "DKK" }, "12.345,67", "12.345,67\u00a0€"],
  [{ locale: "en-GB", currency: "EUR" }, "12,345.67", "€12,345.67"],
])(
  "formats numbers in the report realm",
  async (brand, number, money) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const mount = mountReport(
        document.body,
        `<html><body><script>document.body.textContent = JSON.stringify([Intl.NumberFormat().format("12345.67"), new Intl.NumberFormat(undefined, {style: "currency", currency: "EUR"}).format("12345.67"), new Intl.NumberFormat(undefined, {style:"currency", currency:"USD"}).format("12345.67"), new Intl.NumberFormat(undefined, {style:"currency"}).format("12345.67")]);</script></body></html>`,
        {},
        "light",
        "Numbers",
        false,
        brand,
      );
      try {
        await page.setContent(mount.frame.srcdoc);
        expect(await page.locator("body").innerText()).toBe(
          JSON.stringify([
            number,
            money,
            brand.locale === "da-DK" ? "12.345,67\u00a0US$" : "US$12,345.67",
            brand.locale === "da-DK" ? "12.345,67\u00a0kr." : "€12,345.67",
          ]),
        );
      } finally {
        mount.unmount();
      }
    } finally {
      await browser.close();
    }
  },
  30_000,
);
