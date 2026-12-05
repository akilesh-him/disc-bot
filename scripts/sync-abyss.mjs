import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { pagesAssetHash } = require('../src/lib/hash.js');
const { mirrorSite } = require('../src/lib/site-mirror.js');
const cloudflare = require('../src/deployers/cloudflare.js');
const surge = require('../src/deployers/surge.js');
const wasmer = require('../src/deployers/wasmer.js');

const BASE = (process.env.ABYSS_SOURCE_URL || 'https://abyss-cc.web.app').replace(/\/+$/, '');
// The mirror is held in memory and handed straight to the providers; nothing
// reads a build directory afterwards. Writing ~200 MB to disk only added time,
// so it is opt-in for debugging.
const OUT = process.env.ABYSS_WRITE_BUILD_DIR === 'true'
  ? path.resolve(process.env.ABYSS_BUILD_DIR || path.join(ROOT, '.build', 'abyss-sync'))
  : null;
const SEED_FILE = path.join(ROOT, 'data', 'abyss-cc-seed-paths.json');
const MANIFEST_FILE = path.join(ROOT, 'data', 'abyss-cc-manifest.json');
const PROJECT_NAME = (process.env.SITE_PROJECT_NAME || 'abyss-cc').trim();

async function readSeedPaths() {
  try {
    const seeds = JSON.parse(await fs.readFile(SEED_FILE, 'utf8'));
    return Array.isArray(seeds) ? seeds : [];
  } catch {
    return [];
  }
}

async function mirror() {
  if (OUT) await fs.rm(OUT, { recursive: true, force: true });

  const seedPaths = await readSeedPaths();
  if (seedPaths.length === 0) console.log('No seed path list yet; crawling from the entry page.');
  console.log(`Mirroring ${BASE} with ${seedPaths.length} known paths`);

  const report = await mirrorSite({
    sourceUrl: BASE,
    seedPaths,
    outDir: OUT,
    onProgress: ({ mirrored, queued, bytes }) => {
      console.log(`mirrored=${mirrored} queued=${queued} mb=${(bytes / 1024 / 1024).toFixed(1)}`);
    },
  });

  if (OUT) {
    await fs.writeFile(
      path.join(OUT, '.mirror-report.json'),
      JSON.stringify({
        base: report.base,
        totalBytes: report.totalBytes,
        saved: report.files.map((file) => ({ path: `/${file.path}`, bytes: file.data.length })),
        failures: report.failures,
      }),
    );
  }

  console.log(
    `Mirror complete: files=${report.files.length} mb=${(report.totalBytes / 1024 / 1024).toFixed(1)} failures=${report.failures.length}`,
  );
  for (const failure of report.failures.slice(0, 20)) console.log(`FAIL ${failure.path}: ${failure.error}`);

  if (!report.files.some((file) => file.path === 'index.html')) {
    throw new Error('Mirror did not capture index.html');
  }

  return report.files;
}

function providerConfig() {
  return {
    providers: {
      cloudflare: {
        apiToken: (process.env.CLOUDFLARE_API_TOKEN || '').trim(),
        accountId: (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim(),
      },
      surge: {
        token: (process.env.SURGE_TOKEN || '').trim(),
      },
      wasmer: {
        token: (process.env.WASMER_TOKEN || '').trim(),
        owner: (process.env.WASMER_OWNER || '').trim(),
      },
    },
  };
}

async function main() {
  const files = await mirror();
  const manifest = Object.fromEntries(files.map((file) => [`/${file.path}`, pagesAssetHash(file.path, file.data)]));
  const seedPaths = files.map((file) => `/${file.path}`).sort();
  await fs.mkdir(path.dirname(MANIFEST_FILE), { recursive: true });
  await fs.writeFile(MANIFEST_FILE, JSON.stringify({
    projectName: PROJECT_NAME,
    branch: (process.env.SITE_BRANCH || 'main').trim(),
    source: BASE,
    manifest,
  }));
  await fs.writeFile(SEED_FILE, JSON.stringify(seedPaths, null, 2) + '\n');
  console.log(`Manifest: ${Object.keys(manifest).length} entries; seed paths: ${seedPaths.length}`);

  // An explicit empty SYNC_PROVIDERS means "publish nowhere" (useful for a
  // mirror+manifest only run); only an unset variable uses the default set.
  const providerList = process.env.SYNC_PROVIDERS === undefined
    ? 'cloudflare,surge,wasmer'
    : process.env.SYNC_PROVIDERS;
  const requested = new Set(providerList
    .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
  if (requested.size === 0) console.log('SYNC_PROVIDERS is empty; nothing will be published.');
  const config = providerConfig();
  const results = {};
  const errors = [];

  // A provider without credentials is skipped, not failed: the hourly job is
  // still useful when only some of the three links are configured.
  const configured = {
    cloudflare: Boolean(config.providers.cloudflare.apiToken && config.providers.cloudflare.accountId),
    surge: Boolean(config.providers.surge.token),
    wasmer: Boolean(config.providers.wasmer.token),
  };
  const warnings = [];
  for (const provider of ['cloudflare', 'surge', 'wasmer']) {
    if (requested.has(provider) && !configured[provider]) {
      warnings.push(`${provider}: skipped (credentials are not set)`);
      console.log(`${provider} skipped: credentials are not set.`);
    }
  }

  const jobs = [];

  if (requested.has('cloudflare') && configured.cloudflare) {
    jobs.push(async () => {
      try {
        results.cloudflare = await cloudflare.deploy({ files, projectName: PROJECT_NAME }, config);
        console.log(`Cloudflare: ${results.cloudflare.url}`);
      } catch (error) {
        errors.push(`Cloudflare: ${error.message}`);
        console.error(`Cloudflare failed: ${error.message}`);
      }
    });
  }

  if (requested.has('surge') && configured.surge) {
    jobs.push(async () => {
      try {
        results.surge = await surge.deploy({ files, projectName: PROJECT_NAME }, config);
        console.log(`Surge: ${results.surge.url}`);
      } catch (error) {
        errors.push(`Surge: ${error.message}`);
        console.error(`Surge failed: ${error.message}`);
      }
    });
  }

  if (requested.has('wasmer') && configured.wasmer) {
    // Runs start before the hour, so use the hour this run is aimed at: a 23:55
    // start belongs to 00:00 and must still get the daily Wasmer release.
    const targetAt = Math.ceil(Date.now() / (60 * 60 * 1000)) * (60 * 60 * 1000);
    const hour = new Date(targetAt).getUTCHours();
    // Wasmer gets one slot a day by default so it is refreshed once, not every hour.
    const slots = (process.env.WASMER_DEPLOY_HOURS || '0')
      .split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value));
    const forced = process.env.WASMER_FORCE === 'true';
    if (forced || slots.includes(hour)) {
      jobs.push(async () => {
        try {
          results.wasmer = await wasmer.deploy({ files, projectName: PROJECT_NAME }, config);
          console.log(`Wasmer: ${results.wasmer.url}`);
        } catch (error) {
          errors.push(`Wasmer: ${error.message}`);
          console.error(`Wasmer failed: ${error.message}`);
        }
      });
    } else {
      console.log(`Wasmer skipped at UTC ${hour}:00 (allowed slots: ${slots.join(', ')}).`);
    }
  }

  // The providers are independent, so publish them together: the run then takes
  // about as long as the slowest provider instead of the sum of all of them.
  await Promise.all(jobs.map((job) => job()));

  console.log(JSON.stringify({ projectName: PROJECT_NAME, files: files.length, results, errors, warnings }, null, 2));
  if (errors.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
