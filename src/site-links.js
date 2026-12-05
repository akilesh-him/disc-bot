'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { DeployError } = require('./lib/errors');
const { PROVIDER_LABELS, PROVIDER_VALUES, assertProviderConfigured } = require('./deployers');
const { mirrorSite } = require('./lib/site-mirror');
const { deployNow, loadManifest } = require('./site-deploy');
const { postChannelMessage } = require('./lib/discord');
const { formatDeployReport } = require('./lib/deploy-report');

const cloudflare = require('./deployers/cloudflare');
const surge = require('./deployers/surge');
const wasmer = require('./deployers/wasmer');

const HOURLY_INTERVAL_MS = 60 * 60 * 1000;
const ALL_WASMER_HOURS = Array.from({ length: 24 }, (_, hour) => hour);
/// Every hourly run refreshes all three links.
const HOURLY_PROVIDERS = [...PROVIDER_VALUES];
const DEFAULT_WASMER_HOURS = ALL_WASMER_HOURS;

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
  let mirrorError = null;
  let mirrorStats = { files: null, totalBytes: null };

  // Cloudflare publishes from its saved asset manifest, so it does not need the
  // download. Start it first and let the mirror run while it uploads.
  const mirrorPromise = requested.some((provider) => provider !== 'cloudflare')
    ? loadSiteFiles(config).then(
      (files) => {
        mirrorStats = {
          files: files.length,
          totalBytes: files.reduce((sum, file) => sum + file.data.length, 0),
        };
        return files;
      },
      (error) => {
        mirrorError = error?.message || String(error);
        console.error(`Could not mirror ${config.site.source}: ${mirrorError}`);
        errors.push(`Mirror: ${mirrorError}`);
        return null;
      },
    )
    : Promise.resolve(null);

  // The providers are independent, so publishing them together takes about as
  // long as the slowest one instead of the sum of all of them.
  await Promise.all(requested.map(async (provider) => {
    const label = PROVIDER_LABELS[provider];

    if (provider !== 'cloudflare') {
      const files = await mirrorPromise;
      if (!files) {
        errors.push(`${label}: ${mirrorError || 'the saved site could not be loaded'}`);
        return;
      }

      try {
        results[provider] = await deployOne(provider, { files, config, reason });
        console.log(`${label} deployed: ${results[provider].url}`);
      } catch (error) {
        console.error(`${label} deployment failed: ${error?.message || error}`);
        errors.push(`${label}: ${error?.message || error}`);
      }
      return;
    }

    try {
      results[provider] = await deployOne(provider, { files: null, config, reason });
      console.log(`${label} deployed: ${results[provider].url}`);
    } catch (error) {
      console.error(`${label} deployment failed: ${error?.message || error}`);
      errors.push(`${label}: ${error?.message || error}`);
    }
  }));

  return { results, errors, files: mirrorStats.files, totalBytes: mirrorStats.totalBytes };
}

function parseWasmerHours(value) {
  const raw = String(value ?? '').trim();

  // `*` (or `all`) means every run, which is the default: Wasmer no longer has
  // a daily-only slot.
  if (raw === '' || raw === '*' || /^all$/i.test(raw)) return [...ALL_WASMER_HOURS];

  const hours = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23);

  return hours.length > 0 ? [...new Set(hours)] : [...ALL_WASMER_HOURS];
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
    providers: includeWasmer
      ? [...HOURLY_PROVIDERS]
      : HOURLY_PROVIDERS.filter((provider) => provider !== 'wasmer'),
  };
}

// ---------------------------------------------------------------------------
// Persistent hourly schedule
//
// Enabling the schedule deploys immediately. After that every run is started a
// few minutes before the top of the hour -- far enough ahead that the finished
// site is live *on* the hour, using the previous run's duration to size the
// head start. The enabled flag, due time and last result are persisted, so a
// restart keeps the cycle alive and a missed slot is caught up rather than
// skipped.
// ---------------------------------------------------------------------------

