/**
 * Ascending UTF-16 code-unit order, the order `Array.prototype.sort()` applies to strings when it
 * is given no comparator.
 *
 * Passing this explicitly keeps byte-identical output for canonical keys, signatures and
 * persisted lists, and states that the order is deliberate: unlike `localeCompare` it does not
 * depend on the host locale or ICU data.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
