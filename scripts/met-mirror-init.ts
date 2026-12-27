/**
 * @fileoverview CLI script: initialize the local Met Open Access CSV mirror.
 * Usage: `MET_MIRROR_PATH=/path/to/mirror.sqlite bun run mirror:init`
 * @module scripts/met-mirror-init
 */

import { logger, requestContextService, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { createMirrorCliContext, finishCli, writeJsonStdout } from './_mirror-context.js';

const startedAt = performance.now();
const cli = await createMirrorCliContext();
const ctx = requestContextService.createRequestContext({ operation: 'met.mirror.cli.init' });

try {
  const result = await cli.service.init(cli.signal, (progress) => {
    if (progress.pages % 10 === 0) {
      logger.info(
        'Met Open Access mirror init progress',
        withExtra(ctx, {
          pages: progress.pages,
          records: progress.records,
          tombstones: progress.tombstones,
        }),
      );
    }
  });
  const status = await cli.service.status();
  await writeJsonStdout({
    mode: 'init',
    path: cli.mirrorPath,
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
  const error = err instanceof Error ? err : new Error(String(err));
  logger.error('Met Open Access mirror init failed.', error, ctx);
  process.stderr.write(`mirror:init failed: ${error.message}\n`);
  await finishCli(cli.dispose, 1);
}
