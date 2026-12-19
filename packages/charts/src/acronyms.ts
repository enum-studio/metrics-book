/**
 * ISO 4217 currency codes. A code that is also an everyday word or a name, such
 * as `all`, `cup`, `mop`, `ron`, `top` or `try`, stays out: a name or a stored
 * value would shout it. value_names.py in the CLI holds the same words.
 */
const CURRENCY_WORDS =
  "aed|aud|bhd|cad|chf|cny|czk|dkk|eur|gbp|hkd|huf|inr|jod|jpy|kwd|nok|nzd|omr|pln|qar|sar|sek|sgd|usd";

/** The words written in capitals wherever a name is spelled out, as a regular expression's alternatives. */
export const ACRONYM_WORDS = `abc|api|aov|cac|cli|cogs|cpc|cpm|csv|ctr|id|ip|kpi|ltv|mcp|mer|rfm|roas|sk|sku|url|utm|vat|${CURRENCY_WORDS}`;
