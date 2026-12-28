/**
 * @fileoverview Tests for the `content[]` render-boundary helpers — the
 * link-destination predicate (`isHttpUrl`) and the read-back, line-break
 * preservation, and CPU bound of the framework's `escapeMarkdownInline`, which
 * renders upstream catalog text and caller text of any length.
 * @module tests/utils/markdown.test
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { describe, expect, it } from 'vitest';
import { isHttpUrl } from '@/utils/markdown.js';
import { readMarkdownText } from '../helpers/read-markdown-text.js';

/** The thread's own CPU time in ms, never wall clock, which counts other work. */
const cpuMs = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

/**
 * CPU per call: the least of three measurements (a GC pause only ever adds
 * time), each repeating the call until 2 ms have run, so a small input is
 * timed over a batch.
 */
const perCallMs = (fn: (text: string) => unknown, text: string) => {
  let least = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3; round++) {
    const start = cpuMs();
    let calls = 0;
    let elapsed = 0;
    do {
      fn(text);
      calls++;
      elapsed = cpuMs() - start;
    } while (elapsed < 2);
    least = Math.min(least, elapsed / calls);
  }
  return least;
};

/** CPU allowed per call for each 1,000 characters, several times what one costs. */
const MS_PER_THOUSAND_CHARS = 2;
const SMALLEST = 5_000;
/** 64 times SMALLEST: a linear scan's cost grows 64-fold across it, a quadratic one's 4,096-fold. */
const LARGEST = 320_000;

/** Verify `fn` scales linearly across `SMALLEST..LARGEST` in thread CPU time. */
function assertLinearTime(fn: (text: string) => unknown, make: (n: number) => string): void {
  let ratio = 0;
  for (let chars = SMALLEST; chars <= LARGEST; chars *= 2) {
    // The baseline is timed again beside each size, so a drift in CPU speed moves both.
    const baseline = perCallMs(fn, make(SMALLEST));
    const cost = perCallMs(fn, make(chars));
    // Checked before the next doubling, so a super-linear function fails at the first size it outgrows.
    expect(cost, `${chars} characters`).toBeLessThan(MS_PER_THOUSAND_CHARS * (chars / 1_000));
    ratio = cost / baseline;
  }
  expect(ratio).toBeLessThan(4 * (LARGEST / SMALLEST));
}

/**
 * The framework escaper that every upstream prose field in `met_get_object` and
 * `met_list_departments`, plus `met_search_collections`' notice trailer, renders
 * through. The notice quotes `q`, which has no length bound, so read-back and
 * linear running time are this server's guarantees too.
 */
