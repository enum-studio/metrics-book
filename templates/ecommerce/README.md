# E-commerce pages

Management pages cover sales, profit, acquisition, retention and conversion.
Operational pages cover orders, products, stock and service. The two Metrics
Book guides explain how the shop makes money and how to read a metric name. Pages use built-in blocks for data. The
management overview replaces one trend drawing with the level 2 `step_chart`
script to compare discrete monthly totals without interpolating a slope between
months. The built-in trend does not draw those horizontal steps. Its governed
queries still run in the host. The script runs in
the report frame and is installed, labelled and removed with the template.
Three more scripts draw trends the built-in block does not: `bullet` draws
each month as a bar against its plan tick, coloured by the plan's variance;
`net_sales_walk` walks from gross to net sales on the profit page and from the
comparison period's net sales to this period's on the overview. The retention
page draws its cohorts as a heat table, and the delivery map sizes dots by
orders and lays a glow of volume under them.
Orders and products support notes with history.
The order entity page includes a printable statement.

All amounts are sample data. The shell inherits the project period, comparison
and export defaults. Each copied definition carries the template label.
