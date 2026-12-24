"""Customers and the catalog: products, their variants, and who buys them."""

import random
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any

from .history import (
    ANCHOR,
    COUNTRIES,
    COUNTRY_WEIGHTS,
    PRICE_RISE,
    at,
    money,
    stock_out,
)

# Products are launched up to this day and discontinued up to the next year's end.
LAST_LAUNCH = date(2026, 6, 30)
LAST_DISCONTINUED = date(2026, 9, 30)
DISCONTINUED_SHARE = 0.22

# subcategory: (products, lowest and highest list price in whole EUR incl VAT)
CATEGORIES: dict[str, dict[str, tuple[int, int, int]]] = {
    "apparel": {
        "jackets": (30, 80, 200),
        "knitwear": (35, 40, 90),
        "shirts": (35, 30, 60),
        "t_shirts": (40, 12, 30),
        "trousers": (35, 40, 80),
        "dresses": (25, 40, 100),
    },
    "footwear": {
        "sneakers": (40, 60, 120),
        "boots": (25, 90, 180),
        "sandals": (15, 30, 60),
    },
    "accessories": {
        "bags": (20, 30, 120),
        "scarves": (15, 15, 40),
        "belts": (12, 20, 45),
        "hats": (13, 15, 30),
    },
    "home": {
        "candles": (20, 8, 25),
        "cushions": (15, 15, 40),
        "throws": (12, 30, 70),
        "vases": (12, 15, 50),
    },
}
CATEGORY_WEIGHTS = {
    "apparel": 0.50,
    "footwear": 0.25,
    "accessories": 0.13,
    "home": 0.105,
    "gift_card": 0.015,
}
NOUNS = {
    "jackets": ("Parka", "Rain Jacket", "Bomber", "Blazer", "Overshirt"),
    "knitwear": ("Crew Knit", "Cardigan", "Roll Neck", "Vest"),
    "shirts": ("Oxford Shirt", "Linen Shirt", "Flannel Shirt", "Blouse"),
    "t_shirts": ("Tee", "Long Sleeve Tee", "Polo", "Tank"),
    "trousers": ("Chinos", "Jeans", "Wide Trousers", "Joggers"),
    "dresses": ("Midi Dress", "Shirt Dress", "Knit Dress", "Slip Dress"),
    "sneakers": ("Court Sneaker", "Runner", "High Top", "Slip On"),
    "boots": ("Chelsea Boot", "Hiking Boot", "Lace Boot"),
    "sandals": ("Slide", "Strap Sandal", "Clog"),
    "bags": ("Tote", "Backpack", "Crossbody Bag", "Weekender"),
    "scarves": ("Scarf", "Wrap"),
    "belts": ("Belt", "Braided Belt"),
    "hats": ("Beanie", "Cap", "Bucket Hat"),
    "candles": ("Candle", "Candle Trio", "Tealights"),
    "cushions": ("Cushion Cover", "Floor Cushion"),
    "throws": ("Throw", "Blanket"),
    "vases": ("Vase", "Bud Vase", "Bowl"),
}
MATERIALS: tuple[str, ...] = (
    "Wool",
    "Linen",
    "Organic Cotton",
    "Recycled",
    "Classic",
    "Relaxed",
    "Ribbed",
    "Leather",
    "Canvas",
    "Merino",
    "Ceramic",
    "Waxed",
)
BRANDS: tuple[str, ...] = (
    "Nordhavn",
    "Halde",
    "Saltvand",
    "Kystlinje",
    "Fjeld",
    "Granskov",
    "Havbris",
    "Lysning",
    "Tidevand",
    "Morgendis",
    "Skovsti",
    "Bjerg",
    "Strandlys",
    "Vinterlys",
    "Egetrae",
    "Klit",
    "Aske",
    "Birkely",
    "Sten",
    "Kilde",
    "Dugg",
    "Fyrtaarn",
    "Mose",
    "Lyng",
    "Bolge",
)
COLORS = ("black", "white", "navy", "grey", "beige", "olive", "brown", "blue")
HOME_COLORS = ("natural", "white", "grey", "sage", "terracotta", "black")
APPAREL_SIZES = {"XS": 0.08, "S": 0.20, "M": 0.30, "L": 0.27, "XL": 0.15}
SHOE_SIZES = {str(37 + i): w for i, w in enumerate((5, 9, 14, 17, 18, 16, 13, 8))}
GIFT_CARD_EUR = (25, 50, 100, 200)
FOOTWEAR_RISE = 1.08
# The best seller has to stay the best seller after 21 days without stock.
HERO_BOOST = 2.5


