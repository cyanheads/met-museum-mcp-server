/**
 * @fileoverview Tests for the HTML character-reference decoder and exact italic
 * tag stripper — the five XML names, the 62 case-sensitive HTML Latin-1 letter
 * names, decimal and hex numeric references, refused code points, exact
 * `<i>`/`<em>` tag stripping, the single-pass property, and thread-CPU
 * linear-time bounds.
 * @module tests/utils/html-entities.test
 */

import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, stripItalicTags } from '@/utils/html-entities.js';

describe('decodeHtmlEntities', () => {
  describe('the five predefined names', () => {
    it.each([
      ['&amp;', '&'],
      ['&lt;', '<'],
      ['&gt;', '>'],
      ['&quot;', '"'],
      ['&apos;', "'"],
    ])('decodes %s', (input, expected) => {
      expect(decodeHtmlEntities(input)).toBe(expected);
    });

    it('decodes the constituent names the Met sends', () => {
      expect(decodeHtmlEntities('Tiffany &amp; Co.')).toBe('Tiffany & Co.');
      expect(decodeHtmlEntities('World&#39;s Views Series')).toBe("World's Views Series");
      expect(decodeHtmlEntities('Good, Berners, &amp; Lant')).toBe('Good, Berners, & Lant');
    });

    it('decodes every reference in a value, not just the first', () => {
      expect(decodeHtmlEntities('&lt;b&gt;Studio&lt;/b&gt;')).toBe('<b>Studio</b>');
    });
  });

  describe('HTML Latin-1 letter names (U+00C0–U+00FF excluding × and ÷)', () => {
    const LATIN1_LETTERS: readonly [string, number][] = [
      ['Agrave', 0xc0],
      ['Aacute', 0xc1],
      ['Acirc', 0xc2],
      ['Atilde', 0xc3],
      ['Auml', 0xc4],
      ['Aring', 0xc5],
      ['AElig', 0xc6],
      ['Ccedil', 0xc7],
      ['Egrave', 0xc8],
      ['Eacute', 0xc9],
      ['Ecirc', 0xca],
      ['Euml', 0xcb],
      ['Igrave', 0xcc],
      ['Iacute', 0xcd],
      ['Icirc', 0xce],
      ['Iuml', 0xcf],
      ['ETH', 0xd0],
      ['Ntilde', 0xd1],
      ['Ograve', 0xd2],
      ['Oacute', 0xd3],
      ['Ocirc', 0xd4],
      ['Otilde', 0xd5],
      ['Ouml', 0xd6],
      ['Oslash', 0xd8],
      ['Ugrave', 0xd9],
      ['Uacute', 0xda],
      ['Ucirc', 0xdb],
      ['Uuml', 0xdc],
      ['Yacute', 0xdd],
      ['THORN', 0xde],
      ['szlig', 0xdf],
      ['agrave', 0xe0],
      ['aacute', 0xe1],
      ['acirc', 0xe2],
      ['atilde', 0xe3],
      ['auml', 0xe4],
      ['aring', 0xe5],
      ['aelig', 0xe6],
      ['ccedil', 0xe7],
      ['egrave', 0xe8],
      ['eacute', 0xe9],
      ['ecirc', 0xea],
      ['euml', 0xeb],
      ['igrave', 0xec],
      ['iacute', 0xed],
      ['icirc', 0xee],
      ['iuml', 0xef],
      ['eth', 0xf0],
      ['ntilde', 0xf1],
      ['ograve', 0xf2],
      ['oacute', 0xf3],
      ['ocirc', 0xf4],
      ['otilde', 0xf5],
      ['ouml', 0xf6],
      ['oslash', 0xf8],
      ['ugrave', 0xf9],
      ['uacute', 0xfa],
      ['ucirc', 0xfb],
      ['uuml', 0xfc],
      ['yacute', 0xfd],
      ['thorn', 0xfe],
      ['yuml', 0xff],
    ];

    it('covers all 62 HTML Latin-1 letter references', () => {
      expect(LATIN1_LETTERS).toHaveLength(62);
      for (const [name, codePoint] of LATIN1_LETTERS) {
        expect(decodeHtmlEntities(`&${name};`)).toBe(String.fromCodePoint(codePoint));
      }
    });

    it('decodes the Met title entity (&ouml; on 312398 and 312399)', () => {
      expect(decodeHtmlEntities('Made&ouml; (ambivalent spirit) altar figure')).toBe(
        'Madeö (ambivalent spirit) altar figure',
      );
    });
  });

  describe('numeric references', () => {
    it.each([
      ['decimal', '&#39;', "'"],
      ['decimal with leading zeros', '&#0038;', '&'],
      ['hex, lowercase x', '&#x27;', "'"],
      ['hex, uppercase X', '&#X27;', "'"],
      ['hex, mixed-case digits', '&#x2f;&#x2F;', '//'],
      ['the first code point past the C0 controls', '&#32;', ' '],
      ['the first code point past the C1 controls', '&#xA0;', '\u00A0'],
      ['an astral code point, decimal', '&#128512;', '😀'],
      ['an astral code point, hex', '&#x1F600;', '😀'],
      ['the last valid code point', '&#x10FFFF;', String.fromCodePoint(0x10ffff)],
      ['the code point just past the surrogates', '&#xE000;', '\uE000'],
    ])('decodes %s', (_label, input, expected) => {
      expect(decodeHtmlEntities(input)).toBe(expected);
    });
  });

  describe('everything else stays literal', () => {
    it.each([
      ['an unknown name', '&bogus;'],
      ['a Latin-1 symbol excluded from letters (times)', '&times;'],
      ['a Latin-1 symbol excluded from letters (divide)', '&divide;'],
      ['a non-letter HTML name', '&nbsp;'],
      ['a Latin Extended-A name outside U+00C0–U+00FF', '&Yuml;'],
      ['a Latin-1 letter in the wrong case (all caps)', '&OUML;'],
      ['a Latin-1 letter in the wrong case (mixed ligature)', '&Aelig;'],
      ['a Latin-1 letter in the wrong case (ETH)', '&Eth;'],
      ['a Latin-1 letter in the wrong case (THORN)', '&Thorn;'],
      ['a prototype key', '&constructor;'],
      ['a prototype key with underscores', '&__proto__;'],
      ['another inherited name', '&toString;'],
      ['a predefined name in the wrong case', '&AMP;'],
      ['a name with no semicolon', '&amp'],
      ['a decimal reference with no digits', '&#;'],
      ['a hex reference with no digits', '&#x;'],
      ['a hex reference with non-hex digits', '&#xZZ;'],
      ['a space after the ampersand', '& amp;'],
      ['a bare ampersand', 'A & B'],
      ['U+0000', '&#0;'],
      ['U+0000 in hex', '&#x0;'],
      ['a C0 control', '&#1;'],
      ['a C0 control in hex', '&#x1F;'],
      ['tab, a C0 control', '&#9;'],
      ['DEL', '&#127;'],
      ['a C1 control', '&#150;'],
      ['the last C1 control', '&#x9F;'],
      ['a high surrogate', '&#xD800;'],
      ['a low surrogate', '&#xDFFF;'],
      ['a surrogate in decimal', '&#55296;'],
      ['a code point past U+10FFFF', '&#x110000;'],
      ['a code point past U+10FFFF in decimal', '&#1114112;'],
      ['a decimal too long to be any code point', `&#${'9'.repeat(40)};`],
    ])('leaves %s literal', (_label, input) => {
      expect(decodeHtmlEntities(input)).toBe(input);
    });

    it('returns a value with no reference unchanged', () => {
      const plain = 'Vincent van Gogh (Dutch, 1853–1890) <i>x</i>';
      expect(decodeHtmlEntities(plain)).toBe(plain);
    });

    it('decodes the valid references beside the literal ones', () => {
      expect(decodeHtmlEntities('a &lt;b&gt; &ouml; &bogus; &#1; &#39;d&#39; &amp')).toBe(
        "a <b> ö &bogus; &#1; 'd' &amp",
      );
    });
  });

  describe('single left-to-right pass', () => {
    it.each([
      ['&amp;lt;', '&lt;'],
      ['&amp;ouml;', '&ouml;'],
      ['&amp;#39;', '&#39;'],
      ['&amp;amp;', '&amp;'],
      ['&amp;#x3C;', '&#x3C;'],
    ])('decodes %s once, to %s', (input, expected) => {
      expect(decodeHtmlEntities(input)).toBe(expected);
    });

    it('never re-reads a decoded & as the start of a reference', () => {
      expect(decodeHtmlEntities('&#38;lt;')).toBe('&lt;');
      expect(decodeHtmlEntities('&#38;ouml;')).toBe('&ouml;');
    });
  });

  describe('linear time', () => {
    /**
     * A pattern with nested quantifiers backtracks super-linearly on these
     * shapes; at 1 MB that runs for hours, so finishing inside the test timeout
     * is the bound. Each value holds no complete reference and comes back whole.
     */
    const MB = 1024 * 1024;

    it.each([
      ['repeated &', '&'],
      ['repeated &#', '&#'],
      ['repeated &a', '&a'],
      ['repeated &#x', '&#x'],
      ['repeated &#1', '&#1'],
    ])('passes 1 MB of %s through in one pass', (_label, unit) => {
      const value = unit.repeat(MB / unit.length);
      expect(decodeHtmlEntities(value)).toBe(value);
    });

    it.each([
      ['letters', '&', 'a'],
      ['decimal digits', '&#', '1'],
      ['hex digits', '&#x', 'f'],
    ])('passes one reference opener followed by 1 MB of %s through', (_label, opener, unit) => {
      const value = opener + unit.repeat(MB);
      expect(decodeHtmlEntities(value)).toBe(value);
    });

    it('decodes 1 MB of complete references in one pass', () => {
      const count = Math.floor(MB / '&amp;'.length);
      expect(decodeHtmlEntities('&amp;'.repeat(count))).toBe('&'.repeat(count));
    });
  });
});

