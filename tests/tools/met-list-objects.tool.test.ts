/**
 * @fileoverview Tests for met_list_objects (#26). Every case runs the tool over
 * the real `MetService` — sort, cache, and paging arithmetic included — with a
 * faked global fetch standing in for the Met API, through `runToolContract`, the
 * seam that builds both client surfaces and the error envelope.
 * @module tests/tools/met-list-objects.tool.test
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { metListObjects } from '@/mcp-server/tools/definitions/met-list-objects.tool.js';
import {
  closeMetMirrorService,
  initMetMirrorService,
  type MetMirrorRow,
} from '@/services/met/met-mirror-service.js';
import { initMetService } from '@/services/met/met-service.js';
import { readMarkdownText } from '../helpers/read-markdown-text.js';

const COLLECTION_ORIGIN = 'https://collectionapi.metmuseum.org';
const OBJECTS_PATH = '/public/collection/v1/objects';
const DEPARTMENTS_PATH = '/public/collection/v1/departments';

/** The live-verified Met department ID set (gaps at 2 and 20, nothing ≥ 22). */
const VALID_DEPARTMENT_IDS = [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21];

interface FixtureRecord {
  departmentId: number;
  id: number;
  /** The UTC day of the record's last metadata update. */
  updated: string;
}

/**
 * The collection the fake `/v1/objects` serves: three Egyptian Art records (two
 * sharing the update day of object 545138, captured live), two European
 * Paintings records, and forty Modern and Contemporary Art records so a default
 * page of 20 is truncated.
 */
const RECORDS: FixtureRecord[] = [
  { id: 545138, departmentId: 10, updated: '2026-09-26' },
  { id: 555799, departmentId: 10, updated: '2026-09-26' },
  { id: 544100, departmentId: 10, updated: '2026-09-02' },
  { id: 436535, departmentId: 11, updated: '2026-08-15' },
  { id: 437984, departmentId: 11, updated: '2026-09-10' },
  ...Array.from({ length: 40 }, (_, i) => ({
    id: 480_000 + i * 7,
    departmentId: 21,
    updated: '2026-07-01',
  })),
];

const ALL_IDS_ASCENDING = RECORDS.map((r) => r.id).sort((a, b) => a - b);

/** A deterministic order that is not ascending, as upstream's is not. */
const scramble = (ids: number[]) =>
  [...ids].sort((a, b) => ((a * 7919) % 104_729) - ((b * 7919) % 104_729));

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

/**
 * `/v1/objects` as the Met answers it: `departmentIds` selects one department,
 * `metadataDate` keeps records updated on or after that day (the day itself
 * included — verified live), and the IDs come back unsorted with `[]` for none.
 * A `metadataDate` before 1753-01-01 matches nothing, whatever the department —
 * also verified live (`1752-12-31`, `1000-01-01`, `0001-01-01` → `total: 0`).
 */
function objectsPage(url: URL): Response {
  const department = url.searchParams.get('departmentIds');
  const since = url.searchParams.get('metadataDate');
  if (since != null && since < '1753-01-01') return jsonResponse({ total: 0, objectIDs: [] });
  const ids = RECORDS.filter(
    (r) =>
      (department == null || r.departmentId === Number(department)) &&
      (since == null || r.updated >= since),
  ).map((r) => r.id);
  return jsonResponse({ total: ids.length, objectIDs: scramble(ids) });
}

function upstream(request: unknown): Promise<Response> {
  const url = new URL(String(request));
  if (url.origin === COLLECTION_ORIGIN && url.pathname === OBJECTS_PATH) {
    return Promise.resolve(objectsPage(url));
  }
  if (url.origin === COLLECTION_ORIGIN && url.pathname === DEPARTMENTS_PATH) {
    return Promise.resolve(
      jsonResponse({
        departments: VALID_DEPARTMENT_IDS.map((departmentId) => ({
          departmentId,
          displayName: `Department ${departmentId}`,
        })),
      }),
    );
  }
  return Promise.reject(new Error(`unrouted fetch ${url.origin}${url.pathname}`));
}

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

interface ListPage {
  effectiveQuery: string;
  nextOffset: number | null;
  notice?: string;
  objectIDs: number[];
  offset: number;
  remaining: number;
  returned: number;
  rows?: MetMirrorRow[];
  rowsAsOf?: string;
  total: number;
  truncated: boolean;
}

interface ErrorEnvelope {
  code: number;
  data: { reason?: string; recovery?: { hint: string } };
  message: string;
}

/**
 * Arguments as a client sends them. An alias or a malformed value is outside the
 * runner's typed parameter by construction, so the cast lets a test send it.
 */
const list = (args: Record<string, unknown>) =>
  runToolContract(metListObjects, args as unknown as z.input<typeof metListObjects.input>);

function pageOf(result: ToolResult): ListPage {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as ListPage;
}

function errorOf(result: ToolResult): ErrorEnvelope {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: ErrorEnvelope }).error;
}

/** Every text block of a tool result's `content[]`, joined. */
function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

