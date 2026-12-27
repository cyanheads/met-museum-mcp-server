/**
 * @fileoverview Integration and unit tests for `MetMirrorService` against real
 * SQLite (on both Bun `bun:sqlite` and Node `better-sqlite3`), using the
 * verbatim 11-row Met Open Access CSV fixture (UTF-8 BOM + 54-column header +
 * CRLF + quoted embedded CRLF). Covers field normalization, Atom-first commit
 * dates ignoring `Last-Modified`, Commits API fallback, LFS unchanged no-op
 * refresh, final-page monotonic checkpoints, index-backed snapshot tombstones,
 * mid-stream truncation/corruption resilience, no-create read guard, fail-soft
 * lookup, caller abort propagation, and compiled child-process refresh + SIGTERM
 * teardown.
 * @module tests/services/met/met-mirror-service.test
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { schedulerService } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatCheckpoint,
  MetMirrorRowSchema,
  MetMirrorService,
  parseAtomUpdated,
  parseCheckpoint,
  parseLfsPointer,
  parseMirrorUrlArgs,
  STAGE_READ_PAGE_SQL,
  STALE_SNAPSHOT_IDS_SQL,
} from '@/services/met/met-mirror-service.js';

/**
 * Verbatim lines of the 11-row Met Open Access CSV sample (UTF-8 BOM prepended
 * and lines joined with CRLF when encoded below). Kept as LF TypeScript literals
 * so git/editor line-ending settings can never corrupt embedded CRLFs.
 */
