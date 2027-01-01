'use strict';
const { getClientIp } = require('./customer-auth');

/**
 * True Sliding-Window Rate Limiter (timestamp log per IP).
 * Unlike fixed-window counters, this prevents 2x burst spikes across minute boundaries.
 */
function createSlidingWindowLimiter({
  windowMs = 60_000,
  max = 18,
  message = 'تم تجاوز الحد المسموح من الطلبات، يرجى الانتظار قليلاً والمحاولة مرة أخرى.',
  skip = null,
  keyFn = null,
} = {}) {
  const buckets = new Map();

  // Periodic cleanup to prevent unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, stamps] of buckets.entries()) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length === 0) buckets.delete(key);
      else buckets.set(key, fresh);
    }
  }, Math.max(30_000, windowMs));
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  function middleware(req, res, next) {
    if (skip && skip(req)) return next();
    const key = keyFn ? keyFn(req) : getClientIp(req);
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = buckets.get(key) || [];
    const fresh = prev.filter((t) => t > cutoff);

    if (fresh.length >= max) {
      buckets.set(key, fresh);
      const retryAfterSeconds = Math.max(1, Math.ceil((fresh[0] + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      res.set('X-RateLimit-Limit', String(max));
      res.set('X-RateLimit-Remaining', '0');
      return res.status(429).json({
        error: message,
        retry_after_seconds: retryAfterSeconds,
      });
    }

    fresh.push(now);
    buckets.set(key, fresh);
    res.set('X-RateLimit-Limit', String(max));
    res.set('X-RateLimit-Remaining', String(Math.max(0, max - fresh.length)));
    return next();
  }

  middleware._buckets = buckets;
  return middleware;
}

module.exports = { createSlidingWindowLimiter };
