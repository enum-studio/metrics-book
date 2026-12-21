"""Marketing and sessions: campaigns, daily spend, where web orders land from."""

import random
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from .history import (
    COUNTRIES,
    COUNTRY_WEIGHTS,
    ONLINE_CHANNEL_WEIGHTS,
    SPEND_RAMP_DAYS,
    SPEND_SHIFT,
    TRACKING_CHANGE,
    TRACKING_CHANGE_RAMP_DAYS,
    History,
    money,
    season,
    stream,
)

# Web and app orders' share of online orders, the ones sessions convert to.
WEB_SHARE = sum(ONLINE_CHANNEL_WEIGHTS[:2]) / sum(ONLINE_CHANNEL_WEIGHTS)
# Sessions split a day's expected orders by the channel mix of the last 28 days.
MIX_DAYS = 28

# Paid media at scale 1, cents excl VAT a day, before seasonality. Spend follows
# the season more steeply than orders: at the peak everyone bids for the same buyers.
PAID_BUDGET = 220_000
SPEND_SEASON_POWER = 1.5
NEWSLETTER_FEE = 1_500
AFFILIATE_COMMISSION = 0.10


@dataclass(frozen=True, slots=True)
class Campaign:
    campaign_id: str
    platform: str
    campaign_name: str
    campaign_type: str
    utm_source: str
    utm_medium: str
    country: str | None
    weight: float  # share of its platform group's budget


GOOGLE: tuple[tuple[str, str, float], ...] = (
    ("Search brand", "search", 0.25),
    ("Search generic", "search", 0.35),
    ("Shopping", "shopping", 0.40),
)


def _campaigns() -> tuple[Campaign, ...]:
    markets = list(zip(COUNTRIES, COUNTRY_WEIGHTS, strict=True))
    specs: list[tuple[str, str, str, str, str, str | None, float]] = [
        ("google_ads", f"{name} {c}", kind, "google", "cpc", c, weight * share)
        for c, share in markets
        for name, kind, weight in GOOGLE
    ]
    specs += [
        ("meta_ads", f"Prospecting {c}", "prospecting", "meta", "paid_social", c, w)
        for c, w in ((c, 0.55 * share) for c, share in markets)
    ]
    specs += [
        ("meta_ads", "Retargeting", "retargeting", "meta", "paid_social", None, 0.2),
        (
            "tiktok_ads",
            "Prospecting",
            "prospecting",
            "tiktok",
            "paid_social",
            None,
            0.25,
        ),
        ("email", "Newsletter", "newsletter", "newsletter", "email", None, 1.0),
        (
            "affiliate",
            "Affiliates",
            "affiliate",
            "affiliate_network",
            "affiliate",
            None,
            1,
        ),
    ]
    return tuple(Campaign(f"cam_{n:03d}", *spec) for n, spec in enumerate(specs, 1))


CAMPAIGNS = _campaigns()
SEARCH = [c for c in CAMPAIGNS if c.utm_medium == "cpc"]
SOCIAL = [c for c in CAMPAIGNS if c.utm_medium == "paid_social"]
NEWSLETTER = next(c for c in CAMPAIGNS if c.utm_medium == "email")
AFFILIATE = next(c for c in CAMPAIGNS if c.utm_medium == "affiliate")

# How the landing UTM of a web or app order maps to a session channel.
SESSION_CHANNEL = {
    "organic": "organic_search",
    "cpc": "paid_search",
    "paid_social": "paid_social",
    "email": "email",
    "affiliate": "affiliate",
    None: "direct",
    "referral": "referral",
}
# orders per session, sessions with add to cart per session, checkouts per session
FUNNEL = {
    "organic_search": (0.022, 0.080, 0.036),
    "paid_search": (0.028, 0.095, 0.045),
    "paid_social": (0.012, 0.060, 0.020),
    "email": (0.035, 0.110, 0.055),
    "affiliate": (0.030, 0.090, 0.048),
    "direct": (0.032, 0.100, 0.050),
    "referral": (0.018, 0.070, 0.030),
}
DEVICE_SESSIONS = {"desktop": 0.30, "mobile": 0.62, "tablet": 0.08}
DEVICE_CHECKOUTS = {"desktop": 0.42, "mobile": 0.50, "tablet": 0.08}
# Engaged sessions per session, by channel in FUNNEL's order, then by device.
ENGAGEMENT = dict(zip(FUNNEL, (0.62, 0.58, 0.45, 0.70, 0.55, 0.66, 0.60), strict=True))
DEVICE_ENGAGEMENT = {"desktop": 1.10, "mobile": 0.94, "tablet": 1.0}
# medium: (share of new customers' web orders, share of returning customers')
LANDING = {
    "paid": (0.48, 0.24),
    "organic": (0.18, 0.14),
    "affiliate": (0.06, 0.03),
    "email": (0.03, 0.24),
    "referral": (0.05, 0.04),
    "direct": (0.20, 0.31),
}
# per click (search, shopping) or per thousand impressions (social), and click rate
DELIVERY = {
    "search": (55, 0.050),
    "shopping": (40, 0.012),
    "prospecting": (700, 0.009),
    "retargeting": (1_100, 0.015),
}


