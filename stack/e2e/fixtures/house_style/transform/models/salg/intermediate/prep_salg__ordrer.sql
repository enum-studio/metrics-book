select * from {{ ref("src_salg__ordrer") }} where not er_test
