/**
 * @fileoverview Cross-tool guard: no `format()` in this server may interpolate
 * an upstream text value into `content[]` unescaped.
 *
 * The fixture is derived from each tool's own `output` schema rather than
 * hand-listed, so a rendered text field added later is probed automatically —
 * a per-tool spot check would silently skip it.
 *
 * @module tests/format-escaping.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { createInMemoryStorage, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { metGetObject } from '@/mcp-server/tools/definitions/met-get-object.tool.js';
import { metListDepartments } from '@/mcp-server/tools/definitions/met-list-departments.tool.js';
import { metListObjects } from '@/mcp-server/tools/definitions/met-list-objects.tool.js';
import { metSearchCollections } from '@/mcp-server/tools/definitions/met-search-collections.tool.js';
import { initMetService } from '@/services/met/met-service.js';
import { readMarkdownText } from './helpers/read-markdown-text.js';

/** Every character in the escape set, so any missed field shows up. */
const PROBE_METACHARACTERS = '[*_`\\<]';
const markdown = new MarkdownIt('commonmark');
const DISALLOWED_INLINE_TYPES = new Set([
  'link_open',
  'image',
  'html_inline',
  'em_open',
  'code_inline',
]);

/**
 * Upstream string leaves that reach `content[]` as a link destination when — and
 * only when — they parse as an `http`/`https` URL.
 *
 * They arrive from the Met API like every prose field and none is reliably a
 * URL, so a backslash-escaped destination is not the fix (it breaks the link)
 * and passing the value through untouched is not either. All three cases are
 * exercised below: a parsing single-line value must survive verbatim, while a
 * non-parsing or multi-line value must come through `escapeMarkdownInline`.
 */
const URL_SHAPED_PATHS = new Set([
  'objects[].objectURL',
  'objects[].primaryImage',
  'objects[].primaryImageSmall',
  'objects[].additionalImages[]',
  'objects[].objectWikidata_URL',
  'objects[].tags[].AAT_URL',
  'objects[].tags[].Wikidata_URL',
  'objects[].constituents[].constituentULAN_URL',
  'objects[].constituents[].constituentWikidata_URL',
]);

/** Composed by the handler, not carried from upstream — nothing to escape. */
const SERVER_COMPOSED_PATHS = new Set(['failed[].error']);

/** Path-derived tag so a mis-rendered field names itself in the failure. */
function tagFor(path: string): string {
  return path.replace(/[^A-Za-z0-9]+/g, 'Q');
}

/** An underscore in the path makes an accidental escape visible in the URL too. */
function urlFor(path: string): string {
  return `https://example.com/u_${tagFor(path)}`;
}

/**
 * Every prose field preserves line breaks through `escapeMarkdownInline`, so
 * every prose probe adds a CRLF and a later line opening with a heading marker.
 */
function probeFor(path: string): string {
  const probe = `PROBE${tagFor(path)}${PROBE_METACHARACTERS}`;
  return `${probe}\r\n# ${probe}`;
}

/**
 * A URL-shaped value that is not a URL: it closes the server's own link
 * destination early and opens an attacker-controlled one, then trails emphasis.
 */
function hostileFor(path: string): string {
  return `a) [go](https://evil.example/${tagFor(path)})_*`;
}

/**
 * A URL-shaped value that WHATWG `URL.parse` would accept after stripping CR/LF
 * — `isHttpUrl` must reject it so it falls back to `escapeMarkdownInline`.
 */
function multilineUrlFor(path: string): string {
  return `https://example.com/u_${tagFor(path)}\r\n# ${tagFor(path)}`;
}

/**
 * An `https://`-prefixed breakout payload carrying spaces and `)` that
 * `URL.parse` accepts by percent-encoding spaces — `isHttpUrl` must reject it
 * so neither bare lines nor labeled links break out.
 */
function breakoutUrlFor(path: string): string {
  return `https://example.com/u_${tagFor(path)}) [go](https://evil.example/${tagFor(path)})`;
}

/**
 * An `https://`-prefixed payload carrying ASCII tab (`\t`), which WHATWG
 * `URL.parse` strips before validating — `isHttpUrl` must reject it so it
 * cannot inject a Markdown link title.
 */
