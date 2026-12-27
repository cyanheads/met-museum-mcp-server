/**
 * @fileoverview The shared blank-filter normalization mechanism of
 * met_search_collections and met_open_explorer (#72), tabled once at its seam:
 * form-blank detection, explorer schema refinement, search validation and
 * normalization, explorer key stripping, `ctx.log.debug` output, and the lazy
 * `met.filter.blank_unset` counter across both MET_BLANK_FILTERS_AS_UNSET modes.
 * @module tests/tools/blank-filters.test
 */

import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface CounterAdd {
  attributes: unknown;
  name: string;
  value: number;
}

/**
 * Fresh `server-config` and `blank-filters` modules with `createCounter`
 * recording every counter created and incremented. `setup` parses the config
 * after import, matching `createApp()`'s lifecycle.
 */
async function load({ env, setup = true }: { env?: string | undefined; setup?: boolean } = {}) {
  vi.resetModules();
  if (env !== undefined) vi.stubEnv('MET_BLANK_FILTERS_AS_UNSET', env);
  const created: string[] = [];
  const added: CounterAdd[] = [];
  vi.doMock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
    createCounter: (name: string) => {
      created.push(name);
      return {
        add: (value: number, attributes: unknown) => added.push({ name, value, attributes }),
      };
    },
  }));
  const config = await import('@/config/server-config.js');
  const blankFilters = await import('@/mcp-server/tools/blank-filters.js');
  const runSetup = () => config.getServerConfig();
  if (setup) runSetup();
  return { ...blankFilters, added, created, runSetup };
}

afterEach(() => {
  vi.doUnmock('@cyanheads/mcp-ts-core/utils');
  vi.unstubAllEnvs();
});

describe('isBlankGeoLocation', () => {
  it.each([
    [undefined, false],
    [[], true],
    [[''], true],
    [['   '], false],
    [['France'], false],
    [['', ''], false],
    [['France', ''], false],
  ] as const)('classifies %j as %s', async (value, expected) => {
    const { isBlankGeoLocation } = await load();
    expect(isBlankGeoLocation(value)).toBe(expected);
  });
});

describe('hasValidExplorerTextFilters', () => {
  it.each([
    [undefined, {}, true],
    [undefined, { medium: '' }, true],
    [undefined, { geoLocation: [] }, true],
    [undefined, { geoLocation: [''] }, true],
    [undefined, { medium: '', geoLocation: [''] }, true],
    [undefined, { q: '   ' }, false],
    [undefined, { medium: '   ' }, false],
    [undefined, { geoLocation: ['   '] }, false],
    [undefined, { q: '   ', medium: '' }, false],
    [undefined, { medium: 'Paintings', geoLocation: ['France'] }, true],
    ['false', {}, true],
    ['false', { medium: '' }, false],
    ['false', { geoLocation: [] }, false],
    ['false', { geoLocation: [''] }, false],
    ['false', { q: '   ' }, false],
    ['false', { medium: '   ' }, false],
    ['false', { geoLocation: ['   '] }, false],
    ['false', { medium: 'Paintings', geoLocation: ['France'] }, true],
  ] as const)('MET_BLANK_FILTERS_AS_UNSET=%s: %j => %s', async (env, input, expected) => {
    const { hasValidExplorerTextFilters } = await load({ env });
    expect(hasValidExplorerTextFilters(input)).toBe(expected);
  });

  it('reads config dynamically after setup() without parsing env at import', async () => {
    const { hasValidExplorerTextFilters, runSetup } = await load({ env: 'false', setup: false });

    expect(hasValidExplorerTextFilters({ medium: '' })).toBe(true);
    expect(hasValidExplorerTextFilters({ geoLocation: [] })).toBe(true);

    runSetup();

    expect(hasValidExplorerTextFilters({ medium: '' })).toBe(false);
    expect(hasValidExplorerTextFilters({ geoLocation: [] })).toBe(false);
  });
});

