/**
 * @fileoverview Local SQLite mirror of the Met Open Access CSV export.
 *
 * Streams `MetObjects.csv` from GitHub LFS without whole-file buffering into an
 * in-DB staging table (`met_objects_stage`), verifies row count, byte length,
 * and SHA-256 before committing verified pages to `met_objects`, tracks export
 * freshness via GitHub's Atom commit feed (falling back to the Commits API,
 * never `media.githubusercontent.com`'s request-time `Last-Modified`), skips
 * unchanged LFS `oid`s on refresh, removes deleted IDs via index-backed
 * snapshot tombstones inside the fenced sync lease, checkpoints the WAL on
 * completed syncs, serves fail-soft ID lookups without creating or mutating
 * empty database files on read (reopening automatically across safe `rename()`
 * replacements and unlinks while refusing to reopen under a stale non-empty
 * `-wal` sidecar, and keeping client-visible warnings free of filesystem paths
 * and raw OS/SQLite errors), and schedules HTTP refreshes in a compiled child
 * worker torn down cleanly on shutdown.
 *
 * @module services/met/met-mirror-service
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, type Stats, statSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { databaseError, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  defineMirror,
  type Mirror,
  type MirrorLogger,
  type MirrorRow,
  type MirrorStatus,
  type SqliteHandle,
  type SyncPage,
  type SyncProgress,
  type SyncResult,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import { logger, requestContextService, schedulerService } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { decodeHtmlEntities, stripItalicTags } from '@/utils/html-entities.js';
import { parseCsvStream } from './csv-stream.js';

/** Default upstream endpoints for the Met Open Access CSV export. */
export const DEFAULT_MET_MIRROR_URLS = {
  lfsPointerUrl: 'https://raw.githubusercontent.com/metmuseum/openaccess/master/MetObjects.csv',
  csvUrl: 'https://media.githubusercontent.com/media/metmuseum/openaccess/master/MetObjects.csv',
  atomFeedUrl: 'https://github.com/metmuseum/openaccess/commits/master/MetObjects.csv.atom',
  commitsApiUrl:
    'https://api.github.com/repos/metmuseum/openaccess/commits?path=MetObjects.csv&per_page=1',
} as const;

/** Upstream URLs queried during mirror init and refresh. */
export interface MetMirrorUrls {
  atomFeedUrl: string;
  commitsApiUrl: string;
  csvUrl: string;
  lfsPointerUrl: string;
}

/** Parsed Git LFS pointer metadata for `MetObjects.csv`. */
export interface LfsPointer {
  oid: string;
  size: number;
}

/** Parsed monotonic checkpoint `<commitIsoUtc>|<oid>`. */
export interface ParsedCheckpoint {
  commitIsoUtc: string;
  oid: string;
  rowsAsOf: string;
}

/**
 * Zod schema for one normalized row returned from the local Met Open Access
 * mirror. Exported so `met_search_collections` and `met_list_objects` embed
 * the exact same shape in their output contracts.
 */
export const MetMirrorRowSchema = z.object({
  objectID: z.number().int().describe('Met object ID.'),
  title: z
    .string()
    .nullable()
    .describe(
      'Artwork title from the Met Open Access export (modified: HTML character references decoded, italic tags stripped, and Asian Art "|"-delimited alternate scripts reduced to the final English segment), or null when blank in the export.',
    ),
  objectName: z
    .string()
    .describe('Object type or form name from the Met Open Access export (e.g., "Painting").'),
  artistPrefix: z
    .string()
    .describe(
      'Qualifier for the selected contributor in export order (e.g., "Style of", "Attributed to"), or "" when unqualified.',
    ),
  artistDisplayName: z
    .string()
    .describe(
      'Display name of the first non-excluded contributor in Open Access CSV export order, or "" when unattributed. On works with multiple contributors, this can differ from the lead on met_get_object; call met_get_object to confirm the lead attribution.',
    ),
  artistSuffix: z
    .string()
    .describe(
      'Text placed after artistDisplayName for that contributor (e.g., "(?)", "(r. 1876–1909)", ", Paris"), or "" when absent.',
    ),
  artistRole: z
    .string()
    .describe(
      'Role of the selected contributor in export order (e.g., "Artist", "Maker", "Patron", "Former Attribution"), or "" when unattributed.',
    ),
  objectDate: z.string().describe('Display date string for the artwork.'),
  accessionNumber: z.string().describe('Met accession number.'),
  creditLine: z.string().describe('Acquisition credit line.'),
  GalleryNumber: z.string().describe('Gallery number where on view, or "" when not on view.'),
  isPublicDomain: z
    .boolean()
    .describe('Whether the artwork is marked public domain (CC0) in the export.'),
});

/** Normalized artwork summary row read from the local Open Access mirror. */
export type MetMirrorRow = z.infer<typeof MetMirrorRowSchema>;

/** Result of a ready-mirror lookup for a page of object IDs. */
export interface MirrorRowsLookup {
  rows: MetMirrorRow[];
  rowsAsOf: string;
}

/** Mirror status augmented with the parsed `YYYY-MM-DD` export commit date. */
export interface MetMirrorStatus extends MirrorStatus {
  rowsAsOf?: string | undefined;
}

/** Outcome of one compiled child-process refresh worker invocation. */
export interface RefreshWorkerOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/** Configuration for {@link MetMirrorService}. */
export interface MetMirrorServiceOptions {
  csvChunkTimeoutMs?: number | undefined;
  csvHeadersTimeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
  jobId?: string | undefined;
  logger?: MirrorLogger | undefined;
  metadataTimeoutMs?: number | undefined;
  mirrorPath?: string | undefined;
  pageSize?: number | undefined;
  refreshCron?: string | undefined;
  refreshWorkerArgs?: readonly string[] | undefined;
  refreshWorkerPath?: string | undefined;
  syncLeaseTtlMs?: number | undefined;
  urls?: Partial<MetMirrorUrls> | undefined;
  workerKillGraceMs?: number | undefined;
}

const MIRROR_NAME = 'met-openaccess-csv';
const MIRROR_TABLE = 'met_objects';
const STAGE_TABLE = 'met_objects_stage';
const DEFAULT_JOB_ID = 'met-mirror-refresh';
const DEFAULT_PAGE_SIZE = 5_000;
const DEFAULT_METADATA_TIMEOUT_MS = 15_000;
const DEFAULT_CSV_HEADERS_TIMEOUT_MS = 60_000;
const DEFAULT_CSV_CHUNK_TIMEOUT_MS = 60_000;
const DEFAULT_WORKER_KILL_GRACE_MS = 5_000;
const USER_AGENT = 'met-museum-mcp-server';

