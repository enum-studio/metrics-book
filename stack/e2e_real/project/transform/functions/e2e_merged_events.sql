(select count(*) from {{ ref("fct_e2e__merged") }})