function scheduleFile(config) {
  return (
    config?.site?.hourlyStatePath
    || path.join(__dirname, '..', '.build', 'site-links-hourly.json')
  );
}

function nextTopOfHour(now = Date.now()) {
  return Math.ceil(now / HOURLY_INTERVAL_MS) * HOURLY_INTERVAL_MS;
}

const MIN_LEAD_MS = 2 * 60 * 1000;
const MAX_LEAD_MS = 15 * 60 * 1000;
const DEFAULT_LEAD_MS = 3 * 60 * 1000;

/** Head start needed so a run of `durationMs` finishes on the hour. */
function leadFor(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return DEFAULT_LEAD_MS;
  return Math.min(Math.max(durationMs + 60_000, MIN_LEAD_MS), MAX_LEAD_MS);
}

/**
 * When the next run should start: one head start before the upcoming hour, so
 * the deployment lands on the hour. Falls back to the following hour when the
 * previous run already ate into that head start.
 */
function nextSlotFrom(finishedAt = Date.now(), durationMs) {
  const start = nextTopOfHour(finishedAt) - leadFor(durationMs);
  return start > finishedAt ? start : start + HOURLY_INTERVAL_MS;
}

function asTimestamp(value) {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : null;
}

const EMPTY_SCHEDULE = Object.freeze({
  enabled: false, nextRunAt: null, lastRunAt: null, lastSummary: null, lastDurationMs: null,
});

function readSchedule(config) {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(scheduleFile(config), 'utf8'));
  } catch {
    return { ...EMPTY_SCHEDULE };
  }

  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return { ...EMPTY_SCHEDULE };
  }

  return {
    enabled: saved.enabled === true,
    nextRunAt: asTimestamp(saved.nextRunAt),
    lastRunAt: asTimestamp(saved.lastRunAt),
    lastSummary: typeof saved.lastSummary === 'string' ? saved.lastSummary : null,
    lastDurationMs: asTimestamp(saved.lastDurationMs),
  };
}

function writeSchedule(config, state) {
  const file = scheduleFile(config);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  } catch (error) {
    console.warn(`Could not save the hourly schedule state to ${file}: ${error.message}`);
  }
}

function persistEnabled(config, next) {
  const previous = readSchedule(config);
  writeSchedule(config, {
    enabled: true,
    nextRunAt: next,
    lastRunAt: previous.lastRunAt,
    lastSummary: previous.lastSummary,
    lastDurationMs: previous.lastDurationMs,
  });
}

/**
 * Records a finished run and schedules the next one an hour after it finished.
 * An explicit `/deploy-hourly action:stop` that landed while the run was in
 * flight wins: the schedule stays off.
 */
function recordRun(config, summary, finishedAt = Date.now(), durationMs) {
  const current = readSchedule(config);
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : current.lastDurationMs;
  writeSchedule(config, {
    enabled: current.enabled,
    nextRunAt: current.enabled ? nextSlotFrom(finishedAt, duration) : null,
    lastRunAt: finishedAt,
    lastSummary: summary,
    lastDurationMs: duration ?? null,
  });
}

/**
 * Posts one scheduled run to DISCORD_CHANNEL_ID with the bot token.
 *
 * A notification problem is logged, never thrown: the deployment already
 * happened, so a channel that rejects the message must not fail the run.
 */
async function notifyRun({
  config,
  release,
  description,
  files,
  totalBytes,
  results,
  errors,
  post = postChannelMessage,
}) {
  const botToken = config?.botToken;
  const channelId = config?.channelId;

  if (!botToken || !channelId) {
    console.warn(
      'Discord notification skipped: set DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID so every run posts its result to a channel.',
    );
    return null;
  }

  const content = formatDeployReport({ release, description, files, totalBytes, results, errors });

  try {
    await post({ botToken, channelId, content });
    console.log(`Posted the deployment result to Discord channel ${channelId}.`);
    return content;
  } catch (error) {
    console.error(`Could not post the deployment result to Discord: ${error.message}`);
    return null;
  }
}

