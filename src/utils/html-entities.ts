/**
 * @fileoverview HTML character-reference decoding and exact `<i>`/`<em>` tag
 * stripping for upstream Met catalog text (`constituents[].name`, free-text
 * fields in `normalizeObject`, and Open Access CSV rows).
 *
 * Dependency-free leaf module, beside `markdown.ts`: normalization runs on the
 * way in, and `escapeMarkdownInline` escapes the normalized text again at the
 * `content[]` render boundary.
 *
 * @module utils/html-entities
 */

/**
 * The five XML predefined names plus the 62 case-sensitive HTML Latin-1 letter
 * names (`U+00C0`–`U+00FF` letters, excluding `times` and `divide`). A `Map`,
 * not an object literal, so a name like `constructor` or `__proto__` finds
 * nothing rather than an inherited property.
 */
const NAMED_REFERENCES = new Map([
  // Five XML predefined names
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  // HTML Latin-1 uppercase letters (U+00C0–U+00D6, U+00D8–U+00DE)
  ['Agrave', '\u00C0'],
  ['Aacute', '\u00C1'],
  ['Acirc', '\u00C2'],
  ['Atilde', '\u00C3'],
  ['Auml', '\u00C4'],
  ['Aring', '\u00C5'],
  ['AElig', '\u00C6'],
  ['Ccedil', '\u00C7'],
  ['Egrave', '\u00C8'],
  ['Eacute', '\u00C9'],
  ['Ecirc', '\u00CA'],
  ['Euml', '\u00CB'],
  ['Igrave', '\u00CC'],
  ['Iacute', '\u00CD'],
  ['Icirc', '\u00CE'],
  ['Iuml', '\u00CF'],
  ['ETH', '\u00D0'],
  ['Ntilde', '\u00D1'],
  ['Ograve', '\u00D2'],
  ['Oacute', '\u00D3'],
  ['Ocirc', '\u00D4'],
  ['Otilde', '\u00D5'],
  ['Ouml', '\u00D6'],
  ['Oslash', '\u00D8'],
  ['Ugrave', '\u00D9'],
  ['Uacute', '\u00DA'],
  ['Ucirc', '\u00DB'],
  ['Uuml', '\u00DC'],
  ['Yacute', '\u00DD'],
  ['THORN', '\u00DE'],
  // HTML Latin-1 lowercase letters (U+00DF–U+00F6, U+00F8–U+00FF)
  ['szlig', '\u00DF'],
  ['agrave', '\u00E0'],
  ['aacute', '\u00E1'],
  ['acirc', '\u00E2'],
  ['atilde', '\u00E3'],
  ['auml', '\u00E4'],
  ['aring', '\u00E5'],
  ['aelig', '\u00E6'],
  ['ccedil', '\u00E7'],
  ['egrave', '\u00E8'],
  ['eacute', '\u00E9'],
  ['ecirc', '\u00EA'],
  ['euml', '\u00EB'],
  ['igrave', '\u00EC'],
  ['iacute', '\u00ED'],
  ['icirc', '\u00EE'],
  ['iuml', '\u00EF'],
  ['eth', '\u00F0'],
  ['ntilde', '\u00F1'],
  ['ograve', '\u00F2'],
  ['oacute', '\u00F3'],
  ['ocirc', '\u00F4'],
  ['otilde', '\u00F5'],
  ['ouml', '\u00F6'],
  ['oslash', '\u00F8'],
  ['ugrave', '\u00F9'],
  ['uacute', '\u00FA'],
  ['ucirc', '\u00FB'],
  ['uuml', '\u00FC'],
  ['yacute', '\u00FD'],
  ['thorn', '\u00FE'],
  ['yuml', '\u00FF'],
]);

/** The exact `<i>`, `</i>`, `<em>`, and `</em>` tokens, in any case — no attributes, no whitespace. */
const ITALIC_TAG = /<\/?(?:i|em)>/gi;

/**
 * Remove exact raw `<i>`/`</i>` and `<em>`/`</em>` tokens the Met uses to mark
 * foreign and botanical terms in free-text fields (e.g. `21814` `<i>Tsuba</i>`,
 * `544826` `<em>Ficus sycomorus</em>`, `544141` `<em>ankh</em>`).
 *
 * Presentation cleanup, not sanitization: both surfaces are plain text and
 * Markdown, never HTML, so the tags would show as literal characters. Runs in a
 * single left-to-right pass without re-scanning removed boundaries; any other
 * `<` text stays literal and is escaped at the `content[]` render boundary.
 *
 * @param value - Upstream text that may carry exact italic/emphasis tags.
 * @returns The text with exact `i`/`em` tags removed.
 */
export function stripItalicTags(value: string): string {
  return value.replace(ITALIC_TAG, '');
}

/**
 * One reference: decimal, hex, or named, each closed by `;`. Every quantifier
 * applies to a single character class and none is nested, so a match attempt
 * scans only the run of digits or letters after one `&` and the whole pass is
 * linear in the input.
 */
const REFERENCE = /&(?:#(\d+)|#[xX]([\dA-Fa-f]+)|([A-Za-z]+));/g;

/**
 * Whether a numeric reference names a character this decoder emits. Refused:
 * U+0000, the control characters (C0 `U+0001–U+001F`, DEL, C1 `U+0080–U+009F`),
 * the UTF-16 surrogates, and anything past U+10FFFF — none is text a catalog
 * name means to carry.
 */
function isDecodable(codePoint: number): boolean {
  return (
    codePoint >= 0x20 &&
    !(codePoint >= 0x7f && codePoint <= 0x9f) &&
    !(codePoint >= 0xd800 && codePoint <= 0xdfff) &&
    codePoint <= 0x10ffff
  );
}

/**
 * Decode HTML character references in one left-to-right pass.
 *
 * Resolves the five XML predefined names (`&amp;`, `&lt;`, `&gt;`, `&quot;`,
 * `&apos;`), the 62 case-sensitive HTML Latin-1 letter names (`U+00C0`–`U+00FF`
 * letters, excluding `times` and `divide`), and decimal (`&#39;`) or hex
 * (`&#x27;`) numeric references. Everything else stays literal: unknown or
 * wrong-case names (`&OUML;`, `&bogus;`), a reference with no closing `;`, and
 * a numeric reference {@link isDecodable} refuses. Decoded text is never
 * re-read, so `&amp;lt;` becomes `&lt;` and `&amp;ouml;` becomes `&ouml;`.
 *
 * @param value - Upstream text that may carry character references.
 * @returns The text with each recognized reference replaced by its character.
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(
    REFERENCE,
    (reference, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED_REFERENCES.get(name) ?? reference;
      const codePoint = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return isDecodable(codePoint) ? String.fromCodePoint(codePoint) : reference;
    },
  );
}