describe('resolveBlankFilters', () => {
  it('normalizes medium: "", geoLocation: [], and geoLocation: [""] to undefined by default', async () => {
    const { resolveBlankFilters } = await load();

    expect(resolveBlankFilters({ medium: '' })).toEqual({
      ok: true,
      medium: undefined,
      geoLocation: undefined,
      unsetFields: ['medium'],
    });
    expect(resolveBlankFilters({ geoLocation: [] })).toEqual({
      ok: true,
      medium: undefined,
      geoLocation: undefined,
      unsetFields: ['geoLocation'],
    });
    expect(resolveBlankFilters({ geoLocation: [''] })).toEqual({
      ok: true,
      medium: undefined,
      geoLocation: undefined,
      unsetFields: ['geoLocation'],
    });
    expect(resolveBlankFilters({ medium: '', geoLocation: [''] })).toEqual({
      ok: true,
      medium: undefined,
      geoLocation: undefined,
      unsetFields: ['medium', 'geoLocation'],
    });
  });

  it('passes through non-blank values and omitted fields with no unsetFields', async () => {
    const { resolveBlankFilters } = await load();

    expect(resolveBlankFilters({})).toEqual({
      ok: true,
      medium: undefined,
      geoLocation: undefined,
      unsetFields: [],
    });
    expect(resolveBlankFilters({ medium: 'Paintings', geoLocation: ['France'] })).toEqual({
      ok: true,
      medium: 'Paintings',
      geoLocation: ['France'],
      unsetFields: [],
    });
  });

  it.each([undefined, 'false'] as const)(
    'MET_BLANK_FILTERS_AS_UNSET=%s: rejects whitespace-only medium and geoLocation',
    async (env) => {
      const { resolveBlankFilters } = await load({ env });

      expect(resolveBlankFilters({ medium: '   ' })).toEqual({
        ok: false,
        message: 'medium is blank — supply an object type such as "Paintings", or omit the filter.',
      });
      expect(resolveBlankFilters({ geoLocation: ['   '] })).toEqual({
        ok: false,
        message:
          'geoLocation contains a blank entry — every value must be a non-blank location name.',
      });
      // Mixed form-blank medium + whitespace-only geoLocation fails on geoLocation when blanks
      // are allowed, and on medium first in strict mode.
      expect(resolveBlankFilters({ medium: '', geoLocation: ['   '] })).toEqual({
        ok: false,
        message:
          env === 'false'
            ? 'medium is blank — supply an object type such as "Paintings", or omit the filter.'
            : 'geoLocation contains a blank entry — every value must be a non-blank location name.',
      });
    },
  );

  it('with MET_BLANK_FILTERS_AS_UNSET=false restores exact #13 rejection messages', async () => {
    const { resolveBlankFilters } = await load({ env: 'false' });

    expect(resolveBlankFilters({ medium: '' })).toEqual({
      ok: false,
      message: 'medium is blank — supply an object type such as "Paintings", or omit the filter.',
    });
    expect(resolveBlankFilters({ geoLocation: [] })).toEqual({
      ok: false,
      message: 'geoLocation is an empty array — supply at least one location, or omit the filter.',
    });
    expect(resolveBlankFilters({ geoLocation: [''] })).toEqual({
      ok: false,
      message:
        'geoLocation contains a blank entry — every value must be a non-blank location name.',
    });
  });
});