function tabUrlFor(path: string): string {
  return `https://example.com/u_${tagFor(path)}\t"injected"`;
}

type RejectedUrlMode = 'hostile' | 'multiline' | 'breakout' | 'tab';

/**
 * The value a path carries whenever it is expected to render as escaped prose.
 */
function proseValueFor(path: string, urlMode: RejectedUrlMode = 'hostile'): string {
  if (!URL_SHAPED_PATHS.has(path)) return probeFor(path);
  switch (urlMode) {
    case 'multiline':
      return multilineUrlFor(path);
    case 'breakout':
      return breakoutUrlFor(path);
    case 'tab':
      return tabUrlFor(path);
    default:
      return hostileFor(path);
  }
}

/** The prose value as `format()` must render it through `escapeMarkdownInline`. */
function escapedFor(path: string, urlMode: RejectedUrlMode = 'hostile'): string {
  return escapeMarkdownInline(proseValueFor(path, urlMode));
}

type ZodDef = {
  type: string;
  shape?: Record<string, unknown>;
  element?: unknown;
  innerType?: unknown;
  valueType?: unknown;
};

function zodDef(schema: unknown): ZodDef | undefined {
  return (schema as { _zod?: { def?: ZodDef } } | undefined)?._zod?.def;
}

interface Synthetic {
  /** Paths whose value is a probe that must appear escaped in the render. */
  probes: string[];
  /** Paths whose value is a real URL that must appear verbatim in the render. */
  urls: string[];
  value: unknown;
}

/**
 * How the URL-shaped leaves are populated for one pass: `'valid'` gives each a
 * real https URL (which must reach `content[]` as a delimited link), `'hostile'`
 * gives a non-URL breakout string, `'multiline'` gives CRLF + `# `, `'breakout'`
 * gives `https://` + `) [go](...)`, and `'tab'` gives `https://` + `\t"injected"`
 * (all four rejected modes must reach `content[]` escaped with zero injected
 * Markdown tokens).
 */
type UrlMode = 'valid' | RejectedUrlMode;

/**
 * Build a fully populated synthetic result from an output schema, tagging every
 * string leaf as a probe (upstream prose, must render escaped), a URL (must
 * render verbatim), or server-composed (rendered as-is, nothing to assert).
 * Optional/nullable/default wrappers are transparent — parity is about what
 * `format()` does with a value that IS present.
 */
function synthesize(
  schema: unknown,
  urlMode: UrlMode,
  path = '',
  numberSeed = { n: 0 },
): Synthetic {
  let node = schema;
  for (let i = 0; i < 10; i++) {
    const type = zodDef(node)?.type;
    if (type !== 'optional' && type !== 'nullable' && type !== 'default') break;
    node = zodDef(node)?.innerType;
  }

  const def = zodDef(node);
  switch (def?.type) {
    case 'object': {
      const value: Record<string, unknown> = {};
      const probes: string[] = [];
      const urls: string[] = [];
      for (const [key, child] of Object.entries(def.shape ?? {})) {
        const childPath = path ? `${path}.${key}` : key;
        const result = synthesize(child, urlMode, childPath, numberSeed);
        value[key] = result.value;
        probes.push(...result.probes);
        urls.push(...result.urls);
      }
      return { value, probes, urls };
    }
    case 'array': {
      const result = synthesize(def.element, urlMode, `${path}[]`, numberSeed);
      return { value: [result.value], probes: result.probes, urls: result.urls };
    }
    /**
     * An open map's KEYS are upstream text too — `measurements[].elementMeasurements`
     * is keyed by whatever axis names the Met sends — so the key carries the probe,
     * not just the value. Without this case the walk falls to `default:` and hands
     * `format()` a null, leaving both the key and the value unexercised.
     */
    case 'record': {
      const keyPath = `${path}{key}`;
      const value = synthesize(def.valueType, urlMode, `${path}{value}`, numberSeed);
      return {
        value: { [proseValueFor(keyPath)]: value.value },
        probes: [keyPath, ...value.probes],
        urls: value.urls,
      };
    }
    case 'string': {
      if (SERVER_COMPOSED_PATHS.has(path)) return { value: urlFor(path), probes: [], urls: [] };
      if (URL_SHAPED_PATHS.has(path) && urlMode === 'valid') {
        return { value: urlFor(path), probes: [], urls: [path] };
      }
      const mode: RejectedUrlMode = urlMode === 'valid' ? 'hostile' : urlMode;
      return { value: proseValueFor(path, mode), probes: [path], urls: [] };
    }
    case 'number':
    case 'int':
      return { value: 1000 + numberSeed.n++, probes: [], urls: [] };
    case 'boolean':
      return { value: true, probes: [], urls: [] };
    default:
      return { value: null, probes: [], urls: [] };
  }
}

