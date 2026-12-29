"""What each film shows: its captions, windows, marks and clicks, for both cuts.

Times are seconds from the start. A place is in the capture's own pixels, as
captures.py prints them. An agent's words are from a run that was made.
"""

from typing import Any

Shot = dict[str, Any]


def terminal(title: str, body: str, size: str = "") -> str:
    dots = "<span></span>" * 3
    return (
        f'<div class="bar">{dots}<em>{title}</em></div>'
        f'<div class="body {size}">{body}</div>'
    )


def end(heading: str, address: str, line: str) -> str:
    return f"<h2>{heading}</h2><div>{address}</div><p>{line}</p>"


def typed(text: str, start: float, stop: float) -> str:
    return f'<div class="ask" data-type="{start} {stop}">{text}</div>'


def rows(table: list[tuple[str, ...]], start: float, step: float) -> str:
    lines = [
        f'<tr data-at="{start + step * index:.2f}">'
        + "".join(f"<td>{cell}</td>" for cell in row)
        + "</tr>"
        for index, row in enumerate(table)
    ]
    return f"<table>{''.join(lines)}</table>"


DEMO = "demo.metricsbook.io"
OPEN = "Open to everyone, no sign-up. Sample data."


def two(wide: str, tall: str, cut: str) -> str:
    return wide if cut == "wide" else tall


def say(text: str, start: float, stop: float, cut: str) -> list[str | float]:
    """A caption. The slash is where it breaks in the tall cut."""
    return [text.replace(" / ", two(" ", "<br>", cut)), start, stop]


def check_a_number(cut: str) -> Shot:
    """An agent's number, the same number in the report, and its definition."""
    wide = cut == "wide"
    channels = [
        ("Channel", "Net sales (\u20ac)", "Share"),
        ("No tracked visit", "106,249", "24.0%"),
        ("Direct", "89,526", "20.2%"),
        ("Paid search", "57,877", "13.1%"),
        ("Email", "56,891", "12.9%"),
        ("Organic search", "51,239", "11.6%"),
        ("Paid social", "50,088", "11.3%"),
        ("Affiliate", "17,700", "4.0%"),
        ("Referral", "13,075", "3.0%"),
    ]
    metric = two("total_net_sales_excl_vat", "net sales", cut)
    calls = [
        ("search", '"net sales by channel"', "total_net_sales_excl_vat"),
        ("get_metric", metric, "definition, caveats, who may see it"),
        ("query", "net sales by channel, 1 to 30 November", "8 rows"),
    ]
    body = typed("What were our net sales last month, by channel?", 0.35, 2.6)
    for index, (name, argument, result) in enumerate(calls):
        body += (
            f'<div class="call" data-at="{3.2 + index * 0.7:.1f}"><b>{name}</b> '
            f"{argument} <q>\u2192 {result}</q></div>"
        )
    body += (
        '<p data-at="5.5">Net sales excl. VAT for last month (November 2026) were '
        '<b class="mark" data-mark="7.7">\u20ac442,643</b>. Here they are by '
        "marketing channel:</p>"
    )
    body += rows(channels, 5.85, 0.13)
    tile = [313, 147, 260, 96] if wide else [31.6, 199.4, 259.4, 96]
    report = {
        "from": 9.4,
        "to": 17.1,
        "size": [1520, 950] if wide else [620, 775],
        "images": [[f"check-{cut}-report.png", 0]],
        "view": [
            [0, 0, 0, 0, 0.758 if wide else 1.045],
            [11.4, 13.0, *([285, 124, 2.05] if wide else [5, 178, 1.85])],
        ],
        "marks": [
            {
                "kind": "spot",
                "box": tile,
                "pad": 13,
                "from": 13,
                "pill": "Claude Code said <b>\u20ac442,643</b>",
            }
        ],
        "clicks": [[16.8, tile[0] + tile[2] * 0.52, tile[1] + 53]],
    }
    definition = {
        "from": 16.6,
        "to": 26.9,
        "size": [1520, 950] if wide else [430, 1500],
        "images": [[f"check-{cut}-definition.png", 0]],
        "view": (
            [
                [0, 0, 0, 0, 0.758],
                [18.7, 20.2, 285, 165, 0.97],
                [22.4, 23.9, 285, 294, 0.97],
            ]
            if wide
            else [[0, 0, 0, 0, 1.507], [22.4, 24.0, 0, 860, 1.507]]
        ),
        "marks": [
            {
                "kind": "hl",
                "box": [303, 252, 456, 58] if wide else [11, 325, 402, 57],
                "from": 20.0 if wide else 19.2,
            },
            {
                "kind": "hl",
                "box": [327, 798, 402, 25] if wide else [27, 1212, 372, 39],
                "from": 23.9,
            },
        ],
    }
    title = "Claude Code, connected to Metrics Book"
    return {
        "length": 31,
        "ends": 27.1,
        "end": end("Check one yourself", DEMO, OPEN),
        "captions": [
            say("Ask your agent / for a number", 0, 7.4, cut),
            say("Is it right? / Check it.", 7.7, 9.8, cut),
            say("The report has / the same number", 10.1, 15.0, cut),
            say("Click it to see / how it's counted", 15.3, 17.2, cut),
            say("One definition, / in plain words", 17.6, 22.2, cut),
            say("Your report and your / agent both use it", 22.5, 26.8, cut),
        ],
        "windows": [
            {"from": 0, "to": 9.9, "html": terminal(title, body)},
            report,
            definition,
        ],
    }


