/**
 * @fileoverview Shared CLI bootstrap for Met Open Access mirror lifecycle
 * scripts (`mirror:init`, `mirror:refresh`, `mirror:verify`). Initializes the
 * framework logger on stderr before any log call, validates `MET_MIRROR_PATH`,
 * wires `SIGINT`/`SIGTERM` cancellation, and drains output cleanly on exit.
 * @module scripts/_mirror-context
 */

import { config } from '@cyanheads/mcp-ts-core/config';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { MetMirrorService, parseMirrorUrlArgs } from '@/services/met/met-mirror-service.js';

/** Runtime handles shared by each `mirror:*` CLI script. */
export interface MirrorCliContext {
  dispose: () => Promise<void>;
  mirrorPath: string;
  service: MetMirrorService;
  signal: AbortSignal;
}

function drainStream(stream: NodeJS.WriteStream): Promise<void> {
  if (!stream.writable || stream.writableEnded || stream.writableLength === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1_000);
    timer.unref();
    stream.once('drain', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Write formatted JSON to stdout and wait for the write buffer to accept it. */
export async function writeJsonStdout(payload: unknown): Promise<void> {
  const line = `${JSON.stringify(payload, null, 2)}\n`;
  if (!process.stdout.write(line)) {
    await drainStream(process.stdout);
  }
}

/** Flush logs and standard streams, then terminate with `exitCode`. */
export async function finishCli(
  dispose: (() => Promise<void>) | undefined,
  exitCode: number,
): Promise<never> {
  if (dispose) {
    await dispose();
  } else {
    await logger.close();
    await Promise.all([drainStream(process.stdout), drainStream(process.stderr)]);
  }
  process.exit(exitCode);
}

/**
 * Initialize logging, parse `MET_MIRROR_PATH` and optional URL override flags,
 * and return an owned {@link MetMirrorService} with signal-driven cancellation.
 */
export async function createMirrorCliContext(
  argv: readonly string[] = process.argv.slice(2),
): Promise<MirrorCliContext> {
  await logger.initialize(config.logLevel, 'stdio');

  const mirrorPath = getServerConfig().mirrorPath;
  if (!mirrorPath) {
    process.stderr.write(
      'MET_MIRROR_PATH is not set. Export MET_MIRROR_PATH=/path/to/met-mirror.sqlite and re-run.\n',
    );
    return await finishCli(undefined, 1);
  }

  const urls = parseMirrorUrlArgs(argv);
  const service = new MetMirrorService({
    mirrorPath,
    urls,
  });

  const controller = new AbortController();
  const onSignal = (sig: NodeJS.Signals) => {
    controller.abort(new Error(`Received ${sig}`));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const dispose = async () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await service.close();
    await logger.close();
    await Promise.all([drainStream(process.stdout), drainStream(process.stderr)]);
  };

  return {
    mirrorPath,
    service,
    signal: controller.signal,
    dispose,
  };
}
