'use strict';

const fs = require('node:fs');

const { DeployError } = require('./lib/errors');
const { PROVIDER_LABELS, PROVIDER_VALUES, assertProviderConfigured } = require('./deployers');
const { mirrorSite } = require('./lib/site-mirror');
const { deployNow, loadManifest } = require('./site-deploy');

const cloudflare = require('./deployers/cloudflare');
const surge = require('./deployers/surge');
const wasmer = require('./deployers/wasmer');

const HOURLY_INTERVAL_MS = 60 * 60 * 1000;
/// Every hourly run refreshes these two links.
const HOURLY_PROVIDERS = ['cloudflare', 'surge'];
const DEFAULT_WASMER_HOURS = [0];

let timer = null;
let nextRunAt = null;
let activeConfig = null;
let hourlyRunning = false;

function readSeedPaths(config) {
  const file = config.site?.seedPath;
  if (!file) return [];

  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/** Downloads the saved site once so Surge/Wasmer can be given real bytes. */
async function loadSiteFiles(config) {
  const { files, failures, base } = await mirrorSite({
    sourceUrl: config.site.source,
    seedPaths: readSeedPaths(config),
  });

  if (failures.length > 0) {
    console.warn(
      `Mirror finished with ${failures.length} failure(s); first: ${failures[0].path} (${failures[0].error})`,
    );
  }
  if (files.length === 0) {
    throw new DeployError(`Could not download any files from ${base}.`);
  }
  if (!files.some((file) => file.path === 'index.html')) {
    throw new DeployError(`The mirror of ${base} did not include index.html.`);
  }
  return files;
}

async function deployOne(provider, { files, config, reason }) {
  const projectName = config.site?.projectName || 'abyss-cc';

  if (provider === 'cloudflare') return deployNow(config, { reason });
  if (provider === 'surge') return surge.deploy({ files, projectName }, config);
  if (provider === 'wasmer') return wasmer.deploy({ files, projectName }, config);
  throw new DeployError(`Unknown provider \`${provider}\`.`);
}

/**
 * Deploys the saved site to one or more links.
 *
 * Provider failures are collected in `errors` instead of aborting the whole
 * run, so an hourly Cloudflare+Surge pass still ships the healthy link.
 */
async function deployLinks(config, { providers, reason = 'Deployment' } = {}) {
  const requested = (providers || []).filter((provider) => PROVIDER_VALUES.includes(provider));
  if (requested.length === 0) throw new DeployError('Choose at least one link to deploy.');
  for (const provider of requested) assertProviderConfigured(provider, config);

  const results = {};
  const errors = [];
  let files = null;
  let mirrorError = null;

  if (requested.some((provider) => provider !== 'cloudflare')) {
    try {
      files = await loadSiteFiles(config);
    } catch (error) {
      mirrorError = error?.message || String(error);
      console.error(`Could not mirror ${config.site.source}: ${mirrorError}`);
      errors.push(`Mirror: ${mirrorError}`);
    }
  }

  for (const provider of requested) {
    const label = PROVIDER_LABELS[provider];
    if (provider !== 'cloudflare' && !files) {
      errors.push(`${label}: ${mirrorError || 'the saved site could not be loaded'}`);
      continue;
    }

    try {
      results[provider] = await deployOne(provider, { files, config, reason });
      console.log(`${label} deployed: ${results[provider].url}`);
    } catch (error) {
      console.error(`${label} deployment failed: ${error?.message || error}`);
      errors.push(`${label}: ${error?.message || error}`);
    }
  }

  return { results, errors };
}

function parseWasmerHours(value) {
  const hours = String(value ?? '')
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23);

  return hours.length > 0 ? [...new Set(hours)] : DEFAULT_WASMER_HOURS;
}

/** Which links the next hourly run should publish. */
function hourlyPlan(config, now = Date.now()) {
  const wasmerHours = parseWasmerHours(config?.site?.wasmerHours ?? process.env.WASMER_DEPLOY_HOURS);
  const hour = new Date(now).getUTCHours();
  const includeWasmer = wasmerHours.includes(hour);

  return {
    hour,
    wasmerHours,
    includeWasmer,
    providers: includeWasmer ? [...HOURLY_PROVIDERS, 'wasmer'] : [...HOURLY_PROVIDERS],
  };
}

async function runHourly(config) {
  if (hourlyRunning) {
    console.warn('Hourly deployment skipped: the previous run is still in progress.');
    return;
  }

  hourlyRunning = true;
  try {
    const plan = hourlyPlan(config);
    const { results, errors } = await deployLinks(config, {
      providers: plan.providers,
      reason: 'Hourly deployment',
    });
    console.log(
      `Hourly deployment at UTC ${plan.hour}:00 published ${Object.keys(results).join(', ') || 'nothing'}.`,
    );
    for (const error of errors) console.error(`Hourly deployment error: ${error}`);
  } catch (error) {
    console.error(`Hourly deployment failed: ${error?.message || error}`);
  } finally {
    hourlyRunning = false;
  }
}

function scheduleStatus(config) {
  return {
    active: timer !== null,
    nextRunAt,
    plan: config ? hourlyPlan(config) : null,
  };
}

function arm(config) {
  const now = Date.now();
  const next = Math.ceil(now / HOURLY_INTERVAL_MS) * HOURLY_INTERVAL_MS;
  nextRunAt = next;

  timer = setTimeout(() => {
    timer = null;
    nextRunAt = null;
    runHourly(config).finally(() => {
      if (activeConfig === config) arm(config);
    });
  }, Math.max(next - now, 1_000));
  timer.unref?.();
}

function startHourly(config) {
  // Fail immediately instead of waiting an hour to discover a missing manifest.
  loadManifest(config);
  if (timer) return scheduleStatus(config);

  activeConfig = config;
  arm(config);
  return scheduleStatus(config);
}

function stopHourly() {
  if (timer) clearTimeout(timer);
  timer = null;
  nextRunAt = null;
  activeConfig = null;
  return scheduleStatus();
}

module.exports = {
  deployLinks,
  deployOne,
  loadSiteFiles,
  hourlyPlan,
  runHourly,
  startHourly,
  stopHourly,
  scheduleStatus,
  HOURLY_INTERVAL_MS,
  HOURLY_PROVIDERS,
};
