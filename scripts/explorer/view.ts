/// <reference lib="dom" />
/**
 * @fileoverview Browser entry point for the sandboxed Met gallery.
 * @module scripts/explorer/view
 */
import './sandbox.js';
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import { metImageUrl } from '../../src/services/met/image-url.js';
import { type Artwork, launch, loadPage, loadRecords, share } from './page.js';

const app = new App({ name: 'Met Collection Explorer', version: '1.0.0' });
function required<T extends HTMLElement = HTMLElement>(selector: string) {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing gallery element ${selector}`);
  return node;
}
const grid = required('#grid');
const detail = required('#detail');
const status = required('#status');
const notices = required('#notices');
const errors = required('#errors');
const previous = required<HTMLButtonElement>('#previous');
const next = required<HTMLButtonElement>('#next');
const retry = required<HTMLButtonElement>('#retry');

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function picture(work: Artwork) {
  const frame = element('figure', 'No preview');
  const url = work.primaryImageSmall && metImageUrl(work.primaryImageSmall);
  if (url) {
    const img = element('img');
    img.alt = work.title || `Object ${work.objectID}`;
    img.referrerPolicy = 'no-referrer';
    img.onerror = () => {
      frame.textContent = 'Preview unavailable';
    };
    img.src = url.href;
    frame.replaceChildren(img);
  }
  return frame;
}

function card(work: Artwork) {
  const button = element('button');
  const title = work.title || `Object ${work.objectID}`;
  button.setAttribute('aria-pressed', 'false');
  button.setAttribute('aria-controls', 'detail');
  button.append(
    picture(work),
    element('strong', title),
    element('small', [work.objectDate, `#${work.objectID}`].filter(Boolean).join(' · ')),
  );
  button.onclick = () => {
    for (const sibling of grid.children)
      sibling.setAttribute('aria-pressed', String(sibling === button));
    const panel = element('article');
    const heading = element('h2', title);
    heading.tabIndex = -1;
    const facts = element('dl');
    const artist = [work.artistPrefix, work.artistDisplayName, work.artistSuffix]
      .filter(Boolean)
      .join(' ');
    for (const [key, value] of Object.entries({
      Object: work.objectID,
      Date: work.objectDate,
      Attribution: artist,
      Role: work.artistRole,
      Culture: work.culture,
      Medium: work.medium,
      Dimensions: work.dimensions,
      Department: work.department,
      Credit: work.creditLine,
      'Public domain': work.isPublicDomain,
    })) {
      if (value != null && value !== '')
        facts.append(element('dt', key), element('dd', String(value)));
    }
    const full = element('details');
    full.append(
      element('summary', 'Full catalog record'),
      element('pre', JSON.stringify(work, null, 2)),
    );
    const send = element('button', 'Share with model');
    send.id = 'share';
    const feedback = element('p');
    feedback.id = 'feedback';
    feedback.role = 'status';
    send.onclick = async () => {
      send.disabled = true;
      feedback.textContent = '';
      try {
        await share(app, work);
        send.textContent = 'Shared with model';
      } catch (error) {
        feedback.textContent = error instanceof Error ? error.message : String(error);
        send.disabled = false;
      }
    };
    panel.append(heading, facts, full, send, feedback);
    detail.replaceChildren(picture(work), panel);
    heading.focus();
  };
  return button;
}

// One full search page normally costs five Met API requests.
const PAGE_INTERVAL_MS = 60_000;
const MAX_CACHED_PAGES = 20;
let active: AbortController | undefined;
let countdown: number | undefined;
function clearPage() {
  window.clearTimeout(countdown);
  previous.onclick = next.onclick = retry.onclick = null;
  previous.textContent = 'Previous';
  next.textContent = 'Next';
  retry.textContent = 'Retry page';
  previous.disabled = next.disabled = true;
  retry.hidden = true;
  grid.replaceChildren();
  detail.replaceChildren();
  notices.replaceChildren();
  errors.replaceChildren();
}

function failure(error: unknown) {
  status.textContent = 'Unable to load';
  errors.textContent = error instanceof Error ? error.message : String(error);
}

app.ontoolresult = async (reply) => {
  active?.abort();
  clearPage();
  try {
    const start = launch(reply);
    required('#seed').textContent =
      Object.entries(start.seed)
        .map(([name, value]) => `${name}: ${value}`)
        .join(' · ') || 'All departments';
    const controller = new AbortController();
    active = controller;
    const history: number[] = [];
    const pages = new Map<number, Awaited<ReturnType<typeof loadPage>>>();
    let readyAt = 0;

    function controls(cursor: number | null) {
      const seconds = Math.ceil((readyAt - performance.now()) / 1000);
      function update(
        button: HTMLButtonElement,
        label: string,
        available: boolean,
        cached = false,
      ) {
        const waiting = seconds > 0 && available && !cached;
        button.disabled = !available || waiting;
        button.textContent = waiting ? `${label} (${seconds}s)` : label;
        return waiting;
      }
      const prior = history.at(-1);
      const back = update(
        previous,
        'Previous',
        prior !== undefined,
        prior !== undefined && pages.has(prior),
      );
      const forward = update(next, 'Next', cursor !== null, cursor !== null && pages.has(cursor));
      const again = update(retry, 'Retry page', !retry.hidden);
      if (back || forward || again) countdown = window.setTimeout(() => controls(cursor), 1000);
    }

    async function show(offset: number, refresh = false) {
      clearPage();
      status.textContent = 'Loading works…';
      let page = pages.get(offset);
      const request = !page || refresh;
      try {
        if (!page) page = await loadPage(app, start, offset, controller.signal);
        else if (refresh) page = await loadRecords(app, page, controller.signal);
        if (controller.signal.aborted) return;
        pages.delete(offset);
        pages.set(offset, page);
        if (pages.size > MAX_CACHED_PAGES) {
          const oldest = pages.keys().next();
          if (!oldest.done) pages.delete(oldest.value);
        }
        status.textContent =
          page.total === 0
            ? 'No matches'
            : !page.objectIDs.length
              ? 'No IDs on this page'
              : `Page ${history.length + 1} · ${page.total.toLocaleString()} total`;
        grid.replaceChildren(...page.objects.map(card));
        notices.replaceChildren(...page.notices.map((note) => element('p', note)));
        errors.replaceChildren(...page.errors.map((message) => element('p', message)));
        retry.hidden = !page.errors.length;
        const cursor = page.nextOffset;
        if (cursor !== null) {
          next.onclick = () => {
            history.push(offset);
            return show(cursor);
          };
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        failure(error);
        retry.hidden = false;
      }
      if (request) readyAt = performance.now() + PAGE_INTERVAL_MS;
      retry.onclick = () => show(offset, true);
      previous.onclick = () => show(history.pop() ?? 0);
      controls(page?.nextOffset ?? null);
    }
    await show(0);
  } catch (error) {
    failure(error);
  }
};
app.ontoolcancelled = () => {
  active?.abort();
  clearPage();
  status.textContent = 'Explorer cancelled';
};
function theme(context?: Partial<McpUiHostContext>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context?.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}
app.onhostcontextchanged = theme;
try {
  await app.connect();
  theme(app.getHostContext());
} catch (error) {
  failure(error);
}