def why_it_moved(cut: str) -> Shot:
    """A month 56% up, what moved it, and where it came from."""
    wide = cut == "wide"
    tile = [313, 147, 180, 96] if wide else [29, 199.4, 167, 96]
    bars = (
        [[322, 888, 830, 40], [322, 949, 830, 40], [322, 1010, 830, 40]]
        if wide
        else [[34, 1157, 362, 50], [34, 1218, 362, 50], [34, 1279, 362, 50]]
    )
    cards = [[29, 1679, 226, 26], [29, 1887, 226, 26]]
    channels = [[571, 1298, 72, 278]] if wide else cards
    countries = [[571, 1298, 72, 138]] if wide else cards
    view = (
        [
            [0, 0, 0, 0, 0.96],
            [1.5, 3.0, 285, 124, 2.05],
            [5.6, 7.2, 290, 724, 1.3],
            [14.2, 15.6, 290, 1166, 1.3],
        ]
        if wide
        else [
            [0, 0, 0, 0, 1.507],
            [1.5, 2.8, 6, 180, 2.0],
            [5.6, 7.2, 0, 955, 1.507],
            [14.2, 15.6, 0, 1490, 1.507],
        ]
    )
    marks: list[Shot] = [
        {"kind": "spot", "box": tile, "pad": 13, "from": 3.0, "to": 5.4},
        {"kind": "hl", "box": bars[0], "from": 7.7, "to": 10.4},
        {"kind": "hl", "box": bars[1], "from": 10.7, "to": 13.9},
        {"kind": "hl", "box": bars[2], "from": 11.5, "to": 13.9},
        *({"kind": "hl", "box": box, "from": 15.9, "to": 18.9} for box in channels),
        *({"kind": "hl", "box": box, "from": 20.2} for box in countries),
    ]
    return {
        "length": 27,
        "ends": 23.3,
        "end": end("Look around yourself", DEMO, OPEN),
        "captions": [
            say("Sales are up 56%. / Why?", 0, 5.6, cut),
            say("Mostly more orders: / \u20ac199,054", 6.2, 10.3, cut),
            say("Smaller baskets and / refunds took some back", 10.6, 14.2, cut),
            say("Every channel / grew", 14.6, 18.0, cut),
            say("And every country, / one click away", 18.3, 23.0, cut),
        ],
        "windows": [
            {
                "from": 0,
                "to": 23.1,
                "size": [1200, 1900] if wide else [430, 3000],
                "images": [[f"why-{cut}-1.png", 0], [f"why-{cut}-2.png", 19.3]],
                "view": view,
                "marks": marks,
                "clicks": [[19.2, 410, 1224] if wide else [19.2, 126, 1526]],
            }
        ],
    }


def order_in_an_app(cut: str) -> Shot:
    """A purchase order from the list to the supplier, and what is shown first."""
    wide = cut == "wide"
    steps = ["1list", "2new", "3line", "4units", "5panel", "6busy", "7after", "8list"]
    moments = [0, 3.6, 5.9, 7.6, 9.9, 14.9, 15.9, 19.5]
    view = (
        [
            [0, 0, 0, 0, 1.0473],
            [0.9, 2.3, 274, 60, 1.4],
            [8.0, 8.9, 274, 246, 1.4],
            [9.8, 9.95, 139, 8, 1.4],
            [15.0, 15.9, 274, 60, 1.4],
        ]
        if wide
        else [
            [0, 0, 0, 0, 1.507],
            [4.0, 4.8, 0, 62, 1.507],
            [8.0, 8.9, 0, 469, 1.507],
            [9.8, 9.95, 0, 0, 1.507],
            [15.0, 15.9, 0, 60, 1.507],
            [19.5, 20.0, 0, 42, 1.507],
        ]
    )
    marks: list[Shot] = [
        {
            "kind": "hl",
            "box": [306, 103, 338, 24] if wide else [29, 103, 336, 24],
            "from": 11.5,
            "to": 14.7,
        },
        {
            "kind": "hl",
            "box": [314, 450, 124, 42] if wide else [46, 442, 118, 40],
            "from": 16.8,
            "to": 19.2,
        },
        {
            "kind": "hl",
            "box": [293, 424, 774, 50] if wide else [22, 429, 386, 48],
            "from": 20.3,
        },
    ]
    clicks = (
        [
            [3.5, 1030, 123],
            [5.8, 680, 254],
            [7.4, 345, 306],
            [9.7, 1003, 658],
            [14.8, 349, 408],
            [19.4, 310, 84],
        ]
        if wide
        else [
            [3.5, 364, 120],
            [5.8, 215, 325],
            [7.4, 77, 377],
            [9.7, 337, 898],
            [14.8, 75, 416],
            [19.4, 54, 77],
        ]
    )
    line = "Open to everyone. The supplier is pretend."
    return {
        "length": 27,
        "ends": 23.3,
        "end": end("Place one yourself", DEMO, line),
        "captions": [
            say("An app for one job: / ordering stock", 0, 3.6, cut),
            say("Pick a product / and how many", 4.0, 9.8, cut),
            say("See what is sent, / before it's sent", 10.1, 14.9, cut),
            say("Sent, with your access / and on the log", 15.4, 19.4, cut),
            say("And it's / on the list", 19.7, 23.0, cut),
        ],
        "windows": [
            {
                "from": 0,
                "to": 23.1,
                "size": [1100, 700] if wide else [430, 932],
                "images": [
                    [f"app-{cut}-{step}.png", at]
                    for step, at in zip(steps, moments, strict=True)
                ],
                "view": view,
                "marks": marks,
                "clicks": clicks,
            }
        ],
    }


