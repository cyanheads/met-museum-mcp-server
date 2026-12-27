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
    const perCallMs = (text: string) => {
      let least = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        const start = cpuMs();
        let calls = 0;
        let elapsed = 0;
        do {
          escapeMarkdownInline(text);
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
    /** 64 times SMALLEST: a linear escaper's cost grows 64-fold across it, a quadratic one's 4,096-fold. */
    const LARGEST = 320_000;

    it.each([
      ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
      ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
      ['two words', (n: number) => `a${' '.repeat(n)}b`],
    ])(
      'runs in linear time on %s',
      (_label, make) => {
        let ratio = 0;
        for (let chars = SMALLEST; chars <= LARGEST; chars *= 2) {
          // The baseline is timed again beside each size, so a drift in CPU speed moves both.
          const baseline = perCallMs(make(SMALLEST));
          const cost = perCallMs(make(chars));
          // Checked before the next doubling, so a super-linear escaper fails at the first size it outgrows.
          expect(cost, `${chars} characters`).toBeLessThan(MS_PER_THOUSAND_CHARS * (chars / 1_000));
          ratio = cost / baseline;
        }
        expect(ratio).toBeLessThan(4 * (LARGEST / SMALLEST));
      },
      0,
    );
  });
});

describe('isHttpUrl', () => {
  it.each([
    ['https', 'https://www.wikidata.org/wiki/Q5582'],
    ['http', 'http://vocab.getty.edu/page/ulan/500115588'],
    ['a query string and fragment', 'https://example.com/a?b=c#d'],
    ['an uppercase scheme', 'HTTPS://example.com/'],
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
    // Trusted as a destination, this ends the server's own `[label](` and opens
    // an attacker-controlled link plus trailing emphasis.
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
  ])(
    'rejects a URL carrying %s so line breaks cannot reach a link destination (#73)',
    (_label, input) => {
      // WHATWG URL.parse strips ASCII CR/LF before validating, so an unguarded
      // check would pass a multi-line string straight into content[].
      expect(isHttpUrl(input)).toBe(false);
    },
  );

  it('sends everything it rejects through the prose escaper intact', () => {
    // The two halves compose: whatever is not a destination is escaped text.
    const value = 'a) [go](https://evil.example';
    expect(isHttpUrl(value)).toBe(false);
    expect(escapeMarkdownInline(value)).toBe('a) \\[go\\](https://evil.example');

    const multilineUrl = 'https://example.com/a\r\n# inject';
    expect(isHttpUrl(multilineUrl)).toBe(false);
    expect(escapeMarkdownInline(multilineUrl)).toBe('https://example.com/a&#13;\\\n\\# inject');
    expect(readMarkdownText(`**URL:** ${escapeMarkdownInline(multilineUrl)}`)).toBe(
      `URL: ${multilineUrl}`,
    );
  });
});
