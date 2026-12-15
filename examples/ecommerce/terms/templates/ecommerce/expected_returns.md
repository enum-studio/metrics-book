---
name: Expected returns
aliases: [Returns provision, Returns reserve]
related:
  - ecommerce_profit.total_expected_returns_excl_vat
  - ecommerce_profit.total_expected_return_losses_excl_vat
  - ecommerce_profit.is_return_window_open
  - ecommerce_sales.total_refunds_excl_vat
  - ecommerce_returns.expected_return_rate_value
domain: returns.return_rates
group: returns
owner: data@example.com
template: ecommerce@1
---

The net sales of recent orders that the shop expects to see come back, counted only while an order's return window is open.

**The return window** is 60 days from the order. Inside it, a sold item's net sales after refunds is multiplied by the share that came back over the past year in the same product category and country. A line with no past rate expects nothing. Once the window closes, the order expects nothing.

**Expected against realised:** `total_expected_returns_excl_vat` is a forecast. `total_refunds_excl_vat` is money already paid back, dated to the order's day. A recent month shows both. The profit metrics take off the forecast's loss (`total_expected_return_losses_excl_vat`: the expected returns, less the cost of the goods that go back on the shelf).

**Why a closed month stops moving:** after the window, the forecast is gone and only what happened is left. On the dev build, June 2026 expects 0.00 and carries 348.74 of return costs that were really paid. September 2026 is still open: 2,289.17 of its net sales is expected back, which takes 1,413.29 off its profit.

**Read an open month with care.** Its contribution profit moves as returns arrive, toward the realised figure.

**Not the same as** `return_rate_value`, which is the rate of the returns that did happen.
