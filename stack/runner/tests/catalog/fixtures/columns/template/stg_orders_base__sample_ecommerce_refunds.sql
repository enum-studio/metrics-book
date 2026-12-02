with
    source as (select * from "build"."raw_sample_ecommerce"."refunds"),

    renamed as (
        select
            cast(refund_id as TEXT) as refund_id,
            cast(_dlt_id as TEXT) as refund_dlt_id,
            cast(order_id as TEXT) as order_id,
            created_at at time zone 'UTC' as refund_created_timestamp,
            cast(created_at at time zone 'UTC' as date) as refund_created_date,
            reason as refund_reason,
            shipping_refund_amount as shipping_refund_incl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