const STAGE_TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${STAGE_TABLE} (
  object_id INTEGER PRIMARY KEY,
  title TEXT,
  object_name TEXT,
  artist_prefix TEXT,
  artist_display_name TEXT,
  artist_suffix TEXT,
  artist_role TEXT,
  object_date TEXT,
  accession_number TEXT,
  credit_line TEXT,
  gallery_number TEXT,
  is_public_domain INTEGER,
  snapshot_oid TEXT
)`;

const STAGE_CLEAR_SQL = `DELETE FROM ${STAGE_TABLE}`;

const STAGE_UPSERT_SQL = `INSERT INTO ${STAGE_TABLE} (
  object_id, title, object_name, artist_prefix, artist_display_name,
  artist_suffix, artist_role, object_date, accession_number, credit_line,
  gallery_number, is_public_domain, snapshot_oid
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(object_id) DO UPDATE SET
  title = excluded.title,
  object_name = excluded.object_name,
  artist_prefix = excluded.artist_prefix,
  artist_display_name = excluded.artist_display_name,
  artist_suffix = excluded.artist_suffix,
  artist_role = excluded.artist_role,
  object_date = excluded.object_date,
  accession_number = excluded.accession_number,
  credit_line = excluded.credit_line,
  gallery_number = excluded.gallery_number,
  is_public_domain = excluded.is_public_domain,
  snapshot_oid = excluded.snapshot_oid`;

/**
 * Primary-key keyset scan reading verified rows from `met_objects_stage` in
 * bounded pages without `OFFSET` scans or whole-table buffering.
 */
export const STAGE_READ_PAGE_SQL = `SELECT object_id, title, object_name, artist_prefix, artist_display_name, artist_suffix, artist_role, object_date, accession_number, credit_line, gallery_number, is_public_domain, snapshot_oid FROM ${STAGE_TABLE} WHERE object_id > ? ORDER BY object_id LIMIT ?`;

/**
 * Index-backed lookup for rows absent from the current snapshot (`snapshot_oid`
 * differs from the newly ingested LFS `oid`). Three strictly disjoint range/null
 * seeks avoid SQLite's `SCAN` plan for `!=`, running as covering index `SEARCH`.
 */
export const STALE_SNAPSHOT_IDS_SQL = `SELECT object_id FROM ${MIRROR_TABLE} WHERE snapshot_oid < ? UNION ALL SELECT object_id FROM ${MIRROR_TABLE} WHERE snapshot_oid > ? UNION ALL SELECT object_id FROM ${MIRROR_TABLE} WHERE snapshot_oid IS NULL`;

const REQUIRED_CSV_COLUMNS = [
  'Object Number',
  'Is Public Domain',
  'Object ID',
  'Gallery Number',
  'Department',
  'Object Name',
  'Title',
  'Artist Role',
  'Artist Prefix',
  'Artist Display Name',
  'Artist Suffix',
  'Object Date',
  'Credit Line',
] as const;

/**
 * Non-maker roles skipped when selecting the lead attribution from
 * `|`-delimited CSV artist columns. This approximates the Met Collection API's
 * lead: the export carries no display order, so a work with several contributor
 * roles can still lead with a different one (345205).
 */
const NON_MAKER_LEAD_ROLES = new Set([
  'Former Attribution',
  'Sitter',
  'Subject',
  'Dedicatee',
  'Person in Photograph',
  'Subject of book',
  'Organization in Photograph',
]);

type RequiredCsvColumn = (typeof REQUIRED_CSV_COLUMNS)[number];

const OID_LINE_RE = /^oid\s+(sha256:[0-9a-f]{64})$/i;
const SIZE_LINE_RE = /^size\s+(\d+)$/;
const CHECKPOINT_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\|(sha256:[0-9a-f]{64})$/;
const POSITIVE_INT_RE = /^\d+$/;

const GitHubCommitsResponseSchema = z.array(
  z.object({
    commit: z.object({
      author: z.object({ date: z.string().optional() }).optional(),
      committer: z.object({ date: z.string().optional() }).optional(),
    }),
  }),
);

/**
 * Normalize an ISO 8601 timestamp string into fixed-width canonical UTC
 * (`YYYY-MM-DDTHH:mm:ssZ`) so lexicographic checkpoint comparisons are exact.
 */
function normalizeIsoUtc(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** Build the monotonic checkpoint string `<commitIsoUtc>|<oid>`. */
export function formatCheckpoint(commitIsoUtc: string, oid: string): string {
  const normalized = normalizeIsoUtc(commitIsoUtc);
  if (!normalized) {
    throw new Error(`Invalid commit timestamp for mirror checkpoint: "${commitIsoUtc}".`);
  }
  return `${normalized}|${oid.toLowerCase()}`;
}

/** Parse a stored `<commitIsoUtc>|<oid>` checkpoint, or return `undefined` if malformed. */
export function parseCheckpoint(checkpoint: string): ParsedCheckpoint | undefined {
  const match = CHECKPOINT_RE.exec(checkpoint);
  const commitIsoUtc = match?.[1];
  const oid = match?.[2];
  if (!commitIsoUtc || !oid) return undefined;
  return {
    commitIsoUtc,
    rowsAsOf: commitIsoUtc.slice(0, 10),
    oid,
  };
}

/** Parse a Git LFS pointer payload (`oid sha256:...` and `size <bytes>`). */
export function parseLfsPointer(text: string): LfsPointer {
  let oid: string | undefined;
  let size: number | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const oidMatch = OID_LINE_RE.exec(line);
    if (oidMatch?.[1]) {
      oid = oidMatch[1].toLowerCase();
      continue;
    }
    const sizeMatch = SIZE_LINE_RE.exec(line);
    if (sizeMatch?.[1]) {
      const parsed = Number(sizeMatch[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        size = parsed;
      }
    }
  }

  if (!oid || size === undefined) {
    throw new Error('Malformed Git LFS pointer: missing valid sha256 oid or positive byte size.');
  }
  return { oid, size };
}

function extractTagText(
  xml: string,
  tag: string,
  fromIndex = 0,
  endIndex = xml.length,
): string | undefined {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = xml.indexOf(open, fromIndex);
  if (start === -1 || start >= endIndex) return undefined;
  const contentStart = start + open.length;
  const end = xml.indexOf(close, contentStart);
  if (end === -1 || end > endIndex) return undefined;
  return xml.slice(contentStart, end);
}

/**
 * Extract the latest commit timestamp from GitHub's Atom feed XML, preferring
 * the first `<entry>`'s `<updated>` element and falling back to feed `<updated>`.
 */
export function parseAtomUpdated(xml: string): string | undefined {
  const entryStart = xml.indexOf('<entry');
  if (entryStart !== -1) {
    const entryEnd = xml.indexOf('</entry>', entryStart);
    const sliceEnd = entryEnd === -1 ? xml.length : entryEnd;
    const entryUpdated = extractTagText(xml, 'updated', entryStart, sliceEnd);
    if (entryUpdated !== undefined) {
      const normalized = normalizeIsoUtc(entryUpdated);
      if (normalized !== undefined) return normalized;
    }
  }
  const feedUpdated = extractTagText(xml, 'updated');
  return feedUpdated !== undefined ? normalizeIsoUtc(feedUpdated) : undefined;
}

/**
 * Normalize internal CRLF/CR breaks to LF and trim trailing newlines in linear
 * time without regex backtracking.
 */
function normalizeNewlines(value: string): string {
  const lf = value.includes('\r') ? value.replaceAll('\r\n', '\n').replaceAll('\r', '\n') : value;
  let end = lf.length;
  while (end > 0 && lf.charCodeAt(end - 1) === 10) {
    end--;
  }
  return end === lf.length ? lf : lf.slice(0, end);
}

/**
 * Clean catalog prose from the Open Access CSV: trim trailing newlines, decode
 * HTML character references once (including Latin-1 names such as `&ouml;`),
 * and strip exact `<i>`/`<em>` tokens (which arrive entity-encoded in CSV).
 */
function cleanCatalogText(raw: string): string {
  return stripItalicTags(decodeHtmlEntities(normalizeNewlines(raw)));
}

/**
 * Select the first `|`-delimited constituent slot whose trimmed `Artist Role`
 * is non-empty and not in {@link NON_MAKER_LEAD_ROLES}, falling back to slot
 * `0` when every slot is excluded or empty. Reads role, prefix, display name,
 * and suffix from that one slot so they stay aligned (padding such as `" "`
 * trims to `""`).
 */
function selectLeadArtist(
  rawRole: string,
  rawPrefix: string,
  rawDisplayName: string,
  rawSuffix: string,
): {
  artistDisplayName: string;
  artistPrefix: string;
  artistRole: string;
  artistSuffix: string;
} {
  if (
    !rawRole.includes('|') &&
    !rawPrefix.includes('|') &&
    !rawDisplayName.includes('|') &&
    !rawSuffix.includes('|')
  ) {
    return {
      artistRole: cleanCatalogText(rawRole).trim(),
      artistPrefix: cleanCatalogText(rawPrefix).trim(),
      artistDisplayName: cleanCatalogText(rawDisplayName).trim(),
      artistSuffix: cleanCatalogText(rawSuffix).trim(),
    };
  }

  const roles = rawRole.split('|').map((slot) => cleanCatalogText(slot).trim());
  const chosenIndex = roles.findIndex((role) => role.length > 0 && !NON_MAKER_LEAD_ROLES.has(role));
  const idx = chosenIndex === -1 ? 0 : chosenIndex;
  const pick = (raw: string): string => cleanCatalogText(raw.split('|')[idx] ?? '').trim();

  return {
    artistRole: roles[idx] ?? '',
    artistPrefix: pick(rawPrefix),
    artistDisplayName: pick(rawDisplayName),
    artistSuffix: pick(rawSuffix),
  };
}

/**
 * Clean an artwork title from the Open Access CSV: map blank titles to `null`,
 * and for `Asian Art` rows carrying `|`-delimited alternate scripts extract the
 * trimmed final English segment (falling back to the cleaned title if that
 * segment is empty). Non-Asian-Art departments preserve `|` verbatim.
 */
function normalizeCatalogTitle(rawTitle: string, rawDepartment: string): string | null {
  const cleaned = cleanCatalogText(rawTitle);
  if (cleaned.trim().length === 0) return null;
  if (rawDepartment.trim() === 'Asian Art') {
    const lastPipe = cleaned.lastIndexOf('|');
    if (lastPipe !== -1) {
      const englishTitle = cleaned.slice(lastPipe + 1).trim();
      return englishTitle.length > 0 ? englishTitle : cleaned;
    }
  }
  return cleaned;
}

/** Extract a Node/POSIX string `code` (e.g., `ENOENT`, `EACCES`) from an unknown error. */
export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

interface FileId {
  dev: number;
  ino: number;
}

type StaleWalBlock = { dev: number; ino: number; kind: 'inode' } | { kind: 'any' };

type StaleWalCheckResult =
  | { blocked: false }
  | { blocked: true; reason: 'stale_wal'; walSize: number }
  | { blocked: true; reason: 'wal_stat_error'; walError: unknown };

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Extract a safe POSIX/SQLite code token from `error` or its `cause`, never a message or path. */
function safeErrorCode(error: unknown): string | undefined {
  const direct = errnoCode(error);
  if (direct && SAFE_ERROR_CODE_RE.test(direct)) return direct;
  if (error instanceof Error && error.cause !== undefined) {
    const nested = errnoCode(error.cause);
    if (nested && SAFE_ERROR_CODE_RE.test(nested)) return nested;
  }
  return undefined;
}

function sameFileId(a: FileId, b: FileId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function assertHttpUrl(raw: string, flagName: string): string {
  const parsed = URL.parse(raw);
  if (!parsed) {
    throw new Error(`Invalid URL for ${flagName}: "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol for ${flagName}: expected http: or https:.`);
  }
  return parsed.toString();
}

