import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { pagesAssetHash } = require('../src/lib/hash.js');
const { mirrorSite } = require('../src/lib/site-mirror.js');
const { collectBuildFiles } = require('../src/lib/build-dir.js');
const { deployAll } = require('../src/lib/deploy-all.js');
const { postChannelMessage } = require('../src/lib/discord.js');
const { formatDeployReport } = require('../src/lib/deploy-report.js');
const { PROVIDER_VALUES, PROVIDER_LABELS } = require('../src/deployers/index.js');

// The Abyss source publishes its production build here. The repository itself
// is ~5 GB, so the scheduled run snapshots this build rather than cloning it;
// `ABYSS_BUILD_DIR` (a checked-out `dist/`) takes precedence when set.
const DEFAULT_SOURCE_URL = 'https://abyss-cc.pages.dev';
const SOURCE_URL = (process.env.ABYSS_SOURCE_URL || DEFAULT_SOURCE_URL).trim().replace(/\/+$/, '');
const BUILD_DIR = (process.env.ABYSS_BUILD_DIR || '').trim();
const SOURCE_DESCRIPTION = (process.env.ABYSS_SOURCE_DESCRIPTION || '').trim();
// The mirror is held in memory and handed straight to the providers. Writing it
// to disk is opt-in for debugging.
const OUT = process.env.ABYSS_WRITE_BUILD_DIR === 'true'
  ? path.resolve(process.env.ABYSS_BUILD_DIR || path.join(ROOT, '.build', 'abyss-sync'))
  : null;
const SEED_FILE = path.join(ROOT, 'data', 'abyss-cc-seed-paths.json');
const MANIFEST_FILE = path.resolve(
  process.env.ABYSS_MANIFEST_PATH || path.join(ROOT, 'data', 'abyss-cc-manifest.json'),
);
const PROJECT_NAME = (process.env.SITE_PROJECT_NAME || 'abyss-cc').trim();
const RUN_LABEL = (process.env.ABYSS_RUN_LABEL || '').trim();
// Every scheduled run reports into this channel, so the Discord server is the
// place the deployment history lives instead of a CI job summary.
const DISCORD_BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();
const DISCORD_CHANNEL_ID = (
  process.env.DISCORD_CHANNEL_ID || process.env.ABYSS_DISCORD_CHANNEL_ID || ''
).trim();

/** Bounded, parallel crawl; 24 connections keeps a ~1 GB site under a minute. */
function mirrorConcurrency() {
  const parsed = Number(process.env.ABYSS_MIRROR_CONCURRENCY);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 64 ? parsed : 24;
}

async function readSeedPaths() {
  try {
    const seeds = JSON.parse(await fs.readFile(SEED_FILE, 'utf8'));
    return Array.isArray(seeds) ? seeds : [];
  } catch {
    return [];
  }
}

/** Reads a checked-out build (for example the Abyss `dist/`). */
async function loadFromBuildDir() {
  const { root, files, totalBytes } = collectBuildFiles(BUILD_DIR);
  console.log(
    `Using the build in ${root}: files=${files.length} mb=${(totalBytes / 1024 / 1024).toFixed(1)}`,
  );

  return {
    kind: 'build',
    files,
    totalBytes,
    source: root,
    description: SOURCE_DESCRIPTION || `build directory ${root}`,
  };
}

