select id
from "warehouse"."raw"."orders"
{% if is_incremental() %} where id > (select max(id) from this) {% endif %}
