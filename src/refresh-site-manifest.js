'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { pagesAssetHash } = require('./lib/hash');

const distArgument = process.argv[2] || process.env.SITE_DIST_DIR || '';
if (!distArgument) {
  console.error('Usage: npm run site:manifest -- <dist-directory>');
  process.exit(1);
}

const dist = path.resolve(distArgument);
if (!fs.existsSync(dist) || !fs.statSync(dist).isDirectory()) {
  console.error(`Not a directory: ${dist}`);
  process.exit(1);
}

const manifest = {};
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      const relative = path.relative(dist, full).split(path.sep).join('/');
      manifest[`/${relative}`] = pagesAssetHash(relative, fs.readFileSync(full));
    }
  }
}
walk(dist);

if (Object.keys(manifest).length === 0) {
  console.error(`No files found in ${dist}`);
  process.exit(1);
}

const output = {
  projectName: (process.env.SITE_PROJECT_NAME || 'abyss-cc').trim(),
  branch: (process.env.SITE_BRANCH || 'main').trim(),
  source: process.env.SITE_SOURCE || undefined,
  generatedAt: new Date().toISOString(),
  manifest,
};

const file = path.resolve(
  process.env.SITE_MANIFEST_PATH || path.join(__dirname, '..', 'data', 'abyss-cc-manifest.json'),
);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(output));

console.log(`Wrote ${Object.keys(manifest).length} entries to ${file}`);
