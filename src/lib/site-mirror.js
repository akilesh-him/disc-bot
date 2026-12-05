'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_CONCURRENCY = 16;
const FETCH_TIMEOUT_MS = 90_000;
const MAX_BYTES = 120 * 1024 * 1024;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

const EXTENSION_SOURCE =
  '\\.(?:js|mjs|cjs|css|json|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|wasm|iso|part\\d+|html?|webmanifest|txt|xml|mp4|webm|mp3|ogg|wav|flac|zip|apk|epw|dat|bin|glb|gltf|obj|mtl|unityweb|data|mem|symbols)(?:[?#].*)?';

function refsFromHtml(text) {
  const refs = [];
  for (const match of text.matchAll(/(?:src|href|poster|data-src|data-href|data-url|content)="([^"]+)"/gi)) {
    refs.push(match[1]);
  }
  for (const match of text.matchAll(/srcset="([^"]+)"/gi)) {
    for (const part of match[1].split(',')) refs.push(part.trim().split(/\s+/)[0]);
  }
  for (const match of text.matchAll(/url\((['"]?)([^'")]+)\1\)/gi)) refs.push(match[2]);
  return refs;
}

function refsFromCss(text) {
  const refs = [];
  for (const match of text.matchAll(/url\((['"]?)([^'")]+)\1\)/gi)) refs.push(match[2]);
  for (const match of text.matchAll(/@import\s+(?:url\()?['"]?([^'")\s]+)['"]?\)?/gi)) refs.push(match[1]);
  return refs;
}

function refsFromJs(text) {
  const refs = [];
  for (const match of text.matchAll(/(?:from|import|export)\s*\(?\s*['"]([^'"]+)['"]/g)) refs.push(match[1]);
  for (const match of text.matchAll(/new\s+URL\s*\(\s*['"]([^'"]+)['"]/g)) refs.push(match[1]);
  for (const match of text.matchAll(/fetch\s*\(\s*['"]([^'"]+)['"]/g)) refs.push(match[1]);
  for (const match of text.matchAll(new RegExp(`['"]([^'"\\s]+${EXTENSION_SOURCE})['"]`, 'g'))) refs.push(match[1]);
  return refs;
}

function refsFromJson(text) {
  const refs = [];
  for (const match of text.matchAll(new RegExp(`"([^"]+${EXTENSION_SOURCE})"`, 'g'))) refs.push(match[1]);
  return refs;
}

// A single-page app answers unknown paths with the shell document. Saving those
// copies as real files would multiply the snapshot for no benefit.
function isSpaShell(pathname, contentType, buffer) {
  if (pathname === '/' || /\.html?$/i.test(pathname)) return false;
  if (!contentType.includes('text/html')) return false;
  return /id="ubg-root"|<!doctype html/i.test(buffer.toString('utf8', 0, 4096));
}

function refsFor(pathname, contentType, text) {
  if (contentType.includes('text/html') || /\.html?$/i.test(pathname)) return refsFromHtml(text);
  if (contentType.includes('text/css') || /\.css$/i.test(pathname)) return refsFromCss(text);
  if (/\.(?:js|mjs|cjs)$/i.test(pathname) || contentType.includes('javascript')) return refsFromJs(text);
  if (contentType.includes('application/json') || /\.json$/i.test(pathname)) return refsFromJson(text);
  return [];
}

function isScript(pathname, contentType) {
  return /\.(?:js|mjs|cjs)$/i.test(pathname) || contentType.includes('javascript');
}

/**
 * Crawls a static site into memory (optionally writing it to `outDir`).
 *
 * Returns `{ base, files, failures, totalBytes }`; every file path is relative
 * to the site root (for example `index.html`, `assets/app.js`).
 */
async function mirrorSite({
  sourceUrl,
  seedPaths = [],
  outDir = null,
  concurrency = DEFAULT_CONCURRENCY,
  onProgress = null,
  // Bundled scripts mention hundreds of unrelated paths, so a full crawl of a
  // large SPA explodes into tens of thousands of requests. The scheduled deploy
  // disables JS-origin discovery and relies on the persisted seed list instead.
  followJsReferences = true,
} = {}) {
  if (!sourceUrl) throw new Error('A source URL is required to mirror a site.');

  const base = String(sourceUrl).trim().replace(/\/+$/, '');
  const origin = new URL(base).origin;
  const seen = new Set();
  const queue = [];
  const failures = [];
  const files = [];
  let totalBytes = 0;

  function normalize(ref, baseUrl) {
    if (!ref) return null;
    let value = String(ref).trim().replaceAll('&amp;', '&');
    if (!value || value.startsWith('#') || /^(?:data|blob|mailto|javascript|tel):/i.test(value)) return null;
    if (value.startsWith('//')) value = `https:${value}`;

    let url;
    try {
      url = new URL(value, baseUrl || `${base}/`);
    } catch {
      return null;
    }
    if (url.origin !== origin) return null;

    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      pathname = url.pathname;
    }
    if (!pathname.startsWith('/') || pathname.includes('\0')) return null;
    if (pathname.split('/').some((segment) => segment === '..')) return null;
    if (pathname.endsWith('/')) pathname += 'index.html';
    return pathname;
  }

  function add(ref, baseUrl) {
    const pathname = normalize(ref, baseUrl);
    if (!pathname || seen.has(pathname)) return;
    seen.add(pathname);
    queue.push(pathname);
  }

  async function fetchBuffer(pathname) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(`${base}${pathname}`, {
          redirect: 'follow',
          headers: { 'user-agent': 'abyss-sync/1.0' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          if (response.status === 404) return null;
          throw new Error(`HTTP ${response.status}`);
        }
        const declared = Number(response.headers.get('content-length') || 0);
        if (declared > MAX_BYTES) throw new Error(`too large: ${declared}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > MAX_BYTES) throw new Error(`too large: ${buffer.length}`);
        return { buffer, contentType: response.headers.get('content-type') || '' };
      } catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async function save(pathname, buffer) {
    const relative = pathname.replace(/^\/+/, '');
    files.push({ path: relative, data: buffer });
    totalBytes += buffer.length;

    if (outDir) {
      const target = path.join(outDir, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, buffer);
    }

    if (onProgress && files.length % 100 === 0) {
      onProgress({ mirrored: files.length, queued: queue.length, bytes: totalBytes });
    }
  }

  async function processOne(pathname) {
    let result;
    try {
      result = await fetchBuffer(pathname);
    } catch (error) {
      failures.push({ path: pathname, error: error?.message || String(error) });
      return;
    }
    if (!result) return;

    const { buffer, contentType } = result;
    if (isSpaShell(pathname, contentType, buffer)) return;

    await save(pathname, buffer);

    if (buffer.length > MAX_TEXT_BYTES) return;
    if (!followJsReferences && isScript(pathname, contentType)) return;

    const text = buffer.toString('utf8');
    for (const ref of refsFor(pathname, contentType, text)) {
      add(ref, `${base}${pathname}`);
    }
  }

  async function worker() {
    while (queue.length > 0) {
      const pathname = queue.shift();
      await processOne(pathname).catch((error) => {
        failures.push({ path: pathname, error: String(error) });
      });
    }
  }

  if (outDir) await fs.mkdir(outDir, { recursive: true });
  add('/', `${base}/`);
  add('/sw.js', `${base}/`);
  for (const entry of seedPaths) add(entry, `${base}/`);

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { base, files, failures, totalBytes };
}

module.exports = { mirrorSite, isSpaShell, isScript, refsFor };
