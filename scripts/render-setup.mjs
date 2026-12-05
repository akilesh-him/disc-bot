#!/usr/bin/env node
/**
 * Creates (or updates) the Render cron job that runs `scripts/sync-abyss.mjs`
 * every two hours.
 *
 * Render cron jobs build straight from the GitHub repository, so this replaces
 * the GitHub Actions workflow: the schedule lives in Render, not in a workflow
 * that only fires from the default branch.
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
const SERVICE_NAME = (process.env.RENDER_CRON_NAME || 'abyss-deploy').trim();
const REPO = (process.env.RENDER_REPO || 'https://github.com/akilesh-him/disc-bot').trim();
const BRANCH = (process.env.RENDER_BRANCH || 'fix/abyss-source-deploy-every-2-hours').trim();
const SCHEDULE = (process.env.RENDER_SCHEDULE || '0 */2 * * *').trim();
const BUILD = 'npm ci --omit=dev';
const START = 'node scripts/sync-abyss.mjs';
const PLAN = (process.env.RENDER_PLAN || 'standard').trim();
const REGION = (process.env.RENDER_REGION || 'oregon').trim();

/** Everything the deploy script reads, and which of it must be present. */
const ENV_KEYS = [
  ['CLOUDFLARE_API_TOKEN', true],
  ['CLOUDFLARE_ACCOUNT_ID', true],
  ['SURGE_TOKEN', true],
  ['WASMER_TOKEN', true],
  ['WASMER_OWNER', true],
  ['DISCORD_BOT_TOKEN', true],
  ['DISCORD_CHANNEL_ID', true],
  ['ABYSS_SOURCE_URL', false],
  ['SITE_PROJECT_NAME', false],
  ['SITE_BRANCH', false],
  ['WASMER_DEPLOY_HOURS', false],
];

const DEFAULTS = {
  ABYSS_SOURCE_URL: 'https://abyss-cc.pages.dev',
  SITE_PROJECT_NAME: 'abyss-cc',
  SITE_BRANCH: 'main',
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

async function findService() {
  const services = await call('GET', '/services?limit=100');
  for (const entry of Array.isArray(services) ? services : []) {
    const service = entry?.service ?? entry;
    if (service?.name === SERVICE_NAME) return service;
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

  return vars;
}

async function main() {
  const vars = envVars();
  const owner = await ownerId();
  let service = await findService();

  if (!service) {
    service = await call('POST', '/services', {
      type: 'cron_job',
      name: SERVICE_NAME,
      ownerId: owner,
      repo: REPO,
      branch: BRANCH,
      autoDeploy: 'no',
      schedule: SCHEDULE,
      buildCommand: BUILD,
      startCommand: START,
      serviceDetails: {
        env: 'node',
        plan: PLAN,
        region: REGION,
        schedule: SCHEDULE,
        buildCommand: BUILD,
        startCommand: START,
        envSpecificDetails: { buildCommand: BUILD, startCommand: START },
      },
      envVars: vars,
    });
    console.log(`Created Render cron job ${service.name} (${service.id}).`);
  } else {
    console.log(`Render cron job ${service.name} already exists (${service.id}); updating it.`);
    try {
      await call('PATCH', `/services/${service.id}`, {
        branch: BRANCH,
        schedule: SCHEDULE,
        serviceDetails: {
          env: 'node',
          plan: PLAN,
          region: REGION,
          schedule: SCHEDULE,
          buildCommand: BUILD,
          startCommand: START,
        },
      });
    } catch (error) {
      console.warn(`Could not update the schedule in place: ${error.message}`);
    }
    await call('PUT', `/services/${service.id}/env-vars`, vars);
  }

  if (service.dashboardUrl) console.log(`Dashboard: ${service.dashboardUrl}`);
  console.log(`Schedule: ${SCHEDULE} (UTC) · branch ${BRANCH} · ${START}`);
}

main().catch((error) => {
  console.error(`Render setup failed: ${error.message}`);
  process.exit(1);
});
