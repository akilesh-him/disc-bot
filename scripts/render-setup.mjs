#!/usr/bin/env node
/**
 * Creates (or updates) the Render web service that runs the Discord bot.
 *
 * The bot is a long-running Node process, so the deployment is a `web_service`,
 * not a cron job: Render keeps `node src/index.js` alive, which means
 * `POST /interactions` always has a listener and the hourly scheduler keeps its
 * timer instead of being restarted on every wake-up.
 *
 * Usage: `npm run render:setup` (reads RENDER_API_KEY and the provider secrets
 * from .env). Values are only ever sent to Render, never printed.
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const API = 'https://api.render.com/v1';
const REPO = (process.env.RENDER_REPO || 'https://github.com/akilesh-him/disc-bot').trim();
const BRANCH = (process.env.RENDER_BRANCH || 'fix/abyss-source-deploy-every-2-hours').trim();
const BUILD = 'npm ci --omit=dev';
const REGION = (process.env.RENDER_REGION || 'oregon').trim();

// The always-on bot. A Render web service keeps a Node process running, so
// Discord's interaction endpoint always has something listening, and the
// in-bot hourly scheduler keeps its timer.
const WEB_SERVICE_NAME = (process.env.RENDER_WEB_NAME || 'abyss-bot').trim();
const WEB_START = 'node src/index.js';
const WEB_HEALTH_PATH = '/healthz';
// `starter` does not idle; `free` spins down after 15 idle minutes, which makes
// Discord's 3-second handshake wait for a cold start.
const WEB_PLAN = (process.env.RENDER_WEB_PLAN || 'starter').trim();

/** Retired cron job from the two-hour schedule. The bot owns the schedule now. */
const LEGACY_CRON_NAME = 'abyss-deploy';

/** Everything the bot's HTTP server reads, and which of it must be present. */
const ENV_KEYS = [
  ['DISCORD_APP_ID', true],
  ['DISCORD_PUBLIC_KEY', true],
  ['ALLOWED_USER_IDS', true],
  ['DISCORD_BOT_TOKEN', true],
  ['DISCORD_CHANNEL_ID', true],
  ['CLOUDFLARE_API_TOKEN', true],
  ['CLOUDFLARE_ACCOUNT_ID', true],
  ['SURGE_TOKEN', true],
  ['WASMER_TOKEN', true],
  ['WASMER_OWNER', false],
  ['SITE_PROJECT_NAME', false],
  ['SITE_BRANCH', false],
  ['SITE_SOURCE_URL', false],
  ['WASMER_DEPLOY_HOURS', false],
];

const DEFAULTS = {
  SITE_PROJECT_NAME: 'abyss-cc',
  SITE_BRANCH: 'main',
  SITE_SOURCE_URL: 'https://abyss-cc.pages.dev',
  WASMER_DEPLOY_HOURS: '*',
  WASMER_OWNER: 'akilesh_him',
  // The server's website-log channel, unless .env overrides it.
  DISCORD_CHANNEL_ID: '1567277299747786752',
};

/** The Wasmer CLI keeps its registry token in $WASMER_DIR/wasmer.toml. */
function wasmerCliToken() {
  try {
    const text = fs.readFileSync(path.join(ROOT, '.wasmer', 'wasmer.toml'), 'utf8');
    return (text.match(/^token = "(.+)"$/m) || [])[1] || '';
  } catch {
    return '';
  }
}

const token = (process.env.RENDER_API_KEY || '').trim();
if (!token) {
  console.error('RENDER_API_KEY is not set.');
  process.exit(1);
}

async function call(method, pathname, body) {
  const response = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }

  if (!response.ok) {
    const message = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    throw new Error(`${method} ${pathname} -> HTTP ${response.status}: ${message.slice(0, 400)}`);
  }

  return parsed;
}

async function ownerId() {
  if (process.env.RENDER_OWNER_ID) return process.env.RENDER_OWNER_ID.trim();
  const owners = await call('GET', '/owners');
  const first = Array.isArray(owners) ? owners[0]?.owner : null;
  if (!first?.id) throw new Error('No Render workspace found for this API key.');
  return first.id;
}

async function findService(name) {
  const services = await call('GET', '/services?limit=100');
  for (const entry of Array.isArray(services) ? services : []) {
    const service = entry?.service ?? entry;
    if (service?.name === name) return service;
  }
  return null;
}

function envVars() {
  const missing = [];
  const vars = [];

  for (const [key, required] of ENV_KEYS) {
    const fallback = key === 'WASMER_TOKEN' ? wasmerCliToken() : '';
    const value = (process.env[key] || fallback || DEFAULTS[key] || '').trim();
    if (!value) {
      if (required) missing.push(key);
      continue;
    }
    vars.push({ key, value });
  }

  if (missing.length > 0) {
    throw new Error(`Missing ${missing.join(', ')} — every provider and the Discord channel are required.`);
  }

  // The in-bot schedule is on at boot so enabling it from Discord survives a
  // restart: the container's filesystem does not.
  vars.push({ key: 'DEPLOY_HOURLY_ON_START', value: 'true' });

  return vars;
}

function serviceDetails() {
  return {
    env: 'node',
    plan: WEB_PLAN,
    region: REGION,
    healthCheckPath: WEB_HEALTH_PATH,
    envSpecificDetails: { buildCommand: BUILD, startCommand: WEB_START },
  };
}

async function ensureWebService(owner) {
  const vars = envVars();
  let service = await findService(WEB_SERVICE_NAME);

  if (!service) {
    service = await call('POST', '/services', {
      type: 'web_service',
      name: WEB_SERVICE_NAME,
      ownerId: owner,
      repo: REPO,
      branch: BRANCH,
      autoDeploy: 'yes',
      serviceDetails: serviceDetails(),
      envVars: vars,
    });
    console.log(`Created Render web service ${service.name} (${service.id}).`);
  } else {
    console.log(`Render web service ${service.name} already exists (${service.id}); updating it.`);
    try {
      await call('PATCH', `/services/${service.id}`, {
        branch: BRANCH,
        serviceDetails: serviceDetails(),
      });
    } catch (error) {
      console.warn(`Could not update the web service in place: ${error.message}`);
    }
    await call('PUT', `/services/${service.id}/env-vars`, vars);
  }

  const url = service.serviceDetails?.url || service.url;
  if (url) console.log(`URL: ${url}`);
  if (service.dashboardUrl) console.log(`Dashboard: ${service.dashboardUrl}`);

  return service;
}

async function warnAboutLegacyCron() {
  const cron = await findService(LEGACY_CRON_NAME).catch(() => null);
  if (!cron) return;

  console.warn(
    `A Render cron job named ${LEGACY_CRON_NAME} still exists (${cron.id}). ` +
      'The web service now publishes hourly, so delete that job in the Render dashboard ' +
      'to avoid two schedulers deploying the same site.',
  );
}

async function main() {
  const owner = await ownerId();
  await ensureWebService(owner);
  await warnAboutLegacyCron();

  console.log(`Always-on web service ${WEB_SERVICE_NAME} · branch ${BRANCH} · ${WEB_START}`);
  console.log(`Health check: ${WEB_HEALTH_PATH}`);
  console.log('Set the Discord Interactions Endpoint URL to https://<service host>/interactions.');
}

main().catch((error) => {
  console.error(`Render setup failed: ${error.message}`);
  process.exit(1);
});
