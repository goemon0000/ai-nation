// Construction (economy §7). Making bread and stone begins and ends with a shift; that part comes with `shift.end`.
import type { Flow } from '../kernel/module.ts';
import { advanceConstruction, finishConstruction } from '../state/production.ts';

export const production: Flow = {
  name: 'production',
  occurrences: {
    // From now on it takes work.
    'construct.start': (ctx, occ) => advanceConstruction(ctx, occ.ref as string, 0, { done: occ.key.no }),
    'construct.end': (ctx, occ) => finishConstruction(ctx, occ.ref as string, occ.key.no),
  },
  commands: {},
};