describe('met_list_objects (#26)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  /** The `/v1/objects` requests the test issued, parsed. */
  const objectsRequests = () =>
    fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .filter((url) => url.pathname === OBJECTS_PATH);

  beforeEach(() => {
    initMetService({} as AppConfig, createInMemoryStorage());
    fetchMock = vi.fn(upstream);
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('an unfiltered call', () => {
    it('returns the upstream count and the lowest IDs ascending, on both surfaces', async () => {
      const result = await list({});

      const page = pageOf(result);
      expect(page).toEqual({
        total: RECORDS.length,
        objectIDs: ALL_IDS_ASCENDING.slice(0, 20),
        returned: 20,
        offset: 0,
        remaining: RECORDS.length - 20,
        truncated: true,
        nextOffset: 20,
        effectiveQuery: 'no filter (whole collection)',
      });
      expect(objectsRequests().map((url) => url.search)).toEqual(['']);

      const text = textOf(result);
      expect(text).toContain(`**Total objects:** ${RECORDS.length}`);
      expect(text).toContain('**Returned IDs:** 20 (truncated)');
      expect(text).toContain('**Offset:** 0');
      expect(text).toContain(`**Remaining:** ${RECORDS.length - 20}`);
      expect(text).toContain('**Next offset:** 20');
      expect(text).toContain(ALL_IDS_ASCENDING.slice(0, 20).join(', '));
      expect(text).not.toContain('No objects match');
    });

    it('answers a second identical call inside the TTL from the cache, with no upstream request', async () => {
      const first = pageOf(await list({}));
      const second = pageOf(await list({}));

      expect(second).toEqual(first);
      expect(objectsRequests()).toHaveLength(1);
    });

    it('walks every ID exactly once, ascending, by following nextOffset — one upstream request', async () => {
      const seen: number[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const page: ListPage = pageOf(await list({ limit: 7, offset }));
        seen.push(...page.objectIDs);
        offset = page.nextOffset;
      }

      expect(seen).toEqual(ALL_IDS_ASCENDING);
      expect(objectsRequests()).toHaveLength(1);
    });
  });

  describe('paging boundaries', () => {
    it('marks the last page (complete), with nextOffset null', async () => {
      const result = await list({ offset: 40 });

      expect(pageOf(result)).toEqual({
        total: 45,
        objectIDs: ALL_IDS_ASCENDING.slice(40),
        returned: 5,
        offset: 40,
        remaining: 0,
        truncated: false,
        nextOffset: null,
        effectiveQuery: 'no filter (whole collection)',
      });
      expect(textOf(result)).toContain('**Returned IDs:** 5 (complete)');
      expect(textOf(result)).toContain('**Next offset:** none');
    });

    it.each([45, 46, 10_000, 1_000_000])(
      'returns an empty page marked (offset beyond result set) at offset %i, not an error',
      async (offset) => {
        const result = await list({ offset });

        expect(pageOf(result)).toEqual({
          total: 45,
          objectIDs: [],
          returned: 0,
          offset,
          remaining: 0,
          truncated: false,
          nextOffset: null,
          effectiveQuery: 'no filter (whole collection)',
        });
        expect(textOf(result)).toContain('**Returned IDs:** 0 (offset beyond result set)');
      },
    );

    it('pages past 10,000 — there is no search window here', async () => {
      const ids = Array.from({ length: 12_000 }, (_, i) => 12_000 - i);
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ total: ids.length, objectIDs: ids })),
      );

      const page = pageOf(await list({ offset: 11_990, limit: 500 }));

      expect(page.total).toBe(12_000);
      expect(page.objectIDs).toEqual(Array.from({ length: 10 }, (_, i) => 11_991 + i));
      expect(page.nextOffset).toBeNull();
    });

    it('accepts limit 1 and 500, and rejects 0 and a negative offset at the schema', async () => {
      expect(pageOf(await list({ limit: 1 })).objectIDs).toEqual(ALL_IDS_ASCENDING.slice(0, 1));
      expect(pageOf(await list({ limit: 500 })).returned).toBe(45);

      for (const args of [{ limit: 0 }, { offset: -1 }]) {
        expect(errorOf(await list(args)).code).toBe(JsonRpcErrorCode.InvalidParams);
      }
    });
  });

  describe('limit above the 500-ID page (#50)', () => {
    const ids = Array.from({ length: 12_000 }, (_, i) => 12_000 - i);
    const notice = (limit: number) =>
      `limit ${limit} is above the 500-ID page maximum, so this page was read with limit 500; continue from nextOffset.`;

    beforeEach(() => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ total: ids.length, objectIDs: ids })),
      );
    });

    it('reads limit 600 as a 500-ID page continued from offset + IDs served, on both surfaces', async () => {
      const result = await list({ offset: 100, limit: 600 });

      expect(pageOf(result)).toEqual({
        total: 12_000,
        objectIDs: Array.from({ length: 500 }, (_, i) => 101 + i),
        returned: 500,
        offset: 100,
        remaining: 11_400,
        truncated: true,
        nextOffset: 600,
        notice: notice(600),
        effectiveQuery: 'no filter (whole collection)',
      });
      const text = textOf(result);
      expect(text).toContain('**Returned IDs:** 500 (truncated)');
      expect(text).toContain('**Next offset:** 600');
      expect(text).toContain(notice(600));
    });

    it('repairs limit "600" to 600 and reads it the same way', async () => {
      const page = pageOf(await list({ limit: '600' }));

      expect(page.returned).toBe(500);
      expect(page.nextOffset).toBe(500);
      expect(page.notice).toBe(notice(600));
    });

    it.each([10_001, 40_000])(
      'reads limit %i as the page limit 500 returns, plus the notice: there is no ceiling (#57)',
      async (limit) => {
        const atPage = pageOf(await list({ limit: 500 }));

        expect(pageOf(await list({ limit }))).toEqual({ ...atPage, notice: notice(limit) });
      },
    );

    it('a last page shorter than 500 ends paging with no notice: the cap withheld nothing', async () => {
      const page = pageOf(await list({ offset: 11_800, limit: 600 }));

      expect(page.returned).toBe(200);
      expect(page.objectIDs[0]).toBe(11_801);
      expect(page.nextOffset).toBeNull();
      expect(page.notice).toBeUndefined();
    });

    it('a list smaller than one page carries no notice', async () => {
      fetchMock.mockImplementation(upstream);

      const page = pageOf(await list({ limit: 600 }));

      expect(page.returned).toBe(45);
      expect(page.notice).toBeUndefined();
    });

    it('leaves limit 500 unchanged: the same page, no notice', async () => {
      const page = pageOf(await list({ offset: 100, limit: 500 }));

      expect(page.objectIDs).toEqual(Array.from({ length: 500 }, (_, i) => 101 + i));
      expect(page.nextOffset).toBe(600);
      expect(page.notice).toBeUndefined();
    });

    it.each([0, -1, 1.5, 'abc', true])(
      'still rejects limit %j at the schema, before any /v1/objects request',
      async (limit) => {
        expect(errorOf(await list({ limit })).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(objectsRequests()).toHaveLength(0);
      },
    );

    it('states the 500-ID page, and no ceiling, in the limit and notice descriptions', () => {
      const { description } = metListObjects.input.shape.limit;
      expect(description).toContain('a larger value reads a 500-ID page');
      expect(description).not.toContain('10,000');
      expect(metListObjects.enrichment?.notice?.description).toContain('500');
    });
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
      const { metListObjects: tool } = await import(
        '@/mcp-server/tools/definitions/met-list-objects.tool.js'
      );
      const service = await import('@/services/met/met-service.js');
      service.initMetService({} as AppConfig, createInMemoryStorage());
      return {
        added,
        advertisedLimit: () =>
          (
            tool.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' })
              .properties as Record<string, unknown>
          ).limit,
        call: (args: Record<string, unknown>) =>
          runToolContract(tool, args as unknown as z.input<typeof tool.input>),
      };
    }

    beforeEach(() => {
      const ids = Array.from({ length: 12_000 }, (_, i) => 12_000 - i);
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ total: ids.length, objectIDs: ids })),
      );
    });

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

    it('counts a call made with a clamped limit on met.limit.clamped for met_list_objects, and none at 500', async () => {
      const { added, call } = await loadTool();

      expect(pageOf(await call({ limit: 500 })).returned).toBe(500);
      expect(added).toEqual([]);

      expect(pageOf(await call({ limit: 10_001 })).returned).toBe(500);
      expect(added).toEqual([
        {
          name: 'met.limit.clamped',
          value: 1,
          attributes: { 'mcp.tool.name': 'met_list_objects' },
        },
      ]);
    });

    it('with MET_CLAMP_LIMITS=false advertises maximum 500 and rejects limit 501 before any /v1/objects request', async () => {
      const { added, advertisedLimit, call } = await loadTool('false');

      expect(advertisedLimit()).toEqual({
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 20,
        description:
          'Maximum number of object IDs to return in this page, at most 500; continue from nextOffset.',
      });
      const rejected = errorOf(await call({ limit: 501 }));
      expect(rejected.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(rejected.message).toContain('limit: Too big: expected number to be <=500');
      expect(objectsRequests()).toHaveLength(0);

      expect(pageOf(await call({ limit: 500 })).returned).toBe(500);
      expect(added).toEqual([]);
    });
  });

  describe('departmentId', () => {
    it('sends departmentIds and lists that department alone, sorted', async () => {
      const page = pageOf(await list({ departmentId: 10 }));

      expect(page.objectIDs).toEqual([544100, 545138, 555799]);
      expect(page.total).toBe(3);
      const [request] = objectsRequests();
      expect(request?.searchParams.get('departmentIds')).toBe('10');
      expect(request?.searchParams.has('metadataDate')).toBe(false);
    });

    it.each([2, 999])(
      'rejects %i as invalid_department before any /v1/objects request',
      async (departmentId) => {
        const result = await list({ departmentId });

        const error = errorOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('invalid_department');
        expect(error.message).toBe(`departmentId ${departmentId} is not a valid Met department.`);
        expect(error.data.recovery?.hint).toContain('met_list_departments');
        const text = textOf(result);
        expect(text).toContain('Recovery: Call met_list_departments');
        expect(text).toContain('reason invalid_department');
        expect(objectsRequests()).toHaveLength(0);
        expect(fetchMock.mock.calls.map((call) => new URL(String(call[0])).pathname)).toEqual([
          DEPARTMENTS_PATH,
        ]);
      },
    );
  });

  describe('description', () => {
    it('routes object-type filters to met_search_collections without calling them classifications', () => {
      expect(metListObjects.description).toContain(
        'For keyword, object-type, place, or object-date filters use met_search_collections instead.',
      );
      expect(metListObjects.description).not.toContain('classification');
    });
  });

  describe('updatedSince', () => {
    it('names the met_get_object field it compares in its description', () => {
      expect(metListObjects.input.shape.updatedSince.description).toContain(
        "the UTC date of each record's metadataDate, which met_get_object returns",
      );
    });

    it('sends the date unchanged as metadataDate and keeps records updated that same day', async () => {
      const result = await list({ departmentId: 10, updatedSince: '2026-09-26' });

      expect(pageOf(result).objectIDs).toEqual([545138, 555799]);
      const [request] = objectsRequests();
      expect(request?.searchParams.get('metadataDate')).toBe('2026-09-26');
      expect(request?.searchParams.get('departmentIds')).toBe('10');
    });

    it('filters the whole collection by update date when no department is set', async () => {
      const page = pageOf(await list({ updatedSince: '2026-09-02' }));

      expect(page.objectIDs).toEqual([437984, 544100, 545138, 555799]);
      expect(objectsRequests()[0]?.searchParams.has('departmentIds')).toBe(false);
    });

    it('reads an empty string as unset — no metadataDate, the same list as no filter', async () => {
      const page = pageOf(await list({ updatedSince: '' }));

      expect(page.total).toBe(RECORDS.length);
      expect(objectsRequests()[0]?.search).toBe('');
    });

    it('accepts the Met API name metadataDate for updatedSince', async () => {
      const page = pageOf(await list({ metadataDate: '2026-09-26' }));

      expect(page.objectIDs).toEqual([545138, 555799]);
    });

    it.each([
      ['updatedSince', { updatedSince: ' 2026-09-26 ' }],
      ['metadataDate', { metadataDate: ' 2026-09-26 ' }],
    ])('trims surrounding whitespace on %s via padded_string (#72)', async (_field, args) => {
      const page = pageOf(await list(args));

      expect(page.objectIDs).toEqual([545138, 555799]);
      expect(page.effectiveQuery).toBe('updatedSince="2026-09-26"');
      expect(objectsRequests()[0]?.searchParams.get('metadataDate')).toBe('2026-09-26');
    });

    describe('MET_BLANK_FILTERS_AS_UNSET (#72)', () => {
      async function loadTool(blankFiltersAsUnset?: string) {
        vi.resetModules();
        if (blankFiltersAsUnset !== undefined) {
          vi.stubEnv('MET_BLANK_FILTERS_AS_UNSET', blankFiltersAsUnset);
        }
        const { serverInputOptions } = await import('@/config/server-config.js');
        const { metListObjects: tool } = await import(
          '@/mcp-server/tools/definitions/met-list-objects.tool.js'
        );
        const service = await import('@/services/met/met-service.js');
        service.initMetService({} as AppConfig, createInMemoryStorage());
        return {
          tool,
          call: (args: Record<string, unknown>) =>
            runToolContract(tool, args as unknown as z.input<typeof tool.input>, {
              input: serverInputOptions,
            }),
        };
      }

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('by default reads blank updatedSince and metadataDate as unset (#48) and rejects whitespace-only', async () => {
        const { call } = await loadTool();

        for (const args of [{ updatedSince: '' }, { metadataDate: '' }]) {
          const result = await call(args);
          const page = pageOf(result);
          expect(page.total).toBe(RECORDS.length);
          expect(page.effectiveQuery).toBe('no filter (whole collection)');
          expect(readMarkdownText(textOf(result))).toContain('Query: no filter (whole collection)');
        }
        expect(objectsRequests().map((url) => url.search)).toEqual(['']);

        for (const args of [{ updatedSince: '   ' }, { metadataDate: '   ' }]) {
          const err = errorOf(await call(args));
          expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        }
      });

      it('with MET_BLANK_FILTERS_AS_UNSET=false rejects blank updatedSince and metadataDate while keeping padded_string', async () => {
        const { call } = await loadTool('false');

        for (const args of [{ updatedSince: '' }, { metadataDate: '' }]) {
          const result = await call(args);
          const err = errorOf(result);
          expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
          expect(textOf(result)).toContain('updatedSince takes a date as YYYY-MM-DD');
        }
        expect(objectsRequests()).toHaveLength(0);

        const padded = pageOf(await call({ metadataDate: ' 2026-09-26 ' }));
        expect(padded.objectIDs).toEqual([545138, 555799]);
        expect(objectsRequests()[0]?.searchParams.get('metadataDate')).toBe('2026-09-26');
      });

      it('keeps tools/list inputSchema byte-identical across both modes', async () => {
        const { tool: enabledTool } = await loadTool();
        const { tool: disabledTool } = await loadTool('false');
        const toSchema = (t: typeof enabledTool) =>
          JSON.stringify(t.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }));
        expect(toSchema(enabledTool)).toBe(toSchema(disabledTool));
      });
    });

    it.each(['2026-09-01T00:00:00', '09/01/2026', '2026-9-1', '20260901'])(
      'rejects %s at the schema, before any request',
      async (updatedSince) => {
        const result = await list({ updatedSince });

        expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(textOf(result)).toContain('updatedSince takes a date as YYYY-MM-DD');
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(['2026-02-30', '2026-13-01', '2026-04-31', '2025-02-29', '2026-00-10'])(
      'rejects the impossible calendar date %s as invalid_date, before any request',
      async (updatedSince) => {
        const result = await list({ departmentId: 10, updatedSince });

        const error = errorOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('invalid_date');
        expect(error.message).toBe(`updatedSince ${updatedSince} is not a calendar date.`);
        expect(textOf(result)).toContain('Recovery: Pass updatedSince as a real calendar date');
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(['2024-02-29', '0050-01-01', '2026-12-31'])(
      'accepts the real calendar date %s',
      async (updatedSince) => {
        expect((await list({ updatedSince })).isError).toBeFalsy();
      },
    );

    it('answers a date after the newest update with total 0 and a notice, not an error', async () => {
      const result = await list({ departmentId: 10, updatedSince: '2026-09-27' });

      expect(pageOf(result)).toEqual({
        total: 0,
        objectIDs: [],
        returned: 0,
        offset: 0,
        remaining: 0,
        truncated: false,
        nextOffset: null,
        notice:
          'No objects match departmentId 10 and updatedSince 2026-09-27. Pass an earlier updatedSince or drop a filter to widen the list.',
        effectiveQuery: 'departmentId=10, updatedSince="2026-09-27"',
      });
      const text = textOf(result);
      expect(text).toContain('**Returned IDs:** 0 (complete)');
      expect(text).toContain('No objects match departmentId 10 and updatedSince 2026-09-27.');
    });

    it('marks an empty list read from a nonzero offset (offset beyond result set), notice kept', async () => {
      const result = await list({ departmentId: 10, updatedSince: '2026-09-27', offset: 50 });

      const page = pageOf(result);
      expect(page).toMatchObject({ total: 0, objectIDs: [], returned: 0, offset: 50 });
      expect(page.notice).toContain(
        'No objects match departmentId 10 and updatedSince 2026-09-27.',
      );
      const text = textOf(result);
      expect(text).toContain('**Returned IDs:** 0 (offset beyond result set)');
      expect(text).toContain('**Offset:** 50');
      expect(text).toContain('No objects match departmentId 10 and updatedSince 2026-09-27.');
    });

    it('reads a null objectIDs answer as an empty list: total 0 and a notice, in one request', async () => {
      fetchMock.mockImplementation((request: unknown) =>
        new URL(String(request)).pathname === OBJECTS_PATH
          ? Promise.resolve(jsonResponse({ total: 0, objectIDs: null }))
          : upstream(request),
      );

      const result = await list({ updatedSince: '2026-09-27' });

      expect(pageOf(result)).toEqual({
        total: 0,
        objectIDs: [],
        returned: 0,
        offset: 0,
        remaining: 0,
        truncated: false,
        nextOffset: null,
        notice:
          'No objects match updatedSince 2026-09-27. Pass an earlier updatedSince to widen the list.',
        effectiveQuery: 'updatedSince="2026-09-27"',
      });
      const text = textOf(result);
      expect(text).toContain('**Total objects:** 0');
      expect(text).toContain('**Returned IDs:** 0 (complete)');
      expect(text).toContain('No objects match updatedSince 2026-09-27.');
      expect(objectsRequests()).toHaveLength(1);
    });

    it('answers a future date with total 0 and a notice saying the date is after today', async () => {
      const result = await list({ updatedSince: '2999-01-01' });

      const page = pageOf(result);
      expect(page.total).toBe(0);
      expect(page.notice).toBe(
        "No objects match updatedSince 2999-01-01. 2999-01-01 is after today's date (UTC), so no record has been created or revised since then; pass an earlier updatedSince.",
      );
      expect(textOf(result)).toContain("2999-01-01 is after today's date (UTC)");
    });
  });

  describe('updatedSince before 1753-01-01 (#40)', () => {
    it.each(['1752-12-31', '0001-01-01', '0000-01-01'])(
      '%s is sent as 1753-01-01 and lists every record, with no notice',
      async (updatedSince) => {
        const result = await list({ updatedSince });

        const page = pageOf(result);
        expect(objectsRequests().map((url) => url.search)).toEqual(['?metadataDate=1753-01-01']);
        expect(page.total).toBe(RECORDS.length);
        expect(page.objectIDs).toEqual(ALL_IDS_ASCENDING.slice(0, 20));
        expect(page.notice).toBeUndefined();
        expect(textOf(result)).toContain(`**Total objects:** ${RECORDS.length}`);

        // The same answer the floor itself gets.
        const atFloor = pageOf(await list({ updatedSince: '1753-01-01' }));
        expect(atFloor.total).toBe(page.total);
        expect(atFloor.objectIDs).toEqual(page.objectIDs);
      },
    );

    it("lists the department's whole list for a pre-1753 date with departmentId", async () => {
      const page = pageOf(await list({ departmentId: 10, updatedSince: '1700-06-15' }));

      expect(objectsRequests().map((url) => url.search)).toEqual([
        '?departmentIds=10&metadataDate=1753-01-01',
      ]);
      expect(page.objectIDs).toEqual([544100, 545138, 555799]);
      expect(page.notice).toBeUndefined();
    });

    it('shares one cache entry across every pre-1753 date and the floor itself', async () => {
      await list({ updatedSince: '1752-12-31' });
      await list({ updatedSince: '0001-01-01' });
      await list({ updatedSince: '1753-01-01' });
      await list({ updatedSince: '1000-01-01', offset: 20 });

      expect(objectsRequests().map((url) => url.search)).toEqual(['?metadataDate=1753-01-01']);
    });

    it.each(['1753-01-01', '1753-01-02', '1900-01-01'])(
      'sends %s, on or after the floor, unchanged',
      async (updatedSince) => {
        await list({ updatedSince });

        expect(objectsRequests()[0]?.searchParams.get('metadataDate')).toBe(updatedSince);
      },
    );

    describe('when the Met returns nothing for a date at or before the floor', () => {
      beforeEach(() => {
        fetchMock.mockImplementation((request: unknown) =>
          new URL(String(request)).pathname === OBJECTS_PATH
            ? Promise.resolve(jsonResponse({ total: 0, objectIDs: [] }))
            : upstream(request),
        );
      });

      it('says the date already covers every record and that the collection came back empty', async () => {
        const result = await list({ updatedSince: '1700-01-01' });

        const notice =
          'No objects match updatedSince 1700-01-01. 1700-01-01 already covers every record, and the Met returned no object IDs for the collection.';
        expect(pageOf(result)).toMatchObject({ total: 0, objectIDs: [], notice });
        expect(textOf(result)).toContain(notice);
        expect(textOf(result)).not.toContain('Pass an earlier');
      });

      it('points to departmentId, never to an earlier date, at the floor itself', async () => {
        const result = await list({ departmentId: 10, updatedSince: '1753-01-01' });

        const notice =
          'No objects match departmentId 10 and updatedSince 1753-01-01. 1753-01-01 already covers every record, so the empty list comes from departmentId 10; pass another departmentId.';
        expect(pageOf(result).notice).toBe(notice);
        expect(textOf(result)).toContain(notice);
        expect(textOf(result)).not.toContain('earlier updatedSince');
      });

      it('keeps the widen-with-an-earlier-date notice for a date after the floor', async () => {
        const result = await list({ updatedSince: '1753-01-02' });

        expect(pageOf(result).notice).toBe(
          'No objects match updatedSince 1753-01-02. Pass an earlier updatedSince to widen the list.',
        );
      });
    });
  });

  describe('effectiveQuery (#44)', () => {
    /** The echo on both surfaces: `structuredContent` and the `content[]` trailer as a client reads it. */
    async function expectEcho(args: Record<string, unknown>, echo: string) {
      const result = await list(args);
      expect(pageOf(result).effectiveQuery).toBe(echo);
      expect(readMarkdownText(textOf(result))).toContain(`Query: ${echo}`);
      return result;
    }

    it('echoes no filter (whole collection) for an unfiltered call', async () => {
      await expectEcho({}, 'no filter (whole collection)');
    });

    it('echoes a blank updatedSince as no filter — the unfiltered list it reads as', async () => {
      await expectEcho({ updatedSince: '' }, 'no filter (whole collection)');
      expect(objectsRequests().map((url) => url.search)).toEqual(['']);
    });

    it('echoes both filters in schema order, JSON-encoded', async () => {
      await expectEcho(
        { updatedSince: '2026-09-01', departmentId: 10 },
        'departmentId=10, updatedSince="2026-09-01"',
      );
    });

    it('echoes departmentId alone', async () => {
      await expectEcho({ departmentId: 10 }, 'departmentId=10');
    });

    it('echoes a pre-1753 updatedSince as the floor it was sent as', async () => {
      await expectEcho({ updatedSince: '1752-12-31' }, 'updatedSince="1753-01-01"');
      expect(objectsRequests()[0]?.searchParams.get('metadataDate')).toBe('1753-01-01');
    });

    it('echoes the metadataDate alias under the declared name', async () => {
      await expectEcho({ metadataDate: '2026-09-26' }, 'updatedSince="2026-09-26"');
    });

    it('echoes on the empty-list path beside its notice, and never limit or offset', async () => {
      const result = await expectEcho(
        { departmentId: 10, updatedSince: '2999-01-01', limit: 5, offset: 50 },
        'departmentId=10, updatedSince="2999-01-01"',
      );
      expect(pageOf(result).notice).toContain('2999-01-01 is after today');
      expect(textOf(result)).toContain('**Returned IDs:** 0 (offset beyond result set)');
      expect(textOf(result)).not.toContain('limit=');
    });

    it('is declared optional in the enrichment block', () => {
      expect(metListObjects.enrichment?.effectiveQuery?.safeParse(undefined).success).toBe(true);
    });
  });

  describe('the cache key', () => {
    it('keeps each filter set apart: department, date, and both together are three lists', async () => {
      await list({ departmentId: 10 });
      await list({ updatedSince: '2026-09-26' });
      await list({ departmentId: 10, updatedSince: '2026-09-26' });
      await list({ departmentId: 10 });
      await list({ departmentId: 10, updatedSince: '2026-09-26', offset: 1, limit: 1 });

      expect(objectsRequests().map((url) => url.search)).toEqual([
        '?departmentIds=10',
        '?metadataDate=2026-09-26',
        '?departmentIds=10&metadataDate=2026-09-26',
      ]);
    });
  });

  describe('concurrent callers', () => {
    /** Holds the `/v1/objects` answer until `release()`; departments answer at once. */
    function heldUpstream() {
      const held = Promise.withResolvers<void>();
      fetchMock.mockImplementation(async (request: unknown) => {
        if (new URL(String(request)).pathname === OBJECTS_PATH) await held.promise;
        return upstream(request);
      });
      return () => held.resolve();
    }

    it('share one upstream request for one filter set', async () => {
      const release = heldUpstream();

      const pending = [list({ departmentId: 10 }), list({ departmentId: 10, offset: 1 })];
      await vi.waitFor(() => expect(objectsRequests()).toHaveLength(1));
      release();
      const [first, second] = await Promise.all(pending);

      expect(pageOf(first as ToolResult).objectIDs).toEqual([544100, 545138, 555799]);
      expect(pageOf(second as ToolResult).objectIDs).toEqual([545138, 555799]);
      expect(objectsRequests()).toHaveLength(1);
    });

    it('cancelling one caller leaves the other’s result intact', async () => {
      const release = heldUpstream();
      const controller = new AbortController();

      const cancelled = runToolContract(
        metListObjects,
        { departmentId: 10 },
        { context: { signal: controller.signal } },
      );
      const kept = list({ departmentId: 10 });
      await vi.waitFor(() => expect(objectsRequests()).toHaveLength(1));
      controller.abort();

      expect(errorOf(await cancelled).code).toBe(JsonRpcErrorCode.RequestCancelled);
      release();
      expect(pageOf(await kept).objectIDs).toEqual([544100, 545138, 555799]);
      // The shared load finished and was cached despite the cancellation.
      pageOf(await list({ departmentId: 10 }));
      expect(objectsRequests()).toHaveLength(1);
    });
  });

  describe('format()', () => {
    const page = {
      total: 3,
      objectIDs: [544100, 545138],
      returned: 2,
      offset: 0,
      remaining: 1,
      truncated: true,
      nextOffset: 2,
    };
    const render = (result: z.output<typeof metListObjects.output>) =>
      (metListObjects.format!(result)[0] as { text: string }).text;

    it('renders every output field', () => {
      expect(render(page)).toBe(
        [
          '**Total objects:** 3',
          '**Returned IDs:** 2 (truncated)',
          '**Offset:** 0',
          '**Remaining:** 1',
          '**Next offset:** 2',
          '',
          '**Object IDs:**',
          '544100, 545138',
        ].join('\n'),
      );
    });

    it('marks an empty list read from offset 0 (complete), not beyond the result set', () => {
      const text = render({
        total: 0,
        objectIDs: [],
        returned: 0,
        offset: 0,
        remaining: 0,
        truncated: false,
        nextOffset: null,
      });
      expect(text).toContain('**Returned IDs:** 0 (complete)');
    });

    it('marks an empty list read from a nonzero offset (offset beyond result set)', () => {
      const text = render({
        total: 0,
        objectIDs: [],
        returned: 0,
        offset: 50,
        remaining: 0,
        truncated: false,
        nextOffset: null,
      });
      expect(text).toContain('**Returned IDs:** 0 (offset beyond result set)');
    });
  });

  // --- #71: opt-in local Open Access CSV mirror rows ---

  describe('local Open Access mirror rows (#71)', () => {
    /** Verbatim 11-row Met Open Access CSV fixture (UTF-8 BOM + CRLF + quoted CRLF). */
    const REPRO_SAMPLE_CSV = Buffer.from(
      `\uFEFF${[
        'Object Number,Is Highlight,Is Timeline Work,Is Public Domain,Object ID,Gallery Number,Department,AccessionYear,Object Name,Title,Culture,Period,Dynasty,Reign,Portfolio,Constituent ID,Artist Role,Artist Prefix,Artist Display Name,Artist Display Bio,Artist Suffix,Artist Alpha Sort,Artist Nationality,Artist Begin Date,Artist End Date,Artist Gender,Artist ULAN URL,Artist Wikidata URL,Object Date,Object Begin Date,Object End Date,Medium,Dimensions,Credit Line,Geography Type,City,State,County,Country,Region,Subregion,Locale,Locus,Excavation,River,Classification,Rights and Reproduction,Link Resource,Object Wikidata URL,Metadata Date,Repository,Tags,Tags AAT URL,Tags Wikidata URL',
        '1979.486.1,False,False,False,1,,The American Wing,1979,Coin,One-dollar Liberty Head Coin,,,,,,16429,Maker," ",James Barton Longacre,"American, Delaware County, Pennsylvania 1794–1869 Philadelphia, Pennsylvania"," ","Longacre, James Barton",American,1794      ,1869      ,,http://vocab.getty.edu/page/ulan/500011409,https://www.wikidata.org/wiki/Q3806459,1853,1853,1853,Gold,Dimensions unavailable,"Gift of Heinz L. Stoppelmann, 1979",,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/1,,8/14/2024 4:52:51 AM,"Metropolitan Museum of Art, New York, NY",,,',
        '"1972.130a, b",False,False,True,2020,753,The American Wing,1972,Chest of drawers,Chest of Drawers,American,,,,,136,Maker,Attributed to,John Goddard,1723/1724–1785," ","Goddard, John",American,1723      ,1785      ,,http://vocab.getty.edu/page/ulan/500008584,https://www.wikidata.org/wiki/Q62607058,1755–85,1755,1785,"Mahogany, white pine, chestnut",34 3/4 x 36 3/4 x 21 1/2 in. (88.3 x 93.3 x 54.6 cm),"Purchase, Emily Crane Chadbourne Bequest,',
        'Gifts of Mrs. J. Amory Haskell and Mrs. Russell',
        'Sage, by exchange, and The Sylmaris Collection,',
        'Gift of George Coe Graves, by exchange, 1972",Made in,Newport,,,United States,,,,,,,,,http://www.metmuseum.org/art/collection/search/2020,https://www.wikidata.org/wiki/Q116371818,11/21/2025 10:05:27 AM,"Metropolitan Museum of Art, New York, NY",,,',
        '"39.65.54a, b",False,True,False,11492,765,The American Wing,1939,Sculpture,A Chief of the Multnomah Tribe,American,,,,,1620874361,Artist|Founder," |Cast by",Hermon Atkins MacNeil|Roman Bronze Works,"American, Everett, Massachusetts 1866–1947 Queens, New York| "," | ","MacNeil, Hermon Atkins|Roman Bronze Works",American| ,1866      |          ,1947      |          ,|,http://vocab.getty.edu/page/ulan/500027891|,https://www.wikidata.org/wiki/Q610214|,1903; cast ca.1907,1903,1907,Bronze,37 x 10 x 10 1/4 in. (94 x 25.4 x 26 cm),"Bequest of Jacob Ruppert, 1939",,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/11492,https://www.wikidata.org/wiki/Q83559781,1/14/2026 4:51:02 AM,"Metropolitan Museum of Art, New York, NY",Bow and Arrow|Men," |http://vocab.getty.edu/page/aat/300025928",https://www.wikidata.org/wiki/Q19827042|https://www.wikidata.org/wiki/Q8441',
        '91.1.800,False,False,True,21814,,Arms and Armor,1891,Sword guard (Tsuba),Sword guard (&lt;i&gt;Tsuba&lt;/i&gt;) Depicting Bodhidharma (達磨図鐔),Japanese,,,,,,,,,,,,,,,,,,18th century,1701,1800,"Iron, gold, silver",D. 3 1/4 in. (8.3 cm); thickness 9/16 in. (1.4 cm); Wt. 8.9 oz. (252.3 g),"Edward C. Moore Collection, Bequest of Edward C. Moore, 1891",,,,,,,,,,,,Sword Furniture-Tsuba,,http://www.metmuseum.org/art/collection/search/21814,,10/6/2025 4:51:04 AM,"Metropolitan Museum of Art, New York, NY",Men,http://vocab.getty.edu/page/aat/300025928,https://www.wikidata.org/wiki/Q8441',
        '"14.40.559a, b",False,False,True,41318,,Asian Art,1914,Snuff bottle,,China,"Qing dynasty (1644–1911), Daoguang mark and period (1821–50)",,,,,,,,,,,,,,,,,,1821,1850,"Porcelain with overglazed enamel colors, ivory stopper",H. 2 1/2 in. (6.4 cm),"Bequest of Benjamin Altman, 1913",,,,,,,,,,,,Snuff Bottles,,http://www.metmuseum.org/art/collection/search/41318,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Ducks|Lotuses,http://vocab.getty.edu/page/aat/300250047|http://vocab.getty.edu/page/aat/300375570,https://www.wikidata.org/wiki/Q3736439|https://www.wikidata.org/wiki/Q3645698',
        '53.60.14,False,False,True,70993,,Asian Art,1953,Rank badge,흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge),Korea,Joseon dynasty (1392–1910),,,,,,,,,,,,,,,,,late 19th century,1867,1899,Silk embroidery on silk damask,8 1/2 x 8 in. (21.59 x 20.32 cm),"Seymour Fund, 1953",,,,,,,,,,,,Textiles-Embroidered,,http://www.metmuseum.org/art/collection/search/70993,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Cranes,http://vocab.getty.edu/page/aat/300254555,https://www.wikidata.org/wiki/Q25365',
        '14.40.675,True,True,True,192716,604,European Sculpture and Decorative Arts,1914,Relief,Madonna and Child with Angels,"Italian, Florence",,,,,16505,Artist," ",Antonio Rossellino,"Italian, Settignano 1427–ca. 1479 Florence"," ","Rossellino, Antonio",Italian,1427      ,1479      ,,http://vocab.getty.edu/page/ulan/500002855,https://www.wikidata.org/wiki/Q256079,ca. 1455–60,1450,1465,Marble with gilt details on halo and dress,"Overall (confirmed): H. 28 7/8 x W. 21 1/8 in., 90lb. (73.3 x 53.7 cm, 40.8237kg);',
        'Framed: H. 55 5/8 x W. 35 3/4 x D. 6 in., 145lb. (141.3 x 90.8 x 15.2 cm)","Bequest of Benjamin Altman, 1913",,,,,,,,,,,,Sculpture,,http://www.metmuseum.org/art/collection/search/192716,https://www.wikidata.org/wiki/Q29383525,4/2/2025 4:52:28 AM,"Metropolitan Museum of Art, New York, NY",Infants|Women|Angels|Madonna and Child,http://vocab.getty.edu/page/aat/300189561|http://vocab.getty.edu/page/aat/300025943|http://vocab.getty.edu/page/aat/300379004|http://vocab.getty.edu/page/ia/901000052,https://www.wikidata.org/wiki/Q998|https://www.wikidata.org/wiki/Q467|https://www.wikidata.org/wiki/Q235113|https://www.wikidata.org/wiki/Q9309699',
        '1979.206.193,False,True,False,312398,341,"Arts of Africa, Oceania, and the Americas",1979,Male figure,Made&ouml; (ambivalent spirit) altar figure,Senufo peoples,,,,,21915,Artist," ",Senufo artist," "," ",Senufo artist," ","          ","          ",,,,late 19th–mid-20th century,1870,1960,"Wood, pigment",H. 23 3/4 in. × W. 5 1/2 in. × D. 5 in. (60.3 × 14 × 12.7 cm),"The Michael C. Rockefeller Memorial Collection, Bequest of Nelson A. Rockefeller, 1979",,Korhogo,,,Côte d\'Ivoire,,,,,,Bandama River,Wood-Sculpture,,http://www.metmuseum.org/art/collection/search/312398,,12/20/2025 4:50:39 AM,"Metropolitan Museum of Art, New York, NY",Men,http://vocab.getty.edu/page/aat/300025928,https://www.wikidata.org/wiki/Q8441',
        '60.71.14,False,False,True,437403,,European Paintings,1960,Painting,Christ and the Woman of Samaria,,,,,,16229,Artist,Style of,Rembrandt,"Dutch, ca. 1655"," ",Rembrandt,Dutch,1606      ,1669      ,,http://vocab.getty.edu/page/ulan/500011051,https://www.wikidata.org/wiki/Q5598,,1650,1660,Oil on wood,25 x 19 1/4 in. (63.5 x 48.9 cm),"Bequest of Lillian S. Timken, 1959",,,,,,,,,,,,Paintings,,http://www.metmuseum.org/art/collection/search/437403,https://www.wikidata.org/wiki/Q19905093,9/17/2025 4:49:46 AM,"Metropolitan Museum of Art, New York, NY",Men|Women|Christ,http://vocab.getty.edu/page/aat/300025928|http://vocab.getty.edu/page/aat/300025943|http://vocab.getty.edu/page/ia/901000087,https://www.wikidata.org/wiki/Q8441|https://www.wikidata.org/wiki/Q467|https://www.wikidata.org/wiki/Q642420',
        '08.200.6,False,False,True,544141,108,Egyptian Art,1908,"Relief, temple of Amenemhat I",Lintel depicting Horus offering an &lt;em&gt;ankh&lt;/em&gt; sign to the Horus name of King Amenemhat I,,Middle Kingdom,Dynasty 12,reign of Amenemhat I -Senwosret I,,,,,,,,,,,,,,,ca. 1981–1952 BCE,-1986,-1947,"Limestone, paint","H. 61 × W. 96.5 × D. 13.3 cm, 182.3 kg (24 × 38 × 5 1/4 in., 402 lb.)","Rogers Fund, 1908",From,,,,Egypt,Memphite Region,Lisht North,Pyramid Temple of Amenemhat I,re-used in foundation,"MMA excavations, 1907–08",,,,http://www.metmuseum.org/art/collection/search/544141,https://www.wikidata.org/wiki/Q116249517,7/25/2026 4:56:29 AM,"Metropolitan Museum of Art, New York, NY",Horus,http://vocab.getty.edu/page/ia/901001076,https://www.wikidata.org/wiki/Q84122',
        '60.598.69,False,False,False,984631,,Drawings and Prints,1960,Print,Salutation (The Annunciation),,,,,,90239161652739176895,Engraver|Artist|Draftsman|Publisher," |After|After intermediary draftsman| ",Valentine Green|Federico Barocci|Josiah Boydell|John Boydell,"British, Salford 1739–1813 London|Italian, Urbino ca. 1535–1612 Urbino|British, Hawarden, Flintshire 1752–1817 Middlesex|British, Dorrington, Shropshire 1720–1804 London"," | | | ","Green, Valentine|Barocci, Federico|Boydell, Josiah|Boydell, John",British|Italian|British|British,1739      |1535      |1752      |1720      ,1813      |1612      |1817      |1804      ,|||,http://vocab.getty.edu/page/ulan/500021991|http://vocab.getty.edu/page/ulan/500115210|http://vocab.getty.edu/page/ulan/500000714|http://vocab.getty.edu/page/ulan/500000875,https://www.wikidata.org/wiki/Q5770067|https://www.wikidata.org/wiki/Q316731|https://www.wikidata.org/wiki/Q6290431|https://www.wikidata.org/wiki/Q321419,"November 17, 1778",1778,1778,Mezzotint,Sheet: 24 1/4 × 18 in. (61.6 × 45.7 cm),"Bequest of Julia H. Manges, in memory of her husband, Dr. Morris Manges, 1960",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/984631,,12/19/2026 4:57:40 AM,"Metropolitan Museum of Art, New York, NY",,,',
      ].join('\r\n')}\r\n`,
      'utf8',
    );

    const MIRROR_STUB_URLS = {
      lfsPointerUrl: 'https://raw.list-mirror.test/metmuseum/openaccess/master/MetObjects.csv',
      csvUrl: 'https://media.list-mirror.test/media/metmuseum/openaccess/master/MetObjects.csv',
      atomFeedUrl:
        'https://github.list-mirror.test/metmuseum/openaccess/commits/master/MetObjects.csv.atom',
      commitsApiUrl:
        'https://api.list-mirror.test/repos/metmuseum/openaccess/commits?path=MetObjects.csv&per_page=1',
    } as const;

    const mirrorTempDirs: string[] = [];

    function makeTempMirrorPath(filename = 'met-mirror.sqlite'): string {
      const dir = mkdtempSync(join(tmpdir(), 'met-list-mirror-'));
      mirrorTempDirs.push(dir);
      return join(dir, filename);
    }

    async function initSeededMirror(commitIsoUtc = '2026-12-21T13:06:00Z'): Promise<string> {
      const mirrorPath = makeTempMirrorPath();
      const oid = `sha256:${createHash('sha256').update(REPRO_SAMPLE_CSV).digest('hex')}`;
      const pointer = `version https://git-lfs.github.com/spec/v1\noid ${oid}\nsize ${REPRO_SAMPLE_CSV.byteLength}\n`;
      const atomXml = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><updated>${commitIsoUtc}</updated></entry></feed>`;
      const fetchImpl: typeof fetch = async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.hostname === 'raw.list-mirror.test') return new Response(pointer);
        if (url.hostname === 'media.list-mirror.test') return new Response(REPRO_SAMPLE_CSV);
        if (url.hostname === 'github.list-mirror.test') return new Response(atomXml);
        throw new Error(`Unexpected mirror stub URL: ${url.href}`);
      };
      const service = await initMetMirrorService(
        { mcpTransportType: 'stdio' },
        { mirrorPath, urls: MIRROR_STUB_URLS, fetchImpl },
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
      const baseline = await list({ departmentId: 10 });
      const baselinePage = pageOf(baseline);
      const baselineText = textOf(baseline);
      expect(baselinePage).not.toHaveProperty('rows');
      expect(baselinePage).not.toHaveProperty('rowsAsOf');

      await initMetMirrorService({ mcpTransportType: 'stdio' }, { mirrorPath: undefined });
      const unconfigured = await list({ departmentId: 10 });
      expect(pageOf(unconfigured)).toEqual(baselinePage);
      expect(textOf(unconfigured)).toBe(baselineText);

      const missingPath = makeTempMirrorPath('never-created.sqlite');
      await initMetMirrorService({ mcpTransportType: 'stdio' }, { mirrorPath: missingPath });
      const missing = await list({ departmentId: 10 });
      expect(pageOf(missing)).toEqual(baselinePage);
      expect(textOf(missing)).toBe(baselineText);
      expect(existsSync(missingPath)).toBe(false);

      const coldPath = makeTempMirrorPath('cold.sqlite');
      const coldService = await initMetMirrorService(
        { mcpTransportType: 'stdio' },
        { mirrorPath: coldPath },
      );
      await coldService.raw();
      const cold = await list({ departmentId: 10 });
      expect(pageOf(cold)).toEqual(baselinePage);
      expect(textOf(cold)).toBe(baselineText);

      const corruptPath = makeTempMirrorPath('corrupt.sqlite');
      writeFileSync(corruptPath, 'corrupt-not-sqlite-data', 'utf8');
      await initMetMirrorService({ mcpTransportType: 'stdio' }, { mirrorPath: corruptPath });
      const corrupt = await list({ departmentId: 10 });
      expect(pageOf(corrupt)).toEqual(baselinePage);
      expect(textOf(corrupt)).toBe(baselineText);
    });

    it('attaches rowsAsOf and rows in ascending objectIDs order from a ready SQLite mirror with 0 extra Met API calls', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      fetchMock.mockImplementation((request: unknown) =>
        new URL(String(request)).pathname === OBJECTS_PATH
          ? Promise.resolve(jsonResponse({ total: 4, objectIDs: [437403, 2020, 192716, 41318] }))
          : upstream(request),
      );

      const result = await list({});
      const page = pageOf(result);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(page.objectIDs).toEqual([2020, 41318, 192716, 437403]);
      expect(page.rowsAsOf).toBe('2026-12-21');
      expect(page.rows?.map((r) => r.objectID)).toEqual([2020, 41318, 192716, 437403]);
      expect(page.notice).toBeUndefined();

      const text = textOf(result);
      expect(text).toContain('**Object IDs:**\n2020, 41318, 192716, 437403');
      expect(text).toContain('**Rows as of:** 2026-12-21');
      expect(text).toContain('- **41318** — (Untitled)');
      expect(text).toContain('**Artist:** Style of Rembrandt');
      expect(readMarkdownText(text)).toContain(page.rows?.[0]?.creditLine ?? '');
    });

    it('joins the missing-ID notice with the over-500 limit-clamp notice without overwriting it', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      // 505 total IDs: 1 and 2020 are in the 11-row sample; the remaining 503 are not.
      const ids = [1, 2020, ...Array.from({ length: 503 }, (_, i) => 9_000_000 + i)];
      fetchMock.mockImplementation((request: unknown) =>
        new URL(String(request)).pathname === OBJECTS_PATH
          ? Promise.resolve(jsonResponse({ total: ids.length, objectIDs: ids }))
          : upstream(request),
      );

      const result = await list({ limit: 600 });
      const page = pageOf(result);
      expect(page.returned).toBe(500);
      expect(page.truncated).toBe(true);
      expect(page.rowsAsOf).toBe('2026-12-21');
      expect(page.rows?.map((r) => r.objectID)).toEqual([1, 2020]);
      expect(page.notice).toBe(
        'limit 600 is above the 500-ID page maximum, so this page was read with limit 500; continue from nextOffset. 498 returned object IDs are not in the local Open Access export (as of 2026-12-21); fetch them with met_get_object.',
      );
      const text = textOf(result);
      expect(text).toContain('limit 600 is above the 500-ID page maximum');
      expect(text).toContain(
        '498 returned object IDs are not in the local Open Access export (as of 2026-12-21); fetch them with met_get_object.',
      );
    });

    it('returns rows: [] with rowsAsOf and missing-ID notice when all returned IDs are absent from the export', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      // Department 10 fixture IDs (544100, 545138, 555799) are none of the 11 sample rows.
      const result = await list({ departmentId: 10 });
      const page = pageOf(result);
      expect(page.objectIDs).toEqual([544100, 545138, 555799]);
      expect(page.rowsAsOf).toBe('2026-12-21');
      expect(page.rows).toEqual([]);
      expect(page.notice).toBe(
        '3 returned object IDs are not in the local Open Access export (as of 2026-12-21); fetch them with met_get_object.',
      );
      const text = textOf(result);
      expect(text).toContain('**Object IDs:**\n544100, 545138, 555799');
      expect(text).toContain('**Rows as of:** 2026-12-21\n**Rows:** none in local export');
    });

    it('omits rows and rowsAsOf on zero-match and offset-past-the-end pages', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      for (const args of [{ departmentId: 10, updatedSince: '2026-09-27' }, { offset: 50 }]) {
        const result = await list(args);
        const page = pageOf(result);
        expect(page).not.toHaveProperty('rows');
        expect(page).not.toHaveProperty('rowsAsOf');
        expect(textOf(result)).not.toContain('**Rows as of:**');
      }
    });

    it('propagates caller abort during mirror lookup instead of failing soft', async () => {
      await initSeededMirror('2026-12-21T13:06:00Z');
      fetchMock.mockImplementation((request: unknown) =>
        new URL(String(request)).pathname === OBJECTS_PATH
          ? Promise.resolve(jsonResponse({ total: 1, objectIDs: [192716] }))
          : upstream(request),
      );

      // Prime the list cache so listObjects returns cleanly and lookupRows is the
      // step that observes the aborted signal directly.
      expect(pageOf(await list({ limit: 1 })).rows?.map((r) => r.objectID)).toEqual([192716]);

      const controller = new AbortController();
      controller.abort();

      const ctx = createMockContext({
        signal: controller.signal,
        errors: metListObjects.errors,
      });
      await expect(
        metListObjects.handler(metListObjects.input.parse({ limit: 1 }), ctx),
      ).rejects.toMatchObject({ name: 'AbortError' });

      const result = await runToolContract(
        metListObjects,
        { limit: 1 },
        { context: { signal: controller.signal } },
      );
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    });
  });
});
