/**
 * @fileoverview Tests for met_get_object tool.
 * @module tests/tools/met-get-object.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, timeout } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createMockContext,
  getContentBlocks,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { metGetObject } from '@/mcp-server/tools/definitions/met-get-object.tool.js';
import { readMarkdownText } from '../helpers/read-markdown-text.js';

const mockGetObject = vi.fn();

/**
 * The service is stubbed at its accessor; `startCallDeadline` stays real, and so
 * does `fetchImage` — it runs on a real service over the stubbed global fetch,
 * so the origin checks, redirect handling, and status mapping are part of every image
 * case here.
 */
vi.mock('@/services/met/met-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/met/met-service.js')>();
  const real = new actual.MetService({} as AppConfig, {} as StorageService);
  return {
    ...actual,
    getMetService: () => ({
      getObject: mockGetObject,
      fetchImage: (...args: Parameters<typeof real.fetchImage>) => real.fetchImage(...args),
    }),
  };
});

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    batchConcurrency: 5,
    requestTimeoutMs: 10000,
    callDeadlineMs: 30000,
    baseUrl: 'http://test',
  }),
}));

/** The per-call deadline every service call receives as its third argument. */
const aDeadline = () =>
  expect.objectContaining({ deadlineAt: expect.any(Number), signal: expect.any(AbortSignal) });

const sampleRecord = {
  objectID: 437980,
  title: 'Wheat Field with Cypresses',
  isPublicDomain: true,
  hasCC0Image: true,
  primaryImage: 'https://example.com/full.jpg',
  primaryImageSmall: 'https://example.com/small.jpg',
  additionalImages: ['https://example.com/alt.jpg'],
  objectURL: 'https://metmuseum.org/art/collection/437980',
  department: 'European Paintings',
  departmentId: 11 as number | null,
  objectName: 'Painting',
  classification: 'Paintings',
  isHighlight: true,
  isTimelineWork: false,
  artistPrefix: '',
  artistDisplayName: 'Vincent van Gogh',
  artistSuffix: '',
  artistRole: 'Artist',
  artistDisplayBio: 'Dutch, Zundert 1853–1890 Auvers-sur-Oise',
  artistNationality: 'Dutch',
  artistBeginDate: '1853',
  artistEndDate: '1890',
  constituents: [
    {
      constituentID: 161947,
      role: 'Artist',
      name: 'Vincent van Gogh',
      constituentULAN_URL: '',
      constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q5582',
      gender: '',
    },
  ],
  objectDate: '1889',
  objectBeginDate: 1889,
  objectEndDate: 1889,
  medium: 'Oil on canvas',
  dimensions: '28 7/8 × 36 3/4 in.',
  culture: '',
  period: '',
  dynasty: '',
  reign: '',
  portfolio: '',
  accessionNumber: '93.21',
  accessionYear: '1993',
  creditLine: 'Purchase',
  rightsAndReproduction: '',
  country: '',
  region: '',
  geography: {
    geographyType: '',
    city: '',
    state: '',
    county: '',
    subregion: '',
    locale: '',
    locus: '',
    excavation: '',
    river: '',
  },
  measurements: [
    {
      elementName: 'Overall',
      elementDescription: '',
      elementMeasurements: { Height: 73.2, Width: 93.4 },
    },
  ],
  tags: [{ term: 'Landscapes', AAT_URL: '', Wikidata_URL: '' }],
  objectWikidata_URL: 'https://www.wikidata.org/wiki/Q45585',
  GalleryNumber: '825',
  metadataDate: '2026-04-18T04:56:48.367Z',
};

/**
 * Met object 1's sparse live shape: empty strings across the board, `tags` and
 * `constituents` null, empty `additionalImages`, false booleans. Exercises the
 * empty/null/false branches of format() that the populated sampleRecord never reaches.
 */
const sparseRecord = {
  objectID: 1,
  title: '',
  isPublicDomain: false,
  hasCC0Image: false,
  primaryImage: '',
  primaryImageSmall: '',
  additionalImages: [] as string[],
  objectURL: '',
  department: '',
  departmentId: null as number | null,
  objectName: '',
  classification: '',
  isHighlight: false,
  isTimelineWork: false,
  artistPrefix: '',
  artistDisplayName: '',
  artistSuffix: '',
  artistRole: '',
  artistDisplayBio: '',
  artistNationality: '',
  artistBeginDate: '',
  artistEndDate: '',
  constituents: null,
  objectDate: '',
  objectBeginDate: 0,
  objectEndDate: 0,
  medium: '',
  dimensions: '',
  culture: '',
  period: '',
  dynasty: '',
  reign: '',
  portfolio: '',
  accessionNumber: '',
  accessionYear: '',
  creditLine: '',
  rightsAndReproduction: '',
  country: '',
  region: '',
  geography: {
    geographyType: '',
    city: '',
    state: '',
    county: '',
    subregion: '',
    locale: '',
    locus: '',
    excavation: '',
    river: '',
  },
  measurements: null as
    | {
        elementName: string;
        elementDescription: string;
        elementMeasurements: Record<string, number>;
      }[]
    | null,
  tags: null,
  objectWikidata_URL: '',
  GalleryNumber: '',
  metadataDate: '',
};

/**
 * Configure the service mock so fetches COMPLETE in the reverse of input order —
 * the first input ID resolves last. This is the adversarial timing that a
 * completion-ordered handler reorders; a synchronous mock resolves in input order
 * and would pass even the buggy code, making the regression test vacuous. IDs in
 * `notFound` resolve to null (a 404), landing them in failed[].
 */
function mockCompletionInReverseOrder(ids: number[], notFound = new Set<number>()): void {
  mockGetObject.mockImplementation((objectID: number) => {
    const delayMs = (ids.length - ids.indexOf(objectID)) * 5;
    return new Promise((resolve) => {
      setTimeout(
        () => resolve(notFound.has(objectID) ? null : { ...sampleRecord, objectID }),
        delayMs,
      );
    });
  });
}

/** `n` sequential IDs from `first`. */
const ids = (first: number, n: number) => Array.from({ length: n }, (_, i) => first + i);

const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * A record whose serialized size is `targetBytes`, padded through a single
 * ASCII prose field so the size is exact and the padding is inert to format().
 */
function sizedRecord(objectID: number, targetBytes: number) {
  const base = { ...sampleRecord, objectID, creditLine: '' };
  return { ...base, creditLine: 'x'.repeat(Math.max(0, targetBytes - utf8Bytes(base))) };
}

/** Resolve each mocked ID to its record; anything else is a 404. */
function mockRecords(records: { objectID: number }[]): void {
  const byId = new Map(records.map((r) => [r.objectID, r]));
  mockGetObject.mockImplementation((objectID: number) => byId.get(objectID) ?? null);
}

/**
 * The handler result plus the enrichment it accumulated on the way. `ids`
 * defaults to the mocked records; pass it explicitly to interleave IDs that
 * are not mocked, which the service mock resolves as 404s, or to repeat one.
 */
async function run(
  records: { objectID: number }[],
  ids: number[] = records.map((r) => r.objectID),
) {
  mockRecords(records);
  const ctx = createMockContext({ errors: metGetObject.errors });
  const result = await metGetObject.handler(metGetObject.input.parse({ objectIDs: ids }), ctx);
  return { result, enrichment: getEnrichment(ctx) };
}

/** Numeric, not lexicographic — real Met object IDs are multi-digit. */
const byNumber = (a: number, b: number) => a - b;

type RecordOutput = z.infer<typeof metGetObject.output>['objects'][number];

/** `format()`'s text for a batch of the given records and no failures. */
const renderText = (...objects: RecordOutput[]) =>
  (metGetObject.format!({ objects, failed: [] })[0] as { text: string }).text;

/** The rendered line that starts with `label`, or undefined when none does. */
const lineOf = (text: string, label: string) =>
  text.split('\n').find((line) => line.startsWith(label));

const commonmark = new MarkdownIt('commonmark');

/** The top-level blocks a CommonMark parse of `text` opens, in order (`heading`, `paragraph`, …). */
const blocksOf = (text: string) =>
  commonmark
    .parse(text, {})
    .filter((token) => token.level === 0 && token.nesting === 1)
    .map((token) => token.type.replace(/_open$/, ''));