const REPRO_SAMPLE_LINES = [
  'Object Number,Is Highlight,Is Timeline Work,Is Public Domain,Object ID,Gallery Number,Department,AccessionYear,Object Name,Title,Culture,Period,Dynasty,Reign,Portfolio,Constituent ID,Artist Role,Artist Prefix,Artist Display Name,Artist Display Bio,Artist Suffix,Artist Alpha Sort,Artist Nationality,Artist Begin Date,Artist End Date,Artist Gender,Artist ULAN URL,Artist Wikidata URL,Object Date,Object Begin Date,Object End Date,Medium,Dimensions,Credit Line,Geography Type,City,State,County,Country,Region,Subregion,Locale,Locus,Excavation,River,Classification,Rights and Reproduction,Link Resource,Object Wikidata URL,Metadata Date,Repository,Tags,Tags AAT URL,Tags Wikidata URL',
  '1979.486.1,False,False,False,1,,The American Wing,1979,Coin,One-dollar Liberty Head Coin,,,,,,16429,Maker," ",James Barton Longacre,"American, Delaware County, Pennsylvania 1794–1869 Philadelphia, Pennsylvania"," ","Longacre, James Barton",American,1794      ,1869      ,,http://vocab.getty.edu/page/ulan/500011409,https://www.wikidata.org/wiki/Q3806459,1853,1853,1853,Gold,Dimensions unavailable,"Gift of Heinz L. Stoppelmann, 1979",,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/1,,8/14/2024 4:52:51 AM,"Metropolitan Museum of Art, New York, NY",,,',
  '"1972.130a, b",False,False,True,2020,753,The American Wing,1972,Chest of drawers,Chest of Drawers,American,,,,,136,Maker,Attributed to,John Goddard,1723/1724–1785," ","Goddard, John",American,1723      ,1785      ,,http://vocab.getty.edu/page/ulan/500008584,https://www.wikidata.org/wiki/Q62607058,1755–85,1755,1785,"Mahogany, white pine, chestnut",34 3/4 x 36 3/4 x 21 1/2 in. (88.3 x 93.3 x 54.6 cm),"Purchase, Emily Crane Chadbourne Bequest,',
  'Gifts of Mrs. J. Amory Haskell and Mrs. Russell',
  'Sage, by exchange, and The Sylmaris Collection,',
  'Gift of George Coe Graves, by exchange, 1972",Made in,Newport,,,United States,,,,,,,,,http://www.metmuseum.org/art/collection/search/2020,https://www.wikidata.org/wiki/Q116371818,11/21/2025 10:05:27 AM,"Metropolitan Museum of Art, New York, NY",,,',
  '"39.65.54a, b",False,True,False,11492,765,The American Wing,1939,Sculpture,A Chief of the Multnomah Tribe,American,,,,,1620874361,Artist|Founder," |Cast by",Hermon Atkins MacNeil|Roman Bronze Works,"American, Everett, Massachusetts 1866–1947 Queens, New York| "," | ","MacNeil, Hermon Atkins|Roman Bronze Works",American| ,1866      |          ,1947      |          ,|,http://vocab.getty.edu/page/ulan/500027891|,https://www.wikidata.org/wiki/Q610214|,1903; cast ca.1907,1903,1907,Bronze,37 x 10 x 10 1/4 in. (94 x 25.4 x 26 cm),"Bequest of Jacob Ruppert, 1939",,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/11492,https://www.wikidata.org/wiki/Q83559781,1/14/2026 4:51:02 AM,"Metropolitan Museum of Art, New York, NY",Bow and Arrow|Men," |http://vocab.getty.edu/page/aat/300025928",https://www.wikidata.org/wiki/Q19827042|https://www.wikidata.org/wiki/Q8441',
  '91.1.800,False,False,True,21814,,Arms and Armor,1891,Sword guard (Tsuba),Sword guard (&lt;i&gt;Tsuba&lt;/i&gt;) Depicting Bodhidharma (達磨図鐔),Japanese,,,,,,,,,,,,,,,,,,18th century,1701,1800,"Iron, gold, silver",D. 3 1/4 in. (8.3 cm); thickness 9/16 in. (1.4 cm); Wt. 8.9 oz. (252.3 g),"Edward C. Moore Collection, Bequest of Edward C. Moore, 1891",,,,,,,,,,,,Sword Furniture-Tsuba,,http://www.metmuseum.org/art/collection/search/21814,,10/6/2025 4:51:04 AM,"Metropolitan Museum of Art, New York, NY",Men,http://vocab.getty.edu/page/aat/300025928,https://www.wikidata.org/wiki/Q8441',
  '"14.40.559a, b",False,False,True,41318,,Asian Art,1914,Snuff bottle,,China,"Qing dynasty (1644–1911), Daoguang mark and period (1821–50)",,,,,,,,,,,,,,,,,,1821,1850,"Porcelain with overglazed enamel colors, ivory stopper",H. 2 1/2 in. (6.4 cm),"Bequest of Benjamin Altman, 1913",,,,,,,,,,,,Snuff Bottles,,http://www.metmuseum.org/art/collection/search/41318,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Ducks|Lotuses,http://vocab.getty.edu/page/aat/300250047|http://vocab.getty.edu/page/aat/300375570,https://www.wikidata.org/wiki/Q3736439|https://www.wikidata.org/wiki/Q3645698',
  '53.60.14,False,False,True,70993,,Asian Art,1953,Rank badge,흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge),Korea,Joseon dynasty (1392–1910),,,,,,,,,,,,,,,,,late 19th century,1867,1899,Silk embroidery on silk damask,8 1/2 x 8 in. (21.59 x 20.32 cm),"Seymour Fund, 1953",,,,,,,,,,,,Textiles-Embroidered,,http://www.metmuseum.org/art/collection/search/70993,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Cranes,http://vocab.getty.edu/page/aat/300254555,https://www.wikidata.org/wiki/Q25365',
  '14.40.675,True,True,True,192716,604,European Sculpture and Decorative Arts,1914,Relief,Madonna and Child with Angels,"Italian, Florence",,,,,16505,Artist," ",Antonio Rossellino,"Italian, Settignano 1427–ca. 1479 Florence"," ","Rossellino, Antonio",Italian,1427      ,1479      ,,http://vocab.getty.edu/page/ulan/500002855,https://www.wikidata.org/wiki/Q256079,ca. 1455–60,1450,1465,Marble with gilt details on halo and dress,"Overall (confirmed): H. 28 7/8 x W. 21 1/8 in., 90lb. (73.3 x 53.7 cm, 40.8237kg);',
  'Framed: H. 55 5/8 x W. 35 3/4 x D. 6 in., 145lb. (141.3 x 90.8 x 15.2 cm)","Bequest of Benjamin Altman, 1913",,,,,,,,,,,,Sculpture,,http://www.metmuseum.org/art/collection/search/192716,https://www.wikidata.org/wiki/Q29383525,4/2/2025 4:52:28 AM,"Metropolitan Museum of Art, New York, NY",Infants|Women|Angels|Madonna and Child,http://vocab.getty.edu/page/aat/300189561|http://vocab.getty.edu/page/aat/300025943|http://vocab.getty.edu/page/aat/300379004|http://vocab.getty.edu/page/ia/901000052,https://www.wikidata.org/wiki/Q998|https://www.wikidata.org/wiki/Q467|https://www.wikidata.org/wiki/Q235113|https://www.wikidata.org/wiki/Q9309699',
  '1979.206.193,False,True,False,312398,341,"Arts of Africa, Oceania, and the Americas",1979,Male figure,Made&ouml; (ambivalent spirit) altar figure,Senufo peoples,,,,,21915,Artist," ",Senufo artist," "," ",Senufo artist," ","          ","          ",,,,late 19th–mid-20th century,1870,1960,"Wood, pigment",H. 23 3/4 in. × W. 5 1/2 in. × D. 5 in. (60.3 × 14 × 12.7 cm),"The Michael C. Rockefeller Memorial Collection, Bequest of Nelson A. Rockefeller, 1979",,Korhogo,,,Côte d\'Ivoire,,,,,,Bandama River,Wood-Sculpture,,http://www.metmuseum.org/art/collection/search/312398,,12/20/2025 4:50:39 AM,"Metropolitan Museum of Art, New York, NY",Men,http://vocab.getty.edu/page/aat/300025928,https://www.wikidata.org/wiki/Q8441',
  '60.71.14,False,False,True,437403,,European Paintings,1960,Painting,Christ and the Woman of Samaria,,,,,,16229,Artist,Style of,Rembrandt,"Dutch, ca. 1655"," ",Rembrandt,Dutch,1606      ,1669      ,,http://vocab.getty.edu/page/ulan/500011051,https://www.wikidata.org/wiki/Q5598,,1650,1660,Oil on wood,25 x 19 1/4 in. (63.5 x 48.9 cm),"Bequest of Lillian S. Timken, 1959",,,,,,,,,,,,Paintings,,http://www.metmuseum.org/art/collection/search/437403,https://www.wikidata.org/wiki/Q19905093,9/17/2025 4:49:46 AM,"Metropolitan Museum of Art, New York, NY",Men|Women|Christ,http://vocab.getty.edu/page/aat/300025928|http://vocab.getty.edu/page/aat/300025943|http://vocab.getty.edu/page/ia/901000087,https://www.wikidata.org/wiki/Q8441|https://www.wikidata.org/wiki/Q467|https://www.wikidata.org/wiki/Q642420',
  '08.200.6,False,False,True,544141,108,Egyptian Art,1908,"Relief, temple of Amenemhat I",Lintel depicting Horus offering an &lt;em&gt;ankh&lt;/em&gt; sign to the Horus name of King Amenemhat I,,Middle Kingdom,Dynasty 12,reign of Amenemhat I -Senwosret I,,,,,,,,,,,,,,,ca. 1981–1952 BCE,-1986,-1947,"Limestone, paint","H. 61 × W. 96.5 × D. 13.3 cm, 182.3 kg (24 × 38 × 5 1/4 in., 402 lb.)","Rogers Fund, 1908",From,,,,Egypt,Memphite Region,Lisht North,Pyramid Temple of Amenemhat I,re-used in foundation,"MMA excavations, 1907–08",,,,http://www.metmuseum.org/art/collection/search/544141,https://www.wikidata.org/wiki/Q116249517,7/25/2026 4:56:29 AM,"Metropolitan Museum of Art, New York, NY",Horus,http://vocab.getty.edu/page/ia/901001076,https://www.wikidata.org/wiki/Q84122',
  '60.598.69,False,False,False,984631,,Drawings and Prints,1960,Print,Salutation (The Annunciation),,,,,,90239161652739176895,Engraver|Artist|Draftsman|Publisher," |After|After intermediary draftsman| ",Valentine Green|Federico Barocci|Josiah Boydell|John Boydell,"British, Salford 1739–1813 London|Italian, Urbino ca. 1535–1612 Urbino|British, Hawarden, Flintshire 1752–1817 Middlesex|British, Dorrington, Shropshire 1720–1804 London"," | | | ","Green, Valentine|Barocci, Federico|Boydell, Josiah|Boydell, John",British|Italian|British|British,1739      |1535      |1752      |1720      ,1813      |1612      |1817      |1804      ,|||,http://vocab.getty.edu/page/ulan/500021991|http://vocab.getty.edu/page/ulan/500115210|http://vocab.getty.edu/page/ulan/500000714|http://vocab.getty.edu/page/ulan/500000875,https://www.wikidata.org/wiki/Q5770067|https://www.wikidata.org/wiki/Q316731|https://www.wikidata.org/wiki/Q6290431|https://www.wikidata.org/wiki/Q321419,"November 17, 1778",1778,1778,Mezzotint,Sheet: 24 1/4 × 18 in. (61.6 × 45.7 cm),"Bequest of Julia H. Manges, in memory of her husband, Dr. Morris Manges, 1960",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/984631,,12/19/2026 4:57:40 AM,"Metropolitan Museum of Art, New York, NY",,,',
] as const;

const REPRO_SAMPLE_BYTES = Buffer.from(`\uFEFF${REPRO_SAMPLE_LINES.join('\r\n')}\r\n`, 'utf8');

