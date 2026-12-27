/**
 * @fileoverview Launch a client-side gallery without charging a text client for any searches.
 * @module mcp-server/tools/definitions/met-open-explorer.app-tool
 */
import { appTool, z } from '@cyanheads/mcp-ts-core';
import { hasValidExplorerTextFilters, omitBlankFilters } from '@/mcp-server/tools/blank-filters.js';
import { metSearchCollections } from './met-search-collections.tool.js';

const seed = metSearchCollections.input.omit({ limit: true, offset: true }).extend({
  q: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Keyword. With filters alone the explorer searches for "*". Leave all fields except departmentId unset to browse.',
    ),
});

export const metOpenExplorer = appTool('met_open_explorer', {
  resourceUri: 'ui://met-open-explorer/app.html',
  title: 'Met Collection Explorer',
  description:
    'Open an interactive gallery in an MCP Apps host. Browse the whole collection or a department, or start from a keyword and search filters. The gallery calls the listed tool to validate the department, apply filters and show notices. It loads up to four works per page and can share a selected record with the model. For IDs or text results use met_list_objects or met_search_collections directly.',
  annotations: { readOnlyHint: true, idempotentHint: true },
  inputAliases: { query: 'q', keyword: 'q' },
  input: seed
    .refine(
      ({ dateBegin, dateEnd }) =>
        dateBegin === undefined
          ? dateEnd === undefined
          : dateEnd !== undefined && dateBegin <= dateEnd,
      'Supply both dateBegin and dateEnd in chronological order, or omit both.',
    )
    .refine(
      hasValidExplorerTextFilters,
      'Supply a nonblank keyword, medium or location, or omit the field.',
    ),
  output: z.object({
    tool: z
      .enum(['met_list_objects', 'met_search_collections'])
      .describe('Tool the gallery calls for object IDs.'),
    seed: seed.describe('Arguments for that tool before paging.'),
  }),
  handler(input, ctx) {
    const normalized = omitBlankFilters(input, 'met_open_explorer', ctx);
    if (
      Object.entries(normalized).some(
        ([key, value]) => key !== 'departmentId' && value !== undefined,
      )
    ) {
      return {
        tool: 'met_search_collections' as const,
        seed: { ...normalized, q: normalized.q ?? '*' },
      };
    }
    return { tool: 'met_list_objects' as const, seed: normalized };
  },
  format(result) {
    return [
      {
        type: 'text',
        text: `Met Collection Explorer — on a text-only host call \`${result.tool}\` with the seed below and limit 4. Follow nextOffset until null, even after an empty page. Pass objectIDs to \`met_get_object\` for records.\n\n\`\`\`json\n${JSON.stringify(result)}\n\`\`\``,
      },
    ];
  },
});
