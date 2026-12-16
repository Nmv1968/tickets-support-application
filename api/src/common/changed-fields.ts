import type { Edited } from '../audit/actions';

/**
 * What an edit changed, for its row in the audit: the fields of `after` that are not as they were in
 * `before`, with both values. Null when the edit left everything as it was: nothing to record.
 */
export function changedFields<Fields extends object>(before: Fields, after: Fields): Edited<Fields> | null {
  const changed = (Object.keys(after) as (keyof Fields)[]).filter((field) => after[field] !== before[field]);
  if (!changed.length) return null;
  const only = (values: Fields): Partial<Fields> => Object.fromEntries(changed.map((field) => [field, values[field]])) as Partial<Fields>;
  return { before: only(before), after: only(after) };
}
