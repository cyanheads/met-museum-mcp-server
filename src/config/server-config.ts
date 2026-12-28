/**
 * @fileoverview Server-specific configuration for the Met Museum MCP server.
 * @module config/server-config
 */

import { type InputHandlingOptions, z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { validate as isValidCron } from 'node-cron';

/** The largest delay a timer accepts; past it, the timer overflows and fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Default schedule for automatic HTTP mirror refreshes: Mondays at 15:00 in the
 * host's time zone, which is UTC in the Docker image. In UTC that is about two
 * hours after the Met's weekly Monday Open Access CSV commit (~13:06 UTC).
 */
export const DEFAULT_MIRROR_REFRESH_CRON = '0 15 * * 1';

/** Case-insensitive tokens that disable scheduled HTTP mirror refreshes. */
const MIRROR_REFRESH_DISABLED = new Set(['off', 'false', 'disabled']);

const ServerConfigSchema = z.object({
  baseUrl: z
    .string()
    .url()
    .default('https://collectionapi.metmuseum.org/public/collection')
    .describe(
      'Met Collection API root; each endpoint appends its own version (/v1.1/search, /v1/objects, /v1/departments). A value ending in /v1 or /v1.1 is read as its root. Override for local stubs in tests.',
    ),
  requestTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_TIMER_DELAY_MS)
    .default(10_000)
    .describe('Per-request timeout in milliseconds.'),
  callDeadlineMs: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_TIMER_DELAY_MS)
    .default(30_000)
    .describe(
      "Wall-clock budget in milliseconds for one tool call, shared by every Met API request the call makes — retries and backoff included. Each request's timeout is capped by what remains of it.",
    ),
  batchConcurrency: z.coerce
    .number()
    .int()
    .min(1)
    .max(20)
    .default(5)
    .describe('Max parallel fetches in met_get_object.'),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe(
      'Reads a limit above the 500-ID page on met_search_collections and met_list_objects as a 500-ID page, with a notice to continue from nextOffset, instead of rejecting it. False advertises and enforces 500 as the schema maximum.',
    ),
  blankFiltersAsUnset: z
    .stringbool()
    .default(true)
    .describe(
      'Reads form-submitted blank optional filters ("", [], [""]) as unset on read-only tools instead of rejecting them. False restores strict rejection for blank optional filters.',
    ),
  mirrorPath: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Filesystem path to the local SQLite mirror of the Met Open Access CSV. When unset, the mirror is disabled and no SQLite file is opened or created.',
    ),
  mirrorRefreshCron: z
    .string()
    .trim()
    .min(1)
    .default(DEFAULT_MIRROR_REFRESH_CRON)
    .transform((value, ctx) => {
      if (MIRROR_REFRESH_DISABLED.has(value.toLowerCase())) return;
      if (!isValidCron(value)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid cron expression "${value}". Pass a valid 5- or 6-field cron expression, or "off", "false", or "disabled" to disable scheduled HTTP mirror refresh.`,
        });
        return z.NEVER;
      }
      return value;
    })
    .describe(
      'Cron schedule for automatic HTTP mirror refreshes (default "0 15 * * 1", Mondays 15:00), read in the host\'s time zone. Set to "off", "false", or "disabled" to disable scheduled refreshes when MET_MIRROR_PATH is set. Ignored on stdio.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

/** Every field at its default: the config before `setup()` parses the environment. */
const SCHEMA_DEFAULTS: ServerConfig = ServerConfigSchema.parse({});

let _config: ServerConfig | undefined;

/**
 * The server config, parsed from the environment once. `setup()` reaches it
 * first, through `initMetService()`, after `createApp()` has loaded `.env`, so
 * an invalid value stops startup with the banner naming the variable. Never
 * call it at module import: a `ConfigurationError` thrown there exits on a raw
 * stack trace, and under Node `.env` is not loaded yet.
 */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    baseUrl: 'MET_BASE_URL',
    requestTimeoutMs: 'MET_REQUEST_TIMEOUT_MS',
    callDeadlineMs: 'MET_CALL_DEADLINE_MS',
    batchConcurrency: 'MET_BATCH_CONCURRENCY',
    clampLimits: 'MET_CLAMP_LIMITS',
    blankFiltersAsUnset: 'MET_BLANK_FILTERS_AS_UNSET',
    mirrorPath: 'MET_MIRROR_PATH',
    mirrorRefreshCron: 'MET_MIRROR_REFRESH_CRON',
  });
  return _config;
}

/**
 * The config an input schema reads when it validates or is emitted: what
 * `getServerConfig()` parsed, or the schema defaults before it runs. Never
 * parses the environment, since `tool()` emits every input schema when its
 * definition module is imported.
 */
export function activeServerConfig(): ServerConfig {
  return _config ?? SCHEMA_DEFAULTS;
}

/**
 * Server-level input switches passed to `createApp({ input })` and
 * `runToolContract(..., { input })`. Getter-backed so `blankAsUnset` reads
 * `activeServerConfig()` on each call after `setup()`, never at module import.
 */
export const serverInputOptions: InputHandlingOptions = {
  get blankAsUnset() {
    return activeServerConfig().blankFiltersAsUnset;
  },
};