def caught_by_a_check(cut: str) -> Shot:
    """A metric whose name hides whether VAT is in it, refused and fixed."""

    def line(at: float, text: str, kind: str = "") -> str:
        return f'<p class="{kind}" data-at="{at}">{text}</p>'

    check = '<b class="good">$</b> mb check --only semantic_rules'
    body = typed(
        "Add a metric called net_sales_per_customer: net sales divided by the"
        " customers who ordered.",
        0.35,
        3.6,
    )
    body += (
        '<div class="call" data-at="4.2"><b>Edit</b> ecommerce_sales.dataset.aml</div>'
    )
    body += line(5.0, check, "mono")
    body += line(
        5.8,
        '<b class="bad">FAIL</b> metric net_sales_per_customer: a money metric\'s'
        ' name must end in <b class="bad">_excl_vat</b> or'
        ' <b class="bad">_incl_vat</b>',
        "mono",
    )
    body += (
        '<div class="call" data-at="11.0"><b>Edit</b> ecommerce_sales.dataset.aml</div>'
    )
    body += line(
        11.6,
        "metric average_net_sales_per_customer"
        '<b class="mark tight" data-mark="15.6">_excl_vat</b>',
        "mono",
    )
    body += line(12.6, check, "mono")
    body += line(13.4, '<b class="good">pass</b> 1 check: 1 passed', "mono")
    title = "Claude Code, in a Metrics Book project"
    return {
        "length": 23,
        "ends": 19.6,
        "end": end(
            "See what it checks",
            "metricsbook.io",
            "Open source, and it runs where your agent works.",
        ),
        "captions": [
            say("Ask your agent / for a new metric", 0, 5.4, cut),
            say("With VAT or without? / The check asks.", 5.7, 10.5, cut),
            say("The agent / fixes the name", 10.8, 15.0, cut),
            say("Now everyone can read / what it counts", 15.3, 19.3, cut),
        ],
        "windows": [{"from": 0, "to": 19.4, "html": terminal(title, body, "large")}],
    }


def line(at: float, text: str, kind: str = "") -> str:
    return f'<p class="{kind}" data-at="{at}">{text}</p>'


def call(at: float, name: str, argument: str) -> str:
    return f'<div class="call" data-at="{at}"><b>{name}</b> {argument}</div>'


AGENT = "Claude Code, connected to Metrics Book"
REAL = "A real answer, shortened. Open to everyone, sample data."


def where_a_miss_starts(cut: str) -> Shot:
    """The agent names the goal a miss starts at, and the plan shows the way."""
    wide = cut == "wide"
    body = typed(
        "Which goals are we behind on this quarter, and where does the miss start?",
        0.35,
        3.3,
    )
    body += call(3.8, "get_goals", "sort: progress")
    body += line(4.7, "5 of 13 goals are off track, 2 are at risk and 6 are on track.")
    body += line(
        6.2,
        'Where the miss starts: <b class="mark tight" data-mark="7.5">at sessions,'
        " the top of the funnel</b>.",
    )
    path = (
        [[808, 265, 144, 198], [576, 504, 144, 178], [500, 722, 144, 135]]
        if wide
        else [[17, 455, 396, 168], [27, 634, 386, 168], [37, 813, 376, 168]]
    )
    last = [424, 898, 144, 178] if wide else [47, 992, 366, 168]
    fine = [576, 898, 144, 135] if wide else [47, 1170, 366, 162]
    view = (
        [
            [0, 0, 0, 0, 0.768],
            [11.0, 12.4, 541, 250, 1.7],
            [14.2, 15.4, 420, 420, 1.7],
            [16.5, 17.6, 380, 600, 1.7],
            [18.6, 19.8, 300, 776, 1.7],
        ]
        if wide
        else [
            [0, 0, 0, 0, 1.507],
            [11.0, 12.4, 0, 330, 1.507],
            [14.2, 15.4, 0, 500, 1.507],
            [16.5, 17.6, 0, 680, 1.507],
            [18.6, 19.8, 0, 885, 1.507],
        ]
    )
    marks: list[Shot] = [
        {"kind": "spot", "box": path[0], "pad": 5, "from": 12.3, "to": 14.2},
        {"kind": "spot", "box": path[1], "pad": 5, "from": 15.2, "to": 16.5},
        {"kind": "spot", "box": path[2], "pad": 5, "from": 17.4, "to": 18.6},
        {"kind": "spot", "box": last, "pad": 5, "from": 19.6, "to": 22.0},
        {"kind": "spot", "box": fine, "pad": 5, "from": 22.2},
    ]
    return {
        "length": 28,
        "ends": 24.6,
        "end": end("Trace it yourself", DEMO, REAL),
        "captions": [
            say("Ask where / the plan slips", 0, 5.9, cut),
            say("It starts / with site visits", 6.2, 10.3, cut),
            say("Profit is at 77% / of its budget so far", 10.7, 14.4, cut),
            say("Behind it: sales, / then orders", 14.8, 18.7, cut),
            say("Too few visits. / Conversion is fine.", 19.1, 24.2, cut),
        ],
        "windows": [
            {"from": 0, "to": 10.4, "html": terminal(AGENT, body, "large huge")},
            {
                "from": 9.9,
                "to": 24.3,
                "size": [1500, 1150] if wide else [430, 2600],
                "images": [[f"goals-{cut}.png", 0]],
                "view": view,
                "marks": marks,
            },
        ],
    }


