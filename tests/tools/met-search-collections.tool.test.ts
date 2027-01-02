/**
 * @fileoverview Tests for met_search_collections tool.
 * @module tests/tools/met-search-collections.tool.test
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { metSearchCollections } from '@/mcp-server/tools/definitions/met-search-collections.tool.js';
import {
  closeMetMirrorService,
  initMetMirrorService,
  type MetMirrorRow,
} from '@/services/met/met-mirror-service.js';
import { createSampleMirrorFetch, SAMPLE_MIRROR_URLS } from '../helpers/mirror-fixture.js';
import { readMarkdownText } from '../helpers/read-markdown-text.js';

const mockSearch = vi.fn();
const mockGetValidDepartmentIds = vi.fn();
const mockCountKeywordMatches = vi.fn();
const mockKeepDepartmentMembers = vi.fn();

/**
 * The service is stubbed at its accessor; the module's constants (the search
 * window `format()` reads) stay real. The URL building, window arithmetic,
 * zero-match notice, and the 7/17 department filter over a real service are
 * covered in the service suites.
 */
vi.mock('@/services/met/met-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/met/met-service.js')>()),
  getMetService: () => ({
    search: mockSearch,
    getValidDepartmentIds: mockGetValidDepartmentIds,
    countKeywordMatches: mockCountKeywordMatches,
    keepDepartmentMembers: mockKeepDepartmentMembers,
  }),
}));

/** The per-call deadline every service call receives as its third argument. */
const aDeadline = () =>
  expect.objectContaining({ deadlineAt: expect.any(Number), signal: expect.any(AbortSignal) });

/** The live-verified Met department ID set (gaps at 2 and 20, nothing ≥ 22). */
const VALID_DEPARTMENT_IDS = new Set([
  1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21,
]);

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

