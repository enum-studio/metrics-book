select * from {{ ref("fct_orders") }} where net_sales_excl_vat_eur < 0
