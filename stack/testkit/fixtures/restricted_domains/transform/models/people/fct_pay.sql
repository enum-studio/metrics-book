{{ config(alias='pay_lines') }} select * from {{ ref('stg_salaries') }}
