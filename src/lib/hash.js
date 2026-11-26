'use strict';

const path = require('node:path');
const { blake3 } = require('@noble/hashes/blake3');
const { bytesToHex } = require('@noble/hashes/utils');

/**
 * Cloudflare Pages direct-upload keys are BLAKE3(base64(contents) + extension),
 * truncated to 128 bits. This matches wrangler's hashFile(), which is what the
 * Pages API expects; a plain SHA-256 of the bytes uploads successfully but the
 * assets are never served.
 */
function pagesAssetHash(relativePath, data) {
  const extension = path.posix.extname(relativePath).slice(1);
  const base64 = Buffer.from(data).toString('base64');
  const digest = blake3(new TextEncoder().encode(base64 + extension));
  return bytesToHex(digest).slice(0, 32);
}

const MIME_TYPES = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  cjs: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  wasm: 'application/wasm',
  zip: 'application/zip',
};

function contentTypeFor(filePath) {
  const extension = path.posix.extname(filePath).slice(1).toLowerCase();
  return MIME_TYPES[extension] || 'application/octet-stream';
}

module.exports = { pagesAssetHash, contentTypeFor };
