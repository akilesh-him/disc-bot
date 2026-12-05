'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Build artefacts and VCS metadata are never part of a static site.
const SKIP_DIRECTORIES = new Set([
  '.git',
  '.github',
  '.wrangler',
  '.wasmer',
  '.build',
  'node_modules',
]);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
// `dist` is verified for the Abyss source (wrangler.jsonc `pages_build_output_dir`
// and firebase.json `hosting.public` both point at ./dist); the rest are common
// framework defaults so a different generator still works.
const DEFAULT_CANDIDATES = ['dist', 'build', 'out', 'public', '.output/public'];

/**
 * Reads every published file of a built site into memory.
 *
 * Returns `{ root, files, totalBytes }` where each file path is relative to
 * `directory` and uses forward slashes (for example `assets/app.js`).
 */
function collectBuildFiles(directory, options = {}) {
  const {
    maxFiles = DEFAULT_MAX_FILES,
    maxBytes = DEFAULT_MAX_BYTES,
    requireIndexHtml = true,
  } = options;

  if (!directory) {
    throw new Error('A build directory is required to collect a static site.');
  }

  const root = path.resolve(directory);
  let stats;
  try {
    stats = fs.statSync(root);
  } catch {
    throw new Error(`The build directory does not exist: ${root}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`The build output is not a directory: ${root}`);
  }

  const files = [];
  let totalBytes = 0;

  const walk = (directoryPath) => {
    const entries = fs
      .readdirSync(directoryPath, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const full = path.join(directoryPath, entry.name);

      // Symlinks could escape the build directory, so they are skipped.
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        walk(full);
        continue;
      }

      if (!entry.isFile() || SKIP_FILES.has(entry.name)) continue;

      const data = fs.readFileSync(full);
      if (files.length >= maxFiles) {
        throw new Error(`The build contains more than ${maxFiles} files.`);
      }
      totalBytes += data.length;
      if (totalBytes > maxBytes) {
        throw new Error(`The build is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      }

      files.push({
        path: path.relative(root, full).split(path.sep).join('/'),
        data,
      });
    }
  };

  walk(root);

  if (files.length === 0) {
    throw new Error(`The build directory is empty: ${root}`);
  }
  if (requireIndexHtml && !files.some((file) => file.path === 'index.html')) {
    throw new Error(`The build is missing index.html: ${root}`);
  }

  // Plain byte order (not localeCompare) so the manifest and upload order are
  // identical on every machine.
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root, files, totalBytes };
}

/** Finds the first candidate output directory that contains an `index.html`. */
function detectBuildDir({ root = process.cwd(), candidates = DEFAULT_CANDIDATES } = {}) {
  for (const candidate of candidates) {
    const directory = path.resolve(root, candidate);
    try {
      if (!fs.statSync(directory).isDirectory()) continue;
      if (!fs.existsSync(path.join(directory, 'index.html'))) continue;
      return directory;
    } catch {
      // Missing candidate: keep looking.
    }
  }
  return null;
}

module.exports = {
  collectBuildFiles,
  detectBuildDir,
  DEFAULT_CANDIDATES,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_BYTES,
};
