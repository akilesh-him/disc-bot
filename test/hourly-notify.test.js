'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { notifyRun } = require('../src/site-links');

const CONFIG = {
  botToken: 'bot-token',
  channelId: '1567277299747786752',
  site: { source: 'https://abyss-cc.pages.dev' },
};

test('a scheduled run posts its result to the configured channel', async () => {
  const posts = [];
  const content = await notifyRun({
    config: CONFIG,
    release: 'Hourly deployment 2026-12-05T02:00:00.000Z',
    description: 'production snapshot of https://abyss-cc.pages.dev',
    files: 754,
    totalBytes: 205.6 * 1024 * 1024,
    results: {
      cloudflare: { url: 'https://abyss-cc-4v6.pages.dev' },
      surge: { url: 'https://abyss-cc.surge.sh' },
      wasmer: { url: 'https://abyss-cc.wasmer.app', version: '0.1.1767' },
    },
    errors: [],
    post: async (payload) => posts.push(payload),
  });

  assert.equal(posts.length, 1);
  assert.equal(posts[0].botToken, 'bot-token');
  assert.equal(posts[0].channelId, '1567277299747786752');
  assert.match(content, /✅ \*\*Abyss deployed\*\*/);
  assert.match(content, /Cloudflare Pages\*\*: https:\/\/abyss-cc-4v6\.pages\.dev/);
  assert.match(content, /Wasmer Edge\*\*: https:\/\/abyss-cc\.wasmer\.app/);
});

test('a failed run still posts its error instead of staying silent', async () => {
  const posts = [];
  const content = await notifyRun({
    config: CONFIG,
    release: 'Hourly deployment 2026-12-05T02:00:00.000Z (failed)',
    description: 'production snapshot of https://abyss-cc.pages.dev',
    files: null,
    totalBytes: null,
    results: {},
    errors: ['Surge: surge refused'],
    post: async (payload) => posts.push(payload),
  });

  assert.equal(posts.length, 1);
  assert.match(content, /0\/3 providers/);
  assert.match(content, /Surge: surge refused/);
  assert.doesNotMatch(content, /Files:/);
});

test('without Discord configuration the run is skipped, not failed', async () => {
  const posts = [];
  const content = await notifyRun({
    config: { site: {} },
    release: 'Hourly deployment',
    description: 'production snapshot',
    results: {},
    errors: [],
    post: async (payload) => posts.push(payload),
  });

  assert.equal(content, null);
  assert.equal(posts.length, 0);
});
