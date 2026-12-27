/**
 * @fileoverview Compiled child-process entry point for scheduled HTTP refreshes
 * of the Met Open Access CSV mirror. Runs SQLite writes and end-of-sync counts
 * off the MCP server's event loop so `/healthz` and tool requests never stall.
 * @module services/met/mirror-refresh-worker
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '@cyanheads/mcp-ts-core/config';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService, withExtra } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { MetMirrorService, parseMirrorUrlArgs } from './met-mirror-service.js';

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return safeRealpath(entry) === safeRealpath(fileURLToPath(import.meta.url));
}

function drainStream(stream: NodeJS.WriteStream): Promise<void> {
  if (!stream.writable || stream.writableEnded || stream.writableLength === 0) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, 1_000);
    timer.unref();
    stream.once('drain', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

async function runMirrorRefreshWorker(): Promise<number> {
  await logger.initialize(config.logLevel, 'stdio');
  const ctx = requestContextService.createRequestContext({
    operation: 'met.mirror.refresh-worker',
  });

  const serverConfig = getServerConfig();
  if (!serverConfig.mirrorPath) {
    logger.warning('Mirror refresh worker exiting: MET_MIRROR_PATH is not set.', ctx);
    return 0;
  }

  const urls = parseMirrorUrlArgs(process.argv.slice(2));
  const service = new MetMirrorService({
    mirrorPath: serverConfig.mirrorPath,
    urls,
  });

  const controller = new AbortController();
  const onSignal = (sig: NodeJS.Signals) => {
    controller.abort(new Error(`Mirror refresh worker received ${sig}.`));
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  let exitCode = 0;
  try {
    const result = await service.refresh(controller.signal);
    const status = await service.status();
    logger.info(
      'Met Open Access mirror refresh completed.',
      withExtra(ctx, {
        pagesFetched: result.pagesFetched,
        recordsApplied: result.recordsApplied,
        tombstonesApplied: result.tombstonesApplied,
        total: result.total,
        rowsAsOf: status.rowsAsOf,
      }),
    );
  } catch (err) {
    if (controller.signal.aborted) {
      logger.info('Met Open Access mirror refresh stopped by signal.', ctx);
    } else if (err instanceof McpError && err.data?.reason === 'sync_locked') {
      logger.info('Met Open Access mirror refresh skipped: another sync holds the lease.', ctx);
    } else {
      const error = err instanceof Error ? err : new Error(String(err));
      logger.error('Met Open Access mirror refresh worker failed.', error, ctx);
      exitCode = 1;
    }
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    await service.close();
  }

  return exitCode;
}

if (isDirectRun()) {
  runMirrorRefreshWorker()
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Mirror refresh worker failed: ${message}\n`);
      return 1;
    })
    .then(async (exitCode) => {
      await logger.close();
      await Promise.all([drainStream(process.stdout), drainStream(process.stderr)]);
      process.exit(exitCode);
    });
}
