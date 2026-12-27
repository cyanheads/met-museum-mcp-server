/**
 * @fileoverview Collection explorer launch protocol and text fallback.
 * @module tests/tools/met-open-explorer.app-tool.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { metOpenExplorerUi } from '@/mcp-server/resources/definitions/met-open-explorer-ui.app-resource.js';
import { metOpenExplorer } from '@/mcp-server/tools/definitions/met-open-explorer.app-tool.js';
import { launch } from '../../scripts/explorer/page.js';

const createApp = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core', async (importActual) => ({
  ...(await importActual<typeof import('@cyanheads/mcp-ts-core')>()),
  createApp,
}));

it('pairs a fixed gallery with only the two Met image origins as CSP exceptions', async () => {
  await import('@/index.js');
  expect(createApp).toHaveBeenCalledWith(
    expect.objectContaining({
      tools: expect.arrayContaining([metOpenExplorer]),
      resources: expect.arrayContaining([metOpenExplorerUi]),
    }),
  );
  expect(metOpenExplorer._meta?.ui).toEqual({ resourceUri: 'ui://met-open-explorer/app.html' });
  expect(metOpenExplorerUi.uriTemplate).toBe('ui://met-open-explorer/app.html');
  expect(metOpenExplorerUi.mimeType).toBe('text/html;profile=mcp-app');
  expect(metOpenExplorerUi._meta?.ui).toEqual({
    csp: { resourceDomains: ['https://images.metmuseum.org', 'https://images2.metmuseum.org'] },
  });
});

it.each([
  [{}, 'met_list_objects', {}],
  [{ departmentId: 7 }, 'met_list_objects', { departmentId: 7 }],
  [{ hasImages: false }, 'met_search_collections', { q: '*', hasImages: false }],
  [
    { q: '<a> *art*', departmentId: 3 },
    'met_search_collections',
    { q: '<a> *art*', departmentId: 3 },
  ],
  [
    { medium: 'Prints', isOnView: false, geoLocation: ['Japan'], dateBegin: -40, dateEnd: 0 },
    'met_search_collections',
    {
      q: '*',
      isOnView: false,
      medium: 'Prints',
      geoLocation: ['Japan'],
      dateBegin: -40,
      dateEnd: 0,
    },
  ],
] satisfies [Record<string, unknown>, string, Record<string, unknown>][])(
  'opens %j on both surfaces',
  async (input, tool, seed) => {
    const result = await runToolContract(metOpenExplorer, input);
    expect(result.structuredContent).toEqual({ tool, seed });
    expect(result.content).toHaveLength(1);
    const block = result.content?.[0];
    if (block?.type !== 'text') throw new Error('Missing explorer fallback');
    expect(block.text).toContain('\n```json\n');
    expect(launch({ content: [{ type: 'text', text: block.text }] })).toEqual({ tool, seed });
    expect(result.content?.[0]).toMatchObject({ text: expect.stringContaining('met_get_object') });
  },
);

it.each([
  { q: ' ' },
  { medium: ' ' },
  { geoLocation: [' '] },
  { departmentId: 0 },
  { dateBegin: 1 },
  { dateEnd: 0 },
  { dateBegin: 1, dateEnd: 0 },
  { isHighlight: false },
])('rejects unusable seeds %j', async (input) => {
  expect(metOpenExplorer.input.safeParse(input).success).toBe(false);
});

describe('MET_BLANK_FILTERS_AS_UNSET (#72)', () => {
  interface CounterAdd {
    attributes: unknown;
    name: string;
    value: number;
  }

  async function loadTool(blankFiltersAsUnset?: string) {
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
    const { metOpenExplorer: tool } = await import(
      '@/mcp-server/tools/definitions/met-open-explorer.app-tool.js'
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

  afterEach(() => {
    vi.doUnmock('@cyanheads/mcp-ts-core/utils');
    vi.unstubAllEnvs();
  });

  it('wires getter-backed serverInputOptions into createApp({ input })', async () => {
    vi.resetModules();
    createApp.mockClear();
    const { serverInputOptions } = await import('@/config/server-config.js');
    await import('@/index.js');
    expect(createApp).toHaveBeenCalledWith(
      expect.objectContaining({
        input: serverInputOptions,
      }),
    );
  });

  it.each([
    [{ medium: '' }, 'met_list_objects', {}, 1],
    [{ geoLocation: [] }, 'met_list_objects', {}, 1],
    [{ geoLocation: [''] }, 'met_list_objects', {}, 1],
    [{ q: '', medium: '', matchField: '', geoLocation: '' }, 'met_list_objects', {}, 1],
    [
      { q: '', medium: '', matchField: '', geoLocation: '', departmentId: 7 },
      'met_list_objects',
      { departmentId: 7 },
      1,
    ],
    [{ q: '', departmentId: 7 }, 'met_list_objects', { departmentId: 7 }, 0],
    [{ query: '', departmentId: 7 }, 'met_list_objects', { departmentId: 7 }, 0],
    [
      { q: '', medium: 'Paintings', geoLocation: [''] },
      'met_search_collections',
      { q: '*', medium: 'Paintings' },
      1,
    ],
    [
      { q: 'armor', medium: '', matchField: 'Title', geoLocation: [''] },
      'met_search_collections',
      { q: 'armor', matchField: 'title' },
      1,
    ],
    [
      { q: '', geoLocation: 'France' },
      'met_search_collections',
      { q: '*', geoLocation: ['France'] },
      0,
    ],
  ] as const)(
    'by default normalizes %j to %s with seed %j',
    async (args, expectedTool, expectedSeed, expectedCount) => {
      const { added, call } = await loadTool();
      const result = await call(args);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ tool: expectedTool, seed: expectedSeed });
      const block = result.content?.[0];
      if (block?.type !== 'text') throw new Error('Missing explorer fallback');
      expect(launch({ content: [{ type: 'text', text: block.text }] })).toEqual({
        tool: expectedTool,
        seed: expectedSeed,
      });
      if (expectedCount === 1) {
        expect(added).toEqual([
          {
            name: 'met.filter.blank_unset',
            value: 1,
            attributes: { 'mcp.tool.name': 'met_open_explorer' },
          },
        ]);
      } else {
        expect(added).toEqual([]);
      }
    },
  );

  it('with MET_BLANK_FILTERS_AS_UNSET=false rejects all blank form fields', async () => {
    const { added, call } = await loadTool('false');

    for (const args of [
      { q: '' },
      { query: '' },
      { keyword: '' },
      { medium: '' },
      { matchField: '' },
      { geoLocation: '' },
      { geoLocation: [] },
      { geoLocation: [''] },
      { q: '', medium: '', matchField: '', geoLocation: '' },
    ]) {
      const result = await call(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    }
    expect(added).toEqual([]);
  });

  it.each([undefined, 'false'] as const)(
    'MET_BLANK_FILTERS_AS_UNSET=%s preserves whitespace, multi-location, unknown matchField rejections, and string_as_array/string_as_option repairs',
    async (env) => {
      const { added, call } = await loadTool(env);

      for (const args of [
        { q: '   ' },
        { medium: '   ' },
        { geoLocation: ['   '] },
        { geoLocation: ['France', ''] },
        { geoLocation: ['France', 'Egypt'] },
        { matchField: 'subject' },
        { dateBegin: 1800, medium: '' },
        { q: '   ', medium: '' },
      ]) {
        const result = await call(args);
        expect(result.isError, JSON.stringify(args)).toBe(true);
      }
      expect(added).toEqual([]);

      const repaired = await call({ q: 'armor', matchField: 'Title', geoLocation: 'France' });
      expect(repaired.isError).toBeFalsy();
      expect(repaired.structuredContent).toEqual({
        tool: 'met_search_collections',
        seed: { q: 'armor', matchField: 'title', geoLocation: ['France'] },
      });
    },
  );

  it('keeps tools/list input and output schemas byte-identical across both modes', async () => {
    const { tool: enabledTool } = await loadTool();
    const { tool: disabledTool } = await loadTool('false');
    const toSchema = (schema: z.ZodType) =>
      JSON.stringify(schema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }));
    expect(toSchema(enabledTool.input)).toBe(toSchema(disabledTool.input));
    expect(toSchema(enabledTool.output)).toBe(toSchema(disabledTool.output));
  });
});
