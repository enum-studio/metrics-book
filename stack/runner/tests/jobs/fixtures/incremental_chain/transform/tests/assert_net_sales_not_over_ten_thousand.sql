-- Fails the run whose new lines hold a typing error in an amount.
select * from {{ ref("fct_customer_days") }} where net_sales_eur > 10000