/**
 * Concatenate a tool's rendered `content[]` text. Deliberately untyped in the
 * result position — this harness drives every tool's `format()` through one
 * call site, and each carries its own output type.
 */
function render(format: unknown, value: unknown): string {
  const blocks = (format as (result: unknown) => { text?: string }[])(value);
  return blocks.map((block) => block.text ?? '').join('\n');
}

const tools = [
  { name: 'met_get_object', def: metGetObject },
  { name: 'met_list_departments', def: metListDepartments },
  { name: 'met_list_objects', def: metListObjects },
  { name: 'met_search_collections', def: metSearchCollections },
] as const;

describe('content[] escaping — every tool, every rendered upstream text field', () => {
  for (const { name, def } of tools) {
    describe(name, () => {
      const valid = synthesize(def.output, 'valid');
      const validText = render(def.format!, valid.value);

      const hostile = synthesize(def.output, 'hostile');
      const hostileText = render(def.format!, hostile.value);

      const multilineUrls = synthesize(def.output, 'multiline');
      const multilineUrlsText = render(def.format!, multilineUrls.value);

      const breakoutUrls = synthesize(def.output, 'breakout');
      const breakoutUrlsText = render(def.format!, breakoutUrls.value);

      const tabUrls = synthesize(def.output, 'tab');
      const tabUrlsText = render(def.format!, tabUrls.value);

      it('renders every upstream text field escaped, and none of them raw', () => {
        const unescaped = valid.probes.filter((path) => validText.includes(proseValueFor(path)));
        expect(unescaped, 'these output paths reach content[] unescaped').toEqual([]);

        const missing = valid.probes.filter((path) => !validText.includes(escapedFor(path)));
        expect(missing, 'these output paths render neither raw nor escaped').toEqual([]);
      });

      it('renders a URL-shaped field verbatim when it parses as an http URL', () => {
        const corrupted = valid.urls.filter((path) => !validText.includes(urlFor(path)));
        expect(corrupted, 'these URL paths were altered before rendering').toEqual([]);
      });

      it('escapes a URL-shaped field whose value is not an http URL', () => {
        // Same paths, a value that only looks like a destination. Rendered raw
        // it would close the server's own `[label](` early and open its own.
        const injected = hostile.probes.filter((path) => hostileText.includes(proseValueFor(path)));
        expect(injected, 'these paths render a non-URL value as a live destination').toEqual([]);

        const missing = hostile.probes.filter((path) => !hostileText.includes(escapedFor(path)));
        expect(missing, 'these paths render neither raw nor escaped').toEqual([]);
      });

      it('escapes a URL-shaped field carrying embedded CR/LF instead of injecting raw breaks', () => {
        const injected = multilineUrls.probes.filter((path) =>
          multilineUrlsText.includes(proseValueFor(path, 'multiline')),
        );
        expect(injected, 'these paths let CR/LF reach a link destination raw').toEqual([]);

        const missing = multilineUrls.probes.filter(
          (path) => !multilineUrlsText.includes(escapedFor(path, 'multiline')),
        );
        expect(missing, 'these paths render neither raw nor escaped').toEqual([]);
      });

      it('escapes http(s)-prefixed breakout and tab URLs with zero CommonMark link/image/HTML/emphasis/code tokens (#77)', () => {
        for (const [mode, syn, rendered] of [
          ['breakout', breakoutUrls, breakoutUrlsText],
          ['tab', tabUrls, tabUrlsText],
        ] as const) {
          const urlProbes = syn.probes.filter((path) => URL_SHAPED_PATHS.has(path));
          for (const path of urlProbes) {
            const raw = proseValueFor(path, mode);
            const escaped = escapedFor(path, mode);
            if (escaped !== raw) {
              expect(rendered, `${mode}:${path}: raw payload reached content[]`).not.toContain(raw);
            }
            expect(rendered, `${mode}:${path}: payload rendered as autolink`).not.toContain(
              `<${raw}>`,
            );
            expect(rendered, `${mode}:${path}: payload rendered as link dest`).not.toContain(
              `](${raw})`,
            );
            expect(rendered, `${mode}:${path}: payload rendered as <dest>`).not.toContain(
              `](<${raw}>)`,
            );
            expect(rendered, `${mode}:${path}: escaped payload missing`).toContain(escaped);
          }

          const inlineTokens = markdown
            .parse(rendered, {})
            .flatMap((token) => token.children ?? []);
          const disallowed = inlineTokens
            .filter((t) => DISALLOWED_INLINE_TYPES.has(t.type))
            .map((t) => t.type);
          expect(disallowed, `${mode}: injected CommonMark tokens`).toEqual([]);
        }
      });

      it('leaves the server-written Markdown scaffolding unescaped', () => {
        // Bold labels and the link wrapper are the server's own syntax, never
        // routed through the escape helper.
        expect(validText).not.toContain('\\*\\*');
        expect(validText).not.toContain('\\#\\#');
      });
    });
  }

  it('preserves line breaks in met_list_departments without splitting the bullet list', () => {
    const text = render(metListDepartments.format!, {
      departments: [{ departmentId: 11, displayName: 'European\r\n# Paintings' }],
    });
    const blocks = markdown
      .parse(text, {})
      .filter((t) => t.level === 0 && t.nesting === 1)
      .map((t) => t.type.replace(/_open$/, ''));
    expect(blocks).toEqual(['heading', 'bullet_list']);
    expect(readMarkdownText(text)).toBe('Met Departments\n11 — European\r\n# Paintings');
  });

  it('preserves line breaks in mirror rows on both list tools without injecting headings', () => {
    const mirrorRow = {
      objectID: 2020,
      title: 'Chest of Drawers\r\n# Heading',
      objectName: 'Chest of drawers\r\n- Bullet',
      artistPrefix: 'Attributed to',
      artistDisplayName: 'John Goddard',
      artistSuffix: '(?)\r\n- Suffix',
      artistRole: 'Maker\r\n> Role',
      objectDate: '1755–85',
      accessionNumber: '1972.130a, b',
      creditLine: 'Purchase,\r\n# Credit Heading\r\n- Line 3',
      GalleryNumber: '753',
      isPublicDomain: true,
    };
    const basePage = {
      total: 1,
      objectIDs: [2020],
      returned: 1,
      offset: 0,
      remaining: 0,
      truncated: false,
      nextOffset: null,
      rowsAsOf: '2026-12-21',
      rows: [mirrorRow],
    };

    for (const def of [metSearchCollections, metListObjects]) {
      const text = render(def.format!, basePage);
      const tokens = markdown.parse(text, {});
      const blocks = tokens
        .filter((t) => t.level === 0 && t.nesting === 1)
        .map((t) => t.type.replace(/_open$/, ''));
      expect(blocks).toEqual(['paragraph', 'paragraph', 'paragraph', 'bullet_list']);
      expect(tokens.filter((t) => t.type === 'list_item_open')).toHaveLength(1);
      const readBack = readMarkdownText(text);
      expect(readBack).toContain(mirrorRow.title);
      expect(readBack).toContain(mirrorRow.objectName);
      expect(readBack).toContain(mirrorRow.artistSuffix);
      expect(readBack).toContain(mirrorRow.artistRole);
      expect(readBack).toContain(mirrorRow.creditLine);
    }
  });
});

