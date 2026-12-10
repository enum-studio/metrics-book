with
    abc_grades as (
        select variant_id, abc_grade
        from {{ ref("int_ecommerce_high_level__calculate_abc_grades") }}
    ),

    final as (select * from abc_grades)

select *
from final
