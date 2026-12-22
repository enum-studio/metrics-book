import type { IconName } from "./icons";

/**
 * The pictogram of a category by the words in its name, so a project's own
 * kinds of place ("Beach club", "gym", "Flagship store") get one without
 * naming it. First match wins, so the more telling words come first.
 */
const WORDS: readonly (readonly [RegExp, IconName])[] = [
  [
    /\b(?:hotels?|resorts?|hostels?|stays?|accommodation|motels?)\b/u,
    "bed-double",
  ],
  [/\b(?:beach|beaches)\b/u, "umbrella"],
  [/\b(?:water|pools?|aqua\w*|swim\w*)\b/u, "waves"],
  [/\b(?:gyms?|fitness|crossfit|training)\b/u, "dumbbell"],
  [
    /\b(?:studios?|yoga|pilates|spas?|wellness|salons?|beauty|massage)\b/u,
    "flower-2",
  ],
  [
    /\b(?:padel|tennis|squash|sports?|football|courts?|arenas?|stadiums?)\b/u,
    "trophy",
  ],
  [/\bgolf\b/u, "flag"],
  [/\b(?:cafes?|café|coffee|bakery|bakeries)\b/u, "coffee"],
  [/\b(?:restaurants?|dining|food|kitchens?|bars?|canteens?)\b/u, "utensils"],
  [
    /\b(?:clinics?|hospitals?|pharmacy|pharmacies|health|doctors?)\b/u,
    "heart-pulse",
  ],
  [/\b(?:malls?|retail|shopping|outlets?)\b/u, "shopping-bag"],
  [
    /\b(?:stores?|shops?|flagship|boutiques?|markets?|supermarkets?)\b/u,
    "store",
  ],
  [
    /\b(?:warehouses?|depots?|fulfil\w*|distribution|lockers?|parcels?)\b/u,
    "warehouse",
  ],
  [
    /\b(?:schools?|university|universities|college|academy)\b/u,
    "graduation-cap",
  ],
  [/\b(?:museums?|banks?|galler(?:y|ies)|theatres?|theaters?)\b/u, "landmark"],
  [/\b(?:airports?)\b/u, "plane"],
  [/\b(?:stations?|metro)\b/u, "train-front"],
  [/\b(?:marinas?|ports?|yachts?|boats?)\b/u, "anchor"],
  [/\b(?:parks?|gardens?)\b/u, "tree-palm"],
  [/\b(?:clubs?|communit(?:y|ies)|members?|social)\b/u, "users"],
  [
    /\b(?:offices?|buildings?|towers?|residences?|headquarters)\b/u,
    "building-2",
  ],
  // What a place buys, for a map coloured by what stands out in each.
  [
    /\b(?:footwear|shoes?|sneakers?|boots?|sandals?|trainers?)\b/u,
    "footprints",
  ],
  [
    /\b(?:apparel|cloth(?:es|ing)|fashion|shirts?|dresses|menswear|womenswear|kidswear)\b/u,
    "shirt",
  ],
  [/\b(?:accessor(?:y|ies)|bags?|jewell?ery)\b/u, "handbag"],
  [/\b(?:home|furniture|interiors?|living|decor)\b/u, "sofa"],
];

export function categoryIcon(category: string | null): IconName {
  if (category === null) return "map-pin";
  const words = category.toLowerCase().replace(/[_-]+/gu, " ");
  return WORDS.find(([pattern]) => pattern.test(words))?.[1] ?? "map-pin";
}
