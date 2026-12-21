/**
 * @fileoverview Static gallery with no remote script or API dependencies.
 * @module mcp-server/resources/definitions/met-open-explorer-ui.app-resource
 */
import { readFile } from 'node:fs/promises';
import { appResource, z } from '@cyanheads/mcp-ts-core';
import { IMAGE_ORIGINS } from '@/services/met/image-url.js';

export const metOpenExplorerUi = appResource('ui://met-open-explorer/app.html', {
  name: 'met-open-explorer-ui',
  title: 'Met Collection Explorer',
  description: 'Interactive gallery and object details for met_open_explorer.',
  params: z.object({}).describe('Fixed gallery with no parameters.'),
  _meta: { ui: { csp: { resourceDomains: [...IMAGE_ORIGINS] } } },
  handler() {
    return readFile(new URL('../../../explorer.html', import.meta.url), 'utf8');
  },
});
