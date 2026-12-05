'use strict';

const path = require('node:path');

const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ABSOLUTE_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function parseIdList(value) {
  return new Set(
    String(value || '')
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function readEnv(name) {
  return (process.env[name] || '').trim();
}

function readPositiveInteger(name, fallback, maximum) {
  const raw = readEnv(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), maximum);
}

function loadConfig() {
  const appId = readEnv('DISCORD_APP_ID');
  const publicKey = readEnv('DISCORD_PUBLIC_KEY');

  if (!appId) {
    throw new Error('DISCORD_APP_ID is not set. Copy .env.example to .env and fill it in.');
  }
  if (!publicKey) {
    throw new Error('DISCORD_PUBLIC_KEY is not set. Copy .env.example to .env and fill it in.');
  }

  const portValue = Number(readEnv('PORT') || 3000);
  const port = Number.isInteger(portValue) && portValue > 0 && portValue < 65536 ? portValue : 3000;

  return {
    appId,
    publicKey,
    botToken: readEnv('DISCORD_BOT_TOKEN'),
    // Channel that receives one message per scheduled deployment.
    channelId: readEnv('DISCORD_CHANNEL_ID'),
    allowedUserIds: parseIdList(readEnv('ALLOWED_USER_IDS')),
    port,
    maxUploadBytes: readPositiveInteger(
      'MAX_UPLOAD_BYTES',
      DEFAULT_MAX_UPLOAD_BYTES,
      ABSOLUTE_MAX_UPLOAD_BYTES,
    ),
    site: {
      projectName: readEnv('SITE_PROJECT_NAME') || 'abyss-cc',
      url: readEnv('SITE_URL') || 'https://abyss-cc-4v6.pages.dev',
      branch: readEnv('SITE_BRANCH') || 'main',
      // The production build published by akilesh-him/abyss.
      source: readEnv('SITE_SOURCE_URL') || 'https://abyss-cc.pages.dev',

      // `*` publishes Wasmer on every run; a comma list limits it to those hours.
      wasmerHours: readEnv('WASMER_DEPLOY_HOURS') || '*',
      seedPath:
        readEnv('SITE_SEED_PATHS_PATH')
        || path.join(__dirname, '..', 'data', 'abyss-cc-seed-paths.json'),
      statePath:
        readEnv('SITE_STATE_PATH')
        || path.join(__dirname, '..', '.build', 'site-links-state.json'),
      hourlyStatePath:
        readEnv('SITE_HOURLY_STATE_PATH')
        || path.join(__dirname, '..', '.build', 'site-links-hourly.json'),
      manifestPath:
        readEnv('SITE_MANIFEST_PATH')
        || path.join(__dirname, '..', 'data', 'abyss-cc-manifest.json'),
      workerBundlePath:
        readEnv('SITE_WORKER_BUNDLE_PATH')
        || path.join(__dirname, '..', 'data', 'abyss-cc-functions.bundle'),

      // On by default: `/deploy-hourly action:start` used to be forgotten when
      // the host restarted, because the container's state file is ephemeral.
      // Set DEPLOY_HOURLY_ON_START=false to keep the schedule off unless it is
      // started from Discord.
      autoHourly: !/^(0|false|no|off)$/i.test(readEnv('DEPLOY_HOURLY_ON_START')),
    },
    providers: {
      cloudflare: {
        apiToken: readEnv('CLOUDFLARE_API_TOKEN'),
        accountId: readEnv('CLOUDFLARE_ACCOUNT_ID'),
      },
      surge: {
        token: readEnv('SURGE_TOKEN'),
      },
      wasmer: {
        token: readEnv('WASMER_TOKEN'),
        owner: readEnv('WASMER_OWNER'),
      },
    },
  };
}

module.exports = {
  loadConfig,
  parseIdList,
  DEFAULT_MAX_UPLOAD_BYTES,
  ABSOLUTE_MAX_UPLOAD_BYTES,
};
