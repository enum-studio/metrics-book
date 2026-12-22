import { chromium } from "@playwright/test";
import { expect, it } from "vitest";
import { appPlugin } from "./calls";
import { mountReport } from "./host";

it("gives a data app the name, the order and the tone pages show for a stored value", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const mount = mountReport(
      document.body,
      `<html><body><script>document.body.textContent = JSON.stringify([
        mb.valueName("gift_card", "products.category"),
        mb.valueName("running_shoes", "products.category"),
        mb.valueName("cus_a1b2", "orders.customer_id"),
        mb.valueName(12, "orders.items"),
        typeof mb.action,
        mb.valueOrder("products.category"),
        mb.valueOrder("orders.customer_id"),
        mb.valueTone("gift_card", "products.category"),
        mb.valueTone("running_shoes", "products.category") ?? "none",
        mb.valueTone("toString", "products.category") ?? "none",
      ]);</script></body></html>`,
      {},
      "light",
      "Names",
      false,
      { locale: "en-GB", currency: "EUR" },
      undefined,
      appPlugin({
        actions: [],
        open: () => Promise.resolve(),
        confirm: () => Promise.resolve(false),
      }),
      {
        "products.category": {
          names: { gift_card: "Gifts & Cards </script>" },
          order: ["gift_card", "</script>"],
          tones: { gift_card: "watch" },
        },
      },
    );
    try {
      await page.setContent(mount.frame.srcdoc);
      expect(JSON.parse(await page.locator("body").innerText())).toEqual([
        "Gifts & Cards </script>",
        "Running Shoes",
        "cus_a1b2",
        12,
        "function",
        ["gift_card", "</script>"],
        [],
        "watch",
        "none",
        "none",
      ]);
    } finally {
      mount.unmount();
    }
  } finally {
    await browser.close();
  }
}, 30_000);
