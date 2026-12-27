/**
 * @fileoverview Link-destination validation for the `content[]` render
 * boundary.
 *
 * Leaf module by design, importing nothing of the server's: the tool test
 * suites replace `@/services/met/met-service.js` wholesale, so a helper
 * co-located there would be `undefined` inside every `format()` under test.
 *
 * @module utils/markdown
 */

/**
 * Whether an upstream value may be rendered as a Markdown link destination.
 *
 * The Met's URL-shaped fields are free catalog text that usually happens to hold
 * a URL, not identifiers: object `288322` carries the literal `(not assigned)`
 * in a constituent's `constituentULAN_URL`, which renders as a dead link when
 * trusted. A value shaped like `a) [go](https://evil.example` is worse — it
 * closes the server's own destination early and opens an attacker-controlled
 * one. Anything this rejects is prose, and belongs in `escapeMarkdownInline`.
 *
 * Only single-line `http`/`https` URLs pass. WHATWG `URL.parse` strips ASCII
 * `\r` and `\n` before validating, so line breaks are rejected up front to keep
 * raw breaks out of `content[]`; values under other schemes (`javascript:`,
 * `data:`, etc.) are prose too.
 *
 * @param value - Raw upstream value from a URL-shaped field.
 * @returns True when the value parses as a single-line absolute `http`/`https` URL.
 */
export function isHttpUrl(value: string): boolean {
  if (/[\r\n]/.test(value)) return false;
  const protocol = URL.parse(value)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}
