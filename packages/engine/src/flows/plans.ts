// What ends with the day (engine.md §3, rank 1). Plans and judgment tasks come here in E3.
import type { Flow } from '../kernel/module.ts';
import { closeOrders } from '../state/market.ts';

export const plans: Flow = {
  name: 'plans',
  occurrences: {
    // Contracts need nothing here: no shift is planned on or after `lastDay`, and the last one that
    // is settled ends the contract (flows/labor.ts). None is ever left without a shift.
    'day.expire': (ctx) => {
      const over = Object.values(ctx.state.market.orders).filter((o) => o.expires_at <= ctx.now);
      closeOrders(ctx, over.map((o) => o.id), 'expired');
    },
  },
  commands: {},
};
