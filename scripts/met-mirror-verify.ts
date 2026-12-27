/**
 * @fileoverview CLI script: verify readiness, row count, freshness checkpoint,
 * and SQLite integrity of the local Met Open Access CSV mirror without creating
 * or mutating an empty database file when the path is absent, not a regular
 * file, or 0 bytes.
 * Usage: `MET_MIRROR_PATH=/path/to/mirror.sqlite bun run mirror:verify`
 * @module scripts/met-mirror-verify
 */

import { type Stats, statSync } from 'node:fs';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { createMirrorCliContext, finishCli, writeJsonStdout } from './_mirror-context.js';

const cli = await createMirrorCliContext();
const ctx = requestContextService.createRequestContext({ operation: 'met.mirror.cli.verify' });

let stat: Stats | undefined;
try {
  stat = statSync(cli.mirrorPath);
} catch {
  await writeJsonStdout({
    ok: false,
    path: cli.mirrorPath,
    exists: false,
    ready: false,
    total: 0,
    rowsAsOf: null,
    checkpoint: null,
    integrity: { ok: false, results: ['mirror file does not exist'] },
  });
  await finishCli(cli.dispose, 1);
}

if (!stat?.isFile() || stat.size === 0) {
  const reason = !stat?.isFile()
    ? 'mirror path is not a regular file'
    : 'mirror file is empty (0 bytes)';
  await writeJsonStdout({
    ok: false,
    path: cli.mirrorPath,
    exists: true,
    ready: false,
    total: 0,
    rowsAsOf: null,
    checkpoint: null,
    integrity: { ok: false, results: [reason] },
  });
  await finishCli(cli.dispose, 1);
}

try {
  const status = await cli.service.status();
  const integrity = await cli.service.integrityCheck();
  const total = status.total ?? 0;
  const ok = status.ready && total > 0 && status.rowsAsOf !== undefined && integrity.ok;

  await writeJsonStdout({
    ok,
    path: cli.mirrorPath,
    exists: true,
    ready: status.ready,
    status: status.status,
    total,
    rowsAsOf: status.rowsAsOf ?? null,
    checkpoint: status.checkpoint ?? null,
    integrity,
  });
  await finishCli(cli.dispose, ok ? 0 : 1);
} catch (err) {
  const error = err instanceof Error ? err : new Error(String(err));
  logger.error('Met Open Access mirror verify failed.', error, ctx);
  await writeJsonStdout({
    ok: false,
    path: cli.mirrorPath,
    exists: true,
    ready: false,
    total: 0,
    rowsAsOf: null,
    checkpoint: null,
    integrity: { ok: false, results: [error.message] },
  });
  await finishCli(cli.dispose, 1);
}