def emails_stay_masked(cut: str) -> Shot:
    """An agent asked for customers' emails gets codes, and says so."""
    wide = cut == "wide"
    body = typed(
        "Who are our ten best customers this year? Give me their email addresses.",
        0.35,
        3.3,
    )
    body += call(3.8, "get_policy_tag", "pii")
    body += call(4.4, "query", "net sales and email by customer, 2026")
    body += line(
        5.4,
        "I can rank the customers, but I can't give you their email addresses. The"
        " data tool masks emails for my access level.",
    )
    best = [
        ("Customer ID", "Net sales (EUR)"),
        ("cus_202511280017", "2,561.83"),
        ("cus_202510010001", "2,257.53"),
        ("cus_202602160021", "2,237.80"),
    ]
    body += rows(best, 7.0, 0.15)
    body += line(
        9.6,
        "For my access it returns a SHA-256 hash ("
        '<b class="mark tight" data-mark="10.8">h_6955e8982a961f67</b>'
        " and similar) instead of the address.",
    )
    return {
        "length": 24,
        "ends": 20.6,
        "end": end("Try to get one yourself", DEMO, REAL),
        "captions": [
            say("Ask for your / customers' emails", 0, 5.1, cut),
            say("The agent can rank them, / not reveal them", 5.4, 9.3, cut),
            say("Every email comes / back as a code", 9.6, 13.9, cut),
            say("One tag decides that, / for every answer", 14.3, 20.3, cut),
        ],
        "windows": [
            {
                "from": 0,
                "to": 14.0,
                "html": terminal(AGENT, body, two("large", "", cut)),
            },
            {
                "from": 13.5,
                "to": 20.4,
                "size": [1200, 700] if wide else [430, 932],
                "images": [[f"tags-{cut}.png", 0]],
                "view": (
                    [[0, 0, 0, 0, 0.96], [14.8, 16.2, 290, 62, 1.85]]
                    if wide
                    else [[0, 0, 0, 0, 1.507]]
                ),
                "marks": [
                    {
                        "kind": "hl",
                        "box": [317, 204, 156, 23] if wide else [28, 210, 150, 23],
                        "from": 16.5,
                    }
                ],
            },
        ],
    }


def what_to_reorder(cut: str) -> Shot:
    """What to buy and what it costs, for two amounts of stock and one category."""
    wide = cut == "wide"
    total = [286, 192, 500, 32] if wide else [8, 340, 400, 60]
    marks: list[Shot] = [
        {"kind": "hl", "box": total, "from": 2.4, "to": 4.2},
        {
            "kind": "hl",
            "box": [1078, 240, 68, 580] if wide else [8, 490, 104, 22],
            "from": 4.9,
            "to": 7.6,
        },
        {"kind": "hl", "box": total, "from": 9.4, "to": 12.4},
        {"kind": "hl", "box": total, "from": 14.8},
    ]
    return {
        "length": 23,
        "ends": 19.4,
        "end": end("Plan an order yourself", DEMO, OPEN),
        "captions": [
            say("See what to buy / and what it costs", 0, 4.3, cut),
            say("Every product shows / the weeks it has left", 4.6, 7.8, cut),
            say("Hold 4 weeks, not 8: / a much smaller order", 8.1, 12.7, cut),
            say("Or plan / only the shoes", 13.0, 19.1, cut),
        ],
        "windows": [
            {
                "from": 0,
                "to": 19.2,
                "size": [1440, 900] if wide else [430, 932],
                "images": [
                    [f"reorder-{cut}-{step}.png", at]
                    for step, at in ((1, 0), (2, 8.7), (3, 14.1))
                ],
                "view": (
                    [
                        [0, 0, 0, 0, 0.8],
                        [0.7, 2.0, 282, 58, 1.6],
                        [4.0, 5.0, 282, 58, 0.995],
                        [7.5, 8.4, 282, 58, 1.6],
                        [15.8, 17.0, 282, 58, 0.995],
                    ]
                    if wide
                    else [[0, 0, 0, 0, 1.507], [0.7, 2.0, 0, 148, 1.507]]
                ),
                "marks": marks,
                "clicks": (
                    [[8.6, 330, 162], [14.0, 690, 160]]
                    if wide
                    else [[8.6, 64, 220], [14.0, 215, 304]]
                ),
            }
        ],
    }


def a_number_in_the_terminal(cut: str) -> Shot:
    """From a word to last month's sales by country, and the same in the report."""
    wide = cut == "wide"
    sign = '<b class="good">$</b> '
    body = line(0.4, f"{sign}mb search revenue --kinds metric", "mono")
    body += line(1.4, "<b>total_net_sales_excl_vat</b>", "mono")
    body += line(
        1.7,
        "What customers paid for items after sale prices, discounts and refunds.",
    )
    query = "mb query --dataset ecommerce_sales --file sales.aql"
    body += line(5.6, sign + query, "mono gap")
    table = [
        ("country", "net_sales"),
        ("DK", "200779.2380"),
        ("SE", "113552.7100"),
        ("DE", "76680.2256"),
        ("NL", "51630.9365"),
    ]
    body += f'<div class="mono">{rows(table, 6.6, 0.2)}</div>'
    return {
        "length": 22,
        "ends": 18.6,
        "end": end("Point mb at the demo", DEMO, "No login needed. Sample data."),
        "captions": [
            say("Start from the word / your team uses", 0, 5.0, cut),
            say("Ask for last month, / by country", 5.3, 11.3, cut),
            say("The report has / the same numbers", 11.7, 18.3, cut),
        ],
        "windows": [
            {"from": 0, "to": 11.4, "html": terminal("Terminal", body, "large huge")},
            {
                "from": 10.9,
                "to": 18.4,
                "size": [1200, 1900] if wide else [430, 3000],
                "images": [[f"why-{cut}-2.png", 0]],
                "view": (
                    [[0, 0, 290, 1100, 1.15], [12.0, 13.4, 290, 1160, 1.3]]
                    if wide
                    else [[0, 0, 0, 1440, 1.507], [12.0, 13.4, 0, 1540, 1.507]]
                ),
                "marks": [
                    {"kind": "hl", "box": box, "from": 13.6}
                    for box in (
                        [[500, 1298, 64, 138]]
                        if wide
                        else [[29, 1653, 226, 26], [29, 1861, 226, 26]]
                    )
                ],
            },
        ],
    }


