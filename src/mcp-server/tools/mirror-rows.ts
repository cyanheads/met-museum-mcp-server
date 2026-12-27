/**
 * @fileoverview Shared output schema, missing-row notice, and `content[]`
 * formatter for local Met Open Access CSV mirror rows attached to
 * `met_search_collections` and `met_list_objects`.
 * @module mcp-server/tools/mirror-rows
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { type MetMirrorRow, MetMirrorRowSchema } from '@/services/met/met-mirror-service.js';

/** Optional mirror fields spread into both list tools' output schemas. */
export const mirrorRowsOutputFields = {
  rowsAsOf: z
    .string()
    .optional()
    .describe(
      'Export commit date (YYYY-MM-DD) of the local Met Open Access CSV mirror used to populate rows; omitted when no ready local mirror is configured.',
    ),
  rows: z
    .array(
      MetMirrorRowSchema.describe(
        'Normalized summary row for one artwork from the local Met Open Access CSV mirror.',
      ),
    )
    .optional()
    .describe(
      'One summary row per returned objectID found in the local Met Open Access CSV export (CC0, The Metropolitan Museum of Art; entity-decoded and italic-tag-stripped), in objectIDs order. Omitted when no ready local mirror is configured; IDs missing from the export have no row.',
    ),
};

/**
 * Notice appended when a ready local mirror omits one or more returned IDs,
 * directing callers to `met_get_object` for the missing works.
 */
export function missingMirrorRowsNotice(missingCount: number, rowsAsOf: string): string {
  return missingCount === 1
    ? `1 returned object ID is not in the local Open Access export (as of ${rowsAsOf}); fetch it with met_get_object.`
    : `${missingCount} returned object IDs are not in the local Open Access export (as of ${rowsAsOf}); fetch them with met_get_object.`;
}

const prose = (value: string): string => escapeMarkdownInline(value) || '—';

function formatMirrorRow(row: MetMirrorRow): string {
  const title = row.title === null ? '(Untitled)' : escapeMarkdownInline(row.title) || '(Untitled)';
  const artist =
    [row.artistPrefix, row.artistDisplayName].filter(Boolean).map(escapeMarkdownInline).join(' ') ||
    '—';
  return `- **${row.objectID}** — ${title} | **Object name:** ${prose(row.objectName)} | **Artist:** ${artist} | **Date:** ${prose(row.objectDate)} | **Accession:** ${prose(row.accessionNumber)} | **Credit:** ${prose(row.creditLine)} | **Gallery:** ${prose(row.GalleryNumber)} | **isPublicDomain:** ${row.isPublicDomain ? 'Yes (CC0)' : 'No'}`;
}

/**
 * Format optional local mirror rows for `content[]`, preserving every field
 * through `escapeMarkdownInline` and returning `[]` when neither field is set
 * so output stays byte-identical without a ready mirror.
 */
export function formatMirrorRows(
  rowsAsOf: string | undefined,
  rows: readonly MetMirrorRow[] | undefined,
): string[] {
  if (rowsAsOf === undefined && rows === undefined) return [];

  const lines: string[] = [''];
  if (rowsAsOf !== undefined) {
    lines.push(`**Rows as of:** ${escapeMarkdownInline(rowsAsOf)}`);
  }
  if (rows === undefined) return lines;
  if (rows.length === 0) {
    lines.push('**Rows:** none in local export');
    return lines;
  }
  if (rowsAsOf !== undefined) lines.push('');
  for (const row of rows) {
    lines.push(formatMirrorRow(row));
  }
  return lines;
}
