# ecommerce_high_level

Profit per order line, stock for every variant and day, campaign results, customer lifetimes and acquisition cohorts, built from the base marts. It also holds the date, channel and country dimensions the facts share.

- `intermediate` works out unit costs, expected return rates, daily stock movements, ABC grades and order profits.
- `marts` holds the finished facts and dimensions.

The package has no staging layer, because it reads marts, not raw tables.
