/**
 * @fileoverview Image origins shared by the attachment service and the gallery sandbox.
 * @module services/met/image-url
 */

/** The Met serves renditions directly and redirects between these origins. */
export const IMAGE_ORIGINS = [
  'https://images.metmuseum.org',
  'https://images2.metmuseum.org',
] as const;

/** Catalog URLs must stand alone. Only a redirect can resolve against a prior request. */
export function metImageUrl(value: string, base?: URL): URL | null {
  const url = URL.parse(value, base);
  return url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    IMAGE_ORIGINS.some((origin) => origin === url.origin)
    ? url
    : null;
}
