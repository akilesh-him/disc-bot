'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isScript, isSpaShell } = require('../src/lib/site-mirror');

test('isScript recognises JavaScript sources', () => {
  assert.equal(isScript('assets/app.js', ''), true);
  assert.equal(isScript('shared/module.mjs', 'application/javascript'), true);
  assert.equal(isScript('worker.cjs', ''), true);
  assert.equal(isScript('app.js', 'text/html; charset=utf-8'), true);
  assert.equal(isScript('index.html', 'text/html'), false);
  assert.equal(isScript('styles.css', 'text/css'), false);
  assert.equal(isScript('data.json', 'application/json'), false);
});

test('SPA shells are not stored as real files', () => {
  assert.equal(
    isSpaShell('/games/thing', 'text/html; charset=utf-8', Buffer.from('<!doctype html><html id="ubg-root">')),
    true,
  );
  assert.equal(
    isSpaShell('/index.html', 'text/html; charset=utf-8', Buffer.from('<!doctype html>')),
    false,
  );
  assert.equal(isSpaShell('/app.js', 'application/javascript', Buffer.from('x')), false);
});