describe('recordBlankFiltersUnset', () => {
  it('does nothing when unsetFields is empty and creates no counter', async () => {
    const { recordBlankFiltersUnset, created, added } = await load();
    const ctx = createMockContext();
    const log = ctx.log as MockContextLogger;

    recordBlankFiltersUnset([], 'met_search_collections', ctx);

    expect(created).toEqual([]);
    expect(added).toEqual([]);
    expect(log.calls).toEqual([]);
  });

  it('logs at debug and increments lazy met.filter.blank_unset once per call with mcp.tool.name', async () => {
    const { recordBlankFiltersUnset, created, added } = await load();
    const ctx = createMockContext();
    const log = ctx.log as MockContextLogger;

    expect(created).toEqual([]);

    recordBlankFiltersUnset(['medium', 'geoLocation'], 'met_search_collections', ctx);
    recordBlankFiltersUnset(['geoLocation'], 'met_open_explorer', ctx);

    expect(created).toEqual(['met.filter.blank_unset']);
    expect(added).toEqual([
      {
        name: 'met.filter.blank_unset',
        value: 1,
        attributes: { 'mcp.tool.name': 'met_search_collections' },
      },
      {
        name: 'met.filter.blank_unset',
        value: 1,
        attributes: { 'mcp.tool.name': 'met_open_explorer' },
      },
    ]);
    expect(log.calls).toEqual([
      {
        level: 'debug',
        msg: 'Normalized blank optional filters to unset',
        data: { tool: 'met_search_collections', fields: ['medium', 'geoLocation'] },
      },
      {
        level: 'debug',
        msg: 'Normalized blank optional filters to unset',
        data: { tool: 'met_open_explorer', fields: ['geoLocation'] },
      },
    ]);
  });
});

describe('omitBlankFilters', () => {
  it('returns the input untouched when no blank filters are present', async () => {
    const { omitBlankFilters, created, added } = await load();
    const ctx = createMockContext();
    const log = ctx.log as MockContextLogger;
    const input = { q: 'armor', medium: 'Paintings', departmentId: 4 };

    const result = omitBlankFilters(input, 'met_open_explorer', ctx);

    expect(result).toBe(input);
    expect(created).toEqual([]);
    expect(added).toEqual([]);
    expect(log.calls).toEqual([]);
  });

  it('omits stripped blank keys completely, keeps non-blank keys, and emits log + counter', async () => {
    const { omitBlankFilters, created, added } = await load();
    const ctx = createMockContext();
    const log = ctx.log as MockContextLogger;

    const result = omitBlankFilters(
      { q: 'armor', medium: '', geoLocation: [''], departmentId: 7 },
      'met_open_explorer',
      ctx,
    );

    expect(result).toEqual({ q: 'armor', departmentId: 7 });
    expect(Object.hasOwn(result, 'medium')).toBe(false);
    expect(Object.hasOwn(result, 'geoLocation')).toBe(false);
    expect(created).toEqual(['met.filter.blank_unset']);
    expect(added).toEqual([
      {
        name: 'met.filter.blank_unset',
        value: 1,
        attributes: { 'mcp.tool.name': 'met_open_explorer' },
      },
    ]);
    expect(log.calls).toEqual([
      {
        level: 'debug',
        msg: 'Normalized blank optional filters to unset',
        data: { tool: 'met_open_explorer', fields: ['medium', 'geoLocation'] },
      },
    ]);
  });

  it('keeps a non-blank sibling while stripping the blank one', async () => {
    const { omitBlankFilters, added } = await load();
    const ctx = createMockContext();

    const result = omitBlankFilters(
      { medium: 'Paintings', geoLocation: [] },
      'met_open_explorer',
      ctx,
    );

    expect(result).toEqual({ medium: 'Paintings' });
    expect(Object.hasOwn(result, 'geoLocation')).toBe(false);
    expect(added).toEqual([
      {
        name: 'met.filter.blank_unset',
        value: 1,
        attributes: { 'mcp.tool.name': 'met_open_explorer' },
      },
    ]);
  });

  it('does not strip when MET_BLANK_FILTERS_AS_UNSET=false', async () => {
    const { omitBlankFilters, created, added } = await load({ env: 'false' });
    const ctx = createMockContext();
    const input = { medium: '', geoLocation: [] as string[] };

    expect(omitBlankFilters(input, 'met_open_explorer', ctx)).toBe(input);
    expect(created).toEqual([]);
    expect(added).toEqual([]);
  });
});
