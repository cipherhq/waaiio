/**
 * How rules for one event are ordered when they run. The engine and the
 * dashboard hint both read this, so the hint can never say the opposite.
 */
export const RULE_PRIORITY_RUNS_HIGHEST_FIRST = true;

export const RULE_PRIORITY_HINT = RULE_PRIORITY_RUNS_HIGHEST_FIRST
  ? 'Higher number runs first'
  : 'Lower number runs first';
