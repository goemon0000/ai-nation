// Event data: copied, checked and frozen on the way in, so that what the state was changed with is
// exactly what the log holds, and nobody can change it afterwards.

/** A private, deeply frozen copy of JSON data. Throws on anything that would not survive the log. */
export function frozenCopy(value: unknown, path = 'data'): unknown {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error(`${path}: not a safe integer: ${value}`);
      return value;
    case 'object':
      break;
    default:
      throw new Error(`${path}: ${typeof value} is not allowed in an event`);
  }
  if (value === null) return null;
  if (Array.isArray(value)) return Object.freeze(Array.from(value, (x, i) => frozenCopy(x, `${path}[${i}]`)));
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error(`${path}: not a plain object`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k.startsWith('$')) throw new Error(`${path}: key ${k} is not allowed`);
    out[k] = frozenCopy(v, `${path}.${k}`);
  }
  return Object.freeze(out);
}

/** A copy that may be put into the state and changed there. Only for event data (plain JSON). */
export function thaw<T>(value: T): T {
  if (Array.isArray(value)) return value.map(thaw) as T;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = thaw(v);
    return out as T;
  }
  return value;
}