function encodeCsvLines(lines: readonly string[]): Buffer {
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

function makeLfsPointer(csvBytes: Uint8Array): { oid: string; pointer: string; size: number } {
  const oid = `sha256:${createHash('sha256').update(csvBytes).digest('hex')}`;
  const size = csvBytes.byteLength;
  const pointer = `version https://git-lfs.github.com/spec/v1\noid ${oid}\nsize ${size}\n`;
  return { oid, size, pointer };
}

function makeAtomXml(commitIsoUtc: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <updated>${commitIsoUtc}</updated>`,
    '  <entry>',
    '    <id>tag:github.com,2008:Grit::Commit/45c700be</id>',
    `    <updated>${commitIsoUtc}</updated>`,
    '    <title>Update MetObjects.csv</title>',
    '  </entry>',
    '</feed>',
  ].join('\n');
}

const TEST_URLS = {
  lfsPointerUrl: 'https://raw.example.test/metmuseum/openaccess/master/MetObjects.csv',
  csvUrl: 'https://media.example.test/media/metmuseum/openaccess/master/MetObjects.csv',
  atomFeedUrl:
    'https://github.example.test/metmuseum/openaccess/commits/master/MetObjects.csv.atom',
  commitsApiUrl:
    'https://api.example.test/repos/metmuseum/openaccess/commits?path=MetObjects.csv&per_page=1',
} as const;

interface UpstreamState {
  atomStatus?: number | undefined;
  commitIsoUtc: string;
  commitsApiStatus?: number | undefined;
  csvBytes: Uint8Array;
  csvChunkSize?: number | undefined;
  csvLastModified?: string | undefined;
  csvOverrideBytes?: Uint8Array | undefined;
  lfsPointerOverride?: string | undefined;
}

interface StubFetchTracker {
  counts: { atom: number; commits: number; csv: number; lfs: number };
  fetchImpl: typeof fetch;
  state: UpstreamState;
}

/** Dispatch on parsed hostname + pathname so stubs stay free of substring URL checks. */
function createUpstreamStub(initial: UpstreamState): StubFetchTracker {
  const state: UpstreamState = { ...initial };
  const counts = { lfs: 0, csv: 0, atom: 0, commits: 0 };

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );

    if (
      url.hostname === 'raw.example.test' &&
      url.pathname === '/metmuseum/openaccess/master/MetObjects.csv'
    ) {
      counts.lfs += 1;
      const body = state.lfsPointerOverride ?? makeLfsPointer(state.csvBytes).pointer;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
    }

    if (
      url.hostname === 'media.example.test' &&
      url.pathname === '/media/metmuseum/openaccess/master/MetObjects.csv'
    ) {
      counts.csv += 1;
      const bytes = state.csvOverrideBytes ?? state.csvBytes;
      const chunkSize = state.csvChunkSize ?? 257;
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset < bytes.byteLength) {
            const next = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
            offset += next.byteLength;
            controller.enqueue(next);
          } else {
            controller.close();
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          // Synthesized request-time header matching media.githubusercontent.com's trap.
          'last-modified': state.csvLastModified ?? 'Sun, 27 Dec 2026 17:42:16 GMT',
        },
      });
    }

    if (
      url.hostname === 'github.example.test' &&
      url.pathname === '/metmuseum/openaccess/commits/master/MetObjects.csv.atom'
    ) {
      counts.atom += 1;
      const status = state.atomStatus ?? 200;
      if (status !== 200) {
        return new Response('Upstream error', { status });
      }
      return new Response(makeAtomXml(state.commitIsoUtc), {
        status: 200,
        headers: { 'content-type': 'application/atom+xml; charset=utf-8' },
      });
    }

    if (
      url.hostname === 'api.example.test' &&
      url.pathname === '/repos/metmuseum/openaccess/commits'
    ) {
      counts.commits += 1;
      const status = state.commitsApiStatus ?? 200;
      if (status !== 200) {
        return new Response('API error', { status });
      }
      return new Response(
        JSON.stringify([{ commit: { committer: { date: state.commitIsoUtc } } }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    throw new Error(`Unexpected test fetch: ${url.origin}${url.pathname}`);
  };

  return { counts, fetchImpl, state };
}

const tempDirs: string[] = [];
const openServices: MetMirrorService[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'met-mirror-test-'));
  tempDirs.push(dir);
  return dir;
}

function trackService(service: MetMirrorService): MetMirrorService {
  openServices.push(service);
  return service;
}

afterEach(async () => {
  while (openServices.length > 0) {
    const svc = openServices.pop();
    if (svc) await svc.close();
  }
  schedulerService.destroyAll();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('pure helpers', () => {
  it('repro fixture matches the verbatim 9,384-byte Met sample byte-for-byte', () => {
    expect(REPRO_SAMPLE_BYTES.byteLength).toBe(9384);
    expect(createHash('sha256').update(REPRO_SAMPLE_BYTES).digest('hex')).toBe(
      '561d512a0d92412753a558bc427b964140be63a4559630843fa1563cafb0da4b',
    );
  });

  it('parses Git LFS pointers, Atom timestamps, monotonic checkpoints, and CLI URL flags', () => {
    const { oid, size, pointer } = makeLfsPointer(REPRO_SAMPLE_BYTES);
    expect(parseLfsPointer(pointer)).toEqual({ oid, size });
    expect(() => parseLfsPointer('not a pointer')).toThrow(/Malformed Git LFS pointer/);

    expect(parseAtomUpdated(makeAtomXml('2026-12-21T13:06:00Z'))).toBe('2026-12-21T13:06:00Z');
    expect(parseAtomUpdated('<feed><updated>2026-12-21T08:06:00-05:00</updated></feed>')).toBe(
      '2026-12-21T13:06:00Z',
    );

    const cp = formatCheckpoint('2026-12-21T13:06:00Z', oid);
    expect(parseCheckpoint(cp)).toEqual({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      rowsAsOf: '2026-12-21',
      oid,
    });
    expect(parseCheckpoint('bad-checkpoint')).toBeUndefined();

    expect(
      parseMirrorUrlArgs([
        '--lfs-pointer-url',
        'http://127.0.0.1:9000/lfs',
        '--csv-url',
        'http://127.0.0.1:9000/csv',
      ]),
    ).toEqual({
      lfsPointerUrl: 'http://127.0.0.1:9000/lfs',
      csvUrl: 'http://127.0.0.1:9000/csv',
    });
    expect(() => parseMirrorUrlArgs(['--csv-url', 'file:///etc/passwd'])).toThrow(
      /Unsupported protocol/,
    );
  });
});

describe('MetMirrorService against real SQLite', () => {
  it('ingests the verbatim 11-row Met CSV with exact normalization and lookup ordering', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'mirror.sqlite');
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
      csvChunkSize: 113, // forces splits across BOM, UTF-8, and quoted CRLF
      csvLastModified: 'Sun, 27 Dec 2026 17:42:16 GMT',
    });

    const service = trackService(
      new MetMirrorService({
        mirrorPath,
        urls: TEST_URLS,
        fetchImpl: stub.fetchImpl,
      }),
    );

    const result = await service.init();
    expect(result.recordsApplied).toBe(11);
    expect(result.tombstonesApplied).toBe(0);
    expect(result.total).toBe(11);
    // Atom succeeded, so Commits API was never called, and Last-Modified (Dec 27) was ignored.
    expect(stub.counts).toEqual({ lfs: 1, csv: 1, atom: 1, commits: 0 });

    const status = await service.status();
    expect(status.ready).toBe(true);
    expect(status.rowsAsOf).toBe('2026-12-21');
    expect(status.checkpoint).toBe(
      `2026-12-21T13:06:00Z|${makeLfsPointer(REPRO_SAMPLE_BYTES).oid}`,
    );

    const ctx = createMockContext();
    const allIds = [1, 2020, 11492, 21814, 41318, 70993, 192716, 312398, 437403, 544141, 984631];
    const lookup = await service.lookupRows(allIds, ctx);
    expect(lookup?.rowsAsOf).toBe('2026-12-21');
    expect(lookup?.rows).toHaveLength(11);

    const byId = new Map(lookup?.rows.map((r) => [r.objectID, r]));
    for (const row of lookup?.rows ?? []) {
      expect(() => MetMirrorRowSchema.parse(row)).not.toThrow();
    }

    // Row 1: "Object Number" -> accessionNumber, single-space Artist Prefix -> ""
    expect(byId.get(1)).toEqual({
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
    });

    // Row 2020: multiline quoted CRLF credit line normalized to LF
    expect(byId.get(2020)).toEqual({
      objectID: 2020,
      title: 'Chest of Drawers',
      objectName: 'Chest of drawers',
      artistPrefix: 'Attributed to',
      artistDisplayName: 'John Goddard',
      objectDate: '1755–85',
      accessionNumber: '1972.130a, b',
      creditLine:
        'Purchase, Emily Crane Chadbourne Bequest,\nGifts of Mrs. J. Amory Haskell and Mrs. Russell\nSage, by exchange, and The Sylmaris Collection,\nGift of George Coe Graves, by exchange, 1972',
      GalleryNumber: '753',
      isPublicDomain: true,
    });

    // Row 11492: " |Cast by" -> "", "Hermon Atkins MacNeil|Roman Bronze Works" -> lead artist
    expect(byId.get(11492)).toMatchObject({
      objectID: 11492,
      artistPrefix: '',
      artistDisplayName: 'Hermon Atkins MacNeil',
      accessionNumber: '39.65.54a, b',
      GalleryNumber: '765',
      isPublicDomain: false,
    });

    // Row 21814: entity-encoded &lt;i&gt;Tsuba&lt;/i&gt; stripped, CJK preserved
    expect(byId.get(21814)?.title).toBe('Sword guard (Tsuba) Depicting Bodhidharma (達磨図鐔)');

    // Row 41318: blank Asian Art Title -> null
    expect(byId.get(41318)).toMatchObject({
      objectID: 41318,
      title: null,
      objectName: 'Snuff bottle',
      creditLine: 'Bequest of Benjamin Altman, 1913',
      isPublicDomain: true,
    });

    // Row 70993: '|'-joined Asian Art title preserved as non-null string
    expect(byId.get(70993)?.title).toBe(
      '흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge)',
    );

    // Row 192716: literal " " Artist Prefix -> ""
    expect(byId.get(192716)).toMatchObject({
      objectID: 192716,
      title: 'Madonna and Child with Angels',
      objectName: 'Relief',
      artistPrefix: '',
      artistDisplayName: 'Antonio Rossellino',
      accessionNumber: '14.40.675',
      GalleryNumber: '604',
      isPublicDomain: true,
    });

    // Row 312398: Latin-1 &ouml; decoded
    expect(byId.get(312398)?.title).toBe('Madeö (ambivalent spirit) altar figure');

    // Row 437403: qualified Artist Prefix preserved
    expect(byId.get(437403)).toMatchObject({
      artistPrefix: 'Style of',
      artistDisplayName: 'Rembrandt',
    });

    // Row 544141: entity-encoded &lt;em&gt;ankh&lt;/em&gt; stripped
    expect(byId.get(544141)?.title).toBe(
      'Lintel depicting Horus offering an ankh sign to the Horus name of King Amenemhat I',
    );

    // Row 984631: multi-artist " |After|..." -> "" and lead artist "Valentine Green"
    expect(byId.get(984631)).toMatchObject({
      artistPrefix: '',
      artistDisplayName: 'Valentine Green',
      isPublicDomain: false,
    });

    // Lookup preserves caller order and skips absent IDs; empty list returns undefined.
    const reordered = await service.lookupRows([984631, 99999999, 41318, 21814], ctx);
    expect(reordered?.rows.map((r) => r.objectID)).toEqual([984631, 41318, 21814]);
    expect(await service.lookupRows([], ctx)).toBeUndefined();
  });

  it('trims trailing CRLFs on fields and keeps double-encoded italic tags literal', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'mirror.sqlite');
    const customRow = [
      '2026.1',
      'False',
      'False',
      'True',
      '888888',
      '101',
      'Asian Art',
      '2026',
      '"Hanging scroll\r\n"',
      '"Study of &amp;lt;i&gt;Tsuba&amp;lt;/i&gt; and &amp;lt;em&amp;gt;ankh&amp;lt;/em&amp;gt; and <i>raw</i>"',
      ...Array.from({ length: 18 }, () => ''),
      '19th century',
      ...Array.from({ length: 4 }, () => ''),
      '"Gift of Example\r\n\r\n\r\n"',
      ...Array.from({ length: 20 }, () => ''),
    ].join(',');
    const csvBytes = encodeCsvLines([REPRO_SAMPLE_LINES[0], customRow]);
    const stub = createUpstreamStub({ commitIsoUtc: '2026-12-21T13:06:00Z', csvBytes });

    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await service.init();

    const lookup = await service.lookupRows([888888], createMockContext());
    expect(lookup?.rows[0]).toMatchObject({
      objectID: 888888,
      objectName: 'Hanging scroll',
      title: 'Study of &lt;i>Tsuba&lt;/i> and &lt;em&gt;ankh&lt;/em&gt; and raw',
      creditLine: 'Gift of Example',
    });
  });

  it('falls back to GitHub Commits API when Atom returns 500, and fails if both fail', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'mirror.sqlite');
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
      atomStatus: 500,
    });

    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await service.init();
    expect(stub.counts).toEqual({ lfs: 1, csv: 1, atom: 1, commits: 1 });
    expect((await service.status()).rowsAsOf).toBe('2026-12-21');

    // When both Atom and Commits API fail on a new snapshot, sync fails rather than using Last-Modified.
    const nextCsv = encodeCsvLines(REPRO_SAMPLE_LINES.slice(0, 8));
    stub.state.csvBytes = nextCsv;
    stub.state.commitsApiStatus = 503;
    await expect(service.refresh()).rejects.toThrow(/Atom.*Commits API: HTTP 503/);
  });

  it('skips CSV and commit-date fetches on refresh when LFS oid is unchanged', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'mirror.sqlite');
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });

    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await service.init();
    expect(stub.counts).toEqual({ lfs: 1, csv: 1, atom: 1, commits: 0 });

    const refreshResult = await service.refresh();
    expect(refreshResult.pagesFetched).toBe(0);
    expect(refreshResult.recordsApplied).toBe(0);
    expect(refreshResult.tombstonesApplied).toBe(0);
    expect(refreshResult.total).toBe(11);
    // Exactly 1 additional LFS pointer fetch; 0 CSV, 0 Atom, 0 Commits API fetches.
    expect(stub.counts).toEqual({ lfs: 2, csv: 1, atom: 1, commits: 0 });
  });

  it('yields monotonic checkpoint only on final page and tombstones removed IDs using the snapshot_oid index', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'mirror.sqlite');
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-14T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });

    const service = trackService(
      new MetMirrorService({
        mirrorPath,
        urls: TEST_URLS,
        fetchImpl: stub.fetchImpl,
        pageSize: 4,
      }),
    );

    const initProgress: (string | undefined)[] = [];
    await service.init(undefined, (p) => initProgress.push(p.checkpoint));
    // 11 rows at pageSize 4 = 3 record pages (no checkpoint) + 1 final checkpoint page.
    expect(initProgress.length).toBe(4);
    expect(initProgress.slice(0, -1)).toEqual([undefined, undefined, undefined]);
    expect(initProgress.at(-1)).toBe(
      `2026-12-14T13:06:00Z|${makeLfsPointer(REPRO_SAMPLE_BYTES).oid}`,
    );

    // Snapshot 2 removes rows 1 and 2020 (lines 1..5 in REPRO_SAMPLE_LINES) and revises 192716.
    const snapshot2Lines = [
      REPRO_SAMPLE_LINES[0],
      ...REPRO_SAMPLE_LINES.slice(6).map((line) =>
        line.replace('Madonna and Child with Angels', 'Madonna and Child (Revised)'),
      ),
    ];
    const snapshot2Bytes = encodeCsvLines(snapshot2Lines);
    stub.state.commitIsoUtc = '2026-12-21T13:06:00Z';
    stub.state.csvBytes = snapshot2Bytes;

    const refreshProgress: (string | undefined)[] = [];
    const refreshResult = await service.refresh(undefined, (p) =>
      refreshProgress.push(p.checkpoint),
    );
    expect(refreshResult.recordsApplied).toBe(9);
    expect(refreshResult.tombstonesApplied).toBe(2);
    expect(refreshResult.total).toBe(9);
    // Checkpoint stayed at Snapshot 1 on every intermediate page and moved only on the final page.
    const oldCheckpoint = `2026-12-14T13:06:00Z|${makeLfsPointer(REPRO_SAMPLE_BYTES).oid}`;
    const newCheckpoint = `2026-12-21T13:06:00Z|${makeLfsPointer(snapshot2Bytes).oid}`;
    expect(refreshProgress.slice(0, -1).every((cp) => cp === oldCheckpoint)).toBe(true);
    expect(refreshProgress.at(-1)).toBe(newCheckpoint);

    const lookup = await service.lookupRows([1, 2020, 192716], createMockContext());
    expect(lookup?.rowsAsOf).toBe('2026-12-21');
    expect(lookup?.rows.map((r) => r.objectID)).toEqual([192716]);
    expect(lookup?.rows[0]?.title).toBe('Madonna and Child (Revised)');

    // Verify EXPLAIN QUERY PLAN uses covering index SEARCH on snapshot_oid with zero SCAN.
    const db = await service.raw();
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${STALE_SNAPSHOT_IDS_SQL}`)
      .all('sha256:test', 'sha256:test') as { detail: string }[];
    const details = plan.map((row) => row.detail);
    expect(
      details.some((d) =>
        d.includes('SEARCH met_objects USING COVERING INDEX met_objects_snapshot_oid_idx'),
      ),
    ).toBe(true);
    expect(details.some((d) => d.includes('SCAN'))).toBe(false);
  });

  it('preserves prior rows and rowsAsOf on mid-stream truncation, digest mismatch, or malformed CSV', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'mirror.sqlite');
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-14T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });

    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await service.init();

    // Case 1a: HTTP 200 stream truncates inside a quoted field (row 2020 credit line).
    const snapshot2Full = encodeCsvLines([
      REPRO_SAMPLE_LINES[0],
      ...REPRO_SAMPLE_LINES.slice(1).map((line) =>
        line.replace('One-dollar Liberty Head Coin', 'Updated Coin'),
      ),
    ]);
    stub.state.commitIsoUtc = '2026-12-21T13:06:00Z';
    stub.state.csvBytes = snapshot2Full;
    const quotedCreditOffset = snapshot2Full.indexOf('Purchase, Emily Crane');
    expect(quotedCreditOffset).toBeGreaterThan(0);
    stub.state.csvOverrideBytes = snapshot2Full.subarray(0, quotedCreditOffset + 20);
    await expect(service.refresh()).rejects.toThrow(/Unterminated quoted field/);

    // Case 1b: HTTP 200 stream truncates mid-row outside quotes (wrong column count).
    const unquotedMidRowOffset = snapshot2Full.indexOf('1972,Chest of drawers');
    expect(unquotedMidRowOffset).toBeGreaterThan(0);
    stub.state.csvOverrideBytes = snapshot2Full.subarray(0, unquotedMidRowOffset + 10);
    await expect(service.refresh()).rejects.toThrow(/expected 54 columns/);

    // Case 2: HTTP 200 stream truncates cleanly at a CRLF boundary (fewer bytes than LFS size).
    const cleanTruncated = encodeCsvLines(REPRO_SAMPLE_LINES.slice(0, 2));
    stub.state.csvOverrideBytes = cleanTruncated;
    await expect(service.refresh()).rejects.toThrow(/size mismatch/);

    // Case 3: Same byte length as LFS pointer, but corrupted byte -> SHA-256 digest mismatch.
    const flipped = Buffer.from(snapshot2Full);
    const idx = flipped.indexOf('Updated Coin');
    flipped[idx] = 'X'.charCodeAt(0);
    stub.state.csvOverrideBytes = flipped;
    await expect(service.refresh()).rejects.toThrow(/digest mismatch/);

    // Case 4: Missing required CSV header column.
    const badHeader = encodeCsvLines(['Wrong Col,Another Col', '1,2']);
    stub.state.csvBytes = badHeader;
    stub.state.csvOverrideBytes = undefined;
    await expect(service.refresh()).rejects.toThrow(/missing required column/);

    // Mirror stays ready with all 11 prior rows and prior rowsAsOf intact.
    const status = await service.status();
    expect(status.ready).toBe(true);
    expect(status.rowsAsOf).toBe('2026-12-14');
    const lookup = await service.lookupRows([1, 2020, 984631], createMockContext());
    expect(lookup?.rowsAsOf).toBe('2026-12-14');
    expect(lookup?.rows.map((r) => r.objectID)).toEqual([1, 2020, 984631]);
    expect(lookup?.rows[0]?.title).toBe('One-dollar Liberty Head Coin');
  });

  it('never creates an empty DB on read, degrades fail-soft on cold/corrupt files, and propagates caller abort', async () => {
    const ctx = createMockContext();

    // Unconfigured service returns undefined immediately.
    const disabled = trackService(new MetMirrorService({ mirrorPath: undefined }));
    expect(disabled.isEnabled).toBe(false);
    expect(await disabled.lookupRows([1], ctx)).toBeUndefined();

    // Nonexistent path creates neither the file nor its missing parent directory.
    const dir = createTempDir();
    const missingDir = join(dir, 'never-created');
    const missingPath = join(missingDir, 'mirror.sqlite');
    const uninitialized = trackService(new MetMirrorService({ mirrorPath: missingPath }));
    expect(await uninitialized.lookupRows([1, 2020], ctx)).toBeUndefined();
    expect(existsSync(missingPath)).toBe(false);
    expect(existsSync(missingDir)).toBe(false);

    // Cold database (schema exists, never completed a sync) returns undefined.
    const coldPath = join(dir, 'cold.sqlite');
    const coldService = trackService(new MetMirrorService({ mirrorPath: coldPath }));
    await coldService.raw(); // creates empty tables with status='pending'
    expect(await coldService.lookupRows([1], ctx)).toBeUndefined();

    // Corrupt SQLite file logs a warning, returns undefined, and recovers once replaced.
    const corruptPath = join(dir, 'corrupt.sqlite');
    writeFileSync(corruptPath, 'this is definitely not a valid sqlite database header');
    const corruptService = trackService(new MetMirrorService({ mirrorPath: corruptPath }));
    expect(await corruptService.lookupRows([1], ctx)).toBeUndefined();

    // Caller abort propagates rather than degrading to undefined.
    const aborted = new AbortController();
    aborted.abort(new Error('request cancelled'));
    await expect(
      corruptService.lookupRows([1], { log: ctx.log, signal: aborted.signal }),
    ).rejects.toThrow(/request cancelled/);

    // Replacing the corrupt file with a synced mirror allows subsequent lookups to recover.
    rmSync(corruptPath, { force: true });
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });
    const rebuilt = trackService(
      new MetMirrorService({ mirrorPath: corruptPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await rebuilt.init();
    await rebuilt.close();

    const recovered = await corruptService.lookupRows([1], ctx);
    expect(recovered?.rowsAsOf).toBe('2026-12-21');
    expect(recovered?.rows[0]?.objectID).toBe(1);
  });

  it('schedules HTTP refreshes only when enabled, runs compiled worker, and terminates on SIGTERM teardown', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'worker-mirror.sqlite');
    const compiledWorker = resolve(process.cwd(), 'dist/services/met/mirror-refresh-worker.js');
    expect(existsSync(compiledWorker)).toBe(true);

    // Prepare Snapshot 1 (11 rows) and Snapshot 2 (9 rows).
    const snap1Bytes: Uint8Array = REPRO_SAMPLE_BYTES;
    const snap2Bytes: Uint8Array = encodeCsvLines([
      REPRO_SAMPLE_LINES[0],
      ...REPRO_SAMPLE_LINES.slice(6),
    ]);
    let activeSnap: { commitIsoUtc: string; csvBytes: Uint8Array } = {
      commitIsoUtc: '2026-12-14T13:06:00Z',
      csvBytes: snap1Bytes,
    };
    let stallCsv = false;
    let resolveCsvStarted: (() => void) | undefined;
    const activeResponses = new Set<ServerResponse>();

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/lfs') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(makeLfsPointer(activeSnap.csvBytes).pointer);
        return;
      }
      if (url.pathname === '/atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml; charset=utf-8' });
        res.end(makeAtomXml(activeSnap.commitIsoUtc));
        return;
      }
      if (url.pathname === '/csv') {
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        if (stallCsv) {
          // Drip the header then keep the stream open until the worker disconnects on SIGTERM.
          res.write(activeSnap.csvBytes.subarray(0, 200));
          activeResponses.add(res);
          req.on('close', () => {
            activeResponses.delete(res);
            res.end();
          });
          resolveCsvStarted?.();
          return;
        }
        res.end(activeSnap.csvBytes);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen());
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind loopback test server');
      }
      const base = `http://127.0.0.1:${address.port}`;
      const urls = {
        lfsPointerUrl: `${base}/lfs`,
        csvUrl: `${base}/csv`,
        atomFeedUrl: `${base}/atom`,
        commitsApiUrl: `${base}/commits`,
      };
      const workerArgs = [
        '--lfs-pointer-url',
        urls.lfsPointerUrl,
        '--csv-url',
        urls.csvUrl,
        '--atom-feed-url',
        urls.atomFeedUrl,
        '--commits-api-url',
        urls.commitsApiUrl,
      ];

      // Seed Snapshot 1 directly.
      const seeder = trackService(new MetMirrorService({ mirrorPath, urls }));
      await seeder.init();
      expect((await seeder.status()).total).toBe(11);
      await seeder.close();

      // Verify transport + cron gating on startScheduledRefresh.
      const stdioService = trackService(
        new MetMirrorService({ mirrorPath, refreshCron: '0 15 * * 1' }),
      );
      expect(await stdioService.startScheduledRefresh('stdio')).toBe(false);

      const cronOffService = trackService(
        new MetMirrorService({ mirrorPath, refreshCron: undefined }),
      );
      expect(await cronOffService.startScheduledRefresh('http')).toBe(false);

      // Run compiled child worker to refresh Snapshot 1 -> Snapshot 2.
      activeSnap = { commitIsoUtc: '2026-12-21T13:06:00Z', csvBytes: snap2Bytes };
      const service = trackService(
        new MetMirrorService({
          mirrorPath,
          refreshCron: '0 15 * * 1',
          refreshWorkerPath: compiledWorker,
          refreshWorkerArgs: workerArgs,
          workerKillGraceMs: 2_000,
        }),
      );
      expect(await service.startScheduledRefresh('http')).toBe(true);
      expect(schedulerService.listJobs().map((j) => j.id)).toContain('met-mirror-refresh');

      const outcome = await service.runRefreshWorker();
      expect(outcome).toEqual({ exitCode: 0, signal: null });

      const refreshedStatus = await service.status();
      expect(refreshedStatus.total).toBe(9);
      expect(refreshedStatus.rowsAsOf).toBe('2026-12-21');

      // Now simulate a Snapshot 3 download that stalls mid-stream and verify SIGTERM teardown.
      const snap3Bytes = encodeCsvLines([REPRO_SAMPLE_LINES[0], ...REPRO_SAMPLE_LINES.slice(7)]);
      activeSnap = { commitIsoUtc: '2026-12-28T13:06:00Z', csvBytes: snap3Bytes };
      stallCsv = true;
      const csvStarted = new Promise<void>((resolveStarted) => {
        resolveCsvStarted = resolveStarted;
      });

      const stalledWorker = service.runRefreshWorker();
      await csvStarted;
      await service.close();
      const stalledOutcome = await stalledWorker;
      // Worker caught SIGTERM, aborted cleanly, and exited (or was terminated by signal).
      expect(stalledOutcome.exitCode === 0 || stalledOutcome.signal === 'SIGTERM').toBe(true);
      expect(schedulerService.listJobs()).toHaveLength(0);

      // Verify prior Snapshot 2 data & rowsAsOf survived the interrupted child refresh.
      const verifier = trackService(new MetMirrorService({ mirrorPath }));
      const afterAbort = await verifier.lookupRows([192716], createMockContext());
      expect(afterAbort?.rowsAsOf).toBe('2026-12-21');
      expect(afterAbort?.rows[0]?.objectID).toBe(192716);
    } finally {
      for (const res of activeResponses) {
        res.destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 20_000);

  it('reports chunk stall and header timeouts as descriptive errors instead of AbortError, while preserving caller abort', async () => {
    const dir = createTempDir();
    const activeResponses = new Set<ServerResponse>();
    let stallMode: 'chunk' | 'headers' = 'chunk';
    let onCsvRequest: (() => void) | undefined;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/lfs') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(makeLfsPointer(REPRO_SAMPLE_BYTES).pointer);
        return;
      }
      if (url.pathname === '/atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml; charset=utf-8' });
        res.end(makeAtomXml('2026-12-14T13:06:00Z'));
        return;
      }
      if (url.pathname === '/csv') {
        activeResponses.add(res);
        req.on('close', () => {
          activeResponses.delete(res);
          res.end();
        });
        onCsvRequest?.();
        if (stallMode === 'headers') {
          // Hold connection open without sending response headers.
          return;
        }
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
        res.write(REPRO_SAMPLE_BYTES.subarray(0, 100));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen());
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind loopback test server');
      }
      const base = `http://127.0.0.1:${address.port}`;
      const urls = {
        lfsPointerUrl: `${base}/lfs`,
        csvUrl: `${base}/csv`,
        atomFeedUrl: `${base}/atom`,
        commitsApiUrl: `${base}/commits`,
      };

      // 1. Per-chunk idle timeout throws the exact stall message, not generic AbortError.
      stallMode = 'chunk';
      const chunkSvc = trackService(
        new MetMirrorService({
          mirrorPath: join(dir, 'chunk-stall.sqlite'),
          urls,
          csvChunkTimeoutMs: 120,
          csvHeadersTimeoutMs: 5_000,
        }),
      );
      await expect(chunkSvc.init()).rejects.toThrow(
        /^Met Open Access CSV download stalled for 120ms\.$/,
      );

      // 2. Headers timeout throws the exact headers-timeout message, not generic AbortError.
      stallMode = 'headers';
      const headersSvc = trackService(
        new MetMirrorService({
          mirrorPath: join(dir, 'headers-stall.sqlite'),
          urls,
          csvHeadersTimeoutMs: 120,
          csvChunkTimeoutMs: 5_000,
        }),
      );
      await expect(headersSvc.init()).rejects.toThrow(
        /^Timed out waiting for Met Open Access CSV headers after 120ms\.$/,
      );

      // 3. Caller cancellation during a stalled stream rethrows caller abort cleanly.
      stallMode = 'chunk';
      const callerAbort = new AbortController();
      onCsvRequest = () => {
        setTimeout(() => callerAbort.abort(new Error('caller cancelled download')), 40);
      };
      const abortSvc = trackService(
        new MetMirrorService({
          mirrorPath: join(dir, 'caller-abort.sqlite'),
          urls,
          csvChunkTimeoutMs: 5_000,
          csvHeadersTimeoutMs: 5_000,
        }),
      );
      await expect(abortSvc.init(callerAbort.signal)).rejects.toThrow(/caller cancelled download/);
    } finally {
      for (const res of activeResponses) {
        res.destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 15_000);

  it('never commits unverified multi-page refresh rows on truncation, corrupt quote, or EOF digest mismatch', async () => {
    const dir = createTempDir();

    // Snapshot 2 mutates titles on the first 4 rows so any premature page-1 commit is unmistakable.
    const snap2Lines = [
      REPRO_SAMPLE_LINES[0],
      REPRO_SAMPLE_LINES[1].replace('One-dollar Liberty Head Coin', 'MUTATED_SNAP2_ROW_1'),
      REPRO_SAMPLE_LINES[2].replace('Chest of Drawers', 'MUTATED_SNAP2_ROW_2'),
      REPRO_SAMPLE_LINES[3],
      REPRO_SAMPLE_LINES[4],
      REPRO_SAMPLE_LINES[5],
      REPRO_SAMPLE_LINES[6].replace('A Chief of the Multnomah Tribe', 'MUTATED_SNAP2_ROW_3'),
      REPRO_SAMPLE_LINES[7].replace(
        'Sword guard (&lt;i&gt;Tsuba&lt;/i&gt;)',
        'MUTATED_SNAP2_ROW_4',
      ),
      ...REPRO_SAMPLE_LINES.slice(8),
    ];
    const snap2Full = encodeCsvLines(snap2Lines);
    const snap1Oid = makeLfsPointer(REPRO_SAMPLE_BYTES).oid;

    // 2a: Truncate inside row 6 (line index 9 is row 6, id 70993).
    const snap2Truncated = Buffer.from(
      `\uFEFF${snap2Lines.slice(0, 9).join('\r\n')}\r\n53.60.14,False,False,True,70993,,"`,
      'utf8',
    );
    // 2b: Corrupt closing quote on row 6.
    const snap2CorruptQuote = encodeCsvLines([
      ...snap2Lines.slice(0, 9),
      '"53.60.14"BAD,False,False,True,70993,,Asian Art',
    ]);
    // 2c: Valid CSV matching pointer.size exactly, 1 byte tampered on row 11 (SHA-256 mismatch at EOF).
    const snap2Tampered = Buffer.from(snap2Full);
    const row11TitleIdx = snap2Tampered.indexOf('Salutation (The Annunciation)');
    expect(row11TitleIdx).toBeGreaterThan(0);
    snap2Tampered[row11TitleIdx] = 'X'.charCodeAt(0);
    expect(snap2Tampered.byteLength).toBe(snap2Full.byteLength);

    const faultCases: readonly {
      name: string;
      overrideBytes: Uint8Array;
      errorPattern: RegExp;
    }[] = [
      {
        name: 'truncation-row-6',
        overrideBytes: snap2Truncated,
        errorPattern: /Unterminated quoted field/,
      },
      {
        name: 'corrupt-quote-row-6',
        overrideBytes: snap2CorruptQuote,
        errorPattern: /Unexpected character after closing quote/,
      },
      {
        name: 'digest-mismatch-row-11',
        overrideBytes: snap2Tampered,
        errorPattern: /digest mismatch/,
      },
    ];

    for (const fault of faultCases) {
      const mirrorPath = join(dir, `${fault.name}.sqlite`);
      const stub = createUpstreamStub({
        commitIsoUtc: '2026-12-14T13:06:00Z',
        csvBytes: REPRO_SAMPLE_BYTES,
      });
      const service = trackService(
        new MetMirrorService({
          mirrorPath,
          urls: TEST_URLS,
          fetchImpl: stub.fetchImpl,
          pageSize: 4,
        }),
      );
      await service.init();

      stub.state.commitIsoUtc = '2026-12-21T13:06:00Z';
      stub.state.csvBytes = snap2Full;
      stub.state.csvOverrideBytes = fault.overrideBytes;

      await expect(service.refresh()).rejects.toThrow(fault.errorPattern);

      // Status stays ready on Snapshot 1 date, 0 Snapshot 2 rows leaked into met_objects, stage is empty.
      const status = await service.status();
      expect(status.ready).toBe(true);
      expect(status.rowsAsOf).toBe('2026-12-14');
      expect(status.total).toBe(11);

      const db = await service.raw();
      const liveRows = db
        .prepare('SELECT object_id, title, snapshot_oid FROM met_objects ORDER BY object_id')
        .all() as { object_id: number; snapshot_oid: string; title: string | null }[];
      expect(liveRows).toHaveLength(11);
      expect(liveRows.every((r) => r.snapshot_oid === snap1Oid)).toBe(true);
      expect(liveRows.some((r) => String(r.title ?? '').startsWith('MUTATED_SNAP2_'))).toBe(false);

      const stageCount = db.prepare('SELECT COUNT(*) AS n FROM met_objects_stage').get() as {
        n: number;
      };
      expect(stageCount.n).toBe(0);
      expect((await service.integrityCheck()).ok).toBe(true);
    }

    // Also verify valid multi-page init + refresh cleans met_objects_stage and uses PK index SEARCH.
    const cleanPath = join(dir, 'staged-clean.sqlite');
    const cleanStub = createUpstreamStub({
      commitIsoUtc: '2026-12-14T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });
    const cleanService = trackService(
      new MetMirrorService({
        mirrorPath: cleanPath,
        urls: TEST_URLS,
        fetchImpl: cleanStub.fetchImpl,
        pageSize: 4,
      }),
    );
    const initRes = await cleanService.init();
    expect(initRes.recordsApplied).toBe(11);
    const db = await cleanService.raw();
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM met_objects_stage').get() as { n: number }).n,
    ).toBe(0);
    const stagePlan = db.prepare(`EXPLAIN QUERY PLAN ${STAGE_READ_PAGE_SQL}`).all(0, 4) as {
      detail: string;
    }[];
    const stageDetails = stagePlan.map((row) => row.detail);
    expect(stageDetails.some((d) => d.includes('SEARCH met_objects_stage'))).toBe(true);
    expect(stageDetails.some((d) => d.includes('SCAN'))).toBe(false);

    // Valid multi-page refresh (9 rows, 2 tombstones at pageSize: 4) advances rowsAsOf and cleans stage.
    const cleanSnap2Bytes = encodeCsvLines([REPRO_SAMPLE_LINES[0], ...REPRO_SAMPLE_LINES.slice(6)]);
    cleanStub.state.commitIsoUtc = '2026-12-21T13:06:00Z';
    cleanStub.state.csvBytes = cleanSnap2Bytes;
    const refreshRes = await cleanService.refresh();
    expect(refreshRes.recordsApplied).toBe(9);
    expect(refreshRes.tombstonesApplied).toBe(2);
    expect(refreshRes.total).toBe(9);
    expect((await cleanService.status()).rowsAsOf).toBe('2026-12-21');
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM met_objects_stage').get() as { n: number }).n,
    ).toBe(0);
    expect((await cleanService.integrityCheck()).ok).toBe(true);
  });

  it('reopens immediately on atomic rename() replacement with zero warnings and never mutates 0-byte files', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'live.sqlite');
    const replacementPath = join(dir, 'replacement.sqlite');

    // Seed live mirror with Snapshot 2 (9 rows, 2026-12-21).
    const snap2Bytes = encodeCsvLines([REPRO_SAMPLE_LINES[0], ...REPRO_SAMPLE_LINES.slice(6)]);
    const stub2 = createUpstreamStub({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      csvBytes: snap2Bytes,
    });
    const seedLive = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub2.fetchImpl }),
    );
    await seedLive.init();
    await seedLive.close();

    // Seed replacement file with Snapshot 1 (11 rows, 2026-12-14).
    const stub1 = createUpstreamStub({
      commitIsoUtc: '2026-12-14T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });
    const seedReplacement = trackService(
      new MetMirrorService({
        mirrorPath: replacementPath,
        urls: TEST_URLS,
        fetchImpl: stub1.fetchImpl,
      }),
    );
    await seedReplacement.init();
    await seedReplacement.close();

    // Open reader on Snapshot 2.
    const mockCtx = createMockContext();
    const warnSpy = vi.fn();
    const ctx = { log: { ...mockCtx.log, warning: warnSpy }, signal: mockCtx.signal };
    const reader = trackService(new MetMirrorService({ mirrorPath }));

    const beforeSwap = await reader.lookupRows([1, 11492], ctx);
    expect(beforeSwap?.rowsAsOf).toBe('2026-12-21');
    expect(beforeSwap?.rows.map((r) => r.objectID)).toEqual([11492]);

    // Atomically replace live.sqlite with replacement.sqlite (new inode).
    rmSync(`${mirrorPath}-wal`, { force: true });
    rmSync(`${mirrorPath}-shm`, { force: true });
    renameSync(replacementPath, mirrorPath);

    // Call 1 after rename() must immediately serve Snapshot 1 with zero warnings.
    const afterSwap = await reader.lookupRows([1, 11492], ctx);
    expect(afterSwap?.rowsAsOf).toBe('2026-12-14');
    expect(afterSwap?.rows.map((r) => r.objectID)).toEqual([1, 11492]);
    expect(warnSpy).not.toHaveBeenCalled();

    // 0-byte file: lookupRows() returns undefined and leaves the file at 0 bytes.
    const emptyPath = join(dir, 'empty.sqlite');
    writeFileSync(emptyPath, Buffer.alloc(0));
    const emptyReader = trackService(new MetMirrorService({ mirrorPath: emptyPath }));
    expect(await emptyReader.lookupRows([1], ctx)).toBeUndefined();
    expect(statSync(emptyPath).size).toBe(0);
    expect(warnSpy).not.toHaveBeenCalled();

    // Sibling CLI script mirror:verify also reports ok: false and leaves the 0-byte file untouched.
    const verifyResult = await new Promise<{ exitCode: number | null; stdout: string }>(
      (resolveVerify, rejectVerify) => {
        const child = spawn('bun', ['run', 'scripts/met-mirror-verify.ts'], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            MET_MIRROR_PATH: emptyPath,
            MCP_LOG_LEVEL: 'error',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c: string) => {
          stdout += c;
        });
        child.once('error', rejectVerify);
        child.once('close', (exitCode) => resolveVerify({ exitCode, stdout }));
      },
    );
    expect(verifyResult.exitCode).toBe(1);
    const parsedVerify = JSON.parse(verifyResult.stdout) as { ok: boolean; exists: boolean };
    expect(parsedVerify.ok).toBe(false);
    expect(parsedVerify.exists).toBe(true);
    expect(statSync(emptyPath).size).toBe(0);
  }, 15_000);
});
