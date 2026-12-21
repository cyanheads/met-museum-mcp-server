/**
 * @fileoverview Validate host replies and load only the records on the requested page.
 * @module scripts/explorer/page
 */
import type { App } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const PAGE_SIZE = 4;
const Launch = z.object({
  tool: z.enum(['met_list_objects', 'met_search_collections']),
  seed: z.record(z.string(), z.unknown()),
});
const Page = z.object({
  total: z.int().nonnegative(),
  objectIDs: z.array(z.int().positive()).max(PAGE_SIZE),
  nextOffset: z.int().nonnegative().nullable(),
  notice: z.string().optional(),
});
const Work = z.looseObject({
  objectID: z.int().positive(),
  title: z.string().optional(),
  objectDate: z.string().optional(),
  primaryImageSmall: z.string().optional(),
});
const Records = z.object({
  objects: z.array(Work),
  failed: z.array(z.object({ objectID: z.int(), error: z.string() })),
  notice: z.string().optional(),
});

type Reply = Awaited<ReturnType<App['callServerTool']>>;
export type Artwork = z.infer<typeof Work>;

function data(reply: Reply) {
  if (reply.isError)
    throw new Error(
      reply.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n') || 'The host rejected this request.',
    );
  return reply.structuredContent;
}

/** Hosts can supply the launch as structured output or the JSON line of the fenced fallback. */
export function launch(reply: Reply) {
  const first = reply.content[0];
  const structured = data(reply);
  if (structured) return Launch.parse(structured);
  const json =
    first?.type === 'text'
      ? first.text.split('\n').find((line) => line.startsWith('{'))
      : undefined;
  return Launch.parse(json && JSON.parse(json));
}

/** Keep the ID page and its cursor usable even if the batch call fails. */
export async function loadPage(
  app: Pick<App, 'callServerTool'>,
  { tool, seed }: z.infer<typeof Launch>,
  offset: number,
  signal: AbortSignal,
) {
  const page = Page.parse(
    data(
      await app.callServerTool(
        { name: tool, arguments: { ...seed, offset, limit: PAGE_SIZE } },
        { signal },
      ),
    ),
  );
  return loadRecords(app, page, signal);
}

/** Retry only missing IDs. Repeating the search can reorder tied results. */
export async function loadRecords(
  app: Pick<App, 'callServerTool'>,
  page: z.infer<typeof Page> & { objects?: Artwork[] },
  signal: AbortSignal,
) {
  const notices = page.notice ? [page.notice] : [];
  const objects = page.objects ?? [];
  const ids = page.objectIDs.filter((id) => !objects.some((work) => work.objectID === id));
  if (!ids.length) return { ...page, notices, objects, errors: [] };
  try {
    signal.throwIfAborted();
    const batch = Records.parse(
      data(
        await app.callServerTool(
          { name: 'met_get_object', arguments: { objectIDs: ids } },
          { signal },
        ),
      ),
    );
    if (batch.notice) notices.push(batch.notice);
    return {
      ...page,
      notices,
      objects: [...objects, ...batch.objects].sort(
        (a, b) => page.objectIDs.indexOf(a.objectID) - page.objectIDs.indexOf(b.objectID),
      ),
      errors: batch.failed.map((f) => `#${f.objectID} · ${f.error}`),
    };
  } catch (error) {
    signal.throwIfAborted();
    return {
      ...page,
      notices,
      objects,
      errors: [
        `Could not load records for ${ids.join(', ')}. ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

/** Share the exact record the user inspected, including unrecognized and null fields. */
export async function share(
  app: Pick<App, 'updateModelContext' | 'getHostCapabilities'>,
  work: Artwork,
) {
  const caps = app.getHostCapabilities()?.updateModelContext;
  if (!caps?.structuredContent && !caps?.text)
    throw new Error('This host does not support sharing records.');
  await app.updateModelContext(
    caps.structuredContent
      ? { structuredContent: work }
      : { content: [{ type: 'text', text: JSON.stringify(work) }] },
  );
}
