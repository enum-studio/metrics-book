"""The city each order ships to, drawn after the parcels so no other number moves."""

from .history import stream
from .orders import Order
from .service import Fulfillment, by_day

# Each country's cities: the centre's latitude and longitude, and the share of
# the country's orders, before the slow cities take more of the late ones.
CITIES: dict[str, dict[str, tuple[float, float, int]]] = {
    "DK": {
        "Copenhagen": (55.676, 12.568, 32),
        "Aarhus": (56.163, 10.204, 15),
        "Odense": (55.404, 10.402, 9),
        "Aalborg": (57.048, 9.922, 8),
        "Esbjerg": (55.476, 8.460, 5),
        "Roskilde": (55.642, 12.080, 4),
        "Randers": (56.461, 10.036, 3),
        "Rønne": (55.101, 14.707, 3),
    },
    "SE": {
        "Stockholm": (59.329, 18.069, 30),
        "Gothenburg": (57.709, 11.975, 16),
        "Malmö": (55.605, 13.004, 12),
        "Uppsala": (59.859, 17.639, 7),
        "Linköping": (58.411, 15.621, 5),
        "Örebro": (59.275, 15.213, 4),
        "Umeå": (63.826, 20.263, 4),
        "Luleå": (65.585, 22.157, 3),
    },
    "DE": {
        "Berlin": (52.520, 13.405, 18),
        "Hamburg": (53.551, 9.994, 13),
        "Munich": (48.137, 11.576, 10),
        "Cologne": (50.938, 6.960, 8),
        "Frankfurt": (50.110, 8.682, 6),
        "Stuttgart": (48.775, 9.183, 5),
        "Leipzig": (51.340, 12.375, 4),
        "Bremen": (53.079, 8.802, 4),
    },
    "NL": {
        "Amsterdam": (52.370, 4.895, 16),
        "Rotterdam": (51.924, 4.478, 12),
        "The Hague": (52.078, 4.289, 9),
        "Utrecht": (52.090, 5.122, 7),
        "Eindhoven": (51.441, 5.470, 5),
        "Groningen": (53.219, 6.567, 4),
        "Maastricht": (50.851, 5.691, 3),
    },
}
STORE_CITIES = {"loc_cph": "Copenhagen", "loc_aar": "Aarhus", "loc_sto": "Stockholm"}
# Far from the sorting centres: a late order is this much likelier to be here.
SLOW_CITIES = frozenset({"Rønne", "Umeå", "Luleå", "Maastricht"})
SLOW_CITY_WEIGHT = 4


def destinations(
    seed: int, orders: list[Order], shipped: dict[Order, list[Fulfillment]]
) -> None:
    """A store order's city is its store's. Late orders lean to the slow cities."""
    late_orders = {
        order for order, parts in shipped.items() if any(p.late for p in parts)
    }
    for day, placed in by_day(orders).items():
        rng = stream(seed, "cities", day)
        for order in placed:
            cities = CITIES[order.country]
            if order.location_id is not None:
                order.city = STORE_CITIES[order.location_id]
            else:
                late = order in late_orders
                weights = [
                    weight * (SLOW_CITY_WEIGHT if late and city in SLOW_CITIES else 1)
                    for city, (_, _, weight) in cities.items()
                ]
                order.city = rng.choices(list(cities), weights)[0]
            latitude, longitude, _ = cities[order.city]
            order.city_centre = latitude, longitude
