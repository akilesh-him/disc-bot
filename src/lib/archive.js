'use strict';

const JSZip = require('jszip');
const { DeployError } = require('./errors');

const MAX_FILES = 1_000;
const MAX_UNCOMPRESSED_BYTES = 40 * 1024 * 1024;

const IGNORED_DIRECTORIES = new Set(['__MACOSX', '.git', '.svn']);
const IGNORED_FILENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function normalizeEntryPath(rawPath) {
  let value = String(rawPath ?? '').replace(/\\/g, '/').trim();
  value = value.replace(/^\.\//, '');

  if (!value || value.startsWith('/') || value.includes('\0')) return null;

  const segments = value.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  if (segments.some((segment) => IGNORED_DIRECTORIES.has(segment))) return null;
  if (IGNORED_FILENAMES.has(segments[segments.length - 1])) return null;
  if (segments[segments.length - 1].startsWith('._')) return null;

  const normalized = segments.join('/');
  return normalized.length > 200 ? null : normalized;
}

function isSymlink(entry) {
  const mode = entry?.unixPermissions;
  return typeof mode === 'number' && (mode & 0o170000) === 0o120000;
}

/** Drops a single shared wrapper folder, e.g. GitHub's `my-site-main/`. */
function stripCommonRoot(files) {
  if (files.has('index.html')) return files;

  const paths = [...files.keys()];
  const segments = paths.map((filePath) => filePath.split('/'));
  if (segments.length === 0 || segments.some((parts) => parts.length < 2)) return files;

  const root = segments[0][0];
  if (!segments.every((parts) => parts[0] === root)) return files;

  const stripped = new Map();
  for (const [filePath, data] of files) {
    stripped.set(filePath.slice(root.length + 1), data);
  }
  return stripped;
}

/** Guarantees an index.html at the site root. */
function ensureIndex(files) {
  if (files.has('index.html')) return files;

  const rootHtmlFiles = [...files.keys()].filter(
    (filePath) => !filePath.includes('/') && /\.html?$/i.test(filePath),
  );

  const indexLike = rootHtmlFiles.find((filePath) => /^index\.html?$/i.test(filePath));
  const candidate = indexLike || (rootHtmlFiles.length === 1 ? rootHtmlFiles[0] : null);

  if (!candidate) {
    throw new DeployError('The upload must contain an `index.html` file at the root of the site.');
  }

  const data = files.get(candidate);
  files.delete(candidate);
  files.set('index.html', data);
  return files;
}

function finalize(files) {
  const normalized = stripCommonRoot(files);
  ensureIndex(normalized);

  return [...normalized.entries()]
    .map(([filePath, data]) => ({ path: filePath, data }))
    .sort((a, b) => {
      if (a.path === 'index.html') return -1;
      if (b.path === 'index.html') return 1;
      return a.path.localeCompare(b.path);
    });
}

/**
 * Extracts a static site entirely in memory. A single .html upload becomes
 * index.html; a .zip is expanded with path-traversal, symlink, file-count and
 * uncompressed-size protections.
 *
 * @param {Buffer} buffer
 * @param {string} fileName
 * @returns {Promise<Array<{path: string, data: Buffer}>>}
 */
async function extractSiteFiles(buffer, fileName) {
  const lowerName = String(fileName || '').toLowerCase();

  if (lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
    return [{ path: 'index.html', data: Buffer.from(buffer) }];
  }

  if (!lowerName.endsWith('.zip')) {
    throw new DeployError('Attach a single `.html` file or a `.zip` archive of your static site.');
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(buffer, { checkCRC32: false, createFolders: false });
  } catch (error) {
    throw new DeployError('That ZIP archive could not be read. Re-create it and try again.', {
      cause: error,
    });
  }

  const files = new Map();
  let totalBytes = 0;
  let declaredBytes = 0;

  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;

    const entryPath = normalizeEntryPath(entry.name);
    if (!entryPath) continue;
    if (isSymlink(entry)) continue;

    const declaredSize = Number(entry?._data?.uncompressedSize);
    if (Number.isFinite(declaredSize) && declaredSize >= 0) {
      declaredBytes += declaredSize;
      if (declaredBytes > MAX_UNCOMPRESSED_BYTES) {
        throw new DeployError(
          `The archive expands to more than ${Math.round(MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MB.`,
        );
      }
    }

    if (files.size >= MAX_FILES) {
      throw new DeployError(`The archive contains more than ${MAX_FILES} files.`);
    }

    let data;
    try {
      data = Buffer.from(await entry.async('uint8array'));
    } catch (error) {
      throw new DeployError(`Could not read \`${entryPath}\` from the ZIP archive.`, {
        cause: error,
      });
    }

    totalBytes += data.length;
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new DeployError(
        `The archive expands to more than ${Math.round(MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MB.`,
      );
    }

    files.set(entryPath, data);
  }

  if (files.size === 0) {
    throw new DeployError('The ZIP archive does not contain any usable files.');
  }

  return finalize(files);
}

module.exports = { extractSiteFiles, normalizeEntryPath, MAX_FILES, MAX_UNCOMPRESSED_BYTES };
