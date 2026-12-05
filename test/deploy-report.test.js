'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { formatDeployReport } = require('../src/lib/deploy-report');

const RESULTS = {
  cloudflare: {
    url: 'https://abyss-cc-4v6.pages.dev',
    deploymentUrl: 'https://39e1a0c2.abyss-cc-4v6.pages.dev',
  },
  surge: { url: 'https://abyss-cc.surge.sh', deploymentUrl: null },
  wasmer: { url: 'https://abyss-cc.wasmer.app', version: '0.1.1767' },
};

test('the Discord report lists the real URL of every provider', () => {
  const message = formatDeployReport({
    release: 'Abyss snapshot 2026-12-05T02:00:00.000Z',
    description: 'production snapshot of https://abyss-cc.pages.dev',
    files: 754,
    totalBytes: 205.6 * 1024 * 1024,
    results: RESULTS,
    errors: [],
  });

  assert.match(message, /✅ \*\*Abyss deployed\*\*/);
  assert.match(message, /Cloudflare Pages\*\*: https:\/\/abyss-cc-4v6\.pages\.dev \(deployment <https:\/\/39e1a0c2/);
  assert.match(message, /Surge\*\*: https:\/\/abyss-cc\.surge\.sh/);
  assert.match(message, /Wasmer Edge\*\*: https:\/\/abyss-cc\.wasmer\.app \(version `0\.1\.1767`\)/);
  assert.match(message, /Files: 754 \(205\.6 MB\)/);
  assert.doesNotMatch(message, /deployment <https:\/\/abyss-cc\.surge\.sh>/);
});

test('a failed provider is reported as failed instead of omitted', () => {
  const message = formatDeployReport({
    release: 'Abyss snapshot run-2',
    description: 'production snapshot',
    files: 10,
    totalBytes: 1024,
    results: { cloudflare: RESULTS.cloudflare, surge: RESULTS.surge },
    errors: ['Wasmer Edge: timed out'],
  });

  assert.match(message, /2\/3 providers/);
  assert.match(message, /Wasmer Edge\*\*: ❌ failed/);
  assert.match(message, /Wasmer Edge: timed out/);
});