def social_share(day: date) -> float:
    """Paid social's share of paid spend: 25%, climbing to 50% over 90 days from
    1 June, until January's budget sets it back to 25%."""
    shift = date(day.year, *SPEND_SHIFT)
    progress = (day - shift).days / SPEND_RAMP_DAYS
    return 0.25 + 0.25 * min(1.0, max(0.0, progress))


def landing(
    rng: random.Random, day: date, is_new: bool, country: str
) -> tuple[str | None, str | None, str | None]:
    """The landing UTM source, medium and campaign id of a web or app order."""
    kind = rng.choices(list(LANDING), [w[0 if is_new else 1] for w in LANDING.values()])
    match kind[0]:
        case "paid":
            share = social_share(day) * 0.85
            if rng.random() < share / (share + 1 - social_share(day)):
                pool = [c for c in SOCIAL if c.country in (None, country)]
                weights = [
                    c.weight
                    * (0.05 if is_new and c.campaign_type == "retargeting" else 1)
                    for c in pool
                ]
                campaign = rng.choices(pool, weights)[0]
            else:
                pool = [c for c in SEARCH if c.country == country]
                campaign = rng.choices(pool, [c.weight for c in pool])[0]
            return campaign.utm_source, campaign.utm_medium, campaign.campaign_id
        case "organic":
            return "google", "organic", None
        case "affiliate":
            return AFFILIATE.utm_source, AFFILIATE.utm_medium, AFFILIATE.campaign_id
        case "email":
            return NEWSLETTER.utm_source, NEWSLETTER.utm_medium, NEWSLETTER.campaign_id
        case "referral":
            return None, "referral", None
    return None, None, None


def web_sessions(
    history: History, seed: int, web_orders: Mapping[tuple[date, str], int]
) -> list[dict[str, Any]]:
    """Sessions per day, channel and device; checkouts never fall below orders.
    The devices' own generator splits a day's counts, so it shifts nothing else."""
    rows = []
    for d in history.dates:
        rng = stream(seed, "sessions", d)
        devices = stream(seed, "devices", d)
        mix = {
            channel: sum(
                web_orders.get((d - timedelta(days=n), channel), 0)
                for n in range(MIX_DAYS)
            )
            for channel in FUNNEL
        }
        mix_total = sum(mix.values()) or 1
        day_rows = []
        for channel, (conversion, cart, checkout) in FUNNEL.items():
            expected = history.online_expected(d) * WEB_SHARE * mix[channel] / mix_total
            sessions = round(expected / conversion * rng.uniform(0.92, 1.08))
            checkouts = max(round(sessions * checkout), web_orders.get((d, channel), 0))
            carts = max(round(sessions * cart), checkouts)
            draw = devices.random()
            split = zip(
                _split(max(sessions, carts), DEVICE_SESSIONS, draw),
                _split(carts, DEVICE_SESSIONS, draw),
                _split(checkouts, DEVICE_CHECKOUTS, draw),
                strict=True,
            )
            for device, (s, c, k) in zip(DEVICE_SESSIONS, split, strict=True):
                day_rows.append(
                    {
                        "date": d,
                        "channel": channel,
                        "device": device,
                        "sessions": max(s, c, k),
                        "sessions_with_add_to_cart": max(c, k),
                        "sessions_with_checkout_started": k,
                    }
                )
        _purchases_and_engagement(stream(seed, "engagement", d), day_rows, web_orders)
        rows += day_rows
    return rows


def _purchases_and_engagement(
    rng: random.Random,
    sessions: Sequence[dict[str, Any]],
    web_orders: Mapping[tuple[date, str], int],
) -> None:
    """Adds sessions with a purchase, the day's web and app orders of the channel
    spread over devices by sessions, and engaged sessions to each row."""
    by_channel: dict[tuple[date, str], list[dict[str, Any]]] = defaultdict(list)
    for row in sessions:
        by_channel[row["date"], row["channel"]].append(row)
        rate = ENGAGEMENT[row["channel"]] * DEVICE_ENGAGEMENT[row["device"]]
        engaged = round(row["sessions"] * rate * rng.uniform(0.95, 1.05))
        row["engaged_sessions"] = min(
            row["sessions"], max(engaged, row["sessions_with_add_to_cart"])
        )
    for key, rows in by_channel.items():
        orders = web_orders.get(key, 0)
        visits = sum(row["sessions"] for row in rows) or 1
        shares = [orders * row["sessions"] / visits for row in rows]
        caps = [row["sessions_with_checkout_started"] for row in rows]
        parts = [min(int(share), cap) for share, cap in zip(shares, caps, strict=True)]
        while sum(parts) < orders:
            room = [i for i, part in enumerate(parts) if part < caps[i]]
            parts[max(room, key=lambda i: shares[i] - parts[i])] += 1
        for row, part in zip(rows, parts, strict=True):
            row["sessions_with_purchase"] = part


