select
    cast(
        {{ adapter_id('awkward', "'discount_1'") }} as varchar
    ) as order_discount_code_id,
    cast({{ adapter_id('awkward', "'ord_1'") }} as varchar) as order_dlt_id,
    cast('INVENTED' as varchar) as discount_code,
    cast('loyalty_credit' as varchar) as discount_code_type,
    cast(15 as decimal(18, 4)) as discount_code_amount_incl_vat_eur