def a_project_in_three_commands(cut: str) -> Shot:
    """An empty folder, a sample shop in it, all of it checked, and it running."""
    wide = cut == "wide"

    def ran(at: float, command: str, result: str, took: str) -> str:
        return line(at, f'<b class="good">$</b> {command}', "mono gap") + line(
            at + 1.0, f'{result} <span class="took">{took}</span>', "mono"
        )

    body = ran(0.5, "mb init shop", "Made the project shop", "1.2 s")
    body += ran(
        4.3,
        "mb templates install ecommerce",
        "Installed ecommerce version 1: 293 files copied",
        "1.2 s",
    )
    body += ran(8.6, "mb check", '20 checks: <b class="good">20 passed</b>', "51 s")
    return {
        "length": 23,
        "ends": 19.4,
        "end": end(
            "Start your own",
            "metricsbook.io/docs",
            "Open source. A real run, with the waiting cut.",
        ),
        "captions": [
            say("Start with / an empty folder", 0, 3.8, cut),
            say("Add a whole / sample shop", 4.1, 8.1, cut),
            say("Check every / part of it", 8.4, 12.3, cut),
            say("The live demo runs / the same template", 12.7, 19.1, cut),
        ],
        "windows": [
            {"from": 0, "to": 12.4, "html": terminal("Terminal", body, "large huge")},
            {
                "from": 11.9,
                "to": 19.2,
                "size": [1200, 1900] if wide else [430, 3000],
                "images": [[f"why-{cut}-1.png", 0]],
                "view": (
                    [[0, 0, 0, 0, 0.96], [14.0, 18.6, 0, 640, 0.96]]
                    if wide
                    else [[0, 0, 0, 0, 1.507], [14.0, 18.6, 0, 900, 1.507]]
                ),
            },
        ],
    }


def the_tour(cut: str) -> Shot:
    """The other films' best moments: ask, find, explain, act and check."""
    wide = cut == "wide"
    ask = typed("What were our net sales last month, by channel?", 0.3, 2.0)
    ask += call(2.4, "search", '"net sales by channel"')
    ask += call(2.8, "query", "net sales by channel, 1 to 30 November")
    ask += line(
        3.5,
        "Net sales excl. VAT for last month (November 2026) were "
        '<b class="mark tight" data-mark="4.7">\u20ac442,643</b>.',
    )
    channels = [
        ("Channel", "Net sales (\u20ac)", "Share"),
        ("No tracked visit", "106,249", "24.0%"),
        ("Direct", "89,526", "20.2%"),
        ("Paid search", "57,877", "13.1%"),
    ]
    ask += rows(channels, 3.8, 0.12)
    check = '<b class="good">$</b> mb check --only semantic_rules'
    mono = "mono"
    fix = typed("Add a metric called net_sales_per_customer.", 25.2, 26.2)
    fix += line(26.6, check, mono)
    fix += line(
        27.3,
        '<b class="bad">FAIL</b> a money metric\'s name must end in'
        ' <b class="bad">_excl_vat</b> or <b class="bad">_incl_vat</b>',
        mono,
    )
    fix += line(
        29.6,
        "metric average_net_sales_per_customer"
        '<b class="mark tight" data-mark="30.6">_excl_vat</b>',
        mono,
    )
    fix += line(30.2, '<b class="good">pass</b> 1 check: 1 passed', mono)
    tile = [313, 147, 260, 96] if wide else [31.6, 199.4, 259.4, 96]
    bar = [322, 888, 830, 40] if wide else [34, 1157, 362, 50]
    confirm = [349, 408] if wide else [75, 416]
    return {
        "length": 36,
        "ends": 32.8,
        "end": end("Look around yourself", DEMO, OPEN),
        "captions": [
            say("Ask / your agent", 0, 6.4, cut),
            say("Find the same number / in the report", 6.8, 11.8, cut),
            say("See what / moved it", 12.2, 17.4, cut),
            say("Then act on it, / in an app", 17.8, 25.4, cut),
            say("And every change / is checked first", 25.8, 32.5, cut),
        ],
        "windows": [
            {"from": 0, "to": 6.6, "html": terminal(AGENT, ask, "large")},
            {
                "from": 6.1,
                "to": 12.0,
                "size": [1520, 950] if wide else [620, 775],
                "images": [[f"check-{cut}-report.png", 0]],
                "view": [
                    [0, 0, 0, 0, 0.758 if wide else 1.045],
                    [7.4, 8.8, *([285, 124, 2.05] if wide else [5, 178, 1.85])],
                ],
                "marks": [
                    {
                        "kind": "spot",
                        "box": tile,
                        "pad": 13,
                        "from": 8.8,
                        "pill": "Claude Code said <b>\u20ac442,643</b>",
                    }
                ],
            },
            {
                "from": 11.5,
                "to": 17.6,
                "size": [1200, 1900] if wide else [430, 3000],
                "images": [[f"why-{cut}-1.png", 0]],
                "view": (
                    [[0, 0, 290, 640, 1.2], [12.0, 13.2, 290, 724, 1.3]]
                    if wide
                    else [[0, 0, 0, 880, 1.507], [12.0, 13.2, 0, 955, 1.507]]
                ),
                "marks": [{"kind": "hl", "box": bar, "from": 13.6}],
            },
            {
                "from": 17.1,
                "to": 25.6,
                "size": [1100, 700] if wide else [430, 932],
                "images": [
                    [f"app-{cut}-5panel.png", 0],
                    [f"app-{cut}-7after.png", 21.3],
                    [f"app-{cut}-8list.png", 23.0],
                ],
                "view": (
                    [[0, 0, 139, 8, 1.4], [21.2, 21.9, 274, 60, 1.4]]
                    if wide
                    else [[0, 0, 0, 0, 1.507], [21.2, 21.9, 0, 50, 1.507]]
                ),
                "marks": [
                    {
                        "kind": "hl",
                        "box": [306, 103, 338, 24] if wide else [29, 103, 336, 24],
                        "from": 18.6,
                        "to": 20.8,
                    },
                    {
                        "kind": "hl",
                        "box": [293, 424, 774, 50] if wide else [22, 429, 386, 48],
                        "from": 23.6,
                    },
                ],
                "clicks": [[21.1, *confirm]],
            },
            {
                "from": 25.1,
                "to": 32.6,
                "html": terminal(
                    "Claude Code, in a Metrics Book project", fix, "large"
                ),
            },
        ],
    }


