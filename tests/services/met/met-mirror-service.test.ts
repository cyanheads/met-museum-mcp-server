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
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { defineMirror, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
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
import {
  encodeCsvLines,
  makeAtomXml,
  makeLfsPointer,
  REPRO_SAMPLE_BYTES,
  REPRO_SAMPLE_LINES,
} from '../../helpers/mirror-fixture.js';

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

function createServerLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    notice: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  };
}

function createWarnContext() {
  const mockCtx = createMockContext();
  const warning = vi.fn();
  return {
    ctx: { log: { ...mockCtx.log, warning }, signal: mockCtx.signal },
    warning,
  };
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function seedMirror(
  targetPath: string,
  commitIsoUtc: string,
  csvBytes: Uint8Array,
): Promise<void> {
  const stub = createUpstreamStub({ commitIsoUtc, csvBytes });
  const svc = trackService(
    new MetMirrorService({
      mirrorPath: targetPath,
      urls: TEST_URLS,
      fetchImpl: stub.fetchImpl,
    }),
  );
  await svc.init();
  await svc.close();
}

/** Leave uncheckpointed non-empty WAL frames on `mirrorPath` while another handle keeps it open. */
async function writeUncheckpointedWal(
  mirrorPath: string,
  title = 'Stale WAL Frame',
): Promise<void> {
  const writer = trackService(new MetMirrorService({ mirrorPath }));
  const db = await writer.raw();
  db.prepare('UPDATE met_objects SET title = ? WHERE object_id = 1').run(title);
  await writer.close();
  expect(statSync(`${mirrorPath}-wal`).size).toBeGreaterThan(0);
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

    // Row 1: "Object Number" -> accessionNumber, single-space Artist Prefix/Suffix -> ""
    expect(byId.get(1)).toEqual({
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
    });

    // Row 2020: multiline quoted CRLF credit line normalized to LF
    expect(byId.get(2020)).toEqual({
      objectID: 2020,
      title: 'Chest of Drawers',
      objectName: 'Chest of drawers',
      artistPrefix: 'Attributed to',
      artistDisplayName: 'John Goddard',
      artistSuffix: '',
      artistRole: 'Maker',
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
      artistSuffix: '',
      artistRole: 'Artist',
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
      artistSuffix: '',
      artistRole: '',
      creditLine: 'Bequest of Benjamin Altman, 1913',
      isPublicDomain: true,
    });

    // Row 70993: '|'-joined Asian Art title reduced to final English segment (#81)
    expect(byId.get(70993)?.title).toBe('Civil-Official Hyungbae (Rank Badge)');

    // Row 192716: literal " " Artist Prefix -> ""
    expect(byId.get(192716)).toMatchObject({
      objectID: 192716,
      title: 'Madonna and Child with Angels',
      objectName: 'Relief',
      artistPrefix: '',
      artistDisplayName: 'Antonio Rossellino',
      artistSuffix: '',
      artistRole: 'Artist',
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
      artistSuffix: '',
      artistRole: 'Artist',
    });

    // Row 544141: entity-encoded &lt;em&gt;ankh&lt;/em&gt; stripped
    expect(byId.get(544141)?.title).toBe(
      'Lintel depicting Horus offering an ankh sign to the Horus name of King Amenemhat I',
    );

    // Row 984631: multi-artist " |After|..." -> "" and lead artist "Valentine Green" (Engraver)
    expect(byId.get(984631)).toMatchObject({
      artistPrefix: '',
      artistDisplayName: 'Valentine Green',
      artistSuffix: '',
      artistRole: 'Engraver',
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
    const verifiedEmpty = await runVerifyCli(emptyPath);
    expect(verifiedEmpty.exitCode).toBe(1);
    expect(verifiedEmpty.payload.ok).toBe(false);
    expect(verifiedEmpty.payload.exists).toBe(true);
    expect(statSync(emptyPath).size).toBe(0);
  }, 15_000);

  /** Spawn `scripts/met-mirror-verify.ts` against `targetPath` and parse its JSON stdout. */
  async function runVerifyCli(targetPath: string): Promise<{
    exitCode: number | null;
    payload: {
      checkpoint: string | null;
      exists: boolean | null;
      integrity: { ok: boolean; results: string[] };
      ok: boolean;
      path: string;
      ready: boolean;
      rowsAsOf: string | null;
      total: number;
    };
  }> {
    const result = await new Promise<{ exitCode: number | null; stdout: string }>(
      (resolveVerify, rejectVerify) => {
        const child = spawn('bun', ['run', 'scripts/met-mirror-verify.ts'], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            MET_MIRROR_PATH: targetPath,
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
    return {
      exitCode: result.exitCode,
      payload: JSON.parse(result.stdout),
    };
  }

  /**
   * Verbatim real rows from MetObjects.csv (2026-12-28) covering #80 (all non-maker
   * slot-0 roles, deep skip depth, all-excluded fallback, non-skipped Patron, suffixes)
   * and #81 (blank titles, 1/2/3-pipe Asian Art titles, trailing whitespace, literal "|"
   * in non-Asian departments).
   */
  const REAL_ISSUE_80_81_CSV_LINES = [
    REPRO_SAMPLE_LINES[0],
    '2014.762,False,False,True,650142,,Drawings and Prints,2014,Drawing,Allegory of the Course of Human Life (Choosing Virtue),,,,,,16263616248,Former Attribution|Artist," | ","Paolo Veronese (Paolo Caliari)|Jan van der Straet, called Stradanus","Italian, Verona 1528–1588 Venice|Netherlandish, Bruges 1523–1605 Florence"," | ","Veronese, Paolo (Paolo Caliari)|Straet, Jan van der, called Stradanus",Italian|Netherlandish,1528      |1523      ,1588      |1605      ,|,http://vocab.getty.edu/page/ulan/500021218|http://vocab.getty.edu/page/ulan/500011304,https://www.wikidata.org/wiki/Q9440|https://www.wikidata.org/wiki/Q143595,1570 or before,1570,1570,"Pen and brown ink, brush and brown wash, with heightening in opaque white; framing lines in pen and brown ink, by the artist",Sheet: 8 1/2 × 11 3/4 in. (21.6 × 29.8 cm),"Acquisitions Fund, 2014",,,,,,,,,,,,Drawings,,http://www.metmuseum.org/art/collection/search/650142,,9/27/2025 4:50:39 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '67.797.34,False,False,False,422435,,Drawings and Prints,1967,Print,"Adam and Eve (Labour: When Adam Delved and Eve Span, Who Was Then the Gentleman?)",,,,,,690011617299674,Former Attribution|Artist|Artist," |After| ",Walter Crane|Sir Edward Burne-Jones|Carl Hentschel,"British, Liverpool 1845–1915 Horsham|British, Birmingham 1833–1898 Fulham|British, active 1890s"," | | ","Crane, Walter|Burne-Jones, Edward, Sir|Hentschel, Carl",British|British|British,1845      |1833      |1850      ,1915      |1898      |1920      ,||,http://vocab.getty.edu/page/ulan/500014587|http://vocab.getty.edu/page/ulan/500001381|http://vocab.getty.edu/page/ulan/500475837,https://www.wikidata.org/wiki/Q660917|https://www.wikidata.org/wiki/Q216406|https://www.wikidata.org/wiki/Q98153068,1895 or later,1895,1895,Photorelief reproduction of a woodcut; proof,Image: 13 3/8 × 11 7/16 in. (34 × 29 cm),"The Elisha Whittelsey Collection, The Elisha Whittelsey Fund, 1967",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/422435,,10/22/2026 4:59:52 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '58.549.107,False,False,True,651955,,Drawings and Prints,1958,Print,"Mary, Queen of Scots",,,,,,6934516427616508,Sitter|Artist|Artist," | |After","Mary, Queen of Scots|Francesco Bartolozzi|William Hogarth","British, Linlithgow 1542–1587 Fotheringhay|Italian, Florence 1728–1815 Lisbon|British, London 1697–1764 London"," | | ","Mary Queen of Scots|Bartolozzi, Francesco|Hogarth, William",Scottish|Italian|British,1542      |1728      |1697      ,1587      |1815      |1764      ,||,(not assigned)|http://vocab.getty.edu/page/ulan/500032318|http://vocab.getty.edu/page/ulan/500004242,https://www.wikidata.org/wiki/Q131412|https://www.wikidata.org/wiki/Q734889|https://www.wikidata.org/wiki/Q171344,"January 12, 1803",1803,1803,Stipple engraving; fifth state of five,Sheet: 8 7/16 × 6 11/16 in. (21.5 × 17 cm),"Gift of Susan Dwight Bliss, 1958",,London,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/651955,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Queens|Portraits|Mary Queen of Scots,http://vocab.getty.edu/page/aat/300025483|http://vocab.getty.edu/page/aat/300015637|http://vocab.getty.edu/page/ulan/500220567,https://www.wikidata.org/wiki/Q16511993|https://www.wikidata.org/wiki/Q134307|https://www.wikidata.org/wiki/Q131412',
    '50.602.212,False,False,True,825575,,Drawings and Prints,1950,Print,The last words of Marie Antoinette (Dernières Paroles de Marie Antoinette),,,,,,1663629457,Subject|Artist," | ","Marie Antoinette, Queen of France|J. Pelicier","French (born Austria), Vienna 1755–1792 Paris|French, active 18th century"," | ","Marie Antoinette, Queen of France|Pelicier, J.","French, born Austria|French",1755      |0018      ,1792      |0018      ,|,http://vocab.getty.edu/page/ulan/500122363|,https://www.wikidata.org/wiki/Q47365|,1794–1815,1794,1815,Hand-colored etching,"Plate: 12 11/16 × 11 5/16 in. (32.2 × 28.8 cm)\r\nSheet: 17 11/16 in. × 12 in. (45 × 30.5 cm)","The Glenn Tilley Morse Collection, Bequest of Glenn Tilley Morse, 1950",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/825575,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Marie Antoinette|Queens|Women,http://vocab.getty.edu/page/ulan/500122363|http://vocab.getty.edu/page/aat/300025483|http://vocab.getty.edu/page/aat/300025943,https://www.wikidata.org/wiki/Q47365|https://www.wikidata.org/wiki/Q16511993|https://www.wikidata.org/wiki/Q467',
    '1999.246.71,False,False,False,282820,,Photographs,1999,Photograph,"[Walker Evans Seated at Breakfast Table, Curtain Draped on Head, New York City]",,,,,,1618695485,Person in Photograph|Artist," | ",Walker Evans|Helen Levitt,"American, St. Louis, Missouri 1903–1975 New Haven, Connecticut|American, 1913–2009"," | ","Evans, Walker|Levitt, Helen",American|American,1903      |1913      ,1975      |2009      ,|Female,http://vocab.getty.edu/page/ulan/500012076|http://vocab.getty.edu/page/ulan/500059803,https://www.wikidata.org/wiki/Q363308|https://www.wikidata.org/wiki/Q242849,ca. 1940,1938,1941,Gelatin silver print,10.8 x 7.4 cm (4 1/4 x 2 15/16 in.),"Anonymous Gift, 1999",,,,,,,,,,,,Photographs,© Estate of Helen Levitt,http://www.metmuseum.org/art/collection/search/282820,https://www.wikidata.org/wiki/Q98823368,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Food|Men|Dining,http://vocab.getty.edu/page/aat/300254496|http://vocab.getty.edu/page/aat/300025928|http://vocab.getty.edu/page/aat/300379052,https://www.wikidata.org/wiki/Q2095|https://www.wikidata.org/wiki/Q8441|https://www.wikidata.org/wiki/Q661199',
    '65.639.33,False,False,True,341362,,Drawings and Prints,1965,Drawing,Flutist,,,,,,16145112973,Dedicatee|Artist," | ",Samuel Putnam Avery Sr.|Charles-Edouard Delort,"American, New York 1822–1904 New York|French, Nîmes 1841–1895 Saint-Eugène"," | ","Avery, Samuel Putnam, Sr.|Delort, Charles-Edouard",American|French,1822      |1841      ,1904      |1895      ,|,http://vocab.getty.edu/page/ulan/500313673|http://vocab.getty.edu/page/ulan/500095072,https://www.wikidata.org/wiki/Q3819081|https://www.wikidata.org/wiki/Q263693,1880,1880,1880,Pen and black ink,6 7/8 x 4 9/16 in.  (17.4 x 11.6 cm),"Gift of Emma Avery Welcher and Amy Ogden Welcher, 1965",,,,,,,,,,,,Drawings,,http://www.metmuseum.org/art/collection/search/341362,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Men|Flutes|Musicians,http://vocab.getty.edu/page/aat/300025928|http://vocab.getty.edu/page/aat/300042513|http://vocab.getty.edu/page/aat/300025666,https://www.wikidata.org/wiki/Q8441|https://www.wikidata.org/wiki/Q11405|https://www.wikidata.org/wiki/Q639669',
    '65.641,False,False,False,345205,,Drawings and Prints,1965,Book,"The Life of John James Audobon, the Naturalist",,,,,,161635772177721877219164576772217852921237,Subject of book|Editor|Author|Publisher|Artist|Engraver|Author|Engraver," | |Introduction by| |Frontispiece after|Frontispiece engraved by| |or frontispiece engraved by","John James Audubon|Lucy Audubon|James Grant Wilson|G. P. Putnam, New York|Henry Inman|Henry Bryan Hall, Sr.|Robert Williams Buchanan|Henry Bryan Hall, Jr.","American (born Haiti), Les Cayes (Saint-Domingue) 1785–1851 New York|American, 1788–1874|American, 1832–1914| |American, Utica, New York 1801–1846 New York|American (born England), London 1808–1884 Morrisania, Bronx, New York|British (Scottish), Caverswall, Staffordshire 1841–1901 Streatham, London|American (born England), London 1839–1913 New York"," | | | | | | | ","Audubon, John James|Audubon, Lucy|Wilson, James Grant|Putnam, G. P.|Inman, Henry|Hall, Henry Bryan Sr.|Buchanan, Robert Williams|Hall, Henry Bryan Jr.","American, born Haiti|American|American|American|American|American, born England|British, Scottish|American, born England",1785      |1788      |1832      |1848      |1801      |1808      |1841      |1839      ,1851      |1874      |1914      |2999      |1846      |1884      |1901      |1913      ,|||||||,http://vocab.getty.edu/page/ulan/500016578|(not assigned)|(not assigned)||http://vocab.getty.edu/page/ulan/500021656|(not assigned)|(not assigned)|(not assigned),https://www.wikidata.org/wiki/Q182882|https://www.wikidata.org/wiki/Q51861749|https://www.wikidata.org/wiki/Q12975453||https://www.wikidata.org/wiki/Q3132855|https://www.wikidata.org/wiki/Q5718777|https://www.wikidata.org/wiki/Q5589250|https://www.wikidata.org/wiki/Q21168862,1871,1871,1871,Illustrations: engraving,7 11/16 x 5 1/2 in. (19.5 x 14 cm),"Gift of Martin Leifer, 1965",,New York,,,,,,,,,,Books,,http://www.metmuseum.org/art/collection/search/345205,,10/21/2024 4:54:33 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '"64.164.207a, b",False,False,True,204303,,The American Wing,1964,Statuette,Mary (from a nativity),Ecuadoran,,,,,3753,Former Attribution," ",Caspicara (Manuel Chil)," "," ",Caspicara," ","          ","          ",,http://vocab.getty.edu/page/ulan/500117413,https://www.wikidata.org/wiki/Q16859266,18th century,1700,1799,"Wood, polychromed and gilded; glass eyes; metal halo",H. 5 in. (12.7 cm.),"Gift of Loretta Hines Howard, 1964",Made in|Formerly considered made in,Quito (?),,,Ecuador|Ecuador,,,,,,,,,http://www.metmuseum.org/art/collection/search/204303,https://www.wikidata.org/wiki/Q116374026,3/31/2026 9:41:00 AM,"Metropolitan Museum of Art, New York, NY",Virgin Mary,http://vocab.getty.edu/page/ia/901000032,https://www.wikidata.org/wiki/Q345',
    '24.90.1944,False,False,False,368512,,Drawings and Prints,1924,Book,"The Polyanthos, Vol. V",,,,,,9446194462944639446,Sitter|Sitter|Sitter|Sitter," | | | ","Reverend Samuel Stillman, D.D.|General William Eaton|Suliman Mellimelni|Caleb Strong","American, Philadelphia, Pennsylvania, 1737–1807|American, Woodstock, Connecticut 1764–1811|Tunisian, active 19th century|American, 1745–1819"," | | | ","Stillman, Samuel, Reverend|Eaton, William General|Mellimelni, Suliman|Strong, Caleb",American|American|Tunisian|American,1737      |1764      |0019      |1745      ,1807      |1811      |0019      |1819      ,|||,|||,|||,1806,1806,1806,Illustrations: engraving,5 1/2 x 3 9/16 in. (14 x 9 cm),"Bequest of Charles Allen Munn, 1924",,,,,,,,,,,,Books,,http://www.metmuseum.org/art/collection/search/368512,,11/14/2020 4:40:04 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '1977.595,False,False,False,357032,,Drawings and Prints,1977,Print,La Famille Impériale,,,,,,1632271632258741187412163223163226163222874161632248742,Sitter|Sitter|Sitter|Sitter|Sitter|Sitter|Sitter|Sitter|Sitter|Artist," | | | | | | | | | ",Napoleon I|Louis Bonaparte|Laetitia Bonaparte|Eugène Rose de Bauharnais|Joseph Bonaparte|Lucien Bonaparte|Jerôme Bonaparte|Marie-Louise Bonaparte|Joséphine Bonaparte|François Georgin,"French, Ajaccio 1769–1821 St. Helena|French, 1778–1846|French, 1804–1872|French, 1781–1824|French, 1768–1844|French, 1775–1840|French, 1784–1860|Austrian, Vienna 1791–1847 Parma, Italy|French, Trois-Îlets, Martinique 1763–1814 Malmaison|French, 1801–1863"," | | | | | | | | | ","Napoleon I|Bonaparte, Louis|Bonaparte, Laetitia|Bauharnais, Eugène|Bonaparte, Joseph|Bonaparte, Lucien|Bonaparte, Jerôme|Bonaparte, Marie-Louise|Bonaparte, Joséphine|Georgin, François",French|French|French|French|French|French|French|Austrian|French|French,1769      |1778      |1804      |1781      |1768      |1775      |1784      |1791      |1763      |1801      ,1821      |1846      |1872      |1824      |1844      |1840      |1860      |1847      |1814      |1863      ,|||||||||,http://vocab.getty.edu/page/ulan/500434783|http://vocab.getty.edu/page/ulan/500438506|||http://vocab.getty.edu/page/ulan/500211875|http://vocab.getty.edu/page/ulan/500434786|||(not assigned)|http://vocab.getty.edu/page/ulan/500041153,https://www.wikidata.org/wiki/Q517|https://www.wikidata.org/wiki/Q7729|||https://www.wikidata.org/wiki/Q7726|https://www.wikidata.org/wiki/Q151098|||https://www.wikidata.org/wiki/Q171480|https://www.wikidata.org/wiki/Q52063671,April 1831,1831,1831,Lithograph with color added,sheet: 23 15/16 x 16 3/8 in. (60.8 x 41.6 cm),"Gift of Harvey Smith, 1977",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/357032,,11/14/2020 4:40:04 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '2009.59.1,False,False,True,456947,,Islamic Art,2009,Sitara,"Sitara, Interior Door Curtain of the Ka\'ba",,,,,,19688120393,Patron|Workshop director," |Workshop of",Sultan Abdülhamid II|Warshat al-Khurunfish," | ","(r. 1876–1909)|, overseen by \'Abbas Hilmi Pasha, governor of Egypt",Abdülhamid II Sultan|Warshat al-Khurunfish,Ottoman Turkish|Egyptian,1842      |          ,1918      |          ,|,|,|,dated 1315 AH/1897–98 CE,1897,1899,Silk; embroidered with heavy silver and silver-gilt thread with additional colored silk panels,"H. 110 1/2 in. (280.7 cm)\r\nW. 63 in. (160 cm)","Gift of Professor Maan Z. Madina, in memory of his mother, Najiyya Khanum al-Kurdi, 2009",Made in,Cairo,,,Egypt,,,,,,,Textiles,,http://www.metmuseum.org/art/collection/search/456947,,4/18/2026 4:56:48 AM,"Metropolitan Museum of Art, New York, NY",,,',
    'JP2210,False,False,True,53976,,Asian Art,1929,Print,,Japan,,,,,1140,Artist," ",Kubo Shunman,"Japanese, 1757–1820",(?),Kubo Shunman,Japanese,1757      ,1820      ,,http://vocab.getty.edu/page/ulan/500121370,https://www.wikidata.org/wiki/Q3200184,19th century,1800,1899,Woodblock print (surimono); ink and color on paper,8 3/8 x 7 3/8 in. (21.3 x 18.7 cm),"H. O. Havemeyer Collection, Bequest of Mrs. H. O. Havemeyer, 1929",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/53976,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Flowers|Pinecones,http://vocab.getty.edu/page/aat/300132399| ,https://www.wikidata.org/wiki/Q506|https://www.wikidata.org/wiki/Q22710',
    '98.1.8,False,False,False,4586,,The American Wing,1898,Pitcher,"[Castle Garden, New York]",British (American market),,,,,16606,Maker," ",Ralph Stevenson,"British, active Cobridge, ca. 1810–32",", at his Cobridge Pottery","Stevenson, Ralph",British,1805      ,1832      ,,http://vocab.getty.edu/page/ulan/500524524,,ca. 1820–ca. 1832,1817,1835,"Earthenware, transfer-printed",H. 9 in. (22.9 cm),"Gift of Mrs. Isaac Gibson Jaffray, in memory of her husband, 1898",Made in,Stoke-on-Trent,Staffordshire,Staffordshire,England,,,,,,,,,http://www.metmuseum.org/art/collection/search/4586,https://www.wikidata.org/wiki/Q116392052,10/13/2026 3:03:29 PM,"Metropolitan Museum of Art, New York, NY",,,',
    '52.177.13,False,False,True,51788,,Asian Art,1952,Hanging scroll,,China,Qing dynasty (1644–1911),,,,1258,Artist," ",Xiang He," "," ",Xiang He,Chinese,"          ","          ",,,,dated 1849,1849,1849,Hanging scroll; ink and color on paper,53 1/8 x 22 1/4 in. (134.9 x 56.5 cm),"Bequest of Katherine S. Dreier, 1952",,,,,,,,,,,,Paintings,,http://www.metmuseum.org/art/collection/search/51788,,8/30/2025 4:50:45 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '1973.333.4,False,False,True,53511,,Asian Art,1973,Obi,流水に花丸模様袋帯|Obi with Large Floral Roundels and Stream,Japan,,,,,,,,,,,,,,,,,,late 19th–early 20th century,1867,1933,"Twill-weave silk with supplementary weft patterning and brocading\r\n\r\n",12 x 156 in. (30.5 x 396.2 cm),"Gift of Mr. and Mrs. Frank Michaelian, 1973",,,,,,,,,,,,Costumes,,http://www.metmuseum.org/art/collection/search/53511,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Flowers,http://vocab.getty.edu/page/aat/300132399,https://www.wikidata.org/wiki/Q506',
    '53.60.14,False,False,True,70993,,Asian Art,1953,Rank badge,흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge),Korea,Joseon dynasty (1392–1910),,,,,,,,,,,,,,,,,late 19th century,1867,1899,Silk embroidery on silk damask,8 1/2 x 8 in. (21.59 x 20.32 cm),"Seymour Fund, 1953",,,,,,,,,,,,Textiles-Embroidered,,http://www.metmuseum.org/art/collection/search/70993,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Cranes,http://vocab.getty.edu/page/aat/300254555,https://www.wikidata.org/wiki/Q25365',
    '2022.432.10,False,False,True,853197,,Asian Art,2022,Hanging scroll,"松竹葡萄栗鼠図|소나무, 대나무, 포도, 그리고 다람쥐|Sonamu, daenamu, podo, geuligo dalamjwi|Pine, Bamboo, Grape, and Squirrel",Korea and Japan,Joseon dynasty (1392–1910),,,,3750,Artist," ",Unidentified," ","Artist, probably Korean",Unidentified," ","          ","          ",,,,18th–19th century,1700,1899,Hanging scroll; ink on paper,"Image: 41 × 11 5/16 in. (104.1 × 28.7 cm)\r\nOverall with mounting: 73 7/8 × 16 3/16 in. (187.6 × 41.1 cm)","Mary and Cheney Cowles Collection, Gift of Mary and Cheney Cowles, 2022",,,,,,,,,,,,Paintings,,http://www.metmuseum.org/art/collection/search/853197,https://www.wikidata.org/wiki/Q126119120,10/27/2025 4:51:38 AM,"Metropolitan Museum of Art, New York, NY",,,',
    '1975.268.148,False,False,True,36116,229,Asian Art,1975,Hanging scroll,大津絵　松に鷹図|Ōtsu-e of a Falcon Perched on a Pine Tree ,Japan,Edo period (1615–1868),,,,,,,,,,,,,,,,,18th century,1700,1799,Hanging scroll; ink and color on paper,"Image: 24 1/2 in. × 9 in. (62.2 × 22.9 cm)\r\nOverall with mounting: 51 1/2 × 10 in. (130.8 × 25.4 cm)\r\nOverall with knobs: 51 1/2 × 11 7/8 in. (130.8 × 30.2 cm)","The Harry G. C. Packard Collection of Asian Art, Gift of Harry G. C. Packard, and Purchase, Fletcher, Rogers, Harris Brisbane Dick, and Louis V. Bell Funds, Joseph Pulitzer Bequest, and The Annenberg Fund Inc. Gift, 1975",,,,,,,,,,,,Paintings,,http://www.metmuseum.org/art/collection/search/36116,https://www.wikidata.org/wiki/Q78920831,10/2/2026 4:59:41 AM,"Metropolitan Museum of Art, New York, NY",Falcons,http://vocab.getty.edu/page/aat/300250051,https://www.wikidata.org/wiki/Q43489',
    '2023.569.85,False,False,True,855368,,European Sculpture and Decorative Arts,2023,Medal,Fall of Man | Crucifixion,"German, Saxony",,,,,16533,Artist," ",Hans Reinhart the Elder,"German, Dresden ca. 1510–1581 Leipzig"," ","Reinhart, Hans, the Elder",German,1500      ,1581      ,,http://vocab.getty.edu/page/ulan/500000789,https://www.wikidata.org/wiki/Q1581970,1536,1536,1536,Silver,Diameter (Confirmed): 2 11/16 in. × 3/16 in. (67.8 × 4.9 mm),"Gift of The Mark and Lottie Salton Trust, 2021",,,,,,,,,,,,Medals and Plaquettes,,http://www.metmuseum.org/art/collection/search/855368,,1/31/2025 4:54:36 AM,"Metropolitan Museum of Art, New York, NY",,,',
    'NE1155.5.M3 K56 1920z,False,False,True,906176,,The Libraries,,,Kindheit und Jugend /|c11 Illustrationen nach Originalzeichnungen von Frans Masereel,,,,,,,,,,,,,,,,,,,,0,0,,,,,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/906176,,1/19/2026 4:51:02 AM,"Metropolitan Museum of Art, New York, NY",,,',
  ] as const;

  it('characterizes ENOENT behavior: silent undefined on lookupRows() and exists: false on mirror:verify without creating a file', async () => {
    const dir = createTempDir();
    const missingPath = join(dir, 'absent.sqlite');
    const mockCtx = createMockContext();
    const warnSpy = vi.fn();
    const ctx = { log: { ...mockCtx.log, warning: warnSpy }, signal: mockCtx.signal };

    const service = trackService(new MetMirrorService({ mirrorPath: missingPath }));
    expect(await service.lookupRows([1], ctx)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(existsSync(missingPath)).toBe(false);

    const verified = await runVerifyCli(missingPath);
    expect(verified.exitCode).toBe(1);
    expect(verified.payload).toMatchObject({
      ok: false,
      exists: false,
      ready: false,
      total: 0,
      rowsAsOf: null,
      checkpoint: null,
      integrity: { ok: false, results: ['mirror file does not exist'] },
    });
    expect(existsSync(missingPath)).toBe(false);
  }, 15_000);

  it('reopens after atomic rename() (with or without WAL/SHM removal) and unlink across status(), integrityCheck(), raw(), refresh(), and init() (#79)', async () => {
    const dir = createTempDir();
    const snap1Bytes = encodeCsvLines(REPRO_SAMPLE_LINES.slice(0, 2)); // 1 row: id 1
    const snap2Bytes = encodeCsvLines([REPRO_SAMPLE_LINES[0], ...REPRO_SAMPLE_LINES.slice(6, 8)]); // 2 rows: 11492, 21814

    async function seedDb(targetPath: string, commitIsoUtc: string, csvBytes: Uint8Array) {
      const stub = createUpstreamStub({ commitIsoUtc, csvBytes });
      const svc = trackService(
        new MetMirrorService({
          mirrorPath: targetPath,
          urls: TEST_URLS,
          fetchImpl: stub.fetchImpl,
        }),
      );
      await svc.init();
      await svc.close();
    }

    const storeMethods = ['status', 'integrityCheck', 'raw', 'refresh', 'init'] as const;

    // 1. Atomic renameSync() — test both removing -wal/-shm AND keeping -wal/-shm.
    for (const removeSidecars of [true, false]) {
      const tag = removeSidecars ? 'no-wal' : 'keep-wal';
      for (const method of storeMethods) {
        const mirrorPath = join(dir, `rename-${tag}-${method}.sqlite`);
        const replacementPath = join(dir, `replacement-${tag}-${method}.sqlite`);
        await seedDb(mirrorPath, '2026-12-14T13:06:00Z', snap1Bytes);
        await seedDb(replacementPath, '2026-12-21T13:06:00Z', snap2Bytes);

        // Open service on snap1 (1 row, 2026-12-14).
        const stub = createUpstreamStub({
          commitIsoUtc: '2026-12-14T13:06:00Z',
          csvBytes: snap1Bytes,
        });
        const service = trackService(
          new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
        );
        expect((await service.status()).total).toBe(1);

        if (removeSidecars) {
          rmSync(`${mirrorPath}-wal`, { force: true });
          rmSync(`${mirrorPath}-shm`, { force: true });
        }
        renameSync(replacementPath, mirrorPath);

        if (method === 'status') {
          const st = await service.status();
          expect(st.total).toBe(2);
          expect(st.rowsAsOf).toBe('2026-12-21');
        } else if (method === 'integrityCheck') {
          const res = await service.integrityCheck();
          expect(res.ok).toBe(true);
          expect((await service.status()).total).toBe(2);
        } else if (method === 'raw') {
          const db = await service.raw();
          const row = db.prepare('SELECT COUNT(*) AS n FROM met_objects').get() as { n: number };
          expect(row.n).toBe(2);
        } else if (method === 'refresh') {
          // Upstream still serves snap1 (1 row), while replacement DB holds snap2 (2 rows).
          // A reopened refresh sees snap2's oid != snap1's oid and applies snap1 (1 row, 2 tombstones).
          const res = await service.refresh();
          expect(res.recordsApplied).toBe(1);
          expect(res.tombstonesApplied).toBe(2);
          expect(res.total).toBe(1);
        } else {
          // init() reopens the replacement file on disk and writes snap1 to it (not the unlinked inode).
          const res = await service.init();
          expect(res.total).toBe(1);
          await service.close();
          const freshReader = trackService(new MetMirrorService({ mirrorPath }));
          expect((await freshReader.status()).total).toBe(1);
          expect((await freshReader.status()).rowsAsOf).toBe('2026-12-14');
        }
      }
    }

    // 2. Unlinking mirrorPath while open — all five methods reset the unlinked handle.
    for (const method of storeMethods) {
      const mirrorPath = join(dir, `unlink-${method}.sqlite`);
      const stub = createUpstreamStub({
        commitIsoUtc: '2026-12-14T13:06:00Z',
        csvBytes: snap1Bytes,
      });
      const service = trackService(
        new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
      );
      await service.init();
      expect((await service.status()).total).toBe(1);

      rmSync(mirrorPath, { force: true });
      rmSync(`${mirrorPath}-wal`, { force: true });
      rmSync(`${mirrorPath}-shm`, { force: true });

      if (method === 'status') {
        const st = await service.status();
        expect(st.ready).toBe(false);
        expect(st.total).toBeUndefined();
      } else if (method === 'integrityCheck') {
        const res = await service.integrityCheck();
        expect(res.ok).toBe(true);
        expect((await service.status()).ready).toBe(false);
      } else if (method === 'raw') {
        const db = await service.raw();
        const row = db.prepare('SELECT COUNT(*) AS n FROM met_objects').get() as { n: number };
        expect(row.n).toBe(0);
      } else if (method === 'refresh') {
        // Fresh DB has no checkpoint, so refresh() downloads snap1 into the new file at mirrorPath.
        const res = await service.refresh();
        expect(res.recordsApplied).toBe(1);
        expect(res.total).toBe(1);
        expect(existsSync(mirrorPath)).toBe(true);
      } else {
        const res = await service.init();
        expect(res.recordsApplied).toBe(1);
        expect(res.total).toBe(1);
        expect(existsSync(mirrorPath)).toBe(true);
        await service.close();
        const freshReader = trackService(new MetMirrorService({ mirrorPath }));
        expect((await freshReader.status()).total).toBe(1);
      }
    }
  }, 20_000);

  it('logs warnings on non-ENOENT statSync errors in lookupRows() and reports exists: null in mirror:verify (#79)', async () => {
    const dir = createTempDir();
    const mockCtx = createMockContext();
    const warnSpy = vi.fn();
    const ctx = { log: { ...mockCtx.log, warning: warnSpy }, signal: mockCtx.signal };

    // ENOTDIR: mirrorPath nested under a regular file.
    const regularFile = join(dir, 'not-a-dir');
    writeFileSync(regularFile, 'plain file', 'utf8');
    const enotdirPath = join(regularFile, 'mirror.sqlite');
    const enotdirService = trackService(new MetMirrorService({ mirrorPath: enotdirPath }));
    expect(await enotdirService.lookupRows([1], ctx)).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const enotdirVerify = await runVerifyCli(enotdirPath);
    expect(enotdirVerify.exitCode).toBe(1);
    expect(enotdirVerify.payload.ok).toBe(false);
    expect(enotdirVerify.payload.exists).toBeNull();
    expect(enotdirVerify.payload.integrity.ok).toBe(false);
    expect(enotdirVerify.payload.integrity.results[0]).toMatch(/ENOTDIR|not a directory/i);

    // EACCES: mirrorPath inside a chmod 000 directory (skip only when running as root).
    if (process.getuid?.() !== 0) {
      const lockedDir = mkdtempSync(join(dir, 'locked-'));
      const lockedMirrorPath = join(lockedDir, 'mirror.sqlite');
      writeFileSync(lockedMirrorPath, 'placeholder', 'utf8');
      chmodSync(lockedDir, 0o000);
      try {
        warnSpy.mockClear();
        const eaccesService = trackService(new MetMirrorService({ mirrorPath: lockedMirrorPath }));
        expect(await eaccesService.lookupRows([1], ctx)).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledTimes(1);

        const eaccesVerify = await runVerifyCli(lockedMirrorPath);
        expect(eaccesVerify.exitCode).toBe(1);
        expect(eaccesVerify.payload.ok).toBe(false);
        expect(eaccesVerify.payload.exists).toBeNull();
        expect(eaccesVerify.payload.integrity.ok).toBe(false);
        expect(eaccesVerify.payload.integrity.results[0]).toMatch(/EACCES|permission denied/i);
      } finally {
        chmodSync(lockedDir, 0o755);
      }
    }
  }, 15_000);

  it('skips non-maker slot-0 roles across arbitrary depth, falls back when all excluded, and exposes artistRole and artistSuffix (#80)', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'issue-80.sqlite');

    // Synthetic edge cases: Organization in Photograph|Artist, short suffix slot, trailing blank role.
    const makeRow = (overrides: Record<number, string>) => {
      const cols = Array.from({ length: 54 }, () => '');
      cols[0] = '2026.TEST';
      cols[3] = 'True';
      cols[6] = 'Photographs';
      cols[8] = 'Photograph';
      cols[9] = 'Synthetic Test Work';
      for (const [idx, val] of Object.entries(overrides)) {
        cols[Number(idx)] = val;
      }
      return cols.join(',');
    };
    const syntheticLines = [
      // Org in Photograph -> skips to Artist
      makeRow({
        4: '990001',
        16: 'Organization in Photograph|Artist',
        17: ' |Attributed to',
        18: 'Example Org|Jane Maker',
        20: ' |(?)',
      }),
      // Fewer slots in Artist Suffix than Artist Role (must read '' safely)
      makeRow({
        4: '990002',
        16: 'Sitter|Artist',
        17: ' | ',
        18: 'Sitter Name|Short Suffix Artist',
        20: ' ',
      }),
      // Trailing blank role after excluded role -> falls back to slot 0
      makeRow({
        4: '990003',
        16: 'Sitter|',
        17: ' | ',
        18: 'Fallback Sitter|',
        20: ' | ',
      }),
    ];

    const csvBytes = encodeCsvLines([...REAL_ISSUE_80_81_CSV_LINES, ...syntheticLines]);
    const stub = createUpstreamStub({ commitIsoUtc: '2026-12-28T13:05:52Z', csvBytes });
    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await service.init();

    const ids = [
      650142, 422435, 651955, 825575, 282820, 341362, 345205, 204303, 368512, 357032, 456947, 53976,
      4586, 990001, 990002, 990003,
    ];
    const lookup = await service.lookupRows(ids, createMockContext());
    const byId = new Map(lookup?.rows.map((r) => [r.objectID, r]));

    expect(byId.get(650142)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'Jan van der Straet, called Stradanus',
      artistSuffix: '',
    });
    expect(byId.get(422435)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: 'After',
      artistDisplayName: 'Sir Edward Burne-Jones',
      artistSuffix: '',
    });
    expect(byId.get(651955)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'Francesco Bartolozzi',
      artistSuffix: '',
    });
    expect(byId.get(825575)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'J. Pelicier',
      artistSuffix: '',
    });
    expect(byId.get(282820)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'Helen Levitt',
      artistSuffix: '',
    });
    expect(byId.get(341362)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'Charles-Edouard Delort',
      artistSuffix: '',
    });
    expect(byId.get(345205)).toMatchObject({
      artistRole: 'Editor',
      artistPrefix: '',
      artistDisplayName: 'Lucy Audubon',
      artistSuffix: '',
    });
    // Single-slot & multi-slot all-excluded fallback to slot 0.
    expect(byId.get(204303)).toMatchObject({
      artistRole: 'Former Attribution',
      artistPrefix: '',
      artistDisplayName: 'Caspicara (Manuel Chil)',
      artistSuffix: '',
    });
    expect(byId.get(368512)).toMatchObject({
      artistRole: 'Sitter',
      artistPrefix: '',
      artistDisplayName: 'Reverend Samuel Stillman, D.D.',
      artistSuffix: '',
    });
    // Deep skip depth: 9 Sitters before slot-9 Artist.
    expect(byId.get(357032)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'François Georgin',
      artistSuffix: '',
    });
    // Patron is NOT skipped.
    expect(byId.get(456947)).toMatchObject({
      artistRole: 'Patron',
      artistPrefix: '',
      artistDisplayName: 'Sultan Abdülhamid II',
      artistSuffix: '(r. 1876–1909)',
    });
    // Doubtful suffix (?) and comma suffix.
    expect(byId.get(53976)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'Kubo Shunman',
      artistSuffix: '(?)',
      title: null,
    });
    expect(byId.get(4586)).toMatchObject({
      artistRole: 'Maker',
      artistPrefix: '',
      artistDisplayName: 'Ralph Stevenson',
      artistSuffix: ', at his Cobridge Pottery',
    });
    // Synthetic edge cases.
    expect(byId.get(990001)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: 'Attributed to',
      artistDisplayName: 'Jane Maker',
      artistSuffix: '(?)',
    });
    expect(byId.get(990002)).toMatchObject({
      artistRole: 'Artist',
      artistPrefix: '',
      artistDisplayName: 'Short Suffix Artist',
      artistSuffix: '',
    });
    expect(byId.get(990003)).toMatchObject({
      artistRole: 'Sitter',
      artistPrefix: '',
      artistDisplayName: 'Fallback Sitter',
      artistSuffix: '',
    });

    // Missing any of the newly required columns fails header validation.
    for (const omitted of ['Department', 'Artist Role', 'Artist Suffix']) {
      const headers = REPRO_SAMPLE_LINES[0].split(',').filter((h) => h !== omitted);
      const missingColCsv = encodeCsvLines([headers.join(','), headers.map(() => '').join(',')]);
      const badStub = createUpstreamStub({
        commitIsoUtc: '2026-12-28T13:05:52Z',
        csvBytes: missingColCsv,
      });
      const badSvc = trackService(
        new MetMirrorService({
          mirrorPath: join(dir, `missing-${omitted.replace(/\s+/g, '-')}.sqlite`),
          urls: TEST_URLS,
          fetchImpl: badStub.fetchImpl,
        }),
      );
      await expect(badSvc.init()).rejects.toThrow(
        new RegExp(`missing required column.*${omitted}`),
      );
    }
  });

  it('extracts trimmed final "|"-delimited English titles for Asian Art while keeping literal "|" in other departments (#81)', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'issue-81.sqlite');

    // Synthetic Asian Art row whose final segment after "|" is whitespace-only -> keeps full cleaned title.
    const trailingPipeCols = Array.from({ length: 54 }, () => '');
    trailingPipeCols[0] = '2026.BLANKTAIL';
    trailingPipeCols[3] = 'True';
    trailingPipeCols[4] = '990010';
    trailingPipeCols[6] = 'Asian Art';
    trailingPipeCols[8] = 'Scroll';
    trailingPipeCols[9] = 'Original Script Title|   ';

    const csvBytes = encodeCsvLines([...REAL_ISSUE_80_81_CSV_LINES, trailingPipeCols.join(',')]);
    const stub = createUpstreamStub({ commitIsoUtc: '2026-12-28T13:05:52Z', csvBytes });
    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );
    await service.init();

    const lookup = await service.lookupRows(
      [51788, 53976, 53511, 70993, 853197, 36116, 855368, 906176, 990010],
      createMockContext(),
    );
    const byId = new Map(lookup?.rows.map((r) => [r.objectID, r]));

    // Blank Asian Art titles -> null.
    expect(byId.get(51788)?.title).toBeNull();
    expect(byId.get(53976)?.title).toBeNull();
    // 1, 2, and 3 pipes in Asian Art -> final English segment.
    expect(byId.get(53511)?.title).toBe('Obi with Large Floral Roundels and Stream');
    expect(byId.get(70993)?.title).toBe('Civil-Official Hyungbae (Rank Badge)');
    expect(byId.get(853197)?.title).toBe('Pine, Bamboo, Grape, and Squirrel');
    expect(byId.get(853197)?.artistSuffix).toBe('Artist, probably Korean');
    // Trailing whitespace on final Asian Art segment trimmed.
    expect(byId.get(36116)?.title).toBe('Ōtsu-e of a Falcon Perched on a Pine Tree');
    // Blank final segment after "|" falls back to the full cleaned title.
    expect(byId.get(990010)?.title).toBe('Original Script Title|   ');
    // Non-Asian-Art departments preserve "|" verbatim.
    expect(byId.get(855368)?.title).toBe('Fall of Man | Crucifixion');
    expect(byId.get(906176)?.title).toBe(
      'Kindheit und Jugend /|c11 Illustrationen nach Originalzeichnungen von Frans Masereel',
    );
  });

  it('upgrades a real v1 SQLite mirror to v2 cleanly, drops stale v1 rows, and forces refresh() to re-ingest on unchanged LFS oid (#80, #81)', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'v1-upgrade.sqlite');
    const csvBytes = encodeCsvLines(REAL_ISSUE_80_81_CSV_LINES);
    const { oid } = makeLfsPointer(csvBytes);
    const sameCheckpoint = `2026-12-28T13:05:52Z|${oid}`;

    // Build a genuine v1 SQLite database (11 columns, schema_version = 1, ready = true, same LFS oid).
    const v1Store = sqliteMirrorStore({
      path: mirrorPath,
      table: 'met_objects',
      primaryKey: 'object_id',
      columns: {
        object_id: 'INTEGER',
        title: 'TEXT',
        object_name: 'TEXT',
        artist_prefix: 'TEXT',
        artist_display_name: 'TEXT',
        object_date: 'TEXT',
        accession_number: 'TEXT',
        credit_line: 'TEXT',
        gallery_number: 'TEXT',
        is_public_domain: 'INTEGER',
        snapshot_oid: 'TEXT',
      },
      indexes: [{ columns: ['snapshot_oid'] }],
      version: 1,
      migrations: [
        {
          version: 1,
          up(handle) {
            handle.exec(`CREATE TABLE IF NOT EXISTS met_objects_stage (
              object_id INTEGER PRIMARY KEY,
              title TEXT,
              object_name TEXT,
              artist_prefix TEXT,
              artist_display_name TEXT,
              object_date TEXT,
              accession_number TEXT,
              credit_line TEXT,
              gallery_number TEXT,
              is_public_domain INTEGER,
              snapshot_oid TEXT
            )`);
          },
        },
      ],
    });
    const v1Mirror = defineMirror({
      name: 'met-openaccess-csv',
      store: v1Store,
      async *sync() {
        yield {
          records: [
            {
              object_id: 650142,
              title: 'Allegory of the Course of Human Life (Choosing Virtue)',
              object_name: 'Drawing',
              artist_prefix: '',
              artist_display_name: 'Paolo Veronese (Paolo Caliari)',
              object_date: '1570 or before',
              accession_number: '2014.762',
              credit_line: 'Acquisitions Fund, 2014',
              gallery_number: '',
              is_public_domain: 1,
              snapshot_oid: oid,
            },
            {
              object_id: 70993,
              title: '흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge)',
              object_name: 'Rank badge',
              artist_prefix: '',
              artist_display_name: '',
              object_date: 'late 19th century',
              accession_number: '53.60.14',
              credit_line: 'Seymour Fund, 1953',
              gallery_number: '',
              is_public_domain: 1,
              snapshot_oid: oid,
            },
          ],
          checkpoint: sameCheckpoint,
        };
      },
    });
    await v1Mirror.runSync({ mode: 'init' });
    expect((await v1Mirror.status()).ready).toBe(true);
    await v1Mirror.close();

    // Open with v2 MetMirrorService: must upgrade cleanly, serve no stale v1 rows, and report not ready.
    const mockCtx = createMockContext();
    const warnSpy = vi.fn();
    const ctx = { log: { ...mockCtx.log, warning: warnSpy }, signal: mockCtx.signal };
    const stub = createUpstreamStub({ commitIsoUtc: '2026-12-28T13:05:52Z', csvBytes });
    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
    );

    expect(await service.lookupRows([650142, 70993], ctx)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();

    const upgradedStatus = await service.status();
    expect(upgradedStatus.ready).toBe(false);
    expect(upgradedStatus.status).toBe('pending');
    expect(upgradedStatus.total).toBeUndefined();
    expect(upgradedStatus.checkpoint).toBeUndefined();
    expect(upgradedStatus.rowsAsOf).toBeUndefined();

    const db = await service.raw();
    const rowCount = db.prepare('SELECT COUNT(*) AS n FROM met_objects').get() as { n: number };
    expect(rowCount.n).toBe(0);
    const versionRow = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as {
      v: number;
    };
    expect(versionRow.v).toBe(2);
    const liveCols = new Set(
      (db.prepare('PRAGMA table_info(met_objects)').all() as { name: string }[]).map((c) => c.name),
    );
    expect(liveCols.has('artist_role')).toBe(true);
    expect(liveCols.has('artist_suffix')).toBe(true);
    const stageCols = new Set(
      (db.prepare('PRAGMA table_info(met_objects_stage)').all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    expect(stageCols.has('artist_role')).toBe(true);
    expect(stageCols.has('artist_suffix')).toBe(true);

    // mirror:verify reports ok: false, ready: false on the upgraded pending store.
    const verifyPending = await runVerifyCli(mirrorPath);
    expect(verifyPending.exitCode).toBe(1);
    expect(verifyPending.payload).toMatchObject({
      ok: false,
      exists: true,
      ready: false,
      total: 0,
      rowsAsOf: null,
    });

    // refresh() re-ingests even though the upstream LFS oid is identical to v1's stored oid.
    const refresh1 = await service.refresh();
    expect(refresh1.recordsApplied).toBe(20);
    expect(refresh1.total).toBe(20);
    expect(stub.counts.csv).toBe(1);

    const postRefresh = await service.lookupRows([650142, 70993], ctx);
    expect(postRefresh?.rowsAsOf).toBe('2026-12-28');
    expect(postRefresh?.rows[0]).toMatchObject({
      objectID: 650142,
      artistRole: 'Artist',
      artistDisplayName: 'Jan van der Straet, called Stradanus',
    });
    expect(postRefresh?.rows[1]).toMatchObject({
      objectID: 70993,
      title: 'Civil-Official Hyungbae (Rank Badge)',
    });

    // Subsequent refresh() with the same LFS oid skips download cleanly.
    const refresh2 = await service.refresh();
    expect(refresh2.pagesFetched).toBe(0);
    expect(stub.counts.csv).toBe(1);
  }, 15_000);

  it('keeps an active handle open for concurrent lookupRows(), status(), and refresh() during an in-flight init() (#79)', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'concurrent-init.sqlite');
    const firstChunkDelivered = Promise.withResolvers<void>();
    const releaseCsv = Promise.withResolvers<void>();
    const pointer = makeLfsPointer(REPRO_SAMPLE_BYTES).pointer;
    const atomXml = makeAtomXml('2026-12-28T13:05:52Z');

    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.hostname === 'raw.example.test') {
        return new Response(pointer, { status: 200 });
      }
      if (url.hostname === 'github.example.test') {
        return new Response(atomXml, { status: 200 });
      }
      if (url.hostname === 'media.example.test') {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(REPRO_SAMPLE_BYTES.subarray(0, 1_500));
              firstChunkDelivered.resolve();
              return;
            }
            await releaseCsv.promise;
            controller.enqueue(REPRO_SAMPLE_BYTES.subarray(1_500));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      throw new Error(`Unexpected test fetch: ${url.href}`);
    };

    const service = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl, pageSize: 2 }),
    );
    const mockCtx = createMockContext();
    const warnSpy = vi.fn();
    const ctx = { log: { ...mockCtx.log, warning: warnSpy }, signal: mockCtx.signal };

    const initPromise = service.init();
    try {
      await firstChunkDelivered.promise;

      // While init() holds the SQLite handle mid-stream, concurrent calls must not
      // close and reset it out from under the active sync.
      expect(await service.lookupRows([1], ctx)).toBeUndefined();
      const midStatus = await service.status();
      expect(midStatus.ready).toBe(false);
      expect(midStatus.status).toBe('in_progress');
      await expect(service.refresh()).rejects.toMatchObject({
        data: { reason: 'sync_locked' },
      });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      releaseCsv.resolve();
    }

    const initRes = await initPromise;
    expect(initRes.recordsApplied).toBe(11);
    expect(initRes.total).toBe(11);

    // Concurrent reads on a fresh instance pointing at the ready mirror must share
    // the handle without resetting it mid-open.
    const freshReader = trackService(new MetMirrorService({ mirrorPath }));
    const [status, integrity, lookup] = await Promise.all([
      freshReader.status(),
      freshReader.integrityCheck(),
      freshReader.lookupRows([1], ctx),
    ]);
    expect(status.ready).toBe(true);
    expect(integrity.ok).toBe(true);
    expect(lookup?.rows[0]?.objectID).toBe(1);
    expect(warnSpy).not.toHaveBeenCalled();
  }, 15_000);

  it('routes full mirror path and OS/store errors only to the server logger while keeping ctx.log.warning path-free (#84)', async () => {
    const dir = createTempDir();
    const { ctx, warning: clientWarnSpy } = createWarnContext();
    const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

    const assertSanitizedClientWarning = (
      call: unknown[],
      forbiddenSubstrings: readonly string[],
      expectedCode?: string,
    ) => {
      const [message, data] = call as [string, Record<string, unknown> | undefined];
      expect(typeof message).toBe('string');
      expect(message.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(call);
      for (const forbidden of forbiddenSubstrings) {
        expect(serialized).not.toContain(forbidden);
      }
      if (data !== undefined) {
        expect(data).not.toHaveProperty('error');
        expect(data).not.toHaveProperty('cause');
        expect(data).not.toHaveProperty('mirrorPath');
        expect(data).not.toHaveProperty('walPath');
        if (data.code !== undefined) {
          expect(typeof data.code).toBe('string');
          expect(data.code).toMatch(SAFE_CODE_RE);
        }
      }
      if (expectedCode !== undefined) {
        expect(data).toEqual({ code: expectedCode });
      }
    };

    // 1. Clean ENOENT stays completely silent on both loggers.
    const missingLog = createServerLogger();
    const missingSvc = trackService(
      new MetMirrorService({ mirrorPath: join(dir, 'absent-84.sqlite'), logger: missingLog }),
    );
    expect(await missingSvc.lookupRows([1], ctx)).toBeUndefined();
    expect(clientWarnSpy).not.toHaveBeenCalled();
    expect(missingLog.warning).not.toHaveBeenCalled();

    // 2. ENOTDIR: mirrorPath nested under a regular file.
    const regularFile = join(dir, 'not-a-dir-84');
    writeFileSync(regularFile, 'plain file', 'utf8');
    const enotdirPath = join(regularFile, 'secret-enotdir.sqlite');
    const enotdirLog = createServerLogger();
    const enotdirSvc = trackService(
      new MetMirrorService({ mirrorPath: enotdirPath, logger: enotdirLog }),
    );
    expect(await enotdirSvc.lookupRows([1], ctx)).toBeUndefined();
    expect(clientWarnSpy).toHaveBeenCalledTimes(1);
    assertSanitizedClientWarning(
      clientWarnSpy.mock.calls[0]!,
      [dir, enotdirPath, basename(enotdirPath), 'not a directory'],
      'ENOTDIR',
    );
    expect(enotdirLog.warning).toHaveBeenCalledTimes(1);
    expect(enotdirLog.warning.mock.calls[0]?.[1]).toMatchObject({
      mirrorPath: enotdirPath,
      code: 'ENOTDIR',
    });
    expect(String(enotdirLog.warning.mock.calls[0]?.[1]?.error ?? '')).toMatch(
      /ENOTDIR|not a directory/i,
    );

    // 3. Corrupt store file: openSqliteHandle wraps cause; client omits basename and error.
    clientWarnSpy.mockClear();
    const corruptPath = join(dir, 'secret-corrupt-store.sqlite');
    writeFileSync(corruptPath, 'definitely not a sqlite database header');
    const corruptLog = createServerLogger();
    const corruptSvc = trackService(
      new MetMirrorService({ mirrorPath: corruptPath, logger: corruptLog }),
    );
    expect(await corruptSvc.lookupRows([1], ctx)).toBeUndefined();
    expect(clientWarnSpy).toHaveBeenCalledTimes(1);
    assertSanitizedClientWarning(clientWarnSpy.mock.calls[0]!, [
      dir,
      corruptPath,
      basename(corruptPath),
      'Failed to open mirror store',
      'file is not a database',
    ]);
    expect(corruptLog.warning).toHaveBeenCalledTimes(1);
    expect(corruptLog.warning.mock.calls[0]?.[1]).toMatchObject({
      mirrorPath: corruptPath,
    });
    expect(String(corruptLog.warning.mock.calls[0]?.[1]?.error ?? '')).toContain(
      basename(corruptPath),
    );
    expect(String(corruptLog.warning.mock.calls[0]?.[1]?.cause ?? '').length).toBeGreaterThan(0);

    // 4. Post-open SQLite error (dropped met_objects table): raw SQLite error stays server-only.
    clientWarnSpy.mockClear();
    const postOpenPath = join(dir, 'secret-post-open.sqlite');
    const stub = createUpstreamStub({
      commitIsoUtc: '2026-12-21T13:06:00Z',
      csvBytes: REPRO_SAMPLE_BYTES,
    });
    const postOpenLog = createServerLogger();
    const postOpenSvc = trackService(
      new MetMirrorService({
        mirrorPath: postOpenPath,
        urls: TEST_URLS,
        fetchImpl: stub.fetchImpl,
        logger: postOpenLog,
      }),
    );
    await postOpenSvc.init();
    expect((await postOpenSvc.lookupRows([1], ctx))?.rows).toHaveLength(1);
    const db = await postOpenSvc.raw();
    db.exec('DROP TABLE met_objects');
    expect(await postOpenSvc.lookupRows([1], ctx)).toBeUndefined();
    expect(clientWarnSpy).toHaveBeenCalledTimes(1);
    assertSanitizedClientWarning(clientWarnSpy.mock.calls[0]!, [
      dir,
      postOpenPath,
      basename(postOpenPath),
      'no such table',
      'met_objects',
    ]);
    expect(postOpenLog.warning).toHaveBeenCalledTimes(1);
    expect(postOpenLog.warning.mock.calls[0]?.[1]).toMatchObject({
      mirrorPath: postOpenPath,
    });
    expect(String(postOpenLog.warning.mock.calls[0]?.[1]?.error ?? '')).toMatch(/no such table/i);

    // 5. EACCES (new service AND transient EACCES on already-open mirror recovering cleanly).
    if (process.getuid?.() !== 0) {
      const lockedDir = mkdtempSync(join(dir, 'locked-84-'));
      const lockedPath = join(lockedDir, 'secret-locked.sqlite');
      const eaccesStub = createUpstreamStub({
        commitIsoUtc: '2026-12-21T13:06:00Z',
        csvBytes: REPRO_SAMPLE_BYTES,
      });
      const eaccesLog = createServerLogger();
      const eaccesSvc = trackService(
        new MetMirrorService({
          mirrorPath: lockedPath,
          urls: TEST_URLS,
          fetchImpl: eaccesStub.fetchImpl,
          logger: eaccesLog,
        }),
      );
      await eaccesSvc.init();
      /**
       * Keep an uncheckpointed write in -wal on the same inode to prove transient EACCES
       * recovery does not falsely trigger stale-WAL refusal on the same file.
       */
      await writeUncheckpointedWal(lockedPath, 'Transient EACCES Row');

      chmodSync(lockedDir, 0o000);
      try {
        clientWarnSpy.mockClear();
        eaccesLog.warning.mockClear();
        expect(await eaccesSvc.lookupRows([1], ctx)).toBeUndefined();
        expect(clientWarnSpy).toHaveBeenCalledTimes(1);
        assertSanitizedClientWarning(
          clientWarnSpy.mock.calls[0]!,
          [dir, lockedDir, lockedPath, basename(lockedPath), 'permission denied'],
          'EACCES',
        );
        expect(eaccesLog.warning).toHaveBeenCalledTimes(1);
        expect(eaccesLog.warning.mock.calls[0]?.[1]).toMatchObject({
          mirrorPath: lockedPath,
          code: 'EACCES',
        });
        expect(String(eaccesLog.warning.mock.calls[0]?.[1]?.error ?? '')).toMatch(
          /EACCES|permission denied/i,
        );
      } finally {
        chmodSync(lockedDir, 0o755);
      }

      // After permissions are restored on the SAME inode, lookupRows recovers without false block.
      clientWarnSpy.mockClear();
      const recovered = await eaccesSvc.lookupRows([1], ctx);
      expect(recovered?.rows[0]?.title).toBe('Transient EACCES Row');
      expect(clientWarnSpy).not.toHaveBeenCalled();
    }
  }, 15_000);

  it('truncates -wal after init() and refresh() so idle rename() serves replacement cleanly, and logs without failing when checkpoint is busy (#83)', async () => {
    const dir = createTempDir();
    const mirrorPath = join(dir, 'checkpoint-live.sqlite');
    const replacementPath = join(dir, 'checkpoint-rep.sqlite');
    const walPath = `${mirrorPath}-wal`;

    const snap1Bytes = REPRO_SAMPLE_BYTES; // 11 rows
    const snap2Bytes = encodeCsvLines([
      REPRO_SAMPLE_LINES[0],
      ...REPRO_SAMPLE_LINES.slice(1).map((line) =>
        line.replace('One-dollar Liberty Head Coin', 'Refreshed Coin 2026-12-25'),
      ),
    ]);
    const snapRepBytes = encodeCsvLines(REPRO_SAMPLE_LINES.slice(0, 2)); // 1 row

    const stub1 = createUpstreamStub({
      commitIsoUtc: '2026-12-20T13:00:00Z',
      csvBytes: snap1Bytes,
    });
    const seeder = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub1.fetchImpl }),
    );
    await seeder.init();
    expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(0);
    await seeder.close();

    // Seed replacement file (1 row, 2026-12-28).
    await seedMirror(replacementPath, '2026-12-28T13:00:00Z', snapRepBytes);

    // Reader P1 holds mirrorPath open idle.
    const { ctx, warning: warnSpy } = createWarnContext();
    const p1 = trackService(new MetMirrorService({ mirrorPath }));
    expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');

    // Writer P2 runs refresh() with new snapshot while P1 is idle -> TRUNCATE empties -wal to 0 B.
    const stub2 = createUpstreamStub({
      commitIsoUtc: '2026-12-25T13:00:00Z',
      csvBytes: snap2Bytes,
    });
    const p2 = trackService(
      new MetMirrorService({ mirrorPath, urls: TEST_URLS, fetchImpl: stub2.fetchImpl }),
    );
    await p2.refresh();
    expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(0);

    // No-op refresh() (same LFS oid, 0 pages) also truncates its sync-state WAL frames to 0 B.
    const noopRes = await p2.refresh();
    expect(noopRes.pagesFetched).toBe(0);
    expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(0);
    await p2.close();

    // Replace mirrorPath WITHOUT removing -wal/-shm -> P1 serves replacement cleanly!
    renameSync(replacementPath, mirrorPath);
    const afterSwap = await p1.lookupRows([1, 2020], ctx);
    expect(afterSwap?.rowsAsOf).toBe('2026-12-28');
    expect(afterSwap?.rows.map((r) => r.objectID)).toEqual([1]);
    expect((await p1.status()).total).toBe(1);
    expect((await p1.integrityCheck()).ok).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();

    // When another connection holds an active read transaction, TRUNCATE reports busy !== 0,
    // logs via server-only logger, and NEVER fails the completed refresh().
    const busyPath = join(dir, 'checkpoint-busy.sqlite');
    const busyStub = createUpstreamStub({
      commitIsoUtc: '2026-12-20T13:00:00Z',
      csvBytes: snap1Bytes,
    });
    const busyLog = createServerLogger();
    const busyWriter = trackService(
      new MetMirrorService({
        mirrorPath: busyPath,
        urls: TEST_URLS,
        fetchImpl: busyStub.fetchImpl,
        logger: busyLog,
      }),
    );
    await busyWriter.init();

    // Lower busy_timeout on writer handle so the busy checkpoint finishes in ~50ms rather than 5s.
    const writerDb = await busyWriter.raw();
    writerDb.exec('PRAGMA busy_timeout = 50');

    // Hold an open read transaction on a second handle to pin WAL frames during refresh().
    const pinnedReader = trackService(new MetMirrorService({ mirrorPath: busyPath }));
    const readerDb = await pinnedReader.raw();
    readerDb.exec('BEGIN DEFERRED');
    readerDb.prepare('SELECT COUNT(*) AS n FROM met_objects').get();
    try {
      busyStub.state.commitIsoUtc = '2026-12-25T13:00:00Z';
      busyStub.state.csvBytes = snap2Bytes;
      busyLog.warning.mockClear();
      const busyRes = await busyWriter.refresh();
      expect(busyRes.recordsApplied).toBe(11);
      expect(statSync(`${busyPath}-wal`).size).toBeGreaterThan(0);
      expect(busyLog.warning).toHaveBeenCalled();
      expect(
        busyLog.warning.mock.calls.some(
          ([, meta]) =>
            typeof meta === 'object' &&
            meta !== null &&
            (meta as Record<string, unknown>).busy === 1,
        ),
      ).toBe(true);
      // Aborted refresh() skips checkpointing and preserves the caller abort without checkpoint warnings.
      const aborted = new AbortController();
      aborted.abort(new Error('abort before checkpoint'));
      busyLog.warning.mockClear();
      await expect(busyWriter.refresh(aborted.signal)).rejects.toThrow(/abort before checkpoint/);
      expect(busyLog.warning).not.toHaveBeenCalled();
    } finally {
      readerDb.exec('ROLLBACK');
    }
  }, 20_000);

  it('refuses to reopen a replaced mirror while the prior -wal inode holds data across all 6 methods, keeps replacement bytes identical, and recovers on remove, truncate, or new -wal inode (#83)', async () => {
    const dir = createTempDir();
    const snap1Bytes = REPRO_SAMPLE_BYTES; // 11 rows
    const snapRepBytes = encodeCsvLines(REPRO_SAMPLE_LINES.slice(0, 2)); // 1 row

    const recoveryModes = ['remove', 'truncate', 'replace-wal-inode'] as const;
    for (const mode of recoveryModes) {
      const mirrorPath = join(dir, `stale-${mode}.sqlite`);
      const replacementPath = join(dir, `stale-${mode}-rep.sqlite`);
      const walPath = `${mirrorPath}-wal`;
      const shmPath = `${mirrorPath}-shm`;

      await seedMirror(mirrorPath, '2026-12-20T13:00:00Z', snap1Bytes);
      await seedMirror(replacementPath, '2026-12-28T13:00:00Z', snapRepBytes);
      const repHashBefore = sha256File(replacementPath);

      const serverLog = createServerLogger();
      const { ctx, warning: clientWarnSpy } = createWarnContext();
      const stub = createUpstreamStub({
        commitIsoUtc: '2026-12-28T13:00:00Z',
        csvBytes: snapRepBytes,
      });
      const p1 = trackService(
        new MetMirrorService({
          mirrorPath,
          urls: TEST_URLS,
          fetchImpl: stub.fetchImpl,
          logger: serverLog,
        }),
      );
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');
      const priorWalIno = statSync(walPath).ino;

      await writeUncheckpointedWal(mirrorPath);
      expect(statSync(walPath).ino).toBe(priorWalIno);

      renameSync(replacementPath, mirrorPath);

      // 1. lookupRows() returns undefined and logs sanitized client warning + full server warning.
      expect(await p1.lookupRows([1, 2020], ctx)).toBeUndefined();
      expect(clientWarnSpy).toHaveBeenCalledTimes(1);
      const serializedClientWarn = JSON.stringify(clientWarnSpy.mock.calls[0]);
      expect(serializedClientWarn).not.toContain(dir);
      expect(serializedClientWarn).not.toContain(basename(mirrorPath));
      expect(serverLog.warning).toHaveBeenCalled();

      // 2. All 5 other methods throw basename-only error (never directory path) without opening replacement.
      const throwers: readonly (() => Promise<unknown>)[] = [
        () => p1.status(),
        () => p1.integrityCheck(),
        () => p1.raw(),
        () => p1.init(),
        () => p1.refresh(),
      ];
      for (const invoke of throwers) {
        let caught: unknown;
        try {
          await invoke();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        const msg = (caught as Error).message;
        expect(msg).toContain(basename(mirrorPath));
        expect(msg).not.toContain(dir);
      }

      // 3. Concurrent calls while blocked all refuse cleanly.
      const [cLookup, cStatus] = await Promise.allSettled([p1.lookupRows([1], ctx), p1.status()]);
      expect(cLookup).toEqual({ status: 'fulfilled', value: undefined });
      expect(cStatus.status).toBe('rejected');

      // 4. Replacement file stayed 100% byte-identical (zero corruption).
      expect(sha256File(mirrorPath)).toBe(repHashBefore);

      // 5. Recover via each of the three supported paths.
      if (mode === 'remove') {
        rmSync(walPath, { force: true });
        rmSync(shmPath, { force: true });
      } else if (mode === 'truncate') {
        truncateSync(walPath, 0);
        expect(statSync(walPath).ino).toBe(priorWalIno);
        expect(statSync(walPath).size).toBe(0);
      } else {
        // New -wal inode (simulating a replacement that brings its own -wal or another process recreating it).
        const freshWal = join(dir, `fresh-${mode}.wal`);
        writeFileSync(freshWal, Buffer.alloc(0));
        rmSync(shmPath, { force: true });
        renameSync(freshWal, walPath);
        expect(statSync(walPath).ino).not.toBe(priorWalIno);
      }

      clientWarnSpy.mockClear();
      const recovered = await p1.lookupRows([1, 2020], ctx);
      expect(recovered?.rowsAsOf).toBe('2026-12-28');
      expect(recovered?.rows.map((r) => r.objectID)).toEqual([1]);
      expect((await p1.status()).total).toBe(1);
      expect((await p1.integrityCheck()).ok).toBe(true);
      expect(clientWarnSpy).not.toHaveBeenCalled();
    }
  }, 20_000);

  it('guards unlink with leftover -wal and non-ENOENT wal stat errors, while allowing concurrent same-inode WAL and new-wal-inode replacements (#83)', async () => {
    const dir = createTempDir();
    const snap1Bytes = REPRO_SAMPLE_BYTES; // 11 rows
    const snapRepBytes = encodeCsvLines(REPRO_SAMPLE_LINES.slice(0, 2)); // 1 row

    // 1. Unlink mirrorPath while prior -wal holds data: refuse init()/lookupRows() and never create DB under stale -wal.
    {
      const p = join(dir, 'unlink-stale.sqlite');
      await seedMirror(p, '2026-12-20T13:00:00Z', snap1Bytes);
      const { ctx, warning: clientWarnSpy } = createWarnContext();
      const stub = createUpstreamStub({
        commitIsoUtc: '2026-12-28T13:00:00Z',
        csvBytes: snapRepBytes,
      });
      const p1 = trackService(
        new MetMirrorService({ mirrorPath: p, urls: TEST_URLS, fetchImpl: stub.fetchImpl }),
      );
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');
      await writeUncheckpointedWal(p, 'Unlinked Stale Frame');

      rmSync(p, { force: true }); // unlink main file only, leaving non-empty -wal!
      expect(await p1.lookupRows([1], ctx)).toBeUndefined();
      expect(clientWarnSpy).toHaveBeenCalledTimes(1);
      expect(existsSync(p)).toBe(false);

      await expect(p1.init()).rejects.toThrow(new RegExp(basename(p)));
      expect(existsSync(p)).toBe(false);

      // Remove stale -wal/-shm -> init() recovers cleanly.
      rmSync(`${p}-wal`, { force: true });
      rmSync(`${p}-shm`, { force: true });
      const res = await p1.init();
      expect(res.total).toBe(1);
      expect((await p1.integrityCheck()).ok).toBe(true);
    }

    // 2. Non-ENOENT statSync(walPath) error (ENOTDIR via symlink into regular file) fails closed.
    {
      const p = join(dir, 'wal-enotdir.sqlite');
      const rep = join(dir, 'wal-enotdir-rep.sqlite');
      const regularFile = join(dir, 'wal-blocker-file');
      writeFileSync(regularFile, 'not a dir', 'utf8');
      await seedMirror(p, '2026-12-20T13:00:00Z', snap1Bytes);
      await seedMirror(rep, '2026-12-28T13:00:00Z', snapRepBytes);
      const repHash = sha256File(rep);

      const { ctx, warning: clientWarnSpy } = createWarnContext();
      const serverLog = createServerLogger();
      const p1 = trackService(new MetMirrorService({ mirrorPath: p, logger: serverLog }));
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');

      renameSync(rep, p);
      rmSync(`${p}-wal`, { force: true });
      symlinkSync(join(regularFile, 'child-wal'), `${p}-wal`);

      expect(await p1.lookupRows([1], ctx)).toBeUndefined();
      expect(clientWarnSpy).toHaveBeenCalledTimes(1);
      expect(clientWarnSpy.mock.calls[0]?.[1]).toEqual({ code: 'ENOTDIR' });
      expect(JSON.stringify(clientWarnSpy.mock.calls[0])).not.toContain(dir);
      expect(JSON.stringify(clientWarnSpy.mock.calls[0])).not.toContain(basename(p));

      let statusErr: unknown;
      try {
        await p1.status();
      } catch (err) {
        statusErr = err;
      }
      expect(statusErr).toBeInstanceOf(Error);
      expect((statusErr as Error).message).toContain(basename(p));
      expect((statusErr as Error).message).not.toContain(dir);
      expect(sha256File(p)).toBe(repHash);

      // Removing the bad symlink allows recovery.
      rmSync(`${p}-wal`, { force: true });
      expect((await p1.status()).total).toBe(1);
      expect((await p1.integrityCheck()).ok).toBe(true);
    }

    // 2b. Transient EACCES while blockedStaleWal is already set keeps the stale-WAL block intact.
    if (process.getuid?.() !== 0) {
      const lockedDir = mkdtempSync(join(dir, 'wal-eacces-'));
      const p = join(lockedDir, 'stale-eacces.sqlite');
      const rep = join(dir, 'stale-eacces-rep.sqlite');
      await seedMirror(p, '2026-12-20T13:00:00Z', snap1Bytes);
      await seedMirror(rep, '2026-12-28T13:00:00Z', snapRepBytes);
      const repHash = sha256File(rep);

      const { ctx } = createWarnContext();
      const p1 = trackService(new MetMirrorService({ mirrorPath: p }));
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');
      await writeUncheckpointedWal(p, 'Stale Under EACCES');
      renameSync(rep, p);
      expect(await p1.lookupRows([1], ctx)).toBeUndefined();

      chmodSync(lockedDir, 0o000);
      try {
        await expect(p1.status()).rejects.toThrow(new RegExp(basename(p)));
      } finally {
        chmodSync(lockedDir, 0o755);
      }

      // After chmod 755, the same stale non-empty -wal is still present so p1 must still refuse.
      await expect(p1.status()).rejects.toThrow(new RegExp(basename(p)));
      expect(sha256File(p)).toBe(repHash);

      rmSync(`${p}-wal`, { force: true });
      rmSync(`${p}-shm`, { force: true });
      expect((await p1.status()).total).toBe(1);
      expect((await p1.integrityCheck()).ok).toBe(true);
    }

    // 3. Normal concurrent WAL writes on the SAME inode (non-empty -wal) are NEVER rejected.
    {
      const p = join(dir, 'same-inode-wal.sqlite');
      await seedMirror(p, '2026-12-20T13:00:00Z', snap1Bytes);
      const { ctx, warning: warnSpy } = createWarnContext();
      const p1 = trackService(new MetMirrorService({ mirrorPath: p }));
      expect((await p1.lookupRows([1], ctx))?.rows[0]?.title).toBe('One-dollar Liberty Head Coin');

      await writeUncheckpointedWal(p, 'Concurrent Same-Inode Update');
      const after = await p1.lookupRows([1], ctx);
      expect(after?.rows[0]?.title).toBe('Concurrent Same-Inode Update');
      expect((await p1.status()).total).toBe(11);
      expect((await p1.integrityCheck()).ok).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    }

    // 4. Replacing mirrorPath WITH its own matching non-empty -wal (new main + new -wal inode) opens cleanly.
    {
      const src = join(dir, 'matched-src.sqlite');
      const live = join(dir, 'matched-live.sqlite');
      await seedMirror(src, '2026-12-25T13:00:00Z', snap1Bytes);
      await seedMirror(live, '2026-12-20T13:00:00Z', snapRepBytes);

      const { ctx, warning: warnSpy } = createWarnContext();

      // Hold src open while writing an uncheckpointed update so src-wal is non-empty and matches src.
      const srcHolder = trackService(new MetMirrorService({ mirrorPath: src }));
      expect((await srcHolder.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-25');
      await writeUncheckpointedWal(src, 'Matched Replacement WAL Row');

      const p1 = trackService(new MetMirrorService({ mirrorPath: live }));
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');

      const tmpMain = join(dir, 'matched-tmp.sqlite');
      const tmpWal = join(dir, 'matched-tmp.sqlite-wal');
      copyFileSync(src, tmpMain);
      copyFileSync(`${src}-wal`, tmpWal);
      rmSync(`${live}-shm`, { force: true });
      renameSync(tmpWal, `${live}-wal`);
      renameSync(tmpMain, live);

      const swapped = await p1.lookupRows([1], ctx);
      expect(swapped?.rowsAsOf).toBe('2026-12-25');
      expect(swapped?.rows[0]?.title).toBe('Matched Replacement WAL Row');
      expect((await p1.integrityCheck()).ok).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    }

    // 4b. Clean replacement (rm -wal/-shm && rename) followed by another connection creating
    // a brand-new non-empty -wal for the replacement opens cleanly in p1 with zero false refusal.
    {
      const live = join(dir, 'clean-swap-new-wal.sqlite');
      const rep = join(dir, 'clean-swap-new-wal-rep.sqlite');
      await seedMirror(live, '2026-12-20T13:00:00Z', snap1Bytes);
      await seedMirror(rep, '2026-12-28T13:00:00Z', snapRepBytes);

      const { ctx, warning: warnSpy } = createWarnContext();
      const p1 = trackService(new MetMirrorService({ mirrorPath: live }));
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');

      rmSync(`${live}-wal`, { force: true });
      rmSync(`${live}-shm`, { force: true });
      renameSync(rep, live);

      // Another connection opens the replacement and leaves a new non-empty -wal inode.
      const p3 = trackService(new MetMirrorService({ mirrorPath: live }));
      expect((await p3.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-28');
      await writeUncheckpointedWal(live, 'Post-Swap New WAL Row');

      const got = await p1.lookupRows([1], ctx);
      expect(got?.rowsAsOf).toBe('2026-12-28');
      expect(got?.rows[0]?.title).toBe('Post-Swap New WAL Row');
      expect((await p1.integrityCheck()).ok).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    }

    // 5. Concurrent calls racing right after renameSync() with stale -wal all refuse without corrupting B.
    {
      const p = join(dir, 'race-stale.sqlite');
      const rep = join(dir, 'race-stale-rep.sqlite');
      await seedMirror(p, '2026-12-20T13:00:00Z', snap1Bytes);
      await seedMirror(rep, '2026-12-28T13:00:00Z', snapRepBytes);
      const repHash = sha256File(rep);

      const mockCtx = createMockContext();
      const p1 = trackService(new MetMirrorService({ mirrorPath: p }));
      expect((await p1.lookupRows([1], mockCtx))?.rowsAsOf).toBe('2026-12-20');
      await writeUncheckpointedWal(p, 'Racing Stale Frame');

      renameSync(rep, p);

      const [rLookup, rStatus, rIntegrity] = await Promise.allSettled([
        p1.lookupRows([1], mockCtx),
        p1.status(),
        p1.integrityCheck(),
      ]);
      expect(rLookup).toEqual({ status: 'fulfilled', value: undefined });
      expect(rStatus.status).toBe('rejected');
      expect(rIntegrity.status).toBe('rejected');
      expect(sha256File(p)).toBe(repHash);
    }

    // 6. Concurrent status()/lookupRows() during an in-flight refresh() across renameSync()
    // must not overwrite openedFileId with the replacement inode while this.mirror still holds M1.
    for (const withStaleWal of [false, true]) {
      const p = join(dir, `inflight-rename-${withStaleWal ? 'stale' : 'clean'}.sqlite`);
      const rep = join(dir, `inflight-rename-${withStaleWal ? 'stale' : 'clean'}-rep.sqlite`);
      await seedMirror(p, '2026-12-20T13:00:00Z', snap1Bytes);
      await seedMirror(rep, '2026-12-28T13:00:00Z', snapRepBytes);
      const repHash = sha256File(rep);

      let releaseFetch!: () => void;
      let fetchStarted!: () => void;
      const fetchStartedPromise = new Promise<void>((resolve) => {
        fetchStarted = resolve;
      });
      const pausedFetch: typeof fetch = async (_input, init) => {
        fetchStarted();
        await new Promise<void>((resolve, reject) => {
          releaseFetch = resolve;
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
        return new Response('cancelled', { status: 503 });
      };

      const { ctx } = createWarnContext();
      const p1 = trackService(
        new MetMirrorService({ mirrorPath: p, urls: TEST_URLS, fetchImpl: pausedFetch }),
      );
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-20');

      const ac = new AbortController();
      const inflightRefresh = p1.refresh(ac.signal);
      await fetchStartedPromise;

      if (withStaleWal) {
        await writeUncheckpointedWal(p, 'Inflight Stale Frame');
      } else {
        // Clean swap removes the prior WAL/SHM sidecars beside the replacement file.
        rmSync(`${p}-wal`, { force: true });
        rmSync(`${p}-shm`, { force: true });
      }
      renameSync(rep, p);

      // Concurrent reads while activeMirrorOps > 0 must not adopt M2's inode (on macOS bun:sqlite,
      // reading an unlinked vnode can reject with disk I/O error while Node reads the open M1 fd).
      await Promise.allSettled([p1.status(), p1.lookupRows([1], ctx)]);

      ac.abort(new Error('cancel inflight refresh'));
      releaseFetch();
      await expect(inflightRefresh).rejects.toThrow();

      if (withStaleWal) {
        expect(await p1.lookupRows([1], ctx)).toBeUndefined();
        await expect(p1.status()).rejects.toThrow(new RegExp(basename(p)));
        expect(sha256File(p)).toBe(repHash);
        rmSync(`${p}-wal`, { force: true });
        rmSync(`${p}-shm`, { force: true });
      }

      const afterStatus = await p1.status();
      expect(afterStatus.rowsAsOf).toBe('2026-12-28');
      expect(afterStatus.total).toBe(1);
      expect((await p1.lookupRows([1], ctx))?.rowsAsOf).toBe('2026-12-28');
      expect((await p1.integrityCheck()).ok).toBe(true);
    }
  }, 20_000);
});