/**
 * Parse optional upstream URL override flags shared by the CLI lifecycle
 * scripts and the compiled refresh worker.
 */
export function parseMirrorUrlArgs(argv: readonly string[]): Partial<MetMirrorUrls> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'lfs-pointer-url': { type: 'string' },
      'csv-url': { type: 'string' },
      'atom-feed-url': { type: 'string' },
      'commits-api-url': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });

  const urls: Partial<MetMirrorUrls> = {};
  if (values['lfs-pointer-url'] !== undefined) {
    urls.lfsPointerUrl = assertHttpUrl(values['lfs-pointer-url'], '--lfs-pointer-url');
  }
  if (values['csv-url'] !== undefined) {
    urls.csvUrl = assertHttpUrl(values['csv-url'], '--csv-url');
  }
  if (values['atom-feed-url'] !== undefined) {
    urls.atomFeedUrl = assertHttpUrl(values['atom-feed-url'], '--atom-feed-url');
  }
  if (values['commits-api-url'] !== undefined) {
    urls.commitsApiUrl = assertHttpUrl(values['commits-api-url'], '--commits-api-url');
  }
  return urls;
}

function combinedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/** Fetch and parse the Git LFS pointer for `MetObjects.csv` (~134 bytes). */
export async function fetchLfsPointer(
  url: string = DEFAULT_MET_MIRROR_URLS.lfsPointerUrl,
  options: {
    fetchImpl?: typeof fetch | undefined;
    signal?: AbortSignal | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<LfsPointer> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const response = await fetchFn(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: combinedSignal(options.signal, options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to fetch Met Open Access LFS pointer (HTTP ${response.status}).`);
  }
  const body = await response.text();
  return parseLfsPointer(body);
}

/**
 * Fetch the latest `MetObjects.csv` commit timestamp (UTC ISO 8601) from
 * GitHub's Atom feed first, falling back to the GitHub Commits REST API when
 * Atom fails. Never uses `media.githubusercontent.com`'s `Last-Modified`.
 */
export async function fetchCommitTimestamp(
  urls: Pick<Partial<MetMirrorUrls>, 'atomFeedUrl' | 'commitsApiUrl'> = {},
  options: {
    fetchImpl?: typeof fetch | undefined;
    logger?: MirrorLogger | undefined;
    signal?: AbortSignal | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<string> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
  const atomFeedUrl = urls.atomFeedUrl ?? DEFAULT_MET_MIRROR_URLS.atomFeedUrl;
  const commitsApiUrl = urls.commitsApiUrl ?? DEFAULT_MET_MIRROR_URLS.commitsApiUrl;

  let atomError: unknown;
  try {
    const response = await fetchFn(atomFeedUrl, {
      headers: {
        Accept: 'application/atom+xml, application/xml, text/xml',
        'User-Agent': USER_AGENT,
      },
      signal: combinedSignal(options.signal, timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Atom feed returned HTTP ${response.status}.`);
    }
    const xml = await response.text();
    const updated = parseAtomUpdated(xml);
    if (updated !== undefined) return updated;
    throw new Error('Atom feed did not contain a valid <updated> timestamp.');
  } catch (err) {
    if (options.signal?.aborted) throw err;
    atomError = err;
    options.logger?.warning?.(
      'Met Open Access Atom feed unavailable; falling back to GitHub Commits API',
      { error: err instanceof Error ? err.message : String(err) },
    );
  }

  const response = await fetchFn(commitsApiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
    },
    signal: combinedSignal(options.signal, timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const atomDetail = atomError instanceof Error ? atomError.message : String(atomError);
    throw new Error(
      `Failed to resolve Met Open Access commit timestamp (Atom: ${atomDetail}; Commits API: HTTP ${response.status}).`,
    );
  }

  const parsed = GitHubCommitsResponseSchema.safeParse(await response.json());
  const rawDate = parsed.success
    ? (parsed.data[0]?.commit.committer?.date ?? parsed.data[0]?.commit.author?.date)
    : undefined;
  const normalized = rawDate !== undefined ? normalizeIsoUtc(rawDate) : undefined;
  if (normalized === undefined) {
    throw new Error('GitHub Commits API response did not contain a valid commit date.');
  }
  return normalized;
}

