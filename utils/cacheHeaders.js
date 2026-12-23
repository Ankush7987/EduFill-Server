'use strict';

/**
 * Applies CDN / browser caching headers safely:
 * - Anonymous public requests get CDN `s-maxage` + `stale-while-revalidate`.
 * - Authenticated requests (when `varyAuth` is true and Bearer token/user exists)
 *   get `private, no-cache` so user-specific flags like `isSaved` are never shared.
 */
function applyPublicEdgeCache(
  req,
  res,
  { maxAgeSec = 120, sMaxAgeSec = 300, swrSec = 1800, varyAuth = false } = {}
) {
  if (typeof res?.setHeader !== 'function') return;
  if (varyAuth) {
    res.setHeader('Vary', 'Authorization');
  }

  const hasAuthContext = Boolean(
    req?.user?.uid ||
      (req?.headers?.authorization && String(req.headers.authorization).trim())
  );

  if (varyAuth && hasAuthContext) {
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    return;
  }

  res.setHeader(
    'Cache-Control',
    `public, max-age=${maxAgeSec}, s-maxage=${sMaxAgeSec}, stale-while-revalidate=${swrSec}`
  );
}

module.exports = { applyPublicEdgeCache };
