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
# What each city buys more of than its country: how much likelier an order made
# up of that category alone is to be its. A city without one buys the usual mix.
TASTES: dict[str, dict[str, float]] = {
    "Copenhagen": {"apparel": 2.5},
    "Aarhus": {"accessories": 10},
    "Odense": {"home": 20},
    "Aalborg": {"footwear": 5},
    "Stockholm": {"footwear": 2.5},
    "Gothenburg": {"home": 20},
    "Malmö": {"apparel": 4},
    "Uppsala": {"accessories": 10},
    "Berlin": {"footwear": 5},
    "Hamburg": {"home": 20},
    "Munich": {"apparel": 5},
    "Cologne": {"accessories": 10},
    "Frankfurt": {"accessories": 6},
    "Amsterdam": {"footwear": 5},
    "Rotterdam": {"apparel": 4},
    "The Hague": {"home": 20},
    "Utrecht": {"accessories": 10},
}
# How a city leans on basket size: 1 makes an order of twice the usual value
# twice as likely to be its, and -1 half as likely.
BASKETS: dict[str, float] = {
    "Copenhagen": 0.5,
    "Aarhus": -0.4,
    "Odense": -0.6,
    "Stockholm": 0.6,
    "Malmö": -0.6,
    "Uppsala": -0.5,
    "Berlin": -0.6,
    "Munich": 0.8,
    "Hamburg": 0.4,
    "Cologne": -0.5,
    "Amsterdam": 0.6,
    "Rotterdam": -0.6,
}
# An order's value beside this one, in cents incl VAT, held between a quarter
# and four times it, so one very large order goes to no city for sure.
USUAL_ORDER = 15_000


def _parts(order: Order) -> tuple[dict[str, float], float]:
    """The share of an order's value in each category, and its size beside the usual."""
    values: dict[str, float] = {}
    for line in order.lines:
        category = line.variant.product.category
        values[category] = values.get(category, 0) + line.value - line.total_discount
    total = sum(values.values())
    if total <= 0:
        return {}, 1.0
    shares = {name: value / total for name, value in values.items()}
    return shares, min(4.0, max(0.25, total / USUAL_ORDER))


def _fit(taste: dict[str, float], shares: dict[str, float]) -> float:
    """How much likelier a city's taste makes an order of these shares its own."""
    return 1 + sum(share * (taste.get(name, 1) - 1) for name, share in shares.items())


def destinations(
    seed: int, orders: list[Order], shipped: dict[Order, list[Fulfillment]]
) -> None:
    """A store order's city is its store's. Late orders lean to the slow cities,
    and every order to the cities whose taste and basket size it fits."""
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
                shares, size = _parts(order)
                weights = [
                    weight
                    * (SLOW_CITY_WEIGHT if late and city in SLOW_CITIES else 1)
                    * _fit(TASTES.get(city, {}), shares)
                    * size ** BASKETS.get(city, 0)
                    for city, (_, _, weight) in cities.items()
                ]
                order.city = rng.choices(list(cities), weights)[0]
            latitude, longitude, _ = cities[order.city]
            order.city_centre = latitude, longitude
