/**
 * @fileoverview Unit tests for the shared local mirror row output schema,
 * missing-row notice, and `content[]` formatter (`mirror-rows.ts`).
 * @module tests/tools/mirror-rows.test
 */

import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  formatMirrorRows,
  mirrorRowsOutputFields,
  missingMirrorRowsNotice,
} from '@/mcp-server/tools/mirror-rows.js';
import type { MetMirrorRow } from '@/services/met/met-mirror-service.js';
import { readMarkdownText } from '../helpers/read-markdown-text.js';

const markdown = new MarkdownIt('commonmark');

const SAMPLE_ROW: MetMirrorRow = {
  objectID: 2020,
  title: 'Chest of Drawers',
  objectName: 'Chest of drawers',
  artistPrefix: 'Attributed to',
  artistDisplayName: 'John Goddard',
  objectDate: '1755–85',
  accessionNumber: '1972.130a, b',
  creditLine: 'Purchase, Emily Crane Chadbourne Bequest, 1972',
  GalleryNumber: '753',
  isPublicDomain: true,
};

function topLevelBlocks(text: string): string[] {
  return markdown
    .parse(text, {})
    .filter((t) => t.level === 0 && t.nesting === 1)
    .map((t) => t.type.replace(/_open$/, ''));
}

describe('missingMirrorRowsNotice', () => {
  it('uses singular phrasing for 1 missing object ID', () => {
    expect(missingMirrorRowsNotice(1, '2026-12-21')).toBe(
      '1 returned object ID is not in the local Open Access export (as of 2026-12-21); fetch it with met_get_object.',
    );
  });

  it('uses plural phrasing for multiple missing object IDs', () => {
    expect(missingMirrorRowsNotice(4, '2026-12-21')).toBe(
      '4 returned object IDs are not in the local Open Access export (as of 2026-12-21); fetch them with met_get_object.',
    );
  });
});

