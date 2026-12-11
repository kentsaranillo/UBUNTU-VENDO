'use strict';
// Offload uploaded media (photos, selfies, chat attachments, proofs) to files on disk
// instead of storing base64 inline in the DB. The DB keeps only a short /uploads/... URL,
// which the frontends already use directly as <img src>, so display needs no changes.
// Files get unguessable random names and are served as static content (see server.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Keep uploads outside the application drive when UPLOADS_DIR is configured.
// URLs remain /uploads/... so moving storage does not invalidate database records.
const ROOT = path.resolve(process.env.UPLOADS_DIR || path.join(__dirname, '..', 'uploads'));
const CATS = new Set(['tickets', 'selfies', 'profiles', 'chat', 'proofs', 'osp', 'misc']);
const EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'audio/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'video/webm': 'webm', 'application/pdf': 'pdf',
};
const IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']);
const DOCUMENT_MIMES = Object.freeze([...IMAGE_MIMES, 'application/pdf']);

class MediaValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MediaValidationError';
    this.statusCode = 400;
  }
}

function mediaError(message) { throw new MediaValidationError(message); }

function hasMagic(mime, buf) {
  if (mime === 'image/jpeg' || mime === 'image/jpg') return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/png') return buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (mime === 'image/gif') return buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'));
  if (mime === 'image/webp') return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (mime === 'application/pdf') return buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
  if (mime === 'audio/webm' || mime === 'video/webm') return buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
  if (mime === 'audio/mpeg') return (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') || (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);
  if (mime === 'audio/mp4') return buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
  return false;
}

// Decode and verify a base64 data URI. The declared MIME type must be supported,
// allowed by the calling route, and agree with the file's signature bytes.
function validateDataUri(dataUri, options = {}) {
  if (!dataUri || typeof dataUri !== 'string') mediaError('Attach a valid file');
  const m = /^data:([^;,]+);base64,([a-z0-9+/]*={0,2})$/i.exec(dataUri);
  if (!m) mediaError('Malformed base64 file');
  const mime = m[1].toLowerCase();
  if (!EXT[mime]) mediaError('Unsupported file type');
  const allowed = options.allowed ? new Set(options.allowed) : null;
  if (allowed && !allowed.has(mime)) mediaError('File type is not allowed here');
  const payload = m[2];
  if (!payload || payload.length % 4 === 1) mediaError('Malformed base64 file');
  let buf;
  try { buf = Buffer.from(payload, 'base64'); } catch (_) { mediaError('Malformed base64 file'); }
  if (!buf.length) mediaError('File is empty');
  const normalized = payload.replace(/=+$/, '');
  if (buf.toString('base64').replace(/=+$/, '') !== normalized) mediaError('Malformed base64 file');
  if (options.maxBytes && buf.length > options.maxBytes) mediaError('File is too large');
  if (!hasMagic(mime, buf)) mediaError('File content does not match its declared type');
  return { mime, ext: EXT[mime], buf, size: buf.length };
}

function ensureDir(cat) { const d = path.join(ROOT, cat); fs.mkdirSync(d, { recursive: true }); return d; }

// Save a `data:` URI to disk and return a public URL path. Anything that isn't a base64
// data URI (already a URL, blank, plain text) is returned unchanged — so this is safe to
// wrap around any stored value idempotently.
function save(dataUri, cat = 'misc', options = {}) {
  if (!dataUri || typeof dataUri !== 'string' || !dataUri.startsWith('data:')) return dataUri;
  const c = CATS.has(cat) ? cat : 'misc';
  const { ext, buf } = validateDataUri(dataUri, options);
  const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
  ensureDir(c);
  fs.writeFileSync(path.join(ROOT, c, name), buf);
  return '/uploads/' + c + '/' + name;
}

// Best-effort delete of a previously stored file, given its /uploads/... URL.
function remove(url) {
  try {
    if (url && typeof url === 'string' && url.startsWith('/uploads/')) {
      const rel = url.replace(/^\/uploads\//, '').replace(/\.\.+/g, '');
      const p = path.join(ROOT, rel);
      if (p.startsWith(ROOT) && fs.existsSync(p)) fs.unlinkSync(p);
    }
  } catch (_) {}
}

module.exports = {
  save, remove, validateDataUri, MediaValidationError,
  IMAGE_MIMES, DOCUMENT_MIMES, ROOT, ensureDir,
};