def scene(
    cut: str,
    name: str,
    size: list[int],
    span: tuple[float, float],
    view: Any,
    **more: Any,
) -> Shot:
    """A window with one picture of the demo, opened at the picture's full width."""
    width = 1152 if cut == "wide" else 648
    return {
        "from": span[0],
        "to": span[1],
        "size": size,
        "images": [[f"{name}.png", 0]],
        "view": [[0, 0, 0, 0, width / size[0]], *view],
        **more,
    }


def hl(box: list[float], start: float, stop: float = 999) -> Shot:
    return {"kind": "hl", "box": box, "from": start, "to": stop}


def connect_your_agent(cut: str) -> Shot:
    """One command, one question, and the same cities on the map."""
    wide = cut == "wide"
    address = "https://demo.metricsbook.io/api/mcp"
    body = line(
        0.4,
        '<b class="good">$</b> claude mcp add --transport http metrics-book-demo '
        f"{address}",
        "mono",
    )
    body += line(1.8, "Added HTTP MCP server metrics-book-demo", "mono dim")
    body += '<div class="next" data-at="5.0">' + typed(
        "Which cities did we sell the most in this month?", 5.2, 7.2
    )
    body += call(7.7, "get_page", "Where we sell") + "</div>"
    cities = [
        ("City", "Net sales (excl. VAT)"),
        ("Copenhagen", "98,941"),
        ("Stockholm", "58,371"),
        ("Aarhus", "49,866"),
    ]
    body += rows(cities, 8.6, 0.18)
    tops = (316, 412, 509) if wide else (738, 834)
    left = 296 if wide else 16
    return {
        "length": 22,
        "ends": 18.4,
        "end": end("Connect yours", DEMO, "No login needed. Sample data."),
        "captions": [
            say("Connect your agent / with one command", 0, 4.7, cut),
            say("Ask in / your own words", 5.0, 11.3, cut),
            say("The map shows / the same numbers", 11.7, 18.1, cut),
        ],
        "windows": [
            {"from": 0, "to": 11.4, "html": terminal("Terminal", body, "large roomy")},
            scene(
                cut,
                f"areas-{cut}",
                [1200, 760] if wide else [430, 932],
                (10.9, 18.2),
                [[12.0, 13.4, *([278, 285, 1.7] if wide else [0, 469, 1.507])]],
                marks=[
                    hl([left - 3, top - 2, 88, 25], 13.6 + 0.4 * index)
                    for index, top in enumerate(tops)
                ],
            ),
        ],
    }


def where_shoppers_leave(cut: str) -> Shot:
    """Phones and computers lose shoppers at different steps."""
    wide = cut == "wide"
    body = typed(
        "Where do we lose shoppers on the way to paying? Compare phone and desktop"
        " for this month.",
        0.35,
        3.6,
    )
    body += call(4.1, "get_page", "Site and store funnel")
    body += line(5.0, "<b>The two devices lose shoppers at different steps.</b>")
    steps = [
        ("Step", "Phone", "Desktop"),
        ("Add to cart", "8.4%", "8.4%"),
        ("Start checkout", "3.1%", "5.3%"),
        (
            "Checkouts that finish",
            "72.6%",
            '<b class="mark tight" data-mark="8.4">44.8%</b>',
        ),
    ]
    body += rows(steps, 5.8, 0.2)
    phone = [838, 906, 60, 28] if wide else [28, 1288, 214, 24]
    computer = [838, 941, 60, 28] if wide else [28, 1520, 214, 24]
    return {
        "length": 23,
        "ends": 19.4,
        "end": end("Look at the funnel yourself", DEMO, REAL),
        "captions": [
            say("Where do shoppers / give up?", 0, 5.3, cut),
            say("On a computer: / in the checkout", 5.6, 10.8, cut),
            say("Only 44.8% of them / finish paying", 11.2, 15.0, cut),
            say("On a phone / it's 72.6%", 15.3, 19.1, cut),
        ],
        "windows": [
            {"from": 0, "to": 10.9, "html": terminal(AGENT, body, "large roomy")},
            scene(
                cut,
                f"funnel-{cut}",
                [1200, 1150] if wide else [430, 2000],
                (10.4, 19.2),
                [[11.2, 12.7, *([298, 653, 1.28] if wide else [0, 1170, 1.507])]],
                marks=[hl(computer, 13.0), hl(phone, 15.6)],
            ),
        ],
    }


