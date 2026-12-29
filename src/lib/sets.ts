// Small immutable helpers for filter sets kept in React state.

/** A copy of `set` with `key` added, or removed if it was present. */
export function toggled<T>(set: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** A copy of `set` without `key`. */
export function without<T>(set: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(set);
  next.delete(key);
  return next;
}

export function sameSet<T>(a: ReadonlySet<T>, b: Iterable<T>): boolean {
  const other = new Set(b);
  if (a.size !== other.size) return false;
  for (const v of a) if (!other.has(v)) return false;
  return true;
}

/** Value for a single-choice <select> mirroring a multi-choice filter set. */
export function singleChoice(set: ReadonlySet<string>, none = "all", many = "multiple"): string {
  if (set.size === 0) return none;
  if (set.size === 1) return [...set][0];
  return many;
}
