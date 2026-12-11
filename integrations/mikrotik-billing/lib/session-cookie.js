'use strict';

// Shared session-cookie policy. HTTPS often terminates in a local cloudflared
// process, so forwarded scheme headers are trusted only from localhost unless
// TRUST_PROXY=1 explicitly enables another reverse proxy.
function directAddress(req) {
  return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}

function isSecureRequest(req) {
  if (process.env.SECURE_COOKIES === '1' || req.secure) return true;
  const ip = directAddress(req);
  if (process.env.TRUST_PROXY !== '1' && ip !== '127.0.0.1' && ip !== '::1') return false;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

function serialize(req, name, value, maxAge) {
  const parts = [
    `${name}=${encodeURIComponent(value || '')}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(Number(maxAge) || 0))}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function setSessionCookie(req, res, name, value, maxAge) {
  res.setHeader('Set-Cookie', serialize(req, name, value, maxAge));
}

function clearSessionCookie(req, res, name) {
  res.setHeader('Set-Cookie', serialize(req, name, '', 0));
}

module.exports = { setSessionCookie, clearSessionCookie, isSecureRequest, directAddress };