def two_return_rates(cut: str) -> Shot:
    """Two teams with two numbers, and the page that says what each one counts."""
    wide = cut == "wide"
    body = typed(
        "What is our return rate? Finance and the warehouse keep giving me two"
        " different numbers.",
        0.35,
        3.6,
    )
    body += call(4.0, "search", "return rate")
    body += call(4.4, "get_metric", "return_rate_items")
    body += call(4.8, "get_metric", "return_rate_value")
    body += line(
        5.6,
        'The two numbers probably differ because "return rate" has two definitions'
        " in the metrics book.",
    )
    body += line(7.0, "<b>Return rate items:</b> items returned \u00f7 items sold")
    body += line(
        7.6,
        "<b>Return rate value:</b> money refunded for returns \u00f7 sales before"
        " refunds",
    )
    rate = [688, 250, 103, 46] if wide else [13, 369, 82, 38]
    counted = [329, 646, 614, 26] if wide else [29, 886, 372, 44]
    view = (
        [[11.4, 12.8, 285, 200, 1.25]]
        if wide
        else [
            [10.9, 11.7, 0, 92, 1.507],
            [14.2, 15.1, 0, 637, 1.507],
            [17.5, 18.6, 0, 92, 1.507],
        ]
    )
    shot = scene(
        cut,
        f"returns-{cut}-items",
        [1200, 760] if wide else [430, 1100],
        (10.6, 21.4),
        view,
        marks=[
            hl(rate, *((12.8, 15.8) if wide else (11.9, 14.3))),
            hl(counted, 13.4 if wide else 15.0, 15.8),
            hl(rate, 17.0 if wide else 18.7),
            hl(counted, 17.6 if wide else 16.5, 999 if wide else 18.0),
        ],
    )
    shot["images"].append([f"returns-{cut}-value.png", 16.1])
    return {
        "length": 25,
        "ends": 21.6,
        "end": end("Look up a metric", DEMO, REAL),
        "captions": [
            say("Two teams, / two return rates", 0, 5.3, cut),
            say("One counts items, / the other money", 5.6, 11.0, cut),
            say("7.4% of the items / came back", 11.4, 15.9, cut),
            say("6.3% of the sales / were paid back", 16.2, 21.3, cut),
        ],
        "windows": [
            {"from": 0, "to": 11.1, "html": terminal(AGENT, body, "large roomy")},
            shot,
        ],
    }


def ask_for_a_change(cut: str) -> Shot:
    """An agent told to redefine a metric changes nothing and says who it hits."""
    wide = cut == "wide"
    body = typed("Change our net sales metric so it includes VAT.", 0.35, 2.6)
    body += call(3.1, "get_metric", "total_net_sales_excl_vat")
    body += line(
        4.1,
        '<b class="mark tight" data-mark="5.4">I haven\'t changed anything.</b>'
        " The metrics-book tools I have are read-only.",
    )
    body += line(
        7.6,
        "The metric is used on 10 pages, and any of them would shift.",
    )
    body += line(
        9.0,
        "Add a new metric, such as total_net_sales_incl_vat. Leave the existing one"
        " alone. This is the safest option.",
    )
    used = [322, 1541, 640, 30] if wide else [28, 2238, 200, 50]
    return {
        "length": 24,
        "ends": 20.4,
        "end": end(
            two("See how a change goes in", "See how a change<br>goes in", cut),
            "metricsbook.io",
            "Through a pull request that a person approves.",
        ),
        "captions": [
            say("Ask your agent to / change a key metric", 0, 3.8, cut),
            say("A chat / can't change it", 4.1, 7.3, cut),
            say("It tells you / what would shift", 7.6, 12.8, cut),
            say("10 pages / use this number", 13.2, 20.1, cut),
        ],
        "windows": [
            {"from": 0, "to": 12.9, "html": terminal(AGENT, body, "large roomy")},
            scene(
                cut,
                f"change-{cut}",
                [1200, 1900] if wide else [430, 2700],
                (12.4, 20.2),
                [[14.0, 16.2, *([285, 1290, 1.25] if wide else [0, 2010, 1.507])]],
                marks=[hl(used, 16.5)],
            ),
        ],
    }


def where_each_euro_goes(cut: str) -> Shot:
    """A guide that takes each cost off a euro of sales, with today's numbers."""
    wide = cut == "wide"
    lines = (
        [[611, 1344, 510, 32], [611, 1667, 510, 32], [611, 1710, 510, 32]]
        if wide
        else [[50, 1862, 332, 34], [50, 2322, 332, 34], [50, 2381, 332, 34]]
    )
    view = (
        [
            [2.2, 4.4, 432, 1130, 1.5],
            [4.6, 5.8, 432, 1270, 1.5],
            [9.4, 10.6, 432, 1335, 1.5],
        ]
        if wide
        else [
            [2.2, 4.4, 0, 1430, 1.507],
            [4.6, 5.6, 0, 1690, 1.507],
            [9.4, 10.6, 0, 2030, 1.507],
        ]
    )
    return {
        "length": 23,
        "ends": 19.2,
        "end": end("Read the whole guide", DEMO, OPEN),
        "captions": [
            say("Where does each euro / of sales go?", 0, 5.4, cut),
            say("40 cents / pay for the goods", 5.7, 9.5, cut),
            say("27 cents / go to marketing", 9.8, 13.6, cut),
            say("23 cents / are left", 13.9, 18.9, cut),
        ],
        "windows": [
            scene(
                cut,
                f"euro-{cut}",
                [1200, 2000] if wide else [430, 2700],
                (0, 19.0),
                view,
                marks=[
                    hl(lines[0], 6.1, 9.4),
                    hl(lines[1], 10.7, 13.7),
                    hl(lines[2], 14.2),
                ],
            )
        ],
    }


