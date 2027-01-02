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
import { type MetMirrorRow, MetMirrorRowSchema } from '@/services/met/met-mirror-service.js';
import { readMarkdownText } from '../helpers/read-markdown-text.js';

const markdown = new MarkdownIt('commonmark');

const SAMPLE_ROW: MetMirrorRow = {
  objectID: 2020,
  title: 'Chest of Drawers',
  objectName: 'Chest of drawers',
  artistPrefix: 'Attributed to',
  artistDisplayName: 'John Goddard',
  artistSuffix: '',
  artistRole: 'Maker',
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
        artistSuffix: '',
        artistRole: 'Maker',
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
      '- **2020** — Chest of Drawers | **Object name:** Chest of drawers | **Artist:** Attributed to John Goddard | **Artist role:** Maker | **Date:** 1755–85 | **Accession:** 1972.130a, b | **Credit:** Purchase, Emily Crane Chadbourne Bequest, 1972 | **Gallery:** 753 | **isPublicDomain:** Yes (CC0)',
      '- **1** — One-dollar Liberty Head Coin | **Object name:** Coin | **Artist:** James Barton Longacre | **Artist role:** Maker | **Date:** 1853 | **Accession:** 1979.486.1 | **Credit:** Gift of Heinz L. Stoppelmann, 1979 | **Gallery:** — | **isPublicDomain:** No',
    ]);
  });

  it('renders (title not in export — use met_get_object) for title: null and dashes for empty attribution, role, date, and gallery', () => {
    const lines = formatMirrorRows('2026-12-21', [
      {
        objectID: 41318,
        title: null,
        objectName: 'Snuff bottle',
        artistPrefix: '',
        artistDisplayName: '',
        artistSuffix: '',
        artistRole: '',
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
        '- **41318** — (title not in export — use met_get_object) | **Object name:** Snuff bottle | **Artist:** — | **Artist role:** — | **Date:** — | **Accession:** 14.40.559a, b | **Credit:** Bequest of Benjamin Altman, 1913 | **Gallery:** — | **isPublicDomain:** Yes (CC0)',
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
      '- **2020** — Chest of Drawers | **Object name:** Chest of drawers | **Artist:** Attributed to John Goddard | **Artist role:** Maker | **Date:** 1755–85 | **Accession:** 1972.130a, b | **Credit:** Purchase, Emily Crane Chadbourne Bequest, 1972 | **Gallery:** 753 | **isPublicDomain:** Yes (CC0)',
    ]);
  });

  it('preserves multiline values carrying block markers without injecting headings or splitting adjacent rows', () => {
    const multilineRow: MetMirrorRow = {
      objectID: 2020,
      title: 'Chest of Drawers\r\n# Injected Title Heading',
      objectName: 'Chest of drawers\r\n- Injected bullet',
      artistPrefix: 'Attributed to\r\n> Quote',
      artistDisplayName: 'John Goddard\r\n# Artist Heading',
      artistSuffix: '(?)\r\n- Suffix bullet',
      artistRole: 'Maker\r\n> Role Quote',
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
      artistSuffix: '',
      artistRole: 'Artist',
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
    expect(readBack).toContain(multilineRow.artistSuffix);
    expect(readBack).toContain(multilineRow.artistRole);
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

  it('discloses export-order contributor selection and met_get_object escalation on MetMirrorRowSchema (#85)', () => {
    const displayNameDesc = MetMirrorRowSchema.shape.artistDisplayName.description ?? '';
    expect(displayNameDesc).toMatch(/first non-excluded contributor/i);
    expect(displayNameDesc).toMatch(/export order/i);
    expect(displayNameDesc).toMatch(/multiple contributors/i);
    expect(displayNameDesc).toContain('met_get_object');

    const prefixDesc = MetMirrorRowSchema.shape.artistPrefix.description ?? '';
    const suffixDesc = MetMirrorRowSchema.shape.artistSuffix.description ?? '';
    const roleDesc = MetMirrorRowSchema.shape.artistRole.description ?? '';
    expect(prefixDesc).toMatch(/selected contributor|export order/i);
    expect(suffixDesc).toMatch(/artistDisplayName/);
    expect(roleDesc).toMatch(/selected contributor|export order/i);
  });
});

describe('attribution suffix/role and blank title rendering (#80, #81)', () => {
  it('joins artistSuffix (space-separated or comma-attached), appends Artist role, and renders blank titles as (title not in export — use met_get_object)', () => {
    const rows: MetMirrorRow[] = [
      {
        objectID: 53976,
        title: null,
        objectName: 'Print',
        artistPrefix: '',
        artistDisplayName: 'Kubo Shunman',
        artistSuffix: '(?)',
        artistRole: 'Artist',
        objectDate: '19th century',
        accessionNumber: 'JP2210',
        creditLine: 'H. O. Havemeyer Collection',
        GalleryNumber: '',
        isPublicDomain: true,
      },
      {
        objectID: 4586,
        title: '[Castle Garden, New York]',
        objectName: 'Pitcher',
        artistPrefix: '',
        artistDisplayName: 'Ralph Stevenson',
        artistSuffix: ', at his Cobridge Pottery',
        artistRole: 'Maker',
        objectDate: 'ca. 1820–ca. 1832',
        accessionNumber: '98.1.8',
        creditLine: 'Gift of Mrs. Isaac Gibson Jaffray, 1898',
        GalleryNumber: '',
        isPublicDomain: false,
      },
      {
        objectID: 456947,
        title: "Sitara, Interior Door Curtain of the Ka'ba",
        objectName: 'Sitara',
        artistPrefix: '',
        artistDisplayName: 'Sultan Abdülhamid II',
        artistSuffix: '(r. 1876–1909)',
        artistRole: 'Patron',
        objectDate: 'dated 1315 AH/1897–98 CE',
        accessionNumber: '2009.59.1',
        creditLine: 'Gift of Professor Maan Z. Madina, 2009',
        GalleryNumber: '',
        isPublicDomain: true,
      },
      {
        objectID: 70993,
        title: 'Civil-Official Hyungbae (Rank Badge)',
        objectName: 'Rank badge',
        artistPrefix: '',
        artistDisplayName: '',
        artistSuffix: '',
        artistRole: '',
        objectDate: 'late 19th century',
        accessionNumber: '53.60.14',
        creditLine: 'Seymour Fund, 1953',
        GalleryNumber: '',
        isPublicDomain: true,
      },
      {
        objectID: 990020,
        title: 'Suffix-only Record',
        objectName: 'Print',
        artistPrefix: '',
        artistDisplayName: '',
        artistSuffix: ', Paris',
        artistRole: 'Publisher',
        objectDate: '1890',
        accessionNumber: '2026.99',
        creditLine: 'Gift',
        GalleryNumber: '',
        isPublicDomain: false,
      },
    ];

    const text = formatMirrorRows('2026-12-28', rows).join('\n');
    expect(text).toContain(
      '- **53976** — (title not in export — use met_get_object) | **Object name:** Print | **Artist:** Kubo Shunman (?) | **Artist role:** Artist |',
    );
    expect(text).toContain(
      '- **4586** — \\[Castle Garden, New York\\] | **Object name:** Pitcher | **Artist:** Ralph Stevenson, at his Cobridge Pottery | **Artist role:** Maker |',
    );
    expect(text).toContain(
      '**Artist:** Sultan Abdülhamid II (r. 1876–1909) | **Artist role:** Patron |',
    );
    expect(text).toContain('**Artist:** — | **Artist role:** — |');
    expect(text).toContain('**Artist:** , Paris | **Artist role:** Publisher |');
    // CommonMark must preserve `met_get_object` verbatim without turning underscores into emphasis.
    expect(markdown.render(text)).not.toContain('<em>');
    expect(readMarkdownText(text)).toContain('(title not in export — use met_get_object)');
  });
});