function buildColumnIndexMap(header: readonly string[]): Map<RequiredCsvColumn, number> {
  const allColumns = new Map<string, number>();
  for (let i = 0; i < header.length; i++) {
    const name = (header[i] ?? '').trim();
    if (name.length > 0 && !allColumns.has(name)) {
      allColumns.set(name, i);
    }
  }
  const missing: string[] = [];
  const required = new Map<RequiredCsvColumn, number>();
  for (const col of REQUIRED_CSV_COLUMNS) {
    const idx = allColumns.get(col);
    if (idx === undefined) {
      missing.push(col);
    } else {
      required.set(col, idx);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Met Open Access CSV header is missing required column(s): ${missing.join(', ')}.`,
    );
  }
  return required;
}

function csvRowToMirrorRow(
  row: readonly string[],
  columnIndex: ReadonlyMap<RequiredCsvColumn, number>,
  snapshotOid: string,
  rowNumber: number,
): MirrorRow {
  const get = (col: RequiredCsvColumn): string => row[columnIndex.get(col) as number] ?? '';

  const rawId = get('Object ID').trim();
  if (!POSITIVE_INT_RE.test(rawId)) {
    throw new Error(`Invalid Object ID "${rawId}" in CSV data row ${rowNumber}.`);
  }
  const objectId = Number(rawId);
  if (!Number.isSafeInteger(objectId) || objectId <= 0) {
    throw new Error(`Out-of-range Object ID "${rawId}" in CSV data row ${rowNumber}.`);
  }

  const title = normalizeCatalogTitle(get('Title'), get('Department'));
  const artist = selectLeadArtist(
    get('Artist Role'),
    get('Artist Prefix'),
    get('Artist Display Name'),
    get('Artist Suffix'),
  );

  return {
    object_id: objectId,
    title,
    object_name: cleanCatalogText(get('Object Name')),
    artist_prefix: artist.artistPrefix,
    artist_display_name: artist.artistDisplayName,
    artist_suffix: artist.artistSuffix,
    artist_role: artist.artistRole,
    object_date: cleanCatalogText(get('Object Date')),
    accession_number: normalizeNewlines(get('Object Number')),
    credit_line: cleanCatalogText(get('Credit Line')),
    gallery_number: normalizeNewlines(get('Gallery Number')).trim(),
    is_public_domain: get('Is Public Domain').trim() === 'True' ? 1 : 0,
    snapshot_oid: snapshotOid,
  };
}

function dbRowToMirrorRow(raw: MirrorRow): MetMirrorRow {
  if (
    typeof raw.object_id !== 'number' ||
    !Number.isSafeInteger(raw.object_id) ||
    (raw.title !== null && typeof raw.title !== 'string') ||
    typeof raw.object_name !== 'string' ||
    typeof raw.artist_prefix !== 'string' ||
    typeof raw.artist_display_name !== 'string' ||
    typeof raw.artist_suffix !== 'string' ||
    typeof raw.artist_role !== 'string' ||
    typeof raw.object_date !== 'string' ||
    typeof raw.accession_number !== 'string' ||
    typeof raw.credit_line !== 'string' ||
    typeof raw.gallery_number !== 'string' ||
    (raw.is_public_domain !== 0 && raw.is_public_domain !== 1)
  ) {
    throw new Error('Malformed row read from local Met mirror store.');
  }

  return {
    objectID: raw.object_id,
    title: raw.title,
    objectName: raw.object_name,
    artistPrefix: raw.artist_prefix,
    artistDisplayName: raw.artist_display_name,
    artistSuffix: raw.artist_suffix,
    artistRole: raw.artist_role,
    objectDate: raw.object_date,
    accessionNumber: raw.accession_number,
    creditLine: raw.credit_line,
    GalleryNumber: raw.gallery_number,
    isPublicDomain: raw.is_public_domain === 1,
  };
}

function defaultMirrorLogger(): MirrorLogger {
  const ctx = (meta?: Readonly<Record<string, unknown>>) =>
    requestContextService.createRequestContext({
      operation: 'met.mirror',
      ...(meta ? { additionalContext: meta } : {}),
    });
  return {
    debug: (message, meta) => logger.debug(message, ctx(meta)),
    info: (message, meta) => logger.info(message, ctx(meta)),
    notice: (message, meta) => logger.notice(message, ctx(meta)),
    warning: (message, meta) => logger.warning(message, ctx(meta)),
    error: (message, meta) => logger.error(message, ctx(meta)),
  };
}

function isSyncLeaseLost(reason: unknown): boolean {
  return reason instanceof McpError && reason.data?.reason === 'sync_lease_lost';
}

/**
 * Read chunks from a Fetch `ReadableStream` while enforcing a per-chunk idle
 * timeout (never a whole-download cap), propagating `signal` cancellation, and
 * accumulating total byte length and SHA-256 digest.
 */
async function* readTrackedCsvBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  abortFetch: (reason?: unknown) => void,
  chunkTimeoutMs: number,
  onChunk: (chunk: Uint8Array) => void,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  let completed = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      let idleTimedOut = false;
      let stallError: Error | undefined;
      const timer = setTimeout(() => {
        idleTimedOut = true;
        stallError = new Error(`Met Open Access CSV download stalled for ${chunkTimeoutMs}ms.`);
        abortFetch(stallError);
        void reader.cancel(stallError).catch(() => {});
      }, chunkTimeoutMs);
      timer.unref?.();

      let step: Awaited<ReturnType<typeof reader.read>>;
      try {
        step = await reader.read();
      } catch (err) {
        if (signal.aborted) {
          signal.throwIfAborted();
          throw err;
        }
        if (idleTimedOut) {
          throw new Error(`Met Open Access CSV download stalled for ${chunkTimeoutMs}ms.`, {
            cause: err,
          });
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }

      signal.throwIfAborted();
      if (idleTimedOut) {
        throw (
          stallError ?? new Error(`Met Open Access CSV download stalled for ${chunkTimeoutMs}ms.`)
        );
      }
      if (step.done) {
        completed = true;
        break;
      }
      if (step.value && step.value.byteLength > 0) {
        onChunk(step.value);
        yield step.value;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!completed) {
      abortFetch();
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/**
 * Local SQLite mirror service for the Met Open Access CSV export.
 *
 * Construction is side-effect-free and opens no SQLite file. Read lookups check
 * `statSync(mirrorPath)` before opening the store so missing paths, non-files,
 * and 0-byte files are never created or mutated on read, and detect `(dev, ino)`
 * changes across atomic `rename()` replacements.
 */
export class MetMirrorService {
  readonly mirrorPath: string | undefined;
  readonly refreshCron: string | undefined;
  private readonly urls: MetMirrorUrls;
  private readonly pageSize: number;
  private readonly metadataTimeoutMs: number;
  private readonly csvHeadersTimeoutMs: number;
  private readonly csvChunkTimeoutMs: number;
  private readonly syncLeaseTtlMs: number | undefined;
  private readonly refreshWorkerPathOverride: string | undefined;
  private readonly refreshWorkerArgs: readonly string[];
  private readonly workerKillGraceMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly log: MirrorLogger;
  private readonly jobId: string;

  private mirror: Mirror | undefined;
  private openedFileId: FileId | undefined;
  private openedWalFileId: FileId | undefined;
  private blockedStaleWal: StaleWalBlock | undefined;
  private pendingReset: Promise<void> | undefined;
  private activeMirrorOps = 0;
  private scheduledJobId: string | undefined;
  private activeRefreshChild: ChildProcess | undefined;
  private activeRefreshExit: Promise<RefreshWorkerOutcome> | undefined;
  private closing = false;

  constructor(options: MetMirrorServiceOptions = {}) {
    this.mirrorPath = options.mirrorPath;
    this.refreshCron = options.refreshCron;
    this.urls = { ...DEFAULT_MET_MIRROR_URLS, ...options.urls };
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.metadataTimeoutMs = options.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
    this.csvHeadersTimeoutMs = options.csvHeadersTimeoutMs ?? DEFAULT_CSV_HEADERS_TIMEOUT_MS;
    this.csvChunkTimeoutMs = options.csvChunkTimeoutMs ?? DEFAULT_CSV_CHUNK_TIMEOUT_MS;
    this.syncLeaseTtlMs = options.syncLeaseTtlMs;
    this.refreshWorkerPathOverride = options.refreshWorkerPath;
    this.refreshWorkerArgs = options.refreshWorkerArgs ?? [];
    this.workerKillGraceMs = options.workerKillGraceMs ?? DEFAULT_WORKER_KILL_GRACE_MS;
    this.fetchImpl = options.fetchImpl;
    this.log = options.logger ?? defaultMirrorLogger();
    this.jobId = options.jobId ?? DEFAULT_JOB_ID;
  }

  /** Whether `MET_MIRROR_PATH` is configured. */
  get isEnabled(): boolean {
    return this.mirrorPath !== undefined;
  }

  /** Run a full init of the local mirror from the Open Access CSV. */
  async init(signal?: AbortSignal, onProgress?: SyncProgress): Promise<SyncResult> {
    return await this.runSyncWithCheckpoint('init', signal, onProgress);
  }

  /**
   * Refresh the local mirror. Checks the 134-byte Git LFS pointer first and
   * returns immediately without downloading the CSV when the `oid` is unchanged.
   */
  async refresh(signal?: AbortSignal, onProgress?: SyncProgress): Promise<SyncResult> {
    return await this.runSyncWithCheckpoint('refresh', signal, onProgress);
  }

  /** Current sync status plus parsed `rowsAsOf` (`YYYY-MM-DD`) when available. */
  async status(): Promise<MetMirrorStatus> {
    const status = await this.withCurrentMirror((mirror) => mirror.status());
    const parsed = status.checkpoint ? parseCheckpoint(status.checkpoint) : undefined;
    return {
      ...status,
      ...(parsed ? { rowsAsOf: parsed.rowsAsOf } : {}),
    };
  }

  /** Run SQLite `PRAGMA integrity_check` on the mirror store. */
  async integrityCheck(): Promise<{ ok: boolean; results: string[] }> {
    return await this.withCurrentMirror((mirror) => mirror.store.integrityCheck());
  }

  /** Access the underlying SQLite handle (e.g. for diagnostics or query plan checks). */
  async raw(): Promise<SqliteHandle> {
    return await this.withCurrentMirror((mirror) => mirror.raw());
  }

  /**
   * Look up normalized mirror rows for `objectIDs` in caller order.
   *
   * Returns `undefined` without creating or mutating any SQLite file when
   * unconfigured, when `objectIDs` is empty, when the path is absent, not a
   * regular file, or 0 bytes, when the mirror has never completed an init, when
   * a leftover non-empty `-wal` sidecar from a replaced/unlinked file blocks
   * reopening, or when the store is corrupt/unreadable. Server-only diagnostics
   * log full paths and underlying errors to `this.log`; client-visible warnings
   * on `ctx.log` omit raw errors and filesystem paths. Always rethrows caller
   * cancellation.
   */
  async lookupRows(
    objectIDs: readonly number[],
    ctx: Pick<Context, 'log' | 'signal'>,
  ): Promise<MirrorRowsLookup | undefined> {
    if (this.mirrorPath === undefined) return undefined;
    ctx.signal.throwIfAborted();
    if (objectIDs.length === 0) return undefined;

    while (this.pendingReset) {
      await this.pendingReset;
      ctx.signal.throwIfAborted();
    }

    let stat: Stats;
    try {
      stat = statSync(this.mirrorPath);
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') {
        if (this.hasIdleMirrorState()) {
          await this.checkAndWarnStaleWal(undefined, ctx);
        }
        return undefined;
      }
      const safeCode = safeErrorCode(error);
      this.log.warning?.(
        'Local Met Open Access mirror path could not be inspected; returning bare object IDs',
        this.serverErrorMeta(error, code),
      );
      ctx.log.warning(
        'Local Met Open Access mirror path could not be inspected; returning bare object IDs',
        safeCode ? { code: safeCode } : undefined,
      );
      if (this.mirror && this.activeMirrorOps === 0) {
        await this.closeIdleMirror(false);
      }
      return undefined;
    }

    if (!stat.isFile() || stat.size === 0) {
      if (this.hasIdleMirrorState()) {
        const replacedOrNotFile =
          !stat.isFile() ||
          this.blockedStaleWal !== undefined ||
          (this.openedFileId !== undefined && !sameFileId(stat, this.openedFileId));
        if (replacedOrNotFile) {
          await this.checkAndWarnStaleWal(stat.isFile() ? stat : undefined, ctx);
        } else if (this.mirror) {
          await this.closeIdleMirror(false);
        }
      }
      return undefined;
    }

    if (this.hasIdleMirrorState() && (await this.checkAndWarnStaleWal(stat, ctx))) {
      return undefined;
    }

    const hadOpenedInode = this.openedFileId !== undefined;
    const wasOpen = this.mirror !== undefined;
    const mirror = this.requireMirror();
    const preFileId: FileId = { dev: stat.dev, ino: stat.ino };
    if (this.activeMirrorOps === 0 && !this.openedFileId) {
      this.openedFileId = preFileId;
    }
    this.activeMirrorOps += 1;
    let openSucceeded = false;
    let shouldReset = false;
    try {
      const status = await mirror.status();
      openSucceeded = true;
      if (!wasOpen || this.openedWalFileId === undefined) {
        this.recordOpenedFileIds(preFileId);
      }
      ctx.signal.throwIfAborted();

      const parsed = status.checkpoint ? parseCheckpoint(status.checkpoint) : undefined;
      if (!status.ready || !status.total || status.total <= 0 || !parsed) {
        return undefined;
      }

      const rawRows = await mirror.getByIds(objectIDs.map(String));
      ctx.signal.throwIfAborted();
      return {
        rowsAsOf: parsed.rowsAsOf,
        rows: rawRows.map(dbRowToMirrorRow),
      };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const safeCode = safeErrorCode(error);
      this.log.warning?.(
        'Local Met Open Access mirror unavailable; returning bare object IDs',
        this.serverErrorMeta(error, safeCode),
      );
      ctx.log.warning(
        'Local Met Open Access mirror unavailable; returning bare object IDs',
        safeCode ? { code: safeCode } : undefined,
      );
      shouldReset = true;
      return undefined;
    } finally {
      this.activeMirrorOps -= 1;
      if (shouldReset && this.activeMirrorOps === 0) {
        await this.closeIdleMirror(!hadOpenedInode && !openSucceeded);
      }
    }
  }

  /**
   * Schedule automatic child-process refreshes when running on HTTP with both
   * `mirrorPath` and `refreshCron` enabled. Returns `true` when a job was
   * registered, `false` otherwise.
   */
  async startScheduledRefresh(transport: 'http' | 'stdio'): Promise<boolean> {
    if (this.mirrorPath === undefined || transport !== 'http' || this.refreshCron === undefined) {
      return false;
    }
    if (this.scheduledJobId !== undefined) return true;

    await schedulerService.schedule(
      this.jobId,
      this.refreshCron,
      async () => {
        if (this.closing) return;
        const outcome = await this.runRefreshWorker();
        if (!this.closing && outcome.exitCode !== 0) {
          throw new Error(
            `Mirror refresh worker exited with code ${String(outcome.exitCode)} (signal ${String(outcome.signal)}).`,
          );
        }
      },
      'Refresh local Met Open Access CSV mirror in a child process',
    );
    this.scheduledJobId = this.jobId;
    schedulerService.start(this.jobId);
    return true;
  }

  /**
   * Spawn one compiled refresh worker child process. Skips cleanly if a worker
   * spawned by this service instance is already running.
   */
  runRefreshWorker(): Promise<RefreshWorkerOutcome> {
    if (this.mirrorPath === undefined) {
      return Promise.resolve({ exitCode: 0, signal: null });
    }
    if (this.activeRefreshExit) {
      this.log.warning?.('Skipping mirror refresh spawn: previous worker is still running');
      return this.activeRefreshExit;
    }

    const workerPath = this.resolveRefreshWorkerPath();
    const args = [...process.execArgv, workerPath, ...this.refreshWorkerArgs];
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        MET_MIRROR_PATH: this.mirrorPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.activeRefreshChild = child;

    let stderrBuf = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrBuf += chunk;
      let newlineIdx = stderrBuf.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = stderrBuf.slice(0, newlineIdx).trim();
        stderrBuf = stderrBuf.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.log.debug?.('Mirror refresh worker', { line });
        }
        newlineIdx = stderrBuf.indexOf('\n');
      }
    });
    // Drain stdout so the child can never stall on a full pipe buffer.
    child.stdout?.resume();

    const exitPromise = new Promise<RefreshWorkerOutcome>((resolve) => {
      const settle = (outcome: RefreshWorkerOutcome) => {
        const trailing = stderrBuf.trim();
        if (trailing.length > 0) {
          this.log.debug?.('Mirror refresh worker', { line: trailing });
          stderrBuf = '';
        }
        if (this.activeRefreshChild === child) {
          this.activeRefreshChild = undefined;
        }
        if (this.activeRefreshExit === exitPromise) {
          this.activeRefreshExit = undefined;
        }
        resolve(outcome);
      };

      child.once('error', (err) => {
        this.log.error?.('Mirror refresh worker failed to spawn', {
          error: err.message,
          workerPath,
        });
        settle({ exitCode: 1, signal: null });
      });

      child.once('close', (code, sig) => {
        settle({ exitCode: code, signal: sig });
      });
    });

    this.activeRefreshExit = exitPromise;
    return exitPromise;
  }

  /**
   * Unregister the scheduled cron job and stop any in-flight refresh child
   * process with `SIGTERM`, escalating to `SIGKILL` after `workerKillGraceMs`.
   */
  async stopScheduledRefresh(): Promise<void> {
    this.closing = true;
    if (this.scheduledJobId !== undefined) {
      const id = this.scheduledJobId;
      this.scheduledJobId = undefined;
      try {
        schedulerService.remove(id);
      } catch {
        // Already removed or destroyed.
      }
    }

    const child = this.activeRefreshChild;
    const exitPromise = this.activeRefreshExit;
    if (child && exitPromise) {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }, this.workerKillGraceMs);
      killTimer.unref?.();

      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
        await exitPromise;
      } finally {
        clearTimeout(killTimer);
      }
    }
  }

  /** Stop scheduled refreshes, terminate any active worker, and close SQLite. */
  async close(): Promise<void> {
    await this.stopScheduledRefresh();
    while (this.pendingReset) {
      await this.pendingReset;
    }
    await this.closeActiveMirror();
    this.openedFileId = undefined;
    this.openedWalFileId = undefined;
    this.blockedStaleWal = undefined;
  }

  private async runSyncWithCheckpoint(
    mode: 'init' | 'refresh',
    signal?: AbortSignal,
    onProgress?: SyncProgress,
  ): Promise<SyncResult> {
    return await this.withCurrentMirror(async (mirror) => {
      const result = await mirror.runSync({
        mode,
        ...(signal ? { signal } : {}),
        ...(onProgress ? { onProgress } : {}),
      });
      if (!signal?.aborted) {
        await this.checkpointWalTruncate(mirror);
      }
      return result;
    }, true);
  }

  /**
   * Best-effort `PRAGMA wal_checkpoint(TRUNCATE)` after a completed sync so
   * `<mirrorPath>-wal` shrinks to 0 bytes whenever other connections are idle.
   * Logs to the server-only logger if busy or on error and never fails the sync.
   */
  private async checkpointWalTruncate(mirror: Mirror): Promise<void> {
    try {
      const db = await mirror.raw();
      const row = db
        .prepare<{ busy: number; checkpointed: number; log: number }>(
          'PRAGMA wal_checkpoint(TRUNCATE)',
        )
        .get();
      if (row?.busy !== 0) {
        this.log.warning?.('Met Open Access mirror WAL truncate checkpoint did not complete', {
          mirrorPath: this.mirrorPath,
          busy: row?.busy,
          log: row?.log,
          checkpointed: row?.checkpointed,
        });
      }
    } catch (error) {
      this.log.warning?.(
        'Met Open Access mirror WAL truncate checkpoint failed',
        this.serverErrorMeta(error, safeErrorCode(error)),
      );
    }
  }

  private hasIdleMirrorState(): boolean {
    return (
      this.activeMirrorOps === 0 &&
      (this.blockedStaleWal !== undefined ||
        this.mirror !== undefined ||
        this.openedFileId !== undefined)
    );
  }

  private serverErrorMeta(error: unknown, code: string | undefined): Record<string, unknown> {
    return {
      mirrorPath: this.mirrorPath,
      ...(code ? { code } : {}),
      error: formatErrorMessage(error),
      ...(error instanceof Error && error.cause !== undefined
        ? { cause: formatErrorMessage(error.cause) }
        : {}),
    };
  }

  private async checkAndWarnStaleWal(
    currentStat: Stats | undefined,
    ctx: Pick<Context, 'log'>,
  ): Promise<boolean> {
    const walCheck = await this.checkStaleWalBeforeOpen(currentStat);
    if (!walCheck.blocked) return false;
    this.logStaleWalWarnings(walCheck, ctx);
    return true;
  }

  private walPath(): string {
    return `${this.mirrorPath}-wal`;
  }

  private tryStatRegularFile(path: string): Stats | undefined {
    try {
      const st = statSync(path);
      return st.isFile() ? st : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Stat `<mirrorPath>-wal`, returning `undefined` on `ENOENT` or non-regular
   * files, and rethrowing non-`ENOENT` errors (e.g. `EACCES`, `ENOTDIR`) so the
   * caller fails closed rather than opening a replacement under an unknown WAL.
   */
  private statWalOrThrow(): Stats | undefined {
    try {
      const st = statSync(this.walPath());
      return st.isFile() ? st : undefined;
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  /**
   * Serialize closing an idle handle and updating stale-WAL state so concurrent
   * callers arriving during `await active.close()` wait for the settled state
   * before deciding whether `mirrorPath` may be opened.
   */
  private async runSerializedReset(task: () => Promise<void>): Promise<void> {
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        await task();
      } finally {
        if (this.pendingReset === run) {
          this.pendingReset = undefined;
        }
      }
    })();
    this.pendingReset = run;
    await run;
  }

  private async checkStaleWalBeforeOpen(
    currentStat: Stats | undefined,
  ): Promise<StaleWalCheckResult> {
    if (this.blockedStaleWal) {
      let walStat: Stats | undefined;
      try {
        walStat = this.statWalOrThrow();
      } catch (walError) {
        return { blocked: true, reason: 'wal_stat_error', walError };
      }
      if (
        walStat !== undefined &&
        walStat.size > 0 &&
        (this.blockedStaleWal.kind === 'any' || sameFileId(walStat, this.blockedStaleWal))
      ) {
        return { blocked: true, reason: 'stale_wal', walSize: walStat.size };
      }
      this.blockedStaleWal = undefined;
    }

    if (this.openedFileId) {
      const changed = !currentStat?.isFile() || !sameFileId(currentStat, this.openedFileId);
      if (changed) {
        const priorWal = this.openedWalFileId;
        let result: StaleWalCheckResult = { blocked: false };
        await this.runSerializedReset(async () => {
          this.openedFileId = undefined;
          this.openedWalFileId = undefined;
          await this.closeActiveMirror();
          let walStat: Stats | undefined;
          try {
            walStat = this.statWalOrThrow();
          } catch (walError) {
            this.blockedStaleWal = priorWal
              ? { kind: 'inode', dev: priorWal.dev, ino: priorWal.ino }
              : { kind: 'any' };
            result = { blocked: true, reason: 'wal_stat_error', walError };
            return;
          }
          if (
            walStat !== undefined &&
            walStat.size > 0 &&
            (!priorWal || sameFileId(walStat, priorWal))
          ) {
            this.blockedStaleWal = { kind: 'inode', dev: walStat.dev, ino: walStat.ino };
            result = { blocked: true, reason: 'stale_wal', walSize: walStat.size };
          }
        });
        return result;
      }
    } else if (this.mirror) {
      await this.closeIdleMirror(false);
    }

    return { blocked: false };
  }

  private logStaleWalServerWarning(
    walCheck: Extract<StaleWalCheckResult, { blocked: true }>,
  ): void {
    if (walCheck.reason === 'wal_stat_error') {
      this.log.warning?.(
        'Local Met Open Access mirror WAL sidecar could not be inspected; refusing to open mirror',
        {
          ...this.serverErrorMeta(walCheck.walError, errnoCode(walCheck.walError)),
          walPath: this.walPath(),
        },
      );
      return;
    }
    this.log.warning?.(
      'Local Met Open Access mirror unavailable due to leftover non-empty WAL sidecar',
      {
        mirrorPath: this.mirrorPath,
        walPath: this.walPath(),
        walSize: walCheck.walSize,
      },
    );
  }

  private logStaleWalWarnings(
    walCheck: Extract<StaleWalCheckResult, { blocked: true }>,
    ctx: Pick<Context, 'log'>,
  ): void {
    this.logStaleWalServerWarning(walCheck);
    if (walCheck.reason === 'wal_stat_error') {
      const safeCode = safeErrorCode(walCheck.walError);
      ctx.log.warning(
        'Local Met Open Access mirror WAL sidecar could not be inspected; returning bare object IDs',
        safeCode ? { code: safeCode } : undefined,
      );
      return;
    }
    ctx.log.warning(
      'Local Met Open Access mirror unavailable due to leftover WAL sidecar; returning bare object IDs',
    );
  }

  private buildStaleWalError(walCheck: Extract<StaleWalCheckResult, { blocked: true }>): Error {
    const fileName = basename(this.mirrorPath ?? 'mirror');
    if (walCheck.reason === 'wal_stat_error') {
      const code = safeErrorCode(walCheck.walError);
      const codeNote = code ? ` (${code})` : '';
      return databaseError(
        `Refusing to open mirror "${fileName}" because its WAL sidecar could not be inspected${codeNote}.`,
        { reason: 'stale_mirror_wal', ...(code ? { code } : {}) },
        { cause: walCheck.walError },
      );
    }
    return databaseError(
      `Refusing to open mirror "${fileName}" while a leftover non-empty WAL sidecar from a replaced or removed file exists; remove or checkpoint the "-wal" and "-shm" files before retrying.`,
      { reason: 'stale_mirror_wal' },
    );
  }

  private resolveRefreshWorkerPath(): string {
    if (this.refreshWorkerPathOverride !== undefined) {
      return this.refreshWorkerPathOverride;
    }
    const siblingJs = fileURLToPath(new URL('./mirror-refresh-worker.js', import.meta.url));
    if (existsSync(siblingJs)) return siblingJs;
    const builtJs = fileURLToPath(
      new URL('../../../dist/services/met/mirror-refresh-worker.js', import.meta.url),
    );
    if (existsSync(builtJs)) return builtJs;
    return siblingJs;
  }

  /**
   * Run a store operation against the current mirror handle while holding an
   * active-op slot so concurrent callers cannot close and reset the handle
   * mid-operation (for example during an in-flight `init()` or `refresh()`).
   */
  private async withCurrentMirror<T>(
    operation: (mirror: Mirror) => Promise<T>,
    recordOnError = false,
  ): Promise<T> {
    const { mirror, preFileId, pinnedOnEntry } = await this.ensureCurrentMirror();
    let succeeded = false;
    try {
      const result = await operation(mirror);
      succeeded = true;
      return result;
    } finally {
      if (succeeded || recordOnError) {
        this.recordOpenedFileIds(preFileId);
      } else if (pinnedOnEntry && this.activeMirrorOps === 1) {
        this.openedFileId = undefined;
      }
      this.activeMirrorOps -= 1;
    }
  }

  /**
   * Ensure any already-open idle handle still points at the current inode at
   * `this.mirrorPath`, closing and resetting it when the file was replaced,
   * unlinked, or changed to a non-file, and refusing to open when a stale
   * non-empty `-wal` sidecar from the prior file remains. Leaves unopened
   * mirrors untouched so first-open creation semantics stay intact, and claims
   * an active-op slot synchronously before returning so concurrent calls share
   * the handle.
   */
  private async ensureCurrentMirror(): Promise<{
    mirror: Mirror;
    pinnedOnEntry: boolean;
    preFileId: FileId | undefined;
  }> {
    if (this.mirrorPath === undefined) {
      throw new Error('MET_MIRROR_PATH is not configured.');
    }
    while (this.pendingReset) {
      await this.pendingReset;
    }
    if (this.hasIdleMirrorState()) {
      let current: Stats | undefined;
      let statError: unknown;
      try {
        current = statSync(this.mirrorPath);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') {
          statError = error;
        }
      }
      if (statError === undefined || this.blockedStaleWal !== undefined) {
        const walCheck = await this.checkStaleWalBeforeOpen(
          statError === undefined ? current : undefined,
        );
        if (walCheck.blocked) {
          this.logStaleWalServerWarning(walCheck);
          throw this.buildStaleWalError(walCheck);
        }
      }
      if (statError !== undefined && this.mirror) {
        await this.closeIdleMirror(false);
      }
    }
    const mirror = this.requireMirror();
    const preStat = this.tryStatRegularFile(this.mirrorPath);
    const preFileId = preStat ? { dev: preStat.dev, ino: preStat.ino } : undefined;
    const pinnedOnEntry =
      this.activeMirrorOps === 0 && !this.openedFileId && preFileId !== undefined;
    if (pinnedOnEntry) {
      this.openedFileId = preFileId;
    }
    this.activeMirrorOps += 1;
    return { mirror, preFileId, pinnedOnEntry };
  }

  private requireMirror(): Mirror {
    if (this.mirrorPath === undefined) {
      throw new Error('MET_MIRROR_PATH is not configured.');
    }
    if (!this.mirror) {
      const mirrorPath = this.mirrorPath;
      const store = sqliteMirrorStore({
        path: mirrorPath,
        table: MIRROR_TABLE,
        primaryKey: 'object_id',
        columns: {
          object_id: 'INTEGER',
          title: 'TEXT',
          object_name: 'TEXT',
          artist_prefix: 'TEXT',
          artist_display_name: 'TEXT',
          artist_suffix: 'TEXT',
          artist_role: 'TEXT',
          object_date: 'TEXT',
          accession_number: 'TEXT',
          credit_line: 'TEXT',
          gallery_number: 'TEXT',
          is_public_domain: 'INTEGER',
          snapshot_oid: 'TEXT',
        },
        indexes: [{ columns: ['snapshot_oid'] }],
        version: 2,
        migrations: [
          {
            version: 1,
            up(handle) {
              handle.exec(STAGE_TABLE_DDL);
            },
          },
          {
            version: 2,
            up(handle) {
              const existingColumns = new Set(
                handle
                  .prepare<{ name: string }>(`PRAGMA table_info(${MIRROR_TABLE})`)
                  .all()
                  .map((col) => col.name),
              );
              if (!existingColumns.has('artist_suffix')) {
                handle.exec(`ALTER TABLE ${MIRROR_TABLE} ADD COLUMN artist_suffix TEXT`);
              }
              if (!existingColumns.has('artist_role')) {
                handle.exec(`ALTER TABLE ${MIRROR_TABLE} ADD COLUMN artist_role TEXT`);
              }
              handle.exec(`DROP TABLE IF EXISTS ${STAGE_TABLE}; ${STAGE_TABLE_DDL};`);
              handle.exec(
                `DELETE FROM ${MIRROR_TABLE};
                 UPDATE mirror_sync_state
                    SET status = 'pending',
                        mode = NULL,
                        cursor = NULL,
                        checkpoint = NULL,
                        started_at = NULL,
                        completed_at = NULL,
                        total = NULL,
                        error = NULL
                  WHERE id = 1;`,
              );
            },
          },
        ],
      });

      this.mirror = defineMirror({
        name: MIRROR_NAME,
        store,
        logger: this.log,
        ...(this.syncLeaseTtlMs !== undefined ? { syncLeaseTtlMs: this.syncLeaseTtlMs } : {}),
        sync: (syncCtx) => this.syncOpenAccessCsv(syncCtx),
      });
    }
    return this.mirror;
  }

  private recordOpenedFileIds(preFileId?: FileId): void {
    if (this.mirrorPath === undefined || this.mirror === undefined) return;
    const current = this.tryStatRegularFile(this.mirrorPath);
    const targetId = this.openedFileId ?? preFileId;
    if (current && (!targetId || sameFileId(current, targetId))) {
      this.openedFileId = targetId ?? { dev: current.dev, ino: current.ino };
      const wal = this.tryStatRegularFile(this.walPath());
      this.openedWalFileId = wal ? { dev: wal.dev, ino: wal.ino } : undefined;
      return;
    }
    if (!this.openedFileId && preFileId) {
      /**
       * File was replaced or removed mid-operation: pin the inode our handle actually opened
       * so the next idle call detects the change instead of adopting the replacement.
       */
      this.openedFileId = preFileId;
    }
  }

  private async closeIdleMirror(forgetOpenedIds: boolean): Promise<void> {
    await this.runSerializedReset(async () => {
      if (forgetOpenedIds) {
        this.openedFileId = undefined;
        this.openedWalFileId = undefined;
      }
      await this.closeActiveMirror();
    });
  }

  private async closeActiveMirror(): Promise<void> {
    const active = this.mirror;
    this.mirror = undefined;
    if (!active) return;
    try {
      await active.close();
    } catch {
      // Closing a broken or half-opened handle must never mask recovery.
    }
  }

  private async *syncOpenAccessCsv(syncCtx: {
    checkpoint?: string | undefined;
    mode: 'init' | 'refresh';
    signal: AbortSignal;
  }): AsyncGenerator<SyncPage> {
    const { mode, checkpoint, signal } = syncCtx;
    signal.throwIfAborted();

    const pointer = await fetchLfsPointer(this.urls.lfsPointerUrl, {
      fetchImpl: this.fetchImpl,
      signal,
      timeoutMs: this.metadataTimeoutMs,
    });

    const previous = checkpoint ? parseCheckpoint(checkpoint) : undefined;
    if (mode === 'refresh' && previous?.oid === pointer.oid) {
      this.log.info?.('Met Open Access CSV unchanged; skipping download', {
        oid: pointer.oid,
        rowsAsOf: previous.rowsAsOf,
      });
      return;
    }

    const commitIsoUtc = await fetchCommitTimestamp(this.urls, {
      fetchImpl: this.fetchImpl,
      logger: this.log,
      signal,
      timeoutMs: this.metadataTimeoutMs,
    });
    const nextCheckpoint = formatCheckpoint(commitIsoUtc, pointer.oid);

    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    const headersController = new AbortController();
    let headersTimedOut = false;
    const headersTimer = setTimeout(() => {
      headersTimedOut = true;
      headersController.abort(
        new Error(
          `Timed out waiting for Met Open Access CSV headers after ${this.csvHeadersTimeoutMs}ms.`,
        ),
      );
    }, this.csvHeadersTimeoutMs);
    headersTimer.unref?.();

    let response: Response;
    try {
      response = await fetchFn(this.urls.csvUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.any([signal, headersController.signal]),
      });
    } catch (err) {
      if (signal.aborted) {
        signal.throwIfAborted();
        throw err;
      }
      if (headersTimedOut) {
        throw new Error(
          `Timed out waiting for Met Open Access CSV headers after ${this.csvHeadersTimeoutMs}ms.`,
          { cause: err },
        );
      }
      throw err;
    } finally {
      clearTimeout(headersTimer);
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Failed to download Met Open Access CSV (HTTP ${response.status}).`);
    }
    if (!response.body) {
      throw new Error('Met Open Access CSV response carried no body stream.');
    }

    let bytesReceived = 0;
    const hasher = createHash('sha256');
    const trackedBody = readTrackedCsvBody(
      response.body,
      signal,
      (reason) => headersController.abort(reason),
      this.csvChunkTimeoutMs,
      (chunk) => {
        bytesReceived += chunk.byteLength;
        hasher.update(chunk);
      },
    );

    const db = await this.requireMirror().raw();
    let stageDirty = false;
    try {
      // Phase 1: stream, parse, and validate the full CSV into `met_objects_stage`
      // in bounded transactions so `met_objects` stays untouched until byte-length
      // and SHA-256 verification pass.
      db.prepare(STAGE_CLEAR_SQL).run();
      stageDirty = true;

      const upsertStage = db.prepare(STAGE_UPSERT_SQL);
      const flushStage = (rows: readonly MirrorRow[]) => {
        if (rows.length === 0) return;
        signal.throwIfAborted();
        db.transaction(() => {
          for (const row of rows) {
            upsertStage.run(
              row.object_id ?? null,
              row.title ?? null,
              row.object_name ?? null,
              row.artist_prefix ?? null,
              row.artist_display_name ?? null,
              row.artist_suffix ?? null,
              row.artist_role ?? null,
              row.object_date ?? null,
              row.accession_number ?? null,
              row.credit_line ?? null,
              row.gallery_number ?? null,
              row.is_public_domain ?? null,
              row.snapshot_oid ?? null,
            );
          }
        }, 'immediate');
      };

      let columnIndex: Map<RequiredCsvColumn, number> | undefined;
      let expectedColumnCount = 0;
      let dataRowsParsed = 0;
      let buffer: MirrorRow[] = [];

      for await (const rawRow of parseCsvStream(trackedBody, signal)) {
        if (columnIndex === undefined) {
          columnIndex = buildColumnIndexMap(rawRow);
          expectedColumnCount = rawRow.length;
          continue;
        }

        dataRowsParsed += 1;
        if (rawRow.length !== expectedColumnCount) {
          throw new Error(
            `Malformed Met Open Access CSV row ${dataRowsParsed}: expected ${expectedColumnCount} columns, got ${rawRow.length}.`,
          );
        }

        buffer.push(csvRowToMirrorRow(rawRow, columnIndex, pointer.oid, dataRowsParsed));
        if (buffer.length >= this.pageSize) {
          flushStage(buffer);
          buffer = [];
        }
      }

      signal.throwIfAborted();

      if (columnIndex === undefined || dataRowsParsed === 0) {
        throw new Error('Met Open Access CSV contained no data rows.');
      }
      if (bytesReceived !== pointer.size) {
        throw new Error(
          `Met Open Access CSV size mismatch: received ${bytesReceived} bytes, LFS pointer declared ${pointer.size} bytes.`,
        );
      }
      const actualOid = `sha256:${hasher.digest('hex')}`;
      if (actualOid !== pointer.oid) {
        throw new Error(
          `Met Open Access CSV digest mismatch: expected ${pointer.oid}, computed ${actualOid}.`,
        );
      }

      if (buffer.length > 0) {
        flushStage(buffer);
        buffer = [];
      }

      // Phase 2: stream verified rows from `met_objects_stage` into `met_objects`
      // through `defineMirror`'s fenced `syncLease.commit` using PK keyset pagination.
      const readStagePage = db.prepare<MirrorRow>(STAGE_READ_PAGE_SQL);
      let lastObjectId = 0;
      for (;;) {
        signal.throwIfAborted();
        const batch = readStagePage.all(lastObjectId, this.pageSize);
        if (batch.length === 0) break;
        const lastRow = batch[batch.length - 1];
        if (lastRow && typeof lastRow.object_id === 'number') {
          lastObjectId = lastRow.object_id;
        }
        yield { records: batch };
        if (batch.length < this.pageSize) break;
      }

      const staleRows = db.prepare(STALE_SNAPSHOT_IDS_SQL).all(pointer.oid, pointer.oid) as {
        object_id: number;
      }[];
      const staleIds = staleRows.map((r) => String(r.object_id));

      if (staleIds.length === 0) {
        yield { records: [], tombstones: [], checkpoint: nextCheckpoint };
        return;
      }

      for (let offset = 0; offset < staleIds.length; offset += this.pageSize) {
        const slice = staleIds.slice(offset, offset + this.pageSize);
        const isFinal = offset + this.pageSize >= staleIds.length;
        yield {
          records: [],
          tombstones: slice,
          ...(isFinal ? { checkpoint: nextCheckpoint } : {}),
        };
      }
    } finally {
      if (stageDirty && !isSyncLeaseLost(signal.reason)) {
        try {
          db.prepare(STAGE_CLEAR_SQL).run();
        } catch {
          // Best-effort cleanup; never mask the real sync error or abort on a closed handle.
        }
      }
    }
  }
}