/** Every text block of a tool result's `content[]`, joined. */
const contentText = (result: { content?: { type: string }[] }) =>
  (result.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');

describe('metGetObject', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns fetched objects on success', async () => {
    mockGetObject.mockResolvedValue(sampleRecord);

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [437980] });
    const result = await metGetObject.handler(input, ctx);
    expect(result.objects).toHaveLength(1);
    expect(result.objects[0]?.objectID).toBe(437980);
    expect(result.failed).toHaveLength(0);
  });

  it('reports 404 as failed item in the failed array', async () => {
    // When a single ID returns null (404), it goes to failed[]; all_failed is only thrown
    // when objects.length === 0 (every single fetch failed), which happens here too for
    // a single-ID request. The partial-success test below covers the real case.
    // This test validates the failed-array structure by checking a multi-ID partial success.
    mockGetObject
      .mockResolvedValueOnce(sampleRecord) // first ID succeeds
      .mockResolvedValue(null); // second ID is 404

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [437980, 999999] });
    const result = await metGetObject.handler(input, ctx);
    expect(result.objects).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.objectID).toBe(999999);
  });

  it('throws all_not_found when every fetch returns 404', async () => {
    mockGetObject.mockResolvedValue(null);

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [999999] });
    await expect(metGetObject.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'all_not_found' },
    });
  });

  it('words a single-ID all_not_found for the one object it names', async () => {
    mockGetObject.mockResolvedValue(null);

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [999999] });
    await expect(metGetObject.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'all_not_found' },
      message: 'Object 999999 was not found.',
    });
  });

  it('words a multi-ID all_not_found with the count', async () => {
    mockGetObject.mockResolvedValue(null);

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [888888, 999999] });
    await expect(metGetObject.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'all_not_found' },
      message: 'All 2 requested object IDs not found.',
    });
  });

  it('throws all_failed when every fetch throws a network error', async () => {
    mockGetObject.mockRejectedValue(new Error('network error'));

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [999999] });
    await expect(metGetObject.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'all_failed' },
    });
  });

  it('words a single-ID all_failed for the one object it names', async () => {
    mockGetObject.mockRejectedValue(new Error('network error'));

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [999999] });
    await expect(metGetObject.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'all_failed' },
      message: 'Object 999999 could not be fetched.',
    });
  });

  it('throws all_failed when failures are a mix of 404 and network errors', async () => {
    mockGetObject
      .mockResolvedValueOnce(null) // first ID is 404
      .mockRejectedValue(new Error('network error')); // second ID throws

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [888888, 999999] });
    await expect(metGetObject.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'all_failed' },
    });
  });

  it('handles partial success — some succeed, some throw', async () => {
    mockGetObject.mockResolvedValueOnce(sampleRecord).mockRejectedValue(new Error('network error'));

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: [437980, 999999] });
    const result = await metGetObject.handler(input, ctx);
    expect(result.objects).toHaveLength(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.objectID).toBe(999999);
  });

  it('returns objects[] in input order when fetches complete out of order', async () => {
    // Non-monotonic IDs so the assertion locks to INPUT order, not a numeric sort.
    const ids = [104, 100, 106, 102];
    mockCompletionInReverseOrder(ids);

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: ids });
    const result = await metGetObject.handler(input, ctx);

    // Completion order was [102, 106, 100, 104]; output must still mirror the input.
    expect(result.objects.map((o) => o.objectID)).toEqual(ids);
    expect(result.failed).toHaveLength(0);
  });

  it('keeps objects[] and failed[] in input order for an interleaved partial batch', async () => {
    // 201 and 202 are interleaved 404s; the surviving successes and the failures must
    // each preserve input order independently.
    const ids = [100, 201, 102, 202, 104];
    mockCompletionInReverseOrder(ids, new Set([201, 202]));

    const ctx = createMockContext({ errors: metGetObject.errors });
    const input = metGetObject.input.parse({ objectIDs: ids });
    const result = await metGetObject.handler(input, ctx);

    expect(result.objects.map((o) => o.objectID)).toEqual([100, 102, 104]);
    expect(result.failed.map((f) => f.objectID)).toEqual([201, 202]);
  });

  it('format renders key fields including boolean field names', () => {
    const blocks = metGetObject.format!({
      objects: [sampleRecord],
      failed: [],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Wheat Field with Cypresses');
    expect(text).toContain('isPublicDomain');
    expect(text).toContain('hasCC0Image');
    expect(text).toContain('constituentID');
    expect(text).toContain('437980');
    expect(text).toContain('Vincent van Gogh');
  });

  it('format renders failed fetches', () => {
    const blocks = metGetObject.format!({
      objects: [sampleRecord],
      failed: [{ objectID: 99, error: 'Not found.' }],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Failed Fetches');
    expect(text).toContain('99');
  });

  it('format renders a placeholder for every empty field (sparse object 1 shape)', () => {
    const blocks = metGetObject.format!({ objects: [sparseRecord], failed: [] });
    const text = (blocks[0] as { text: string }).text;
    // Every otherwise-dropped empty field must surface a placeholder in content[] —
    // structuredContent already carries these values; content[] must not lose them.
    expect(text).toContain('## (Untitled) — Object 1');
    expect(text).toContain('**Artist:** —');
    expect(text).toContain('**Nationality:** —');
    expect(text).toContain('**Artist dates:** —');
    expect(text).toContain('**Classification:** —');
    expect(text).toContain('**Medium:** —');
    expect(text).toContain('**Dimensions:** —');
    expect(text).toContain('**Culture:** —');
    expect(text).toContain('**Period:** —');
    expect(text).toContain('**Dynasty:** —');
    expect(text).toContain('**Reign:** —');
    expect(text).toContain('**Portfolio:** —');
    expect(text).toContain('**Geography:** —');
    expect(text).toContain('**Credit:** —');
    expect(text).toContain('**Gallery:** —');
    expect(text).toContain('**URL:** —');
    expect(text).toContain('**Image (full):** —');
    expect(text).toContain('**Image (small):** —');
    expect(text).toContain('**Additional images:** —');
    expect(text).toContain('**Wikidata:** —');
    expect(text).toContain('**Tags:** —');
    expect(text).toContain('**Constituents:** —');
    // Empty failed[] renders an explicit placeholder, not an omitted section.
    expect(text).toContain('**Failed fetches:** none');
  });

  /**
   * The parts of the Artist, Department, and Accession/Credit lines that the
   * attribution, departmentId, and rights fields must leave as they are.
   */
  describe('format — the record lines new fields extend keep their existing parts', () => {
    const text = renderText(sampleRecord);

    it('renders an unqualified name and bio as it always has', () => {
      expect(lineOf(text, '**Artist:**')).toMatch(
        /^\*\*Artist:\*\* Vincent van Gogh \(Dutch, Zundert 1853–1890 Auvers-sur-Oise\)/,
      );
    });

    it('renders the named artist’s dates on their own line', () => {
      expect(lineOf(text, '**Artist dates:**')).toBe('**Artist dates:** 1853–1890');
    });

    it('keeps department, object name, and classification on the Department line', () => {
      const line = lineOf(text, '**Department:**');
      expect(line).toMatch(/^\*\*Department:\*\* European Paintings \| /);
      expect(line).toMatch(
        / \| \*\*Object name:\*\* Painting \| \*\*Classification:\*\* Paintings$/,
      );
    });

    it('keeps the accession number, credit line, and gallery values', () => {
      expect(lineOf(text, '**Accession:**')).toMatch(/^\*\*Accession:\*\* 93\.21/);
      expect(lineOf(text, '**Credit:**')).toBe('**Credit:** Purchase');
      expect(lineOf(text, '**Gallery:**')).toBe('**Gallery:** 825');
    });
  });

  describe('artist attribution qualifier and role (#38)', () => {
    /** 437403's attribution: a "Style of" work whose dates are Rembrandt's own. */
    const styleOf = {
      ...sampleRecord,
      objectID: 437403,
      artistPrefix: 'Style of',
      artistDisplayName: 'Rembrandt',
      artistSuffix: '',
      artistRole: 'Artist',
      artistDisplayBio: 'Dutch, ca. 1655',
      artistBeginDate: '1606',
      artistEndDate: '1669',
    };
    /** 456947's: a patron, with the reign in the suffix and no bio. */
    const patron = {
      ...sampleRecord,
      objectID: 456947,
      artistDisplayName: 'Sultan Abdülhamid II',
      artistSuffix: '(r. 1876–1909)',
      artistRole: 'Patron',
      artistDisplayBio: '',
      artistBeginDate: '1842',
      artistEndDate: '1918',
    };
    /** Object 338304's attribution in the Open Access CSV, bio left empty: a comma suffix. */
    const commaSuffix = {
      ...sampleRecord,
      objectID: 338304,
      artistPrefix: 'Published by',
      artistDisplayName: 'Thielman Kerver',
      artistSuffix: ', Paris',
      artistRole: 'Publisher',
      artistDisplayBio: '',
    };
    const artistLine = (record: RecordOutput) => lineOf(renderText(record), '**Artist:**');

    it('renders a "Style of" attribution with its qualifier and role', () => {
      expect(artistLine(styleOf)).toBe(
        '**Artist:** Style of Rembrandt (Dutch, ca. 1655) | **Artist role:** Artist',
      );
    });

    it('leaves the named artist’s dates on the Artist dates line', () => {
      expect(lineOf(renderText(styleOf), '**Artist dates:**')).toBe('**Artist dates:** 1606–1669');
    });

    it('renders a patron with the suffix after a space, and the role', () => {
      expect(artistLine(patron)).toBe(
        '**Artist:** Sultan Abdülhamid II (r. 1876–1909) | **Artist role:** Patron',
      );
    });

    it('appends a suffix that starts with a comma directly, with no space', () => {
      expect(artistLine(commaSuffix)).toBe(
        '**Artist:** Published by Thielman Kerver, Paris | **Artist role:** Publisher',
      );
    });

    it('renders a placeholder for an empty attribution and an empty role', () => {
      expect(artistLine(sparseRecord)).toBe('**Artist:** — | **Artist role:** —');
    });

    it('renders an unqualified record’s name and bio as before, plus the role', () => {
      expect(artistLine(sampleRecord)).toBe(
        '**Artist:** Vincent van Gogh (Dutch, Zundert 1853–1890 Auvers-sur-Oise) | **Artist role:** Artist',
      );
    });

    it('trims the whitespace the Met leaves around a prefix or suffix', () => {
      expect(artistLine({ ...styleOf, artistPrefix: 'Style of ' })).toBe(
        '**Artist:** Style of Rembrandt (Dutch, ca. 1655) | **Artist role:** Artist',
      );
      expect(artistLine({ ...commaSuffix, artistSuffix: ' , Paris ' })).toBe(
        '**Artist:** Published by Thielman Kerver, Paris | **Artist role:** Publisher',
      );
    });

    it('renders a suffix alone when the record names no one', () => {
      expect(artistLine({ ...sparseRecord, artistSuffix: 'Chinese, 13th century' })).toBe(
        '**Artist:** Chinese, 13th century | **Artist role:** —',
      );
    });

    it('escapes a qualifier, suffix, and role like the name', () => {
      expect(
        artistLine({
          ...styleOf,
          artistPrefix: '*Attributed to*',
          artistDisplayName: 'Unknown_Maker',
          artistSuffix: '[?]',
          artistRole: '<Artist>',
        }),
      ).toBe(
        '**Artist:** \\*Attributed to\\* Unknown_Maker \\[?\\] (Dutch, ca. 1655) | **Artist role:** \\<Artist>',
      );
    });

    it('carries the three fields as sent on structuredContent, through output validation', async () => {
      mockRecords([styleOf, patron]);
      const called = await runToolContract(metGetObject, { objectIDs: [437403, 456947] });

      const { objects } = called.structuredContent as { objects: RecordOutput[] };
      expect(
        objects.map((o) => [o.artistPrefix, o.artistDisplayName, o.artistSuffix, o.artistRole]),
      ).toEqual([
        ['Style of', 'Rembrandt', '', 'Artist'],
        ['', 'Sultan Abdülhamid II', '(r. 1876–1909)', 'Patron'],
      ]);
      const text = contentText(called);
      expect(text).toContain(
        '**Artist:** Style of Rembrandt (Dutch, ca. 1655) | **Artist role:** Artist',
      );
      expect(text).toContain(
        '**Artist:** Sultan Abdülhamid II (r. 1876–1909) | **Artist role:** Patron',
      );
    });

    it('requires all three on the output schema', () => {
      const { artistPrefix: _prefix, ...withoutPrefix } = styleOf;
      expect(metGetObject.output.safeParse({ objects: [styleOf], failed: [] }).success).toBe(true);
      expect(metGetObject.output.safeParse({ objects: [withoutPrefix], failed: [] }).success).toBe(
        false,
      );
    });

    /**
     * The search's artistOrCulture match reads the lead attribution and the
     * culture field, not every constituent (#53): 742412 lists Rembrandt as its
     * Sitter and is not matched, while 240180 — no artist, culture "Greek,
     * Attic" — is the first match for q "Attic".
     */
    it('points artistDisplayName, and no constituent field, at the artistOrCulture search match', () => {
      const record = metGetObject.output.shape.objects.element.shape;
      const constituent = record.constituents.unwrap().element.shape;

      expect(record.artistDisplayName.description).toContain(
        'met_search_collections with matchField "artistOrCulture"',
      );
      expect(record.artistDisplayName.description).toContain(
        'reads the lead attribution and the culture field',
      );
      expect(constituent.name.description).not.toContain('artistOrCulture');
      expect(constituent.constituentID.description).not.toContain('cross-referencing');
    });
  });

  /**
   * met_search_collections' medium matches an object-type grouping that neither
   * field tracks (#61): 11069 matches "Watercolors" with objectName "Drawing" and
   * classification "Drawings", and 11004 matches "Paintings" with classification "".
   */
  it('keeps objectName and classification apart from the medium filter (#61)', () => {
    const { objectName, classification } = metGetObject.output.shape.objects.element.shape;
    expect(objectName.description).not.toContain('classification');
    expect(objectName.description).toContain('a "Watercolors" match can be a "Drawing"');
    expect(classification.description).toContain('empty on some records');
    expect(classification.description).toContain(
      'Not what the medium filter of met_search_collections matches',
    );
  });

  describe('rights, metadata date, and accession year (#41)', () => {
    /** 437403's acquisition fields: the credit line's year (1959) is not accessionYear's (1960). */
    const timken = {
      ...sampleRecord,
      objectID: 437403,
      accessionNumber: '60.71.14',
      accessionYear: '1960',
      creditLine: 'Bequest of Lillian S. Timken, 1959',
      rightsAndReproduction: '',
      metadataDate: '2025-09-17T04:49:46.407Z',
    };
    /** 488978's: a copyrighted work carrying its rights holder. */
    const pollock = {
      ...sampleRecord,
      objectID: 488978,
      isPublicDomain: false,
      accessionNumber: '57.92',
      accessionYear: '1957',
      creditLine: 'George A. Hearn Fund, 1957',
      rightsAndReproduction:
        '© 2026 Pollock-Krasner Foundation / Artists Rights Society (ARS), New York',
      metadataDate: '2026-10-01T04:59:29.693Z',
    };

    it('renders the accession, credit, rights, and metadata-date lines in that order', () => {
      const lines = renderText(timken).split('\n');
      const start = lines.findIndex((line) => line.startsWith('**Accession:**'));
      expect(lines.slice(start, start + 4)).toEqual([
        '**Accession:** 60.71.14 | **Accession year:** 1960',
        '**Credit:** Bequest of Lillian S. Timken, 1959',
        '**Rights:** —',
        '**Metadata date:** 2025-09-17T04:49:46.407Z',
      ]);
    });

    it('renders the rights holder of a copyrighted work', () => {
      expect(lineOf(renderText(pollock), '**Rights:**')).toBe(
        '**Rights:** © 2026 Pollock-Krasner Foundation / Artists Rights Society (ARS), New York',
      );
    });

    it('renders a placeholder for each of the three on a record with none', () => {
      const text = renderText(sparseRecord);
      expect(lineOf(text, '**Accession:**')).toBe('**Accession:** — | **Accession year:** —');
      expect(lineOf(text, '**Rights:**')).toBe('**Rights:** —');
      expect(lineOf(text, '**Metadata date:**')).toBe('**Metadata date:** —');
    });

    it('renders a full-date accessionYear and any fraction length exactly as sent', () => {
      // 286850: a full-date accessionYear and a metadataDate with no fraction;
      // 512: a two-digit fraction.
      const text = renderText(
        {
          ...sampleRecord,
          objectID: 286850,
          accessionNumber: '2005.100.429',
          accessionYear: '2005-02-15',
          metadataDate: '2025-03-06T04:54:30Z',
        },
        { ...sampleRecord, objectID: 512, metadataDate: '2023-02-07T04:46:51.34Z' },
      );
      expect(text).toContain('**Accession:** 2005.100.429 | **Accession year:** 2005-02-15');
      expect(text).toContain('**Metadata date:** 2025-03-06T04:54:30Z');
      expect(text).toContain('**Metadata date:** 2023-02-07T04:46:51.34Z');
    });

    it('escapes rights text like the neighbouring prose', () => {
      expect(
        lineOf(
          renderText({ ...pollock, rightsAndReproduction: '© *Estate* of [X]' }),
          '**Rights:**',
        ),
      ).toBe('**Rights:** © \\*Estate\\* of \\[X\\]');
    });

    it('carries the three fields as sent on structuredContent, through output validation', async () => {
      mockRecords([timken, pollock]);
      const called = await runToolContract(metGetObject, { objectIDs: [437403, 488978] });

      const { objects } = called.structuredContent as { objects: RecordOutput[] };
      expect(
        objects.map((o) => [o.accessionYear, o.rightsAndReproduction, o.metadataDate]),
      ).toEqual([
        ['1960', '', '2025-09-17T04:49:46.407Z'],
        [
          '1957',
          '© 2026 Pollock-Krasner Foundation / Artists Rights Society (ARS), New York',
          '2026-10-01T04:59:29.693Z',
        ],
      ]);
      expect(contentText(called)).toContain(
        '**Rights:** © 2026 Pollock-Krasner Foundation / Artists Rights Society (ARS), New York',
      );
    });
  });

  describe('departmentId (#42)', () => {
    it('renders the resolved ID on the Department line', () => {
      expect(lineOf(renderText(sampleRecord), '**Department:**')).toBe(
        '**Department:** European Paintings | **departmentId:** 11 | **Object name:** Painting | **Classification:** Paintings',
      );
    });

    it('renders a placeholder when the department was not recognized', () => {
      expect(renderText(sparseRecord)).toContain('**departmentId:** —');
      expect(
        lineOf(
          renderText({ ...sampleRecord, department: 'Department of Unknowns', departmentId: null }),
          '**Department:**',
        ),
      ).toBe(
        '**Department:** Department of Unknowns | **departmentId:** — | **Object name:** Painting | **Classification:** Paintings',
      );
    });

    it('accepts an integer or null on the output schema, and nothing else', () => {
      const parses = (departmentId: unknown) =>
        metGetObject.output.safeParse({ objects: [{ ...sampleRecord, departmentId }], failed: [] })
          .success;
      const { departmentId: _id, ...withoutId } = sampleRecord;

      expect(parses(11)).toBe(true);
      expect(parses(null)).toBe(true);
      expect(parses(1.5)).toBe(false);
      expect(parses('11')).toBe(false);
      expect(metGetObject.output.safeParse({ objects: [withoutId], failed: [] }).success).toBe(
        false,
      );
    });

    it('carries the ID, or null, on both surfaces', async () => {
      mockRecords([sampleRecord, { ...sparseRecord, objectID: 2 }]);
      const called = await runToolContract(metGetObject, { objectIDs: [437980, 2] });

      const { objects } = called.structuredContent as { objects: RecordOutput[] };
      expect(objects.map((o) => o.departmentId)).toEqual([11, null]);
      const text = contentText(called);
      expect(text).toContain('**Department:** European Paintings | **departmentId:** 11 |');
      expect(text).toContain('**Department:** — | **departmentId:** — |');
    });
  });

  /**
   * `/v1.1/search` indexes IDs `/v1/objects/{id}` does not serve, so running the
   * search again hands back the same ID: a 404's guidance is to drop it.
   */
  describe('not-found guidance never sends the caller back to search', () => {
    it('tells an all_not_found caller to drop the IDs, on both surfaces', async () => {
      mockGetObject.mockResolvedValue(null);
      const called = await runToolContract(metGetObject, { objectIDs: [706047] });

      const { hint } = (
        called.structuredContent as { error: { data: { recovery: { hint: string } } } }
      ).error.data.recovery;
      expect(hint).toBe(
        'The search index can carry IDs the object endpoint no longer serves, so searching again returns the same IDs. Drop these IDs rather than re-checking them with met_search_collections.',
      );
      expect(contentText(called)).toContain(`Recovery: ${hint}`);
    });

    it('words a per-ID 404 in failed[] the same way', async () => {
      const { result } = await run([sampleRecord], [437980, 706047]);

      expect(result.failed).toEqual([
        {
          objectID: 706047,
          error:
            'Object 706047 not found in the Met collection — the object endpoint does not serve it, though the search index can still list it. Drop this ID rather than searching for it again.',
        },
      ]);
    });

    it('does not tell an all_failed caller to verify an ID through search', async () => {
      mockGetObject.mockRejectedValue(new Error('network error'));
      const called = await runToolContract(metGetObject, { objectIDs: [999999] });

      const { reason, recovery } = (
        called.structuredContent as {
          error: { data: { reason: string; recovery: { hint: string } } };
        }
      ).error.data;
      expect(reason).toBe('all_failed');
      expect(recovery.hint).toBe(
        'Retry after a brief delay. If one ID keeps failing across retries, drop it from the batch.',
      );
    });
  });

  /**
   * Every record fetched among the first 20 distinct IDs comes back whole. The
   * 20-ID cap is what bounds the response; nothing withholds a record that was
   * already fetched.
   */
  describe('every fetched record is returned (#56)', () => {
    /**
     * The normalized size of each record on the page met_search_collections
     * returns for `{ q: "Group of Stereograph Views", matchField: "title",
     * departmentId: 19 }` (2026-11-04), in request order — 66,518 bytes together.
     */
    const stereographPage: [objectID: number, bytes: number][] = [
      [288117, 2_644],
      [288118, 6_980],
      [288134, 3_075],
      [288137, 2_826],
      [288139, 3_533],
      [288152, 3_168],
      [288269, 2_595],
      [288294, 1_999],
      [288296, 4_016],
      [288302, 4_138],
      [288308, 2_735],
      [288325, 3_655],
      [288151, 5_515],
      [288143, 3_636],
      [288146, 2_649],
      [288226, 2_494],
      [288243, 2_376],
      [288248, 2_468],
      [288249, 2_602],
      [288264, 3_414],
    ];

    it('returns the 20-record stereograph page whole and in request order, with no deferred key or notice on either surface', async () => {
      const ids = stereographPage.map(([objectID]) => objectID);
      const byId = new Map(
        stereographPage.map(([objectID, bytes]) => [objectID, sizedRecord(objectID, bytes)]),
      );
      // The first ID resolves last, so request order is the handler's doing:
      // a synchronous mock would resolve in input order whatever it assembled.
      mockGetObject.mockImplementation(
        (objectID: number) =>
          new Promise((resolve) =>
            setTimeout(() => resolve(byId.get(objectID)), (ids.length - ids.indexOf(objectID)) * 5),
          ),
      );
      const called = await runToolContract(metGetObject, { objectIDs: ids });

      const structured = called.structuredContent as { objects: RecordOutput[] };
      expect(Object.keys(structured)).toEqual(['objects', 'failed']);
      expect(structured.objects.map((o) => o.objectID)).toEqual(ids);
      // Whole records: each arrives at the size it was fetched at.
      expect(structured.objects.map((o) => utf8Bytes(o))).toEqual(
        stereographPage.map(([, bytes]) => bytes),
      );

      // content[] is the record text alone — no notice trailer, no deferred section.
      expect(called.content).toHaveLength(1);
      const text = contentText(called);
      expect(text).not.toContain('Deferred');
      expect([...text.matchAll(/— Object (\d+)$/gm)].map((m) => Number(m[1]))).toEqual(ids);
    });

    it('returns two 50,000-byte records whole', async () => {
      const { result, enrichment } = await run([sizedRecord(1, 50_000), sizedRecord(2, 50_000)]);

      expect(result).not.toHaveProperty('deferred');
      expect(enrichment.notice).toBeUndefined();
      const { objects } = metGetObject.output.parse(result);
      expect(objects.map((o) => o.objectID)).toEqual([1, 2]);
      expect(objects.map((o) => utf8Bytes(o))).toEqual([50_000, 50_000]);
    });

    it('returns a record larger than 60,000 bytes along with the records after it', async () => {
      const { result } = await run([sizedRecord(1, 80_000), sizedRecord(2, 5_000)]);

      expect(result.objects.map((o) => o.objectID)).toEqual([1, 2]);
      expect(result).not.toHaveProperty('deferred');
    });

    it('partitions every distinct requested ID across objects, failed, and remainingIDs exactly once', async () => {
      // Four-digit IDs: a single-digit fixture makes the union comparison below
      // pass under a lexicographic sort, which would not hold for real input.
      // 1003 and 1010 are unmocked 404s inside the first 20; 1001 and 1002 are
      // heavy enough to total well past 60,000 bytes; 1005 repeats; 1021 and
      // 1022 sit past the cap.
      const requested = [...ids(1001, 22), 1005];
      const { result } = await run(
        [
          sizedRecord(1001, 30_000),
          sizedRecord(1002, 40_000),
          ...ids(1004, 6).map((id) => sizedRecord(id, 5_000)),
          ...ids(1011, 12).map((id) => sizedRecord(id, 5_000)),
        ],
        requested,
      );

      const returned = result.objects.map((o) => o.objectID);
      const failed = result.failed.map((f) => f.objectID);
      const remaining = result.remainingIDs ?? [];

      expect(returned).toEqual(ids(1001, 20).filter((id) => id !== 1003 && id !== 1010));
      expect(failed).toEqual([1003, 1010]);
      expect(remaining).toEqual([1021, 1022]);

      const union = [...returned, ...failed, ...remaining];
      expect([...union].sort(byNumber)).toEqual([...new Set(requested)].sort(byNumber));
      // Exactly once, not merely all-present: a duplicated ID would still satisfy
      // a membership check while breaking the partition.
      expect(new Set(union).size).toBe(union.length);
    });

    it('declares no deferred field on the output schema tools/list advertises', () => {
      expect(Object.keys(z.toJSONSchema(metGetObject.output).properties ?? {})).toEqual([
        'objects',
        'failed',
        'remainingIDs',
        'images',
      ]);
      // tools/list advertises the output schema merged with the enrichment fields.
      expect(Object.keys(metGetObject.enrichment ?? {})).toEqual(['notice']);
    });
  });

  describe('duplicate object IDs', () => {
    it('fetches and returns a repeated ID once', async () => {
      const { result } = await run([sizedRecord(437980, 5_000)], [437980, 437980]);

      expect(result.objects.map((o) => o.objectID)).toEqual([437980]);
      expect(result.failed).toEqual([]);
      expect(mockGetObject).toHaveBeenCalledTimes(1);
    });

    it('never lists a repeated ID in both objects[] and failed[]', async () => {
      // Fetched twice, a repeat whose second request fails would land in both
      // arrays, breaking the objects/failed/remainingIDs partition.
      mockGetObject
        .mockResolvedValueOnce(sizedRecord(437980, 50_000))
        .mockRejectedValue(new Error('network error'));
      const ctx = createMockContext({ errors: metGetObject.errors });
      const result = await metGetObject.handler(
        metGetObject.input.parse({ objectIDs: [437980, 437980] }),
        ctx,
      );

      expect(result.objects.map((o) => o.objectID)).toEqual([437980]);
      expect(result.failed).toEqual([]);
    });

    it('fetches a heavy repeated ID once beside a distinct record', async () => {
      const { result } = await run(
        [sizedRecord(437980, 50_000), sizedRecord(548211, 5_000)],
        [437980, 437980, 548211],
      );

      expect(result.objects.map((o) => o.objectID)).toEqual([437980, 548211]);
      expect(mockGetObject).toHaveBeenCalledTimes(2);
    });

    it('collapses an all-duplicate call to one fetch and one record', async () => {
      const { result } = await run([sizedRecord(437980, 5_000)], [437980, 437980, 437980]);

      expect(result.objects.map((o) => o.objectID)).toEqual([437980]);
      expect(mockGetObject).toHaveBeenCalledTimes(1);
    });

    it('reports a repeated ID that fails upstream once in failed[]', async () => {
      // 11207 is not mocked, so the service mock resolves it as a 404.
      const { result } = await run([sizedRecord(437980, 5_000)], [437980, 11207, 11207]);

      expect(result.objects.map((o) => o.objectID)).toEqual([437980]);
      expect(result.failed.map((f) => f.objectID)).toEqual([11207]);
    });

    it('counts unique IDs, not repeats, when every fetch fails', async () => {
      mockRecords([]);
      const ctx = createMockContext({ errors: metGetObject.errors });

      await expect(
        metGetObject.handler(metGetObject.input.parse({ objectIDs: [11207, 11207] }), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'all_not_found' },
        message: 'Object 11207 was not found.',
      });
    });

    it('keeps a repeated ID at its first requested position', async () => {
      const { result } = await run(
        [sizedRecord(437980, 5_000), sizedRecord(548211, 5_000), sizedRecord(544683, 5_000)],
        [544683, 437980, 548211, 437980],
      );

      expect(result.objects.map((o) => o.objectID)).toEqual([544683, 437980, 548211]);
    });

    it('leaves a duplicate-free call untouched', async () => {
      const { result, enrichment } = await run([
        sizedRecord(437980, 5_000),
        sizedRecord(548211, 5_000),
      ]);

      expect(result.objects.map((o) => o.objectID)).toEqual([437980, 548211]);
      expect(result.failed).toEqual([]);
      expect(Object.keys(result)).toEqual(['objects', 'failed']);
      expect(enrichment.notice).toBeUndefined();
      expect(mockGetObject).toHaveBeenCalledTimes(2);
    });

    it('renders a repeated ID once on both client surfaces', async () => {
      mockRecords([sizedRecord(437980, 5_000)]);
      const called = await runToolContract(metGetObject, { objectIDs: [437980, 437980] });

      const structured = called.structuredContent as { objects: { objectID: number }[] };
      const text = called.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

      expect(structured.objects.map((o) => o.objectID)).toEqual([437980]);
      expect(Object.keys(structured)).toEqual(['objects', 'failed']);
      expect(text.match(/— Object 437980/g)).toHaveLength(1);
    });
  });

  describe('IDs past the per-call cap (#50)', () => {
    /** A sparse record for each ID. */
    const sparseRecords = (list: number[]) =>
      list.map((objectID) => ({ ...sparseRecord, objectID }));
    /** The IDs the service was asked for, in call order. */
    const fetchedIDs = () => mockGetObject.mock.calls.map((c) => c[0] as number);
    const overCapNotice =
      'Requested the first 20 of 25 distinct object IDs, the per-call cap; the other 5 are in remainingIDs and were not requested. Re-call met_get_object with them.';

    type Structured = {
      objects: { objectID: number }[];
      failed: { objectID: number }[];
      remainingIDs?: number[];
      notice?: string;
    };

    it('fetches the first 20 of 25 distinct IDs and returns the other 5 in remainingIDs, on both surfaces', async () => {
      const requested = ids(1001, 25);
      mockRecords(sparseRecords(requested));

      const called = await runToolContract(metGetObject, { objectIDs: requested });

      expect(called.isError).toBeFalsy();
      expect(fetchedIDs().sort(byNumber)).toEqual(requested.slice(0, 20));
      const structured = called.structuredContent as Structured;
      expect(structured.objects.map((o) => o.objectID)).toEqual(requested.slice(0, 20));
      expect(structured.failed).toEqual([]);
      expect(Object.keys(structured)).toEqual(['objects', 'failed', 'remainingIDs', 'notice']);
      expect(structured.remainingIDs).toEqual([1021, 1022, 1023, 1024, 1025]);
      expect(structured.notice).toBe(overCapNotice);

      const text = contentText(called);
      expect(text).toContain(
        '## Over the per-call cap — not requested\n1021, 1022, 1023, 1024, 1025',
      );
      expect(text).toContain(overCapNotice);
    });

    it('collapses 21 copies of one ID to one fetch, with no remainingIDs and no notice', async () => {
      mockRecords(sparseRecords([437980]));

      const called = await runToolContract(metGetObject, {
        objectIDs: Array.from({ length: 21 }, () => 437980),
      });

      expect(called.isError).toBeFalsy();
      expect(mockGetObject).toHaveBeenCalledTimes(1);
      const structured = called.structuredContent as Structured;
      expect(structured.objects.map((o) => o.objectID)).toEqual([437980]);
      expect(structured.remainingIDs).toBeUndefined();
      expect(structured.notice).toBeUndefined();
      expect(contentText(called)).not.toContain('Over the per-call cap');
    });

    it('fetches all 20 distinct IDs of a 21-entry list, with no remainingIDs and no notice', async () => {
      const distinct = ids(1001, 20);
      mockRecords(sparseRecords(distinct));

      const { result, enrichment } = await run(sparseRecords(distinct), [...distinct, 1007]);

      expect(fetchedIDs().sort(byNumber)).toEqual(distinct);
      expect(result.objects.map((o) => o.objectID)).toEqual(distinct);
      expect(result.remainingIDs).toBeUndefined();
      expect(enrichment.notice).toBeUndefined();
    });

    it('cuts after de-duplication: repeats past position 20 never land in remainingIDs, which keep request order', async () => {
      const first = ids(1001, 20);
      const requested = [...first, 1005, 2002, 2001, 2002, 1020, 2003];
      const { result, enrichment } = await run(
        sparseRecords([...first, 2001, 2002, 2003]),
        requested,
      );

      expect(result.objects.map((o) => o.objectID)).toEqual(first);
      expect(result.remainingIDs).toEqual([2002, 2001, 2003]);
      expect(fetchedIDs()).not.toContain(2001);
      expect(enrichment.notice).toBe(
        'Requested the first 20 of 23 distinct object IDs, the per-call cap; the other 3 are in remainingIDs and were not requested. Re-call met_get_object with them.',
      );
    });

    it('words a single over-cap ID in the singular', async () => {
      const requested = ids(1001, 21);
      const { result, enrichment } = await run(sparseRecords(requested));

      expect(result.remainingIDs).toEqual([1021]);
      expect(enrichment.notice).toBe(
        'Requested the first 20 of 21 distinct object IDs, the per-call cap; the other 1 is in remainingIDs and was not requested. Re-call met_get_object with it.',
      );
    });

    it('makes the over-cap sentence the whole notice on a heavy batch, rendering no deferred section', async () => {
      // 20 × 5,000 bytes: 100,000 bytes of records, every one returned.
      const requested = ids(1, 22);
      mockRecords(requested.map((id) => sizedRecord(id, 5_000)));

      const called = await runToolContract(metGetObject, { objectIDs: requested });

      const structured = called.structuredContent as Structured;
      expect(structured.objects.map((o) => o.objectID)).toEqual(ids(1, 20));
      expect(structured.remainingIDs).toEqual([21, 22]);
      const notice =
        'Requested the first 20 of 22 distinct object IDs, the per-call cap; the other 2 are in remainingIDs and were not requested. Re-call met_get_object with them.';
      expect(structured.notice).toBe(notice);

      const text = contentText(called);
      expect(text).not.toContain('Deferred');
      expect(text).toContain('## Over the per-call cap — not requested\n21, 22');
      expect(text).toContain(notice);
    });

    it('gives over-cap IDs no images[] entry and keeps the image slots on the returned records', async () => {
      const requested = ids(1001, 22);
      mockRecords(sparseRecords(requested));
      const ctx = createMockContext({ errors: metGetObject.errors });

      const result = await metGetObject.handler(
        metGetObject.input.parse({ objectIDs: requested, includeImages: true }),
        ctx,
      );

      expect(result.images?.map((i) => i.objectID)).toEqual(requested.slice(0, 20));
      expect(result.remainingIDs).toEqual([1021, 1022]);
    });

    describe('a batch that throws', () => {
      const tail =
        'The other 5 of 25 distinct object IDs, past the per-call cap of 20, were not requested.';

      it('counts only the 20 requested IDs in all_not_found and names the 5 unrequested', async () => {
        mockRecords([]);
        const ctx = createMockContext({ errors: metGetObject.errors });

        await expect(
          metGetObject.handler(metGetObject.input.parse({ objectIDs: ids(1001, 25) }), ctx),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'all_not_found' },
          message: `All 20 requested object IDs not found. ${tail}`,
        });
        expect(mockGetObject).toHaveBeenCalledTimes(20);
      });

      it('names the unrequested count in all_failed too', async () => {
        mockGetObject.mockRejectedValue(new Error('network error'));
        const ctx = createMockContext({ errors: metGetObject.errors });

        await expect(
          metGetObject.handler(metGetObject.input.parse({ objectIDs: ids(1001, 25) }), ctx),
        ).rejects.toMatchObject({
          data: { reason: 'all_failed' },
          message: `All 20 object fetches failed. ${tail}`,
        });
      });

      it('names the unrequested count in retry_deadline_exceeded too', async () => {
        mockGetObject.mockRejectedValue(
          timeout('Budget spent.', { reason: 'retry_deadline_exceeded' }),
        );
        const ctx = createMockContext({ errors: metGetObject.errors });

        await expect(
          metGetObject.handler(metGetObject.input.parse({ objectIDs: ids(1001, 25) }), ctx),
        ).rejects.toMatchObject({
          data: { reason: 'retry_deadline_exceeded' },
          message: `All 20 object fetches ran out of the call's time budget. ${tail}`,
        });
      });

      it('words a single unrequested ID in the singular', async () => {
        mockRecords([]);
        const ctx = createMockContext({ errors: metGetObject.errors });

        await expect(
          metGetObject.handler(metGetObject.input.parse({ objectIDs: ids(1001, 21) }), ctx),
        ).rejects.toMatchObject({
          message:
            'All 20 requested object IDs not found. The other 1 of 21 distinct object IDs, past the per-call cap of 20, was not requested.',
        });
      });

      it('leaves a batch within the cap worded as before', async () => {
        mockRecords([]);
        const ctx = createMockContext({ errors: metGetObject.errors });

        await expect(
          metGetObject.handler(metGetObject.input.parse({ objectIDs: ids(1001, 20) }), ctx),
        ).rejects.toMatchObject({ message: 'All 20 requested object IDs not found.' });
      });
    });

    describe('the objectIDs schema', () => {
      it('accepts 500 entries and rejects 501', async () => {
        expect(metGetObject.input.safeParse({ objectIDs: ids(1, 500) }).success).toBe(true);

        const called = await runToolContract(metGetObject, { objectIDs: ids(1, 501) });
        expect(called.isError).toBe(true);
        expect((called.structuredContent as { error: { code: number } }).error.code).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
        expect(mockGetObject).not.toHaveBeenCalled();
      });

      it.each([[[]], [[0]], [[-1]], [[1.5]], [['abc']]])(
        'still rejects objectIDs %j before any fetch',
        async (objectIDs) => {
          const called = await runToolContract(metGetObject, { objectIDs } as unknown as z.input<
            typeof metGetObject.input
          >);
          expect(called.isError).toBe(true);
          expect((called.structuredContent as { error: { code: number } }).error.code).toBe(
            JsonRpcErrorCode.InvalidParams,
          );
          expect(mockGetObject).not.toHaveBeenCalled();
        },
      );

      it('states the 20-ID cut, the 500 ceiling, and remainingIDs in the descriptions', () => {
        const shape = metGetObject.input.shape;
        expect(shape.objectIDs.description).toContain('500');
        expect(shape.objectIDs.description).toContain('remainingIDs');
        expect(metGetObject.description).toContain('remainingIDs');
        expect(metGetObject.output.shape.remainingIDs.description).toContain('not requested');
      });
    });

    it('format renders no over-cap section when the field is absent', () => {
      expect(renderText(sampleRecord)).not.toContain('Over the per-call cap');
    });
  });

  describe('geography and measurements (#16)', () => {
    /** 548211's shape after normalization — seven findspot fields, three axes. */
    const geographyRichRecord = {
      ...sparseRecord,
      objectID: 548211,
      title: 'Sarcophagus of Harkhebit',
      country: 'Egypt',
      region: 'Memphite Region',
      geography: {
        geographyType: 'From',
        city: '',
        state: '',
        county: '',
        subregion: 'Saqqara',
        locale: 'Late Period cemetery, Tomb of Harkhebit',
        locus: 'burial chamber',
        excavation: 'Egyptian Antiquities Service excavations, 1902',
        river: '',
      },
      measurements: [
        {
          elementName: 'Overall',
          elementDescription: '',
          elementMeasurements: { Height: 256.5405, Thickness: 132.0803, Width: 127.0003 },
        },
      ],
    };

    /** 544683's shape — sibling elements carrying different axis keys. */
    const multiMeasurementRecord = {
      ...sparseRecord,
      objectID: 544683,
      measurements: [
        {
          elementName: 'Other',
          elementDescription: 'Depth nxt to boy',
          elementMeasurements: { Depth: 4.8 },
        },
        {
          elementName: 'Other',
          elementDescription: 'Depth nxt to man',
          elementMeasurements: { Depth: 5.7 },
        },
        {
          elementName: 'Overall',
          elementDescription: '',
          elementMeasurements: { Height: 17, Width: 12.5 },
        },
      ],
    };

    const render = (record: typeof sparseRecord) =>
      (metGetObject.format!({ objects: [record], failed: [] })[0] as { text: string }).text;

    it('renders populated findspot fields on the existing Geography line', () => {
      const text = render(geographyRichRecord);

      expect(text).toContain(
        '**Geography:** Egypt, Memphite Region (Type: From; Subregion: Saqqara; Locale: Late Period cemetery, Tomb of Harkhebit; Locus: burial chamber; Excavation: Egyptian Antiquities Service excavations, 1902)',
      );
      // Empty findspot fields are omitted, not dashed — nine placeholders would
      // bury the two fields that are usually populated.
      expect(text).not.toContain('City:');
      expect(text).not.toContain('River:');
    });

    it('leaves the Geography line exactly as it was when no findspot is recorded', () => {
      // sampleRecord has an all-empty geography block, so its line must not gain
      // a parenthetical.
      const text = (
        metGetObject.format!({ objects: [sampleRecord], failed: [] })[0] as { text: string }
      ).text;
      expect(text).toContain('**Geography:** —\n');
    });

    it('keeps numeric measurements and an unmeasured part through output validation', async () => {
      mockGetObject.mockResolvedValue({
        ...sparseRecord,
        objectID: 23205,
        measurements: [
          {
            elementName: 'Overall',
            elementDescription: 'Backplate',
            elementMeasurements: { Depth: 18.415037, Weight: 1.121, Width: 0 },
          },
          {
            elementName: 'Mount',
            elementDescription: '',
            elementMeasurements: {},
          },
        ],
      });

      const called = await runToolContract(metGetObject, { objectIDs: [23205] });
      expect(called.structuredContent).toMatchObject({
        objects: [
          {
            measurements: [
              { elementMeasurements: { Depth: 18.415037, Weight: 1.121, Width: 0 } },
              { elementMeasurements: {} },
            ],
          },
        ],
      });
      expect(contentText(called)).toContain(
        '**Measurements:** Overall (Backplate): Depth 18.415037 cm, Weight 1.121 kg, Width 0 cm; Mount\n',
      );
    });

    it('labels spatial axes and zero weight without inferring units from a partial name', () => {
      const text = render({
        ...sparseRecord,
        measurements: [
          {
            elementName: 'Diameter',
            elementDescription: '',
            elementMeasurements: { Diameter: 7.47, Rim: 4.33, Circumference: 23.5, Radius: 3.735 },
          },
          {
            elementName: 'Other',
            elementDescription: '',
            elementMeasurements: { Length: 2, Weight: 0, WeightClass: 1, constructor: 5 },
          },
        ],
      });
      expect(text).toContain(
        '**Measurements:** Diameter: Diameter 7.47 cm, Rim 4.33 cm, Circumference 23.5 cm, Radius 3.735 cm; Other: Length 2 cm, Weight 0 kg, WeightClass 1 (unit unknown), constructor 5 (unit unknown)\n',
      );
    });

    it('renders every measurement element with its own axis keys', () => {
      const text = render(multiMeasurementRecord);

      expect(text).toContain(
        '**Measurements:** Other (Depth nxt to boy): Depth 4.8 cm; Other (Depth nxt to man): Depth 5.7 cm; Overall: Height 17 cm, Width 12.5 cm',
      );
    });

    it('renders a multi-axis element without inventing axes it does not carry', () => {
      const text = render(geographyRichRecord);

      expect(text).toContain(
        '**Measurements:** Overall: Height 256.5405 cm, Thickness 132.0803 cm, Width 127.0003 cm',
      );
      expect(text).not.toContain('Depth');
      expect(text).not.toContain('Length');
    });

    it('renders a placeholder when measurements is null, like the other nullable arrays', () => {
      expect(render(sparseRecord)).toContain('**Measurements:** —');
    });

    it('escapes upstream text in element names, descriptions, and axis keys', () => {
      // The axis keys are upstream map keys, not schema-fixed labels — they reach
      // content[] as text and are escaped on the same boundary as the values.
      const text = render({
        ...sparseRecord,
        measurements: [
          {
            elementName: '[Overall]',
            elementDescription: '*sight*',
            elementMeasurements: { Height_max: 12 },
          },
        ],
      });

      expect(text).toContain(
        '**Measurements:** \\[Overall\\] (\\*sight\\*): Height_max 12 (unit unknown)',
      );
    });
  });

  describe('format — unknown machine-readable date (#14)', () => {
    /** Object 61296's shape after normalization: no machine-readable range. */
    const nullDateRecord = {
      ...sparseRecord,
      objectID: 61296,
      title: 'Bodhisattvas of the Four Directions(?)',
      objectDate: 'date unknown',
      objectBeginDate: null,
      objectEndDate: null,
    };

    it('renders objectDate alone, never a fabricated or null range', () => {
      const blocks = metGetObject.format!({ objects: [nullDateRecord], failed: [] });
      const text = (blocks[0] as { text: string }).text;

      expect(text).toContain('**Date:** date unknown');
      expect(text).not.toContain('0–0');
      expect(text).not.toContain('null');
    });

    it('still renders the range for a genuine BCE record', () => {
      const blocks = metGetObject.format!({
        objects: [
          {
            ...sparseRecord,
            objectID: 547802,
            objectDate: 'completed by 10 CE',
            objectBeginDate: -10,
            objectEndDate: -10,
          },
        ],
        failed: [],
      });
      const text = (blocks[0] as { text: string }).text;

      expect(text).toContain('**Date:** completed by 10 CE (-10–-10)');
    });

    it('still renders the range for a genuine CE record', () => {
      const blocks = metGetObject.format!({ objects: [sampleRecord], failed: [] });
      const text = (blocks[0] as { text: string }).text;

      expect(text).toContain('**Date:** 1889 (1889–1889)');
    });
  });

  describe('format — artist dates with one or no bound (#29)', () => {
    const artistDatesLine = (artistBeginDate: string, artistEndDate: string) => {
      const text = (
        metGetObject.format!({
          objects: [{ ...sampleRecord, artistBeginDate, artistEndDate }],
          failed: [],
        })[0] as { text: string }
      ).text;
      return text.split('\n').find((line) => line.startsWith('**Artist dates:**'));
    };

    it('renders a genuine range with both bounds', () => {
      expect(artistDatesLine('1853', '1890')).toBe('**Artist dates:** 1853–1890');
    });

    it('renders a begin-only range open, with nothing after the dash', () => {
      expect(artistDatesLine('1837', '')).toBe('**Artist dates:** 1837–');
    });

    it('renders an end-only range open, with nothing before the dash', () => {
      expect(artistDatesLine('', '1890')).toBe('**Artist dates:** –1890');
    });

    it('renders a single placeholder when both bounds are empty', () => {
      expect(artistDatesLine('', '')).toBe('**Artist dates:** —');
    });

    it('still escapes a bound rendered on its own', () => {
      expect(artistDatesLine('[1837]', '')).toBe('**Artist dates:** \\[1837\\]–');
      expect(artistDatesLine('', '1890*')).toBe('**Artist dates:** –1890\\*');
    });
  });

  describe('format — Markdown escaping of upstream text (#18)', () => {
    /**
     * Object 288322's real title shape (cataloger-supplied titles are bracketed),
     * plus tags[] and constituents[] whose items differ from one another: the
     * first of each carries metacharacters and no URLs, the second is plain text
     * with both URLs populated. A uniform array would let a per-item bug through.
     */
    const metacharacterRecord = {
      ...sampleRecord,
      objectID: 288322,
      title: '[Group of 122 Stereograph Views]',
      creditLine: 'Gilman Collection *Purchase* <2005>',
      dimensions: 'Overall\r\n# Mount: 5 x 7 in. (12.7 x 17.8 cm)',
      artistDisplayName: 'Unknown_Photographer',
      tags: [
        { term: '[Stereographs]', AAT_URL: '', Wikidata_URL: '' },
        {
          term: 'Men',
          AAT_URL: 'http://vocab.getty.edu/page/aat/300025928',
          Wikidata_URL: 'https://www.wikidata.org/wiki/Q8441',
        },
      ],
      constituents: [
        {
          constituentID: 1,
          role: '*Photographer*',
          name: '[Unknown]',
          constituentULAN_URL: '',
          constituentWikidata_URL: '',
          gender: '_female_',
        },
        {
          constituentID: 161947,
          role: 'Artist',
          name: 'Vincent van Gogh',
          constituentULAN_URL: 'http://vocab.getty.edu/page/ulan/500115588',
          constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q5582',
          gender: '',
        },
      ],
    };

    const renderedText = () =>
      (metGetObject.format!({ objects: [metacharacterRecord], failed: [] })[0] as { text: string })
        .text;

    it('escapes a bracketed title so it cannot form a link label in the heading', () => {
      const text = renderedText();
      expect(text).toContain('## \\[Group of 122 Stereograph Views\\] — Object 288322');
      expect(text).not.toContain('## [Group of 122 Stereograph Views]');
    });

    it('escapes emphasis in prose fields; HTML-shaped and intraword text reads back as typed', () => {
      const text = renderedText();
      const read = readMarkdownText(text);
      expect(text).toContain('Gilman Collection \\*Purchase\\* <2005>');
      expect(read).toContain('Credit: Gilman Collection *Purchase* <2005>');
      expect(read).toContain('Artist: Unknown_Photographer (Dutch');
    });

    it('keeps a dimensions line break as a hard break, the next line’s heading marker escaped', () => {
      const text = renderedText();
      expect(text).toContain(
        '**Dimensions:** Overall&#13;\\\n\\# Mount: 5 x 7 in. (12.7 x 17.8 cm)\n**Culture:** —',
      );
      expect(readMarkdownText(text)).toContain(
        'Dimensions: Overall\r\n# Mount: 5 x 7 in. (12.7 x 17.8 cm) Culture: —',
      );
    });

    it('leaves parentheses and periods in a dimensions value unescaped', () => {
      expect(renderedText()).toContain('(12.7 x 17.8 cm)');
    });

    it('escapes each tags[] item independently, URLs untouched', () => {
      const text = renderedText();
      expect(text).toContain('\\[Stereographs\\]');
      expect(text).not.toContain(' [Stereographs]');
      // The sibling item's link wrapper and destination survive verbatim.
      expect(text).toContain('Men [AAT](<http://vocab.getty.edu/page/aat/300025928>)');
      expect(text).toContain('[WD](<https://www.wikidata.org/wiki/Q8441>)');
    });

    it('escapes each constituents[] item independently, URLs untouched', () => {
      const text = renderedText();
      expect(text).toContain('constituentID:1 \\[Unknown\\] (\\*Photographer\\*, \\_female\\_)');
      expect(text).toContain('[ULAN](<http://vocab.getty.edu/page/ulan/500115588>)');
    });

    it('leaves the server-written heading and bold labels unescaped', () => {
      const text = renderedText();
      expect(text).not.toContain('\\*\\*');
      expect(text).not.toContain('\\#\\#');
      expect(text).toContain('**Credit:**');
    });

    it('renders escaped text while the record itself stays raw', () => {
      // format() must not mutate its input — structuredContent is the same object.
      renderedText();
      expect(metacharacterRecord.title).toBe('[Group of 122 Stereograph Views]');
      expect(renderedText()).toContain(escapeMarkdownInline('[Group of 122 Stereograph Views]'));
    });
  });

  /**
   * `dimensions` holds one line per measured part, CRLF-separated as the Met
   * sends it (285835: `Image:` / `Mount:`; 742412: `Sheet:` / `Plate:` /
   * `Image:`). Each line break renders as a hard break (`\` + LF), which keeps
   * the value inside the record's paragraph and its later lines off a block start.
   */
  describe('format — multi-line dimensions keep their line breaks (#62)', () => {
    const twoLines =
      'Image: 7 5/16 × 9 1/4 in. (18.6 × 23.5 cm)\r\nMount: 10 5/8 × 13 5/8 in. (27 × 34.6 cm)';
    const threeLines =
      'Sheet: 10 11/16 × 7 5/16 in. (27.2 × 18.6 cm)\r\nPlate: 8 1/4 × 6 9/16 in. (21 × 16.6 cm)\r\nImage: 6 9/16 × 5 7/16 in. (16.7 × 13.8 cm)';
    const renderDimensions = (dimensions: string) => renderText({ ...sampleRecord, dimensions });

    it.each([
      [
        "285835's two lines",
        twoLines,
        '**Dimensions:** Image: 7 5/16 × 9 1/4 in. (18.6 × 23.5 cm)&#13;\\\nMount: 10 5/8 × 13 5/8 in. (27 × 34.6 cm)',
      ],
      [
        "742412's three lines",
        threeLines,
        '**Dimensions:** Sheet: 10 11/16 × 7 5/16 in. (27.2 × 18.6 cm)&#13;\\\nPlate: 8 1/4 × 6 9/16 in. (21 × 16.6 cm)&#13;\\\nImage: 6 9/16 × 5 7/16 in. (16.7 × 13.8 cm)',
      ],
      ['a single line', '28 7/8 × 36 3/4 in.', '**Dimensions:** 28 7/8 × 36 3/4 in.'],
      ['an empty value', '', '**Dimensions:** —'],
    ])('renders %s, then the Culture line', (_label, dimensions, rendered) => {
      expect(renderDimensions(dimensions)).toContain(
        `\n**Medium:** Oil on canvas\n${rendered}\n**Culture:** —\n`,
      );
    });

    it.each([
      ["285835's two lines", twoLines],
      ["742412's three lines", threeLines],
      ['a value ending in a line break', 'Overall: 5 in.\r\n'],
      ['a bare LF and a bare CR', 'Image: 5 in.\nSheet: 6 in.\rMount: 7 in.'],
    ])('reads %s back with its line breaks, inside the record paragraph', (_label, dimensions) => {
      const text = renderDimensions(dimensions);
      expect(readMarkdownText(text)).toContain(
        `Medium: Oil on canvas Dimensions: ${dimensions} Culture: —`,
      );
      expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
    });

    it.each([
      ['an ATX heading', '# x'],
      ['a block quote', '> x'],
      ['a bullet', '- x'],
      ['a plus bullet', '+ x'],
      ['an ordered item', '1. x'],
      ['a backtick fence', '```'],
      ['a tilde fence', '~~~'],
      ['a setext underline', '==='],
      ['a thematic break', '---'],
      ['an HTML block', '<div>'],
      ['a table delimiter row', '|---|---|'],
      ['an indented line', '    x'],
      ['a blank line', ''],
    ])('keeps %s on a later line as text inside the record paragraph', (_label, line) => {
      const dimensions = `Overall: 5 in.\r\n${line}\r\nMount: 7 in.`;
      const text = renderDimensions(dimensions);
      expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
      expect(readMarkdownText(text)).toContain(
        `Dimensions: Overall: 5 in.\r\n${line}\r\nMount: 7 in. Culture: —`,
      );
    });

    it('leaves structuredContent’s dimensions as the Met sent it', async () => {
      const record = { ...sampleRecord, dimensions: twoLines };
      const { result } = await run([record]);
      renderText(...result.objects);
      expect(result.objects[0]?.dimensions).toBe(twoLines);
    });
  });

  describe('format — multi-line catalog fields keep their line breaks (#73)', () => {
    /**
     * Characterization: single-line records keep the exact heading and `|`-joined
     * row layout untouched.
     */
    it('keeps single-line headings and joined rows byte-identical', () => {
      const text = renderText(sampleRecord);
      expect(lineOf(text, '## ')).toBe('## Wheat Field with Cypresses — Object 437980');
      expect(lineOf(text, '**Artist:**')).toBe(
        '**Artist:** Vincent van Gogh (Dutch, Zundert 1853–1890 Auvers-sur-Oise) | **Artist role:** Artist',
      );
      expect(lineOf(text, '**Department:**')).toBe(
        '**Department:** European Paintings | **departmentId:** 11 | **Object name:** Painting | **Classification:** Paintings',
      );
      expect(lineOf(text, '**Accession:**')).toBe(
        '**Accession:** 93.21 | **Accession year:** 1993',
      );
    });

    it.each([
      [
        '453253 medium',
        { objectID: 453253, medium: 'Hilt: Nephrite\r\nBlade: Watered steel' },
        '**Medium:** Hilt: Nephrite&#13;\\\nBlade: Watered steel',
        'Medium: Hilt: Nephrite\r\nBlade: Watered steel',
      ],
      [
        '17543 medium',
        {
          objectID: 17543,
          medium:
            'Front: Silk velvet, and silk appliquéd and embroidered with silk and wool\r\nBack: Silk damask',
        },
        '**Medium:** Front: Silk velvet, and silk appliquéd and embroidered with silk and wool&#13;\\\nBack: Silk damask',
        'Medium: Front: Silk velvet, and silk appliquéd and embroidered with silk and wool\r\nBack: Silk damask',
      ],
      [
        '337069 portfolio',
        { objectID: 337069, portfolio: 'Plate 8 and page 54 from Jazz;\r\nParis, Tèriade, 1947' },
        '**Portfolio:** Plate 8 and page 54 from Jazz;&#13;\\\nParis, Tèriade, 1947',
        'Portfolio: Plate 8 and page 54 from Jazz;\r\nParis, Tèriade, 1947',
      ],
      [
        '2020 creditLine',
        {
          objectID: 2020,
          creditLine:
            'Purchase, Emily Crane Chadbourne Bequest,\r\nGifts of Mrs. J. Amory Haskell and Mrs. Russell\r\nSage, by exchange, and The Sylmaris Collection,\r\nGift of George Coe Graves, by exchange, 1972',
        },
        '**Credit:** Purchase, Emily Crane Chadbourne Bequest,&#13;\\\nGifts of Mrs. J. Amory Haskell and Mrs. Russell&#13;\\\nSage, by exchange, and The Sylmaris Collection,&#13;\\\nGift of George Coe Graves, by exchange, 1972',
        'Credit: Purchase, Emily Crane Chadbourne Bequest,\r\nGifts of Mrs. J. Amory Haskell and Mrs. Russell\r\nSage, by exchange, and The Sylmaris Collection,\r\nGift of George Coe Graves, by exchange, 1972',
      ],
      [
        '651079 rightsAndReproduction',
        {
          objectID: 651079,
          rightsAndReproduction: '© Mark Bradford\r\nCourtesy the artist and Hauser & Wirth',
        },
        '**Rights:** © Mark Bradford&#13;\\\nCourtesy the artist and Hauser & Wirth',
        'Rights: © Mark Bradford\r\nCourtesy the artist and Hauser & Wirth',
      ],
    ])(
      'preserves real Met catalog line breaks for %s in content[] and CommonMark read-back',
      (_label, fields, expectedMarkdown, expectedReadBack) => {
        const text = renderText({ ...sampleRecord, ...fields });
        expect(text).toContain(expectedMarkdown);
        expect(readMarkdownText(text)).toContain(expectedReadBack);
        expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
      },
    );

    it.each([
      [
        'CRLF with heading marker',
        'First line\r\n# Second line',
        'First line&#13;\\\n\\# Second line',
      ],
      ['bare LF', 'First line\nSecond line', 'First line\\\nSecond line'],
      ['bare CR', 'First line\rSecond line', 'First line&#13;Second line'],
      ['leading and trailing CRLF', '\r\nTitle\r\n', '&#13;\\\nTitle&#13;&#10;'],
      ['consecutive breaks', 'Part 1\r\n\r\nPart 2', 'Part 1&#13;\\\n&#13;\\\nPart 2'],
      ['trailing spaces before break', 'Line 1  \r\nLine 2  ', 'Line 1  &#13;\\\nLine 2 &#32;'],
      ['newline-only title', '\r\n', '&#13;&#10;'],
    ])(
      'promotes a multiline title (%s) under ## Object <id> with its own **Title:** line',
      (_label, title, rendered) => {
        const text = renderText({ ...sampleRecord, title });
        expect(text).toContain(`## Object 437980\n**Title:** ${rendered}\n**isPublicDomain:**`);
        expect(readMarkdownText(text)).toContain(`Object 437980\nTitle: ${title} isPublicDomain:`);
        expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
      },
    );

    it('promotes the Artist row when attribution, bio, or role is multiline, preserving edge line breaks in attribution parts', () => {
      const withMultilineAttribution = renderText({
        ...sampleRecord,
        artistPrefix: '  Attributed to\r\n  ',
        artistDisplayName: 'Vincent\r\n# van Gogh',
        artistSuffix: '  \r\n, Paris  ',
        artistDisplayBio: 'Dutch, 1853–1890',
        artistRole: 'Artist',
      });
      expect(withMultilineAttribution).toContain(
        '**Artist:** Attributed to&#13;\\\n&#32;Vincent&#13;\\\n\\# van Gogh &#13;\\\n, Paris\n**Artist bio:** Dutch, 1853–1890\n**Artist role:** Artist\n**Nationality:**',
      );
      expect(readMarkdownText(withMultilineAttribution)).toContain(
        'Artist: Attributed to\r\n Vincent\r\n# van Gogh \r\n, Paris Artist bio: Dutch, 1853–1890 Artist role: Artist Nationality:',
      );
      expect(blocksOf(withMultilineAttribution)).toEqual(['heading', 'paragraph', 'paragraph']);

      const withMultilineBio = renderText({
        ...sampleRecord,
        artistDisplayBio: 'Dutch\r\n> 1853–1890',
      });
      expect(withMultilineBio).toContain(
        '**Artist:** Vincent van Gogh\n**Artist bio:** Dutch&#13;\\\n\\> 1853–1890\n**Artist role:** Artist\n**Nationality:**',
      );
      expect(readMarkdownText(withMultilineBio)).toContain(
        'Artist: Vincent van Gogh Artist bio: Dutch\r\n> 1853–1890 Artist role: Artist',
      );

      const withMultilineRoleNoBio = renderText({
        ...sampleRecord,
        artistDisplayBio: '',
        artistRole: 'Artist\r\n- Maker',
      });
      expect(withMultilineRoleNoBio).toContain(
        '**Artist:** Vincent van Gogh\n**Artist role:** Artist&#13;\\\n\\- Maker\n**Nationality:**',
      );
      expect(withMultilineRoleNoBio).not.toContain('**Artist bio:**');
    });

    it('promotes the Department row when department, objectName, or classification is multiline', () => {
      // Real Met object 3580 objectName shape + trailing CRLF 3658 shape.
      const text = renderText({
        ...sampleRecord,
        objectName: 'Exterior Doorway from One West Broad Street,\r\nSavannah, Georgia',
      });
      expect(text).toContain(
        '**Department:** European Paintings\n**departmentId:** 11\n**Object name:** Exterior Doorway from One West Broad Street,&#13;\\\nSavannah, Georgia\n**Classification:** Paintings\n**Date:**',
      );
      expect(readMarkdownText(text)).toContain(
        'Department: European Paintings departmentId: 11 Object name: Exterior Doorway from One West Broad Street,\r\nSavannah, Georgia Classification: Paintings',
      );
      expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);

      const trailingCrLf = renderText({ ...sampleRecord, objectName: 'Fire Tongs\r\n' });
      expect(trailingCrLf).toContain(
        '**Department:** European Paintings\n**departmentId:** 11\n**Object name:** Fire Tongs&#13;&#10;\n**Classification:** Paintings\n**Date:**',
      );
      expect(readMarkdownText(trailingCrLf)).toContain(
        'Object name: Fire Tongs\r\n Classification: Paintings',
      );

      const multilineDeptAndClass = renderText({
        ...sampleRecord,
        department: 'Drawings\r\nand Prints',
        classification: 'Prints\r\n> Proof',
      });
      expect(multilineDeptAndClass).toContain(
        '**Department:** Drawings&#13;\\\nand Prints\n**departmentId:** 11\n**Object name:** Painting\n**Classification:** Prints&#13;\\\n\\> Proof\n**Date:**',
      );
      expect(readMarkdownText(multilineDeptAndClass)).toContain(
        'Department: Drawings\r\nand Prints departmentId: 11 Object name: Painting Classification: Prints\r\n> Proof',
      );
    });

    it('promotes the Accession row when accessionNumber or accessionYear is multiline', () => {
      const text = renderText({
        ...sampleRecord,
        accessionNumber: '1985.58a\r\n1985.58b',
        accessionYear: '1985',
      });
      expect(text).toContain(
        '**Accession:** 1985.58a&#13;\\\n1985.58b\n**Accession year:** 1985\n**Credit:**',
      );
      expect(readMarkdownText(text)).toContain(
        'Accession: 1985.58a\r\n1985.58b Accession year: 1985',
      );
      expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);

      const multilineYear = renderText({
        ...sampleRecord,
        accessionNumber: '1985.58',
        accessionYear: '1985\r\n1986',
      });
      expect(multilineYear).toContain(
        '**Accession:** 1985.58\n**Accession year:** 1985&#13;\\\n1986\n**Credit:**',
      );
      expect(readMarkdownText(multilineYear)).toContain(
        'Accession: 1985.58 Accession year: 1985\r\n1986',
      );
    });

    it('keeps raw multiline values intact on structuredContent while formatting content[]', async () => {
      const dagger = {
        ...sampleRecord,
        objectID: 453253,
        medium: 'Hilt: Nephrite\r\nBlade: Watered steel',
      };
      const { result } = await run([dagger]);
      const text = renderText(...result.objects);
      expect(result.objects[0]?.medium).toBe('Hilt: Nephrite\r\nBlade: Watered steel');
      expect(text).toContain('**Medium:** Hilt: Nephrite&#13;\\\nBlade: Watered steel');
    });

    it('preserves line breaks across date, portfolio edge cases, geography, measurements, tags, and constituents without breaking block structure', () => {
      const record = {
        ...sampleRecord,
        artistNationality: 'Dutch\r\n# French',
        artistBeginDate: '1853\r\n- born',
        artistEndDate: '1890\r\n> died',
        objectDate: 'late 19th \r\ncentury reprint of original edition of 1836',
        culture: 'South Indian\r\n',
        period: 'Edo period (1615–1868)\r\n',
        dynasty: 'Dynasty\r\n1. First',
        reign: 'Reign\r\n---',
        portfolio: '\r\nEdition of ca. 35',
        country: 'France\r- e',
        region: 'Europe\r\n# f',
        geography: { ...sampleRecord.geography, city: 'Paris\r\n# g', locale: 'Left\r\n> Bank' },
        measurements: [
          {
            elementName: 'Sheet\r\n- h',
            elementDescription: 'Note\r\n===',
            elementMeasurements: { 'Height\r\n# axis': 73.2 },
          },
        ],
        tags: [
          { term: 'Men\r\n> i', AAT_URL: '', Wikidata_URL: '' },
          { term: 'Women', AAT_URL: '', Wikidata_URL: '' },
        ],
        constituents: [
          {
            constituentID: 161947,
            role: 'Artist\r\n+ j',
            name: 'Vincent\r\n# van Gogh',
            constituentULAN_URL: '',
            constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q5582',
            gender: 'Male\r\n- k',
          },
        ],
      };
      const text = renderText(record);
      const read = readMarkdownText(text);

      expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
      expect(read).toContain('Nationality: Dutch\r\n# French');
      expect(read).toContain('Artist dates: 1853\r\n- born–1890\r\n> died');
      expect(read).toContain(
        'Date: late 19th \r\ncentury reprint of original edition of 1836 (1889–1889)',
      );
      expect(read).toContain('Culture: South Indian\r\n Period: Edo period (1615–1868)\r\n');
      expect(read).toContain('Dynasty: Dynasty\r\n1. First Reign: Reign\r\n---');
      expect(read).toContain('Portfolio: \r\nEdition of ca. 35');
      expect(read).toContain(
        'Geography: France\r- e, Europe\r\n# f (City: Paris\r\n# g; Locale: Left\r\n> Bank)',
      );
      expect(read).toContain(
        'Measurements: Sheet\r\n- h (Note\r\n===): Height\r\n# axis 73.2 (unit unknown)',
      );
      expect(read).toContain('Tags: Men\r\n> i, Women');
      expect(read).toContain(
        'Constituents: constituentID:161947 Vincent\r\n# van Gogh (Artist\r\n+ j, Male\r\n- k, WD)',
      );

      // Newline-only portfolio (real Met object 333866) stays non-empty rather than collapsing to '—'.
      const blankPortfolio = renderText({ ...sampleRecord, portfolio: '\r\n\r\n' });
      expect(blankPortfolio).toContain('**Portfolio:** &#13;\\\n&#13;&#10;\n**Geography:**');
      expect(readMarkdownText(blankPortfolio)).toContain('Portfolio: \r\n\r\n Geography:');
    });

    it('falls back to escapeMarkdownInline when a URL-shaped field contains a line break', () => {
      const multilineUrl = 'https://example.com/a\r\n# inject';
      const text = renderText({
        ...sampleRecord,
        objectURL: multilineUrl,
        additionalImages: [multilineUrl],
        tags: [{ term: 'Bulls', AAT_URL: multilineUrl, Wikidata_URL: '' }],
        constituents: [
          {
            constituentID: 1,
            role: 'Artist',
            name: 'Test',
            constituentULAN_URL: multilineUrl,
            constituentWikidata_URL: '',
            gender: '',
          },
        ],
      });

      expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
      expect(text).toContain('**URL:** https://example.com/a&#13;\\\n\\# inject');
      expect(text).toContain('**Additional images (1):** https://example.com/a&#13;\\\n\\# inject');
      expect(text).toContain('AAT: https://example.com/a&#13;\\\n\\# inject');
      expect(text).toContain('ULAN: https://example.com/a&#13;\\\n\\# inject');
      expect(text).not.toContain(`[AAT](${multilineUrl})`);
      expect(text).not.toContain(`[ULAN](${multilineUrl})`);
    });
  });

  describe('format — URL-shaped upstream fields are validated, not trusted (#18)', () => {
    /**
     * The nine URL-shaped fields are free catalog text that usually happens to
     * hold a URL, so this fixture carries every boundary across both rendering
     * positions — bare, and inside the server's own `[label](…)` wrapper. Each
     * array holds items that differ from one another, including one valid URL
     * and one hostile value in the same array, so a per-item bug cannot hide
     * behind a uniform fixture.
     *
     * Object 288322's constituent 92583 really does carry `(not assigned)`.
     */
    const urlFieldRecord = {
      ...sampleRecord,
      objectID: 288322,
      // A full link value in a bare position renders as a link today.
      objectURL: '[Met](https://evil.example)',
      primaryImage: 'https://images.metmuseum.org/full.jpg',
      primaryImageSmall: '',
      additionalImages: ['https://images.metmuseum.org/alt.jpg', '(not assigned)'],
      objectWikidata_URL: '[wd](https://evil.example)',
      tags: [
        {
          term: 'Stereographs',
          // Closes the server's own destination early and opens its own link.
          AAT_URL: 'a) [go](https://evil.example',
          Wikidata_URL: 'https://www.wikidata.org/wiki/Q8441',
        },
        { term: 'Men', AAT_URL: 'javascript:alert(1)', Wikidata_URL: '' },
      ],
      constituents: [
        {
          constituentID: 92583,
          role: 'Artist',
          name: 'Truman Ward Ingersoll',
          constituentULAN_URL: '(not assigned)',
          constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q59238987',
          gender: '',
        },
        {
          constituentID: 169986,
          role: 'Artist',
          name: 'Unknown',
          constituentULAN_URL: 'http://vocab.getty.edu/page/ulan/500125274',
          constituentWikidata_URL: '',
          gender: '',
        },
      ],
    };

    const text = () =>
      (metGetObject.format!({ objects: [urlFieldRecord], failed: [] })[0] as { text: string }).text;

    it('renders a valid http/https value as a delimited link destination', () => {
      expect(text()).toContain('**Image (full):** <https://images.metmuseum.org/full.jpg>');
      expect(text()).toContain('[WD](<https://www.wikidata.org/wiki/Q8441>)');
      expect(text()).toContain('[ULAN](<http://vocab.getty.edu/page/ulan/500125274>)');
    });

    it('renders a non-URL value as visible text instead of a dead link', () => {
      // Object 288322's real ULAN value: `[ULAN]((not assigned))` is a dead link.
      expect(text()).toContain('ULAN: (not assigned)');
      expect(text()).not.toContain('[ULAN]((not assigned))');
      expect(text()).toContain('<https://images.metmuseum.org/alt.jpg>, (not assigned)');
    });

    it('renders an empty value as a placeholder, never an empty destination', () => {
      expect(text()).toContain('**Image (small):** —');
      expect(text()).not.toContain('[WD]()');
    });

    it('refuses a non-http scheme as a link destination', () => {
      expect(text()).toContain('AAT: javascript:alert(1)');
      expect(text()).not.toContain('[AAT](javascript:');
    });

    it('neutralizes a value crafted to break out of the link destination', () => {
      // Unescaped, this closes `[AAT](` early and opens an attacker link.
      expect(text()).not.toContain('[AAT](a) [go](https://evil.example)');
      expect(text()).toContain('AAT: a) \\[go\\](https://evil.example');
    });

    it('neutralizes a full link value rendered in a bare position', () => {
      expect(text()).toContain('**URL:** \\[Met\\](https://evil.example)');
      expect(text()).toContain('**Wikidata:** \\[wd\\](https://evil.example)');
    });

    it('keeps structuredContent byte-identical across all nine URL-shaped fields', async () => {
      const rawRecord: RecordOutput = {
        ...sampleRecord,
        objectID: 345205,
        objectURL: 'https://example.com/a) [go](https://evil.example',
        primaryImage: 'https://images.metmuseum.org/CRDImages/dp/original/DP(1).jpg',
        primaryImageSmall: 'https://example.com/a\t"injected"',
        additionalImages: [
          'https://example.com/[go](https://evil.example)',
          'https://example.com/<script>alert(1)</script>',
        ],
        objectWikidata_URL: 'https://example.com/a*b*c',
        tags: [
          {
            term: 'Venus',
            AAT_URL: 'https://example.com/a\\',
            Wikidata_URL: 'https://en.wikipedia.org/wiki/Venus_(mythology)',
          },
        ],
        constituents: [
          {
            constituentID: 78529,
            role: 'Author',
            name: 'Robert Williams Buchanan',
            constituentULAN_URL: '(not assigned)',
            constituentWikidata_URL: 'http:foo',
            gender: '',
          },
        ],
      };
      mockRecords([rawRecord]);
      const called = await runToolContract(metGetObject, { objectIDs: [345205] });
      const returned = (called.structuredContent as { objects: RecordOutput[] }).objects[0]!;

      expect(returned.objectURL).toBe(rawRecord.objectURL);
      expect(returned.primaryImage).toBe(rawRecord.primaryImage);
      expect(returned.primaryImageSmall).toBe(rawRecord.primaryImageSmall);
      expect(returned.additionalImages).toEqual(rawRecord.additionalImages);
      expect(returned.objectWikidata_URL).toBe(rawRecord.objectWikidata_URL);
      expect(returned.tags).toEqual(rawRecord.tags);
      expect(returned.constituents).toEqual(rawRecord.constituents);
    });
  });

  describe('format — URL delimiting and destination validation (#77)', () => {
    /** Flatten every inline child token produced by a CommonMark parse of `text`. */
    const inlineTokensOf = (text: string) =>
      commonmark
        .parse(text, {})
        .flatMap((token) => (token.type === 'inline' ? (token.children ?? []) : []));

    const DISALLOWED_INLINE_TYPES = new Set([
      'link_open',
      'image',
      'html_inline',
      'em_open',
      'code_inline',
    ]);

    it('renders valid labeled URLs via markdownLink with exact href, no title, and preserved &amp;', () => {
      const deepBalancedUrl = `https://example.com/${'('.repeat(40)}x${')'.repeat(40)}`;
      const entityQueryUrl = 'https://example.com/a?x=1&amp;y=2';
      const wikiUrl = 'https://en.wikipedia.org/wiki/Venus_(mythology)';
      const ulanUrl = 'http://vocab.getty.edu/page/ulan/500021656';

      const text = renderText({
        ...sparseRecord,
        objectID: 7701,
        tags: [
          { term: 'Venus', AAT_URL: entityQueryUrl, Wikidata_URL: wikiUrl },
          { term: 'Nested', AAT_URL: deepBalancedUrl, Wikidata_URL: '' },
        ],
        constituents: [
          {
            constituentID: 1,
            role: 'Author',
            name: 'Robert Williams Buchanan',
            constituentULAN_URL: '(not assigned)',
            constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q5589250',
            gender: '',
          },
          {
            constituentID: 2,
            role: 'Artist',
            name: 'Henry Inman',
            constituentULAN_URL: ulanUrl,
            constituentWikidata_URL: '',
            gender: '',
          },
        ],
      });

      expect(text).toContain('[AAT](<https://example.com/a?x=1\\&amp;y=2>)');
      expect(text).toContain(`[WD](<${wikiUrl}>)`);
      expect(text).toContain(`[AAT](<${deepBalancedUrl}>)`);
      expect(text).toContain(
        'constituentID:1 Robert Williams Buchanan (Author, [WD](<https://www.wikidata.org/wiki/Q5589250>), ULAN: (not assigned))',
      );
      expect(text).not.toContain('ULAN ((not assigned))');
      expect(text).toContain(`[ULAN](<${ulanUrl}>)`);

      const inline = inlineTokensOf(text);
      const links = inline.filter((t) => t.type === 'link_open');
      expect(links.map((t) => t.attrGet('href'))).toEqual([
        entityQueryUrl,
        wikiUrl,
        deepBalancedUrl,
        'https://www.wikidata.org/wiki/Q5589250',
        ulanUrl,
      ]);
      expect(links.every((t) => t.attrGet('title') === null)).toBe(true);
      expect(
        inline.filter((t) => t.type !== 'link_open' && DISALLOWED_INLINE_TYPES.has(t.type)),
      ).toEqual([]);
    });

    it('wraps valid bare URL fields as CommonMark autolinks, preventing inline markup injection', () => {
      const linkShape = 'https://example.com/[go](https://evil.example)';
      const imageShape = 'https://example.com/![x](https://evil.example/x.png)';
      const emphasisShape = 'https://example.com/a*b*c';
      const codeShape = 'https://example.com/a`b`c';
      const entityShape = 'https://example.com/a?x=1&amp;y=2';
      const parenImage = 'https://images.metmuseum.org/CRDImages/dp/original/DP(1).jpg';

      const text = renderText({
        ...sparseRecord,
        objectID: 7702,
        objectURL: linkShape,
        primaryImage: parenImage,
        primaryImageSmall: imageShape,
        additionalImages: [emphasisShape, codeShape],
        objectWikidata_URL: entityShape,
      });

      expect(lineOf(text, '**URL:**')).toBe(`**URL:** <${linkShape}>`);
      expect(lineOf(text, '**Image (full):**')).toBe(`**Image (full):** <${parenImage}>`);
      expect(lineOf(text, '**Image (small):**')).toBe(`**Image (small):** <${imageShape}>`);
      expect(lineOf(text, '**Additional images (2):**')).toBe(
        `**Additional images (2):** <${emphasisShape}>, <${codeShape}>`,
      );
      expect(lineOf(text, '**Wikidata:**')).toBe(`**Wikidata:** <${entityShape}>`);

      const inline = inlineTokensOf(text);
      const links = inline.filter((t) => t.type === 'link_open');
      expect(links).toHaveLength(6);
      expect(links.map((t) => t.attrGet('href'))).toEqual([
        'https://example.com/%5Bgo%5D(https://evil.example)',
        parenImage,
        'https://example.com/!%5Bx%5D(https://evil.example/x.png)',
        emphasisShape,
        'https://example.com/a%60b%60c',
        entityShape,
      ]);
      expect(
        inline.filter((t) => t.type !== 'link_open' && DISALLOWED_INLINE_TYPES.has(t.type)),
      ).toEqual([]);
    });

    it.each([
      ['space + closing paren breakout', 'https://example.com/a) [go](https://evil.example'],
      ['space-free closing paren breakout', 'https://example.com/a)[go](https://evil.example)'],
      ['closing paren + emphasis', 'https://example.com/a)*bold*'],
      ['unclosed open paren', 'https://example.com/a(b'],
      ['tab + quoted title', 'https://example.com/a\t"injected"'],
      ['trailing backslash', 'https://example.com/a\\'],
      ['HTML script tag', 'https://example.com/<script>alert(1)</script>'],
      ['embedded angle-bracket URL', 'https://example.com/<https://evil.example>'],
      ['leading space', ' https://example.com/a'],
      ['trailing space', 'https://example.com/a '],
      ['interior NUL control', 'https://example.com/a\x00b'],
      ['interior unit separator (0x1F)', 'https://example.com/a\x1fb'],
      ['interior DEL control (0x7F)', 'https://example.com/a\x7fb'],
      ['interior NBSP (U+00A0)', 'https://example.com/a\u00a0b'],
      ['schemeless-authority http:foo', 'http:foo'],
      ['schemeless-authority https:foo', 'https:foo'],
    ])(
      'neutralizes rejected %s across all nine URL-shaped fields with zero live CommonMark tokens',
      (_label, payload) => {
        const text = renderText({
          ...sparseRecord,
          objectID: 7703,
          objectURL: payload,
          primaryImage: payload,
          primaryImageSmall: payload,
          additionalImages: [payload],
          objectWikidata_URL: payload,
          tags: [{ term: 'Tag', AAT_URL: payload, Wikidata_URL: payload }],
          constituents: [
            {
              constituentID: 1,
              role: 'Artist',
              name: 'Test',
              constituentULAN_URL: payload,
              constituentWikidata_URL: payload,
              gender: '',
            },
          ],
        });

        expect(blocksOf(text)).toEqual(['heading', 'paragraph', 'paragraph']);
        const liveTokens = inlineTokensOf(text).filter((t) => DISALLOWED_INLINE_TYPES.has(t.type));
        expect(liveTokens).toEqual([]);

        const expectedPayload = payload.replace(/\0/g, '\ufffd');
        const readBack = readMarkdownText(text);
        expect(readBack).toContain(`URL: ${expectedPayload}`);
        expect(readBack).toContain(`Image (full): ${expectedPayload}`);
        expect(readBack).toContain(`Image (small): ${expectedPayload}`);
        expect(readBack).toContain(`Additional images (1): ${expectedPayload}`);
        expect(readBack).toContain(`Wikidata: ${expectedPayload}`);
        expect(readBack).toContain(`Tag AAT: ${expectedPayload} WD: ${expectedPayload}`);
        expect(readBack).toContain(
          `constituentID:1 Test (Artist, WD: ${expectedPayload}, ULAN: ${expectedPayload})`,
        );
      },
    );

    it('renders mixed valid and rejected entries independently within multi-item arrays', () => {
      const validParen = 'https://images.metmuseum.org/CRDImages/dp/original/DP(1).jpg';
      const breakout = 'https://example.com/a) [go](https://evil.example';
      const tabTitle = 'https://example.com/a\t"injected"';

      const text = renderText({
        ...sparseRecord,
        objectID: 7704,
        additionalImages: [validParen, breakout, '(not assigned)'],
        tags: [
          {
            term: 'First',
            AAT_URL: 'http://vocab.getty.edu/page/aat/300025928',
            Wikidata_URL: tabTitle,
          },
          {
            term: 'Second',
            AAT_URL: breakout,
            Wikidata_URL: 'https://en.wikipedia.org/wiki/Venus_(mythology)',
          },
        ],
        constituents: [
          {
            constituentID: 1,
            role: 'Artist',
            name: 'Valid',
            constituentULAN_URL: 'http://vocab.getty.edu/page/ulan/500095072',
            constituentWikidata_URL: breakout,
            gender: '',
          },
          {
            constituentID: 2,
            role: 'Editor',
            name: 'Unassigned',
            constituentULAN_URL: '(not assigned)',
            constituentWikidata_URL: 'https://www.wikidata.org/wiki/Q51861749',
            gender: '',
          },
        ],
      });

      const links = inlineTokensOf(text).filter((t) => t.type === 'link_open');
      expect(links.map((t) => t.attrGet('href'))).toEqual([
        validParen,
        'http://vocab.getty.edu/page/aat/300025928',
        'https://en.wikipedia.org/wiki/Venus_(mythology)',
        'http://vocab.getty.edu/page/ulan/500095072',
        'https://www.wikidata.org/wiki/Q51861749',
      ]);
      expect(links.every((t) => t.attrGet('title') === null)).toBe(true);
      expect(text).toContain('ULAN: (not assigned)');
    });
  });

  describe('opt-in images (#36)', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      // Every image request fails the test unless a case stages its own answer.
      fetchMock = vi.fn().mockRejectedValue(new Error('unmocked fetch'));
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    /** A CC0 record whose web-large rendition sits on the Met image host. */
    const cc0Record = (objectID: number) => ({
      ...sparseRecord,
      objectID,
      isPublicDomain: true,
      hasCC0Image: true,
      primaryImage: `https://images.metmuseum.org/CRDImages/ep/original/DP${objectID}.jpg`,
      primaryImageSmall: `https://images.metmuseum.org/CRDImages/ep/web-large/DP${objectID}.jpg`,
    });

    describe('default off — the response before the input existed', () => {
      /**
       * content[] for a CC0 record, a non-CC0 record, and a 404, captured before
       * the input existed; record fields added since (Reign, Portfolio) render
       * as they would on any call.
       */
      const DEFAULT_OFF_TEXT =
        '## (Untitled) — Object 437403\n**isPublicDomain:** Yes (CC0) | **hasCC0Image:** Yes | **isHighlight:** No | **isTimelineWork:** No\n**Artist:** — | **Artist role:** —\n**Nationality:** —\n**Artist dates:** —\n**Department:** — | **departmentId:** — | **Object name:** — | **Classification:** —\n**Date:** — (0–0)\n**Medium:** —\n**Dimensions:** —\n**Culture:** —\n**Period:** —\n**Dynasty:** —\n**Reign:** —\n**Portfolio:** —\n**Geography:** —\n**Measurements:** —\n**Accession:** — | **Accession year:** —\n**Credit:** —\n**Rights:** —\n**Metadata date:** —\n**Gallery:** —\n**URL:** —\n**Image (full):** <https://images.metmuseum.org/CRDImages/ep/original/DP437403.jpg>\n**Image (small):** <https://images.metmuseum.org/CRDImages/ep/web-large/DP437403.jpg>\n**Additional images:** —\n**Wikidata:** —\n**Tags:** —\n**Constituents:** —\n\n## (Untitled) — Object 488978\n**isPublicDomain:** No | **hasCC0Image:** No | **isHighlight:** No | **isTimelineWork:** No\n**Artist:** — | **Artist role:** —\n**Nationality:** —\n**Artist dates:** —\n**Department:** — | **departmentId:** — | **Object name:** — | **Classification:** —\n**Date:** — (0–0)\n**Medium:** —\n**Dimensions:** —\n**Culture:** —\n**Period:** —\n**Dynasty:** —\n**Reign:** —\n**Portfolio:** —\n**Geography:** —\n**Measurements:** —\n**Accession:** — | **Accession year:** —\n**Credit:** —\n**Rights:** —\n**Metadata date:** —\n**Gallery:** —\n**URL:** —\n**Image (full):** —\n**Image (small):** —\n**Additional images:** —\n**Wikidata:** —\n**Tags:** —\n**Constituents:** —\n\n## Failed Fetches\n- **999:** Object 999 not found in the Met collection — the object endpoint does not serve it, though the search index can still list it. Drop this ID rather than searching for it again.';

      it('fetches nothing and adds no field or block, on either surface', async () => {
        mockRecords([cc0Record(437403), { ...sparseRecord, objectID: 488978 }]);
        const called = await runToolContract(metGetObject, { objectIDs: [437403, 488978, 999] });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(Object.keys(called.structuredContent ?? {})).toEqual(['objects', 'failed']);
        expect(called.content).toHaveLength(1);
        expect(contentText(called)).toBe(DEFAULT_OFF_TEXT);
      });

      it('collects no content block from a direct handler call', async () => {
        mockRecords([cc0Record(437403)]);
        const ctx = createMockContext({ errors: metGetObject.errors });
        const result = await metGetObject.handler(
          metGetObject.input.parse({ objectIDs: [437403] }),
          ctx,
        );

        expect(getContentBlocks(ctx)).toEqual([]);
        expect('images' in metGetObject.output.parse(result)).toBe(false);
      });

      it('returns a heavy batch as objects and failed alone, with one text block', async () => {
        mockRecords([sizedRecord(1, 50_000), sizedRecord(2, 30_000)]);
        const called = await runToolContract(metGetObject, { objectIDs: [1, 2] });
        const structured = called.structuredContent as { objects: { objectID: number }[] };

        expect(fetchMock).not.toHaveBeenCalled();
        expect(Object.keys(structured)).toEqual(['objects', 'failed']);
        expect(structured.objects.map((o) => o.objectID)).toEqual([1, 2]);
        // The record text alone — no caption, image block, or notice trailer.
        expect(called.content.map((block) => block.type)).toEqual(['text']);
      });
    });

    /** The web-large URL `cc0Record` gives an object. */
    const webLarge = (objectID: number) =>
      `https://images.metmuseum.org/CRDImages/ep/web-large/DP${objectID}.jpg`;

    /** The bytes the image host serves for an object — distinct per object, so each block traces to its record. */
    const imageBytes = (objectID: number) => new TextEncoder().encode(`JPEG ${objectID}`);
    const base64Of = (objectID: number) => Buffer.from(imageBytes(objectID)).toString('base64');

    /**
     * The image host: each object's web-large path answers its bytes as
     * image/jpeg unless `answers` stages another exchange for that object. Any
     * other URL rejects, so a request off the pinned host fails the test.
     */
    function imageHost(answers: Record<number, () => Promise<Response>> = {}) {
      return (request: unknown) => {
        const url = new URL(String(request));
        const objectID = Number(/\/DP(\d+)\.jpg$/.exec(url.pathname)?.[1]);
        if (url.origin !== 'https://images.metmuseum.org' || !objectID) {
          return Promise.reject(new Error(`unrouted fetch ${url.href}`));
        }
        const staged = answers[objectID];
        return staged
          ? staged()
          : Promise.resolve(
              new Response(imageBytes(objectID), { headers: { 'content-type': 'image/jpeg' } }),
            );
      };
    }

    /** The URLs the call requested from the image host, in call order. */
    const imageRequests = () => fetchMock.mock.calls.map(([request]) => String(request));

    /** The caption and image blocks `content[]` opens with for each attached object. */
    const pairs = (...objectIDs: number[]) =>
      objectIDs.flatMap((objectID) => [
        { type: 'text', text: `Image of object ${objectID} (primaryImageSmall)` },
        { type: 'image', data: base64Of(objectID), mimeType: 'image/jpeg' },
      ]);

    type ImageEntry = { objectID: number; status: string };

    /** A CC0 record padded to roughly `bytes` of serialized structuredContent. */
    const heavyCc0 = (objectID: number, bytes: number) => {
      const base = cc0Record(objectID);
      return { ...base, creditLine: 'x'.repeat(bytes - utf8Bytes(base)) };
    };

    const imagesCall = (objectIDs: number[], context?: { signal: AbortSignal }) =>
      runToolContract(
        metGetObject,
        { objectIDs, includeImages: true },
        context ? { context } : undefined,
      );

    describe('attachment', () => {
      it('keeps redirected and direct images in order beside an unavailable image', async () => {
        const second = (id: number) => `https://images2.metmuseum.org/${id}.jpg`;
        mockRecords([
          cc0Record(1),
          { ...cc0Record(2), primaryImageSmall: second(2) },
          cc0Record(3),
          cc0Record(4),
        ]);
        fetchMock.mockImplementation(async (request: unknown) => {
          const url = String(request);
          if (url === webLarge(1)) return Response.redirect(second(1));
          if (url === webLarge(3)) return Response.redirect(second(3));
          if (url === second(3)) return new Response('Forbidden', { status: 403 });
          if (url === second(1) || url === second(2))
            return new Response(imageBytes(url === second(1) ? 1 : 2), {
              headers: { 'content-type': 'image/jpeg' },
            });
          throw new Error('Unexpected image request');
        });
        const called = await imagesCall([1, 2, 3, 4]);
        expect(called.content.slice(0, 4)).toEqual(pairs(1, 2));
        expect(called.structuredContent).toMatchObject({
          images: [
            { objectID: 1, status: 'attached' },
            { objectID: 2, status: 'attached' },
            { objectID: 3, status: 'unavailable' },
            { objectID: 4, status: 'over_cap' },
          ],
        });
        expect(contentText(called)).toContain('**1:** attached');
        expect(contentText(called)).toContain('**3:** unavailable');
        expect(fetchMock).toHaveBeenCalledTimes(5);
      });

      it('attaches the first 3 CC0 records in request order and reports the other two over_cap', async () => {
        const ids = [437403, 467642, 286850, 100153, 36033];
        mockRecords(ids.map(cc0Record));
        fetchMock.mockImplementation(imageHost());
        const called = await imagesCall(ids);

        expect(called.isError).toBeFalsy();
        expect(imageRequests()).toEqual([webLarge(437403), webLarge(467642), webLarge(286850)]);
        expect((called.structuredContent as { images: ImageEntry[] }).images).toEqual([
          { objectID: 437403, status: 'attached' },
          { objectID: 467642, status: 'attached' },
          { objectID: 286850, status: 'attached' },
          { objectID: 100153, status: 'over_cap' },
          { objectID: 36033, status: 'over_cap' },
        ]);
        // content[] opens with the caption/image pairs, then the format() text.
        expect(called.content.slice(0, 6)).toEqual(pairs(437403, 467642, 286850));
        expect(called.content.map((block) => block.type)).toEqual([
          'text',
          'image',
          'text',
          'image',
          'text',
          'image',
          'text',
        ]);
        expect((called.content[6] as { text: string }).text).toMatch(
          /^## \(Untitled\) — Object 437403/,
        );
        // The bytes ride content[] only.
        const structured = JSON.stringify(called.structuredContent);
        for (const objectID of ids.slice(0, 3)) {
          expect(structured).not.toContain(base64Of(objectID));
        }
        expect(contentText(called)).toContain(
          '## Images\n- **437403:** attached\n- **467642:** attached\n- **286850:** attached\n- **100153:** over_cap\n- **36033:** over_cap',
        );
      });

      it('collects the pairs through ctx.content and validates images against the output schema', async () => {
        const ids = [437403, 467642];
        mockRecords(ids.map(cc0Record));
        fetchMock.mockImplementation(imageHost());
        const ctx = createMockContext({ errors: metGetObject.errors });
        const result = await metGetObject.handler(
          metGetObject.input.parse({ objectIDs: ids, includeImages: true }),
          ctx,
        );

        expect(getContentBlocks(ctx)).toEqual(pairs(437403, 467642));
        expect(metGetObject.output.parse(result).images).toEqual([
          { objectID: 437403, status: 'attached' },
          { objectID: 467642, status: 'attached' },
        ]);
      });

      it('keeps request order when the image fetches complete in reverse', async () => {
        // The first image answers last; a completion-ordered attach would reverse the pairs.
        const ids = [437403, 467642, 286850];
        mockRecords(ids.map(cc0Record));
        const delayed = (objectID: number, ms: number) => () =>
          new Promise<Response>((resolve) =>
            setTimeout(
              () =>
                resolve(
                  new Response(imageBytes(objectID), { headers: { 'content-type': 'image/jpeg' } }),
                ),
              ms,
            ),
          );
        fetchMock.mockImplementation(
          imageHost({ 437403: delayed(437403, 30), 467642: delayed(467642, 15) }),
        );
        const ctx = createMockContext({ errors: metGetObject.errors });
        await metGetObject.handler(
          metGetObject.input.parse({ objectIDs: ids, includeImages: true }),
          ctx,
        );

        expect(getContentBlocks(ctx)).toEqual(pairs(437403, 467642, 286850));
      });

      it('attaches exactly 3 CC0 records with no over_cap entry when the batch holds no more', async () => {
        const ids = [437403, 488978, 467642, 286850];
        mockRecords([
          cc0Record(437403),
          { ...sparseRecord, objectID: 488978 },
          cc0Record(467642),
          cc0Record(286850),
        ]);
        fetchMock.mockImplementation(imageHost());
        const called = await imagesCall(ids);

        expect((called.structuredContent as { images: ImageEntry[] }).images).toEqual([
          { objectID: 437403, status: 'attached' },
          { objectID: 488978, status: 'no_cc0_image' },
          { objectID: 467642, status: 'attached' },
          { objectID: 286850, status: 'attached' },
        ]);
        expect(called.content.slice(0, 6)).toEqual(pairs(437403, 467642, 286850));
      });

      it('gives a non-CC0 record no_cc0_image and a failed ID no entry, and a CC0 record past 60,000 bytes of batch its slot', async () => {
        // 437403 (40 KB) and 467642 (30 KB) together run past 60,000 bytes; 999 is a 404.
        mockRecords([
          heavyCc0(437403, 40_000),
          { ...sparseRecord, objectID: 488978 },
          heavyCc0(467642, 30_000),
        ]);
        fetchMock.mockImplementation(imageHost());
        const called = await imagesCall([437403, 488978, 999, 467642]);
        const structured = called.structuredContent as {
          objects: { objectID: number }[];
          failed: { objectID: number }[];
          images: ImageEntry[];
        };

        expect(Object.keys(structured)).toEqual(['objects', 'failed', 'images']);
        expect(structured.objects.map((o) => o.objectID)).toEqual([437403, 488978, 467642]);
        expect(structured.failed.map((f) => f.objectID)).toEqual([999]);
        expect(structured.images).toEqual([
          { objectID: 437403, status: 'attached' },
          { objectID: 488978, status: 'no_cc0_image' },
          { objectID: 467642, status: 'attached' },
        ]);
        expect(imageRequests()).toEqual([webLarge(437403), webLarge(467642)]);
        expect(called.content.slice(0, 4)).toEqual(pairs(437403, 467642));

        const text = contentText(called);
        expect(text).toContain(
          '## Images\n- **437403:** attached\n- **488978:** no_cc0_image\n- **467642:** attached',
        );
        expect(text).not.toContain('Deferred');
        expect(text.indexOf('## Failed Fetches')).toBeLessThan(text.indexOf('## Images'));
      });

      it('fetches nothing and returns the declared error when no record comes back', async () => {
        mockGetObject.mockResolvedValue(null);
        const called = await imagesCall([999998, 999999]);

        expect(called.isError).toBe(true);
        expect(
          (called.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
        ).toBe('all_not_found');
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('rejects an includeImages value that is not a boolean', async () => {
        const called = await runToolContract(metGetObject, {
          objectIDs: [437403],
          includeImages: 'yes',
        } as unknown as z.input<typeof metGetObject.input>);

        expect(called.isError).toBe(true);
        expect((called.structuredContent as { error: { code: number } }).error.code).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
        expect(mockGetObject).not.toHaveBeenCalled();
      });
    });

    describe('unavailable — the record stays, the call succeeds', () => {
      it('reports a 403, a non-image body, and a redirect unavailable and counts all three attempts', async () => {
        const ids = [437403, 467642, 286850, 100153];
        mockRecords(ids.map(cc0Record));
        fetchMock.mockImplementation(
          imageHost({
            // The image host's 403 is one missing image, not the API firewall.
            437403: () => Promise.resolve(new Response('<html>Forbidden</html>', { status: 403 })),
            467642: () =>
              Promise.resolve(
                new Response('<html>not an image</html>', {
                  headers: { 'content-type': 'text/html' },
                }),
              ),
            286850: () => Promise.resolve(Response.redirect('https://example.org/image.jpg', 302)),
          }),
        );
        const called = await imagesCall(ids);

        expect(called.isError).toBeFalsy();
        expect((called.structuredContent as { objects: unknown[] }).objects).toHaveLength(4);
        expect((called.structuredContent as { images: ImageEntry[] }).images).toEqual([
          { objectID: 437403, status: 'unavailable' },
          { objectID: 467642, status: 'unavailable' },
          { objectID: 286850, status: 'unavailable' },
          // A failed fetch still spends its slot: the cap counts attempts.
          { objectID: 100153, status: 'over_cap' },
        ]);
        expect(called.content.map((block) => block.type)).toEqual(['text']);
        expect(contentText(called)).not.toContain('upstream_blocked');
        expect(contentText(called)).toContain('**286850:** unavailable');
        expect(fetchMock).toHaveBeenCalledTimes(3);
        for (const [, init] of fetchMock.mock.calls) {
          expect((init as RequestInit).redirect).toBe('manual');
        }
      });

      it('never requests a look-alike host, an http URL, or an empty one, and gives each a slot', async () => {
        mockRecords([
          {
            ...cc0Record(1),
            primaryImageSmall: 'https://images.metmuseum.org.evil.example/DP1.jpg',
          },
          {
            ...cc0Record(2),
            primaryImageSmall: 'http://images.metmuseum.org/CRDImages/ep/web-large/DP2.jpg',
          },
          { ...cc0Record(3), primaryImageSmall: '' },
          cc0Record(4),
        ]);
        fetchMock.mockImplementation(imageHost());
        const called = await imagesCall([1, 2, 3, 4]);

        expect(fetchMock).not.toHaveBeenCalled();
        expect((called.structuredContent as { images: ImageEntry[] }).images).toEqual([
          { objectID: 1, status: 'unavailable' },
          { objectID: 2, status: 'unavailable' },
          { objectID: 3, status: 'unavailable' },
          { objectID: 4, status: 'over_cap' },
        ]);
      });

      it("reports unavailable without a request once the call's time budget is spent", async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        // The record fetch outlasts the 30 s call budget before images start.
        mockGetObject.mockImplementation((objectID: number) => {
          vi.setSystemTime(Date.now() + 31_000);
          return cc0Record(objectID);
        });
        const called = await imagesCall([437403]);

        expect(called.isError).toBeFalsy();
        expect(fetchMock).not.toHaveBeenCalled();
        expect((called.structuredContent as { images: ImageEntry[] }).images).toEqual([
          { objectID: 437403, status: 'unavailable' },
        ]);
      });
    });

    it('ends the call as cancelled when the caller aborts during image fetches', async () => {
      const controller = new AbortController();
      mockRecords([cc0Record(437403), cc0Record(467642)]);
      // The first image request is in flight when the caller goes away. Like a
      // real fetch, a request made on an already-aborted signal rejects at once.
      fetchMock.mockImplementation(
        (_request: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) return reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason));
            controller.abort();
          }),
      );
      const called = await imagesCall([437403, 467642], { signal: controller.signal });

      expect(called.isError).toBe(true);
      expect((called.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
      expect(called.content.some((block) => block.type === 'image')).toBe(false);
    });

    it('attaches images to a heavy batch with no notice on either surface', async () => {
      mockRecords([heavyCc0(1, 50_000), heavyCc0(2, 30_000)]);
      fetchMock.mockImplementation(imageHost());
      const called = await imagesCall([1, 2]);
      const structured = called.structuredContent as { images: ImageEntry[] };

      expect(Object.keys(structured)).toEqual(['objects', 'failed', 'images']);
      expect(structured.images).toEqual([
        { objectID: 1, status: 'attached' },
        { objectID: 2, status: 'attached' },
      ]);
      // Two caption/image pairs, then the record text, and no notice trailer after it.
      expect(called.content.map((block) => block.type)).toEqual([
        'text',
        'image',
        'text',
        'image',
        'text',
      ]);
    });

    describe('format and descriptions', () => {
      it('renders ## Images after the failed and over-cap sections, one line per entry', () => {
        const text = (
          metGetObject.format!({
            objects: [sampleRecord],
            failed: [{ objectID: 99, error: 'Not found.' }],
            remainingIDs: [7],
            images: [{ objectID: 437980, status: 'unavailable' }],
          })[0] as { text: string }
        ).text;

        expect(
          text.endsWith(
            '## Failed Fetches\n- **99:** Not found.\n\n## Over the per-call cap — not requested\n7\n\n## Images\n- **437980:** unavailable',
          ),
        ).toBe(true);
      });

      it('tells the caller a structuredContent-only client will not show the images', () => {
        const description = metGetObject.input.shape.includeImages.description ?? '';
        expect(description).toContain('structuredContent');
        expect(description).toContain('will not show');
      });

      it('states the measured long edge of primaryImageSmall', () => {
        const description =
          metGetObject.output.shape.objects.element.shape.primaryImageSmall.description ?? '';
        expect(description).not.toContain('800');
        expect(description).toContain('600');
      });
    });
  });

  // --- inputAliases: `ids` reaches the declared `objectIDs` ---
  // The rewrite runs in parseToolArguments, above the handler, so the full tool
  // contract is the only seam that exercises it.

  describe('input aliases', () => {
    /**
     * An alias is an off-schema key by construction, so the runner's typed
     * argument parameter cannot express one — the cast is what lets the test
     * send the arguments a client actually sends.
     */
    const call = (args: Record<string, unknown>) =>
      runToolContract(metGetObject, args as unknown as z.input<typeof metGetObject.input>);

    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content ?? [])
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n');

    it('rewrites ids to objectIDs before validation', async () => {
      mockRecords([{ ...sampleRecord, objectID: 437980 }]);
      const result = await call({ ids: [437980] });

      expect(result.isError).toBeFalsy();
      expect(mockGetObject).toHaveBeenCalledWith(437980, expect.anything(), aDeadline());
      expect((result.structuredContent as { objects: unknown[] }).objects).toHaveLength(1);
      expect(textOf(result)).toContain('Object 437980');
    });

    it('resolves a case-style variant of the declared key with nothing declared', async () => {
      mockRecords([{ ...sampleRecord, objectID: 437980 }]);
      const result = await call({ object_ids: [437980] });

      expect(result.isError).toBeFalsy();
      expect(mockGetObject).toHaveBeenCalledWith(437980, expect.anything(), aDeadline());
    });

    it('still rejects an undeclared key that maps to no alias', async () => {
      const result = await call({ objectIDs: [437980], includeAdditionalImages: true });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('includeAdditionalImages');
      expect(mockGetObject).not.toHaveBeenCalled();
    });

    it('delivers all_not_found on both surfaces — the log severity moves, the envelope does not', async () => {
      mockGetObject.mockResolvedValue(null);
      const result = await call({ objectIDs: [999999] });

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as {
          error: { code: number; data: { reason: string; recovery: { hint: string } } };
        }
      ).error;
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data.reason).toBe('all_not_found');
      expect(error.data.recovery.hint).toContain('Drop these IDs');
      expect(textOf(result)).toContain('Recovery: The search index can carry IDs');
      expect(textOf(result)).toContain('all_not_found');
    });
  });
});
