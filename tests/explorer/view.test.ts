/**
 * @fileoverview Gallery navigation through the host callbacks with a virtual clock.
 * @module tests/explorer/view.test
 */
import type { App } from '@modelcontextprotocol/ext-apps';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  connect: async () => {},
  getHostContext: () => undefined,
  callServerTool: vi.fn<App['callServerTool']>(),
  ontoolresult:
    vi.fn<
      (reply: { content: never[]; structuredContent: Record<string, unknown> }) => Promise<void>
    >(),
  ontoolcancelled: vi.fn<() => void>(),
}));
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: vi.fn(function App() {
    return host;
  }),
}));

function element() {
  return {
    textContent: '',
    disabled: false,
    hidden: false,
    onclick: async () => {},
    replaceChildren(..._children: unknown[]) {},
    setAttribute() {},
    append() {},
  };
}
const previous = element();
const next = element();
const retry = element();
const status = element();
const grid = { ...element(), replaceChildren: vi.fn() };
const nodes = new Map(
  Object.entries({
    '#previous': previous,
    '#next': next,
    '#retry': retry,
    '#status': status,
    '#grid': grid,
  }),
);
const reply = (structuredContent: Record<string, unknown>) => ({ content: [], structuredContent });
const start = (q: string) =>
  host.ontoolresult(reply({ tool: 'met_search_collections', seed: { q } }));
const calls = host.callServerTool;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', {
    querySelector: (selector: string) => nodes.get(selector) ?? element(),
    createElement: element,
  });
  await import('../../scripts/explorer/view.js');
  calls.mockImplementation(async ({ name, arguments: args }) => {
    if (name === 'met_get_object') {
      const ids = args?.objectIDs;
      if (!Array.isArray(ids)) throw new Error('Missing IDs');
      return reply({ objects: ids.map((objectID) => ({ objectID })), failed: [] });
    }
    const offset = Number(args?.offset);
    return reply({
      total: 400,
      nextOffset: offset + 4,
      objectIDs: [1, 2, 3, 4].map((id) => id + offset),
    });
  });
});

afterEach(() => {
  host.ontoolcancelled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  calls.mockReset();
});

it('loads only the initial four works on launch, then stops on cancellation', async () => {
  await start('vase');
  expect(calls.mock.calls.map(([input]) => input)).toEqual([
    { name: 'met_search_collections', arguments: { q: 'vase', offset: 0, limit: 4 } },
    { name: 'met_get_object', arguments: { objectIDs: [1, 2, 3, 4] } },
  ]);
  expect(status.textContent).toBe('Page 1 · 400 total');
  host.ontoolcancelled();
  expect(status.textContent).toBe('Explorer cancelled');
  expect(next.disabled).toBe(true);
});

it('spaces new pages past five turns and revisits them immediately in both directions', async () => {
  await start('vase');
  for (let turn = 1; turn <= 7; turn++) {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(next.disabled).toBe(true);
    expect(next.textContent).toContain('1s');
    expect(calls).toHaveBeenCalledTimes(turn * 2);
    await vi.advanceTimersByTimeAsync(1);
    expect(next.disabled).toBe(false);
    await next.onclick();
  }
  expect(calls).toHaveBeenCalledTimes(16);
  await previous.onclick();
  await previous.onclick();
  expect(status.textContent).toBe('Page 6 · 400 total');
  expect(next.disabled).toBe(false);
  await next.onclick();
  await next.onclick();
  expect(calls).toHaveBeenCalledTimes(16);
  expect(next.disabled).toBe(true);
});

it('reuses empty and short pages with their actual cursor, and isolates new launches', async () => {
  calls
    .mockResolvedValueOnce(reply({ total: 22, objectIDs: [], nextOffset: 8, notice: 'Filtered.' }))
    .mockResolvedValueOnce(reply({ total: 22, objectIDs: [9], nextOffset: null }));
  await start('vase');
  await vi.advanceTimersByTimeAsync(60_000);
  await next.onclick();
  expect(calls.mock.calls[1]?.[0].arguments?.offset).toBe(8);
  expect(next.disabled).toBe(true);
  await previous.onclick();
  expect(status.textContent).toBe('No IDs on this page');
  await next.onclick();
  expect(grid.replaceChildren.mock.lastCall).toHaveLength(1);
  expect(calls).toHaveBeenCalledTimes(3);
  await start('portrait');
  expect(calls.mock.calls[3]?.[0].arguments).toEqual({ q: 'portrait', offset: 0, limit: 4 });
  expect(previous.disabled).toBe(true);
  host.ontoolcancelled();
  expect(vi.getTimerCount()).toBe(0);
});

it('paces an evicted page but keeps the nineteen most recent predecessors available', async () => {
  await start('vase');
  for (let i = 0; i < 20; i++) {
    await vi.advanceTimersByTimeAsync(60_000);
    await next.onclick();
  }
  for (let i = 0; i < 19; i++) {
    expect(previous.disabled).toBe(false);
    await previous.onclick();
  }
  expect(calls).toHaveBeenCalledTimes(42);
  expect(previous.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(previous.disabled).toBe(false);
  await previous.onclick();
  expect(calls.mock.calls[42]?.[0].arguments?.offset).toBe(0);
});

it('paces retries and requests only missing records on a partial page', async () => {
  calls
    .mockResolvedValueOnce(reply({ total: 2, objectIDs: [1, 2], nextOffset: null }))
    .mockResolvedValueOnce(
      reply({ objects: [{ objectID: 2 }], failed: [{ objectID: 1, error: 'Blocked' }] }),
    );
  await start('vase');
  expect(retry.hidden).toBe(false);
  expect(retry.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(retry.disabled).toBe(false);
  await retry.onclick();
  expect(calls.mock.calls.slice(2).map(([input]) => input)).toEqual([
    { name: 'met_get_object', arguments: { objectIDs: [1] } },
  ]);
  expect(grid.replaceChildren.mock.lastCall).toHaveLength(2);
  expect(retry.hidden).toBe(true);
});

it('charges a failed search and retries it without losing navigation', async () => {
  await start('vase');
  calls.mockRejectedValueOnce(new Error('Service unavailable'));
  await vi.advanceTimersByTimeAsync(60_000);
  await next.onclick();
  expect(status.textContent).toBe('Unable to load');
  expect(previous.disabled).toBe(false);
  expect(retry.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  await retry.onclick();
  expect(status.textContent).toBe('Page 2 · 400 total');
  expect(calls.mock.calls[3]?.[0].arguments?.offset).toBe(4);
  expect(retry.hidden).toBe(true);
});

it('ignores stale responses and pacing timers when the host replaces the launch', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof reply>>();
  calls.mockReturnValueOnce(pending.promise);
  const stale = start('vase');
  await start('portrait');
  pending.resolve(reply({ total: 0, objectIDs: [], nextOffset: null }));
  await stale;
  expect(status.textContent).toBe('Page 1 · 400 total');
  expect(calls).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(30_000);
  await start('new');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(next.disabled).toBe(true);
  host.ontoolcancelled();
  expect(vi.getTimerCount()).toBe(0);
});