/** Mirrors the live production build of the Abyss source. */
async function loadFromMirror() {
  if (OUT) await fs.rm(OUT, { recursive: true, force: true });

  const seedPaths = await readSeedPaths();
  if (seedPaths.length === 0) console.log('No seed path list yet; crawling from the entry page.');
  console.log(`Mirroring ${SOURCE_URL} with ${seedPaths.length} known paths`);

  const report = await mirrorSite({
    sourceUrl: SOURCE_URL,
    seedPaths,
    outDir: OUT,
    concurrency: mirrorConcurrency(),
    // The persisted seed list already covers every file of the last snapshot;
    // following references inside JS bundles turns a snapshot into a 13k+ URL
    // crawl. Set ABYSS_FOLLOW_JS_REFS=true to crawl everything anyway.
    followJsReferences: process.env.ABYSS_FOLLOW_JS_REFS === 'true',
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
    throw new Error(`Mirror of ${SOURCE_URL} did not capture index.html`);
  }

  return {
    kind: 'mirror',
    files: report.files,
    totalBytes: report.totalBytes,
    source: report.base,
    description: SOURCE_DESCRIPTION || `production snapshot of ${report.base}`,
  };
}

async function loadSource() {
  return BUILD_DIR ? loadFromBuildDir() : loadFromMirror();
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

function resultUrl(provider, result) {
  if (!result) return '';
  return result.deploymentUrl || result.url || '';
}

async function writeSummary({ source, files, results, errors, commitMessage }) {
  const published = Object.keys(results).length;
  const lines = [
    '## Abyss deployment',
    '',
    `- Source: ${source.description}`,
    `- Files: ${files.length} (${(source.totalBytes / 1024 / 1024).toFixed(1)} MB)`,
    `- Release: \`${commitMessage}\``,
    `- Providers published: ${published}/${PROVIDER_VALUES.length}`,
    '',
    '| Provider | Status | URL |',
    '| --- | --- | --- |',
  ];

  for (const provider of PROVIDER_VALUES) {
    const result = results[provider];
    const label = PROVIDER_LABELS[provider];
    if (result) {
      lines.push(`| ${label} | ✅ deployed | ${resultUrl(provider, result)} |`);
    } else {
      lines.push(`| ${label} | ❌ failed | — |`);
    }
  }

  if (Object.values(results).some((result) => result?.deploymentUrl && result?.url)) {
    lines.push('', 'Stable production URLs:', '');
    for (const provider of PROVIDER_VALUES) {
      const result = results[provider];
      if (result?.url) lines.push(`- ${PROVIDER_LABELS[provider]}: ${result.url}`);
    }
  }

  if (errors.length > 0) {
    lines.push('', '### Errors', '');
    for (const error of errors) lines.push(`- ${error}`);
  }

  const text = `${lines.join('\n')}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  } else {
    console.log(text);
  }
}

/** Posts the real per-provider result to the Discord log channel. */
async function notifyDiscord({ source, files, results, errors, commitMessage }) {
  if (!DISCORD_BOT_TOKEN || !DISCORD_CHANNEL_ID) {
    console.warn(
      'Discord notification skipped: set DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID so every run posts its result to a channel.',
    );
    return;
  }

  const content = formatDeployReport({
    release: commitMessage,
    description: source.description,
    files: files.length || null,
    totalBytes: source.totalBytes,
    results,
    errors,
  });

  try {
    await postChannelMessage({
      botToken: DISCORD_BOT_TOKEN,
      channelId: DISCORD_CHANNEL_ID,
      content,
    });
    console.log(`Posted the deployment result to Discord channel ${DISCORD_CHANNEL_ID}.`);
  } catch (error) {
    // A failed notification must not hide the deployment that did happen.
    console.error(`Could not post the deployment result to Discord: ${error.message}`);
    process.exitCode = 1;
  }
}

async function main() {
  const source = await loadSource();
  const files = source.files;

  const manifest = Object.fromEntries(
    files.map((file) => [`/${file.path}`, pagesAssetHash(file.path, file.data)]),
  );
  const seedPaths = files.map((file) => `/${file.path}`).sort();

  await fs.mkdir(path.dirname(MANIFEST_FILE), { recursive: true });
  await fs.writeFile(MANIFEST_FILE, JSON.stringify({
    projectName: PROJECT_NAME,
    branch: (process.env.SITE_BRANCH || 'main').trim(),
    source: source.source,
    generatedAt: new Date().toISOString(),
    manifest,
  }));
  await fs.writeFile(SEED_FILE, `${JSON.stringify(seedPaths, null, 2)}\n`);
  console.log(`Manifest: ${Object.keys(manifest).length} entries; seed paths: ${seedPaths.length}`);

  // A unique release label per run: Cloudflare gets a new deployment, Wasmer a
  // new package version and Surge a full republish even when nothing changed.
  const commitMessage = `Abyss ${source.kind === 'build' ? 'source build' : 'snapshot'} ${
    RUN_LABEL || new Date().toISOString()
  }`;

  const { results, errors } = await deployAll({
    files,
    providers: PROVIDER_VALUES,
    projectName: PROJECT_NAME,
    config: providerConfig(),
    commitMessage,
  });

  const report = {
    projectName: PROJECT_NAME,
    source: source.source,
    kind: source.kind,
    release: commitMessage,
    files: files.length,
    bytes: source.totalBytes,
    results,
    errors,
  };
  console.log(JSON.stringify(report, null, 2));

  await writeSummary({ source, files, results, errors, commitMessage });
  await notifyDiscord({ source, files, results, errors, commitMessage });

  if (errors.length > 0) {
    console.error(`Deployment finished with ${errors.length} error(s).`);
    process.exitCode = 1;
  }
}

main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;

  // A run that dies before the report (the mirror fails, a credential is
  // missing) used to leave the channel silent. Report it like any other
  // failure so the schedule never disappears without a trace.
  await notifyDiscord({
    source: {
      description: SOURCE_DESCRIPTION || `production snapshot of ${SOURCE_URL}`,
      totalBytes: 0,
    },
    files: [],
    results: {},
    errors: [error?.message || String(error)],
    commitMessage: `Abyss snapshot ${RUN_LABEL || new Date().toISOString()} (failed)`,
  });
});
