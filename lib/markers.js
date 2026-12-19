/**
 * DSML marker variants.
 *
 * The canonical forms are the four literal spellings below. The grammar is
 * intentionally a little wider: one or two full-width OR ASCII bars on either
 * side, optional horizontal whitespace around `DSML`, and mixed bar styles.
 * This covers real provider output such as `|DSML|`, `||DSML||`,
 * `｜DSML｜`, `｜｜DSML｜｜` and `| DSML |` without matching a bare `DSML`.
 */
export const MARKERS = Object.freeze([
  '｜DSML｜',
  '｜｜DSML｜｜',
  '|DSML|',
  '||DSML||',
]);

// Bars live in a character class, so ASCII `|` is a literal here. Never splice
// raw marker text into a regex outside a character class without escaping it.
export const MARKER_PATTERN = '(?:[｜|]{1,2}[ \\t]*DSML[ \\t]*[｜|]{1,2})';

export function markerRegex(flags = '') {
  return new RegExp(MARKER_PATTERN, flags);
}

export function hasDsmlMarker(value) {
  return typeof value === 'string' && markerRegex().test(value);
}

export function hasDsmlTag(value) {
  return typeof value === 'string'
    && new RegExp(`<\\/?\\s*${MARKER_PATTERN}\\s*[^<>]*>`, 'i').test(value);
}

/** Remove complete DSML tags (not their values); unrelated XML is untouched. */
export function stripDsmlTags(value) {
  if (typeof value !== 'string') return value;
  return value.replace(new RegExp(`<\\/?\\s*${MARKER_PATTERN}\\s*[^<>]*>`, 'g'), '');
}

export function countDsmlMarkers(value) {
  if (typeof value !== 'string') return 0;
  return [...value.matchAll(markerRegex('g'))].length;
}
