/**
 * @fileoverview Host exchanges for paging, partial records and sharing.
 * @module tests/explorer/page.test
 */
import type { App } from '@modelcontextprotocol/ext-apps';
import { expect, it, vi } from 'vitest';
import { launch, loadPage, loadRecords, share } from '../../scripts/explorer/page.js';

const start = { tool: 'met_search_collections', seed: { q: '*', departmentId: 7 } } as const;
const signal = new AbortController().signal;
const work = {
  objectID: 3,
  title: '<b>Fragment</b>',
  measurements: null,
  tags: [{ term: 'Cat' }],
  isPublicDomain: false,
};
const page = { total: 70, nextOffset: 16, objectIDs: [3, 4], notice: 'Combined count.' };
const reply = (structuredContent: Record<string, unknown>) => ({ content: [], structuredContent });

it('reads either launch surface, rejecting unrelated tools', () => {
  expect(launch(reply(start))).toEqual(start);
  expect(
    launch({
      content: [
        {
          type: 'text',
          text: 'Met Collection Explorer\n\n```json\n{"tool":"met_list_objects","seed":{}}\n```',
        },
      ],
    }),
  ).toEqual({ tool: 'met_list_objects', seed: {} });
  expect(() => launch(reply({ tool: 'other', seed: {} }))).toThrow();
});

it('keeps the cursor, both notices and per-ID errors on a short page', async () => {
  const callServerTool = vi
    .fn<App['callServerTool']>()
    .mockResolvedValueOnce(reply(page))
    .mockResolvedValueOnce(
      reply({ objects: [work], notice: 'Partial.', failed: [{ objectID: 4, error: 'Stale ID' }] }),
    );
  const loaded = await loadPage({ callServerTool }, start, 12, signal);
  expect(callServerTool.mock.calls).toEqual([
    [
      {
        name: 'met_search_collections',
        arguments: { q: '*', departmentId: 7, limit: 4, offset: 12 },
      },
      { signal },
    ],
    [{ name: 'met_get_object', arguments: { objectIDs: [3, 4] } }, { signal }],
  ]);
  expect(loaded).toMatchObject({
    nextOffset: 16,
    objects: [work],
    notices: ['Combined count.', 'Partial.'],
    errors: ['#4 · Stale ID'],
  });
});

it.each([
  { total: 0, nextOffset: null },
  { total: 70, nextOffset: 20 },
  { total: 12, nextOffset: null },
])('avoids empty batch calls for %j', async (cursor) => {
  const callServerTool = vi
    .fn<App['callServerTool']>()
    .mockResolvedValueOnce(reply({ ...cursor, objectIDs: [] }));
  expect(await loadPage({ callServerTool }, start, 16, signal)).toMatchObject({
    ...cursor,
    objects: [],
    errors: [],
  });
  expect(callServerTool).toHaveBeenCalledTimes(1);
});

it('retains successful records across failed retries and restores page order on recovery', async () => {
  const callServerTool = vi
    .fn<App['callServerTool']>()
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(reply({ objects: [{ objectID: 4 }], failed: [] }));
  const partial = { ...page, objectIDs: [4, 3], objects: [work] };
  const failed = await loadRecords({ callServerTool }, partial, signal);
  expect(failed.objects).toEqual([work]);
  expect(failed.errors).toEqual(['Could not load records for 4. Offline']);
  const recovered = await loadRecords({ callServerTool }, failed, signal);
  expect(recovered.objects).toEqual([{ objectID: 4 }, work]);
  expect(recovered.errors).toEqual([]);
  expect(recovered.notices).toEqual(['Combined count.']);
  expect(recovered.nextOffset).toBe(16);
});

it('keeps a full page usable when its records fail', async () => {
  const callServerTool = vi
    .fn<App['callServerTool']>()
    .mockResolvedValueOnce(reply({ ...page, objectIDs: [3, 4, 5, 6] }))
    .mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: 'Blocked' }] });
  expect(await loadPage({ callServerTool }, start, 12, signal)).toMatchObject({
    nextOffset: 16,
    notices: ['Combined count.'],
    errors: [expect.stringContaining('Blocked')],
  });
});

it('surfaces list failures without a fabricated count', async () => {
  const callServerTool = vi.fn<App['callServerTool']>().mockResolvedValueOnce({
    isError: true,
    content: [{ type: 'text', text: 'Unknown department' }],
  });
  await expect(
    loadPage(
      { callServerTool },
      { tool: 'met_list_objects', seed: { departmentId: 999 } },
      0,
      signal,
    ),
  ).rejects.toThrow('Unknown department');
});

it('propagates cancellation during hydration', async () => {
  const controller = new AbortController();
  const callServerTool = vi
    .fn<App['callServerTool']>()
    .mockResolvedValueOnce(reply(page))
    .mockImplementationOnce(async () => {
      controller.abort();
      controller.signal.throwIfAborted();
      return reply({});
    });
  await expect(loadPage({ callServerTool }, start, 12, controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('loads pages cleanly when met_search_collections and met_list_objects include local mirror rows (#71)', async () => {
  const mirrorFields = {
    rowsAsOf: '2026-12-21',
    rows: [
      {
        objectID: 3,
        title: null,
        objectName: 'Snuff bottle',
        artistPrefix: '',
        artistDisplayName: '',
        artistSuffix: '',
        artistRole: '',
        objectDate: '1821',
        accessionNumber: '14.40.559a, b',
        creditLine: 'Purchase,\nBequest of Benjamin Altman, 1913',
        GalleryNumber: '',
        isPublicDomain: true,
      },
    ],
  };

  for (const launchTarget of [
    start,
    { tool: 'met_list_objects', seed: { departmentId: 10 } } as const,
  ]) {
    const callServerTool = vi
      .fn<App['callServerTool']>()
      .mockResolvedValueOnce(reply({ ...page, ...mirrorFields }))
      .mockResolvedValueOnce(reply({ objects: [work], failed: [] }));
    const loaded = await loadPage({ callServerTool }, launchTarget, 12, signal);
    expect(loaded).toMatchObject({
      total: 70,
      nextOffset: 16,
      objectIDs: [3, 4],
      objects: [work],
      notices: ['Combined count.'],
      errors: [],
    });
    expect(loaded).not.toHaveProperty('rows');
    expect(loaded).not.toHaveProperty('rowsAsOf');
  }
});

it('shares the selected record without a lookup, using only supported content types', async () => {
  const updateModelContext = vi.fn<App['updateModelContext']>().mockResolvedValue({});
  await share(
    {
      updateModelContext,
      getHostCapabilities: () => ({ updateModelContext: { structuredContent: {} } }),
    },
    work,
  );
  await share(
    { updateModelContext, getHostCapabilities: () => ({ updateModelContext: { text: {} } }) },
    work,
  );
  await expect(
    share({ updateModelContext, getHostCapabilities: () => ({}) }, work),
  ).rejects.toThrow('does not support sharing');
  expect(updateModelContext.mock.calls).toEqual([
    [{ structuredContent: work }],
    [{ content: [{ type: 'text', text: JSON.stringify(work) }] }],
  ]);
});
