'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const renderYaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
const setupScript = fs.readFileSync(path.join(ROOT, 'scripts', 'render-setup.mjs'), 'utf8');

test('the schedule runs every two hours on the hour', () => {
  assert.match(renderYaml, /schedule:\s*"0 \*\/2 \* \* \*"/);
  assert.match(setupScript, /'0 \*\/2 \* \* \*'/);
});

test('the schedule lives in Render, not in a GitHub Actions workflow', () => {
  assert.equal(fs.existsSync(path.join(ROOT, '.github', 'workflows', 'abyss-hourly.yml')), false);
  assert.match(renderYaml, /type:\s*cron/);
  assert.match(renderYaml, /startCommand:\s*node scripts\/sync-abyss\.mjs/);
});

test('all provider secrets and the Discord channel are declared', () => {
  for (const name of [
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'SURGE_TOKEN',
    'WASMER_TOKEN',
    'WASMER_OWNER',
    'DISCORD_BOT_TOKEN',
    'DISCORD_CHANNEL_ID',
  ]) {
    assert.match(renderYaml, new RegExp(`key: ${name}\\n\\s+sync: false`), `${name} is not declared as a secret`);
    assert.match(setupScript, new RegExp(`\\['${name}', true\\]`), `${name} is not required by the setup script`);
  }
});

test('the deployment input is the Abyss production build, not the Firebase mirror', () => {
  assert.match(renderYaml, /ABYSS_SOURCE_URL\n\s+value: https:\/\/abyss-cc\.pages\.dev/);
  assert.doesNotMatch(renderYaml, /abyss-cc\.web\.app/);
  assert.match(setupScript, /SITE_PROJECT_NAME: 'abyss-cc'/);
});

test('publishing is not limited to a daily Wasmer slot', () => {
  assert.match(renderYaml, /WASMER_DEPLOY_HOURS\n\s+value: "\*"/);
  assert.doesNotMatch(renderYaml, /WASMER_DEPLOY_HOURS\n\s+value: "0"/);
});
