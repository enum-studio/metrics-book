# ecommerce

The dbt models of the e-commerce template: the sample shop's data prepared in three kinds of folder, from the raw tables to the finished marts the metrics read.

- `base_packages` has one package per business area: orders, customers, products, stock, marketing, planning, service, stores, web visits and exchange rates.
- `high_level_packages` has the package that joins the base marts into profit, stock by day, campaign results and customer cohorts.
- `sources` declares the raw tables the models read that dlt loads outside a package.

Every package follows the same layers: `staging`, then `intermediate` where a package needs it, then `marts`. Every model carries the tag `template:ecommerce`.
