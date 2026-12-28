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

const HTTP_SCHEME_PREFIX = /^https?:\/\/[^/]/i;

/**
 * Whether an upstream value may be rendered as a Markdown link destination.
 *
 * The Met's URL-shaped fields are free catalog text that usually happens to hold
 * a URL, not identifiers: object `288322` carries the literal `(not assigned)`
 * in a constituent's `constituentULAN_URL`. Anything this rejects is prose and
 * renders through `escapeMarkdownInline`.
 *
 * Accepts only single-line `http://` or `https://` URLs with a non-empty host
 * authority (rejecting schemeless `http:foo` and triple-slash `http:///path`),
 * no ASCII control characters (`0x00`–`0x1F`, `0x7F`), whitespace (`\s`), `<`,
 * `>`, `\`, or unbalanced parentheses, and that parse under WHATWG `URL.parse`
 * as `http:` or `https:`. Balanced parentheses (e.g., Wikipedia disambiguation
 * paths or parenthesized image filenames) are preserved.
 *
 * @param value - Raw upstream value from a URL-shaped field.
 * @returns True when the value is a valid `http://`/`https://` link destination.
 */
export function isHttpUrl(value: string): boolean {
  if (!HTTP_SCHEME_PREFIX.test(value)) return false;

  let parenDepth = 0;
  let hasNonAscii = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    // Reject ASCII C0 controls (0x00–0x1F), space (0x20), DEL (0x7F), `<`, `>`, and `\`.
    if (code <= 0x20 || code === 0x7f || code === 0x3c || code === 0x3e || code === 0x5c) {
      return false;
    }
    if (code > 0x7f) {
      hasNonAscii = true;
    } else if (code === 0x28) {
      parenDepth++;
    } else if (code === 0x29 && --parenDepth < 0) {
      return false;
    }
  }
  if (parenDepth !== 0) return false;
  if (hasNonAscii && /\s/.test(value)) return false;

  const protocol = URL.parse(value)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}