let _mirrorService: MetMirrorService | undefined;

/**
 * Initialize the singleton {@link MetMirrorService} from server config and, on
 * HTTP when `MET_MIRROR_PATH` and `MET_MIRROR_REFRESH_CRON` are active, start
 * its scheduled child-process refresh job.
 */
export async function initMetMirrorService(
  coreConfig: Pick<AppConfig, 'mcpTransportType'>,
  options?: MetMirrorServiceOptions,
): Promise<MetMirrorService> {
  if (_mirrorService) {
    await _mirrorService.close();
  }
  const serverConfig = getServerConfig();
  const service = new MetMirrorService({
    mirrorPath: serverConfig.mirrorPath,
    refreshCron: serverConfig.mirrorRefreshCron,
    ...options,
  });
  _mirrorService = service;
  await service.startScheduledRefresh(coreConfig.mcpTransportType);
  return service;
}

/**
 * Return the initialized singleton {@link MetMirrorService}, or `undefined`
 * before `initMetMirrorService()` has run.
 */
export function getMetMirrorService(): MetMirrorService | undefined {
  return _mirrorService;
}

/**
 * Stop scheduled refreshes, terminate any running refresh worker, close SQLite,
 * and clear the singleton. Safe to call unconditionally in `teardown()`.
 */
export async function closeMetMirrorService(): Promise<void> {
  const active = _mirrorService;
  _mirrorService = undefined;
  if (active) {
    await active.close();
  }
}
