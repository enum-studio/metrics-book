import { sentence } from "../../shell/text";
import { words } from "../formula/formula";

/**
 * Check ids the score defines (the CLI's quality templates and build, the
 * runner's quality_score job), named as the metric Overview names the same
 * thing. An id not listed here is a section a project added; it reads as
 * its id in words.
 */
const NAMES: Readonly<Record<string, string>> = {
  // The metric's documentation sections.
  definition: "What it measures",
  when_to_use: "When to use",
  formula: "Formula",
  why_it_matters: "Why it matters",
  not_for: "When not to use",
  not_the_same_as: "Not the same as",
  caveats: "Caveats",
  decisions: "Decisions",
  when_it_moves: "When it moves",
  moves_with: "Moves with",
  read_it_by: "Read it by",
  also_called: "Also called",
  // Models, sources and datasets.
  grain: "Grain first",
  purpose: "What it is for",
  how_it_is_worked_out: "How it is worked out",
  leaves_out: "What it leaves out",
  known_limits: "Known limits",
  columns_described: "Columns described",
  primary_key_named: "Primary key named",
  description: "Description",
  loader_and_schedule: "Loader and schedule named",
  dimensions_described: "Dimensions described",
  audience: "Who it is for",
  // What a report is for.
  question: "The question it answers",
  decision: "The decision it helps with",
  action: "What to do next",
  // Ownership, tests and freshness.
  business_owner: "Business owner",
  owning_team: "Owning team",
  tests_pass: "Tests pass",
  key_tested: "Key is tested",
  foreign_keys_tested: "Foreign keys are tested",
  inputs_fresh: "Inputs are fresh",
  built_in_last_run: "Built in the last run",
  freshness_declared: "Freshness is declared",
  loaded_within_target: "Loaded within its target",
};

/** Every check id the score defines. */
export const CHECK_IDS = Object.keys(NAMES);

/** A check as a person reads it; the id stays beside it for agents. */
export const checkName = (id: string) => NAMES[id] ?? sentence(words(id));
