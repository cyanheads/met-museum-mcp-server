/**
 * @fileoverview MET_CLAMP_LIMITS (#57), MET_BLANK_FILTERS_AS_UNSET (#72),
 * `activeServerConfig()`, and `serverInputOptions`, the reads an input schema
 * and `createApp({ input })` make: the parsed config once `getServerConfig()`
 * has run in `setup()`, the schema defaults before then, never the environment.
 * @module tests/config/server-config.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

/** A fresh config module with optional env overrides stubbed. */
async function loadConfig(
  clampLimits: string | undefined,
  blankFiltersAsUnset?: string | undefined,
  extraEnv?: Record<string, string | undefined>,
) {
  vi.resetModules();
  vi.stubEnv('MET_CLAMP_LIMITS', clampLimits);
  if (blankFiltersAsUnset !== undefined) {
    vi.stubEnv('MET_BLANK_FILTERS_AS_UNSET', blankFiltersAsUnset);
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      vi.stubEnv(key, value);
    }
  }
  return await import('@/config/server-config.js');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('MET_CLAMP_LIMITS', () => {
  it('defaults to true', async () => {
    const { getServerConfig } = await loadConfig(undefined);
    expect(getServerConfig().clampLimits).toBe(true);
  });

  it.each([
    ['false', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['true', true],
    ['1', true],
  ] as const)('reads %s as %s', async (value, expected) => {
    const { getServerConfig } = await loadConfig(value);
    expect(getServerConfig().clampLimits).toBe(expected);
  });

  it.each(['maybe', 'flase', '2'])('rejects %s, naming the variable', async (value) => {
    const { getServerConfig } = await loadConfig(value);
    expect(() => getServerConfig()).toThrow(/MET_CLAMP_LIMITS/);
  });
});

describe('MET_BLANK_FILTERS_AS_UNSET (#72)', () => {
  it('defaults to true', async () => {
    const { getServerConfig } = await loadConfig(undefined);
    expect(getServerConfig().blankFiltersAsUnset).toBe(true);
  });

  it.each([
    ['false', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['true', true],
    ['1', true],
  ] as const)('reads %s as %s', async (value, expected) => {
    const { getServerConfig } = await loadConfig(undefined, value);
    expect(getServerConfig().blankFiltersAsUnset).toBe(expected);
  });

  it.each(['maybe', 'flase', '2'])('rejects %s, naming the variable', async (value) => {
    const { getServerConfig } = await loadConfig(undefined, value);
    expect(() => getServerConfig()).toThrow(/MET_BLANK_FILTERS_AS_UNSET/);
  });
});

describe('activeServerConfig', () => {
  it('returns the schema defaults before getServerConfig() runs, without reading the environment', async () => {
    const { activeServerConfig } = await loadConfig('maybe', 'maybe');

    expect(activeServerConfig()).toMatchObject({
      clampLimits: true,
      blankFiltersAsUnset: true,
      batchConcurrency: 5,
    });
  });

  it('returns what getServerConfig() parsed once it has run', async () => {
    const { activeServerConfig, getServerConfig } = await loadConfig('false', 'false');

    expect(activeServerConfig().clampLimits).toBe(true);
    expect(activeServerConfig().blankFiltersAsUnset).toBe(true);
    getServerConfig();
    expect(activeServerConfig().clampLimits).toBe(false);
    expect(activeServerConfig().blankFiltersAsUnset).toBe(false);
  });
});

describe('serverInputOptions (#72)', () => {
  it('reads activeServerConfig().blankFiltersAsUnset dynamically without parsing env at import', async () => {
    const { getServerConfig, serverInputOptions } = await loadConfig(undefined, 'false');

    expect(serverInputOptions.blankAsUnset).toBe(true);
    getServerConfig();
    expect(serverInputOptions.blankAsUnset).toBe(false);
  });

  it('keeps the default before setup() even when MET_BLANK_FILTERS_AS_UNSET is invalid', async () => {
    const { getServerConfig, serverInputOptions } = await loadConfig(undefined, 'maybe');

    expect(serverInputOptions.blankAsUnset).toBe(true);
    expect(() => getServerConfig()).toThrow(/MET_BLANK_FILTERS_AS_UNSET/);
  });
});

describe('MET_MIRROR_PATH (#71)', () => {
  it('defaults to undefined when unset', async () => {
    const { getServerConfig } = await loadConfig(undefined, undefined, {
      MET_MIRROR_PATH: undefined,
    });
    expect(getServerConfig().mirrorPath).toBeUndefined();
  });

  it.each(['', '   ', `\${user_config.mirror_path}`])('treats %j as unset', async (value) => {
    const { getServerConfig } = await loadConfig(undefined, undefined, {
      MET_MIRROR_PATH: value,
    });
    expect(getServerConfig().mirrorPath).toBeUndefined();
  });

  it('trims and returns a configured filesystem path', async () => {
    const { getServerConfig } = await loadConfig(undefined, undefined, {
      MET_MIRROR_PATH: '  /var/data/met-mirror.sqlite  ',
    });
    expect(getServerConfig().mirrorPath).toBe('/var/data/met-mirror.sqlite');
  });
});

describe('MET_MIRROR_REFRESH_CRON (#71)', () => {
  it('defaults to Mondays at 15:00 UTC when unset or blank', async () => {
    const { DEFAULT_MIRROR_REFRESH_CRON, getServerConfig } = await loadConfig(
      undefined,
      undefined,
      { MET_MIRROR_REFRESH_CRON: undefined },
    );
    expect(DEFAULT_MIRROR_REFRESH_CRON).toBe('0 15 * * 1');
    expect(getServerConfig().mirrorRefreshCron).toBe('0 15 * * 1');

    const blank = await loadConfig(undefined, undefined, { MET_MIRROR_REFRESH_CRON: '' });
    expect(blank.getServerConfig().mirrorRefreshCron).toBe('0 15 * * 1');
  });

  it.each(['0 6 * * *', '30 14 * * 1', '0 0 15 * * 1'])(
    'accepts valid cron expression %s',
    async (expr) => {
      const { getServerConfig } = await loadConfig(undefined, undefined, {
        MET_MIRROR_REFRESH_CRON: expr,
      });
      expect(getServerConfig().mirrorRefreshCron).toBe(expr);
    },
  );

  it.each(['off', 'OFF', 'false', 'False', 'disabled', 'DISABLED'])(
    'disables scheduled refresh on %s',
    async (token) => {
      const { getServerConfig } = await loadConfig(undefined, undefined, {
        MET_MIRROR_REFRESH_CRON: token,
      });
      expect(getServerConfig().mirrorRefreshCron).toBeUndefined();
    },
  );

  it.each(['not a cron', '99 * * * *', '* * *'])(
    'rejects invalid cron %j, naming MET_MIRROR_REFRESH_CRON',
    async (value) => {
      const { getServerConfig } = await loadConfig(undefined, undefined, {
        MET_MIRROR_REFRESH_CRON: value,
      });
      expect(() => getServerConfig()).toThrow(/MET_MIRROR_REFRESH_CRON/);
    },
  );
});