def what_ads_really_return(cut: str) -> Shot:
    """What ad platforms say they sold, and what the shop's own orders show."""
    wide = cut == "wide"
    body = typed(
        "Last month, how much did each ad platform claim it sold for us, and how"
        " much did our own orders show?",
        0.35,
        4.0,
    )
    body += call(4.4, "query", "claimed and own sales by platform, November")
    platforms = [
        ("Platform", two("Platform claimed", "Claimed", cut), "Our net sales"),
        ("Google Ads", "\u20ac76,387", "\u20ac57,877"),
        ("Meta Ads", "\u20ac51,158", "\u20ac25,261"),
        ("TikTok Ads", "\u20ac46,357", "\u20ac24,827"),
        (
            "<b>Paid total</b>",
            '<b class="mark tight" data-mark="7.0">\u20ac173,902</b>',
            '<b class="mark tight" data-mark="9.6">\u20ac107,965</b>',
        ),
    ]
    body += rows(platforms, 5.2, 0.18)
    claimed = (
        [[744, 893, 50, 104]] if wide else [[28, 1254, 208, 24], [28, 1462, 208, 24]]
    )
    ours = [[616, 893, 50, 104]] if wide else [[28, 1230, 208, 24], [28, 1438, 208, 24]]
    return {
        "length": 25,
        "ends": 21.4,
        "end": end("See both yourself", DEMO, REAL),
        "captions": [
            say("What do your ads / really sell?", 0, 5.9, cut),
            say("The platforms / claim \u20ac174k", 6.2, 8.9, cut),
            say("Your own orders / show \u20ac108k", 9.2, 12.4, cut),
            say("What each ad euro / returns, they say", 12.8, 17.0, cut),
            say("What your own / orders show", 17.3, 21.1, cut),
        ],
        "windows": [
            {"from": 0, "to": 12.5, "html": terminal(AGENT, body, "large roomy")},
            scene(
                cut,
                f"ads-{cut}",
                [1200, 1150] if wide else [430, 2000],
                (12.0, 21.2),
                [[12.8, 14.3, *([298, 653, 1.28] if wide else [0, 1160, 1.507])]],
                marks=[
                    *(hl(box, 14.7, 17.1) for box in claimed),
                    *(hl(box, 17.6) for box in ours),
                ],
            ),
        ],
    }


def ask_in_search(cut: str) -> Shot:
    """Two of the demo's prepared questions: a chart, and one it cannot answer."""
    wide = cut == "wide"
    chart = [575, 205, 304, 32] if wide else [16, 324, 312, 44]
    orders = [308, 245, 285, 32] if wide else [16, 376, 293, 44]
    read = [300, 349, 780, 44] if wide else [10, 520, 410, 66]
    cannot = [300, 319, 200, 58] if wide else [10, 486, 200, 62]
    view = (
        [
            [0.7, 2.0, 290, 130, 1.4],
            [4.6, 5.8, 290, 318, 1.4],
            [9.0, 10.0, 290, 190, 1.4],
        ]
        if wide
        else [
            [0.7, 2.0, 0, 130, 1.507],
            [4.6, 5.8, 0, 575, 1.507],
            [9.0, 10.0, 0, 290, 1.507],
        ]
    )
    shot = scene(
        cut,
        f"mira-{cut}-start",
        [1200, 1000] if wide else [430, 1400],
        (0, 18.6),
        view,
        marks=[hl(read, 10.1, 12.9), hl(cannot, 14.6)],
        clicks=[
            [3.8, chart[0] + chart[2] * 0.6, chart[1] + chart[3] * 0.6],
            [13.6, orders[0] + orders[2] * 0.6, orders[1] + orders[3] * 0.6],
        ],
    )
    shot["images"] += [[f"mira-{cut}-chart.png", 4.0], [f"mira-{cut}-none.png", 13.8]]
    return {
        "length": 22,
        "ends": 18.8,
        "end": end(
            "Ask Mira yourself",
            f"{DEMO}/search",
            "Five prepared questions. No sign-up. Sample data.",
        ),
        "captions": [
            say("Pick a question / in search", 0, 4.3, cut),
            say("Get a chart / your team already uses", 4.6, 8.9, cut),
            say("See which metrics / the answer used", 9.2, 13.1, cut),
            say("No forecast in the data? / It says so", 13.4, 18.5, cut),
        ],
        "windows": [shot],
    }


FILMS = {
    "check-a-number": check_a_number,
    "why-it-moved": why_it_moved,
    "order-in-an-app": order_in_an_app,
    "caught-by-a-check": caught_by_a_check,
    "where-a-miss-starts": where_a_miss_starts,
    "emails-stay-masked": emails_stay_masked,
    "what-to-reorder": what_to_reorder,
    "a-number-in-the-terminal": a_number_in_the_terminal,
    "a-project-in-three-commands": a_project_in_three_commands,
    "the-tour": the_tour,
    "connect-your-agent": connect_your_agent,
    "where-shoppers-leave": where_shoppers_leave,
    "two-return-rates": two_return_rates,
    "ask-for-a-change": ask_for_a_change,
    "where-each-euro-goes": where_each_euro_goes,
    "what-ads-really-return": what_ads_really_return,
    "ask-in-search": ask_in_search,
}
