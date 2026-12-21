/**
 * @fileoverview Set CSP-safe validation before the app SDK constructs its schemas.
 * @module scripts/explorer/sandbox
 */
import { z } from 'zod';

z.config({ jitless: true });