describe('mirror rows probe coverage', () => {
  const expectedMirrorPaths = [
    'rowsAsOf',
    'rows[].title',
    'rows[].objectName',
    'rows[].artistPrefix',
    'rows[].artistDisplayName',
    'rows[].artistSuffix',
    'rows[].artistRole',
    'rows[].objectDate',
    'rows[].accessionNumber',
    'rows[].creditLine',
    'rows[].GalleryNumber',
  ];

  it.each([
    ['met_search_collections', metSearchCollections],
    ['met_list_objects', metListObjects],
  ])('%s probes rowsAsOf and every string leaf of rows[]', (_name, def) => {
    expect(synthesize(def.output, 'valid').probes).toEqual(
      expect.arrayContaining(expectedMirrorPaths),
    );
  });
});

describe('met_get_object probe coverage', () => {
  it('probes the attribution, rights, acquisition, reign, and portfolio fields as upstream text', () => {
    expect(synthesize(metGetObject.output, 'valid').probes).toEqual(
      expect.arrayContaining([
        'objects[].artistPrefix',
        'objects[].artistSuffix',
        'objects[].artistRole',
        'objects[].rightsAndReproduction',
        'objects[].metadataDate',
        'objects[].accessionYear',
        'objects[].reign',
        'objects[].portfolio',
      ]),
    );
  });
});

