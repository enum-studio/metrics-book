---
name: Attribution
aliases: [Marketing attribution, Channel attribution]
related:
  - ecommerce_marketing.return_on_ad_spend
  - ecommerce_marketing.platform_return_on_ad_spend
  - ecommerce_marketing.platform_over_attribution_ratio
  - ecommerce_marketing.marketing_efficiency_ratio
  - ecommerce_marketing.landing_utm_source
domain: marketing.efficiency
group: marketing
owner: data@example.com
template: ecommerce@1
---

Deciding which marketing gets the credit for an order. The template carries three answers, and they differ on purpose.

1. **Last click by landing UTM:** the order goes to the campaign on the first page of the visit that bought. `return_on_ad_spend` and `profit_on_ad_spend` use it. It is the shop's own count.
2. **Platform reported:** each ad platform counts the orders it claims, in its own window. `platform_return_on_ad_spend` is what the platforms say they earned.
3. **Blended:** `marketing_efficiency_ratio` divides all net sales by all marketing spend and credits no channel.

**Why they disagree:** each platform counts in its own window, so added together they claim more orders than happened. `platform_over_attribution_ratio` is the platforms' conversions over the orders last-clicked to them.

**Example:** September 2026. Paid ads return 0.80 EUR of net sales per EUR spent by last click and 1.35 by the platforms' reports, an over-attribution of 1.41. Meta alone is at 1.80 (0.39 by last click, 0.82 by its own report). The blended ratio is 4.73, because it counts every order, including the ones no ad touched.

**Orders with no tracked visit:** store and marketplace orders have no landing page, so they carry the channel `no_tracked_visit` (55 of September 2026's 200 orders). They are in the blended ratio and in no channel's last-click figure.

**Not the same as** the `channel` dimension, which says how the customer reached the shop. Attribution says who is credited for the order.