@dataclass(slots=True, eq=False)
class Product:
    product_id: str
    title: str
    category: str
    subcategory: str
    brand: str
    created: date
    created_at: datetime
    discontinued: date | None
    in_stores: bool
    variants: list["Variant"] = field(default_factory=list)

    def listed(self, day: date) -> bool:
        return self.created <= day and (
            self.discontinued is None or day < self.discontinued
        )

    def updated_at(self, end: date) -> datetime:
        """The last change on or before the end date: the price rise of a
        footwear product listed before it, or its discontinuation."""
        updated = self.created_at
        if self.category == "footwear" and self.created < PRICE_RISE <= end:
            updated = at(PRICE_RISE, 6 * 3600)
        if self.discontinued is not None and self.discontinued <= end:
            updated = at(self.discontinued, 6 * 3600)
        return updated


@dataclass(slots=True, eq=False)
class Variant:
    variant_id: str
    product: Product
    sku: str
    size: str | None
    color: str
    base_price: int  # cents incl VAT; for footwear, the price before the rise
    price: int  # list price after the rise, cents incl VAT
    unit_cost: int  # cents excl VAT
    weight: float
    hero: bool = False  # the best seller, out of stock every September
    # Whether the online warehouse and the stores' stock carry it (inventory.py).
    carried: tuple[bool, bool] = (True, True)

    def sellable(self, day: date, store: bool) -> bool:
        product = self.product
        return (
            product.listed(day)
            and (product.in_stores or not store)
            and self.carried[store]
            and not (self.hero and day.toordinal() in stock_out(day.year))
        )

    def list_price(self, day: date) -> int:
        return self.price if day >= PRICE_RISE else self.base_price


@dataclass(slots=True)
class Catalog:
    products: list[Product]
    variants: list[Variant]
    hero: Variant


@dataclass(slots=True, eq=False)
class Customer:
    customer_id: str
    created_at: datetime
    country_code: str
    accepts_marketing: bool
    repeater: bool
    # The days of the orders after the first, planned when the customer is made.
    returns_on: list[date] = field(default_factory=list)


def build_catalog(rng: random.Random) -> Catalog:
    """The same catalog for every run: dates are calendar dates."""
    products: list[Product] = []
    hero_product: Product | None = None
    for category, subcategories in CATEGORIES.items():
        slots = [sub for sub, (n, _, _) in subcategories.items() for _ in range(n)]
        ranks = list(range(len(slots)))
        rng.shuffle(ranks)
        for subcategory, rank in zip(slots, ranks, strict=True):
            is_hero = subcategory == "t_shirts" and hero_product is None
            brand = rng.choice(BRANDS)
            title = f"{brand} {rng.choice(MATERIALS)} {rng.choice(NOUNS[subcategory])}"
            number = len(products) + 1
            product = _product(rng, number, category, subcategory, is_hero)
            product.brand, product.title = brand, title
            products.append(product)
            hero_product = product if is_hero else hero_product
            _, low, high = subcategories[subcategory]
            base = rng.randint(low, high) * 100 - 5
            price = round(base * FOOTWEAR_RISE) if category == "footwear" else base
            if product.created >= PRICE_RISE:
                base = price
            cost = round(price / 1.25 * rng.uniform(0.32, 0.45))
            popularity = 1.0 if is_hero else 1 / (rank + 1) ** 0.9
            for color_rank, color in enumerate(_colors(rng, category)):
                for size, size_weight in _sizes(category).items():
                    code = f"{color[:3]}-{size or 'os'}".upper()
                    variant = Variant(
                        variant_id="",
                        product=product,
                        sku=f"{brand[:3].upper()}-{number:04d}-{code}",
                        size=size,
                        color=color,
                        base_price=base,
                        price=price,
                        unit_cost=cost,
                        weight=popularity * size_weight * (0.6, 0.4)[color_rank],
                    )
                    product.variants.append(variant)
    gift_card = _product(rng, len(products) + 1, "gift_card", "gift_card", True)
    gift_card.brand, gift_card.title = BRANDS[0], "Gift card"
    products.append(gift_card)
    for eur in GIFT_CARD_EUR:
        cents = eur * 100
        variant = Variant(
            "", gift_card, f"GIFT-{eur:03d}", None, "black", cents, cents, 0, 1.0
        )
        gift_card.variants.append(variant)
    variants = [v for p in products for v in p.variants]
    for number, variant in enumerate(variants, start=1):
        variant.variant_id = f"var_{number:06d}"
    assert hero_product is not None
    hero = next(v for v in hero_product.variants if v.size == "M")
    hero.weight *= HERO_BOOST
    hero.hero = True
    return Catalog(products, variants, hero)


