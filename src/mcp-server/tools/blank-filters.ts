/**
 * @fileoverview Shared blank-filter validation and normalization for
 * met_search_collections and met_open_explorer (#72). Form-based clients submit
 * unused optional filters as `""`, `[]`, or `[""]`; under
 * MET_BLANK_FILTERS_AS_UNSET=true (the default), those read as unset and are
 * counted on `met.filter.blank_unset`. Whitespace-only values (`"   "`,
 * `["   "]`) are rejected in both modes, and MET_BLANK_FILTERS_AS_UNSET=false
 * restores the strict `#13` rejections.
 * @module mcp-server/tools/blank-filters
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { activeServerConfig } from '@/config/server-config.js';

/** The tools whose optional `medium` and `geoLocation` filters normalize form blanks in the handler. */
type BlankFilterTool = 'met_open_explorer' | 'met_search_collections';

/** Filter fields normalized by the handler when submitted as form blanks. */
export type BlankFilterField = 'medium' | 'geoLocation';

/** Optional `medium` and `geoLocation` slice of a search or explorer input. */
export interface OptionalFilterInput {
  geoLocation?: string[] | undefined;
  medium?: string | undefined;
}

/** Discriminated result of validating and normalizing optional `medium` and `geoLocation` filters. */
export type BlankFilterResolution =
  | {
      geoLocation: string[] | undefined;
      medium: string | undefined;
      ok: true;
      unsetFields: readonly BlankFilterField[];
    }
  | {
      message: string;
      ok: false;
    };

/** True when `geoLocation` carries an empty form value (`[]` or `[""]`), never `["   "]` or a multi-element list. */
export function isBlankGeoLocation(geoLocation: readonly string[] | undefined): boolean {
  return (
    geoLocation !== undefined &&
    (geoLocation.length === 0 || (geoLocation.length === 1 && geoLocation[0] === ''))
  );
}

/**
 * Schema-refinement predicate for `met_open_explorer`'s text filters (`q`,
 * `medium`, `geoLocation`). Always rejects whitespace-only strings and
 * whitespace-only location entries; admits form-blank `medium: ""` and
 * `geoLocation: []` / `[""]` only when `MET_BLANK_FILTERS_AS_UNSET` is on.
 */
export function hasValidExplorerTextFilters({
  q,
  medium,
  geoLocation,
}: {
  geoLocation?: readonly string[] | undefined;
  medium?: string | undefined;
  q?: string | undefined;
}): boolean {
  const allowBlank = activeServerConfig().blankFiltersAsUnset;
  const okQ = q?.trim() !== '';
  const okMedium = (allowBlank && medium === '') || medium?.trim() !== '';
  const okGeo =
    geoLocation === undefined ||
    (allowBlank && isBlankGeoLocation(geoLocation)) ||
    (geoLocation[0]?.trim() ?? '') !== '';
  return okQ && okMedium && okGeo;
}

/** Identify which optional filters carry a form-blank value that normalizes to unset when allowed. */
function normalizedOptionalFilters(
  input: OptionalFilterInput,
  allowBlank: boolean,
): {
  geoLocation: string[] | undefined;
  medium: string | undefined;
  unsetFields: BlankFilterField[];
} {
  const unsetFields: BlankFilterField[] = [];
  let { medium, geoLocation } = input;
  if (allowBlank && medium === '') {
    medium = undefined;
    unsetFields.push('medium');
  }
  if (allowBlank && isBlankGeoLocation(geoLocation)) {
    geoLocation = undefined;
    unsetFields.push('geoLocation');
  }
  return { medium, geoLocation, unsetFields };
}

/**
 * Validate and normalize optional `medium` and `geoLocation` filters against
 * `activeServerConfig().blankFiltersAsUnset` without emitting telemetry yet,
 * so callers with later validation checks (such as `departmentId`) can defer
 * `recordBlankFiltersUnset` until every check passes.
 */
export function resolveBlankFilters(input: OptionalFilterInput): BlankFilterResolution {
  const { medium, geoLocation, unsetFields } = normalizedOptionalFilters(
    input,
    activeServerConfig().blankFiltersAsUnset,
  );
  if (medium !== undefined && medium.trim() === '') {
    return {
      ok: false,
      message: 'medium is blank — supply an object type such as "Paintings", or omit the filter.',
    };
  }
  if (geoLocation !== undefined) {
    if (geoLocation.length === 0) {
      return {
        ok: false,
        message:
          'geoLocation is an empty array — supply at least one location, or omit the filter.',
      };
    }
    if (geoLocation.some((location) => location.trim() === '')) {
      return {
        ok: false,
        message:
          'geoLocation contains a blank entry — every value must be a non-blank location name.',
      };
    }
  }
  return { ok: true, medium, geoLocation, unsetFields };
}

/** Created on the first normalization: the global meter is a no-op until `createApp()` starts OTel, after `setup()`. */
let blankUnsetCounter: ReturnType<typeof createCounter> | undefined;

/**
 * Emit a debug log and increment `met.filter.blank_unset` once per call when
 * one or more form-blank filters were normalized to unset. No-op when
 * `unsetFields` is empty.
 */
export function recordBlankFiltersUnset(
  unsetFields: readonly BlankFilterField[],
  tool: BlankFilterTool,
  ctx: Pick<Context, 'log'>,
): void {
  if (unsetFields.length === 0) return;
  ctx.log.debug('Normalized blank optional filters to unset', {
    tool,
    fields: [...unsetFields],
  });
  blankUnsetCounter ??= createCounter(
    'met.filter.blank_unset',
    'Tool calls with blank optional filters normalized to unset',
    '{calls}',
  );
  blankUnsetCounter.add(1, { [ATTR_MCP_TOOL_NAME]: tool });
}

/**
 * Omit form-blank `medium` and `geoLocation` keys from an already-validated
 * `met_open_explorer` input, emitting the debug log and counter when anything
 * was stripped.
 */
export function omitBlankFilters<T extends OptionalFilterInput>(
  input: T,
  tool: BlankFilterTool,
  ctx: Pick<Context, 'log'>,
): Omit<T, 'medium' | 'geoLocation'> & OptionalFilterInput {
  const { medium, geoLocation, unsetFields } = normalizedOptionalFilters(
    input,
    activeServerConfig().blankFiltersAsUnset,
  );
  if (unsetFields.length === 0) return input;
  recordBlankFiltersUnset(unsetFields, tool, ctx);
  const { medium: _medium, geoLocation: _geoLocation, ...rest } = input;
  return {
    ...rest,
    ...(medium !== undefined && { medium }),
    ...(geoLocation !== undefined && { geoLocation }),
  };
}
