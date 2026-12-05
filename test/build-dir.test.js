'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { collectBuildFiles, detectBuildDir } = require('../src/lib/build-dir');

function makeDirectory(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abyss-build-'));
  for (const [relative, contents] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return root;
}

test('collectBuildFiles reads the whole build with relative POSIX paths', () => {
  const root = makeDirectory({
    'index.html': '<!doctype html>',
    'assets/js/app.js': 'console.log(1)',
    '_headers': '/*\n  x-frame-options: SAMEORIGIN',
    '.well-known/security.txt': 'contact',
    'node_modules/pkg/index.js': 'ignored',
    '.git/config': 'ignored',
    '.DS_Store': 'ignored',
  });

  const { files, totalBytes, root: resolved } = collectBuildFiles(root);

  assert.equal(resolved, path.resolve(root));
  assert.deepEqual(
    files.map((file) => file.path),
    ['.well-known/security.txt', '_headers', 'assets/js/app.js', 'index.html'],
  );
  assert.ok(files.every((file) => Buffer.isBuffer(file.data)));
  assert.equal(totalBytes, files.reduce((sum, file) => sum + file.data.length, 0));
});

test('collectBuildFiles rejects a build without index.html', () => {
  const root = makeDirectory({ 'assets/app.js': 'x' });
  assert.throws(() => collectBuildFiles(root), /missing index\.html/);
});

test('collectBuildFiles rejects a missing or empty directory', () => {
  assert.throws(
    () => collectBuildFiles(path.join(os.tmpdir(), 'abyss-does-not-exist')),
    /does not exist/,
  );
  assert.throws(() => collectBuildFiles(makeDirectory({})), /empty/);
});

test('collectBuildFiles skips symlinks so they cannot escape the build', (t) => {
  const root = makeDirectory({ 'index.html': 'ok' });
  const outside = path.join(os.tmpdir(), `abyss-outside-${process.pid}.txt`);
  fs.writeFileSync(outside, 'secret');
  try {
    fs.symlinkSync(outside, path.join(root, 'leak.txt'));
  } catch {
    t.skip('symlinks are not available on this platform');
    return;
  }

  const { files } = collectBuildFiles(root);
  assert.deepEqual(files.map((file) => file.path), ['index.html']);
});

test('detectBuildDir finds the dist directory and ignores candidates without an index', () => {
  const project = makeDirectory({
    'dist/index.html': 'ok',
    'dist/assets/app.js': 'x',
    'build/readme.txt': 'no entry point here',
  });

  assert.equal(detectBuildDir({ root: project }), path.join(project, 'dist'));
  assert.equal(detectBuildDir({ root: project, candidates: ['build'] }), null);
  assert.equal(detectBuildDir({ root: project, candidates: ['dist'] }), path.join(project, 'dist'));
});
