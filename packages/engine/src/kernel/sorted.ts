// Sorted arrays used as indexes.

/** Index of the first element that does not sort before `x`. */
export function lowerBound<T>(list: readonly T[], x: T, compare: (a: T, b: T) => number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(list[mid] as T, x) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function insertSorted<T>(list: T[], x: T, compare: (a: T, b: T) => number): void {
  const i = lowerBound(list, x, compare);
  if (i < list.length && compare(list[i] as T, x) === 0) throw new Error('already in the index');
  list.splice(i, 0, x);
}

export function removeSorted<T>(list: T[], x: T, compare: (a: T, b: T) => number): void {
  const i = lowerBound(list, x, compare);
  if (i >= list.length || compare(list[i] as T, x) !== 0) throw new Error('not in the index');
  list.splice(i, 1);
}