describe('stripItalicTags', () => {
  it.each([
    ['lowercase <i>', 'Sword guard (<i>Tsuba</i>)', 'Sword guard (Tsuba)'],
    ['uppercase <I>', '<I>Tsuba</I>', 'Tsuba'],
    ['lowercase <em>', 'Wood (<em>Ficus sycomorus</em>?)', 'Wood (Ficus sycomorus?)'],
    ['mixed-case <Em>', '<Em>ankh</EM> sign', 'ankh sign'],
    [
      'Met 544141 title',
      'Lintel depicting Horus offering an <em>ankh</em> sign to the Horus name of King Amenemhat I',
      'Lintel depicting Horus offering an ankh sign to the Horus name of King Amenemhat I',
    ],
  ])('strips exact %s tags', (_label, input, expected) => {
    expect(stripItalicTags(input)).toBe(expected);
  });

  it.each([
    ['attributed <i>', '<i class="x">note</i>', '<i class="x">note'],
    ['spaced <em >', '<em >note</em >', '<em >note</em >'],
    ['spaced close tag', '</ i> and </ em>', '</ i> and </ em>'],
    ['newline in tag', '<i\n>note</i\n>', '<i\n>note</i\n>'],
    [
      'unrelated HTML tag',
      '<b>Bold</b> and <span>text</span>',
      '<b>Bold</b> and <span>text</span>',
    ],
    ['catalog angle brackets', '<Tiraz> and <Patka>', '<Tiraz> and <Patka>'],
    ['single pass without reassembly', '<e<em>m>x</e</em>m>', '<em>x</em>'],
  ])('leaves %s literal', (_label, input, expected) => {
    expect(stripItalicTags(input)).toBe(expected);
  });
});