/** Every text block of a tool result's `content[]`, joined — the enrichment trailer included. */
const contentText = (result: ToolResult) =>
  (result.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');

/** The success-path fields of a tool result's `structuredContent`. */
const structuredOf = (result: ToolResult) => {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Record<string, unknown> & {
    effectiveQuery?: string;
    notice?: string;
  };
};

describe('metSearchCollections', () => {
  beforeEach(() => {
    /**
     * resetAllMocks, not clearAllMocks: clearing wipes call records but leaves
     * implementations in place, so a `mockResolvedValue` set by one test leaks into
     * the next and can make an unconfigured test pass on a neighbour's fixture.
     * Resetting drops the implementations too, so any test that forgets to stage
     * `mockSearch` fails loudly instead of quietly asserting the wrong data.
     */
    vi.resetAllMocks();
    // Default: a fully-populated department set. Individual tests exercising an
    // invalid ID simply pass one not in this set (2, 999).
    mockGetValidDepartmentIds.mockResolvedValue(VALID_DEPARTMENT_IDS);
  });

  it('returns search results', async () => {
    mockSearch.mockResolvedValue({
      total: 100,
      objectIDs: [1, 2, 3],
      returned: 3,
      truncated: true,
      remaining: 97,
      nextOffset: 3,
      offset: 0,
    });

    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'Van Gogh', limit: 3 });
    const result = await metSearchCollections.handler(input, ctx);
    expect(result.total).toBe(100);
    expect(result.objectIDs).toEqual([1, 2, 3]);
    expect(result.returned).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.remaining).toBe(97);
    expect(result.nextOffset).toBe(3);
  });

  it('returns a total of 0 as an empty success carrying the keyword notice (#44)', async () => {
    mockSearch.mockResolvedValue({
      total: 0,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });

    const result = await runToolContract(metSearchCollections, { q: 'zzznomatch', limit: 20 });

    const notice =
      'The keyword "zzznomatch" matches no object in the collection. Try a different, broader, or differently spelled keyword.';
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      total: 0,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
      notice,
      effectiveQuery: 'q="zzznomatch"',
    });
    const text = contentText(result);
    expect(text).toContain('**Total matches:** 0');
    expect(text).toContain('**Returned IDs:** 0 (complete)');
    expect(text).toContain(`> ${notice}`);
    expect(readMarkdownText(text)).toContain('Query: q="zzznomatch"');
    expect(text).not.toContain('no_results');
    expect(mockCountKeywordMatches).not.toHaveBeenCalled();
  });

  it('keeps a multi-line q on one line inside the zero-match notice, the echo its own block', async () => {
    mockSearch.mockResolvedValue({
      total: 0,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    const q = 'a "b"\n\n# heading';

    const result = await runToolContract(metSearchCollections, { q });

    const notice =
      'The keyword "a \\"b\\"\\n\\n# heading" matches no object in the collection. Try a different, broader, or differently spelled keyword.';
    expect(structuredOf(result).notice).toBe(notice);
    // content[] escapes the backslash before each quote (#58), so the line reads back as the notice.
    const quoted =
      'The keyword "a \\\\"b\\\\"\\n\\n# heading" matches no object in the collection. Try a different, broader, or differently spelled keyword.';
    expect(result.content?.[1]).toEqual({
      type: 'text',
      text: `\n\n> ${quoted}\n\nQuery: \`q=${JSON.stringify(q)}\``,
    });
    expect(readMarkdownText(`> ${quoted}`)).toBe(notice);
  });

  /**
   * The notice render escapes the whole joined notice, so the server's own
   * sentences pass through it too: each must read back exactly as written (#58).
   */
  describe('every notice reads back in content[] as structuredContent carries it (#58)', () => {
    /** The trailer's read-back, one entry per block: the notice line first. */
    const trailerLines = (result: ToolResult) => {
      const trailer = (result.content ?? []).at(-1) as { type: 'text'; text: string };
      return readMarkdownText(trailer.text).split('\n');
    };
    /** The 500 sequential IDs of a full page. */
    const fullPageIDs = Array.from({ length: 500 }, (_, i) => i + 1);
    const page = (total: number, objectIDs: number[]) => ({
      total,
      objectIDs,
      returned: objectIDs.length,
      truncated: total > objectIDs.length,
      remaining: Math.max(0, Math.min(total, 10_000) - objectIDs.length),
      nextOffset: total > objectIDs.length ? objectIDs.length : null,
      offset: 0,
    });
    const everySentence = {
      q: 'vase',
      medium: 'Painting',
      geoLocation: ['greece'],
      dateBegin: 1832,
      dateEnd: 1832,
    };

    it.each([
      [
        'the over-500 limit notice',
        () => mockSearch.mockResolvedValue(page(3_000, fullPageIDs)),
        { q: 'horse', limit: 600 },
      ],
      [
        'the 10,000-window notice',
        () => mockSearch.mockResolvedValue(page(14_398, [1, 2])),
        { q: 'horse', limit: 2 },
      ],
      [
        'the department notice for a filtered 7/17 page',
        () => {
          mockSearch.mockResolvedValue(page(165, [467638, 467639, 1]));
          mockKeepDepartmentMembers.mockResolvedValue([467638, 467639]);
        },
        { q: 'tapestry', departmentId: 7, limit: 3 },
      ],
      [
        'the department notice for an unfiltered 7/17 page',
        () => {
          mockSearch.mockResolvedValue(page(165, [467638, 1]));
          mockKeepDepartmentMembers.mockResolvedValue(null);
        },
        { q: 'tapestry', departmentId: 17, limit: 2 },
      ],
      [
        'every per-filter sentence, on the "removed every match" lead',
        () => {
          mockSearch.mockResolvedValue(page(0, []));
          mockCountKeywordMatches.mockResolvedValue(1_330);
        },
        everySentence,
      ],
      [
        'every per-filter sentence, on the "may have removed every match" lead',
        () => {
          mockSearch.mockResolvedValue(page(0, []));
          mockCountKeywordMatches.mockResolvedValue(null);
        },
        everySentence,
      ],
      [
        'the keyword notice behind filters',
        () => {
          mockSearch.mockResolvedValue(page(0, []));
          mockCountKeywordMatches.mockResolvedValue(0);
        },
        everySentence,
      ],
    ])('%s', async (_label, stage, args) => {
      stage();
      const result = await runToolContract(
        metSearchCollections,
        args as z.input<typeof metSearchCollections.input>,
      );

      const { notice } = structuredOf(result);
      expect(notice).toEqual(expect.any(String));
      expect(trailerLines(result)[0]).toBe(notice);
    });

    /**
     * `q` has no length bound, so the tool's own render, not only the escaper it
     * calls, must stay linear in the notice's length. Thread CPU, never wall
     * clock; the least of three runs, stopping once a run passes the bound.
     */
    it('renders a long notice in linear time', () => {
      const render = (
        metSearchCollections.enrichmentTrailer?.notice as
          | { render?: (notice: string) => string }
          | undefined
      )?.render;
      expect(render).toEqual(expect.any(Function));
      const cpuMs = () => {
        const { user, system } = process.threadCpuUsage();
        return (user + system) / 1000;
      };
      const notice = `The keyword "zz${' '.repeat(64_000)}x" matches no object in the collection.`;
      const BOUND_MS = 100;
      let least = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round++) {
        const start = cpuMs();
        render?.(notice);
        least = Math.min(least, cpuMs() - start);
        if (least >= BOUND_MS) break;
      }
      expect(least).toBeLessThan(BOUND_MS);
    });
  });

  it('no longer declares no_results in its error contract (#44)', () => {
    expect(metSearchCollections.errors?.map((entry) => entry.reason)).not.toContain('no_results');
  });

  /**
   * The error envelope a failing call returns. The declared recovery hint is
   * filled by the tool pipeline from the `errors[]` contract, not by the
   * handler's throw, so hint assertions run through `runToolContract` — the
   * seam that applies the fill, as production does.
   */
  const contractError = async (args: z.input<typeof metSearchCollections.input>) => {
    const result = await runToolContract(metSearchCollections, args);
    expect(result.isError).toBe(true);
    return (
      result.structuredContent as {
        error: {
          code: number;
          message: string;
          data: { reason: string; recovery: { hint: string } };
        };
      }
    ).error;
  };

  // --- #6: invalid_date_range carries the declared recovery hint ---
  // The framework mirrors data.recovery.hint into the content[] "Recovery:" line,
  // so asserting the hint reaches data.recovery.hint covers both client surfaces.

  it('invalid_date_range (missing pair) carries the recovery hint on data.recovery.hint', async () => {
    const error = await contractError({ q: 'test', limit: 20, dateBegin: 1800 });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_date_range',
        recovery: {
          hint: 'Provide both dateBegin and dateEnd as integer years, with dateBegin ≤ dateEnd.',
        },
      },
    });
  });

  it('invalid_date_range (dateBegin > dateEnd) carries the recovery hint on data.recovery.hint', async () => {
    const error = await contractError({ q: 'test', limit: 20, dateBegin: 1900, dateEnd: 1800 });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_date_range',
        recovery: {
          hint: 'Provide both dateBegin and dateEnd as integer years, with dateBegin ≤ dateEnd.',
        },
      },
    });
  });

  // --- #7: departmentId validated before searching ---

  it('searches normally for a valid departmentId', async () => {
    mockSearch.mockResolvedValue({
      total: 42,
      objectIDs: [1, 2],
      returned: 2,
      truncated: true,
      remaining: 40,
      nextOffset: 2,
      offset: 0,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'painting', departmentId: 11, limit: 2 });
    const result = await metSearchCollections.handler(input, ctx);
    expect(mockGetValidDepartmentIds).toHaveBeenCalledOnce();
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ departmentId: 11 }),
      ctx,
      aDeadline(),
    );
    // One budget: the lookup and the search share the deadline the handler started.
    expect(mockGetValidDepartmentIds.mock.calls[0]?.[1]).toBe(mockSearch.mock.calls[0]?.[2]);
    expect(result.total).toBe(42);
  });

  it('rejects a gap departmentId (2) with invalid_department and never searches', async () => {
    const error = await contractError({ q: 'painting', departmentId: 2, limit: 3 });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_department',
        recovery: { hint: expect.stringContaining('met_list_departments') },
      },
    });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('rejects a high invalid departmentId (999) with invalid_department', async () => {
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'painting', departmentId: 999, limit: 3 });
    await expect(Promise.resolve(metSearchCollections.handler(input, ctx))).rejects.toMatchObject({
      data: { reason: 'invalid_department' },
    });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('a valid department with zero matches is an empty success, not invalid_department', async () => {
    mockSearch.mockResolvedValue({
      total: 0,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    mockCountKeywordMatches.mockResolvedValue(0);

    const structured = structuredOf(
      await runToolContract(metSearchCollections, { q: 'zzznomatch', departmentId: 11, limit: 20 }),
    );

    expect(structured.total).toBe(0);
    expect(structured.notice).toBe(
      'The keyword "zzznomatch" matches no object in the collection, even with no filter applied. Try a different, broader, or differently spelled keyword.',
    );
    expect(structured.effectiveQuery).toBe('q="zzznomatch", departmentId=11');
  });

  // --- #39: departments 7 and 17 share one search result set ---

  describe('departments 7 and 17 (#39)', () => {
    const combinedPage = {
      total: 165,
      objectIDs: [464100, 467638, 464101],
      returned: 3,
      truncated: true,
      remaining: 162,
      nextOffset: 3,
      offset: 0,
    };

    it('narrows the page through keepDepartmentMembers under the same call deadline as the search', async () => {
      mockSearch.mockResolvedValue(combinedPage);
      mockKeepDepartmentMembers.mockResolvedValue([467638]);
      const ctx = createMockContext({ errors: metSearchCollections.errors });
      const input = metSearchCollections.input.parse({ q: 'tapestry', departmentId: 7, limit: 3 });

      const result = await metSearchCollections.handler(input, ctx);

      expect(mockKeepDepartmentMembers).toHaveBeenCalledExactlyOnceWith(
        [464100, 467638, 464101],
        7,
        ctx,
        aDeadline(),
      );
      expect(mockKeepDepartmentMembers.mock.calls[0]?.[3]).toBe(mockSearch.mock.calls[0]?.[2]);
      expect(result).toEqual({ ...combinedPage, objectIDs: [467638], returned: 1 });
      expect(getEnrichment(ctx).notice).toContain(
        'departments 7 (The Cloisters) and 17 (Medieval Art)',
      );
    });

    it('returns the combined page unchanged, with the not-applied notice, when the list is unavailable', async () => {
      mockSearch.mockResolvedValue(combinedPage);
      mockKeepDepartmentMembers.mockResolvedValue(null);
      const ctx = createMockContext({ errors: metSearchCollections.errors });
      const input = metSearchCollections.input.parse({ q: 'tapestry', departmentId: 17, limit: 3 });

      const result = await metSearchCollections.handler(input, ctx);

      expect(result).toEqual(combinedPage);
      expect(getEnrichment(ctx).notice).toContain(
        "Department 17's object list could not be loaded, so the department filter was not applied",
      );
    });

    it('carries the not-applied notice and the query echo on both surfaces when the list is unavailable', async () => {
      mockSearch.mockResolvedValue(combinedPage);
      mockKeepDepartmentMembers.mockResolvedValue(null);

      const result = await runToolContract(metSearchCollections, {
        q: 'tapestry',
        departmentId: 17,
        limit: 3,
      });

      const structured = structuredOf(result);
      expect(structured.objectIDs).toEqual(combinedPage.objectIDs);
      expect(structured.notice).toContain("Department 17's object list could not be loaded");
      expect(structured.effectiveQuery).toBe('q="tapestry", departmentId=17');
      const text = contentText(result);
      expect(text).toContain("> The Met's search returns departments 7 (The Cloisters) and 17");
      expect(readMarkdownText(text)).toContain('Query: q="tapestry", departmentId=17');
    });

    it('never narrows another department', async () => {
      mockSearch.mockResolvedValue(combinedPage);
      const ctx = createMockContext({ errors: metSearchCollections.errors });

      for (const departmentId of [1, 6, 8, 11, 16, 18, 21]) {
        const input = metSearchCollections.input.parse({ q: 'tapestry', departmentId, limit: 3 });
        expect(await metSearchCollections.handler(input, ctx)).toEqual(combinedPage);
      }
      expect(mockKeepDepartmentMembers).not.toHaveBeenCalled();
    });

    it('states the combined set in the departmentId description', () => {
      const { description } = metSearchCollections.input.shape.departmentId;
      expect(description).toContain('7 (The Cloisters) and 17 (Medieval Art)');
      expect(description).toContain('one combined result set');
      expect(description).toContain('total and paging count both');
      expect(description).toContain('fewer than limit IDs while more remain');
    });

    it('defines truncated, remaining, and nextOffset by the positions read, equal to returned elsewhere', () => {
      const { objectIDs, truncated, remaining, nextOffset } = metSearchCollections.output.shape;
      expect(objectIDs.description).toContain('For departmentId 7 or 17');
      expect(truncated.description).toContain(
        'offset + the positions this page read < the smaller of total and 10,000',
      );
      expect(truncated.description).toContain(
        'The positions read equal returned, except for departmentId 7 or 17',
      );
      expect(remaining.description).toContain('minus (offset + the positions this page read)');
      expect(nextOffset.description).toContain('for departmentId 7 or 17 can exceed returned');
    });

    it('says in the truncated and remaining descriptions that an empty page ends paging (#46)', () => {
      const { truncated, remaining } = metSearchCollections.output.shape;
      expect(truncated.description).toContain('An empty page reports false');
      expect(remaining.description).toContain('An empty page reports 0');
    });

    it('names the 7/17 case in the notice description', () => {
      const { description } = metSearchCollections.enrichment?.notice ?? {};
      expect(description).toContain('when departmentId is 7 or 17');
      expect(description).toContain('several apply as one string');
    });
  });

  // --- #9: offset paging plumbed through the handler ---

  it('passes offset through to the service and returns pagination fields', async () => {
    mockSearch.mockResolvedValue({
      total: 100,
      objectIDs: [51, 52],
      returned: 2,
      truncated: true,
      remaining: 48,
      nextOffset: 52,
      offset: 50,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'cat', limit: 2, offset: 50 });
    const result = await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 50, limit: 2 }),
      ctx,
      aDeadline(),
    );
    expect(result.nextOffset).toBe(52);
    expect(result.remaining).toBe(48);
  });

  it('defaults offset to 0 when omitted', async () => {
    mockSearch.mockResolvedValue({
      total: 5,
      objectIDs: [1, 2, 3, 4, 5],
      returned: 5,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'rare', limit: 20 });
    await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 0 }),
      ctx,
      aDeadline(),
    );
  });

  it('passes a one-location geoLocation array to the service', async () => {
    mockSearch.mockResolvedValue({
      total: 12,
      objectIDs: [1, 2, 3],
      returned: 3,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });

    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({
      q: 'painting',
      geoLocation: ['France'],
      limit: 5,
    });
    const result = await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ geoLocation: ['France'] }),
      ctx,
      aDeadline(),
    );
    expect(result.total).toBe(12);
  });

  // --- #35, #53: matchField restricts the keyword match to titles, tags, or artists and cultures ---

  it.each(['title', 'tags', 'artistOrCulture'] as const)(
    'passes matchField %s through to the service',
    async (matchField) => {
      mockSearch.mockResolvedValue({
        total: 36,
        objectIDs: [1, 2],
        returned: 2,
        truncated: true,
        remaining: 34,
        nextOffset: 2,
        offset: 0,
      });
      const ctx = createMockContext({ errors: metSearchCollections.errors });
      const input = metSearchCollections.input.parse({ q: 'sunflower', matchField, limit: 2 });
      await metSearchCollections.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ q: 'sunflower', matchField }),
        ctx,
        aDeadline(),
      );
    },
  );

  it('accepts only title, tags, and artistOrCulture for matchField at the input schema', () => {
    for (const value of ['title', 'tags', 'artistOrCulture'] as const) {
      expect(
        metSearchCollections.input.parse({ q: 'Rembrandt', matchField: value }).matchField,
      ).toBe(value);
    }
    for (const value of [true, false, 'TITLE', 'Title', 'artist', 'ArtistOrCulture', '']) {
      expect(() =>
        metSearchCollections.input.parse({ q: 'sunflower', matchField: value }),
      ).toThrow();
    }
    expect(metSearchCollections.input.parse({ q: 'sunflower' }).matchField).toBeUndefined();
  });

  it('says in the matchField description what each value matches, and that none affects q "*"', () => {
    const { description } = metSearchCollections.input.shape.matchField;
    expect(description).not.toContain('upstream');
    expect(description).toContain('"title" matches object titles only');
    expect(description).toContain('"tags" matches subject tags only');
    expect(description).toContain(
      '"artistOrCulture" matches the artist an object is attributed to',
    );
    expect(description).toContain('or its culture');
    expect(description).toContain('"Style of"');
    expect(description).toContain('artistPrefix on met_get_object');
    expect(description).toContain('a sitter');
    expect(description).toContain('no effect when q is "*"');
  });

  it('names matchField in the q description as the way to narrow the match', () => {
    const { description } = metSearchCollections.input.shape.q;
    expect(description).toContain('matched across title, artist name');
    expect(description).toContain(
      'matchField narrows the match to titles, tags, or artists and cultures',
    );
  });

  // --- #43: the q description carries the "*" match-all and accession-number notes ---

  it('documents "*" as match-all for a filter-only search, still within the 10,000 window', () => {
    const { description } = metSearchCollections.input.shape.q;
    expect(description).toContain('"*" matches every object');
    expect(description).toContain('narrowed by filters alone');
    expect(description).toContain('first 10,000 matches');
  });

  it('explains how to confirm an accession when nearby numbers rank higher (#66)', () => {
    const { description } = metSearchCollections.input.shape.q;
    expect(description).toContain('accession number');
    expect(description).toContain('full accession number, including part letters');
    expect(description).toContain('rank nearby numbers ahead of the target');
    expect(description).toContain('Retry with a known suffix or compare candidates');
    expect(description).not.toContain('ranks its object first');
    expect(description).toContain('accessionNumber on met_get_object');
  });

  it('allows omitting q at the schema while keeping explicit q non-empty and exactOptional (#86)', () => {
    expect(metSearchCollections.input.parse({}).q).toBeUndefined();
    expect(() => metSearchCollections.input.parse({ q: '' })).toThrow();
    expect(() => metSearchCollections.input.parse({ q: undefined })).toThrow();
    expect(metSearchCollections.input.parse({ q: '*' }).q).toBe('*');
    expect(metSearchCollections.input.shape.q.description).toContain(
      'Optional when at least one filter',
    );
    expect(metSearchCollections.description).toContain('omit q when at least one filter');
  });

  it('rejects a second geoLocation value at the input schema, naming the remedy', () => {
    // The Met search applies only the first repeated value, so a second one would
    // be silently ignored — the schema refuses it instead.
    expect(() =>
      metSearchCollections.input.parse({ q: 'painting', geoLocation: ['France', 'Spain'] }),
    ).toThrow(/geoLocation takes one location/);
  });

  // --- #54: the date window is containment; #55: geoLocation and medium take one exact value ---

  it.each(['dateBegin', 'dateEnd'] as const)(
    'states in the %s description that the whole date span must lie inside the window',
    (field) => {
      const { description } = metSearchCollections.input.shape[field];
      expect(description).toContain('whole date span');
      expect(description).toContain('objectBeginDate to objectEndDate on met_get_object');
      expect(description).toContain('a span crossing either bound is excluded');
      expect(description).toContain('a "ca." date can be stored as a 20-year span');
      expect(description).toContain('A window spanning year 0 also matches undated records');
      expect(description).toContain('null on met_get_object');
      expect(description).not.toContain('Earliest object date');
      expect(description).not.toContain('Latest object date');
    },
  );

  it('states in the geoLocation description that it takes one place, whole and case-sensitive', () => {
    const { description } = metSearchCollections.input.shape.geoLocation;
    expect(description).toContain('one place, whole and case-sensitive as the Met spells it');
    expect(description).toContain('"greece"');
    expect(description).toContain('"Gree"');
    expect(description).toContain('"|"-joined list');
    expect(description).toContain('an adjective such as "Japanese" matches nothing');
    expect(description).toContain('may show the place in none of its fields');
    expect(description).not.toContain('matched broadly');
    expect(description).not.toContain('artist nationality');
    expect(description).not.toContain('geography fields');
  });

  it('states in the medium description and the tool description that medium takes one object type (#61)', () => {
    const { description } = metSearchCollections.input.shape.medium;
    expect(description).toContain(
      'one object type, case-sensitive and spelled as the Met spells it',
    );
    expect(description).toContain('"paintings" matches nothing');
    expect(description).toContain('"Oil on canvas" matches nothing');
    expect(description).toContain('"|"-joined list ("Prints|Paintings")');
    expect(description).toContain('The filter is the evidence for a match');
    expect(description).toContain(
      'classification on met_get_object can be empty or name another type',
    );
    expect(description).toContain('counts split by medium can double-count');
    expect(description).not.toContain('Maps to the classification field');
    expect(description).not.toContain('returns an object’s classification');
    expect(metSearchCollections.description).toContain(
      'The medium parameter takes one object type',
    );
    expect(metSearchCollections.description).not.toContain('classification');
  });

  it('names only medium examples that match objects for q "*" (#61)', () => {
    /** Values `q=*` matched on 2026-11-14 (Paintings 15,266 … Watercolors 15,496; `paintings` 0). */
    const matching = new Set([
      'Paintings',
      'Drawings',
      'Prints',
      'Ceramics',
      'Sculpture',
      'Photographs',
      'Textiles',
      'Watercolors',
    ]);
    const description = String(metSearchCollections.input.shape.medium.description);
    const group = /\(e\.g\., ([^)]*)\)/.exec(description)?.[1] ?? '';
    const examples = [...group.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const joined = /\("([^"]*\|[^"]*)"\)/.exec(description)?.[1]?.split('|') ?? [];
    expect(examples.length).toBeGreaterThan(0);
    expect(joined.length).toBeGreaterThan(1);
    for (const value of [...examples, ...joined]) expect(matching).toContain(value);
  });

  it('keeps geoLocation a one-element array and medium a string: every call accepted before still is', () => {
    const parsed = metSearchCollections.input.parse({
      q: 'vase',
      geoLocation: ['greece'],
      medium: 'Prints|Paintings',
    });
    expect(parsed.geoLocation).toEqual(['greece']);
    expect(parsed.medium).toBe('Prints|Paintings');
  });

  it('passes isOnView to service', async () => {
    mockSearch.mockResolvedValue({
      total: 117,
      objectIDs: [437392, 437389, 436929],
      returned: 3,
      truncated: true,
      remaining: 114,
      nextOffset: 3,
      offset: 0,
    });

    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'Rembrandt', isOnView: true, limit: 3 });
    const result = await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ isOnView: true }),
      ctx,
      aDeadline(),
    );
    expect(result.objectIDs).toEqual([437392, 437389, 436929]);
  });

  it('format renders total, pagination fields, and object IDs', () => {
    const blocks = metSearchCollections.format!({
      total: 500,
      objectIDs: [1001, 1002],
      returned: 2,
      truncated: true,
      remaining: 498,
      nextOffset: 2,
      offset: 0,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('500');
    expect(text).toContain('1001');
    expect(text).toContain('1002');
    expect(text).toContain('truncated');
    expect(text).toContain('Remaining:** 498');
    expect(text).toContain('Next offset:** 2');
  });

  // --- #44: a zero result is (complete) at offset 0, past the end only at a nonzero offset ---

  it('format marks a zero result read from offset 0 (complete), not beyond the result set', () => {
    const blocks = metSearchCollections.format!({
      total: 0,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Returned IDs:** 0 (complete)');
    expect(text).not.toContain('offset beyond result set');
  });

  it('format marks a zero result read from a nonzero offset (offset beyond result set)', () => {
    const blocks = metSearchCollections.format!({
      total: 0,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 40,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Returned IDs:** 0 (offset beyond result set)');
    expect(text).not.toContain('(complete)');
  });

  it('format shows completion markers on the final page (not truncated, nextOffset none)', () => {
    const blocks = metSearchCollections.format!({
      total: 2,
      objectIDs: [1001, 1002],
      returned: 2,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    const text = (blocks[0] as { text: string }).text;
    // truncated: false must render an explicit marker rather than silently vanishing.
    expect(text).toContain('(complete)');
    expect(text).toContain('Next offset:** none');
    expect(text).toContain('Remaining:** 0');
  });

  // --- #12: isHighlight is a true-only opt-in ---
  // The search ignores `isHighlight=false`. Narrowing at the schema is what puts
  // the constraint in `tools/list`, so a model never builds the dead call.

  it('rejects isHighlight: false at the input schema, naming the remedy', () => {
    // The schema rejection surfaces as a bare -32602 with no recovery hint, so the
    // Zod message is the only guidance the caller gets — it has to say what to do.
    expect(() => metSearchCollections.input.parse({ q: 'sunflower', isHighlight: false })).toThrow(
      /isHighlight accepts true only — omit the filter/,
    );
  });

  it('still accepts isHighlight: true and forwards it to the service', async () => {
    mockSearch.mockResolvedValue({
      total: 3,
      objectIDs: [1, 2, 3],
      returned: 3,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'vase', isHighlight: true, limit: 20 });
    await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ isHighlight: true }),
      ctx,
      aDeadline(),
    );
  });

  it('leaves hasImages and isOnView as plain two-valued booleans', () => {
    // The search honors both arms of each.
    expect(() =>
      metSearchCollections.input.parse({ q: 'vase', hasImages: false, isOnView: false }),
    ).not.toThrow();
  });

  // --- #13, #72: whitespace-only filters are always rejected in the handler ---
  // Form-submitted blanks ("", [], [""]) normalize to unset by default (#72) and
  // restore the #13 rejections under MET_BLANK_FILTERS_AS_UNSET=false (tested below).

  const expectInvalidFilter = async (
    args: z.input<typeof metSearchCollections.input>,
    field: string,
  ) => {
    const err = await contractError(args);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_filter',
        recovery: {
          hint: 'Supply a non-blank value for the named field, or omit the optional filter entirely.',
        },
      },
    });
    expect(err.message).toContain(field);
    expect(mockSearch).not.toHaveBeenCalled();
  };

  it('rejects a whitespace-only q with invalid_filter naming the field', async () => {
    await expectInvalidFilter({ q: '   ', limit: 3 }, 'q');
  });

  it('rejects a whitespace-only medium with invalid_filter', async () => {
    await expectInvalidFilter({ q: 'sunflower', medium: '   ', limit: 3 }, 'medium');
  });

  it('asks a whitespace-only medium for an object type, not a classification (#61)', async () => {
    const message =
      'medium is blank — supply an object type such as "Paintings", or omit the filter.';
    const result = await runToolContract(metSearchCollections, { q: 'sunflower', medium: '   ' });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { message: string } }).error.message).toBe(
      message,
    );
    const text = contentText(result);
    expect(text).toContain(message);
    expect(text).not.toContain('classification');
  });

  it('rejects a geoLocation array whose only element is whitespace-only', async () => {
    await expectInvalidFilter({ q: 'sunflower', geoLocation: ['   '], limit: 3 }, 'geoLocation');
  });

  it('rejects a geoLocation array mixing a valid element with a blank one at the schema', () => {
    // geoLocation takes one element, so a blank hiding behind a valid sibling never
    // reaches the handler's blank check — the one-element cap refuses it first.
    expect(() =>
      metSearchCollections.input.parse({ q: 'sunflower', geoLocation: ['France', ''], limit: 3 }),
    ).toThrow(/geoLocation takes one location/);
  });

  it('accepts a q with meaningful content and incidental surrounding whitespace', async () => {
    mockSearch.mockResolvedValue({
      total: 97,
      objectIDs: [1],
      returned: 1,
      truncated: true,
      remaining: 96,
      nextOffset: 1,
      offset: 0,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: '  sunflower  ', limit: 1 });
    const result = await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ q: '  sunflower  ' }),
      ctx,
      aDeadline(),
    );
    expect(result.total).toBe(97);
  });

  it('leaves an omitted medium and geoLocation unaffected', async () => {
    mockSearch.mockResolvedValue({
      total: 5,
      objectIDs: [1, 2, 3, 4, 5],
      returned: 5,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'sunflower', limit: 20 });
    await metSearchCollections.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ medium: undefined, geoLocation: undefined }),
      ctx,
      aDeadline(),
    );
  });

  it('keeps invalid_date_range ahead of the blank-filter check', async () => {
    // Ordering pin: a request invalid on both counts must still report the
    // date-range fault it reports today.
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: '   ', dateBegin: 1800, limit: 3 });
    await expect(Promise.resolve(metSearchCollections.handler(input, ctx))).rejects.toMatchObject({
      data: { reason: 'invalid_date_range' },
    });
  });

  // --- #17: an exhausted offset page is distinguishable from a real final page ---

  it('echoes the resolved offset through the handler output', async () => {
    mockSearch.mockResolvedValue({
      total: 97,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 999999,
    });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'sunflower', limit: 3, offset: 999999 });
    const result = await metSearchCollections.handler(input, ctx);
    expect(result.offset).toBe(999999);
  });

  it('format marks an offset past the end distinctly, never as (complete)', () => {
    const blocks = metSearchCollections.format!({
      total: 97,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 999999,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('(complete)');
    expect(text).toContain('offset beyond result set');
    expect(text).toContain('Offset:** 999999');
  });

  it('format marks the exact offset === total boundary as past the end', () => {
    // The boundary, not merely a far-past offset: offset 97 of 97 is already exhausted.
    const blocks = metSearchCollections.format!({
      total: 97,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 97,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('(complete)');
    expect(text).toContain('offset beyond result set');
  });

  it('format still renders (truncated) on a mid-result page', () => {
    const blocks = metSearchCollections.format!({
      total: 100,
      objectIDs: [51, 52],
      returned: 2,
      truncated: true,
      remaining: 48,
      nextOffset: 52,
      offset: 50,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('(truncated)');
    expect(text).not.toContain('offset beyond result set');
    expect(text).toContain('Offset:** 50');
  });

  // --- #27: the 10,000 window adds a fourth format state ---

  it('format marks a last page that stops at the window short of total as (window end)', () => {
    const blocks = metSearchCollections.format!({
      total: 14_398,
      objectIDs: [9999, 10_000],
      returned: 2,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 9998,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('(window end)');
    expect(text).not.toContain('(complete)');
    expect(text).not.toContain('offset beyond result set');
  });

  it('format marks an offset at the window, short of total, as past the end', () => {
    const blocks = metSearchCollections.format!({
      total: 14_398,
      objectIDs: [],
      returned: 0,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 10_000,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('offset beyond result set');
    expect(text).not.toContain('(window end)');
  });

  it('format marks the final page of a total of exactly 10,000 as (complete)', () => {
    const blocks = metSearchCollections.format!({
      total: 10_000,
      objectIDs: [10_000],
      returned: 1,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 9999,
    });
    expect((blocks[0] as { text: string }).text).toContain('(complete)');
  });

  // --- #25: the keyword-only count is issued only for a filtered miss ---

  const emptyPage = {
    total: 0,
    objectIDs: [],
    returned: 0,
    truncated: false,
    remaining: 0,
    nextOffset: null,
    offset: 0,
  };

  it('an unfiltered miss does not ask for the keyword-only count', async () => {
    mockSearch.mockResolvedValue(emptyPage);
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'zzznomatch', limit: 20 });
    const result = await metSearchCollections.handler(input, ctx);

    expect(result.total).toBe(0);
    expect(getEnrichment(ctx).notice).toContain('"zzznomatch" matches no object');
    expect(mockCountKeywordMatches).not.toHaveBeenCalled();
  });

  it('a filtered miss asks for the keyword-only count once, with the keyword', async () => {
    mockSearch.mockResolvedValue(emptyPage);
    mockCountKeywordMatches.mockResolvedValue(1);
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'sunflower', hasImages: false });
    await metSearchCollections.handler(input, ctx);
    const notice = String(getEnrichment(ctx).notice);

    expect(mockCountKeywordMatches).toHaveBeenCalledExactlyOnceWith('sunflower', ctx, aDeadline());
    expect(mockCountKeywordMatches.mock.calls[0]?.[2]).toBe(mockSearch.mock.calls[0]?.[2]);
    expect(notice).toContain('matches 1 object on its own');
    expect(notice).toContain('removed every match: hasImages.');
    // No medium correction when medium was not set.
    expect(notice).not.toContain('one object type');
  });

  it('keys the zero-match notice on total 0 alone: an empty page of a nonzero total gets none', async () => {
    mockSearch.mockResolvedValue({ ...emptyPage, total: 178, offset: 178 });
    const result = await runToolContract(metSearchCollections, {
      q: 'sunflower',
      medium: 'Paintings',
      offset: 178,
    });

    const structured = structuredOf(result);
    expect(structured.notice).toBeUndefined();
    expect(contentText(result)).toContain('**Returned IDs:** 0 (offset beyond result set)');
    expect(mockCountKeywordMatches).not.toHaveBeenCalled();
  });

  it('keeps the zero-match notice on a zero result read from a nonzero offset', async () => {
    mockSearch.mockResolvedValue({ ...emptyPage, offset: 40 });
    const result = await runToolContract(metSearchCollections, { q: 'zzznomatch', offset: 40 });

    expect(structuredOf(result).notice).toContain('"zzznomatch" matches no object');
    const text = contentText(result);
    expect(text).toContain('**Returned IDs:** 0 (offset beyond result set)');
    expect(text).toContain('> The keyword "zzznomatch" matches no object');
  });

  it('delivers one notice string per response — the window disclosure alone, with no separator', async () => {
    mockSearch.mockResolvedValue({
      total: 14_398,
      objectIDs: [1, 2],
      returned: 2,
      truncated: true,
      remaining: 9998,
      nextOffset: 2,
      offset: 0,
    });
    const structured = structuredOf(
      await runToolContract(metSearchCollections, { q: 'horse', limit: 2 }),
    );

    expect(structured.notice).toBe(
      'Only the first 10,000 of 14,398 matches are reachable by paging. Narrow the search with filters or a more specific keyword to reach the rest.',
    );
  });

  // --- #50: a limit above the 500-ID page reads a 500-ID page and says so ---

  describe('limit above the 500-ID page (#50)', () => {
    const limitNotice = (limit: number) =>
      `limit ${limit} is above the 500-ID page maximum, so this page was read with limit 500; continue from nextOffset.`;
    /** A full 500-ID page of `total` matches read from `offset`, as the service returns it. */
    const fullPage = (total: number, offset = 0) => ({
      total,
      objectIDs: Array.from({ length: 500 }, (_, i) => offset + i + 1),
      returned: 500,
      truncated: true,
      remaining: Math.min(total, 10_000) - offset - 500,
      nextOffset: offset + 500,
      offset,
    });
    const sentLimit = () => (mockSearch.mock.calls[0]?.[0] as { limit: number } | undefined)?.limit;

    it('sends limit 500 for limit 600 and discloses it on both surfaces', async () => {
      mockSearch.mockResolvedValue(fullPage(3_000, 40));

      const result = await runToolContract(metSearchCollections, {
        q: 'horse',
        offset: 40,
        limit: 600,
      });

      expect(sentLimit()).toBe(500);
      const structured = structuredOf(result);
      expect(structured.returned).toBe(500);
      expect(structured.nextOffset).toBe(540);
      expect(structured.notice).toBe(limitNotice(600));
      expect(contentText(result)).toContain(`> ${limitNotice(600)}`);
    });

    it('repairs limit "600" to 600 and reads it the same way', async () => {
      mockSearch.mockResolvedValue(fullPage(3_000));

      const result = await runToolContract(metSearchCollections, {
        q: 'horse',
        limit: '600',
      } as unknown as z.input<typeof metSearchCollections.input>);

      expect(sentLimit()).toBe(500);
      expect(structuredOf(result).notice).toBe(limitNotice(600));
    });

    it('joins the limit and window disclosures in one notice string, limit first', async () => {
      mockSearch.mockResolvedValue(fullPage(14_398));

      const result = await runToolContract(metSearchCollections, { q: 'horse', limit: 10_000 });

      expect(sentLimit()).toBe(500);
      expect(structuredOf(result).notice).toBe(
        `${limitNotice(10_000)} Only the first 10,000 of 14,398 matches are reachable by paging. Narrow the search with filters or a more specific keyword to reach the rest.`,
      );
    });

    it('adds no notice when the page served is the last one: the cap withheld nothing', async () => {
      mockSearch.mockResolvedValue({
        total: 700,
        objectIDs: Array.from({ length: 200 }, (_, i) => 501 + i),
        returned: 200,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 500,
      });

      const result = await runToolContract(metSearchCollections, {
        q: 'horse',
        offset: 500,
        limit: 600,
      });

      expect(sentLimit()).toBe(500);
      expect(structuredOf(result).notice).toBeUndefined();
    });

    it('leaves limit 500 unchanged: sent as is, no notice', async () => {
      mockSearch.mockResolvedValue(fullPage(3_000));

      const result = await runToolContract(metSearchCollections, { q: 'horse', limit: 500 });

      expect(sentLimit()).toBe(500);
      expect(structuredOf(result).notice).toBeUndefined();
    });

    it.each([10_001, 40_000])(
      'sends limit 500 for limit %i and discloses it: there is no ceiling (#57)',
      async (limit) => {
        mockSearch.mockResolvedValue(fullPage(3_000));

        const result = await runToolContract(metSearchCollections, { q: 'horse', limit });

        expect(sentLimit()).toBe(500);
        expect(structuredOf(result).returned).toBe(500);
        expect(structuredOf(result).notice).toBe(limitNotice(limit));
      },
    );

    it.each([0, -1, 1.5, 'abc', true])(
      'still rejects limit %j at the schema, before any search',
      async (limit) => {
        const result = await runToolContract(metSearchCollections, {
          q: 'horse',
          limit,
        } as unknown as z.input<typeof metSearchCollections.input>);

        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it('states the 500-ID page, and no ceiling, in the limit and notice descriptions', () => {
      const { description } = metSearchCollections.input.shape.limit;
      expect(description).toContain('a larger value reads a 500-ID page');
      expect(description).not.toContain('up to 10,000');
      expect(metSearchCollections.enrichment?.notice?.description).toContain('500-ID page');
    });

    /**
     * The wiring of the shared `limit` mechanism, whose full table lives in
     * tests/tools/page-limit.test.ts. Each case loads the tool fresh
     * and parses the config as `setup()` does, after import.
     */
    describe('MET_CLAMP_LIMITS (#57)', () => {
      interface CounterAdd {
        attributes: unknown;
        name: string;
        value: number;
      }

      async function loadTool(clampLimits?: string) {
        vi.resetModules();
        if (clampLimits !== undefined) vi.stubEnv('MET_CLAMP_LIMITS', clampLimits);
        const added: CounterAdd[] = [];
        vi.doMock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
          ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
          createCounter: (name: string) => ({
            add: (value: number, attributes: unknown) => added.push({ name, value, attributes }),
          }),
        }));
        const { metSearchCollections: tool } = await import(
          '@/mcp-server/tools/definitions/met-search-collections.tool.js'
        );
        const { getServerConfig } = await import('@/config/server-config.js');
        getServerConfig();
        return {
          added,
          advertisedLimit: () =>
            (
              tool.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' })
                .properties as Record<string, unknown>
            ).limit,
          call: (limit: number) => runToolContract(tool, { q: 'horse', limit }),
        };
      }

      afterEach(() => {
        vi.doUnmock('@cyanheads/mcp-ts-core/utils');
        vi.unstubAllEnvs();
      });

      it('advertises limit with no maximum by default', async () => {
        const { advertisedLimit } = await loadTool();

        expect(advertisedLimit()).toEqual({
          type: 'integer',
          minimum: 1,
          default: 20,
          description: expect.stringContaining('a larger value reads a 500-ID page'),
        });
      });

      it('counts a call made with a clamped limit on met.limit.clamped for met_search_collections, and none at 500', async () => {
        mockSearch.mockResolvedValue(fullPage(3_000));
        const { added, call } = await loadTool();

        await call(500);
        expect(added).toEqual([]);

        await call(10_001);
        expect(sentLimit()).toBe(500);
        expect(added).toEqual([
          {
            name: 'met.limit.clamped',
            value: 1,
            attributes: { 'mcp.tool.name': 'met_search_collections' },
          },
        ]);
      });

      it('counts a clamped call when its page limit is set, before the search, so a failed search still counts', async () => {
        mockSearch.mockRejectedValue(new Error('Met search failed'));
        const { added, call } = await loadTool();

        expect((await call(10_001)).isError).toBe(true);
        expect(added).toEqual([
          {
            name: 'met.limit.clamped',
            value: 1,
            attributes: { 'mcp.tool.name': 'met_search_collections' },
          },
        ]);
      });

      it('with MET_CLAMP_LIMITS=false advertises maximum 500 and rejects limit 501 before any search', async () => {
        mockSearch.mockResolvedValue(fullPage(3_000));
        const { added, advertisedLimit, call } = await loadTool('false');

        expect(advertisedLimit()).toEqual({
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 20,
          description:
            'Maximum number of object IDs to return in this page, at most 500, the Met search maximum; continue from nextOffset. Paging reaches only the first 10,000 matches, so a page that would cross 10,000 is cut short there.',
        });
        const rejected = await call(501);
        expect(rejected.isError).toBe(true);
        expect((rejected.structuredContent as { error: { code: number } }).error.code).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
        expect(mockSearch).not.toHaveBeenCalled();

        await call(500);
        expect(sentLimit()).toBe(500);
        expect(added).toEqual([]);
      });
    });
  });

  // --- #44: every success echoes the applied query as effectiveQuery ---

  describe('effectiveQuery', () => {
    const page = {
      total: 3,
      objectIDs: [1, 2, 3],
      returned: 3,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    };

    it('echoes q and the filters set, in schema order, on both surfaces', async () => {
      mockSearch.mockResolvedValue(page);
      const result = await runToolContract(metSearchCollections, {
        departmentId: 11,
        q: 'sunflower',
        medium: 'Paintings',
      });

      const echo = 'q="sunflower", medium="Paintings", departmentId=11';
      expect(structuredOf(result).effectiveQuery).toBe(echo);
      expect(readMarkdownText(contentText(result))).toContain(`Query: ${echo}`);
    });

    it('echoes every filter, JSON-encoded, and never limit or offset', async () => {
      mockSearch.mockResolvedValue({ ...page, offset: 40, truncated: false });
      const result = await runToolContract(metSearchCollections, {
        dateEnd: 1800,
        q: 'vase',
        hasImages: true,
        isHighlight: true,
        isOnView: false,
        medium: 'Ceramics',
        departmentId: 11,
        geoLocation: ['France'],
        dateBegin: -500,
        matchField: 'title',
        limit: 7,
        offset: 40,
      });

      const echo =
        'q="vase", matchField="title", hasImages=true, isHighlight=true, isOnView=false, medium="Ceramics", departmentId=11, geoLocation=["France"], dateBegin=-500, dateEnd=1800';
      expect(structuredOf(result).effectiveQuery).toBe(echo);
      expect(readMarkdownText(contentText(result))).toContain(`Query: ${echo}`);
      expect(contentText(result)).not.toContain('limit=');
      expect(contentText(result)).not.toContain('offset=');
    });

    it('echoes q as sent: surrounding whitespace kept, quotes escaped, one line', async () => {
      mockSearch.mockResolvedValue(page);
      const result = await runToolContract(metSearchCollections, { q: ' Van "Gogh"\nletters ' });

      const echo = 'q=" Van \\"Gogh\\"\\nletters "';
      expect(structuredOf(result).effectiveQuery).toBe(echo);
      expect(readMarkdownText(contentText(result))).toContain(`Query: ${echo}`);
    });

    it('echoes on the zero, window, and offset-beyond paths alike', async () => {
      mockSearch.mockResolvedValueOnce(emptyPage);
      mockSearch.mockResolvedValueOnce({
        ...page,
        total: 14_398,
        truncated: true,
        remaining: 9997,
      });
      mockSearch.mockResolvedValueOnce({ ...emptyPage, total: 97, offset: 97 });

      for (const args of [{ q: 'zzznomatch' }, { q: 'horse' }, { q: 'sunflower', offset: 97 }]) {
        const result = await runToolContract(metSearchCollections, args);
        expect(structuredOf(result).effectiveQuery).toBe(`q="${args.q}"`);
        expect(readMarkdownText(contentText(result))).toContain(`Query: q="${args.q}"`);
      }
    });

    it('is declared optional in the enrichment block', () => {
      const field = metSearchCollections.enrichment?.effectiveQuery;
      expect(field?.safeParse(undefined).success).toBe(true);
    });
  });

  it('a non-empty filtered page never asks for the keyword-only count', async () => {
    mockSearch.mockResolvedValue({ ...emptyPage, total: 3, objectIDs: [1, 2, 3], returned: 3 });
    const ctx = createMockContext({ errors: metSearchCollections.errors });
    const input = metSearchCollections.input.parse({ q: 'vase', medium: 'Ceramics' });
    await metSearchCollections.handler(input, ctx);

    expect(mockCountKeywordMatches).not.toHaveBeenCalled();
  });

  // --- inputAliases: `query` and `keyword` reach the declared `q` ---
  // The rewrite happens in parseToolArguments, above the handler, so the only
  // seam that exercises it is the full tool contract.

  describe('input aliases', () => {
    const page = {
      total: 3,
      objectIDs: [1, 2, 3],
      returned: 3,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    };

    /**
     * An alias is an off-schema key by construction, so the runner's typed
     * argument parameter cannot express one — the cast is what lets the test
     * send the arguments a client actually sends.
     */
    const call = (args: Record<string, unknown>) =>
      runToolContract(
        metSearchCollections,
        args as unknown as z.input<typeof metSearchCollections.input>,
      );

    const textOf = contentText;

    it.each(['query', 'keyword'])('rewrites %s to q before validation', async (alias) => {
      mockSearch.mockResolvedValue(page);
      const result = await call({ [alias]: 'sunflower', limit: 3 });

      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ q: 'sunflower' }),
        expect.anything(),
        aDeadline(),
      );
      // Both consumption surfaces carry the page, not just structuredContent.
      expect((result.structuredContent as { total: number }).total).toBe(3);
      expect(textOf(result)).toContain('**Total matches:** 3');
    });

    it('leaves a declared q alone when an alias is sent alongside it', async () => {
      mockSearch.mockResolvedValue(page);
      const result = await call({ q: 'sunflower', query: 'tulip', limit: 3 });

      // A rewrite applies only when the target is absent, so the call is rejected
      // rather than silently choosing, and the hint names `query` as q's alias.
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('query is an alias of q; send one of them, not both.');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('still rejects an undeclared key that maps to no alias', async () => {
      const result = await call({ q: 'sunflower', sortBy: 'relevance', limit: 3 });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('sortBy');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('rejects a missing q without filters as missing_query naming q, "*", and filters (#86)', async () => {
      const result = await call({ limit: 3 });

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as {
          error: { code: number; data: { reason: string; recovery: { hint: string } } };
        }
      ).error;
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('missing_query');
      expect(error.data.recovery.hint).toContain('"*"');
      expect(error.data.recovery.hint).toContain('departmentId');
      expect(readMarkdownText(contentText(result))).toContain(error.data.recovery.hint);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('delivers a zero result through an alias as a success on both surfaces (#44)', async () => {
      mockSearch.mockResolvedValue({
        total: 0,
        objectIDs: [],
        returned: 0,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 0,
      });
      const result = await call({ keyword: 'zzznomatch', limit: 3 });

      const structured = structuredOf(result);
      expect(structured.total).toBe(0);
      expect(structured.notice).not.toContain('met_list_departments');
      expect(structured.effectiveQuery).toBe('q="zzznomatch"');
      expect(textOf(result)).toContain('> The keyword "zzznomatch" matches no object');
      expect(textOf(result)).not.toContain('no_results');
    });
  });

  interface CounterAdd {
    attributes: unknown;
    name: string;
    value: number;
  }

  /**
   * Reload `metSearchCollections` and `serverInputOptions` under an optional
   * `MET_BLANK_FILTERS_AS_UNSET` env value, capturing `createCounter` adds.
   */
  async function loadToolWithBlankFilterMode(blankFiltersAsUnset?: string) {
    vi.resetModules();
    if (blankFiltersAsUnset !== undefined) {
      vi.stubEnv('MET_BLANK_FILTERS_AS_UNSET', blankFiltersAsUnset);
    }
    const added: CounterAdd[] = [];
    vi.doMock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
      createCounter: (name: string) => ({
        add: (value: number, attributes: unknown) => added.push({ name, value, attributes }),
      }),
    }));
    const { getServerConfig, serverInputOptions } = await import('@/config/server-config.js');
    const { metSearchCollections: tool } = await import(
      '@/mcp-server/tools/definitions/met-search-collections.tool.js'
    );
    getServerConfig();
    return {
      added,
      tool,
      call: (args: Record<string, unknown>) =>
        runToolContract(tool, args as unknown as z.input<typeof tool.input>, {
          input: serverInputOptions,
        }),
    };
  }

  // --- #72: MET_BLANK_FILTERS_AS_UNSET handles form-submitted blanks ---

  describe('MET_BLANK_FILTERS_AS_UNSET (#72)', () => {
    const hitPage = {
      total: 2,
      objectIDs: [101, 102],
      returned: 2,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    };

    const loadTool = loadToolWithBlankFilterMode;

    afterEach(() => {
      vi.doUnmock('@cyanheads/mcp-ts-core/utils');
      vi.unstubAllEnvs();
    });

    it.each([
      ['medium: ""', { q: 'armor', medium: '' }],
      ['geoLocation: []', { q: 'armor', geoLocation: [] }],
      ['geoLocation: [""]', { q: 'armor', geoLocation: [''] }],
      ['alias query with blank medium', { query: 'armor', medium: '' }],
      [
        'combined blanks with real departmentId',
        { q: 'armor', medium: '', geoLocation: [''], matchField: '', departmentId: 4 },
      ],
    ])(
      'by default normalizes %s to unset, omits from search and echo, and counts met.filter.blank_unset',
      async (_label, args) => {
        mockSearch.mockResolvedValue(hitPage);
        const { added, call } = await loadTool();

        const result = await call(args);
        const structured = structuredOf(result);
        const expectedEcho = 'departmentId' in args ? 'q="armor", departmentId=4' : 'q="armor"';
        expect(structured.effectiveQuery).toBe(expectedEcho);
        expect(readMarkdownText(contentText(result))).toContain(`Query: ${expectedEcho}`);
        expect(mockSearch).toHaveBeenCalledWith(
          expect.objectContaining({
            q: 'armor',
            medium: undefined,
            geoLocation: undefined,
            matchField: undefined,
          }),
          expect.anything(),
          aDeadline(),
        );
        expect(added).toEqual([
          {
            name: 'met.filter.blank_unset',
            value: 1,
            attributes: { 'mcp.tool.name': 'met_search_collections' },
          },
        ]);
      },
    );

    it('lets framework blank_as_absent omit matchField: "" and geoLocation: "" without incrementing met.filter.blank_unset', async () => {
      mockSearch.mockResolvedValue(hitPage);
      const { added, call } = await loadTool();

      const result = await call({ q: 'armor', matchField: '', geoLocation: '' });
      expect(structuredOf(result).effectiveQuery).toBe('q="armor"');
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          q: 'armor',
          matchField: undefined,
          geoLocation: undefined,
        }),
        expect.anything(),
        aDeadline(),
      );
      expect(added).toEqual([]);
    });

    it('omits normalized blanks from zero-match notices so they never trigger keyword count or filter blame', async () => {
      mockSearch.mockResolvedValue(emptyPage);
      const { call } = await loadTool();

      const result = await call({ q: 'zzznomatch', medium: '', geoLocation: [''], matchField: '' });
      const structured = structuredOf(result);
      expect(structured.effectiveQuery).toBe('q="zzznomatch"');
      expect(structured.notice).toBe(
        'The keyword "zzznomatch" matches no object in the collection. Try a different, broader, or differently spelled keyword.',
      );
      expect(mockCountKeywordMatches).not.toHaveBeenCalled();
    });

    it('does not count met.filter.blank_unset when earlier validation rejects the call', async () => {
      const { added, call } = await loadTool();

      for (const args of [
        { q: 'armor', medium: '', dateBegin: 1800 },
        { q: '   ', medium: '' },
        { q: 'armor', medium: '', geoLocation: ['   '] },
        { q: 'armor', medium: '', departmentId: 999 },
      ]) {
        const result = await call(args);
        expect(result.isError).toBe(true);
      }
      expect(added).toEqual([]);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('with MET_BLANK_FILTERS_AS_UNSET=false restores #13 invalid_filter and schema rejections', async () => {
      const { added, call } = await loadTool('false');

      for (const [args, messagePart] of [
        [
          { q: 'armor', medium: '' },
          'medium is blank — supply an object type such as "Paintings", or omit the filter.',
        ],
        [
          { q: 'armor', geoLocation: [] },
          'geoLocation is an empty array — supply at least one location, or omit the filter.',
        ],
        [
          { q: 'armor', geoLocation: [''] },
          'geoLocation contains a blank entry — every value must be a non-blank location name.',
        ],
      ] as const) {
        const result = await call(args);
        expect(result.isError).toBe(true);
        const err = (
          result.structuredContent as {
            error: { code: number; message: string; data: { reason: string } };
          }
        ).error;
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data.reason).toBe('invalid_filter');
        expect(err.message).toBe(messagePart);
        const text = contentText(result);
        expect(text).toContain(messagePart);
        expect(text).not.toContain('classification');
      }

      for (const args of [
        { q: 'armor', matchField: '' },
        { q: 'armor', geoLocation: '' },
      ]) {
        const result = await call(args);
        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
      }
      expect(added).toEqual([]);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it.each([undefined, 'false'] as const)(
      'MET_BLANK_FILTERS_AS_UNSET=%s preserves non-empty q, whitespace, multi-location, unknown matchField rejections, and string_as_array/string_as_option repairs',
      async (env) => {
        mockSearch.mockResolvedValue(hitPage);
        const { call } = await loadTool(env);

        for (const args of [
          { q: '' },
          { query: '' },
          { keyword: '' },
          { q: '   ' },
          { q: 'armor', medium: '   ' },
          { q: 'armor', geoLocation: ['   '] },
          { q: 'armor', geoLocation: ['France', ''] },
          { q: 'armor', geoLocation: ['France', 'Egypt'] },
          { q: 'armor', matchField: 'subject' },
        ]) {
          const result = await call(args);
          expect(result.isError, JSON.stringify(args)).toBe(true);
        }
        expect(mockSearch).not.toHaveBeenCalled();

        const repaired = await call({
          q: 'armor',
          geoLocation: 'France',
          matchField: 'Title',
        });
        expect(structuredOf(repaired).effectiveQuery).toBe(
          'q="armor", matchField="title", geoLocation=["France"]',
        );
        expect(mockSearch).toHaveBeenCalledWith(
          expect.objectContaining({
            q: 'armor',
            matchField: 'title',
            geoLocation: ['France'],
          }),
          expect.anything(),
          aDeadline(),
        );
      },
    );

    it('keeps tools/list inputSchema byte-identical across both modes', async () => {
      const { tool: enabledTool } = await loadTool();
      const { tool: disabledTool } = await loadTool('false');
      const toSchema = (t: typeof enabledTool) =>
        JSON.stringify(t.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }));
      expect(toSchema(enabledTool)).toBe(toSchema(disabledTool));
    });

    it.each([undefined, 'false'] as const)(
      'MET_BLANK_FILTERS_AS_UNSET=%s preserves blank/null q rejections with filters and input repairs (characterization)',
      async (env) => {
        mockSearch.mockResolvedValue(hitPage);
        const { added, call } = await loadTool(env);

        for (const args of [
          { q: '' },
          { q: '', departmentId: 11 },
          { query: '', departmentId: 11 },
          { keyword: '', departmentId: 11 },
          { q: null, departmentId: 11 },
        ]) {
          const result = await call(args);
          expect(result.isError, JSON.stringify(args)).toBe(true);
          const err = (
            result.structuredContent as { error: { code: number; data: { reason: string } } }
          ).error;
          expect(err.code, JSON.stringify(args)).toBe(JsonRpcErrorCode.InvalidParams);
          expect(err.data.reason, JSON.stringify(args)).toBe('invalid_arguments');
        }

        const wsResult = await call({ q: '   ', departmentId: 11 });
        expect(wsResult.isError).toBe(true);
        expect(
          (wsResult.structuredContent as { error: { code: number; data: { reason: string } } })
            .error,
        ).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_filter' },
        });
        expect(mockSearch).not.toHaveBeenCalled();
        expect(mockGetValidDepartmentIds).not.toHaveBeenCalled();
        expect(added).toEqual([]);

        // Case-style aliases, representation repairs, and null_as_absent on optional fields.
        const repaired = await call({
          Q: 123,
          department_id: '11',
          hasImages: 'true',
          isOnView: 'false',
          matchField: ' title ',
          geoLocation: 'France',
          medium: null,
          limit: '5',
          offset: '0',
        });
        expect(structuredOf(repaired).effectiveQuery).toBe(
          'q="123", matchField="title", hasImages=true, isOnView=false, departmentId=11, geoLocation=["France"]',
        );
        expect(mockSearch).toHaveBeenCalledWith(
          expect.objectContaining({
            q: '123',
            matchField: 'title',
            hasImages: true,
            isOnView: false,
            departmentId: 11,
            geoLocation: ['France'],
            medium: undefined,
            limit: 5,
            offset: 0,
          }),
          expect.anything(),
          aDeadline(),
        );
      },
    );
  });

  // --- #86: filter-only searches without q ---

  describe('filter-only searches without q (#86)', () => {
    /** Live-captured Met Collection API v1.1 responses (2027-01-01). */
    const FIXTURE_DEPT11_1600_1700 = {
      total: 476,
      objectIDs: [435590, 435596, 435597, 435598, 435624],
      returned: 5,
      truncated: true,
      remaining: 471,
      nextOffset: 5,
      offset: 0,
    };
    const FIXTURE_DEPT11_HAS_IMAGES_FALSE = {
      total: 3,
      objectIDs: [436184, 834145, 899200],
      returned: 3,
      truncated: false,
      remaining: 0,
      nextOffset: null,
      offset: 0,
    };
    const FIXTURE_DEPT11_IS_ON_VIEW_FALSE = {
      total: 1528,
      objectIDs: [189655, 189656, 435570, 435572, 435573],
      returned: 5,
      truncated: true,
      remaining: 1523,
      nextOffset: 5,
      offset: 0,
    };
    const STAR_COLLECTION_TOTAL = 537_627;

    const MISSING_QUERY_RECOVERY =
      'Provide q (a keyword, or "*" for the whole collection) or at least one filter (departmentId, medium, geoLocation, dateBegin/dateEnd, hasImages, isHighlight, or isOnView).';

    const loadTool = loadToolWithBlankFilterMode;

    afterEach(() => {
      vi.doUnmock('@cyanheads/mcp-ts-core/utils');
      vi.unstubAllEnvs();
    });

    it('declares missing_query in errors[] with ValidationError and warning severity', () => {
      const entry = metSearchCollections.errors?.find((e) => e.reason === 'missing_query');
      expect(entry).toEqual({
        reason: 'missing_query',
        code: JsonRpcErrorCode.ValidationError,
        when: 'q is omitted and no filter other than matchField is set (including after blank optional filters normalize to unset).',
        recovery: MISSING_QUERY_RECOVERY,
        severity: 'warning',
      });
    });

    it.each([
      ['departmentId', { departmentId: 11 }, 'q="*", departmentId=11', 1],
      ['medium', { medium: 'Paintings' }, 'q="*", medium="Paintings"', 0],
      ['geoLocation', { geoLocation: ['Greece'] }, 'q="*", geoLocation=["Greece"]', 0],
      [
        'dateBegin/dateEnd (1600–1700)',
        { dateBegin: 1600, dateEnd: 1700 },
        'q="*", dateBegin=1600, dateEnd=1700',
        0,
      ],
      ['dateBegin/dateEnd (0–0)', { dateBegin: 0, dateEnd: 0 }, 'q="*", dateBegin=0, dateEnd=0', 0],
      ['hasImages: true', { hasImages: true }, 'q="*", hasImages=true', 0],
      ['hasImages: false', { hasImages: false }, 'q="*", hasImages=false', 0],
      ['isOnView: true', { isOnView: true }, 'q="*", isOnView=true', 0],
      ['isOnView: false', { isOnView: false }, 'q="*", isOnView=false', 0],
      ['isHighlight: true', { isHighlight: true }, 'q="*", isHighlight=true', 0],
    ] as const)(
      'omitted q with %s matches explicit q: "*" byte-for-byte with 1 search call',
      async (_label, filterArgs, expectedEcho, expectedDeptCalls) => {
        mockSearch.mockResolvedValue(FIXTURE_DEPT11_1600_1700);

        const omitted = await runToolContract(
          metSearchCollections,
          filterArgs as z.input<typeof metSearchCollections.input>,
        );
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect(mockGetValidDepartmentIds).toHaveBeenCalledTimes(expectedDeptCalls);
        expect(mockSearch).toHaveBeenLastCalledWith(
          expect.objectContaining({ q: '*', ...filterArgs }),
          expect.anything(),
          aDeadline(),
        );

        const explicit = await runToolContract(metSearchCollections, {
          q: '*',
          ...filterArgs,
        } as z.input<typeof metSearchCollections.input>);
        expect(mockSearch).toHaveBeenCalledTimes(2);
        expect(mockGetValidDepartmentIds).toHaveBeenCalledTimes(expectedDeptCalls * 2);

        expect(omitted.isError).toBeFalsy();
        expect(omitted.structuredContent).toEqual(explicit.structuredContent);
        expect(omitted.content).toEqual(explicit.content);
        expect(structuredOf(omitted).effectiveQuery).toBe(expectedEcho);
        expect(readMarkdownText(contentText(omitted))).toContain(`Query: ${expectedEcho}`);
      },
    );

    it.each([
      [
        'dept 11 + dates 1600–1700',
        { departmentId: 11, dateBegin: 1600, dateEnd: 1700, limit: 5 },
        FIXTURE_DEPT11_1600_1700,
        'q="*", departmentId=11, dateBegin=1600, dateEnd=1700',
      ],
      [
        'dept 11 + hasImages: false',
        { departmentId: 11, hasImages: false, limit: 5 },
        FIXTURE_DEPT11_HAS_IMAGES_FALSE,
        'q="*", hasImages=false, departmentId=11',
      ],
      [
        'dept 11 + isOnView: false',
        { departmentId: 11, isOnView: false, limit: 5 },
        FIXTURE_DEPT11_IS_ON_VIEW_FALSE,
        'q="*", isOnView=false, departmentId=11',
      ],
      [
        'dept 11 + matchField: title',
        { departmentId: 11, matchField: 'title', limit: 5 },
        FIXTURE_DEPT11_1600_1700,
        'q="*", matchField="title", departmentId=11',
      ],
    ] as const)(
      'omitted q combination (%s) matches explicit q: "*" across both surfaces',
      async (_label, args, fixture, expectedEcho) => {
        mockSearch.mockResolvedValue(fixture);

        const omitted = await runToolContract(
          metSearchCollections,
          args as z.input<typeof metSearchCollections.input>,
        );
        const explicit = await runToolContract(metSearchCollections, { q: '*', ...args } as z.input<
          typeof metSearchCollections.input
        >);

        expect(omitted.structuredContent).toEqual(explicit.structuredContent);
        expect(omitted.content).toEqual(explicit.content);
        expect(structuredOf(omitted).effectiveQuery).toBe(expectedEcho);
        expect(structuredOf(omitted).total).toBe(fixture.total);
        expect(structuredOf(omitted).objectIDs).toEqual(fixture.objectIDs);
      },
    );

    it('matches explicit q: "*" on cap reached (10,000 window), limit clamping, offset past end, date clamping, and dept 7/17', async () => {
      // 1. Over-500 limit + 10,000 window
      const bigPage = {
        total: 15_266,
        objectIDs: Array.from({ length: 500 }, (_, i) => i + 1),
        returned: 500,
        truncated: true,
        remaining: 9_500,
        nextOffset: 500,
        offset: 0,
      };
      mockSearch.mockResolvedValue(bigPage);
      const bigOmitted = await runToolContract(metSearchCollections, {
        medium: 'Paintings',
        limit: 600,
      });
      const bigExplicit = await runToolContract(metSearchCollections, {
        q: '*',
        medium: 'Paintings',
        limit: 600,
      });
      expect(bigOmitted.structuredContent).toEqual(bigExplicit.structuredContent);
      expect(bigOmitted.content).toEqual(bigExplicit.content);
      expect(structuredOf(bigOmitted).notice).toContain('read with limit 500');
      expect(structuredOf(bigOmitted).notice).toContain('first 10,000 of 15,266');

      // 2. Offset past the end
      const pastEnd = {
        total: 476,
        objectIDs: [],
        returned: 0,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 500,
      };
      mockSearch.mockResolvedValue(pastEnd);
      const pastOmitted = await runToolContract(metSearchCollections, {
        departmentId: 11,
        dateBegin: 1600,
        dateEnd: 1700,
        offset: 500,
      });
      const pastExplicit = await runToolContract(metSearchCollections, {
        q: '*',
        departmentId: 11,
        dateBegin: 1600,
        dateEnd: 1700,
        offset: 500,
      });
      expect(pastOmitted.structuredContent).toEqual(pastExplicit.structuredContent);
      expect(pastOmitted.content).toEqual(pastExplicit.content);
      expect(contentText(pastOmitted)).toContain('offset beyond result set');
      expect(mockCountKeywordMatches).not.toHaveBeenCalled();

      // 3. 32-bit date clamping
      mockSearch.mockResolvedValue(FIXTURE_DEPT11_HAS_IMAGES_FALSE);
      const clampOmitted = await runToolContract(metSearchCollections, {
        dateBegin: -3_000_000_000,
        dateEnd: 3_000_000_000,
      });
      const clampExplicit = await runToolContract(metSearchCollections, {
        q: '*',
        dateBegin: -3_000_000_000,
        dateEnd: 3_000_000_000,
      });
      expect(clampOmitted.structuredContent).toEqual(clampExplicit.structuredContent);
      expect(clampOmitted.content).toEqual(clampExplicit.content);
      expect(structuredOf(clampOmitted).effectiveQuery).toBe(
        'q="*", dateBegin=-2147483648, dateEnd=2147483647',
      );

      // 4. Department 7/17 combined-set filtering
      const combinedPage = {
        total: 165,
        objectIDs: [464100, 467638, 464101],
        returned: 3,
        truncated: true,
        remaining: 162,
        nextOffset: 3,
        offset: 0,
      };
      mockSearch.mockResolvedValue(combinedPage);
      mockKeepDepartmentMembers.mockResolvedValue([467638]);
      const dept7Omitted = await runToolContract(metSearchCollections, {
        departmentId: 7,
        limit: 3,
      });
      const dept7Explicit = await runToolContract(metSearchCollections, {
        q: '*',
        departmentId: 7,
        limit: 3,
      });
      expect(dept7Omitted.structuredContent).toEqual(dept7Explicit.structuredContent);
      expect(dept7Omitted.content).toEqual(dept7Explicit.content);
      expect(structuredOf(dept7Omitted).objectIDs).toEqual([467638]);
      expect(structuredOf(dept7Omitted).notice).toContain('departments 7 (The Cloisters)');
    });

    it('normalizes form-blank sibling filters alongside an active filter when q is omitted', async () => {
      mockSearch.mockResolvedValue(FIXTURE_DEPT11_1600_1700);
      const { added, call } = await loadTool();

      const omitted = await call({ departmentId: 11, medium: '', geoLocation: [''] });
      expect(added).toEqual([
        {
          name: 'met.filter.blank_unset',
          value: 1,
          attributes: { 'mcp.tool.name': 'met_search_collections' },
        },
      ]);
      const explicit = await call({ q: '*', departmentId: 11, medium: '', geoLocation: [''] });

      expect(omitted.structuredContent).toEqual(explicit.structuredContent);
      expect(omitted.content).toEqual(explicit.content);
      expect(structuredOf(omitted).effectiveQuery).toBe('q="*", departmentId=11');
    });

    it.each([
      ['empty object', {}],
      ['paging only', { limit: 10, offset: 5 }],
      ['matchField: title', { matchField: 'title' }],
      ['matchField: tags', { matchField: 'tags' }],
      ['matchField: artistOrCulture', { matchField: 'artistOrCulture' }],
      ['form-blank medium: ""', { medium: '' }],
      ['form-blank geoLocation: []', { geoLocation: [] }],
      ['form-blank geoLocation: [""]', { geoLocation: [''] }],
      ['form-blank geoLocation: ""', { geoLocation: '' }],
      ['form-blank matchField: ""', { matchField: '' }],
      ['all form blanks together', { medium: '', geoLocation: [''], matchField: '' }],
    ] as const)(
      'fails missing_query with 0 upstream calls and 0 blank_unset increments for %s',
      async (_label, args) => {
        const { added, call } = await loadTool();

        const result = await call(args);
        expect(result.isError).toBe(true);
        const error = (
          result.structuredContent as {
            error: {
              code: number;
              message: string;
              data: { reason: string; recovery: { hint: string } };
            };
          }
        ).error;
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'missing_query',
            recovery: { hint: MISSING_QUERY_RECOVERY },
          },
        });
        const rawText = contentText(result);
        expect(rawText).toContain('`*`');
        expect(rawText).not.toContain('\\*');
        const readBack = readMarkdownText(rawText);
        expect(readBack).toContain(error.message);
        expect(readBack).toContain(`Recovery: ${MISSING_QUERY_RECOVERY}`);
        expect(readBack).toContain('reason missing_query');
        expect(mockSearch).not.toHaveBeenCalled();
        expect(mockGetValidDepartmentIds).not.toHaveBeenCalled();
        expect(mockCountKeywordMatches).not.toHaveBeenCalled();
        expect(added).toEqual([]);
      },
    );

    it('preserves error precedence when q is omitted', async () => {
      const { added, call } = await loadTool();
      const expectValidationReason = async (
        invoke: typeof call,
        cases: readonly Record<string, unknown>[],
        reason: string,
      ) => {
        for (const args of cases) {
          const res = await invoke(args);
          expect(res.isError, JSON.stringify(args)).toBe(true);
          expect(
            (res.structuredContent as { error: { code: number; data: { reason: string } } }).error,
            JSON.stringify(args),
          ).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            data: { reason },
          });
        }
      };

      // 1. invalid_date_range wins over missing_query, blank filters, and invalid_department
      await expectValidationReason(
        call,
        [
          { dateBegin: 1600 },
          { dateEnd: 1700 },
          { dateBegin: 1700, dateEnd: 1600 },
          { dateBegin: 1600, medium: '' },
          { dateBegin: 1700, dateEnd: 1600, departmentId: 9999 },
        ],
        'invalid_date_range',
      );

      // 2. invalid_filter wins over missing_query for whitespace-only filters
      await expectValidationReason(
        call,
        [{ medium: '   ' }, { geoLocation: ['   '] }],
        'invalid_filter',
      );

      // 3. invalid_department runs after missing_query and before recordBlankFiltersUnset
      await expectValidationReason(
        call,
        [{ departmentId: 9999 }, { departmentId: 9999, medium: '' }],
        'invalid_department',
      );
      expect(added).toEqual([]);
      expect(mockSearch).not.toHaveBeenCalled();

      // 4. Under MET_BLANK_FILTERS_AS_UNSET=false, form blanks fail invalid_filter (not missing_query)
      const strict = await loadTool('false');
      await expectValidationReason(
        strict.call,
        [{ medium: '' }, { geoLocation: [] }, { geoLocation: [''] }],
        'invalid_filter',
      );
      expect(strict.added).toEqual([]);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('matches explicit q: "*" on zero-match filtered searches and calls countKeywordMatches("*")', async () => {
      mockSearch.mockResolvedValue(emptyPage);
      mockCountKeywordMatches.mockResolvedValue(STAR_COLLECTION_TOTAL);

      const omitted = await runToolContract(metSearchCollections, { medium: 'Painting' });
      expect(mockCountKeywordMatches).toHaveBeenCalledExactlyOnceWith(
        '*',
        expect.anything(),
        aDeadline(),
      );
      expect(mockCountKeywordMatches.mock.calls[0]?.[2]).toBe(mockSearch.mock.calls[0]?.[2]);

      const explicit = await runToolContract(metSearchCollections, { q: '*', medium: 'Painting' });
      expect(omitted.structuredContent).toEqual(explicit.structuredContent);
      expect(omitted.content).toEqual(explicit.content);
      expect(structuredOf(omitted).effectiveQuery).toBe('q="*", medium="Painting"');
      expect(structuredOf(omitted).notice).toContain(
        'The keyword "*" matches 537,627 objects on its own, so the filter removed every match: medium.',
      );
    });

    it('drops q from required and preserves minLength: 1 in emitted JSON Schema across both MET_BLANK_FILTERS_AS_UNSET modes', async () => {
      const { tool: enabledTool } = await loadTool();
      const { tool: disabledTool } = await loadTool('false');
      const emitSchema = (t: typeof enabledTool) =>
        t.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as {
          properties: Record<string, Record<string, unknown>>;
          required?: string[];
        };
      const enabledSchema = emitSchema(enabledTool);
      const disabledSchema = emitSchema(disabledTool);

      for (const schema of [enabledSchema, disabledSchema]) {
        expect(schema.required ?? []).not.toContain('q');
        expect(schema.properties.q).toMatchObject({
          type: 'string',
          minLength: 1,
          description: expect.stringContaining('Optional when at least one filter'),
        });
      }
      expect(JSON.stringify(enabledSchema)).toBe(JSON.stringify(disabledSchema));
    });
  });

  // --- #71: opt-in local Open Access CSV mirror rows ---

  describe('local Open Access mirror rows (#71)', () => {
    const mirrorTempDirs: string[] = [];

    function makeTempMirrorPath(filename = 'met-mirror.sqlite'): string {
      const dir = mkdtempSync(join(tmpdir(), 'met-search-mirror-'));
      mirrorTempDirs.push(dir);
      return join(dir, filename);
    }

    async function initSeededMirror(commitIsoUtc = '2026-12-21T13:06:00Z'): Promise<string> {
      const mirrorPath = makeTempMirrorPath();
      const service = await initMetMirrorService(
        { mcpTransportType: 'stdio' },
        {
          mirrorPath,
          urls: SAMPLE_MIRROR_URLS,
          fetchImpl: createSampleMirrorFetch(commitIsoUtc),
        },
      );
      await service.init();
      return mirrorPath;
    }

    afterEach(async () => {
      await closeMetMirrorService();
      while (mirrorTempDirs.length > 0) {
        const dir = mirrorTempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    });

    it('keeps structuredContent and content[] byte-identical when unconfigured, missing, cold, or corrupt without creating a DB on read', async () => {
      const page = {
        total: 2,
        objectIDs: [192716, 41318],
        returned: 2,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 0,
      };
      mockSearch.mockResolvedValue(page);

      // Baseline: mirror singleton not initialized at all.
      const baseline = await runToolContract(metSearchCollections, { q: 'Altman', limit: 2 });
      const baselineText = contentText(baseline);
      const baselineStructured = structuredOf(baseline);
      expect(baselineStructured).not.toHaveProperty('rows');
      expect(baselineStructured).not.toHaveProperty('rowsAsOf');

      // Unconfigured mirrorPath: undefined
      await initMetMirrorService({ mcpTransportType: 'stdio' }, { mirrorPath: undefined });
      const unconfigured = await runToolContract(metSearchCollections, { q: 'Altman', limit: 2 });
      expect(structuredOf(unconfigured)).toEqual(baselineStructured);
      expect(contentText(unconfigured)).toBe(baselineText);

      // Nonexistent mirrorPath — must NOT create any SQLite file on read.
      const missingPath = makeTempMirrorPath('never-created.sqlite');
      await initMetMirrorService({ mcpTransportType: 'stdio' }, { mirrorPath: missingPath });
      const missing = await runToolContract(metSearchCollections, { q: 'Altman', limit: 2 });
      expect(structuredOf(missing)).toEqual(baselineStructured);
      expect(contentText(missing)).toBe(baselineText);
      expect(existsSync(missingPath)).toBe(false);

      // Cold mirror (file exists with empty SQLite schema, never completed init).
      const coldPath = makeTempMirrorPath('cold.sqlite');
      const coldService = await initMetMirrorService(
        { mcpTransportType: 'stdio' },
        { mirrorPath: coldPath },
      );
      await coldService.raw();
      const cold = await runToolContract(metSearchCollections, { q: 'Altman', limit: 2 });
      expect(structuredOf(cold)).toEqual(baselineStructured);
      expect(contentText(cold)).toBe(baselineText);

      // Corrupt file on disk — fail-soft to bare objectIDs.
      const corruptPath = makeTempMirrorPath('corrupt.sqlite');
      writeFileSync(corruptPath, 'corrupt-not-sqlite-data', 'utf8');
      await initMetMirrorService({ mcpTransportType: 'stdio' }, { mirrorPath: corruptPath });
      const corrupt = await runToolContract(metSearchCollections, { q: 'Altman', limit: 2 });
      expect(structuredOf(corrupt)).toEqual(baselineStructured);
      expect(contentText(corrupt)).toBe(baselineText);
    });

    it('attaches rowsAsOf and rows in exact objectIDs order from a ready SQLite mirror with 0 extra Met API calls', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      // Deliberately non-ascending order to verify lookup preserves search rank order.
      const rankedIDs = [437403, 41318, 70993, 2020, 21814, 312398, 544141, 11492, 192716];
      mockSearch.mockResolvedValue({
        total: rankedIDs.length,
        objectIDs: rankedIDs,
        returned: rankedIDs.length,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 0,
      });

      const result = await runToolContract(metSearchCollections, { q: 'sample', limit: 20 });
      const structured = structuredOf(result) as {
        notice?: string;
        objectIDs: number[];
        rows?: MetMirrorRow[];
        rowsAsOf?: string;
      };

      expect(mockSearch).toHaveBeenCalledTimes(1);
      expect(mockCountKeywordMatches).not.toHaveBeenCalled();
      expect(mockKeepDepartmentMembers).not.toHaveBeenCalled();
      expect(structured.notice).toBeUndefined();
      expect(structured.rowsAsOf).toBe('2026-12-21');
      expect(structured.rows?.map((r) => r.objectID)).toEqual(rankedIDs);

      // Spot-check CSV normalization across the 11-row sample.
      const byId = new Map((structured.rows ?? []).map((r) => [r.objectID, r]));
      expect(byId.get(437403)).toMatchObject({
        artistPrefix: 'Style of',
        artistDisplayName: 'Rembrandt',
        artistSuffix: '',
        artistRole: 'Artist',
        objectDate: '',
        isPublicDomain: true,
      });
      expect(byId.get(41318)).toMatchObject({
        title: null,
        objectName: 'Snuff bottle',
        artistSuffix: '',
        artistRole: '',
        accessionNumber: '14.40.559a, b',
        isPublicDomain: true,
      });
      expect(byId.get(70993)?.title).toBe('Civil-Official Hyungbae (Rank Badge)');
      expect(byId.get(21814)?.title).toBe('Sword guard (Tsuba) Depicting Bodhidharma (達磨図鐔)');
      expect(byId.get(312398)?.title).toBe('Madeö (ambivalent spirit) altar figure');
      expect(byId.get(544141)?.title).toBe(
        'Lintel depicting Horus offering an ankh sign to the Horus name of King Amenemhat I',
      );
      expect(byId.get(11492)).toMatchObject({
        artistPrefix: '',
        artistDisplayName: 'Hermon Atkins MacNeil',
        artistSuffix: '',
        artistRole: 'Artist',
        isPublicDomain: false,
      });
      expect(byId.get(2020)?.creditLine).toBe(
        'Purchase, Emily Crane Chadbourne Bequest,\nGifts of Mrs. J. Amory Haskell and Mrs. Russell\nSage, by exchange, and The Sylmaris Collection,\nGift of George Coe Graves, by exchange, 1972',
      );

      const text = contentText(result);
      expect(text).toContain(
        '**Object IDs:**\n437403, 41318, 70993, 2020, 21814, 312398, 544141, 11492, 192716',
      );
      expect(text).toContain('**Rows as of:** 2026-12-21');
      expect(text).toContain('- **41318** — (title not in export — use met_get_object)');
      expect(text).toContain('- **70993** — Civil-Official Hyungbae (Rank Badge)');
      expect(text).toContain('**Artist:** Style of Rembrandt | **Artist role:** Artist');
      expect(text).toContain('**isPublicDomain:** Yes (CC0)');
      expect(text).toContain('**isPublicDomain:** No');
      expect(readMarkdownText(text)).toContain(byId.get(2020)!.creditLine);
    });

    it('attaches rows after department 7/17 keepDepartmentMembers filtering and joins both notices', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      // 1 and 2020 exist in the mirror, but keepDepartmentMembers filters them out.
      mockSearch.mockResolvedValue({
        total: 4,
        objectIDs: [192716, 1, 2020, 9999999],
        returned: 4,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 0,
      });
      mockKeepDepartmentMembers.mockResolvedValue([192716, 9999999]);

      const result = await runToolContract(metSearchCollections, {
        q: 'relief',
        departmentId: 7,
        limit: 10,
      });
      const structured = structuredOf(result) as {
        notice?: string;
        objectIDs: number[];
        rows?: MetMirrorRow[];
        rowsAsOf?: string;
      };

      expect(structured.objectIDs).toEqual([192716, 9999999]);
      expect(structured.rowsAsOf).toBe('2026-12-21');
      expect(structured.rows?.map((r) => r.objectID)).toEqual([192716]);
      expect(structured.notice).toContain('departments 7 (The Cloisters) and 17 (Medieval Art)');
      expect(structured.notice).toContain(
        '1 returned object ID is not in the local Open Access export (as of 2026-12-21); fetch it with met_get_object.',
      );
      const text = contentText(result);
      expect(text).toContain('**Object IDs:**\n192716, 9999999');
      expect(text).toContain('- **192716** — Madonna and Child with Angels');
      expect(text).not.toContain('- **1** —');
      expect(text).not.toContain('- **2020** —');
      expect(readMarkdownText(text)).toContain(
        '1 returned object ID is not in the local Open Access export (as of 2026-12-21); fetch it with met_get_object.',
      );
    });

    it('omits rows and rowsAsOf when department 7/17 filtering empties the page', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      mockSearch.mockResolvedValue({
        total: 2,
        objectIDs: [1, 2020],
        returned: 2,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 0,
      });
      mockKeepDepartmentMembers.mockResolvedValue([]);

      const result = await runToolContract(metSearchCollections, {
        q: 'relief',
        departmentId: 17,
        limit: 10,
      });
      const structured = structuredOf(result);
      expect(structured).not.toHaveProperty('rows');
      expect(structured).not.toHaveProperty('rowsAsOf');
      expect(structured.notice).toContain('departments 7 (The Cloisters) and 17 (Medieval Art)');
      expect(structured.notice).not.toContain('local Open Access export');
    });

    it('returns rows: [] with rowsAsOf and a plural notice when all returned IDs are absent from the export', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      mockSearch.mockResolvedValue({
        total: 2,
        objectIDs: [8888888, 9999999],
        returned: 2,
        truncated: false,
        remaining: 0,
        nextOffset: null,
        offset: 0,
      });

      const result = await runToolContract(metSearchCollections, { q: 'recent', limit: 2 });
      const structured = structuredOf(result) as {
        notice?: string;
        rows?: MetMirrorRow[];
        rowsAsOf?: string;
      };
      expect(structured.rowsAsOf).toBe('2026-12-21');
      expect(structured.rows).toEqual([]);
      expect(structured.notice).toBe(
        '2 returned object IDs are not in the local Open Access export (as of 2026-12-21); fetch them with met_get_object.',
      );
      const text = contentText(result);
      expect(text).toContain('**Object IDs:**\n8888888, 9999999');
      expect(text).toContain('**Rows as of:** 2026-12-21\n**Rows:** none in local export');
    });

    it('omits rows and rowsAsOf on zero-match and offset-past-the-end pages', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      mockSearch.mockResolvedValueOnce(emptyPage);
      mockSearch.mockResolvedValueOnce({ ...emptyPage, total: 50, offset: 50 });

      for (const args of [{ q: 'zzznomatch' }, { q: 'sample', offset: 50 }]) {
        const result = await runToolContract(metSearchCollections, args);
        const structured = structuredOf(result);
        expect(structured).not.toHaveProperty('rows');
        expect(structured).not.toHaveProperty('rowsAsOf');
        expect(contentText(result)).not.toContain('**Rows as of:**');
      }
    });

    it('propagates caller abort during mirror lookup instead of failing soft', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      const controller = new AbortController();
      mockSearch.mockImplementation(async () => {
        controller.abort();
        return {
          total: 1,
          objectIDs: [192716],
          returned: 1,
          truncated: false,
          remaining: 0,
          nextOffset: null,
          offset: 0,
        };
      });

      // Assert directly on handler() so runToolContract's post-handler abort check
      // cannot mask a swallowed abort inside lookupRows.
      const ctx = createMockContext({
        signal: controller.signal,
        errors: metSearchCollections.errors,
      });
      await expect(
        metSearchCollections.handler(
          metSearchCollections.input.parse({ q: 'Altman', limit: 1 }),
          ctx,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });

      const result = await runToolContract(
        metSearchCollections,
        { q: 'Altman', limit: 1 },
        { context: { signal: controller.signal } },
      );
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
    });
  });
});
