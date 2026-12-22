/** Shapes that several slices share. */

/**
 * The plan step an order, a shift or a production comes from (engine.md §2.2). Null = by hand.
 * Names the step and not the plan, so that a new version or a substitute plan goes on counting.
 */
export interface Origin {
  owner: string;
  /** `buy:bread`, `sell:wheat`, `produce:bake_bread`, … */
  step: string;
  /** Game day the amount counts for. */
  day: number;
}

const STEP = /^[a-z_]+(:[a-z_]+)?$/;
export const isStepName = (step: string): boolean => STEP.test(step);

/** Who may see what belongs to a person, a business or the town. */
export function scopeOf(owner: string): string {
  if (owner.startsWith('per_')) return `self:${owner}`;
  return owner.startsWith('org_') ? `org:${owner}` : `gov:${owner}`;
}

/** What a manual act and an act of the plan or the substitute plan have in common. */
export type By = 'hand' | 'plan' | 'substitute';