describe('escapeMarkdownInline', () => {
  describe('read-back', () => {
    it.each([
      ['every inline metacharacter', '\\ ` * _ [ ] < > & ! | ~ # - + .'],
      ['a complete link label, the pattern real Met titles carry', '[29 Glass Stereographs]'],
      ['a raw HTML tag', '<script>alert(1)</script>'],
      ['an image', '![img](x)'],
      ['an already-backslashed metacharacter', '\\* \\['],
      ['a line-leading block marker', '# 1. > - quoted'],
      ['entity references', 'Gift &amp; bequest &copy; &#38; &#x26;'],
      ['leading and trailing spaces', '  lead and trail  '],
    ])('reads %s back exactly', (_label, input) => {
      expect(readMarkdownText(`**Field:** ${escapeMarkdownInline(input)}`)).toBe(`Field: ${input}`);
    });

    it.each([
      ['a complete link label', '[29 Glass Stereographs]', '\\[29 Glass Stereographs\\]'],
      ['a raw HTML tag', '<script>alert(1)</script>', '\\<script>alert(1)\\</script>'],
      ['an already-backslashed asterisk, each character once', '\\*', '\\\\\\*'],
      ['an already-backslashed bracket, each character once', '\\[', '\\\\\\['],
    ])('escapes %s', (_label, input, expected) => {
      expect(escapeMarkdownInline(input)).toBe(expected);
    });
  });

  describe('edge whitespace and entity-shaped ampersands', () => {
    it('writes trailing spaces as references so they never turn into an unintended hard break', () => {
      const medium = escapeMarkdownInline('Oil on canvas  ');
      expect(medium).toBe('Oil on canvas &#32;');
      expect(readMarkdownText(`**Medium:** ${medium}\n**Dimensions:** D`)).toBe(
        'Medium: Oil on canvas   Dimensions: D',
      );
    });

    it('escapes an entity-shaped ampersand, so the reference reads back as typed', () => {
      expect(escapeMarkdownInline('Gift &amp; bequest &copy;')).toBe(
        'Gift \\&amp; bequest \\&copy;',
      );
    });
  });

  describe('characters left alone', () => {
    it.each([
      ['parenthesized metric conversion', '38.1 x 24.1 cm)'],
      ['balanced parentheses', 'Bodhisattvas of the Four Directions(?)'],
      ['a bare ampersand', 'S & H'],
      ['an intraword underscore', 'Unknown_Maker'],
      ['a lone less-than', 'a < b'],
      ['a mid-line greater-than', 'a > b'],
      ['bang', '!important'],
      ['em dash and slashes', '28 7/8 × 36 3/4 in. — framed'],
    ])('leaves %s verbatim', (_label, input) => {
      expect(escapeMarkdownInline(input)).toBe(input);
    });
  });

  describe('line-break preservation', () => {
    it.each([
      ['LF', 'H. 51 in.\nDiam. 13 in.', 'H. 51 in.\\\nDiam. 13 in.'],
      ['CRLF', 'H. 51 in.\r\nDiam. 13 in.', 'H. 51 in.&#13;\\\nDiam. 13 in.'],
      ['CR', 'H. 51 in.\rDiam. 13 in.', 'H. 51 in.&#13;Diam. 13 in.'],
      ['trailing CRLF', 'Oil on canvas\r\n', 'Oil on canvas&#13;&#10;'],
      ['trailing LF', 'Oil on canvas\n', 'Oil on canvas&#10;'],
    ])('preserves %s and reads back verbatim', (_label, input, expected) => {
      const escaped = escapeMarkdownInline(input);
      expect(escaped).toBe(expected);
      expect(readMarkdownText(`**Field:** ${escaped}`)).toBe(`Field: ${input}`);
    });

    it('escapes line-leading block markers after a break while keeping the break', () => {
      const input = 'Overall\r\n# Detail\r\n- Mount';
      const escaped = escapeMarkdownInline(input);
      expect(escaped).toBe('Overall&#13;\\\n\\# Detail&#13;\\\n\\- Mount');
      expect(readMarkdownText(`**Field:** ${escaped}`)).toBe(`Field: ${input}`);
    });
  });

  it('returns an empty string unchanged, so falsy placeholders still apply', () => {
    expect(escapeMarkdownInline('')).toBe('');
  });

  it('leaves the linter format-parity sentinel shape inert', () => {
    // The sentinel is alphanumeric by construction (core >= 0.11.4); escaping
    // must not alter it or every format-parity check would read as unrendered.
    expect(escapeMarkdownInline('MCPPARITYobjectsQQtitle')).toBe('MCPPARITYobjectsQQtitle');
  });

  it('reads back every string of a seeded sweep over the escape triggers as written', () => {
    // Every character an escape rule tests, the whitespace kinds, and entity-shaped fragments.
    const alphabet = [
      ...'a1#-+=:.)>_\\<@&*|`[]~!( \t\n\r\vé😀',
      ...String.fromCharCode(0xa0, 0x3000), // a no-break space and an ideographic space
      '  ',
      '\r\n',
      'x;',
      '#1;',
      'amp;',
    ];
    let seed = 3;
    /** xorshift32: a fixed sequence, so a failure reproduces. */
    const next = (n: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % n;
    };
    const mismatches: string[] = [];
    for (let k = 0; k < 3_000; k++) {
      let text = '';
      for (let length = 1 + next(16); length > 0; length--) text += alphabet[next(alphabet.length)];
      // From mcp-ts-core 0.13.28 (#930), CR and CRLF round-trip verbatim via &#13;.
      if (readMarkdownText(escapeMarkdownInline(text)) !== text) {
        mismatches.push(text);
      }
    }
    expect(mismatches).toEqual([]);
  });

  describe('linear time', () => {
    it.each([
      ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
      ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
      ['two words', (n: number) => `a${' '.repeat(n)}b`],
    ])(
      'runs in linear time on %s',
      (_label, make) => {
        assertLinearTime(escapeMarkdownInline, make);
      },
      0,
    );
  });
});