describe('formatMirrorRows', () => {
  it('returns [] when both rowsAsOf and rows are undefined so callers stay byte-identical', () => {
    expect(formatMirrorRows(undefined, undefined)).toEqual([]);
  });

  it('renders every field of a full row including isPublicDomain true and false', () => {
    const publicLines = formatMirrorRows('2026-12-21', [
      SAMPLE_ROW,
      {
        objectID: 1,
        title: 'One-dollar Liberty Head Coin',
        objectName: 'Coin',
        artistPrefix: '',
        artistDisplayName: 'James Barton Longacre',
        objectDate: '1853',
        accessionNumber: '1979.486.1',
        creditLine: 'Gift of Heinz L. Stoppelmann, 1979',
        GalleryNumber: '',
        isPublicDomain: false,
      },
    ]);

    expect(publicLines).toEqual([
      '',
      '**Rows as of:** 2026-12-21',
      '',
      '- **2020** — Chest of Drawers | **Object name:** Chest of drawers | **Artist:** Attributed to John Goddard | **Date:** 1755–85 | **Accession:** 1972.130a, b | **Credit:** Purchase, Emily Crane Chadbourne Bequest, 1972 | **Gallery:** 753 | **isPublicDomain:** Yes (CC0)',
      '- **1** — One-dollar Liberty Head Coin | **Object name:** Coin | **Artist:** James Barton Longacre | **Date:** 1853 | **Accession:** 1979.486.1 | **Credit:** Gift of Heinz L. Stoppelmann, 1979 | **Gallery:** — | **isPublicDomain:** No',
    ]);
  });

  it('renders (Untitled) for title: null and dashes for empty attribution, date, and gallery', () => {
    const lines = formatMirrorRows('2026-12-21', [
      {
        objectID: 41318,
        title: null,
        objectName: 'Snuff bottle',
        artistPrefix: '',
        artistDisplayName: '',
        objectDate: '',
        accessionNumber: '14.40.559a, b',
        creditLine: 'Bequest of Benjamin Altman, 1913',
        GalleryNumber: '',
        isPublicDomain: true,
      },
    ]);

    expect(lines.join('\n')).toBe(
      [
        '',
        '**Rows as of:** 2026-12-21',
        '',
        '- **41318** — (Untitled) | **Object name:** Snuff bottle | **Artist:** — | **Date:** — | **Accession:** 14.40.559a, b | **Credit:** Bequest of Benjamin Altman, 1913 | **Gallery:** — | **isPublicDomain:** Yes (CC0)',
      ].join('\n'),
    );
  });

  it('renders an explicit empty-rows marker when rows is [] and rowsAsOf is set', () => {
    expect(formatMirrorRows('2026-12-21', [])).toEqual([
      '',
      '**Rows as of:** 2026-12-21',
      '**Rows:** none in local export',
    ]);
  });

  it('is total across partial optional combinations (rowsAsOf alone or rows alone)', () => {
    expect(formatMirrorRows('2026-12-21', undefined)).toEqual(['', '**Rows as of:** 2026-12-21']);
    expect(formatMirrorRows(undefined, [])).toEqual(['', '**Rows:** none in local export']);
    expect(formatMirrorRows(undefined, [SAMPLE_ROW])).toEqual([
      '',
      '- **2020** — Chest of Drawers | **Object name:** Chest of drawers | **Artist:** Attributed to John Goddard | **Date:** 1755–85 | **Accession:** 1972.130a, b | **Credit:** Purchase, Emily Crane Chadbourne Bequest, 1972 | **Gallery:** 753 | **isPublicDomain:** Yes (CC0)',
    ]);
  });

  it('preserves multiline values carrying block markers without injecting headings or splitting adjacent rows', () => {
    const multilineRow: MetMirrorRow = {
      objectID: 2020,
      title: 'Chest of Drawers\r\n# Injected Title Heading',
      objectName: 'Chest of drawers\r\n- Injected bullet',
      artistPrefix: 'Attributed to\r\n> Quote',
      artistDisplayName: 'John Goddard\r\n# Artist Heading',
      objectDate: '1755–85',
      accessionNumber: '1972.130a, b',
      creditLine: 'Purchase, Emily Crane Chadbourne Bequest,\r\n# Credit Heading\r\n- Next line',
      GalleryNumber: '753',
      isPublicDomain: true,
    };
    const neighborRow: MetMirrorRow = {
      ...SAMPLE_ROW,
      objectID: 192716,
      title: 'Madonna and Child with Angels',
      artistPrefix: '',
      artistDisplayName: 'Antonio Rossellino',
    };

    const text = formatMirrorRows('2026-12-21', [multilineRow, neighborRow]).join('\n').trimStart();
    const tokens = markdown.parse(text, {});
    const listItems = tokens.filter((t) => t.type === 'list_item_open');

    expect(topLevelBlocks(text)).toEqual(['paragraph', 'bullet_list']);
    expect(listItems).toHaveLength(2);

    const readBack = readMarkdownText(text);
    expect(readBack).toContain(multilineRow.title!);
    expect(readBack).toContain(multilineRow.objectName);
    expect(readBack).toContain(multilineRow.artistPrefix);
    expect(readBack).toContain(multilineRow.artistDisplayName);
    expect(readBack).toContain(multilineRow.creditLine);
    expect(readBack).toContain('192716 — Madonna and Child with Angels');
  });
});

describe('mirrorRowsOutputFields', () => {
  const schema = z.object(mirrorRowsOutputFields);

  it('accepts omitted fields and populated mirror rows including title: null', () => {
    expect(schema.parse({})).toEqual({});
    const parsed = schema.parse({
      rowsAsOf: '2026-12-21',
      rows: [SAMPLE_ROW, { ...SAMPLE_ROW, objectID: 41318, title: null }],
    });
    expect(parsed.rowsAsOf).toBe('2026-12-21');
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows?.[1]?.title).toBeNull();
  });
});