def platform_factor(rng: random.Random, platform: str, day: date) -> float:
    """How many conversions a platform claims per last-click order."""
    match platform:
        case "meta_ads":
            progress = (day - TRACKING_CHANGE).days / TRACKING_CHANGE_RAMP_DAYS
            return 1.45 + 0.4 * min(1.0, max(0.0, progress)) + rng.uniform(-0.05, 0.05)
        case "tiktok_ads":
            return rng.uniform(1.5, 1.8)
        case "google_ads":
            return rng.uniform(1.1, 1.3)
        case "affiliate":
            return 1.05
    return 1.0


def platform_conversions(
    seed: int,
    spend: Sequence[dict[str, Any]],
    last_click: Mapping[tuple[date, str], tuple[int, int]],
) -> None:
    """Adds the orders and value last-clicked to the campaign, times its factor."""
    rng: random.Random | None = None
    day: date | None = None
    for row in spend:
        if row["date"] != day:
            day = row["date"]
            rng = stream(seed, "attribution", day)
        assert rng is not None
        orders, value = last_click.get((row["date"], row["campaign_id"]), (0, 0))
        factor = platform_factor(rng, row["platform"], row["date"])
        claimed = orders * factor
        whole = int(claimed)
        row["platform_conversions"] = whole + (rng.random() < claimed - whole)
        row["platform_conversion_value"] = money(round(value * factor))


def _split(total: int, shares: Mapping[str, float], draw: float) -> list[int]:
    """Whole numbers in the given shares that add up to total. The cut points of the
    shares are shifted by one draw and each part counts the whole numbers between
    its cut points, so a total of one or two lands on a device in proportion to its
    share instead of always on the largest."""
    parts = []
    edge = 0.0
    for share in shares.values():
        before = int(total * edge + draw)
        edge += share
        parts.append(int(total * min(edge, 1.0) + draw) - before)
    parts[-1] += total - sum(parts)
    return parts


def ad_spend(
    history: History,
    seed: int,
    affiliate_sales: Mapping[date, int],
    sessions: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    clicks_by_channel: dict[tuple[date, str], int] = defaultdict(int)
    for row in sessions:
        clicks_by_channel[row["date"], row["channel"]] += row["sessions"]
    group_weight = {
        "cpc": sum(c.weight for c in SEARCH),
        "paid_social": sum(c.weight for c in SOCIAL),
    }
    rows = []
    for d in history.dates:
        rng = stream(seed, "spend", d)
        budget = PAID_BUDGET * history.scale * season(d) ** SPEND_SEASON_POWER
        social = social_share(d)
        for campaign in CAMPAIGNS:
            medium = campaign.utm_medium
            if medium in group_weight:
                part = social if medium == "paid_social" else 1 - social
                spend = budget * part * campaign.weight / group_weight[medium]
                spend *= rng.uniform(0.85, 1.15)
                price, click_rate = DELIVERY[campaign.campaign_type]
                if medium == "cpc":
                    clicks = round(spend / price)
                    impressions = round(clicks / click_rate)
                else:
                    impressions = round(spend / price * 1000)
                    clicks = round(impressions * click_rate)
            elif campaign is NEWSLETTER:
                spend, impressions = NEWSLETTER_FEE * history.scale, 0
                clicks = round(clicks_by_channel[d, "email"] * 1.05)
            else:
                spend = affiliate_sales.get(d, 0) * AFFILIATE_COMMISSION
                impressions = 0
                clicks = round(clicks_by_channel[d, "affiliate"] * 1.1)
            rows.append(
                {
                    "date": d,
                    "platform": campaign.platform,
                    "campaign_id": campaign.campaign_id,
                    "campaign_name": campaign.campaign_name,
                    "campaign_type": campaign.campaign_type,
                    "utm_source": campaign.utm_source,
                    "utm_medium": campaign.utm_medium,
                    "impressions": impressions,
                    "clicks": clicks,
                    "spend": money(round(spend)),
                }
            )
    return rows
