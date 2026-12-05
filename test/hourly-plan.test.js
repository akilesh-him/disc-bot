'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { hourlyPlan, parseWasmerHours, HOURLY_PROVIDERS } = require('../src/site-links');

const ALL_HOURS = Array.from({ length: 24 }, (_, hour) => hour);

test('Wasmer publishes on every run by default', () => {
  assert.deepEqual(parseWasmerHours('*'), ALL_HOURS);
  assert.deepEqual(parseWasmerHours(''), ALL_HOURS);
  assert.deepEqual(parseWasmerHours(undefined), ALL_HOURS);
  assert.deepEqual(HOURLY_PROVIDERS, ['cloudflare', 'surge', 'wasmer']);

  const plan = hourlyPlan({ site: { wasmerHours: '*' } }, Date.UTC(2026, 0, 1, 5));
  assert.deepEqual(plan.providers, ['cloudflare', 'surge', 'wasmer']);
  assert.equal(plan.includeWasmer, true);
});

test('an explicit hour list still limits Wasmer', () => {
  assert.deepEqual(parseWasmerHours('0, 12'), [0, 12]);

  const plan = hourlyPlan({ site: { wasmerHours: '0,12' } }, Date.UTC(2026, 0, 1, 5));
  assert.deepEqual(plan.providers, ['cloudflare', 'surge']);
});
