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

const BLANK_TITLE_PLACEHOLDER = '(title not in export — use met_get_object)';

const prose = (value: string): string => escapeMarkdownInline(value) || '—';

/**
 * Trim leading and trailing spaces/tabs only, never `\r` or `\n`, so embedded
 * line breaks on attribution parts survive intact.
 */
const trimHorizontal = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === ' ' || value[start] === '\t')) start++;
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
  return value.slice(start, end);
};

/**
 * Join lead attribution parts matching `met_get_object`: qualifier and name
 * separated by a space, then suffix directly after a leading comma (`, Paris`)
 * or after a space otherwise (`(?)`, `(r. 1876–1909)`).
 */
function formatAttribution(row: MetMirrorRow): string {
  const named = [trimHorizontal(row.artistPrefix), trimHorizontal(row.artistDisplayName)]
    .filter(Boolean)
    .join(' ');
  const suffix = trimHorizontal(row.artistSuffix);
  if (!named || !suffix) return named || suffix;
  return suffix.startsWith(',') ? `${named}${suffix}` : `${named} ${suffix}`;
}

function formatMirrorRow(row: MetMirrorRow): string {
  const title = escapeMarkdownInline(row.title ?? '') || BLANK_TITLE_PLACEHOLDER;
  const artist = prose(formatAttribution(row));
  return `- **${row.objectID}** — ${title} | **Object name:** ${prose(row.objectName)} | **Artist:** ${artist} | **Artist role:** ${prose(row.artistRole)} | **Date:** ${prose(row.objectDate)} | **Accession:** ${prose(row.accessionNumber)} | **Credit:** ${prose(row.creditLine)} | **Gallery:** ${prose(row.GalleryNumber)} | **isPublicDomain:** ${row.isPublicDomain ? 'Yes (CC0)' : 'No'}`;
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