function summarize(results, errors) {
  const published = Object.keys(results || {});
  if (published.length === 0) {
    return errors?.length > 0 ? `failed: ${errors[0]}` : 'nothing published';
  }
  return `published: ${published.join(', ')}${errors?.length > 0 ? ` (${errors.length} error(s))` : ''}`;
}

async function runHourly(config) {
  if (hourlyRunning) {
    console.warn('Hourly deployment skipped: the previous run is still in progress.');
    return { skipped: true, results: {}, errors: [] };
  }

  hourlyRunning = true;
  nextRunAt = null;
  const startedAt = Date.now();
  try {
    // Runs start a little before the hour, so the Wasmer slot is decided by the
    // hour the run is aimed at rather than the minute it happens to start.
    const plan = hourlyPlan(config, nextTopOfHour(startedAt));
    const { results, errors, files, totalBytes } = await deployLinks(config, {
      providers: plan.providers,
      reason: 'Hourly deployment',
    });
    console.log(
      `Hourly deployment at UTC ${plan.hour}:00 published ${Object.keys(results).join(', ') || 'nothing'}.`,
    );
    for (const error of errors) console.error(`Hourly deployment error: ${error}`);

    recordRun(config, summarize(results, errors), Date.now(), Date.now() - startedAt);

    // The same report the standalone deploy script posts, so the bot-hosted
    // schedule is never silent in the channel.
    await notifyRun({
      config,
      release: `Hourly deployment ${new Date(startedAt).toISOString()}`,
      description: `production snapshot of ${config?.site?.source || 'the tracked site'}`,
      files,
      totalBytes,
      results,
      errors,
    });

    return { results, errors };
  } catch (error) {
    console.error(`Hourly deployment failed: ${error?.message || error}`);
    const message = error?.message || String(error);
    // Record the attempt so a failing run waits a full interval instead of
    // retrying on every interaction.
    recordRun(config, `failed: ${message}`, Date.now(), Date.now() - startedAt);

    await notifyRun({
      config,
      release: `Hourly deployment ${new Date(startedAt).toISOString()} (failed)`,
      description: `production snapshot of ${config?.site?.source || 'the tracked site'}`,
      files: null,
      totalBytes: null,
      results: {},
      errors: [message],
    });

    return { skipped: false, results: {}, errors: [message] };
  } finally {
    hourlyRunning = false;
  }
}

function arm(config, at) {
  const now = Date.now();
  const target = Math.max(at ?? nextDueAt(now), now + 1_000);

  if (timer) clearTimeout(timer);
  nextRunAt = target;

  timer = setTimeout(() => {
    timer = null;
    nextRunAt = null;
    runAndReschedule(config);
  }, target - now);
  timer.unref?.();
}

/** Runs the hourly deployment and then arms the timer for the next cycle. */
function runAndReschedule(config) {
  return runHourly(config).finally(() => {
    if (activeConfig !== config) return;

    const saved = readSchedule(config);
    if (!saved.enabled) {
      nextRunAt = null;
      return;
    }
    arm(config, saved.nextRunAt ?? nextSlotFrom(Date.now(), saved.lastDurationMs));
  });
}

function scheduleStatus(config) {
  const saved = config ? readSchedule(config) : { ...EMPTY_SCHEDULE };

  return {
    active: timer !== null || hourlyRunning || saved.enabled,
    running: hourlyRunning,
    timerActive: timer !== null,
    nextRunAt: nextRunAt ?? saved.nextRunAt,
    lastRunAt: saved.lastRunAt,
    lastSummary: saved.lastSummary,
    intervalMs: HOURLY_INTERVAL_MS,
    plan: config ? hourlyPlan(config) : null,
  };
}