def _colors(rng: random.Random, category: str) -> list[str]:
    if category == "home":
        return rng.sample(HOME_COLORS, rng.randint(1, 2))
    most = {"apparel": 2, "footwear": 1, "accessories": 2}[category]
    return rng.sample(COLORS, rng.randint(1, most))


def _sizes(category: str) -> dict[str | None, float]:
    if category == "apparel":
        return {size: weight for size, weight in APPAREL_SIZES.items()}
    if category == "footwear":
        total = sum(SHOE_SIZES.values())
        return {size: weight / total for size, weight in SHOE_SIZES.items()}
    return {None: 1.0}


def _product(
    rng: random.Random,
    number: int,
    category: str,
    subcategory: str,
    always_listed: bool,
) -> Product:
    """A product's life: listed before ANCHOR or after it, maybe discontinued."""
    if always_listed or rng.random() < 0.7:
        created = ANCHOR - timedelta(days=rng.randint(30, 900))
    else:
        created = ANCHOR + timedelta(days=rng.randint(0, (LAST_LAUNCH - ANCHOR).days))
    discontinued = None
    first_possible = max(created, ANCHOR) + timedelta(days=120)
    if (
        not always_listed
        and rng.random() < DISCONTINUED_SHARE
        and first_possible < LAST_DISCONTINUED
    ):
        span = (LAST_DISCONTINUED - first_possible).days
        discontinued = first_possible + timedelta(days=rng.randint(0, span))
    created_at = at(created, rng.randrange(7 * 3600, 16 * 3600))
    in_stores = category in ("apparel", "footwear", "home") and not always_listed
    return Product(
        product_id=f"prd_{number:04d}",
        title="",
        category=category,
        subcategory=subcategory,
        brand="",
        created=created,
        created_at=created_at,
        discontinued=discontinued,
        in_stores=in_stores and rng.random() < 0.15,
    )


def new_customer(
    rng: random.Random,
    customer_id: str,
    first_order_at: datetime,
    in_store: bool,
    repeat_share: float,
) -> Customer:
    accepts_marketing = rng.random() < 0.55
    created_at = first_order_at
    if accepts_marketing and rng.random() < 0.2:
        created_at -= timedelta(seconds=rng.randrange(86_400, 90 * 86_400))
    if in_store:
        country = "DK" if rng.random() < 0.65 else "SE"
    else:
        country = rng.choices(COUNTRIES, COUNTRY_WEIGHTS)[0]
    return Customer(
        customer_id=customer_id,
        created_at=created_at,
        country_code=country,
        accepts_marketing=accepts_marketing,
        repeater=rng.random() < repeat_share,
    )


def product_rows(catalog: Catalog, end: date) -> list[dict[str, Any]]:
    return [
        {
            "product_id": p.product_id,
            "title": p.title,
            "category": p.category,
            "subcategory": p.subcategory,
            "brand": p.brand,
            "is_gift_card": p.category == "gift_card",
            "created_at": p.created_at,
            "updated_at": p.updated_at(end),
        }
        for p in catalog.products
        if p.created <= end
    ]


def variant_rows(catalog: Catalog, end: date) -> list[dict[str, Any]]:
    return [
        {
            "variant_id": v.variant_id,
            "product_id": v.product.product_id,
            "sku": v.sku,
            "size": v.size,
            "color": v.color,
            "price": money(v.list_price(end)),
            "unit_cost": money(v.unit_cost),
            "is_active": v.product.discontinued is None or v.product.discontinued > end,
            "created_at": v.product.created_at,
            "updated_at": v.product.updated_at(end),
        }
        for v in catalog.variants
        if v.product.created <= end
    ]


def customer_rows(
    customers: dict[Customer, datetime],
) -> list[dict[str, Any]]:
    """Every customer an order of the window names, with its last order there."""
    return [
        {
            "customer_id": c.customer_id,
            "created_at": c.created_at,
            "updated_at": last_order_at,
            "email": f"customer_{int(c.customer_id.removeprefix('cus_'))}@example.com",
            "country_code": c.country_code,
            "accepts_marketing": c.accepts_marketing,
        }
        for c, last_order_at in customers.items()
    ]
