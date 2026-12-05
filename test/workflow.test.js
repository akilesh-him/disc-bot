'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW_PATH = path.join(__dirname, '..', '.github', 'workflows', 'abyss-hourly.yml');
const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');

test('the schedule runs every two hours on the hour', () => {
  assert.match(workflow, /cron:\s*'0 \*\/2 \* \* \*'/);
});

test('manual dispatch is preserved and overlapping runs are prevented', () => {
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.match(workflow, /^concurrency:/m);
  assert.match(workflow, /group:\s*abyss-deploy/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
});

test('all five provider secrets are required, not optional', () => {
  for (const name of [
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'SURGE_TOKEN',
    'WASMER_TOKEN',
    'WASMER_OWNER',
  ]) {
    assert.match(workflow, new RegExp(`secrets\\.${name}`), `${name} is not passed to the workflow`);
    assert.match(workflow, new RegExp(name), `${name} is not checked`);
  }
  assert.match(workflow, /for key in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID SURGE_TOKEN WASMER_TOKEN WASMER_OWNER/);
  assert.match(workflow, /exit 1/);
  assert.doesNotMatch(workflow, /will be skipped this run/);
});

test('the deployment input is the Abyss production build, not the Firebase mirror', () => {
  assert.match(workflow, /ABYSS_SOURCE_URL:\s*https:\/\/abyss-cc\.pages\.dev/);
  assert.doesNotMatch(workflow, /abyss-cc\.web\.app/);
  assert.match(workflow, /ABYSS_BUILD_DIR:\s*\$\{\{\s*steps\.source\.outputs\.build_dir\s*\}\}/);
  assert.match(workflow, /node scripts\/sync-abyss\.mjs/);
});

test('publishing is not limited to a daily Wasmer slot', () => {
  assert.match(workflow, /WASMER_DEPLOY_HOURS:\s*'\*'/);
  assert.doesNotMatch(workflow, /WASMER_DEPLOY_HOURS:\s*'0'/);
  assert.doesNotMatch(workflow, /force_wasmer/);
});

test('an optional source build still produces dist/', () => {
  assert.match(workflow, /build_from_source/);
  assert.match(workflow, /repository:\s*\$\{\{\s*inputs\.source_repository/);
  assert.match(workflow, /npm run build/);
  assert.match(workflow, /test -f dist\/index\.html/);
});