/**
 * Enables the schedule and deploys right away; the next run is one hour after
 * that deployment finishes. Calling it again while already active is a no-op.
 */
function startHourly(config) {
  // Fail immediately instead of discovering a missing manifest after an hour.
  loadManifest(config);

  // Already enabled: keep the existing cycle instead of deploying again.
  const existing = readSchedule(config);
  if (timer || existing.enabled) {
    activeConfig = config;
    if (!timer && existing.nextRunAt) arm(config, existing.nextRunAt);
    return scheduleStatus(config);
  }

  activeConfig = config;
  const due = nextSlotFrom(Date.now(), readSchedule(config).lastDurationMs);
  persistEnabled(config, due);
  nextRunAt = due;

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  console.log('Hourly deployments enabled; deploying the links now.');
  runAndReschedule(config);

  return scheduleStatus(config);
}

/** Stops the schedule while keeping the recorded last-run history. */
function stopHourly(config) {
  if (timer) clearTimeout(timer);
  timer = null;
  nextRunAt = null;
  activeConfig = null;

  if (config) {
    const previous = readSchedule(config);
    writeSchedule(config, {
      enabled: false,
      nextRunAt: null,
      lastRunAt: previous.lastRunAt,
      lastSummary: previous.lastSummary,
      lastDurationMs: previous.lastDurationMs,
    });
  }
  return scheduleStatus(config);
}

/**
 * Restores the schedule at boot. An enabled schedule with a due time that
 * passed while the process was down runs straight away.
 */
function resumeHourly(config) {
  const saved = readSchedule(config);
  const enabled = saved.enabled || Boolean(config?.site?.autoHourly);
  if (!enabled) return scheduleStatus(config);

  try {
    loadManifest(config);
  } catch (error) {
    console.error(`Hourly schedule cannot start: ${error?.message || error}`);
    return scheduleStatus(config);
  }

  activeConfig = config;
  const now = Date.now();

  if (!saved.nextRunAt || saved.nextRunAt <= now) {
    console.log(
      `Hourly schedule is due (last run ${saved.lastRunAt ? new Date(saved.lastRunAt).toISOString() : 'never'}); deploying now.`,
    );
    const due = nextSlotFrom(now, saved.lastDurationMs);
    persistEnabled(config, due);
    nextRunAt = due;

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!hourlyRunning) runAndReschedule(config);
    return scheduleStatus(config);
  }

  persistEnabled(config, saved.nextRunAt);
  arm(config, saved.nextRunAt);
  return scheduleStatus(config);
}

/**
 * Cheap check performed on incoming interactions. Hosts that scale to zero do
 * not keep timers alive, so the bot also deploys when it is woken up and a slot
 * is due. Returns whether a catch-up run was started.
 */
function maybeRunOverdue(config) {
  if (hourlyRunning) return false;

  const saved = readSchedule(config);
  if (!saved.enabled) return false;

  const now = Date.now();
  const due = saved.nextRunAt;

  if (due && due > now) {
    // The timer can be lost (restart, suspended instance); re-arm it.
    if (!timer) {
      activeConfig = config;
      arm(config, due);
    }
    return false;
  }

  console.log('Hourly slot came due while the bot was idle; deploying now.');
  activeConfig = config;

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  const next = nextSlotFrom(now, saved.lastDurationMs);
  persistEnabled(config, next);
  nextRunAt = next;
  runAndReschedule(config);
  return true;
}

module.exports = {
  deployLinks,
  deployOne,
  loadSiteFiles,
  notifyRun,
  hourlyPlan,
  runHourly,
  startHourly,
  stopHourly,
  resumeHourly,
  maybeRunOverdue,
  scheduleStatus,
  readSchedule,
  recordRun,
  nextTopOfHour,
  nextSlotFrom,
  leadFor,
  parseWasmerHours,
  HOURLY_INTERVAL_MS,
  HOURLY_PROVIDERS,
  DEFAULT_WASMER_HOURS,
};
