'use strict';
/**
 * Tiny in-memory IP rate limiter (no dependencies). Suitable for a single-node app.
 * Usage:  router.post('/x', rateLimit({ max: 10, windowMs: 60000, key: 'x' }), handler)
 */
function clientIp(req) {
  const direct = String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
  const isLocalProxy = direct === '127.0.0.1' || direct === '::1';
  if (process.env.TRUST_PROXY === '1' || isLocalProxy) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return direct;
}

function rateLimit({ windowMs = 60000, max = 30, key = 'rl', message } = {}) {
  const hits = new Map();
  return function (req, res, next) {
    const now = Date.now();
    const k = key + ':' + clientIp(req);
    let e = hits.get(k);
    if (!e || now > e.reset) { e = { count: 0, reset: now + windowMs }; hits.set(k, e); }
    e.count++;
    if (e.count > max) {
      res.set('Retry-After', Math.ceil((e.reset - now) / 1000));
      return res.status(429).json({ error: message || 'Too many requests. Please slow down and try again shortly.' });
    }
    if (hits.size > 5000) { for (const [kk, vv] of hits) if (now > vv.reset) hits.delete(kk); } // opportunistic cleanup
    next();
  };
}

module.exports = { rateLimit, clientIp };