describe('isHttpUrl', () => {
  it.each([
    ['https', 'https://www.wikidata.org/wiki/Q5582'],
    ['http', 'http://vocab.getty.edu/page/ulan/500115588'],
    ['Met object URL', 'https://www.metmuseum.org/art/collection/search/341362'],
    ['Getty AAT URL', 'http://vocab.getty.edu/page/aat/300025928'],
    ['a query string and fragment', 'https://example.com/a?b=c#d'],
    ['percent-encoding and entity-shaped query', 'https://example.com/a%20b?x=1&amp;y=2#sec'],
    ['an uppercase scheme', 'HTTPS://example.com/'],
    ['a mixed-case scheme', 'Http://example.com/a'],
    [
      'balanced parentheses (Wikipedia disambiguation)',
      'https://en.wikipedia.org/wiki/Venus_(mythology)',
    ],
    [
      'balanced parentheses (Met image filename)',
      'https://images.metmuseum.org/CRDImages/dp/original/DP(1).jpg',
    ],
    ['nested balanced parentheses', 'https://example.com/a((b)c)(d)'],
    ['an IPv6 authority', 'https://[::1]:8080/path'],
    ['non-whitespace Unicode', 'https://example.com/café'],
    [
      'bracket and balanced-paren characters delimited at render',
      'https://example.com/[go](https://evil.example)',
    ],
    ['asterisk characters delimited at render', 'https://example.com/a*b*c'],
  ])('accepts %s destination', (_label, input) => {
    expect(isHttpUrl(input)).toBe(true);
  });

  it.each([
    ['the empty string', ''],
    ['free catalog text — object 288322 sends this in a ULAN field', '(not assigned)'],
    ['a bare word', 'unknown'],
    ['whitespace', '   '],
    ['a scheme-relative reference', '//example.com/a'],
    ['a site-relative path', '/art/collection/search/288322'],
    ['schemeless-authority http:foo', 'http:foo'],
    ['schemeless-authority https:foo', 'https:foo'],
    ['uppercase schemeless-authority HTTP:foo', 'HTTP:foo'],
    ['single-slash http:/foo', 'http:/foo'],
    ['single-slash https:/foo', 'https:/foo'],
    ['empty-authority triple-slash http:///path', 'http:///path'],
    ['empty-authority triple-slash https:///path', 'https:///path'],
    ['empty-authority quad-slash http:////example.com', 'http:////example.com'],
    ['bare https:// with no host', 'https://'],
  ])('rejects %s', (_label, input) => {
    expect(isHttpUrl(input)).toBe(false);
  });

  it.each([
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/html;base64,PHNjcmlwdD4='],
    ['file', 'file:///etc/passwd'],
    ['ftp', 'ftp://example.invalid/q'],
  ])('rejects the %s scheme — it parses, but is not a link to write', (_label, input) => {
    expect(isHttpUrl(input)).toBe(false);
  });

  it('rejects a value that would close the link destination early', () => {
    expect(isHttpUrl('a) [go](https://evil.example')).toBe(false);
  });

  it('rejects a complete link value, so a bare position cannot render a link', () => {
    expect(isHttpUrl('[Met](https://evil.example)')).toBe(false);
  });

  it.each([
    ['LF', 'https://example.com/a\nb'],
    ['CR', 'https://example.com/a\rb'],
    ['CRLF with a heading marker', 'https://example.com/a\r\n# inject'],
    ['trailing CRLF', 'https://example.com/a\r\n'],
    ['interior space', 'https://example.com/a b'],
    ['leading space', ' https://example.com/a'],
    ['trailing space', 'https://example.com/a '],
    ['interior tab with quoted text', 'https://example.com/a\t"injected"'],
    ['leading tab', '\thttps://example.com/a'],
    ['trailing tab', 'https://example.com/a\t'],
    ['space with quoted text', 'https://example.com/a "injected"'],
    ['NBSP (U+00A0)', 'https://example.com/a\u00a0b'],
    ['Ogham space mark (U+1680)', 'https://example.com/a\u1680b'],
    ['en quad (U+2000)', 'https://example.com/a\u2000b'],
    ['line separator (U+2028)', 'https://example.com/a\u2028b'],
    ['paragraph separator (U+2029)', 'https://example.com/a\u2029b'],
    ['narrow NBSP (U+202F)', 'https://example.com/a\u202fb'],
    ['medium mathematical space (U+205F)', 'https://example.com/a\u205fb'],
    ['ideographic space (U+3000)', 'https://example.com/a\u3000b'],
    ['BOM (U+FEFF)', 'https://example.com/a\ufeffb'],
    ['leading NBSP', '\u00a0https://example.com/a'],
    ['trailing ideographic space', 'https://example.com/a\u3000'],
  ])('rejects a URL carrying whitespace or line break (%s)', (_label, input) => {
    expect(isHttpUrl(input)).toBe(false);
  });

  it('rejects every ASCII control character (0x00–0x1F and 0x7F) in interior, leading, and trailing positions', () => {
    const controlCodes = [...Array.from({ length: 0x20 }, (_, i) => i), 0x7f];
    const accepted: string[] = [];
    for (const code of controlCodes) {
      const ch = String.fromCharCode(code);
      for (const [pos, candidate] of [
        ['interior', `https://example.com/a${ch}b`],
        ['leading', `${ch}https://example.com/a`],
        ['trailing', `https://example.com/a${ch}`],
      ] as const) {
        if (isHttpUrl(candidate)) {
          accepted.push(`${pos} 0x${code.toString(16).padStart(2, '0')}`);
        }
      }
    }
    expect(accepted).toEqual([]);
  });

  it.each([
    ['HTML open angle bracket', 'https://example.com/<script>alert(1)</script>'],
    ['embedded angle-bracket URL', 'https://example.com/<https://evil.example>'],
    ['lone less-than', 'https://example.com/a<b'],
    ['lone greater-than', 'https://example.com/a>b'],
    ['trailing backslash', 'https://example.com/a\\'],
    ['interior backslash', 'https://example.com/a\\b'],
    ['space and closing paren', 'https://example.com/a) [go](https://evil.example'],
    ['space-free closing paren', 'https://example.com/a)[go](https://evil.example)'],
    ['closing paren with emphasis', 'https://example.com/a)*bold*'],
    ['unclosed open paren', 'https://example.com/a(b'],
    ['stray close paren', 'https://example.com/a)b'],
    ['reversed parens', 'https://example.com/)('],
    ['extra open paren', 'https://example.com/((a)'],
    ['extra close paren', 'https://example.com/(a))'],
  ])('rejects a URL carrying %s', (_label, input) => {
    expect(isHttpUrl(input)).toBe(false);
  });

  it.each([
    ['balanced parens + tab', 'https://example.com/a(b)\tc'],
    ['balanced parens + space', 'https://example.com/a(b) c'],
    ['balanced parens + less-than', 'https://example.com/a(b)<c'],
    ['balanced parens + greater-than', 'https://example.com/a(b)>c'],
    ['balanced parens + trailing backslash', 'https://example.com/a(b)\\'],
    ['balanced parens + leading control', '\x01https://example.com/a(b)'],
    ['balanced parens + NBSP', 'https://example.com/a(b)\u00a0c'],
  ])('rejects combined disallowed input (%s)', (_label, input) => {
    expect(isHttpUrl(input)).toBe(false);
  });

  it('sends everything it rejects through the prose escaper intact', () => {
    // The two halves compose: whatever is not a destination is escaped text.
    const cases = [
      'a) [go](https://evil.example',
      'https://example.com/a) [go](https://evil.example',
      'https://example.com/a\t"injected"',
      'https://example.com/a\\',
      'https://example.com/<script>alert(1)</script>',
      'https://example.com/a\r\n# inject',
    ];
    for (const value of cases) {
      expect(isHttpUrl(value)).toBe(false);
      expect(readMarkdownText(`**URL:** ${escapeMarkdownInline(value)}`)).toBe(`URL: ${value}`);
    }
  });

  describe('linear time', () => {
    it.each([
      ['repeated unclosed open parentheses', (n: number) => `https://example.com/${'('.repeat(n)}`],
      [
        'deeply nested balanced parentheses',
        (n: number) => `https://example.com/${'('.repeat(n / 2)}${')'.repeat(n / 2)}`,
      ],
      ['long URL ending in a break', (n: number) => `https://example.com/${'a'.repeat(n)}\ny`],
      ['breaks throughout', (n: number) => `https://example.com/${'  \r\n'.repeat(n / 4)}`],
      [
        'long URL ending in Unicode whitespace',
        (n: number) => `https://example.com/${'a'.repeat(n)}\u00a0`,
      ],
    ])(
      'runs in linear time on %s',
      (_label, make) => {
        assertLinearTime(isHttpUrl, make);
      },
      0,
    );
  });
});
