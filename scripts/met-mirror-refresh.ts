/**
 * @fileoverview CLI script: refresh the local Met Open Access CSV mirror.
 * Exits 0 cleanly when another sync holds the lease (`sync_locked`).
 * Usage: `MET_MIRROR_PATH=/path/to/mirror.sqlite bun run mirror:refresh`
 * @module scripts/met-mirror-refresh
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { createMirrorCliContext, finishCli, writeJsonStdout } from './_mirror-context.js';

const startedAt = performance.now();
const cli = await createMirrorCliContext();
const ctx = requestContextService.createRequestContext({ operation: 'met.mirror.cli.refresh' });

try {
  const result = await cli.service.refresh(cli.signal);
  const status = await cli.service.status();
  await writeJsonStdout({
    mode: 'refresh',
    path: cli.mirrorPath,
    skipped: false,
    pagesFetched: result.pagesFetched,
    recordsApplied: result.recordsApplied,
    tombstonesApplied: result.tombstonesApplied,
    total: result.total,
    rowsAsOf: status.rowsAsOf ?? null,
    checkpoint: status.checkpoint ?? null,
    durationMs: Math.round(performance.now() - startedAt),
  });
  await finishCli(cli.dispose, 0);
} catch (err) {
  if (err instanceof McpError && err.data?.reason === 'sync_locked') {
    logger.info('Met Open Access mirror refresh skipped: another sync holds the lease.', ctx);
    await writeJsonStdout({
      mode: 'refresh',
      path: cli.mirrorPath,
      skipped: true,
      reason: 'sync_locked',
      durationMs: Math.round(performance.now() - startedAt),
    });
    await finishCli(cli.dispose, 0);
  }
  const error = err instanceof Error ? err : new Error(String(err));
  logger.error('Met Open Access mirror refresh failed.', error, ctx);
  process.stderr.write(`mirror:refresh failed: ${error.message}\n`);
  await finishCli(cli.dispose, 1);
}
