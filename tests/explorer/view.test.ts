/**
 * @fileoverview Gallery navigation through the host callbacks with a virtual clock.
 * @module tests/explorer/view.test
 */
import { readFileSync } from 'node:fs';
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

interface MockElement {
  append: (...children: unknown[]) => void;
  children: MockElement[];
  disabled: boolean;
  focus: () => void;
  hidden: boolean;
  id: string;
  onclick: () => unknown;
  replaceChildren: (...children: unknown[]) => void;
  setAttribute: () => void;
  tabIndex: number;
  tag: string;
  textContent: string;
}

function element(tag = 'div'): MockElement {
  const node: MockElement = {
    tag,
    id: '',
    tabIndex: 0,
    textContent: '',
    disabled: false,
    hidden: false,
    children: [],
    onclick: async () => {},
    focus() {},
    replaceChildren(...children: unknown[]) {
      node.children = children as MockElement[];
    },
    setAttribute() {},
    append(...children: unknown[]) {
      node.children.push(...(children as MockElement[]));
    },
  };
  return node;
}
const previous = element('button');
const next = element('button');
const retry = element('button');
const status = element('span');
const detail = element('section');
const gridBase = element('section');
const grid = {
  ...gridBase,
  replaceChildren: vi.fn((...children: unknown[]) => {
    grid.children = children as MockElement[];
  }),
};
const nodes = new Map<string, MockElement>(
  Object.entries({
    '#previous': previous,
    '#next': next,
    '#retry': retry,
    '#status': status,
    '#grid': grid,
    '#detail': detail,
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

it('passes raw multiline catalog values untouched into gallery cards and detail facts (#73)', async () => {
  const dagger = {
    objectID: 453253,
    title: 'Dagger with Hilt\r\nBlue Bull (Nilgai)',
    objectDate: 'late 19th \r\ncentury',
    artistPrefix: 'Attributed to',
    artistDisplayName: 'Workshop\r\nLine 2',
    artistSuffix: '',
    artistRole: 'Maker\r\nGuild',
    culture: 'South Indian\r\n',
    medium: 'Hilt: Nephrite\r\nBlade: Watered steel',
    dimensions: 'Image: 5 in.\r\nMount: 7 in.',
    department: 'Islamic\r\nArt',
    creditLine: 'Gift line 1,\r\nGift line 2',
    isPublicDomain: true,
  };
  calls
    .mockResolvedValueOnce(reply({ total: 1, objectIDs: [453253], nextOffset: null }))
    .mockResolvedValueOnce(reply({ objects: [dagger], failed: [] }));

  await start('1985.58a, b');

  const [cardButton] = grid.children;
  expect(cardButton?.tag).toBe('button');
  const strong = cardButton?.children.find((child) => child.tag === 'strong');
  const small = cardButton?.children.find((child) => child.tag === 'small');
  expect(strong?.textContent).toBe(dagger.title);
  expect(small?.textContent).toBe(`${dagger.objectDate} · #453253`);

  cardButton?.onclick();
  const article = detail.children.find((child) => child.tag === 'article');
  const heading = article?.children.find((child) => child.tag === 'h2');
  const dl = article?.children.find((child) => child.tag === 'dl');
  expect(heading?.textContent).toBe(dagger.title);

  const facts = new Map<string, string>();
  const dlChildren = dl?.children ?? [];
  for (let i = 0; i < dlChildren.length; i += 2) {
    facts.set(dlChildren[i]!.textContent, dlChildren[i + 1]!.textContent);
  }
  expect(facts.get('Date')).toBe(dagger.objectDate);
  expect(facts.get('Attribution')).toBe('Attributed to Workshop\r\nLine 2');
  expect(facts.get('Role')).toBe(dagger.artistRole);
  expect(facts.get('Culture')).toBe(dagger.culture);
  expect(facts.get('Medium')).toBe(dagger.medium);
  expect(facts.get('Dimensions')).toBe(dagger.dimensions);
  expect(facts.get('Department')).toBe(dagger.department);
  expect(facts.get('Credit')).toBe(dagger.creditLine);
});

it('preserves line breaks in explorer CSS for gallery text and detail headings/facts (#73)', () => {
  const html = readFileSync(new URL('../../scripts/explorer/view.html', import.meta.url), 'utf8');
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  const preWrapBlocks = [...style.matchAll(/([^{}]+)\{([^{}]*white-space:\s*pre-wrap[^{}]*)\}/g)];
  const selectors = new Set(
    preWrapBlocks.flatMap(([, selectorList]) =>
      selectorList!.split(',').map((selector) => selector.trim().replace(/\s+/g, ' ')),
    ),
  );
  expect(selectors.has('#grid button strong')).toBe(true);
  expect(selectors.has('#grid button small')).toBe(true);
  expect(selectors.has('#detail h2')).toBe(true);
  expect(selectors.has('#detail dd')).toBe(true);
});

it('uses top-aligned stretch flex column layout on #grid button so row pictures align (#75)', () => {
  const html = readFileSync(new URL('../../scripts/explorer/view.html', import.meta.url), 'utf8');
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  const block = style.match(/#grid button\s*\{([^{}]*)\}/)?.[1] ?? '';
  expect(block).toContain('display: flex;');
  expect(block).toContain('flex-direction: column;');
  expect(block).toContain('justify-content: flex-start;');
  expect(block).toContain('align-items: stretch;');
  expect(block).not.toContain('align-content: start');
});
