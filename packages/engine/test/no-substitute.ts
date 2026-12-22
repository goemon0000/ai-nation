// 代行（time.md §5.3）の無い町。ほかの仕組みだけを 1 つずつ見る試験が、最初に import する。
// 代行そのものと、代行の動く町は `substitute.test.ts` が見る。
import { vi } from 'vitest';

vi.mock(import('../src/flows/shared/living.ts'), async (real) => ({
  ...(await real()),
  fillIn: () => {},
  openWithoutPlan: () => {},
  appliesByDefault: () => false,
}));
vi.mock(import('../src/flows/shared/proxy.ts'), async (real) => ({
  ...(await real()),
  proxySellNew: () => {},
  proxyLeftToMake: () => Number.MAX_SAFE_INTEGER,
}));
