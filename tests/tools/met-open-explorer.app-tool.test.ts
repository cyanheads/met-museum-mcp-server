/**
 * @fileoverview Collection explorer launch protocol and text fallback.
 * @module tests/tools/met-open-explorer.app-tool.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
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
  { geoLocation: [] },
  { departmentId: 0 },
  { dateBegin: 1 },
  { dateEnd: 0 },
  { dateBegin: 1, dateEnd: 0 },
  { isHighlight: false },
])('rejects unusable seeds %j', async (input) => {
  expect(metOpenExplorer.input.safeParse(input).success).toBe(false);
});