describe('thread-CPU linear-time bounds', () => {
  function measureThreadCpuUs(fn: () => void, minBatchUs = 20_000): number {
    let batch = 1;
    for (;;) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) fn();
      const diff = process.threadCpuUsage(start);
      const totalUs = diff.user + diff.system;
      if (totalUs >= minBatchUs || batch >= 4096) {
        return totalUs / batch;
      }
      batch = Math.min(
        4096,
        Math.max(batch * 2, Math.ceil((batch * minBatchUs) / Math.max(totalUs, 1))),
      );
    }
  }

  function assertLinear(
    name: string,
    fn: (input: string) => string,
    build: (n: number) => { input: string; expected: string },
  ): void {
    const BASE = 5_000;
    const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000] as const;
    const baseFixture = build(BASE);
    // Warm up JIT before timing.
    for (let i = 0; i < 4; i++) {
      expect(fn(baseFixture.input)).toBe(baseFixture.expected);
    }

    let finalRatio = 0;
    for (const size of SIZES) {
      const fixture = build(size);
      expect(fn(fixture.input)).toBe(fixture.expected);

      // Pair baseline re-measurement beside each larger size so P/E-core shifts
      // cannot produce a false super-linear ratio, taking the minimum ratio across 3 pairs.
      let bestRatio = Number.POSITIVE_INFINITY;
      let bestLargeUs = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < 3; trial++) {
        const baseUs = measureThreadCpuUs(() => {
          fn(baseFixture.input);
        });
        const largeUs = measureThreadCpuUs(() => {
          fn(fixture.input);
        });
        bestLargeUs = Math.min(bestLargeUs, largeUs);
        bestRatio = Math.min(bestRatio, largeUs / Math.max(baseUs, 0.1));
      }
      // Absolute per-call thread-CPU ceiling (500 ms) catches a quadratic blowup before 320k.
      expect(bestLargeUs, `${name} at n=${size} exceeded 500ms thread CPU`).toBeLessThan(500_000);
      finalRatio = bestRatio;
    }

    // 64x span (5k -> 320k): linear is ~64x, quadratic is ~4096x; bound < 256.
    expect(finalRatio, `${name} 64x growth ratio`).toBeLessThan(256);
  }

  it('decodeHtmlEntities stays linear on unclosed opener, line-break, and CRLF shapes', () => {
    assertLinear('unclosed opener + digits', decodeHtmlEntities, (n) => {
      const input = `&#${'1'.repeat(n)}`;
      return { input, expected: input };
    });
    assertLinear('long line ending in newline', decodeHtmlEntities, (n) => {
      const input = `${'&a'.repeat(Math.floor(n / 2))}\ny`;
      return { input, expected: input };
    });
    assertLinear('CRLF runs throughout', decodeHtmlEntities, (n) => {
      const input = '  \r\n'.repeat(Math.floor(n / 4));
      return { input, expected: input };
    });
  }, 0);

  it('stripItalicTags stays linear on unclosed opener, line-break, and CRLF shapes', () => {
    assertLinear('repeated unclosed <em', stripItalicTags, (n) => {
      const input = `${'<em'.repeat(Math.floor(n / 3))}\ny`;
      return { input, expected: input };
    });
    assertLinear('CRLF runs throughout', stripItalicTags, (n) => {
      const input = '  \r\n'.repeat(Math.floor(n / 4));
      return { input, expected: input };
    });
  }, 0);
});
