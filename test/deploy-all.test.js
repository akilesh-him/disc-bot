'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { deployAll, planProviders, providerConfigured } = require('../src/lib/deploy-all');

const SILENT = { log() {}, error() {} };

const FULL_CONFIG = {
  providers: {
    cloudflare: { apiToken: 'cf-token', accountId: 'cf-account' },
    surge: { token: 'surge-token' },
    wasmer: { token: 'wasmer-token', owner: 'akilesh_him' },
  },
};

/** Records every call and returns a plausible provider result. */
function recordingLoaders(calls, overrides = {}) {
  const loaders = {};
  for (const provider of ['cloudflare', 'surge', 'wasmer']) {
    loaders[provider] = () => ({
      deploy: async (payload, config) => {
        calls.push({ provider, payload, config });
        if (overrides[provider]) throw overrides[provider];
        return { url: `https://${provider}.example` };
      },
    });
  }
  return loaders;
}

test('deployAll publishes to all three providers on every run', async () => {
  const calls = [];
  const { results, errors } = await deployAll({
    files: [{ path: 'index.html', data: Buffer.from('ok') }],
    projectName: 'abyss-cc',
    config: FULL_CONFIG,
    commitMessage: 'Abyss snapshot run-1',
    loaders: recordingLoaders(calls),
    logger: SILENT,
  });

  assert.deepEqual(errors, []);
  assert.deepEqual(Object.keys(results).sort(), ['cloudflare', 'surge', 'wasmer']);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => call.provider).sort(), ['cloudflare', 'surge', 'wasmer']);
  assert.ok(calls.every((call) => call.payload.commitMessage === 'Abyss snapshot run-1'));
  assert.ok(calls.every((call) => call.payload.projectName === 'abyss-cc'));
});

test('a missing credential is an error instead of a silent skip', async () => {
  const calls = [];
  const config = {
    providers: {
      ...FULL_CONFIG.providers,
      cloudflare: { apiToken: 'cf-token', accountId: '' },
    },
  };

  const { results, errors } = await deployAll({
    files: [],
    config,
    loaders: recordingLoaders(calls),
    logger: SILENT,
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(results).sort(), ['surge', 'wasmer']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Cloudflare Pages/);
  assert.match(errors[0], /CLOUDFLARE_ACCOUNT_ID/);
});

test('a provider failure is collected and the other providers still publish', async () => {
  const calls = [];
  const { results, errors } = await deployAll({
    files: [],
    config: FULL_CONFIG,
    loaders: recordingLoaders(calls, { surge: new Error('surge refused') }),
    logger: SILENT,
  });

  assert.deepEqual(Object.keys(results).sort(), ['cloudflare', 'wasmer']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Surge: surge refused/);
});

test('planProviders rejects unknown provider names', () => {
  const plan = planProviders(['cloudflare', 'netlify'], FULL_CONFIG);
  assert.deepEqual(plan.runnable, ['cloudflare']);
  assert.match(plan.errors[0], /Unknown provider/);
});

test('providerConfigured needs the credentials each provider actually uses', () => {
  assert.equal(providerConfigured('cloudflare', FULL_CONFIG), true);
  assert.equal(providerConfigured('surge', FULL_CONFIG), true);
  assert.equal(providerConfigured('wasmer', FULL_CONFIG), true);
  assert.equal(providerConfigured('cloudflare', { providers: { cloudflare: { apiToken: 'x' } } }), false);
  assert.equal(providerConfigured('surge', { providers: {} }), false);
  assert.equal(providerConfigured('wasmer', { providers: { wasmer: { owner: 'o' } } }), false);
});
