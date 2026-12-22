# E-commerce pages

Management pages cover sales, profit, acquisition, retention and conversion.
Operational pages cover orders, products, stock and service. The two Metrics
Book guides explain how the shop makes money and how to read a metric name. Pages use built-in blocks for data. Three
level 2 scripts draw what the built-in block does not. `step_chart` draws the
stock value at each month's end as steps on the inventory page, since stock is a
level that holds and not a slope. `bullet` draws each month as a bar against its
plan, full when it reached the plan and light when it did not. `net_sales_walk`
walks from gross to net sales on the profit page, and from the comparison
period's net sales to this period's on the overview, over the same totals as the
tiles. Their governed queries still
run in the host. The scripts run in the report frame and are installed, labelled
and removed with the template. The retention page draws its cohorts as a heat
table.
Orders and products support notes with history.
The order entity page includes a printable statement.

All amounts are sample data. The shell inherits the project period, comparison
and export defaults. Each copied definition carries the template label.