describe('structuredContent is untouched by the render-boundary escaping', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Unstaged calls fail loudly; the test layers its own fake on top.
    fetchMock = vi.fn().mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('met_get_object handler output keeps raw upstream values byte-identical', async () => {
    const rawTitle = '[Group of 122 Stereograph Views] *of* Egypt_1 <b>';
    /** Object 288322's constituent 92583 really carries this in its ULAN field. */
    const rawUlan = '(not assigned)';
    const record = {
      objectID: 288322,
      title: rawTitle,
      isPublicDomain: false,
      primaryImage: '',
      primaryImageSmall: '',
      additionalImages: [],
      objectURL: 'https://www.metmuseum.org/art/collection/search/288322',
      department: 'Photographs',
      objectName: 'Photographs',
      classification: 'Photographs',
      isHighlight: false,
      isTimelineWork: false,
      artistDisplayName: '',
      artistDisplayBio: '',
      artistNationality: '',
      artistBeginDate: '',
      artistEndDate: '',
      constituents: [
        {
          constituentID: 92583,
          role: 'Artist',
          name: 'Truman Ward Ingersoll',
          constituentULAN_URL: rawUlan,
          constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q59238987',
          gender: '',
        },
      ],
      objectDate: '1860s–80s',
      objectBeginDate: 1860,
      objectEndDate: 1889,
      medium: 'Albumen silver prints',
      dimensions: 'Various',
      culture: '',
      period: '',
      dynasty: '',
      reign: '',
      portfolio: '',
      accessionNumber: '2005.100.1191 (1–122)',
      creditLine: 'Gilman Collection, Purchase, 2005',
      country: '',
      region: '',
      tags: null,
      objectWikidata_URL: '',
      GalleryNumber: '',
    };

    fetchMock.mockImplementation((request: unknown) => {
      const url = new URL(String(request));
      return url.origin === 'https://collectionapi.metmuseum.org' &&
        url.pathname === '/public/collection/v1/objects/288322'
        ? Promise.resolve(
            new Response(JSON.stringify(record), {
              headers: { 'content-type': 'application/json' },
            }),
          )
        : Promise.reject(new Error(`unrouted fetch ${url.origin}${url.pathname}`));
    });
    initMetService({} as AppConfig, createInMemoryStorage());

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [288322] });
    const result = await metGetObject.handler(input, ctx);

    // The machine surface carries the raw value; only content[] is escaped.
    expect(result.objects[0]?.title).toBe(rawTitle);
    expect(render(metGetObject.format!, result)).toContain(escapeMarkdownInline(rawTitle));

    // URL-shaped fields are validated at the render boundary too, so the raw
    // value must survive on the machine surface whether it parsed or not.
    expect(result.objects[0]?.constituents?.[0]?.constituentULAN_URL).toBe(rawUlan);
    expect(result.objects[0]?.objectURL).toBe(
      'https://www.metmuseum.org/art/collection/search/288322',
    );
  });
});
