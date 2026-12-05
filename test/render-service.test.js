'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const renderYaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
const setupScript = fs.readFileSync(path.join(ROOT, 'scripts', 'render-setup.mjs'), 'utf8');

test('the bot runs as an always-on Render web service', () => {
  assert.match(renderYaml, /type:\s*web/);
  assert.match(renderYaml, /name:\s*abyss-bot/);
  assert.match(renderYaml, /startCommand:\s*node src\/index\.js/);
  assert.match(renderYaml, /healthCheckPath:\s*\/healthz/);

  assert.match(setupScript, /type: 'web_service'/);
  assert.match(setupScript, /WEB_START = 'node src\/index\.js'/);
  assert.match(setupScript, /WEB_HEALTH_PATH = '\/healthz'/);
});

test('the plan does not idle, so Discord always reaches a running process', () => {
  assert.match(renderYaml, /plan:\s*starter/);
  assert.match(setupScript, /RENDER_WEB_PLAN \|\| 'starter'/);
});

test('the hourly schedule is armed at boot so a restart does not stop it', () => {
  assert.match(renderYaml, /DEPLOY_HOURLY_ON_START\n\s+value: "true"/);
  assert.match(setupScript, /DEPLOY_HOURLY_ON_START', value: 'true'/);
});

test('only one scheduler remains: no cron job duplicates the hourly run', () => {
  assert.doesNotMatch(renderYaml, /type:\s*cron/);
  assert.doesNotMatch(renderYaml, /schedule:\s*"\d/);
  assert.equal(fs.existsSync(path.join(ROOT, '.github', 'workflows', 'abyss-hourly.yml')), false);
});

test('all provider secrets and the Discord channel are declared', () => {
  for (const name of [
    'DISCORD_APP_ID',
    'DISCORD_PUBLIC_KEY',
    'ALLOWED_USER_IDS',
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'SURGE_TOKEN',
    'WASMER_TOKEN',
    'DISCORD_BOT_TOKEN',
    'DISCORD_CHANNEL_ID',
  ]) {
    assert.match(renderYaml, new RegExp(`key: ${name}\\n\\s+sync: false`), `${name} is not declared as a secret`);
    assert.match(setupScript, new RegExp(`\\['${name}', true\\]`), `${name} is not required by the setup script`);
  }

  assert.match(renderYaml, /key: WASMER_OWNER\n\s+sync: false/);
});

test('the deployment input is the Abyss production build, not the Firebase mirror', () => {
  assert.match(renderYaml, /SITE_SOURCE_URL\n\s+value: https:\/\/abyss-cc\.pages\.dev/);
  assert.doesNotMatch(renderYaml, /abyss-cc\.web\.app/);
  assert.match(setupScript, /SITE_PROJECT_NAME: 'abyss-cc'/);
});

test('publishing is not limited to a daily Wasmer slot', () => {
  assert.match(renderYaml, /WASMER_DEPLOY_HOURS\n\s+value: "\*"/);
  assert.doesNotMatch(renderYaml, /WASMER_DEPLOY_HOURS\n\s+value: "0"/);
});
